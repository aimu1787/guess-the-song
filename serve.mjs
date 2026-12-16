// 零依赖静态服务器 + WebDAV 代理：node serve.mjs [端口]
// 作用：
//   1) 页面必须走 http 服务打开（file:// 下浏览器会拦跨域请求）；
//   2) 代理 WebDAV：<audio> 不能带认证头、且跨域要上游发 CORS（多数 NAS 不发），
//      所以由本机进程代取（/dav/<sid>/... ），音频流不落盘。
// 用法：
//   node serve.mjs          → http://127.0.0.1:8765/
//   node serve.mjs 3000     → 换端口
//   PORT=3000 HOST=0.0.0.0 node serve.mjs   → 环境变量优先（容器里用这个）
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoomStore } from './js/room.mjs';
import { openStore } from './js/store.mjs';
import { loadDotEnv, readConfig } from './server/env.mjs';
import { createSessionStore, sendSessionExpired } from './server/dav-session.mjs';
import { assertFfmpeg, warmInfo } from './server/clip.mjs';
// 服务端自己拿歌长（ADR-0010）：info 缓存命中就是精确值，否则 ffprobe 远程探一下（估计值）。
import { songDurationFor } from './server/duration.mjs';
// DAV 客户端助手（4c 搬出）：会话探活与曲库读文件要用；转发面在 server/dav-proxy.mjs 里
import { PROPFIND_BODY, encodeRel, basicAuth, fetchRetry, readBodySafely, davListFiles, davReadTitle, displayRel } from './server/dav-proxy.mjs';
// 路由表（4e 搬出）：/version、/dav/*、/scrape、/api/room*、静态兜底全在 server/router.mjs
import { createRouter } from './server/router.mjs';
import { createPlaylistsApi } from './server/playlists.mjs';
// 版本号：全仓库只有 js/version.mjs 这一处手写（ADR-0027）
import { APP_VERSION } from './js/version.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));

// 配置与环境（.env 解析 / 端口 / 主机 / DAV_INSECURE / 曲库环境变量 / DB_PATH）在 server/env.mjs。
// 顺序不能颠倒：loadDotEnv 先把 .env 里的值写进 process.env，readConfig 再读。
loadDotEnv(root);
const { port, host, davEnv: DAV_ENV, davEnvOn: DAV_ENV_ON, dbPath: DB_PATH, ffprobePath: FFPROBE_PATH, adminKey: PLAYLIST_ADMIN_KEY } = readConfig();

// ffmpeg 是硬依赖（ADR-0046）：切片音频、info（歌长与副歌起点）都要它。
// 没有它 ⇒ 服务**起不来**，而不是「起得来但放整首」那种半残状态（探一次就够；探不到就 exit 1）。
try {
  assertFfmpeg();
} catch (e) {
  console.error(`[启动失败] ${e?.message || e}`);
  process.exit(1);
}

// 整个服务不能因为一次网络抖动就挂掉：把没接住的异常记下来继续跑
// （以前从 iTunes 下载封面时连接被掐，undici 往响应流上抛 'error' 事件，
//   没有监听器就会变成未捕获异常，服务直接退出，页面就一直转圈 → 看起来像「扫描很慢」）
process.on('uncaughtException', (e) => { console.error('[忽略未捕获异常]', e?.message || e); });
process.on('unhandledRejection', (e) => { console.error('[忽略未处理的 Promise]', e?.message || e); });

// WebDAV 会话表 + 「注册一个会话」：都在 server/dav-session.mjs。
// DAV 客户端助手（encodeRel / basicAuth / PROPFIND_BODY / fetchRetry / readBodySafely）由本模块提供，
// 它们属于 DAV 代理面（4c 起搬进 server/dav-proxy.mjs），这里只注入不重复实现。
const { createSession, getSession, dropSession } = createSessionStore({
  davEnv: DAV_ENV,
  dav: { encodeRel, basicAuth, propfindBody: PROPFIND_BODY, fetchRetry, readBodySafely }
});

/* ---------- 在线模式：房间要用到的曲库操作 ---------- */
// 落盘（SQLite）：房间快照、副歌起点、歌曲稳定 id（DB_PATH 由 server/env.mjs 读出，见上）
// 打不开库是启动配置错了：必须响亮地失败（exit 1），不能掉进下面的全局 uncaughtException 被吞成 exit 0。
let store;
try { store = openStore(DB_PATH); } catch (e) {
  console.error(`[启动失败] 打不开数据库 ${DB_PATH}：${e?.message || e}；容器里请确认 ${dirname(DB_PATH)} 对当前用户可写。`);
  process.exit(1);
}

