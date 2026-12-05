// WebDAV 会话：会话表（sid → {base, user, pass}，只在内存里，重启即失效）
// + 「注册一个会话」（先 PROPFIND 验一次账号密码，再把 sid 交给页面）
// + 会话失效时的 410 响应助手（不是 404：页面据此判断「服务重启过了」，重建会话再试）。
//
// DAV 客户端的助手（encodeRel / basicAuth / PROPFIND_BODY / fetchRetry / readBodySafely）
// 由调用方注入：它们属于 DAV 代理面（server/dav-proxy.mjs），本模块不重复实现。
import { randomBytes } from 'node:crypto';

// 已注册的 WebDAV 会话：sid → {base, user, pass}（只存在内存里，重启即失效）
// davEnv：服务端环境变量里的曲库（DAV_URL / DAV_USER / DAV_PASS），形状与原来一致。
// dav：DAV 客户端助手，见文件头说明。
export function createSessionStore({ davEnv, dav }) {
  const { encodeRel, basicAuth, propfindBody, fetchRetry, readBodySafely } = dav;
  const sessions = new Map();

  // 注册一个 WebDAV 会话：先 PROPFIND 一次验账号密码，再把 sid 交给页面
  // 没给地址就用服务端环境变量里的（DAV_URL / DAV_USER / DAV_PASS）
  async function createSession(cfg, { env = true } = {}) {
    // 逐项合并：页面只补了地址，账号密码就用环境变量里的（反过来也一样）。
    // env: false 时不碰环境变量 —— 单机模式（index.html）只用页面里填的曲库，见下面的 /dav/session。
    cfg = env
      ? {
        url: String(cfg?.url || '').trim() || davEnv.url,
        user: String(cfg?.user || '').trim() || davEnv.user,
        pass: cfg?.pass || davEnv.pass
      }
      : {
        url: String(cfg?.url || '').trim(),
        user: String(cfg?.user || '').trim(),
        pass: cfg?.pass || ''
      };
    if (env === false && !cfg.url) throw new Error('单机模式用的是页面上填的曲库：先填曲库地址和账号（服务器环境变量里的曲库只给单排 / 拍卖模式用）');
    const raw = String(cfg?.url || '').trim();
    if (!/^https?:\/\//i.test(raw)) throw new Error('曲库地址必须以 http:// 或 https:// 开头');
    let u;
    try { u = new URL(raw); } catch { throw new Error('曲库地址不是合法 URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只支持 http / https');
    let decodedPath;
    try { decodedPath = decodeURIComponent(u.pathname); } catch { decodedPath = u.pathname; }
    u.pathname = encodeRel(decodedPath);
    if (!u.pathname.endsWith('/')) u.pathname += '/';
    u.search = '';
    u.hash = '';
    const base = u.toString();

    const probe = await fetchRetry(base, {
      method: 'PROPFIND',
      headers: { depth: '0', authorization: basicAuth(cfg.user, cfg.pass), 'content-type': 'application/xml; charset=utf-8' },
      body: propfindBody
    });
    if (probe.status === 401 || probe.status === 403) throw new Error(`用户名或密码不对（服务器返回 ${probe.status}）。密码确实没输错的话，多半是：账号被锁（连续登录失败太多次）、密码被改了，或者这个用户在 NAS 上没有 WebDAV 权限。`);
    if (!probe.ok && probe.status !== 207) throw new Error(`服务器返回 ${probe.status}`);
    await readBodySafely(probe).catch(() => {});

    const sid = randomBytes(16).toString('hex');
    sessions.set(sid, { base, user: cfg.user || '', pass: cfg.pass || '' });
    return { sid, base };
  }

  // 查会话（查不到 = 会话失效 → 410）
  function getSession(sid) {
    return sessions.get(sid);
  }

  // 丢会话（房间一个人都不剩时 / DELETE /dav/session/<sid> 时）
  function dropSession(sid) {
    return sessions.delete(sid);
  }

  return { createSession, getSession, dropSession };
}

// 会话失效 → 410（不是 404）：页面据此判断「服务重启过了」，重建会话再试
// 响应体与状态码逐字不变（'session expired' + text/plain; charset=utf-8）。
export function sendSessionExpired(res) {
  res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end('session expired');
}
