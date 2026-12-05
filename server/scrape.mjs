// 刮削面（SPEC 阶段 4 · 4c）：/scrape 路由背后的三个歌库源（iTunes / QQ 音乐 / 网易云音乐）。
// 顶层零副作用：不读 .env、不改 process.env、不建 Map/Set、不读 Date.now()、不监听端口；
// 限流闸门与「坏源」表都是**惰性**创建的（用到才建），import 本模块不会留下任何状态。
//
// 依赖方向（单向，不成环）：本模块 import server/dav-proxy.mjs 的 fetchUpstream（带超时的
// 单次上游请求）。共用助手的归属理由见 4c 报告：fetchUpstream / fetchRetry / readBody 三件
// 是「DAV 代理面」的低层 HTTP 助手，dav-proxy.mjs 更底层，scrape.mjs 依赖它而不是反过来。
import { fetchUpstream } from './dav-proxy.mjs';

// iTunes 的搜索接口在部分网络（尤其是国内）会直接 403，
// 所以除了 iTunes 还备了 QQ 音乐和网易云音乐，页面按顺序换着试。
const SCRAPE_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 限流闸门：两次抓取之间至少隔 gapMs（串行化 + 间隔），惰性创建
let scrapeGate = null;
let scrapeLastAt = 0;
export async function scrapeThrottle(gapMs = 700) {
  const p = (scrapeGate || Promise.resolve()).then(async () => {
    const wait = scrapeLastAt + gapMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    scrapeLastAt = Date.now();
  });
  scrapeGate = p.catch(() => {});
  return p;
}

export async function scrapeJson(url, headers = {}) {
  const res = await fetchUpstream(url, { headers: { 'user-agent': SCRAPE_UA, ...headers } }, 8000);
  if (!res.ok) throw new Error(`接口返回 ${res.status}`);
  return await res.json();
}
export async function scrapeItunes(term) {
  const j = await scrapeJson(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=8`);
  return (j.results || [])
    .filter((r) => r.artworkUrl100)
    .map((r) => ({
      title: r.trackName || '',
      artist: r.artistName || '',
      album: r.collectionName || '',
      year: r.releaseDate ? new Date(r.releaseDate).getFullYear() : null,
      art: r.artworkUrl100.replace(/100x100/, '600x600')
    }))
    .filter((x) => x.title);
}
export async function scrapeQQ(term) {
  const j = await scrapeJson(
    `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=1&n=10&w=${encodeURIComponent(term)}&t=0&new_json=1`,
    { referer: 'https://y.qq.com/' }
  );
  return ((j?.data?.song?.list) || []).map((s) => ({
    title: s.title || s.name || '',
    artist: (s.singer || []).map((a) => a.name).filter(Boolean).join(' / '),
    album: s.album?.name || '',
    year: Number((s.time_public || '').slice(0, 4)) || null,
    art: s.album?.mid ? `https://y.qq.com/music/photo_new/T002R300x300M000${s.album.mid}.jpg` : ''
  })).filter((x) => x.title);
}
export async function scrapeNetease(term) {
  const j = await scrapeJson(
    `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(term)}&type=1&offset=0&total=true&limit=10`,
    { referer: 'https://music.163.com/' }
  );
  const list = j?.result?.songs || [];
  const out = [];
  for (const s of list) {
    let art = '';
    if (s.album?.picId) {
      // 专辑封面要再查一次专辑详情才拿到图片 hash
      try {
        const aj = await scrapeJson(`https://music.163.com/api/album/${s.album.id}`, { referer: 'https://music.163.com/' });
        art = aj?.album?.picUrl || '';
      } catch {}
    }
    out.push({
      title: s.name || '',
      artist: (s.artists || []).map((a) => a.name).filter(Boolean).join(' / '),
      album: s.album?.name || '',
      year: s.album?.publishTime ? new Date(s.album.publishTime).getFullYear() : null,
      art
    });
  }
  return out.filter((x) => x.title);
}
export const SCRAPE_SOURCES = { itunes: scrapeItunes, qq: scrapeQQ, netease: scrapeNetease };
export const SCRAPE_ORDER = ['itunes', 'qq', 'netease'];
// 查的是中文歌就先问简中的曲库：iTunes 的中文条目多是繁体（「如約而至」），
// 歌手还常写成英文名（Vae Xu），写回曲库就一半繁体一半简体、歌手对不上。
// 非中文歌（Yellow Submarine 之类）才先问 iTunes。
const CJK_RE = /[\u3400-\u9fff]/;
export function scrapeOrderFor(term) {
  return CJK_RE.test(term) ? ['qq', 'netease', 'itunes'] : SCRAPE_ORDER;
}

// 某个源整个用不了（比如 iTunes 在某些网络里 403）时记下来，
// 接下来的请求直接跳过它，不让每首歌都白等一次。惰性创建（顶层不建 Map）。
let brokenSources = null;
export const BROKEN_TTL = 10 * 60 * 1000;
function brokenMap() {
  if (!brokenSources) brokenSources = new Map();
  return brokenSources;
}
export function sourceBroken(name) {
  const map = brokenMap();
  const b = map.get(name);
  if (!b) return null;
  if (Date.now() - b.at > BROKEN_TTL) { map.delete(name); return null; }
  return b;
}
// 记下一个用不了的源（由 /scrape 路由在抓到异常时调用）
export function markSourceBroken(name, error) {
  brokenMap().set(name, { at: Date.now(), error });
}
