/* 房间持久化 + 歌曲 id 缓存（3b-3 从 js/room.mjs 搬出，语句逐字迁移）。
 *
 * 搬进来的是两块模块级可变状态：
 *   - dirty（攒脏的房间 id 集合）、以及广播/攒脏/落盘/开服恢复这一组函数 → createPersist 工厂
 *   - songKeys（曲库相对路径 → 稳定 songKey 的缓存） → createSongKeys 工厂
 * 工厂参数把原来靠模块级闭包拿到的东西（store / rooms / makeRoom / snapshot / dav）显式传进来。
 *
 * 顶层零副作用、零模块级可变状态：Map/Set/let 一律待在工厂体内。
 */
import { randomBytes } from 'node:crypto';
import { addLog, clampInt, clearParts, restoreTempo } from './state.mjs';

export function createPersist({ store, rooms, makeRoom, snapshot, dav }) {
  function broadcast(room) {
    for (const [pid, res] of room.clients) {
      try {
        res.write(`data: ${JSON.stringify(snapshot(room, pid))}\n\n`);
      } catch {
        room.clients.delete(pid);
      }
    }
  }

  // 攒脏：tick() 每 400ms 就可能改一次房间，不能每改一次都写一次盘
  const dirty = new Set();
  const save = (room) => {
    broadcast(room);
    if (store) dirty.add(room.id);
  };

  // 落盘用的记录：一个房间一整份 JSON（SSE 连接、DAV 会话句柄不存）
  function roomRecord(room) {
    const rec = {
      id: room.id,
      mode: room.mode,
      phase: room.phase,
      updatedAt: Date.now(),
      createdAt: room.createdAt,
      ownerId: room.ownerId,
      debug: room.debug,
      totalSongs: room.totalSongs,
      soloDur: room.soloDur,
      tempo: room.tempo,   // 猜歌时长档位（ADR-0023）：题长与段长由它推出来，不单独落盘
      practice: room.practice,   // 练习模式标记（ADR-0023）：不是档位，是独立标记
      sides: {
        red: { name: room.sides.red.name, members: room.sides.red.members.slice() },
        blue: { name: room.sides.blue.name, members: room.sides.blue.members.slice() }
      },
      players: [...room.players.values()].map((p) => ({ id: p.id, name: p.name, side: p.side, clientId: p.clientId || '', secret: p.secret || '' })),
      score: room.score,
      playerScores: [...room.playerScores.entries()],
      solvedCount: [...room.solvedCount.entries()],
      playerTimes: [...room.playerTimes.entries()],   // 总用时（毫秒）—— 同分时排先后用
      leftScores: [...room.leftScores.entries()],      // 已离场的人留下的分（ADR-0032）
      songIndex: room.songIndex,
      usedSongs: [...room.usedSongs],
      songs: [...room.songs.entries()],
      library: room.library.slice(0, 5000),
      davState: room.davState,
      davCfg: room.davCfg || null,
      nameOrder: room.nameOrder || 'artist',
      playlistId: room.playlistId || '',
      playlistName: room.playlistName || '',
      chat: room.chat.slice(-50),
      log: room.log.slice(-30)
    };
    rec.json = JSON.stringify(rec);
    return rec;
  }

  function flush() {
    if (!store || !dirty.size) return;
    for (const id of dirty) {
      const room = rooms.get(id);
      if (!room) continue;
      try { store.saveRoom(roomRecord(room)); } catch { /* 下一轮再写 */ }
    }
    dirty.clear();
  }
  if (store) setInterval(flush, 500).unref?.();

  // dav.hasDefault?.()：服务端配了环境变量曲库时，建房不用再传地址
  const hasDefault = () => (typeof dav.hasDefault === 'function' ? !!dav.hasDefault() : false);

  /**
   * 开服时把上次的房间读回来。
   * 只恢复「大厅之外」也算得清楚的东西（人、比分、第几首、曲库、聊天）；
   * 阶段一律退回大厅，大家重新点准备接着打 —— 那些 deadline 早就过去了，硬塞回去只会卡死。
   *
   * 坏记录降级：一条记录字段缺失 / 类型错 / JSON 解析失败，只跳过这一条，
   * 别的房间照常恢复 —— 不能让一个坏房间把整表读回带崩（整表读失败仍由 serve.mjs 的 catch 兜）。
   */
  async function restore() {
    if (!store) return 0;
    let recs = [];
    try {
      store.purgeOlderThan();
      recs = store.roomsAll();
    } catch { return 0; }

    // 恢复一条房间记录：好记录走这里，字段逐字照旧（坏字段由调用方逐条捕获后跳过这条）
    async function restoreOne(id, rec) {
      // 旧记录里的档位名（'normal' / 'practice'）先翻译成新的（ADR-0023）：老房保留原来的节奏
      const t = restoreTempo(rec.tempo, rec.practice);
      const room = makeRoom({
        mode: rec.mode,
        totalSongs: rec.totalSongs,
        soloDur: rec.soloDur,
        tempo: t.tempo,
        practice: t.practice,
        debug: !!rec.debug
      });
      // makeRoom 自己生成了一个 id，这里换成上次那个
      rooms.delete(room.id);
      room.id = id;
      rooms.set(id, room);

      room.ownerId = rec.ownerId || '';
      room.createdAt = rec.createdAt || Date.now();
      room.songIndex = clampInt(rec.songIndex, 0, 1000, 0);
      for (const [pid, pts] of rec.playerScores || []) room.playerScores.set(pid, pts);
      for (const [pid, c] of rec.solvedCount || []) room.solvedCount.set(pid, c);
      for (const [pid, ms] of rec.playerTimes || []) room.playerTimes.set(pid, ms);
      // 已离场的人留下的分（ADR-0032）：键 = 玩家身份，老记录没这个字段 ⇒ 空
      for (const [cid, r] of rec.leftScores || []) {
        if (!cid || !r) continue;
        room.leftScores.set(cid, { name: r.name || '匿名', side: r.side || 'solo', points: r.points || 0, correct: r.correct || 0, timeMs: r.timeMs || 0 });
      }
      room.score = { red: (rec.score && rec.score.red) || 0, blue: (rec.score && rec.score.blue) || 0 };
      for (const p of rec.players) {
        // clientId 也存下来（ADR-0028）：重启后座位还认得「是哪个浏览器的人」，
        // 老记录没这个字段 ⇒ 空字符串（那个座位下次进房时会被认领一次）
        room.players.set(p.id, { id: p.id, name: p.name || '匿名', side: p.side || (rec.mode === 'solo' ? 'solo' : 'red'), clientId: p.clientId || '', secret: p.secret || '', online: false, joinedAt: Date.now() });
      }
      for (const t of ['red', 'blue']) {
        const saved = (rec.sides && rec.sides[t]) || {};
        const keep = (saved.members || []).filter((pid) => room.players.has(pid));
        room.sides[t].members = keep;
        if (saved.name) room.sides[t].name = saved.name;
      }
      if (rec.mode === 'solo') room.sides.solo.members = [...room.players.keys()];
      room.usedSongs = new Set(rec.usedSongs || []);
      room.songs = new Map(rec.songs || []);
      room.library = Array.isArray(rec.library) ? rec.library : [];
      room.davState = rec.davState || room.davState;
      room.davCfg = rec.davCfg || null;
      room.nameOrder = rec.nameOrder === 'title' ? 'title' : 'artist';
      room.playlistId = rec.playlistId || '';
      room.playlistName = rec.playlistName || '';
      room.chat = Array.isArray(rec.chat) ? rec.chat : [];
      room.log = Array.isArray(rec.log) ? rec.log : [];
      room.phase = 'lobby';
      room.ready.clear();
      clearParts(room, 'cur');
      clearParts(room, 'next');

      // 重新连一次曲库：sid 是进程里的句柄，重启就没了
      if (rec.davCfg || hasDefault()) {
        try {
          const s = await dav.createSession(rec.davCfg || undefined);
          room.sid = s.sid;
          const files = await dav.listFiles(s.sid);
          // 选了歌单的局：library 是建房快照，重连曲库不覆盖它（ADR-0049）
          if (!rec.playlistId && Array.isArray(files) && files.length) room.library = files;
          room.davState = { status: 'ok', count: room.library.length, error: '', at: Date.now() };
        } catch (e) {
          room.sid = null;
          room.davState = { status: 'error', count: room.library.length, error: `重启后连不上曲库：${e?.message || e}`, at: Date.now() };
        }
      }
      addLog(room, '服务重启过，这一局从这里接着来：大家都点准备继续');
    }

    let n = 0;
    for (const { id, json } of recs) {
      // 逐条兜底：这条坏了就跳过它，别连累别的房间（只打一行 warn，不打整个记录对象）
      let bad = '';
      let rec = null;
      try { rec = JSON.parse(json); } catch (e) { bad = `JSON 解析失败：${e?.message || e}`; }
      if (!bad && (!rec || !rec.id)) bad = '记录缺 id';
      if (!bad && rooms.has(rec.id)) bad = '这个房间已经在内存里了';
      if (!bad && !Array.isArray(rec.players)) bad = 'players 不是数组';
      if (!bad && !rec.players.length) bad = 'players 是空的（没有玩家）';
      if (!bad) {
        const had = rooms.get(id);
        try {
          await restoreOne(id, rec);
          n += 1;
        } catch (e) {
          // 半恢复的房间不留着：坏记录不能变成「半个能用的房间」
          if (had === undefined && rooms.has(id)) rooms.delete(id);
          bad = `恢复失败：${e?.message || e}`;
        }
      }
      if (bad) console.warn(`[sqlite] 跳过坏记录 ${id}：${bad}`);
    }
    return n;
  }

  return { roomRecord, broadcast, save, flush, restore, dirty };
}

export function createSongKeys(store) {
  // 稳定的歌曲标识：曲库相对路径 → 一个不泄露文件名的随机 id。
  // 同一个文件每次抽到都是同一个 id，客户端拿它当缓存键（副歌起点就不会每次重算）。
  const songKeys = new Map();
  // 上次跑的时候发出去的 songKey：从库里读回来（读失败就当空表）
  if (store) {
    try {
      for (const [rel, k] of store.keysAll()) songKeys.set(rel, k);
    } catch { /* 库坏了也别影响开服 */ }
  }
  function songKeyFor(rel) {
    let k = songKeys.get(rel);
    if (!k) {
      k = 'sk' + randomBytes(6).toString('hex');
      songKeys.set(rel, k);
      // 落盘：重启后同一个文件还是这个 id，浏览器里按 id 存的缓存才不会作废
      if (store) { try { store.setKey(rel, k); } catch { /* 写不进去下次再写 */ } }
    }
    return k;
  }
  return { songKeyFor };
}
