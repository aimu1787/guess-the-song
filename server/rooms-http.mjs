// 房间 HTTP 面（SPEC 阶段 4 · 4d）：serve.mjs 里「在线模式：房间」那一段的搬家。
//
// 逐字搬自 serve.mjs 的 /api/room* 块（搬迁前的 serve.mjs:199-259）。
// 行为零变化：状态码、响应体文案、响应头（content-type / cache-control / Range 转发）、
// 分支顺序、res.headersSent 判断、try/catch 落 404/502/500 的位置全部原样保留。
//
// 顶层零副作用：不读 .env、不改 process.env、不建 Map/Set、不读 Date.now()、不监听端口。
// （封面缓存 room.covers 是**房间对象**上的 Map，不是模块级状态 —— 与搬迁前一致。）
//
// 依赖方向（单向，不成环）：
//   · 本模块 import server/dav-proxy.mjs 的 proxyDav / davExists / davSend / coverCandidates / readBody
//     （DAV 代理面的低层助手，4c 已成 export —— 不许复制第二份）；
//   · roomStore / getSession / sendSessionExpired 一律由 serve.mjs 注入（形参），
//     本模块不 import js/room.mjs，也不 import server/dav-session.mjs；
//   · 本模块 import server/clip.mjs 的 parseClipParams / serveInfo / serveClip / usable / badClip
//     （阶段 8 · S8-3 的切片面）。clip.mjs 自己 import server/dav-proxy.mjs 去读曲库 ——
//     不许在这里复制第二份路径编码。
import { proxyDav, coverCandidates, davExists, davSend, readBody } from './dav-proxy.mjs';
import { badClip, parseClipParams, serveClip, serveInfo, usable } from './clip.mjs';

// /api/room* 的 handler 族。
//
// 返回值 = 「这个请求是否已被消费」：
//   · true  → 请求已经处理完（写过头了），调用方不许再往下走；
//   · false → 没处理（只有一种可能：roomStore.handle 自己返回 false，
//              即 path 形如 /api/rooms 这种 parts[1] !== 'room' 的），
//              调用方**继续往下走**落静态文件段 —— 与搬迁前的 fall-through 逐字一致。
export async function handleRoomHttp({ req, res, url, roomStore, getSession, sendSessionExpired }) {
  // 房间的音频和封面要单独处理（要转发 Range、要找曲库里的图片）
  const audioM = url.pathname.match(/^\/api\/room\/([0-9a-f]{8})\/audio$/);
  const coverM = url.pathname.match(/^\/api\/room\/([0-9a-f]{8})\/cover$/);
  if (audioM || coverM) {
    const room = roomStore.getRoom((audioM || coverM)[1]);
    const rel = room ? room.songs.get(url.searchParams.get('song')) : null;
    if (!room || !rel) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return true;
    }
    const sess = getSession(room.sid);
    if (!sess) {
      sendSessionExpired(res);
      return true;
    }
    try {
      if (audioM) {
        if (process.env.DEBUG_DAV) console.log('[dbg] 房间音频请求', req.method, url.pathname, url.search, JSON.stringify(req.headers));
        // 阶段 8 · S8-2：带 ?t=&d= / ?info=1 的请求交给 server/clip.mjs 切片；
        // 没带参数的请求**逐字**走下面的 proxyDav —— 行为与今天完全一致（这里已过 sid 校验）。
        const clipReq = parseClipParams(url);
        if (clipReq.mode === 'info') {
          await serveInfo(req, res, { rel, sess });
          return true;
        }
        if (clipReq.mode === 'clip') {
          // 没有 ffmpeg 就不接管：原样落 proxyDav 整首（`server/SPEC.md` 的「降级三态」一节的降级第一态）。
          if (!usable()) { await proxyDav(req, res, sess, rel, url); return true; }
          await serveClip(req, res, { rel, t: clipReq.t, d: clipReq.d, sess });
          return true;
        }
        if (clipReq.mode === 'bad') { badClip(res); return true; }
        await proxyDav(req, res, sess, rel, url);
        if (process.env.DEBUG_DAV) console.log('[dbg] 房间音频完成', rel);
      } else {
        // 封面：先找这首歌自己的 <文件名>.jpg，再找文件夹里的代表封面。
        // 找一次就记住（每首最多 5 个候选，每个都要跟曲库问一次 HEAD —— 不记住的话
        // 页面每碰一次这张封面图就要串行问 NAS 四五遍）。
        if (!room.covers) room.covers = new Map();
        let found = room.covers.get(rel);
        if (found === undefined) {
          found = '';
          for (const c of coverCandidates(rel)) {
            if (await davExists(sess, c)) { found = c; break; }
          }
          room.covers.set(rel, found);
        }
        if (!found) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'private, max-age=600' }).end('no cover');
          return true;
        }
        await davSend(sess, found, res, { cacheable: true });
      }
    } catch (e) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end(String(e?.message || e));
      else try { res.destroy(); } catch {}
    }
    return true;
  }

  let body = {};
  if (req.method === 'POST' || req.method === 'PUT') {
    try { body = JSON.parse((await readBody(req)).toString('utf-8') || '{}'); } catch { body = {}; }
  }
  try {
    if (await roomStore.handle(req, res, url, body)) return true;
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: String(e?.message || e) }));
    }
    return true;
  }
  return false;
}
