// WebDAV 代理面（SPEC 阶段 4 · 4c）：把 /dav/<sid>/... 转发给曲库（WebDAV 服务器），并提供曲库读取助手
// （读字节、找封面、列目录、读歌名）。顶层零副作用：不读 .env、不改 process.env、不建 Map/Set、不读 Date.now()、
// 不监听端口；会话（sid → {base,user,pass}）在 server/dav-session.mjs，助手经形参注入。
import { Readable } from 'node:stream';
import { parseId3, parseMp4, flacMeta, parseWav } from '../js/tags.js';
import { toSimplified, normText, splitName, titleMatch } from '../js/util.js';

export const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/><D:resourcetype/><D:getcontentlength/><D:getcontenttype/><D:getlastmodified/></D:prop></D:propfind>`;

// 路径分段编码：保留开头的 / 和结尾的 /，中间每段单独 encodeURIComponent
export function encodeRel(p) {
  const tail = p.endsWith('/') ? '/' : '';
  return p.split('/').filter((s) => s.length).map(encodeURIComponent).join('/') + tail;
}

// 文件名不是 UTF-8 的那些条目（曲库里 GBK / Big5 上传的老文件，在中文曲库里很常见）：
// PROPFIND 回的 href 是一串**原始字节**的百分号编码（`%C4%E3` 是「你」的 GBK 字节），
// `decodeURIComponent` 解它会抛 URIError ⇒ 只能保留解码前的样子当 rel。
// 但那样一来 `encodeRel` 会把 `%` 再编成 `%25`（`%25C4%25E3`）⇒ 路径对不上 ⇒ 明明在曲库里
// 却永远 404 / 502（线上真实事故：曲库 264 首里有一首永远切不出来，那一轮整段静音）。
// 所以：这类 rel 直接记住它**原样的请求路径**，请求时照抄（见 davPathOf）。
//
// 为什么用一张表，而不是让 encodeRel 自己认出 %XX：真假分不开 —— 文件名里本来就可能
// 有个字面的 `%41`。表里有的照抄、没有的照常编码，两种都不会错。
const RAW_PATH = new Map();
const RAW_PATH_MAX = 5000;   // 进程级的一张表，别让它无限长（一份曲库的量级远小于这个数）

// rel（曲库里的相对路径，我们的身份标识）→ 真正该请求的路径。
// 绝大多数条目就是 encodeRel(rel)；解码失败的那些是 href 里的原始那一段。
//
// PROPFIND 的 href 是 XML 文本 ⇒ 名字里的 `&` `<` `>` `'` `"` 都以实体出现（`&amp;` / `&#38;`）。
// 先把实体解回字符，再谈百分号编码 —— 顺序反了就是双重编码：线上 `梦醒时分 - 伍佰 & China Blue.mp3`
// 被读成 `伍佰 &amp; China Blue`，请求时成了 `%26amp%3B` ⇒ 永远 404（那一轮静音）。
export function unescapeXml(text) {
  let v = String(text == null ? '' : text);
  if (v.indexOf('&') < 0) return v;
  // 数字实体先做（&#38; / &#x26; 两种写法），再做命名实体 —— 否则 `&amp;#38;` 会被解两次。
  v = v.replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => codePoint(parseInt(hex, 16), m));
  v = v.replace(/&#(\d+);/g, (m, dec) => codePoint(parseInt(dec, 10), m));
  return v.replace(/&(amp|lt|gt|quot|apos);/g, (m, name) => ({
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  })[name] || m);
}

// 码点 → 字符；越界就把原文还回去（不拿一个坏实体毁掉整个列库）。
function codePoint(n, fallback) {
  try {
    if (!isFinite(n) || n < 0 || n > 0x10ffff) return fallback;
    return String.fromCodePoint(n);
  } catch { return fallback; }
}

export function davPathOf(rel) {
  const key = String(rel == null ? '' : rel);
  const raw = RAW_PATH.get(key);
  return raw != null ? raw : encodeRel(key);
}

// 这一条是不是走原始路径的（体检脚本 / 测试用）
export function isRawRel(rel) {
  return RAW_PATH.has(String(rel == null ? '' : rel));
}

