/**
 * 落盘（SQLite）：只在服务端跑。
 *
 * 存四样东西，都用 KV 的思路存，别拆关系表：
 *   1) chorus_cache  曲库相对路径 → 副歌起点（秒）。**没人写它了**（ADR-0046：副歌起点只由服务端
 *      分析整首得出，客户端不再上报）⇒ 表留着不删（仓库没有迁移机制，删表要动部署库），读写代码已删；
 *   2) song_keys     曲库相对路径 → 稳定的 songKey。songKey 一旦变了，浏览器里按它存的缓存全废；
 *   3) rooms         一个房间一整份 JSON（玩家、比分、第几首、聊天…），重启后房间还能接着来；
 *   4) song_corrections 纠错报告的收件箱（ADR-0022）：曲库里哪首歌被报了什么错、主人改了没有。
 *      一首歌一行（主键 = 曲库根路径 + 曲库内相对路径），再次报告覆盖备注。
 *   5) 歌单（ADR-0049）：playlists / playlist_songs 存自定义歌单与成员，
 *      playlist_meta 是曲库元数据的增量扫描缓存（系统歌单的输入，可重建）。
 *
 * 纠错的两层存法（ADR-0022）：报告与「纠过没有」在这张表里，
 * 纠完之后的**最终值**写回曲库的 <文件名>.json（那里打 by:'manual'，比内嵌标签和线上刮削都准）。
 *
 * 不落盘的：SSE 连接（clients）、WebDAV 会话句柄（sid）—— 这些是进程内的东西。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// 一行纠错记录 → 对外的形状（notes 从 JSON 字符串解出来）
function corrRow(row) {
  let notes = {};
  try { notes = JSON.parse(row.notes || '{}') || {}; } catch { notes = {}; }
  return {
    libraryKey: row.library_key,
    rel: row.rel,
    libraryUrl: row.library_url || '',
    title: row.title || '',
    artist: row.artist || '',
    notes,
    status: row.status || 'pending',
    source: row.source || 'online',
    createdAt: Number(row.created_at) || 0,
    appliedAt: Number(row.applied_at) || 0
  };
}

// 一行自定义歌单 → 对外形状（系统歌单不落这张表，按快照现算）
function playlistRow(row) {
  return {
    libraryKey: row.library_key,
    id: row.id,
    name: row.name,
    nameNorm: row.name_norm,
    creatorId: row.creator_id || '',
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0
  };
}

/**
 * 打开（必要时新建）数据库。path 传 ':memory:' 就只在内存里（测试用）。
 */
