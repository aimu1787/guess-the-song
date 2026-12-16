// 路由表（SPEC 阶段 4 · 4e）：serve.mjs 里「createServer 路由段」的搬家。
//
// 逐字搬自搬迁前 serve.mjs:97-283（4b/4c/4d 已把各族助手搬进 server/*，这里只做分派）：
// 匹配条件、匹配顺序、match 里的 method 判定、状态码、响应体文案、响应头全部原样保留。
//
// 顶层零副作用：不读 .env、不改 process.env、不建 Map/Set、不读 Date.now()、不监听端口。
// 顺序表在 createRouter 的闭包里建（不进模块作用域）；roomStore / root / 会话表一律形参注入。
//
// 依赖方向（单向，不成环）：
//   · 本模块 import server/dav-proxy.mjs（readBody / proxyDav）
//   · 本模块 import server/scrape.mjs（SCRAPE_SOURCES / scrapeOrderFor / scrapeThrottle / sourceBroken / markSourceBroken）
//   · 本模块 import server/rooms-http.mjs（handleRoomHttp）
//   · 本模块 import server/corrections.mjs（createCorrectionsApi）
//   · 本模块 import server/static.mjs（serveStatic）
//   · version / davEnv / davEnvOn / createSession / dropSession / getSession / sendSessionExpired
//     / roomStore / root / store 一律由 serve.mjs 注入（形参），本模块不 import js/room.mjs。
import { readBody, proxyDav } from './dav-proxy.mjs';
import { SCRAPE_SOURCES, scrapeOrderFor, scrapeThrottle, sourceBroken, markSourceBroken } from './scrape.mjs';
import { handleRoomHttp } from './rooms-http.mjs';
import { createCorrectionsApi } from './corrections.mjs';
import { createPlaylistsApi } from './playlists.mjs';
import { serveStatic } from './static.mjs';

