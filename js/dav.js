// WebDAV 曲库客户端：连接、扫描、整库刮削、封面与刮削信息写回。
// 单机模式（index.html）、单排模式（solo.html）、拍卖模式（bid.html）共用这一份。
import { lsGet, lsSet, encodePath, fileStem, extOf, splitName, titleMatch, normText, toSimplified } from './util.js';
import { parseId3, parseMp4, flacMeta } from './tags.js';
import { scrapeMeta } from './scrape.js';

// 曲库的文件名是「歌手 - 歌名」还是「歌名 - 歌手」：两种命名都有人用，光看名字猜不出来。
// 每次读到带标签的歌就顺手学一次（标签里的歌名对得上哪一边），也可以由「音源设置」里手动指定。
const LS_NAMEORDER = 'guess-the-song.nameorder';
export const nameOrder = () => (lsGet(LS_NAMEORDER) === 'title' ? 'title' : 'artist');
export const setNameOrder = (o) => lsSet(LS_NAMEORDER, o === 'title' ? 'title' : 'artist');
const rememberNameOrder = (o) => setNameOrder(o);

export const AUDIO_EXT = ['.mp3', '.m4a', '.m4b', '.flac', '.ogg', '.oga', '.opus', '.wav',
  '.aac', '.wma', '.ape', '.aiff', '.alac', '.mp4', '.weba', '.mka'];
export const SIDECARS = ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg'];
// 扩展名不认得、但明显是音频的（例如 xxx.flac.~#0 这种复制中的临时文件）
const AUDIO_LIKE = /\.(flac|mp3|m4a|m4b|ogg|oga|opus|wav|aac|wma|ape|aiff|alac)([.~_\-].*)?$/i;
const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<D:propfind xmlns:D="DAV:"><D:prop><D:displayname/><D:getcontentlength/>' +
  '<D:getlastmodified/><D:resourcetype/></D:prop></D:propfind>';

export const LS_DAV = 'guess-the-song.dav';                 // {url, user, pass}
export const LS_DAV_LIB = 'guess-the-song.dav.library';     // {base, files[], at}
export const LS_DAV_META = 'guess-the-song.dav.meta';       // {相对路径: {title, artist, ...}}
export const LS_DAV_SCRAPED = 'guess-the-song.dav.scraped'; // {base, count, at} —— 整库刮削完成的标记
// 元数据缓存版本：缓存结构变了就 +1，旧缓存作废
// 6：标签解析修好了（js/tags.js 少导入 b64 ⇒ 带封面帧的文件标签全读不出来）⇒
//    以前存下来的歌名 / 歌手有一部分是拿文件名猜的（还猜反了）⇒ 全部重来一遍。
const META_V = 6;