// 记下一条「原始路径就是请求路径」的条目（只给字面量一张表，上限见上）
// 顺手把它派生出来的兄弟路径也记上：旁边那份刮削结果（.json）与同名封面（.jpg）。
// 派生规则与 davReadSidecar / coverCandidates 一致 —— 不然它们会重新拼一次路径、又变成 %25。
function rememberRawPath(rel) {
  if (!rel) return;
  const put = (k) => {
    if (!k) return;
    if (RAW_PATH.size >= RAW_PATH_MAX) RAW_PATH.delete(RAW_PATH.keys().next().value);
    RAW_PATH.set(k, k);
  };
  put(rel);
  const stem = rel.replace(/\.[^./]+$/, '');
  put(`${stem}.json`);
  put(`${stem}.jpg`);
}

// 给人看/给歌名用的路径：能按 UTF-8 解就按 UTF-8，解不开（GBK 等老编码）就用 GBK 试一次。
// **只影响显示**（歌名、页面上的文件名），不影响请求 —— 请求走 davPathOf。
export function displayRel(rel) {
  const s = String(rel == null ? '' : rel);
  try { return decodeURIComponent(s); } catch { /* 不是 UTF-8：往下走 */ }
  try {
    const bytes = [];
    for (let i = 0; i < s.length; i += 1) {
      const hex = s.slice(i + 1, i + 3);
      if (s[i] === '%' && /^[0-9A-Fa-f]{2}$/.test(hex)) { bytes.push(parseInt(hex, 16)); i += 2; } else bytes.push(s.charCodeAt(i) & 0xff);
    }
    const txt = new TextDecoder('gbk', { fatal: false }).decode(Buffer.from(bytes));
    if (txt && !txt.includes('\uFFFD')) return txt;
  } catch { /* 没有 GBK 解码器：原样返回 */ }
  return s;
}
export function basicAuth(user, pass) {
  return 'Basic ' + Buffer.from(`${user || ''}:${pass || ''}`).toString('base64');
}
// 读整个响应体：连接中途被掐时，undici 会在响应流上抛 'error' 事件，没有监听器会变成未捕获异常 → 先挂一个空的监听器，再让 arrayBuffer() 把错误抛出来
export async function readBodySafely(res) {
  try {
    if (res.body && typeof res.body.on === 'function') res.body.on('error', () => {});
    return Buffer.from(await res.arrayBuffer());
  } catch (e) {
    throw new Error(`读取响应体失败：${e?.message || e}`);
  }
}
// 某些 NAS 的 TLS 握手不稳（第一次连会被掐掉），失败就重试几次。单次请求：只给「等响应头」设超时，响应头到了之后就让它慢慢流（音频不能中途被掐）
//
// 超时定 5 秒：曲库在局域网里，等它回一个响应头不该超过 5 秒 —— 慢 NAS 上再等下去
// 只会把「抽歌」「读歌长」这些关键路径拖成一分钟起步（用户实测：25 秒一次太长了）。
// 5 秒也只掐「等响应头」：头到了之后音频可以慢慢流（掐在半路最难受）。
export async function fetchUpstream(url, init = {}, timeoutMs = 5000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(new Error('请求超时')), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    clearTimeout(timer);
    return res;
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}
// 重试 3 次：单次 5 秒 × 3 次 ⇒ 最坏约 17 秒（含退避）。
// 原来 6 次 × 25 秒 ≈ 165 秒，抽歌时房间要干等那么久；现在失败得快，报错也比用户先看到。
// 「TLS 几十秒后自愈」那条路基本走不到了（每次都被 5 秒掐断）—— 宁可早点失败。
// timeoutMs 可以单独放宽给「读整首歌」那种大请求（切片分析要用）：超时掐的是「等第一个字节」，
// 头到了之后正文可以慢慢流。
export async function fetchRetry(url, init = {}, tries = 3, timeoutMs = 5000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fetchUpstream(url, init, timeoutMs);
    } catch (e) {
      last = e;
      // 上游的 TLS 握手偶尔会被掐断，这种错误值得再等一会儿（退避比单次超时更重要）
      const tls = /TLS|socket disconnected|handshake|ECONNRESET/i.test(e?.cause?.message || e?.message || '');
      const wait = 700 * (i + 1) + (tls ? 2000 : 0);
      if (i < tries - 1) await new Promise((r) => setTimeout(r, wait));
    }
  }
  const cause = last?.cause?.message ? `（${last.cause.message}）` : (last?.message ? `（${last.message}）` : '');
  throw new Error(`连不上 WebDAV 服务器${cause}`);
}
export async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

