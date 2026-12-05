// 纠错面（ADR-0022）：报告的收件箱 + 曲库主人的处理台。
//
// 两条路进同一张表（js/store.mjs 的 song_corrections）：
//   · 房间客人报（在线模式）：POST /api/corrections 带 roomId + 凭据（x-player-secret）—— 校验房间、相位、是不是这一首；
//   · 单机模式自己报：POST /api/corrections 带 rel（曲库内相对路径）+ x-dav-sid 头。
//
// 读（列表 / 处理表单）要带 DAV 会话（x-dav-sid）：只有曲库主人看得到别人报的东西。
// 改值只发生在「处理」那一步：把曲库里的 <文件名>.json 重写一遍（打上 by:'manual'，它比内嵌标签和线上刮削都准）。
//
// 两层存法（ADR-0022）：
//   · 报告（谁说哪一项不对、说明是什么）→ SQLite 这张表；
//   · 「这歌手动纠过，别再刮了」→ 同一张表的 applied_at（>0 就是纠过）；
//   · 纠完之后的最终值 → 曲库的 <文件名>.json。
import { encodeRel, basicAuth, fetchRetry } from './dav-proxy.mjs';
import { seatOfSecret } from '../js/room/state.mjs';

// 报告能指哪几项错（跟客户端弹窗里的三个复选框一一对应）
// 时长不算一项：它是播放器的口径（这一段播多久），不是歌曲的元数据
export const CORRECTION_FIELDS = ['title', 'artist', 'year'];

// 曲库键：曲库根地址的**路径部分**（如 /music/），不含主机名。
// 为什么不含主机名：同一个曲库可能有两种写法（.env 里写 nas、页面上填 IP），
// 含主机名的话两边的报告会分成两份，谁也看不见谁（ADR-0022）。
export function libraryKeyOfUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(String(url));
    const p = decodeURIComponent(u.pathname || '/');
    return p.endsWith('/') ? p : p + '/';
  } catch { return ''; }
}
export function libraryKeyOf(sess) {
  return sess ? libraryKeyOfUrl(sess.base) : '';
}

// 曲库内的相对路径 → 侧车 json 的路径（跟客户端的 metaName 一个口径）
function sidecarRel(rel) {
  return String(rel || '').replace(/\.[^./]+$/, '.json');
}

// 客户端给的是曲库内的相对路径：不能是绝对路径，也不能往外跳（..）
// —— 这是要往曲库里写文件的路数，路径必须卡死在这个曲库里。
function isSafeRel(rel) {
  const s = String(rel || '');
  if (!s || s.startsWith('/') || s.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;                 // windows 盘符
  return !s.split('/').some((seg) => seg === '..');
}

// 报告的三个字段：有哪几项不对（值是说明，可以为空）
export function normalizeFields(fields) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const k of CORRECTION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fields, k)) continue;
    out[k] = typeof fields[k] === 'string' ? fields[k].slice(0, 200) : '';
  }
  return out;
}

// 处理表单填回来的三个值：歌名 / 演唱者 / 年份
function normalizeValues(body) {
  const title = String(body?.title ?? '').trim().slice(0, 200);
  const artist = String(body?.artist ?? '').trim().slice(0, 200);
  let year = body?.year;
  if (year === '' || year === null || year === undefined || Number(year) === 0) year = null;
  else {
    const m = String(year).match(/(\d{4})/);
    if (!m) return { error: '年份填四位（没填就留空）' };
    year = Number(m[1]);
  }
  if (!title) return { error: '歌名不能空' };
  return { values: { title, artist, year } };
}

// 读曲库里那份 <文件名>.json（读不到就当没有：处理时按空的那份写）
async function readSidecarJson(sess, rel) {
  try {
    const res = await fetchRetry(sess.base + encodeRel(sidecarRel(rel)), {
      headers: { authorization: basicAuth(sess.user, sess.pass) }
    });
    if (!res.ok) return null;
    const j = JSON.parse(await res.text());
    return (j && typeof j === 'object') ? j : null;
  } catch { return null; }
}

// 把曲库里的 <文件名>.json 重写一遍（只改三个字段，其余原样保留）
async function writeSidecarJson(sess, rel, values) {
  const raw = await readSidecarJson(sess, rel);
  const next = {
    ...(raw || {}),
    title: values.title,
    artist: values.artist,
    album: raw?.album || '',
    year: values.year,
    duration: raw?.duration ?? 0,   // 时长原样留着：纠错不管时长（这一项已经删了）
    fromFile: false,             // 主人填的值是真的，不是拿文件名猜的（ADR-0022）
    order: raw?.order || 'artist',
    cover: raw?.cover ?? null,
    at: Date.now(),
    by: 'manual'          // 手动纠过的：比内嵌标签和线上刮削都准（ADR-0022）
  };
  const res = await fetchRetry(sess.base + encodeRel(sidecarRel(rel)), {
    method: 'PUT',
    headers: { authorization: basicAuth(sess.user, sess.pass), 'content-type': 'application/json' },
    body: JSON.stringify(next, null, 2)
  });
  if (!res.ok) throw new Error(`写不进曲库（${res.status}）`);
  return next;
}

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

/**
 * 纠错路由（server/router.mjs 里插在静态兜底之前）。
 * 依赖一律形参注入：store（落盘后端）、roomStore（房间门面）、getSession / sendSessionExpired（会话表）。
 */