export function createDavClient(opts = {}) {
  const onStatus = opts.onStatus || (() => {});
  const onBusy = opts.onBusy || (() => {});
  const onInfo = opts.onInfo || (() => {});
  const onMissing = opts.onMissing || (() => {});

  const c = {
    sid: null,
    base: '',
    library: [],
    bag: [],
    pool: null,          // 歌单抽歌池（rels）；null = 整库随机。空数组也是「歌单是空的」，不回落到整库（ADR-0049）
    metaCache: lsGet(LS_DAV_META) || {},
    scanSkipped: [],
    scraping: false,
    // 主人手动纠过的歌（ADR-0022）：曲库内相对路径的集合。
    // 刮削（特别是「重新刮削」）要跳过它们 —— 主人改过的值不能被线上刮的那份盖掉。
    manual: new Set(),
  };

  /* ---------- 连接 ---------- */
  function cfg() {
    const s = lsGet(LS_DAV) || {};
    return { url: (s.url || '').trim(), user: (s.user || '').trim(), pass: s.pass || '' };
  }
  async function session() {
    if (c.sid) return c.sid;
    const cf = cfg();
    // 单机模式只用页面上填的曲库，**不**读服务端的环境变量（那是给单排 / 拍卖模式用的）
    if (!cf.url) throw new Error('先在上面填曲库文件夹地址和账号，再点「连接并扫描」');
    const body = cf;
    const res = await fetch('/dav/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.sid) {
      throw new Error(data.error || `连接失败（HTTP ${res.status}）`);
    }
    c.sid = data.sid;
    c.base = data.base || '';
    return c.sid;
  }
  async function dropSession() {
    if (!c.sid) return;
    try { await fetch('/dav/session/' + c.sid, { method: 'DELETE' }); } catch { /* ignore */ }
    c.sid = null;
  }
  function src(rel) { return `/dav/${c.sid}/${encodePath(rel)}`; }
  // 服务重启过之后旧的会话 id 就失效了（代理返回 410）→ 重新建一个会话再试一次，
  // 否则后面每首歌的请求都会 404，扫描看起来就是「一直转、还老出错」
  async function fetchD(url, o = {}) {
    let res = await fetch(url, o);
    if (res.status === 410) {
      c.sid = null;
      await session();
      const url2 = url.replace(/^\/dav\/[0-9a-f]{32}/, `/dav/${c.sid}`);
      res = await fetch(url2, o);
    }
    return res;
  }

  /* ---------- 目录扫描 ---------- */
  function parsePropfind(xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    let nodes = Array.from(doc.getElementsByTagNameNS('DAV:', 'response'));
    if (!nodes.length) nodes = Array.from(doc.getElementsByTagName('response'));
    const out = [];
    const basePath = c.base ? decodeURIComponent(new URL(c.base).pathname) : '/';
    for (const n of nodes) {
      const hrefEl = n.getElementsByTagNameNS('DAV:', 'href')[0] || n.getElementsByTagName('href')[0];
      if (!hrefEl) continue;
      let path = hrefEl.textContent.trim();
      try { path = decodeURIComponent(new URL(path, 'http://x').pathname); } catch { path = decodeURIComponent(path); }
      if (!path.startsWith(basePath)) continue;
      // 去掉首尾的 /：目录自带的 href 结尾可能是 /，统一成不带尾斜杠的相对路径
      const rel = path.slice(basePath.length).replace(/^\/+/, '').replace(/\/+$/, '');
      if (!rel) continue;
      const rt = n.getElementsByTagNameNS('DAV:', 'resourcetype')[0] || n.getElementsByTagName('resourcetype')[0];
      let isDir = false;
      if (rt) {
        const kids = rt.getElementsByTagName('*');
        for (const k of kids) if (k.localName === 'collection') { isDir = true; break; }
      }
      out.push({ rel, dir: isDir });
    }
    return out;
  }
  async function list(relDir) {
    await session();
    const res = await fetchD(`/dav/${c.sid}/${encodePath(relDir)}`, {
      method: 'PROPFIND', headers: { Depth: '1' }, body: PROPFIND_BODY,
      signal: AbortSignal.timeout(20000)
    });
    if (res.status !== 207 && !res.ok) throw new Error(`PROPFIND 返回 ${res.status}`);
    return parsePropfind(await res.text());
  }
  async function scan() {
    const files = [];
    const skipped = [];          // 像音频但扩展名不认得的文件
    const queue = [''];
    const seen = new Set();
    const worker = async () => {
      while (queue.length) {
        const dir = queue.shift();
        if (seen.has(dir)) continue;
        seen.add(dir);
        let items = [];
        try { items = await list(dir); } catch { continue; }
        for (const it of items) {
          if (it.dir) queue.push(it.rel);
          else if (AUDIO_EXT.includes(extOf(it.rel))) files.push(it.rel);
          else if (AUDIO_LIKE.test(it.rel)) skipped.push(it.rel);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    c.scanSkipped = skipped;
    return files;
  }
  // 被跳过的「像音频」文件提示（例如复制到一半的 xxx.flac.~#0）
  function skipHint() {
    if (!c.scanSkipped.length) return '';
    const n = c.scanSkipped.length;
    const one = c.scanSkipped[0].split('/').pop();
    return ` · ⚠ 有 ${n} 个像音频但扩展名不对的文件被跳过（例：${one}）—— 复制完成后改成 .flac 之类的正常扩展名就能识别`;
  }
  function pickFile() {
    const src = c.pool === null ? c.library : c.pool;
    if (!src.length) return null;
    if (!c.bag.length) {
      c.bag = src.slice();
      for (let i = c.bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [c.bag[i], c.bag[j]] = [c.bag[j], c.bag[i]];
      }
    }
    return c.bag.pop();
  }

  /* ---------- 读文件 ---------- */
  async function bytes(rel, range) {
    await session();
    const res = await fetchD(src(rel), { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(20000) });
    if (!res.ok && res.status !== 206) throw new Error(`读取失败（${res.status}）`);
    if (res.status === 200 && range) {
      // 有些 WebDAV 服务器不支持 Range：它把整个文件都发过来了。
      // 这里跳过不要的开头、只读需要的字节就读够断开，别把几十兆的整首拉下来。
      const m = String(range).match(/bytes=(\d+)-(\d+)/);
      const start = m ? Number(m[1]) : 0;
      const want = m ? Number(m[2]) - start + 1 : 65536;
      return await readHead(res, start, want);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
  // 跳过前 skip 个字节，再读 want 个字节，然后断开
  async function readHead(res, skip, want) {
    if (!res.body) {
      const all = new Uint8Array(await res.arrayBuffer());
      return all.subarray(skip, skip + want);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0, skipped = 0;
    try {
      while (got < want) {
        const { done, value } = await reader.read();
        if (done) break;
        let v = value;
        if (skipped < skip) {
          const drop = Math.min(skip - skipped, v.length);
          skipped += drop;
          v = v.subarray(drop);
          if (!v.length) continue;
        }
        chunks.push(v);
        got += v.length;
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    const out = new Uint8Array(got);
    let off = 0;
    for (const ch of chunks) { out.set(ch, off); off += ch.length; }
    return out;
  }
  function dir(rel) { return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : ''; }

  /* ---------- 曲库里的刮削结果（<文件名>.json） ---------- */
  function metaName(rel) { return fileStem(rel) + '.json'; }
  // 读曲库里的侧车（<文件名>.json）。
  // 「本来就没有」(404) 和「读不到」（超时 / 断网 / 5xx / 不是 JSON）要分开：
  // 分不清的话，就会把「读不到」当成「主人没纠过」→ 照旧刮一遍 → 把猜出来的值盖回曲库（ADR-0022）。
  async function fetchMeta(rel) {
    const name = metaName(rel);
    const url = () => `/dav/${c.sid}/${encodePath(dir(rel) + name)}`;
    let last = null;
    // NAS 偶尔会把 TLS 握手掐掉（几十秒后自愈），代理那边也可能 5xx。
    // 这份 json 里有主人手动纠过的值 —— 读不到一次就退回 mp3 里嵌的旧标签，
    // 页面上就又变回改之前的歌名了（ADR-0022）⇒ 这里重试几次再放弃。
    for (let attempt = 1; attempt <= 3; attempt++) {
      let res;
      try {
        // cache: 'no-store' ⇒ 侧车不进浏览器的 HTTP 缓存。
        // 侧车是会被改的元数据（主人纠错就是改它）⇒ 浏览器拿一份旧的缓存，
        // 页面就一直显示改之前的歌名（ADR-0022）。
        res = await fetchD(url(), { signal: AbortSignal.timeout(20000), cache: 'no-store' });
      } catch (e) {
        last = new Error(`读不到曲库里的 ${name}：${(e && e.message) || '网络不通'}`);
        await new Promise((r) => setTimeout(r, 600 * attempt));
        continue;
      }
      if (res.status === 404) return null;               // 本来就没有这份 json
      if (!res.ok) {
        last = new Error(`读不到曲库里的 ${name}（${res.status}）`);
        await new Promise((r) => setTimeout(r, 600 * attempt));
        continue;
      }
      try {
        const j = await res.json();
        if (!j || typeof j !== 'object' || !j.title) return null;
        return j;
      } catch (e) {
        throw new Error(`曲库里的 ${name} 读坏了：${(e && e.message) || '不是 JSON'}`);
      }
    }
    throw last || new Error(`读不到曲库里的 ${name}`);
  }
  async function writeMeta(rel, meta) {
    const body = JSON.stringify({
      title: meta.title, artist: meta.artist || '', album: meta.album || '',
      year: meta.year || null, duration: meta.duration || 0,
      fromFile: !!meta.fromFile,
      // order：拆分文件名用的次序；换了次序以后这份 json 里的歌名/歌手就不作数了。
      // 曲库里那份写过次序的（手动纠过的）要照抄 —— 改掉它就等于把这首歌推回「过期」那一堆。
      order: meta.order || nameOrder(),
      cover: meta.coverName || null, at: Date.now(),
      // by：这份 json 是谁写的。手动纠过的写回时不能把 by 抹掉（ADR-0022）：
      // by='manual' 是「主人改过，别再刮了」的标记。
      by: meta.by || 'guess-the-song'
    }, null, 2);
    const url = `/dav/${c.sid}/${encodePath(dir(rel) + metaName(rel))}`;
    // NAS 偶尔会掐连接，写不进去就再试一次
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetchD(url, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body, signal: AbortSignal.timeout(30000)
        });
        if (res.ok) return true;
      } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 1200));
    }
    return false;
  }

  /* ---------- 封面 ---------- */
  async function fetchImage(d, name) {
    if (!name) return null;
    try {
      const res = await fetchD(`/dav/${c.sid}/${encodePath(d + name)}`, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob.size) return null;
      return URL.createObjectURL(blob);
    } catch { return null; }
  }
  // 只问「这个文件在不在」，不下载内容
  async function head(d, name) {
    if (!name) return false;
    try {
      const res = await fetchD(`/dav/${c.sid}/${encodePath(d + name)}`, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
      return res.ok;
    } catch { return false; }
  }
  // 把一张图片存进曲库（blob 地址或 http 地址都行）
  async function putImage(d, name, from) {
    try {
      const res = await fetch(from, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) return false;
      const buf = await res.arrayBuffer();
      const put = await fetchD(`/dav/${c.sid}/${encodePath(d + name)}`, {
        method: 'PUT',
        headers: { 'content-type': res.headers.get('content-type') || 'image/jpeg' },
        body: buf,
        signal: AbortSignal.timeout(60000)
      });
      return put.ok;
    } catch { return false; }
  }
  // 这首歌自己的封面文件名（跟音频同名，换台设备也认得出）
  function ownCoverName(rel) { return fileStem(rel) + '.jpg'; }
  // 这首歌自己的侧车封面（<文件名>.jpg / <歌名>.jpg），没有再找文件夹代表封面
  async function sidecarSong(rel, title) {
    const d = dir(rel);
    const names = [fileStem(rel) + '.jpg'];
    if (title && title !== fileStem(rel)) names.push(title + '.jpg');
    for (const name of names) {
      const url = await fetchImage(d, name);
      if (url) return { name, url };
    }
    return null;
  }
  async function sidecarFolder(rel) {
    const d = dir(rel);
    for (const name of SIDECARS) {
      const url = await fetchImage(d, name);
      if (url) return { name, url };
    }
    return null;
  }
  async function writeCover(rel, artUrl) {
    const d = dir(rel);
    const stem = fileStem(rel);
    let ok = false;
    // 每首歌各存一份：<文件名>.jpg（同一个目录里多首歌也不会互相覆盖）
    // 只写每首歌自己的封面，不往目录里放一张共用的 cover.jpg
    try {
      const res = await fetchD(`/dav/${c.sid}/${encodePath(d + stem + '.jpg')}?from=${encodeURIComponent(artUrl)}`, { method: 'PUT', signal: AbortSignal.timeout(60000) });
      ok = res.ok;
    } catch { /* ignore */ }
    return { ok, name: stem + '.jpg' };
  }

  // 曲库里那份 <文件名>.json 是不是按另一种文件名次序写的（歌名 / 歌手反着）。
  // 用户在「音源设置」里换过次序以后，老 json 里的歌名和歌手正好互换，不能再直接用。
  function libIsStale(rel, lib) {
    if (!lib) return false;
    // 主人手动纠过的（ADR-0022）：他改过的就是准的 —— 不管次序对不对、繁简体，都不算过期
    if (lib.by === 'manual') return false;
    if (lib.order) return lib.order !== nameOrder();
    const same = (a, b) => !!a && !!b && normText(a) === normText(b);
    // 老 json 里歌手被写成了歌名（「如约而至」的歌手也是「如约而至」）→ 没用了
    if (same(lib.title, lib.artist)) return true;
    // 老 json 没记次序：看它写的歌名/歌手是不是正好和文件名拆出来的左右两边反过来
    const order = nameOrder();
    const sp = splitName(fileStem(rel), order);
    const swapped = splitName(fileStem(rel), order === 'title' ? 'artist' : 'title');
    if (same(lib.title, swapped.title) && same(lib.artist, swapped.artist)) return true;
    // 早先刮的是繁体（iTunes 的中文条目）→ 现在统一简体，重新刮一次
    if (lib.title && toSimplified(lib.title) !== lib.title) return true;
    if (lib.artist && toSimplified(lib.artist) !== lib.artist) return true;
    return false;
  }

  /* ---------- 单首歌的元数据 ---------- */
  // 文件读不出来（404 / NAS 挂了）要往上抛，不能当成「这个文件没标签」吞掉：
  // 吞掉的话缺件清单里只会写「没刮到封面」，看不出是文件根本读不了，
  // 播放层也不知道这首歌取不到（用户只看到一个空转的播放器）。
  async function tagsOf(rel) {
    const ext = extOf(rel);
    if (ext === '.flac') {
      // FLAC 按 metadata block 精确取（封面不会截断）
      // flacMeta 自己把读失败吃掉了，这里用个套壳把它记下来再抛出去
      let readErr = null;
      const out = await flacMeta(rel, async (r, range) => {
        try { return await bytes(r, range); }
        catch (e) { readErr = readErr || e; throw e; }
      });
      if (readErr) throw readErr;
      return out;
    }
    let head;
    try {
      head = await bytes(rel, 'bytes=0-262143');
    } catch (e) {
      const m = String((e && e.message) || '').trim();
      throw new Error(/^读取失败/.test(m) ? m : `读取失败（${m || '未知原因'}）`);
    }
    try {
      if (['.m4a', '.m4b', '.mp4', '.alac'].includes(ext)) return parseMp4(head);
      return parseId3(head);
    } catch { return {}; }   // 标签解析不出来 = 当成没标签（文件本身是好的）
  }
  async function songMeta(rel, force) {
    const ext = extOf(rel);
    const stem = fileStem(rel);
    const cached = c.metaCache[rel] || {};
    const cacheFresh = cached.v === META_V;   // 老缓存没有版本号 → 当作过期，重刮一次

    // 1) 先读缓存：缓存里有歌名 + 年代（说明线上刮过了），就直接用，不联网
    //    主人手动纠过的歌不走这条（ADR-0022）：缓存里是改之前的值，要重新读曲库里那份
    //    缓存里的歌名是拿文件名猜的（fromFile）也不走这条 —— 猜的可能是反的，
    //    宁可重读一遍文件里的标签（那是准的）
    if (!force && !c.manual.has(rel) && cacheFresh && cached.title && cached.tried && !cached.fromFile) {
      // blob 地址跨会话就失效了，封面要按 sidecar 名字现取
      let art = (cached.art && !String(cached.art).startsWith('blob:')) ? cached.art : null;
      let duration = cached.duration || 0;
      if (!art && cached.sidecar) art = await fetchImage(dir(rel), cached.sidecar);
      if (!art) {
        // 侧车也没有：可能封面内嵌在文件里 → 拉一次文件头（只走 NAS，不联网刮削）
        const t = await tagsOf(rel);
        if (t.art) art = t.art;
        if (t.duration) duration = t.duration;
      }
      // 缓存里有了，但曲库里还没写过 json → 补写一次（让别的设备也能直接用）
      let metaFile = cached.metaFile !== false;
      if (!metaFile) {
        // 补写之前先看一眼曲库里那份：主人可能已经手动改好了（by:'manual'）——
        // 那种情况下本机缓存里是改之前的值，不能拿它盖回去（ADR-0022）
        let libNow = null, libNowErr = null;
        try { libNow = await fetchMeta(rel); } catch (e) { libNowErr = e; }
        if (libNowErr) {
          // 曲库里那份读不到 ⇒ 不知道主人改没改 ⇒ 这次不补写
          // （宁可少写一份，也不能拿本机的旧值盖掉主人改好的值）
          metaFile = false;
        } else if (libNow && libNow.by === 'manual') {
          cached.title = libNow.title || cached.title;
          cached.artist = libNow.artist || '';
          cached.album = libNow.album || '';
          cached.year = libNow.year || null;
          cached.duration = libNow.duration || duration;
          cached.tried = true;
          cached.metaFile = true;
          c.metaCache[rel] = cached;
          saveMetaCache();
          return {
            title: cached.title, artist: cached.artist || '', album: cached.album || '',
            year: cached.year || null, duration: cached.duration || duration, art,
            metaFile: true,
            writeBack: cached.writeBack === false ? false : undefined,
            note: art ? '' : '曲库里没有封面，线上也没刮到'
          };
        }
        if (libNowErr || cached.fromFile) {
          // 读不到主人那份、或者缓存里的歌名只是拿文件名猜的 ⇒ 不写进曲库
          // （猜反了就等于把错的存成对的，以后每次都按错的来）
          metaFile = false;
        } else {
          metaFile = await writeMeta(rel, {
            title: cached.title, artist: cached.artist || '', album: cached.album || '',
            year: cached.year || null, duration, fromFile: false,
            coverName: cached.sidecar || null
          });
        }
        cached.metaFile = metaFile;
        cached.v = META_V;
        c.metaCache[rel] = cached;
        saveMetaCache();
      }
      return {
        title: cached.title, artist: cached.artist || '', album: cached.album || '',
        year: cached.year || null, duration, art,
        metaFile,
        writeBack: cached.writeBack === false ? false : undefined,
        note: art ? '' : '曲库里没有封面，线上也没刮到'
      };
    }

    // 2) 缓存里没有 → 拉文件头读内嵌标签
    const tags = await tagsOf(rel);
    // 标签里同时有歌名和歌手时，用文件名对一对，就知道这台机器的文件名是按什么次序写的
    if (tags.title && tags.artist) {
      const probe = splitName(stem, 'artist');
      if (probe.artist && probe.title) {
        const rightIsTitle = titleMatch(tags.title, probe.title) && !titleMatch(tags.title, probe.artist);
        const leftIsTitle = titleMatch(tags.title, probe.artist) && !titleMatch(tags.title, probe.title);
        if (rightIsTitle) rememberNameOrder('artist');
        else if (leftIsTitle) rememberNameOrder('title');
      }
    }
    let named = splitName(stem, nameOrder());
    // 缓存里的标题如果就是文件名（说明当初也是从文件名猜的），重新拆一遍
    const cachedTitle = cacheFresh && cached.title && !cached.fromFile ? cached.title : '';
    const cachedArtist = cacheFresh && cached.artist ? cached.artist : '';
    // 曲库里存的刮削结果（<文件名>.json）：跟封面侧车一样，换台设备也能用
    // 读不到（超时 / 断网 / 5xx / 不是 JSON）要跟「本来就没有」分开：
    // 分不清的话就会当成「主人没纠过」⇒ 照旧刮一遍 ⇒ 把猜出来的值盖回曲库（ADR-0022）
    let libRaw = null, libReadErr = null;
    try { libRaw = await fetchMeta(rel); } catch (e) { libReadErr = e; }
    // 曲库里那份 json 是别的文件名次序下写的（用户后来在「音源设置」里改过次序）→
    // 里面的歌名 / 歌手是反的，不能再用；专辑 / 年代 / 时长 / 封面跟次序无关，照用
    const libManual = !!(libRaw && libRaw.by === 'manual');
    const libStale = !libReadErr && !libManual && libIsStale(rel, libRaw);
    // 曲库里那份是「拿文件名猜出来的」（fromFile）⇒ 歌名 / 歌手 / 专辑 / 年份都不可信
    // （猜反了还猜出了错的专辑和年份）⇒ 只留封面和时长，下面用文件里的标签重算
    // 主人手动纠过的那份不算：那些值是他自己写的，不是猜的（ADR-0022）
    const libGuessed = !!(libRaw && libRaw.fromFile) && !libManual;
    const lib = libStale
      ? { ...libRaw, title: '', artist: '' }
      : (libGuessed ? { ...libRaw, title: '', artist: '', album: '', year: null } : libRaw);
    const meta = {
      // 曲库里那份读不到（NAS 抖了一下）⇒ 千万别退回 mp3 里嵌的旧标签：
      // 那些是改之前的歌名，主人纠过的值会被这一下顶掉（ADR-0022）
      // ⇒ 这时候宁可用本机缓存里「上次看到的值」（纠错后抄进去的就是新的）
      title: (libReadErr ? cachedTitle : tags.title) || (lib && lib.title) || cachedTitle || named.title,
      artist: (libReadErr ? cachedArtist : tags.artist) || (lib && lib.artist) || cachedArtist || named.artist,
      album: tags.album || (lib && lib.album) || cached.album || '',
      year: tags.year || (lib && lib.year) || cached.year || null,
      duration: tags.duration || (lib && lib.duration) || 0,
      art: tags.art || null
    };
    // 主人手动纠过的歌（ADR-0022）：他改过的四个值最准 —— 内嵌标签、旧缓存、线上刮削都不算数
    if (libManual) {
      meta.title = lib.title || named.title;
      meta.artist = lib.artist || '';
      meta.album = lib.album || meta.album;
      meta.year = lib.year || null;
      meta.duration = lib.duration || meta.duration;
    }
    // 老数据里歌手被写成了歌名（artist 和 title 一模一样），这种歌手没用 → 用文件名里的
    const artistIsTitle = (v) => !!v && !!meta.title && normText(v) === normText(meta.title);
    if (!libManual && artistIsTitle(meta.artist) && named.artist && !artistIsTitle(named.artist)) meta.artist = named.artist;
    // 歌名是不是还拿文件名凑的（决定线上刮削的结果能不能顶上来）
    let titleFromFile = !tags.title && !(lib && lib.title && !lib.fromFile) && !cachedTitle;

    // 封面：内嵌 → 本机缓存 → 这首歌自己的侧车 → 曲库 json 里记的封面 → 线上刮削（并写回） → 文件夹代表封面
    if (!meta.art && cached.art) meta.art = cached.art;
    let sidecar = null;
    if (!meta.art) {
      sidecar = await sidecarSong(rel, meta.title);
      if (sidecar) meta.art = sidecar.url;
    }
    if (!meta.art && lib && lib.cover) {
      const u = await fetchImage(dir(rel), lib.cover);
      if (u) { meta.art = u; sidecar = { name: lib.cover, url: null }; }
    }

    let scraped = null, tried = false, why = '', swapped = false;
    // 只要专辑 / 年代 / 封面还缺，或者歌名还是拿文件名凑的，就去线上刮一次；
    // force（“重新刮削”）= 不管缺不缺，每首都重新刮一次。
    if (!libManual && !c.manual.has(rel) && !libReadErr && (force || !meta.art || !meta.year || !meta.album || titleFromFile || (lib && lib.fromFile))) {
      tried = true;
      // 重新刮削时用文件名里的「歌手 - 歌名」去搜（别拿上次刮到的名字再搜，越搜越偏）
      const qArtist = force ? (named.artist || meta.artist) : meta.artist;
      const qTitle = force ? (named.title || meta.title) : meta.title;
      try {
        const r = await scrapeMeta(qArtist, qTitle);
        scraped = r.meta;
        why = r.why || '';
      } catch (e) { why = e.message || '搜索失败'; }
      // 还是搜不到、而且歌名/歌手都是文件名里猜的 → 把两边换过来再搜一次。
      // 「歌名 - 歌手.mp3」这种文件名的曲库，按「歌手 - 歌名」搜是永远搜不到的。
      if (!scraped && !tags.title && !tags.artist && named.artist && named.title) {
        const swappedOrder = nameOrder() === 'title' ? 'artist' : 'title';
        const alt = splitName(stem, swappedOrder);
        if (alt.title && alt.artist) {
          try {
            const r2 = await scrapeMeta(alt.artist, alt.title);
            if (r2.meta) {
              scraped = r2.meta;
              named = alt;              // 后面的「重新刮削」也按这个次序问
              swapped = true;
              why = '';
            }
          } catch { /* 换过来也搜不到就还是用文件名 */ }
        }
      }
    }
    if (scraped) {
      if (swapped) {
        // 文件名其实是「歌名 - 歌手」：歌名/歌手都照刮到的来，并记住这个次序
        if (scraped.title) meta.title = scraped.title;
        if (scraped.artist) meta.artist = scraped.artist;
        titleFromFile = false;
        rememberNameOrder(nameOrder() === 'title' ? 'artist' : 'title');
      } else if (force) {
        // 完全重新刮削：歌名 / 封面用刮到的（歌手不动，见下）
        if (scraped.title) {
          // 文件自己的标签里就有同一个歌名时，保留标签里的写法
          // （iTunes 的中文条目多是繁体：「拆東牆」对「拆东墙」，没必要把显示改成繁体）
          const keepLocal = !titleFromFile && meta.title && titleMatch(scraped.title, meta.title);
          if (!keepLocal) meta.title = scraped.title;
        }
        // 专辑 / 年代以文件自己的标签为准（iTunes 上同名专辑经常对不上），缺了才用刮到的
        if (!meta.album && scraped.album) meta.album = scraped.album;
        if (!meta.year && scraped.year) meta.year = scraped.year;
        // 歌手：文件名里能拆出歌手就用文件名的（iTunes 给的多是英文名）；
        // 拆不出来、或者现在显示的歌手其实就是歌名（次序搞反留下的烂数据）→ 用刮到的
        const artistLooksWrong = meta.artist && titleMatch(meta.artist, meta.title || scraped.title || '');
        if (!tags.artist && (named.artist || artistLooksWrong) && named.artist) meta.artist = named.artist;
        else if (!meta.artist || artistLooksWrong) meta.artist = scraped.artist || meta.artist;
      } else {
        if (!meta.artist) meta.artist = scraped.artist;
        if (!meta.album) meta.album = scraped.album;
        if (!meta.year) meta.year = scraped.year;
        // 歌名是拿文件名凑的 → 换成刮削到的正式歌名
        if (titleFromFile && scraped.title) meta.title = scraped.title;
      }
      // 封面：重新刮削时用刮到的盖掉旧的并写回；平时只在还没有封面时才用
      if (scraped.art && (force || !meta.art)) {
        meta.art = scraped.art;
        try {
          const w = await writeCover(rel, scraped.art);
          meta.writeBack = w.ok;
          if (w.ok) sidecar = { name: w.name, url: null };
        } catch { meta.writeBack = false; }
      }
    }
    // 还是没有封面 → 用文件夹里的代表封面（cover.jpg 等），并给这首歌存一份自己的
    if (!meta.art) {
      const f = await sidecarFolder(rel);
      if (f) {
        meta.art = f.url;
        sidecar = { name: f.name, url: null };
        // 代表封面是整个文件夹共用的 → 复制一份成这首歌自己的，json 里也指向它
        const own = ownCoverName(rel);
        if (own !== f.name) {
          const ok = await putImage(dir(rel), own, f.url);
          if (ok) sidecar = { name: own, url: null };
        }
      }
    }
    // 一律转简体：iTunes 的中文条目多是繁体，早先刮出来的 json 里也留着繁体
    meta.title = toSimplified(meta.title || '');
    meta.artist = toSimplified(meta.artist || '');
    meta.album = toSimplified(meta.album || '');
    // 转完再纠一次「歌手就是歌名」的老数据（手动纠过的除外：主人写的说了算）
    if (!libManual && artistIsTitle(meta.artist) && named.artist && !artistIsTitle(named.artist)) meta.artist = named.artist;

    // 把刮削结果写回曲库（<文件名>.json）：换浏览器、换设备都直接读它
    let metaFile = false;
    // 只写「真的知道是什么」的歌名：拿文件名猜出来的（次序还可能猜反）写进去，
    // 等于把错的当对的存下来 —— 以后每次都按错的来。
    const titleIsReal = !!(tags.title || (lib && lib.title && !lib.fromFile) || (scraped && scraped.title));
    if (libManual) {
      // 主人手动纠过的歌（ADR-0022）：曲库里那份 json 已经是主人改好的，不动它
      // （写回去就等于拿旧值盖掉主人改的值）
      metaFile = true;
    } else if (c.manual.has(rel)) {
      // 主人手动纠过的歌（ADR-0022）：曲库里那份是服务器按主人填的值写进去的，
      // 本机算出来的值（哪怕看着更全）也不能写回去 —— 免得把主人改的盖掉
      metaFile = true;
    } else if (libReadErr) {
      // 曲库里那份读不到 ⇒ 不知道主人改没改 ⇒ 这次不写
      // （宁可少写一份，也不能拿本机算出来的值盖掉主人改好的值）
      metaFile = false;
    } else if (meta.title && titleIsReal) {
      // 写之前再看一眼曲库里那份：主人可能刚手动改好（by:'manual'）——
      // 那种情况下本机算出来的值是改之前的，不能盖回去（ADR-0022）
      let libNow = null, libNowErr = null;
      try { libNow = await fetchMeta(rel); } catch (e) { libNowErr = e; }
      if (libNowErr) {
        metaFile = false;                 // 读不到 ⇒ 不写
      } else if (libNow && libNow.by === 'manual') {
        metaFile = true;                  // 主人改过的那份就是最终答案，不动它
      } else {
        // 值跟曲库里那份一模一样 ⇒ 不写：
        // 白占着别人（别的工具）写的侧车没意思，改掉里面的 at 更没意思。
        const coverName = sidecar ? sidecar.name : ((lib && lib.cover) || null);
        const same = !!libNow
          && libNow.title === meta.title
          && (libNow.artist || '') === (meta.artist || '')
          && (libNow.album || '') === (meta.album || '')
          && (libNow.year || null) === (meta.year || null)
          && (libNow.duration || 0) === (meta.duration || 0)
          && (libNow.cover || null) === (coverName || null);
        if (same) {
          metaFile = true;
        } else {
          metaFile = await writeMeta(rel, {
            ...meta,
            fromFile: titleFromFile,
            coverName
          });
        }
      }
    }
    c.metaCache[rel] = {
      v: META_V,
      title: meta.title, artist: meta.artist, album: meta.album, year: meta.year,
      scrapedTitle: (scraped && scraped.title) || cached.scrapedTitle || '',
      fromFile: titleFromFile,
      duration: meta.duration,
      art: (!meta.writeBack && meta.art && /^https?:/i.test(meta.art)) ? meta.art : undefined,
      sidecar: sidecar ? sidecar.name : undefined,
      metaFile,
      writeBack: meta.writeBack === false ? false : undefined,
      tried: tried || !!(lib && lib.title), at: Date.now()
    };
    saveMetaCache();
    // 没拿到封面时，记下原因，页面上的「没刮到清单」要用
    meta.note = libReadErr ? libReadErr.message : (meta.art ? '' : (why || '曲库里没有封面，线上也没刮到'));
    // 曲库里那份读不到（跟「没有封面」是两回事）⇒ 页面要单独说一句，别让人以为纠错没生效
    meta.readError = libReadErr ? libReadErr.message : '';
    return meta;
  }
  // 忘掉某首歌的本机缓存（主人刚在纠错列表里改过值 ⇒ 缓存里是改之前的）
  function forgetMeta(rel) {
    if (!rel) return;
    if (c.metaCache[rel]) { delete c.metaCache[rel]; saveMetaCache(); }
  }

  // 把曲库里那份（主人刚改好的）抄进本机缓存。
  // 主人改完值的那一刻，本机缓存里还是改之前的旧值 —— 页面显示的歌名就是从
  // 这份缓存来的 ⇒ 抄一份新的进去，页面马上是新值，旧值也不会再从缓存里冒出来
  // （光删掉缓存不够：下一轮读缓存时还会拿旧值兜底）。
  function setCachedMeta(rel, meta) {
    if (!rel || !meta) return false;
    const old = c.metaCache[rel] || {};
    c.metaCache[rel] = {
      ...old,
      v: META_V,
      title: meta.title || old.title || '',
      artist: meta.artist || old.artist || '',
      album: meta.album || old.album || '',
      year: meta.year != null ? meta.year : (old.year != null ? old.year : null),
      duration: meta.duration || old.duration || 0,
      fromFile: false,   // 主人填的值是真的，不是拿文件名猜的
      tried: true,
      metaFile: true,    // 曲库里那份就是主人写好的
      at: Date.now()
    };
    saveMetaCache();
    return true;
  }

  function saveMetaCache() {
    const keys = Object.keys(c.metaCache);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete c.metaCache[k];
    lsSet(LS_DAV_META, c.metaCache);
  }

  /* ---------- 整库刮削 ---------- */
  // 判断要不要刮削，看的是**曲库里有没有那份 <文件名>.json**：
  // 有 = 之前已经刮过（刮到没刮到都算数），别再刮、也别跟本机缓存的状态扯上关系。
  // 本机缓存只负责显示，不参与「要不要刮」的判断。
  function syncCacheFromLib(rel, lib) {
    const old = c.metaCache[rel] || {};
    c.metaCache[rel] = {
      ...old,
      v: META_V,
      title: lib.title || old.title || '',
      artist: lib.artist || old.artist || '',
      album: lib.album || old.album || '',
      year: lib.year || old.year || null,
      duration: lib.duration || old.duration || 0,
      sidecar: lib.cover || old.sidecar || null,
      art: null,                 // blob 地址跨会话无效，封面按 sidecar 名字现取
      fromFile: !!lib.fromFile,
      tried: true,
      metaFile: true,
      at: Date.now()
    };
    return c.metaCache[rel];
  }
  // 曲库里的 json 指向的是文件夹共用的代表封面（cover.jpg 之类）→ 给这首歌补一份自己的，
  // 并把 json 改成指向它（以后每首歌都有独立的封面文件）
  async function ensureOwnCover(rel, lib) {
    const shared = lib && lib.cover;
    if (!shared || !SIDECARS.includes(shared)) return null;
    const own = ownCoverName(rel);
    if (own === shared) return own;
    if (!(await head(dir(rel), own))) {
      const blob = await fetchImage(dir(rel), shared);
      if (!blob) return null;
      if (!(await putImage(dir(rel), own, blob))) return null;
    }
    await writeMeta(rel, { ...lib, coverName: own });
    return own;
  }
  // 文件里有没有内嵌封面（只读文件头，不联网）
  async function hasEmbeddedArt(rel) {
    try {
      const t = await tagsOf(rel);
      return !!t.art;
    } catch { return false; }
  }
  async function scrapeLibrary(force) {
    if (c.scraping) return;
    const files = c.library.slice();
    if (!files.length) return;
    const marker = lsGet(LS_DAV_SCRAPED);
    if (!force && marker && marker.base === c.base && marker.count === files.length) return;   // 这库已经刮过一遍了

    c.scraping = true;
    onBusy(true, '准备中');
    onStatus('正在获取歌曲信息…');
    const queue = files.slice();
    let done = 0, failed = 0, skipped = 0;
    const problems = [];
    try {
      const worker = async () => {
        while (queue.length) {
          const rel = queue.shift();
          try {
            if (c.manual.has(rel)) {
              // 主人手动纠过的歌（ADR-0022）：跳过 —— 重新刮一遍就把他改好的值盖掉了
              skipped++;
            } else if (force) {
              // 「重新刮削」= 完全重来：不管曲库里有没有 json，每首都重新取标签 + 重新联网刮一次
              const meta = await songMeta(rel, true);
              if (meta && !meta.art) problems.push({ rel, title: meta.title || fileStem(rel), why: meta.note || '没刮到封面' });
            } else {
              // 曲库里已经有这份 json = 已经刮过了 → 不再刮，只把信息同步到本机缓存
              let lib = null;
              try { lib = await fetchMeta(rel); } catch (e) {
                // 读不到那份 json ⇒ 不知道主人改没改 ⇒ 这首这次不刮也不写（ADR-0022）
                skipped++;
                problems.push({ rel, title: fileStem(rel), why: String((e && e.message) || e) });
                continue;
              }
              // 曲库里那份 json 是「拿文件名猜出来的」（fromFile）⇒ 歌名可能是反的，
              // 那种不算「已经刮过」⇒ 走正常那条路（读文件里的标签）重新算一遍
              if (lib && lib.title && !libIsStale(rel, lib) && !lib.fromFile) {
                const own = await ensureOwnCover(rel, lib);
                syncCacheFromLib(rel, own ? { ...lib, cover: own } : lib);
                skipped++;
                if (!own && !lib.cover) {
                  // 曲库里没有封面文件 → 再看看封面是不是内嵌在音频文件里
                  const embedded = await hasEmbeddedArt(rel);
                  if (!embedded) problems.push({ rel, title: lib.title, why: '曲库里没有封面文件，文件里也没内嵌封面' });
                }
              } else {
                // 没有 json 才去取标签 + 必要时线上刮削 + 写回曲库
                const meta = await songMeta(rel, false);
                if (meta && !meta.art) problems.push({ rel, title: meta.title || fileStem(rel), why: meta.note || '没刮到封面' });
              }
            }
          } catch (e) {
            failed++;
            problems.push({ rel, title: fileStem(rel), why: e.message || '读取失败' });
          }
          done++;
          const sub = `${done}/${files.length}`;
          onBusy(true, sub);
          onInfo(`已连接 · 曲库 ${files.length} 首 · 正在获取歌曲信息… ${sub}`);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
      c.scraping = false;
      onBusy(false);
      saveMetaCache();
      lsSet(LS_DAV_SCRAPED, { base: c.base, count: files.length, at: Date.now() });
      onInfo(`已连接 · 曲库 ${files.length} 首 · 歌曲信息已就绪（${skipped} 首直接用曲库里的信息）${failed ? `（${failed} 首没取到）` : ''}${skipHint()}`);
      onMissing(problems);
    } finally {
      // 中途抛未捕获异常也必须把 scraping 落回 false：否则此后每次「下一首」都被 loadSong 早退吞掉（BL-18）
      if (c.scraping) { c.scraping = false; onBusy(false); }
    }
  }

  /* ---------- 取一首歌 ---------- */
  async function song(wantRel) {
    await session();
    if (!c.library.length && c.pool === null) {
      c.library = await scan();
      lsSet(LS_DAV_LIB, { base: c.base, files: c.library, at: Date.now() });
      if (!c.library.length) throw new Error('曲库里没找到音频文件');
    }
    const rel = wantRel || pickFile();
    if (!rel) throw new Error(c.pool !== null ? '这个歌单里没有能播的歌' : '曲库是空的');
    const meta = await songMeta(rel);
    return {
      provider: 'webdav',
      title: meta.title,
      artist: meta.artist || '未知歌手',
      album: meta.album,
      year: meta.year,
      art: meta.art,
      src: src(rel),
      total: meta.duration || 0,
      playable: 0,
      rel,
      metaFile: meta.metaFile,
      readError: meta.readError || '',
      writeBack: meta.writeBack
    };
  }

  function restoreLibrary() {
    const saved = lsGet(LS_DAV_LIB);
    if (saved && Array.isArray(saved.files)) c.library = saved.files;
  }
  function clearAll() {
    lsSet(LS_DAV, null);
    lsSet(LS_DAV_LIB, null);
    lsSet(LS_DAV_META, null);
    lsSet(LS_DAV_SCRAPED, null);
    c.library = [];
    c.bag = [];
    c.pool = null;
    c.metaCache = {};
    c.sid = null;
  }

  return {
    get sid() { return c.sid; },
    get base() { return c.base; },
    get library() { return c.library; },
    set library(v) { c.library = v; },
    get bag() { return c.bag; },
    set bag(v) { c.bag = v; },
    get pool() { return c.pool; },
    setPool(rels) { c.pool = rels === null || rels === undefined ? null : Array.from(new Set(rels)); c.bag = []; },
    get metaCache() { return c.metaCache; },
    get scraping() { return c.scraping; },
    /** 曲库里主人手动纠过的歌（相对路径）：刮削要跳过它们 */
    get manualRels() { return c.manual; },
    setManualRels(rels) {
      c.manual = new Set(rels || []);
      // 主人改过的歌：曲库里那份 json 才是准的，本机缓存里是改之前的 → 丢掉
      for (const rel of c.manual) forgetMeta(rel);
      return c.manual;
    },
    cfg, session, dropSession, src, fetchD,
    list, scan, skipHint, pickFile,
    bytes, dir, metaName, fetchMeta, writeMeta,
    fetchImage, head, putImage, ownCoverName, sidecarSong, sidecarFolder, writeCover,
    songMeta, saveMetaCache, forgetMeta, setCachedMeta, syncCacheFromLib, ensureOwnCover, hasEmbeddedArt, scrapeLibrary,
    song, restoreLibrary, clearAll,
  };
}