// 把 /dav/<sid>/<路径> 转发给 WebDAV 服务器，原样透传 Range / Depth 等
export async function proxyDav(req, res, sess, rel, url) {
  const method = req.method;
  const target = sess.base + davPathOf(rel.replace(/^\//, ''));
  const headers = { authorization: basicAuth(sess.user, sess.pass) };
  for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since', 'depth', 'content-type', 'accept']) {
    const v = req.headers[h]; if (v) headers[h] = v;
  }

  let body;
  if (method !== 'GET' && method !== 'HEAD') {
    body = await readBody(req);
    headers['content-length'] = String(body.length);
  }

  // PUT ?from=<图片地址> → 由本机下载那张图再写进曲库（浏览器抓不到跨域图片的字节）
  const from = url.searchParams.get('from');
  if (method === 'PUT' && from) {
    // 下载封面：连接中途被掐也要重试（iTunes 的 CDN 偶尔会断），且绝不能把服务带崩
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const src = await fetchRetry(from, { redirect: 'follow' });
        if (!src.ok) throw new Error(`下载封面失败（${src.status}）`);
        body = await readBodySafely(src);
        headers['content-type'] = src.headers.get('content-type') || 'image/jpeg';
        headers['content-length'] = String(body.length);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
      }
    }
    if (lastErr) throw lastErr;
  }

  const upstream = await fetchRetry(target, { method, headers, body, redirect: 'follow' });
  const out = {};
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'dav', 'allow']) {
    const v = upstream.headers.get(h); if (v) out[h] = v;
  }
  // 同一个文件浏览器要拿不止一次（媒体流一次、算副歌起点又一次）：让它进 HTTP 缓存，第二次就是本地命中，不再从 NAS 上重下一遍。歌是只读的，缓存一天很安全。
  // 但 **.json 侧车是会变的元数据**（主人随时能在纠错列表里改它）⇒ 缓存一天会让浏览器
  // 一直拿着改之前的歌名，页面上看着像「纠错没生效」（ADR-0022）⇒ 侧车不进缓存。
  if (upstream.status === 200 || upstream.status === 206) {
    out['cache-control'] = /\.json$/i.test(rel) ? 'no-store' : 'private, max-age=86400';
  }
  res.writeHead(upstream.status, out);
  if (method === 'HEAD' || !upstream.body) { res.end(); return; }
  // NAS 偶尔会把连接掐掉（undici 报 UND_ERR_SOCKET）→ 流上的 error 必须接住，否则会变成未捕获异常，整个服务挂掉
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', (e) => { if (process.env.DEBUG_DAV) console.log('[dbg] 代理流出错', String(e?.message || e), e?.code); try { res.destroy(); } catch {} });
  res.on('error', (e) => { if (process.env.DEBUG_DAV) console.log('[dbg] 代理响应出错', String(e?.message || e)); try { stream.destroy(); } catch {} });
  // 客户端放弃（换歌时掐掉媒体请求）→ 必须把上游也掐掉，否则上游连接会一直挂着，播几十首后 NAS 的连接数被打满，新歌就再也取不到了
  res.on('close', () => {
    if (!res.writableEnded) { if (process.env.DEBUG_DAV) console.log('[dbg] 客户端断开，掐掉上游'); try { stream.destroy(); } catch {} }
  });
  if (process.env.DEBUG_DAV) {
    let n = 0;
    stream.on('data', (c) => { n += c.length; });
    stream.on('end', () => console.log('[dbg] 代理读完', n, '字节，上游', upstream.status, JSON.stringify(out)));
    res.on('finish', () => console.log('[dbg] 响应结束', n, '字节'));
  }
  stream.pipe(res);
}