export function openStore(path = ':memory:') {
  const file = path || ':memory:';
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // WAL：读写不互相挡着；NORMAL：写盘次数少一点，掉电最多丢一两百毫秒的进度
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS chorus_cache (
      -- 没人写这张表了（ADR-0046）：副歌起点只由服务端分析整首得出。
      -- 表留着不删：仓库没有迁移机制，删表要动部署库。
      rel        TEXT PRIMARY KEY,
      at         REAL NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS song_keys (
      rel TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS rooms (
      id         TEXT PRIMARY KEY,
      mode       TEXT NOT NULL,
      phase      TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      json       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rooms_updated ON rooms(updated_at);
    CREATE TABLE IF NOT EXISTS song_corrections (
      library_key TEXT NOT NULL,              -- 曲库根的**路径部分**（如 /music/），不含主机名
      rel         TEXT NOT NULL,              -- 曲库内的相对路径（跟 dav 的 rel 一样，不带前导 /）
      library_url TEXT NOT NULL DEFAULT '',   -- 提交时的完整地址（留痕：同一目录可能有 nas 和 ip 两个写法）
      title       TEXT NOT NULL DEFAULT '',   -- 冗余一份，列表里直接显示，不用回曲库读
      artist      TEXT NOT NULL DEFAULT '',
      notes       TEXT NOT NULL DEFAULT '{}', -- {"title":"少了儿字"} 这类说明，按项存
      status      TEXT NOT NULL DEFAULT 'pending', -- pending（待处理）/ applied（已手动改过）/ ignored（主人说这条不算错）
      source      TEXT NOT NULL DEFAULT 'online',  -- online＝房间客人报的 / solo＝单机模式自己报的
      created_at  INTEGER NOT NULL,
      applied_at  INTEGER NOT NULL DEFAULT 0,     -- >0 = 主人手动改过：刮削要跳过这首歌
      PRIMARY KEY (library_key, rel)
    );
    CREATE TABLE IF NOT EXISTS playlists (
      library_key TEXT NOT NULL,
      id          TEXT NOT NULL,
      name        TEXT NOT NULL,
      name_norm   TEXT NOT NULL,
      creator_id  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (library_key, id),
      UNIQUE (library_key, name_norm)
    );
    CREATE TABLE IF NOT EXISTS playlist_songs (
      library_key TEXT NOT NULL,
      id          TEXT NOT NULL,
      rel         TEXT NOT NULL,
      added_at    INTEGER NOT NULL,
      PRIMARY KEY (library_key, id, rel)
    );
    CREATE TABLE IF NOT EXISTS playlist_meta (
      library_key TEXT NOT NULL,
      rel         TEXT NOT NULL,
      title       TEXT NOT NULL DEFAULT '',
      artist      TEXT NOT NULL DEFAULT '',
      year        INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT NOT NULL DEFAULT '', -- 文件/侧车的改动指纹（大小+修改时间）；变了才重读
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (library_key, rel)
    );
  `);

  // chorus_cache 的读写已删（ADR-0046）：副歌起点只由服务端分析整首得出，客户端不再上报。
  const qKeyAll = db.prepare('SELECT rel, key FROM song_keys');
  const qKeyPut = db.prepare('INSERT INTO song_keys (rel, key) VALUES (?, ?) ON CONFLICT(rel) DO UPDATE SET key = excluded.key');
  const qRoomAll = db.prepare('SELECT id, json FROM rooms ORDER BY updated_at DESC');
  const qRoomPut = db.prepare(
    'INSERT INTO rooms (id, mode, phase, updated_at, json) VALUES (?, ?, ?, ?, ?) '
    + 'ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, phase = excluded.phase, '
    + 'updated_at = excluded.updated_at, json = excluded.json'
  );
  const qRoomDel = db.prepare('DELETE FROM rooms WHERE id = ?');
  const qRoomOld = db.prepare('DELETE FROM rooms WHERE updated_at < ?');

  const CORR_COLS = 'library_key, rel, library_url, title, artist, notes, status, source, created_at, applied_at';
  const qCorrAll = db.prepare(`SELECT ${CORR_COLS} FROM song_corrections ORDER BY created_at DESC`);
  const qCorrLib = db.prepare(`SELECT ${CORR_COLS} FROM song_corrections WHERE library_key = ? ORDER BY created_at DESC`);
  const qCorrGet = db.prepare(`SELECT ${CORR_COLS} FROM song_corrections WHERE library_key = ? AND rel = ?`);
  const qCorrPut = db.prepare(
    'INSERT INTO song_corrections (library_key, rel, library_url, title, artist, notes, status, source, created_at, applied_at) '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(library_key, rel) DO UPDATE SET library_url = excluded.library_url, '
    + 'title = excluded.title, artist = excluded.artist, notes = excluded.notes, '
    + 'status = excluded.status, source = excluded.source, created_at = excluded.created_at'
    // applied_at 不在 SET 里：主人手动改过一次以后，这首歌就一直算「纠过」，刮削永远跳过它
  );
  const qCorrApplied = db.prepare('SELECT rel FROM song_corrections WHERE library_key = ? AND applied_at > 0');
  const qCorrApply = db.prepare(
    'UPDATE song_corrections SET status = ?, applied_at = ?, title = ?, artist = ? WHERE library_key = ? AND rel = ?'
  );
  // 忽略：只把这条报告作废。applied_at 一概不动 —— 没改过值就不算「纠过」，
  // 这首歌照样能被重新刮削（applied_at > 0 是「别刮它」的依据）
  const qCorrIgnore = db.prepare(
    'UPDATE song_corrections SET status = ? WHERE library_key = ? AND rel = ?'
  );

  const PLAYLIST_COLS = 'library_key, id, name, name_norm, creator_id, created_at, updated_at';
  const qPlaylistAll = db.prepare(`SELECT ${PLAYLIST_COLS} FROM playlists WHERE library_key = ? ORDER BY created_at, id`);
  const qPlaylistGet = db.prepare(`SELECT ${PLAYLIST_COLS} FROM playlists WHERE library_key = ? AND id = ?`);
  const qPlaylistPut = db.prepare(
    'INSERT INTO playlists (library_key, id, name, name_norm, creator_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const qPlaylistRename = db.prepare('UPDATE playlists SET name = ?, name_norm = ?, updated_at = ? WHERE library_key = ? AND id = ?');
  const qPlaylistDel = db.prepare('DELETE FROM playlists WHERE library_key = ? AND id = ?');
  const qPlaylistTouch = db.prepare('UPDATE playlists SET updated_at = ? WHERE library_key = ? AND id = ?');
  const qPlaylistSongs = db.prepare('SELECT rel, added_at FROM playlist_songs WHERE library_key = ? AND id = ? ORDER BY added_at, rel');
  const qPlaylistSongsDel = db.prepare('DELETE FROM playlist_songs WHERE library_key = ? AND id = ?');
  const qPlaylistSongPut = db.prepare('INSERT OR IGNORE INTO playlist_songs (library_key, id, rel, added_at) VALUES (?, ?, ?, ?)');
  const qPlaylistSongDelOne = db.prepare('DELETE FROM playlist_songs WHERE library_key = ? AND id = ? AND rel = ?');
  const qMetaAll = db.prepare('SELECT rel, title, artist, year, fingerprint, updated_at FROM playlist_meta WHERE library_key = ?');
  const qMetaPut = db.prepare(
    'INSERT INTO playlist_meta (library_key, rel, title, artist, year, fingerprint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(library_key, rel) DO UPDATE SET title = excluded.title, artist = excluded.artist, '
    + 'year = excluded.year, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at'
  );
  const qMetaDel = db.prepare('DELETE FROM playlist_meta WHERE library_key = ? AND rel = ?');

  return {
    /** 歌曲稳定 id：Map(rel → songKey) */
    keysAll() {
      const out = new Map();
      for (const row of qKeyAll.all()) out.set(row.rel, row.key);
      return out;
    },
    setKey(rel, key) {
      if (!rel || !key) return;
      qKeyPut.run(rel, key);
    },
    /** 房间快照：[{ id, json }]（新的在前） */
    roomsAll() {
      return qRoomAll.all().map((row) => ({ id: row.id, json: row.json }));
    },
    saveRoom(rec) {
      qRoomPut.run(rec.id, rec.mode, rec.phase, rec.updatedAt || Date.now(), rec.json);
    },
    deleteRoom(id) {
      qRoomDel.run(id);
    },
    /** 清掉太久没动静的房间（默认 12 小时） */
    purgeOlderThan(ms = 12 * 3600 * 1000) {
      qRoomOld.run(Date.now() - ms);
    },
    /** 纠错报告：整个库里所有曲库的（管理面用；曲库主人只看自己那一份） */
    correctionsAll() {
      return qCorrAll.all().map(corrRow);
    },
    /** 某个曲库（libraryKey = 曲库根路径部分）的纠错报告，新的在前 */
    correctionsFor(libraryKey) {
      return qCorrLib.all(String(libraryKey || '')).map(corrRow);
    },
    correctionGet(libraryKey, rel) {
      const row = qCorrGet.get(String(libraryKey || ''), String(rel || ''));
      return row ? corrRow(row) : null;
    },
    /**
     * 记一条报告（同一首歌只留一行：再次报告覆盖备注）。
     * appliedAt 原样保留：改过一次的歌一直算「纠过」。
     */
    correctionPut(rec) {
      if (!rec?.libraryKey || !rec?.rel) return null;
      qCorrPut.run(
        String(rec.libraryKey), String(rec.rel), String(rec.libraryUrl || ''),
        String(rec.title || ''), String(rec.artist || ''),
        JSON.stringify(rec.notes || {}), String(rec.status || 'pending'),
        String(rec.source || 'online'), Number(rec.createdAt) || Date.now(),
        Number(rec.appliedAt) || 0
      );
      return this.correctionGet(rec.libraryKey, rec.rel);
    },
    /** 这首歌主人手动改过没有（applied_at > 0） */
    correctionApplied(libraryKey, rel) {
      const row = qCorrGet.get(String(libraryKey || ''), String(rel || ''));
      return !!(row && Number(row.applied_at) > 0);
    },
    /** 手动改完了：标成 applied，记下改后的歌名/歌手 */
    correctionMarkApplied(libraryKey, rel, { title, artist } = {}) {
      qCorrApply.run('applied', Date.now(), String(title || ''), String(artist || ''), String(libraryKey || ''), String(rel || ''));
      return this.correctionGet(libraryKey, rel);
    },
    /** 忽略：主人说这条不算错，作废掉（但不动 applied_at：这歌没被改过，照样能重新刮） */
    correctionIgnore(libraryKey, rel) {
      qCorrIgnore.run('ignored', String(libraryKey || ''), String(rel || ''));
      return this.correctionGet(libraryKey, rel);
    },
    /** 这个曲库里主人手动纠过的歌（刮削要跳过它们） */
    correctionsAppliedRels(libraryKey) {
      const out = new Set();
      for (const row of qCorrApplied.all(String(libraryKey || ''))) out.add(row.rel);
      return out;
    },
    /* ---------- 歌单（ADR-0049） ---------- */
    playlistAll(libraryKey) {
      return qPlaylistAll.all(String(libraryKey || '')).map(playlistRow);
    },
    playlistGet(libraryKey, id) {
      const row = qPlaylistGet.get(String(libraryKey || ''), String(id || ''));
      return row ? playlistRow(row) : null;
    },
    playlistCreate({ libraryKey, id, name, nameNorm, creatorId }) {
      const now = Date.now();
      qPlaylistPut.run(String(libraryKey), String(id), String(name), String(nameNorm || ''), String(creatorId || ''), now, now);
      return this.playlistGet(libraryKey, id);
    },
    playlistRename(libraryKey, id, name, nameNorm) {
      qPlaylistRename.run(String(name), String(nameNorm || ''), Date.now(), String(libraryKey || ''), String(id || ''));
      return this.playlistGet(libraryKey, id);
    },
    playlistDelete(libraryKey, id) {
      qPlaylistSongsDel.run(String(libraryKey || ''), String(id || ''));
      qPlaylistDel.run(String(libraryKey || ''), String(id || ''));
    },
    playlistSongs(libraryKey, id) {
      return qPlaylistSongs.all(String(libraryKey || ''), String(id || '')).map((r) => ({ rel: r.rel, addedAt: Number(r.added_at) || 0 }));
    },
    playlistAdd(libraryKey, id, rels) {
      const now = Date.now();
      for (const rel of rels || []) qPlaylistSongPut.run(String(libraryKey), String(id), String(rel), now);
      qPlaylistTouch.run(now, String(libraryKey), String(id));
    },
    playlistRemove(libraryKey, id, rels) {
      for (const rel of rels || []) qPlaylistSongDelOne.run(String(libraryKey), String(id), String(rel));
      qPlaylistTouch.run(Date.now(), String(libraryKey), String(id));
    },
    playlistMetaAll(libraryKey) {
      return qMetaAll.all(String(libraryKey || '')).map((r) => ({
        rel: r.rel, title: r.title || '', artist: r.artist || '',
        year: Number(r.year) || 0, fingerprint: r.fingerprint || '',
        updatedAt: Number(r.updated_at) || 0
      }));
    },
    playlistMetaUpsert(libraryKey, row) {
      qMetaPut.run(
        String(libraryKey), String(row.rel), String(row.title || ''), String(row.artist || ''),
        Number(row.year) || 0, String(row.fingerprint || ''), Number(row.updatedAt) || Date.now()
      );
    },
    playlistMetaDelete(libraryKey, rel) {
      qMetaDel.run(String(libraryKey || ''), String(rel || ''));
    },
    playlistMetaReplace(libraryKey, rows) {
      // 整库重扫完成后用一份快照替换：删掉已不在曲库的行，其余 upsert（一个事务）
      const lib = String(libraryKey || '');
      db.exec('BEGIN');
      try {
        const keep = new Set((rows || []).map((r) => r.rel));
        for (const old of qMetaAll.all(lib)) {
          if (!keep.has(old.rel)) qMetaDel.run(lib, old.rel);
        }
        for (const row of rows || []) {
          qMetaPut.run(lib, String(row.rel), String(row.title || ''), String(row.artist || ''),
            Number(row.year) || 0, String(row.fingerprint || ''), Number(row.updatedAt) || Date.now());
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    close() {
      try { db.close(); } catch { /* 关掉就行 */ }
    }
  };
}