// 路由表工厂：注入运行时依赖，返回 { handle(req, res) }。
//
// handle(req, res) 的返回值：
//   · true  → 请求已被消费（响应已写出）→ 调用方立刻 return；
//   · false → 表里没有一条匹配 → 由外层（serve.mjs）落 404。
//
// 每条 handler 的返回值：
//   · true  → 已消费；
//   · false → 没消费，继续往下匹配（只有 /api/room* 一种：
//              path 形如 /api/rooms 时 roomStore.handle 自己返回 false → 落静态文件段）。
export function createRouter({ version, davEnv, davEnvOn, createSession, dropSession, getSession, sendSessionExpired, roomStore, root, store, playlists = null, adminKey = '' }) {
  // /dav/<sid>/<路径>：sid 是 32 位小写十六进制（与搬迁前同一条正则）
  const DAV_SID_RE = /^\/dav\/([0-9a-f]{32})(\/.*)?$/;

  // 纠错面：报告的收件箱 + 曲库主人的处理台（依赖一律形参注入）
  const corrections = createCorrectionsApi({ store, roomStore, getSession, sendSessionExpired });
  // 歌单面（ADR-0049）：/api/playlists*（系统/自定义歌单、曲库元数据增量扫描）
  const playlistApi = playlists || createPlaylistsApi({ store, getSession, createSession, sendSessionExpired, adminKey });

  // 顺序表：与搬迁前 serve.mjs 的分支顺序逐字一致（自上而下，先匹配先处理）。
  const routes = [
    {
      id: '/version',
      match: (pathname) => pathname === '/version',
      handle: async ({ res }) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ version }));
        return true;
      }
    },
    {
      id: 'GET /dav/config',
      match: (pathname, req) => pathname === '/dav/config' && req.method === 'GET',
      handle: async ({ res }) => {
        // 只告诉页面「有没有配好、配的是哪个地址和用户名」，密码不出服务端
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        // hasUser / hasPass 是「服务器已经有一个了」：那种字段页面上就不用再要一遍
        res.end(JSON.stringify({
          configured: davEnvOn,
          url: davEnv.url || '',
          user: davEnv.user || '',
          hasUser: !!davEnv.user,
          hasPass: !!davEnv.pass
        }));
        return true;
      }
    },
    {
      id: 'POST /dav/session',
      match: (pathname, req) => pathname === '/dav/session' && req.method === 'POST',
      handle: async ({ req, res }) => {
        // JSON.parse 在 try 外：请求体不是合法 JSON 时往上抛（外层 catch 落 404）——与搬迁前一致
        const cfg = JSON.parse((await readBody(req)).toString('utf-8') || '{}');
        try {
          // 这条路由只有单机模式（index.html）用：不读 DAV 环境变量，全按页面里填的来
          const s = await createSession(cfg, { env: false });
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(s));
        } catch (e) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: e.message }));
        }
        return true;
      }
    },
    {
      id: 'DELETE /dav/session/<sid>',
      match: (pathname, req) => pathname.startsWith('/dav/session/') && req.method === 'DELETE',
      handle: async ({ res, url }) => {
        dropSession(url.pathname.split('/').pop());
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":true}');
        return true;
      }
    },
    {
      id: '/dav/<32hex>',
      match: (pathname) => DAV_SID_RE.test(pathname),
      handle: async ({ req, res, url }) => {
        // 把 /dav/<sid>/<路径> 转发给 WebDAV 服务器，原样透传 Range / Depth 等
        const dav = url.pathname.match(DAV_SID_RE);
        const sess = getSession(dav[1]);
        if (!sess) {
          // 410 而不是 404：页面据此判断「服务重启过了」，重建会话再试
          sendSessionExpired(res);
          return true;
        }
        let rel;
        try { rel = decodeURIComponent(dav[2] || '/'); } catch { rel = dav[2] || '/'; }
        if (rel.split('/').includes('..')) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('bad path');
          return true;
        }
        try {
          await proxyDav(req, res, sess, rel, url);
        } catch (e) {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }).end(String(e.message || e));
        }
        return true;
      }
    },
    {
      id: '/scrape',
      match: (pathname) => pathname === '/scrape',
      handle: async ({ res, url }) => {
        const term = (url.searchParams.get('term') || '').trim();
        const want = (url.searchParams.get('source') || 'auto').trim();
        if (!term) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, error: '缺少关键词' }));
          return true;
        }
        const order = want === 'auto' ? scrapeOrderFor(term) : [want];
        const tried = [];
        for (const name of order) {
          const fn = SCRAPE_SOURCES[name];
          if (!fn) continue;
          const broken = sourceBroken(name);
          if (broken) { tried.push({ source: name, error: broken.error, skipped: true }); continue; }
          try {
            await scrapeThrottle(name === 'itunes' ? 700 : 250);
            const items = await fn(term);
            tried.push({ source: name, count: items.length });
            if (items.length) {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, source: name, items, tried }));
              return true;
            }
          } catch (e) {
            const err = String(e?.message || e);
            markSourceBroken(name, err);
            tried.push({ source: name, error: err });
          }
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, source: '', items: [], tried }));
        return true;
      }
    },
    {
      id: '/api/room*',
      // 不限 method（音频/封面/POST|PUT 各自在 rooms-http.mjs 里判）
      match: (pathname) => pathname.startsWith('/api/room'),
      handle: async ({ req, res, url }) => {
        // 房间 HTTP 面（4d 搬出到 server/rooms-http.mjs）：音频/封面特例 + POST|PUT 的 handle 分发。
        // 返回 false = 这个请求没被消费掉 → 继续往下落静态文件段（与搬迁前的 fall-through 一致）。
        // SSE（/api/room/<id>/events）也走这一条：长连接不在这里包「写完就 return」，
        // 也不许挪到静态兜底之后 —— 顺序与搬迁前一致。
        return await handleRoomHttp({ req, res, url, roomStore, getSession, sendSessionExpired });
      }
    },
    {
      id: 'GET /api/corrections',
      // 纠错面（ADR-0022）：列这个曲库的纠错报告 —— 要带 x-dav-sid（曲库主人）
      match: (pathname, req) => pathname === '/api/corrections' && req.method === 'GET',
      handle: async ({ req, res }) => {
        await corrections.list(req, res);
        return true;
      }
    },
    {
      id: 'POST /api/corrections',
      // 提交一条纠错报告：房间客人报（roomId + pid）或单机模式自己报（rel + x-dav-sid）
      match: (pathname, req) => pathname === '/api/corrections' && req.method === 'POST',
      handle: async ({ req, res }) => {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf-8') || '{}'); } catch { body = {}; }
        await corrections.submit(req, res, body);
        return true;
      }
    },
    {
      id: 'POST /api/corrections/apply',
      // 处理一条：把值写回曲库的 <文件名>.json（要带 x-dav-sid）
      match: (pathname, req) => pathname === '/api/corrections/apply' && req.method === 'POST',
      handle: async ({ req, res }) => {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf-8') || '{}'); } catch { body = {}; }
        await corrections.apply(req, res, body);
        return true;
      }
    },
    {
      id: 'POST /api/corrections/ignore',
      // 忽略一条：主人说这条不算错，作废掉（不改曲库里的值，要带 x-dav-sid）
      match: (pathname, req) => pathname === '/api/corrections/ignore' && req.method === 'POST',
      handle: async ({ req, res }) => {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf-8') || '{}'); } catch { body = {}; }
        await corrections.ignore(req, res, body);
        return true;
      }
    },
    {
      id: '/api/playlists*',
      // 歌单面（ADR-0049）：/api/playlists 与 /api/playlists/<...> 都在这个路由里分派
      match: (pathname) => pathname === '/api/playlists' || pathname.startsWith('/api/playlists/'),
      handle: async ({ req, res, url }) => {
        await playlistApi.handle(req, res, url);
        return true;
      }
    },
    {
      id: '静态文件族（终端兜底）',
      match: () => true,
      handle: async ({ req, res, url }) => {
        // 静态文件族（4d 搬出到 server/static.mjs）：ENOENT / decodeURIComponent 的 URIError
        // 往上抛，由 serve.mjs 外层的 catch 统一落 404 —— 与搬迁前一致。
        await serveStatic({ req, res, url, root });
        return true;
      }
    }
  ];

  return {
    // 唯一入口：按顺序表逐条匹配，命中即处理。
    async handle(req, res) {
      const url = new URL(req.url, 'http://localhost');
      for (const route of routes) {
        if (!route.match(url.pathname, req)) continue;
        const consumed = await route.handle({ req, res, url });
        if (consumed) return true;
        // 没消费（/api/room* 的复数 fall-through）→ 继续往下匹配下一条
      }
      // 表里没有一条匹配（静态兜底恒真，正常走不到）→ 交回外层落 404
      return false;
    }
  };
}