const AUDIO_RE = /\.(mp3|m4a|m4b|flac|ogg|oga|opus|wav|aac|wma|ape|aiff|alac)$/i;
const COVER_NAMES = ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg'];
// 读一段字节（Range）。timeoutMs：等第一个字节的上限；读整首歌（切片分析）要放宽一点 ——
// NAS 转起来慢一点就掐掉的话，切片直接失败（502）、这一段没声音：服务端不再有「放整首」那条降级路。
export async function davRead(sess, rel, range, timeoutMs = 5000) {
  const headers = { authorization: basicAuth(sess.user, sess.pass) };
  if (range) headers.range = range;
  const res = await fetchRetry(sess.base + davPathOf(rel), { headers }, 3, timeoutMs);
  if (!res.ok && res.status !== 206) throw new Error(`读取失败（${res.status}）`);
  return new Uint8Array(await readBodySafely(res));
}
// 封面图的候选：这首歌自己的 <文件名>.jpg，再找文件夹里的代表封面
export function coverCandidates(rel) {
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
  const stem = rel.replace(/\.[^.]+$/, '');
  return [`${stem}.jpg`, ...COVER_NAMES.map((n) => dir + n)];
}
// 曲库里有没有这个文件
export async function davExists(sess, rel) {
  try {
    const res = await fetchRetry(sess.base + davPathOf(rel), { method: 'HEAD', headers: { authorization: basicAuth(sess.user, sess.pass) } });
    return res.ok || res.status === 206;
  } catch {
    return false;
  }
}
// 递归列出曲库里的音频文件（相对路径）
export async function davListFiles(sess) {
  return (await davListEntries(sess)).map((e) => e.rel);
}

// 同 davListFiles，但每条带一个文件/侧车指纹（大小+修改时间），歌单元数据增量扫描用：
// 指纹没变就不重读标签（ADR-0049）。侧车 <文件名>.json 跟音频在同一目录的 PROPFIND 响应里，顺手记下。
export async function davListEntries(sess) {
  const out = [];
  const sidecars = new Map();
  const seen = new Set();
  // 两种基准：解码后的（跟解得开的 href 比）与编码后的（跟解不开的 href 比）。
  // 曲库路径本身也可能带中文（`/共享给我/Music/`）⇒ 两种都得有。
  let basePath = '';
  let basePathRaw = '';
  try {
    const u = new URL(sess.base);
    basePath = decodeURIComponent(u.pathname);
    basePathRaw = u.pathname;
  } catch {}
  async function walk(rel, depth) {
    if (depth > 8 || seen.has(rel)) return;
    seen.add(rel);
    let res;
    try {
      res = await fetchRetry(sess.base + davPathOf(rel), {
        method: 'PROPFIND',
        headers: { depth: '1', authorization: basicAuth(sess.user, sess.pass), 'content-type': 'application/xml; charset=utf-8' },
        body: PROPFIND_BODY
      });
    } catch {
      return;
    }
    if (!res.ok && res.status !== 207) return;
    const xml = (await readBodySafely(res)).toString('utf-8');
    const blocks = xml.split(/<[^>]*response[^>]*>/i).slice(1);
    for (const b of blocks) {
      // href 是 XML 文本里的值：文件名里的 `&` 在响应里写成 `&amp;`（还有 `<` `>` `'` 与 `&#38;` 这类）。
      // 不先把实体解回字符，文件名就成了「伍佰 &amp; China Blue」⇒ 请求时 `&` 被编成 `%26` 再拼上
      // 字面 `amp;` ⇒ 必然 404（线上：`梦醒时分 - 伍佰 & China Blue.mp3` 一直是 502 / 404）。
      const href = unescapeXml((b.match(/<[^>]*href[^>]*>([^<]*)<\/[^>]*href>/i) || [])[1]);
      if (!href) continue;
      const hrefPath = href.split('?')[0];
      // 解不开 = 文件名不是 UTF-8（GBK 等老编码）⇒ 保留百分号形式，并记住它就是**请求路径本身**
      let p;
      let raw = false;
      try { p = decodeURIComponent(hrefPath); } catch { p = hrefPath; raw = true; }
      const base = raw ? basePathRaw : basePath;
      if (base && !p.startsWith(base)) continue;
      const child = base ? p.slice(base.length) : p.replace(/^\/+/, '');
      if (!child) continue;
      if (raw) rememberRawPath(child);
      const isDir = /<[^>]*collection\s*\/?>/i.test(b);
      if (isDir) { await walk(child, depth + 1); continue; }
      // 文件的修改时间与大小（有的服务器不吐这两项 ⇒ 空串，扫描会当作「指纹不明」重读）
      const lastmod = unescapeXml((b.match(/<[^>]*getlastmodified[^>]*>([^<]*)<\/[^>]*getlastmodified>/i) || [])[1] || '');
      const len = unescapeXml((b.match(/<[^>]*getcontentlength[^>]*>([^<]*)<\/[^>]*getcontentlength>/i) || [])[1] || '');
      const fp = `${lastmod}|${len}`;
      if (/\.json$/i.test(child)) {
        sidecars.set(child, fp);
      } else if (AUDIO_RE.test(child)) {
        out.push({ rel: child, self: fp });
      }
    }
  }
  await walk('', 0);
  return out.map((e) => {
    const side = sidecars.get(e.rel.replace(/\.[^./]+$/, '.json')) || '';
    return { rel: e.rel, fingerprint: `${e.self}|${side}` };
  });
}