// 歌单面（ADR-0049）：建房前要先查/选歌单，所以先建它，再把解析器注入给房间存储
const playlists = createPlaylistsApi({
  store,
  getSession,
  createSession,
  sendSessionExpired,
  adminKey: PLAYLIST_ADMIN_KEY
});

// 房间存储：组队、拍卖、猜歌、计分、SSE 推送
const roomStore = createRoomStore({
  createSession,
  // 房间一个人都不剩的时候顺手把这个房间的 WebDAV 会话也丢掉
  dropSession,
  hasDefault: () => DAV_ENV_ON,
  listFiles: async (sid) => {
    const sess = getSession(sid);
    if (!sess) return [];
    return await davListFiles(sess);
  },
  // 给人看的路径（非 UTF-8 的条目在 rel 里是百分号形式，页面/日志要用解出来的名字）
  displayRel,
  readTitle: async (sid, rel, opts = {}) => {
    const sess = getSession(sid);
    if (!sess) return { title: '', artist: '' };
    // 抽到歌了 ⇒ 这一首马上就要用 ⇒ 后台先把它的 info（总长 + 副歌起点）算好：
    // 客户端那发 `?info=1` 于是多半是读缓存，不必在开局的关键路径上等整首下载 + 整首解码
    // （`server/SPEC.md` 的「缓存」一节；同一首只算一次，见 server/clip.mjs 的 infoJob）。
    warmInfo(sess, rel).catch(() => {});
    const meta = (await davReadTitle(sess, rel, opts.order || 'artist')) || { title: '', artist: '' };
    // **服务端自己拿歌长**（ADR-0010）：标签 / 侧车里没有时长时，自己弄一个出来 ——
    //   info 缓存命中 ⇒ 精确值；否则 ffprobe 探一下 ⇒ 估计值（`meta.durationEstimated` 标出来）。
    // 有了歌长，抽到歌的那一刻就能定下第一段的歌内起点（`prepareSoloSegments`）
    // ⇒ 第一份 starting 快照就带 startAt ⇒ 客户端在倒计时里就能取第一段
    //   （不必等 ?info=1 的往返：那一发要等服务端算完整首才准，慢的时候就是「倒计时结束了才开始取」）。
    if (!(Number(meta.duration) > 0)) {
      const { sec, estimated } = await songDurationFor(FFPROBE_PATH, sess, rel);
      if (sec > 0) { meta.duration = sec; meta.durationEstimated = estimated; }
    }
    return meta;
  }
}, store, { resolvePlaylist: (sid, id) => playlists.resolvePlaylist(getSession(sid), id) });
setInterval(() => { roomStore.tick().catch(() => {}); }, 400).unref?.();
// 上次跑的时候还活着的房间：读回内存（阶段退回大厅，大家重新准备接着打）
roomStore.restore().then((n) => {
  if (n) console.log(`从 ${DB_PATH} 接回了 ${n} 个没打完的房间`);
}).catch((e) => { console.error('[sqlite] 读回房间失败：', e?.message || e); });

// 路由表（4e 搬出到 server/router.mjs）：匹配条件、顺序、method 判定与搬迁前逐字一致。
const router = createRouter({
  version: APP_VERSION,
  davEnv: DAV_ENV,
  davEnvOn: DAV_ENV_ON,
  createSession,
  dropSession,
  getSession,
  sendSessionExpired,
  roomStore,
  root,
  store,         // 纠错面的收件箱（song_corrections 表）跟房间落盘共用同一个库
  playlists,     // 歌单面（ADR-0049）
  adminKey: PLAYLIST_ADMIN_KEY
});

createServer(async (req, res) => {
  try {
    // 路由表（4e 搬出到 server/router.mjs）：命中就处理；没命中返回 false → 落 404。
    if (!(await router.handle(req, res))) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 Not Found');
    }
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 Not Found');
  }
}).listen(port, host, () => {
  const shown = host === '0.0.0.0' ? '127.0.0.1' : host;
  console.log(`歌er特熟 v${APP_VERSION} 已启动：http://${shown}:${port}/`);
  console.log('按 Ctrl+C 停止');
});