export function createCorrectionsApi({ store, roomStore, getSession, sendSessionExpired }) {
  // 会话闸门：读列表 / 处理表单必须带 x-dav-sid（曲库主人）
  function sessionOf(req, res) {
    const sid = String(req.headers['x-dav-sid'] || '');
    const sess = sid ? getSession(sid) : null;
    if (!sess) { sendSessionExpired(res); return null; }
    return sess;
  }

  // 提交一条报告
  async function submit(req, res, body) {
    const fields = normalizeFields(body?.fields);
    const n = Object.keys(fields).length;
    if (!n) { json(res, 400, { ok: false, error: '至少选一项' }); return; }

    if (body?.roomId) {
      // 房间客人报（在线模式）：得是这间房的人、得在副歌阶段、得是当前这一首
      const room = roomStore.getRoom(String(body.roomId));
      if (!room) { json(res, 404, { ok: false, error: '房间不存在（可能服务重启了）' }); return; }
      // 房间里的人按**凭据**认（ADR-0030）：不再信客户端自报的 pid
      const secret = String(req.headers['x-player-secret'] || body?.secret || '');
      const player = secret ? seatOfSecret(room, secret) : null;
      if (!player) { json(res, 403, { ok: false, error: '你不在这个房间里' }); return; }
      if (room.phase !== 'chorus') { json(res, 409, { ok: false, error: '只有副歌阶段才能报错' }); return; }
      if (String(body.songKey || '') !== String(room.songKey || '')) {
        json(res, 409, { ok: false, error: '这一首已经换掉了' }); return;
      }
      const rel = room.songs.get(room.songId) || '';
      if (!rel) { json(res, 409, { ok: false, error: '这首歌不在曲库里' }); return; }
      // 曲库键从房间的会话算（会话没了就退回建房时填的地址）
      const sess = room.sid ? getSession(room.sid) : null;
      const libraryUrl = sess ? sess.base : String(room.davCfg?.url || '');
      const libraryKey = libraryKeyOfUrl(libraryUrl);
      if (!libraryKey) {
        json(res, 410, { ok: false, error: '曲库没连上了：请让房主重新连一次曲库' }); return;
      }
      const row = store.correctionPut({
        libraryKey, libraryUrl, rel,
        title: room.songTitle || '', artist: room.songArtist || '',
        notes: fields, status: 'pending', source: 'online'
      });
      // 房间里记一行（不带歌名）
      roomStore.note(room.id, `${player.name} 报了一条纠错（${n} 项）`, 'ok');
      json(res, 200, { ok: true, row });
      return;
    }

    // 单机模式自己报：曲库会话说了算
    const sess = sessionOf(req, res);
    if (!sess) return;
    const rel = String(body?.rel || '').trim();
    if (!rel) { json(res, 400, { ok: false, error: '没说要纠哪首歌' }); return; }
    if (!isSafeRel(rel)) { json(res, 400, { ok: false, error: '路径不对' }); return; }
    const libraryKey = libraryKeyOf(sess);
    if (!libraryKey) { json(res, 400, { ok: false, error: '曲库没连上了：请重新连一次曲库' }); return; }
    const row = store.correctionPut({
      libraryKey, libraryUrl: sess.base, rel,
      title: String(body?.title || ''), artist: String(body?.artist || ''),
      notes: fields, status: 'pending', source: 'solo'
    });
    json(res, 200, { ok: true, row });
  }

  // 列这个曲库的纠错报告（曲库主人看得到全部：待处理的 + 已处理过的）
  async function list(req, res) {
    const sess = sessionOf(req, res);
    if (!sess) return;
    const libraryKey = libraryKeyOf(sess);
    json(res, 200, { ok: true, libraryKey, rows: store.correctionsFor(libraryKey) });
  }

  // 处理一条：把值写回曲库的 <文件名>.json，并标成已处理
  async function apply(req, res, body) {
    const sess = sessionOf(req, res);
    if (!sess) return;
    const rel = String(body?.rel || '').trim();
    if (!rel) { json(res, 400, { ok: false, error: '没说要纠哪首歌' }); return; }
    if (!isSafeRel(rel)) { json(res, 400, { ok: false, error: '路径不对' }); return; }
    const libraryKey = libraryKeyOf(sess);
    const row = store.correctionGet(libraryKey, rel);
    if (!row) { json(res, 404, { ok: false, error: '这条纠错不在列表里' }); return; }
    const norm = normalizeValues(body);
    if (norm.error) { json(res, 400, { ok: false, error: norm.error }); return; }
    try {
      await writeSidecarJson(sess, rel, norm.values);
    } catch (e) {
      json(res, 502, { ok: false, error: String(e?.message || e) }); return;
    }
    const applied = store.correctionMarkApplied(libraryKey, rel, norm.values);
    json(res, 200, { ok: true, row: applied });
  }

  // 忽略一条：主人觉得这条不算错（报错了、其实没错）。
  // 只把报告作废，**不碰曲库里的值**，也不碰 applied_at ——
  // 没改过值就不算「纠过」，这首歌照样能被重新刮削。
  async function ignore(req, res, body) {
    const sess = sessionOf(req, res);
    if (!sess) return;
    const rel = String(body?.rel || '').trim();
    if (!rel) { json(res, 400, { ok: false, error: '没说要纠哪首歌' }); return; }
    if (!isSafeRel(rel)) { json(res, 400, { ok: false, error: '路径不对' }); return; }
    const libraryKey = libraryKeyOf(sess);
    const row = store.correctionGet(libraryKey, rel);
    if (!row) { json(res, 404, { ok: false, error: '这条纠错不在列表里' }); return; }
    const ignored = store.correctionIgnore(libraryKey, rel);
    json(res, 200, { ok: true, row: ignored });
  }

  return { submit, list, apply, ignore };
}