// 读歌名（猜歌要拿它判对错）：mp3/mp4 直接读文件头，flac 按 metadata block 精确取。歌旁边的刮削结果（<文件名>.json，单机模式刮完会写回曲库）：换台设备、换浏览器也能用
export async function davReadSidecar(sess, rel) {
  try {
    const jsonRel = rel.replace(/\.[^./]+$/, '.json');
    const buf = await davRead(sess, jsonRel, '');
    const j = JSON.parse(new TextDecoder('utf-8').decode(buf));
    if (!j || typeof j !== 'object') return null;
    // `order` 是刮削时用的文件名次序：它比页面上传过来的「默认次序」更可信（以前这里拿页面的次序去比，不一样就把歌名歌手都清空 —— 页面上没有存过次序时默认是 'artist'，跟曲库里的 'title' 永远对不上，结果歌名歌手整个反过来了）
    return {
      order: j.order === 'title' ? 'title' : (j.order === 'artist' ? 'artist' : ''),
      title: String(j.title || ''),
      artist: String(j.artist || ''),
      album: String(j.album || ''),
      year: Number(String(j.year || '').match(/\d{4}/)?.[0]) || 0,
      duration: Math.round(Number(j.duration) || 0),
      // by='manual' = 主人手动纠过的（ADR-0022）：这份 json 里的值比内嵌标签和线上刮削都准
      by: j.by === 'manual' ? 'manual' : '',
    };
  } catch { return null; }
}

// wav：没有标签页，时长只能从 RIFF 头里算。扩展名给个线索、魔数才是判据（两者都认，不能只信扩展名 —— 改过名的文件也得读出来；反过来，光看扩展名也不会瞎认）。
export function looksLikeWav(rel, head) {
  if (/\.(wav|wave)$/i.test(String(rel || ''))) return true;
  if (!head || head.length < 12) return false;
  return head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46      // 'RIFF'
    && head[8] === 0x57 && head[9] === 0x41 && head[10] === 0x56 && head[11] === 0x45;      // 'WAVE'
}

// 这首歌的信息：先读文件里的内嵌标签，缺的再看曲库里写回的 <文件名>.json，最后才从文件名猜（单机模式刮削时会记住「歌手 - 歌名」还是「歌名 - 歌手」）。
export async function davReadTitle(sess, rel, order) {
  const out = { title: '', artist: '', album: '', year: 0, duration: 0, order: '' };
  // 文件本身读不读得到（区别于「读到了但没标签」）：
  // 抽歌时靠这一栏把「曲库里的死文件」认出来并换一首（线上真实事故：一个文件 PROPFIND 列得出、
  // GET 永远 404 ⇒ 那一首歌 45 秒静音 + 三个起点全是 0:00 + 换歌门硬等 8 秒）。
  // 读不到时仍然往下走：曲库旁边那份 json（刮削结果）也许能救回来。
  let readable = false;
  try {
    const head = await davRead(sess, rel, 'bytes=0-262143');
    readable = true;
    let meta = null;
    if (head.length >= 4 && head[0] === 0x66 && head[1] === 0x4c && head[2] === 0x61 && head[3] === 0x43) {
      meta = await flacMeta(rel, (r, range) => davRead(sess, r, range));
    } else {
      const id3 = parseId3(head);
      meta = (id3 && id3.title) ? id3 : null;
      if (!meta) {
        const mp4 = parseMp4(head);
        if (mp4 && mp4.title) meta = mp4;
      }
    }
    // wav 没有标签页：时长只能自己算（挂在 flac/id3/mp4 分派之后，算不出来就当未知）
    if (!meta && looksLikeWav(rel, head)) {
      const dur = parseWav(head);
      if (dur > 0) meta = { duration: dur };
    }
    if (meta) {
      out.title = meta.title || '';
      out.artist = meta.artist || '';
      out.album = meta.album || '';
      out.year = Number(String(meta.year || '').match(/\d{4}/)?.[0]) || 0;
      out.duration = Math.round(meta.duration || 0);
    }
  } catch {}
  out.readable = readable;
  const side = await davReadSidecar(sess, rel);
  if (side) {
    if (side.by === 'manual') {
      // 主人手动纠过的歌（ADR-0022）：他改过的四个值就是准的 —— 比文件里的内嵌标签、也比线上刮出来的准。
      // 专辑没让他改 ⇒ 还是标签的算（曲库里的 json 也留着专辑，照抄）。
      out.title = side.title;
      out.artist = side.artist;
      out.album = out.album || side.album;
      out.year = side.year;
      out.duration = side.duration || out.duration;
    } else {
      out.title = out.title || side.title;
      out.artist = out.artist || side.artist;
      out.album = out.album || side.album;
      out.year = out.year || side.year;
      out.duration = out.duration || side.duration;
    }
  }
  // 曲库里的 json 可能是早先刮的（繁体），也可能把歌手写成了歌名 → 这里统一收一遍
  out.title = toSimplified(out.title || '');
  out.artist = toSimplified(out.artist || '');
  out.album = toSimplified(out.album || '');
  if (out.artist && out.title && normText(out.artist) === normText(out.title)) out.artist = '';

  // 文件名次序：标签（或曲库里的 json）给出的歌名能对上文件名的哪一边，就以哪边为准。页面上传过来的 `order` 只是兜底 —— 那是它 localStorage 里的值，没设过就永远是默认的 'artist'。
  // 文件名走 displayRel：非 UTF-8 的条目 rel 是百分号形式，直接拿去拆「歌手 - 歌名」得到的是乱码。
  const stem = String(displayRel(rel)).split('/').pop().replace(/\.[^.]+$/, '');
  const after = splitName(stem, 'artist').title;   // 破折号右边
  const before = splitName(stem, 'title').title;   // 破折号左边
  let detected = '';
  if (out.title && after !== before) {
    if (titleMatch(out.title, after) && !titleMatch(out.title, before)) detected = 'artist';
    else if (titleMatch(out.title, before) && !titleMatch(out.title, after)) detected = 'title';
  }
  out.order = detected || (side && side.order) || (order === 'title' ? 'title' : 'artist');
  if (!out.title || !out.artist) {
    const named = splitName(stem, out.order);
    out.title = out.title || named.title;
    out.artist = out.artist || named.artist;
  }
  if (out.artist && normText(out.artist) === normText(out.title)) out.artist = '';
  return out;
}

// 把曲库里的一个文件读出来给前端（封面）
export async function davSend(sess, rel, res, opts = {}) {
  const upstream = await fetchRetry(sess.base + davPathOf(rel), { method: 'GET', headers: { authorization: basicAuth(sess.user, sess.pass) } });
  if (!upstream.ok) { res.writeHead(upstream.status, {}); res.end(); return; }
  const out = {};
  for (const h of ['content-type', 'content-length', 'etag', 'last-modified']) {
    const v = upstream.headers.get(h); if (v) out[h] = v;
  }
  // 封面这种不会变的东西让浏览器自己留着（每个页面上它要被设好几次 src）
  if (opts.cacheable) out['cache-control'] = 'private, max-age=86400';
  res.writeHead(200, out);
  if (!upstream.body) { res.end(); return; }
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => { try { res.destroy(); } catch {} });
  res.on('error', () => { try { stream.destroy(); } catch {} });
  res.on('close', () => { if (!res.writableEnded) { try { stream.destroy(); } catch {} } });
  stream.pipe(res);
}
