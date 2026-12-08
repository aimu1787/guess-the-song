// 服务端切片音频（SPEC 阶段 8 · S8-3）：既有房间音频端点上的「按秒切片」。这一层只管「切片与副歌」：
// 参数解析、切片生成、缓存、副歌起点。曲库读取走 server/dav-proxy.mjs 的 davRead；副歌算法走 js/chorus-core.js
// 的 chorusFromPcm（**不许复制第二份**：服务端与浏览器要同一函数同一组常量，`server/SPEC.md` 的「端点」一节）。顶层零副作用：不读 .env、
// 不改 process.env、不建目录、不打印、不 spawn；配置、目录与 ffmpeg 探测都在**请求处理时**才做（与 server/env.mjs 一致）。
//
// 整曲缓存（ADR-0045）：整首音频先落在 server/song-cache.mjs 管的 CACHE_DIR 里，切片段与算副歌都从那儿来
// —— 一首歌只下载一次（老口径是切一段下载一次），ffmpeg 也直接读本地文件（输入侧 seek 的老坑因此消失）。
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { readConfig } from './env.mjs';
import { davRead } from './dav-proxy.mjs';
import { analyzePcm } from './clip-analyze.mjs';
import { createSongCache, readWholeSong, writeAtomic } from './song-cache.mjs';
import { CHORUS_LEN, CHORUS_V, CLIP_BPS, CLIP_MAX_BYTES } from '../js/chorus-core.js';

// 切片的音频规格（`server/SPEC.md` 的「缓存」一节「常量写一次」的那一组）：码率、字节上限、单段秒数。
// 码率与字节上限**不在本文件定义** —— 它们在 js/chorus-core.js（浏览器也要用：客户端靠码率
// 分辨「一段」还是「不像一段」，见 `js/room-page/song.mjs` 的 looksLikeSegment）⇒ 数字只写一次。
// 码率写死在那边 —— 缓存键与 content-length 都按它算；改码率就要把 CLIP_V 一起往上抬。
// 切片的字节下限：低于它就算「没有音频帧」（→ 502，`server/SPEC.md` 的「端点」一节「不许空 200」）。**不是**「零字节」——ffmpeg 对
// 超出歌长的 -ss 仍**退出 0** 并吐一个 45 字节的空容器（只有 ID3 头、没有帧）；最坏合法情形 d=1 秒 × 128 kbps ≈ 16 KB。
export const CLIP_MIN_BYTES = 2048;
// 单段最长秒数。必须 ≥ CHORUS_LEN（js/chorus-core.js 的 45），否则副歌（45 秒）装不进一段
// —— `js/room-page/SPEC.md` 的「播放器接口」一节的 P7「不需要续块 chain」就靠这条成立。**两处同值**：js/chorus-core.js:20 / 本处。
export const CLIP_MAX_SEC = 46;
// 切片格式版本：切片口径或参数规则一变就 +1（老缓存自动作废；ffmpeg 版本也靠它作废）。CLIP_V=3：改用**输入侧 seek**（-ss 挪到 -i 前面）—— 字节变了（ADR-0041）。CLIP_V=2：加 -vn 砍封面 —— 字节变了，「有没有封面」键里表达不了（「缓存」一节的「无法从键表达的变化」）。
export const CLIP_V = 3;
// info 报告的版本位（`server/SPEC.md` 的「缓存」一节）：进 info 缓存键。
export const INFO_V = 1;
// 整曲缓存里的 info 文件用**这个**版本位判新旧（ADR-0045）：文件名是歌名（人认得出来），
// 版本放文件内容里 ⇒ 改口径（INFO_V / CHORUS_V）就换版本 ⇒ 旧 info 自动作废，不用改名也不用删。
const INFO_VERSION = `${INFO_V}.${CHORUS_V}`;
// 副歌分析的超时（毫秒）：分析不出来就报「分析不出」，不许把请求挂死。
export const ANALYZE_TIMEOUT_MS = 180000;
// 单次请求允许覆盖的时长上限（秒）：t + d 超过它就是非法请求（400）。
const CLIP_MAX_T_SEC = 86400;
// 副歌分析的采样率：8 kHz 单声道 s16le（与浏览器端同一口径）。
const ANALYZE_RATE = 8000;
// 切片输出的采样率：44.1 kHz 单声道 128 kbps。
const CLIP_RATE = 44100;
// 每生成这么多片扫一次缓存目录（`server/SPEC.md` 的「缓存」一节）。
const SWEEP_EVERY = 40;
// ffmpeg 同时最多跑几个：再多的切片请求排队等（机器上的 CPU 有限，几个 ffmpeg 一起跑会互相拖慢）。
const MAX_CLIP_JOBS = 2;
// 正在切的那一段（键 → Promise）：同一段只切一次，几个端同时预取同一段也只跑一次 ffmpeg。
const clipJobs = new Map();
// 现在跑着几个 ffmpeg。
let clipRunning = 0;
// 等名额的队列：正式取插到预取前面（正式取优先，ADR-0004）。
const clipWaiting = [];

// 拿一个 ffmpeg 名额（预取排队尾，正式取插到预取前面）。
function takeClipJob(prefetch) {
  if (clipRunning < MAX_CLIP_JOBS) { clipRunning += 1; return Promise.resolve(); }
  return new Promise((resolve) => {
    const w = { prefetch: !!prefetch, resolve };
    if (prefetch) clipWaiting.push(w);
    else {
      const i = clipWaiting.findIndex((x) => x.prefetch);
      if (i >= 0) clipWaiting.splice(i, 0, w);
      else clipWaiting.push(w);
    }
  });
}

// 干完了：把名额给队首（下一个等着的）。
function giveClipJob() {
  clipRunning = Math.max(0, clipRunning - 1);
  const next = clipWaiting.shift();
  if (next) { clipRunning += 1; next.resolve(); }
}
const PART_TTL_MS = 60 * 60 * 1000;   // .part 半成品能活多久（毫秒）：超过就当死掉的删掉

// 一段必须装得下整个副歌（`server/SPEC.md` 的「端点」一节的断言，不许靠注释）：副歌 45 秒 ≤ 单段秒数。
if (CLIP_MAX_SEC < CHORUS_LEN) throw new Error(`CLIP_MAX_SEC(${CLIP_MAX_SEC}) < CHORUS_LEN(${CHORUS_LEN})`);

// 配置读一次就够：readConfig() 每次调用都会打一行曲库日志，不能每个请求都调一次。
// quiet=true：serve.mjs 启动时已经打过那行曲库日志了，这里再打一遍就变成两行。
let cfgCache = null;
function config() {
  if (!cfgCache) cfgCache = readConfig({ quiet: true });
  return cfgCache;
}

// 整曲缓存（ADR-0045）：第一次用到的时候才建 —— 配置、目录都在请求处理时才碰（顶层零副作用）。
// 所有状态都在 createSongCache 的闭包里（模块作用域只留一个「还没建」的引用）。
let songCacheRef = null;
function songCache() {
  if (!songCacheRef) {
    const c = config();
    songCacheRef = createSongCache({
      dir: c.cacheDir,
      // 过期按**最后使用时间**算：多少天没再用过的整曲清掉（默认 300 天）。
      ttlMs: c.cacheTtlDays * 24 * 60 * 60 * 1000,
      maxBytes: c.cacheMaxBytes,
      version: INFO_VERSION,
      read: readWholeSong,
    });
  }
  return songCacheRef;
}

// 切片缓存目录：建出来（幂等）。
export async function ensureClipDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

// 这一层的配置快照（`server/SPEC.md` 的「端点」一节要求的导出）：别的模块只读它，不自己再读一遍环境变量。
export function clipConfig() {
  const c = config();
  return {
    dir: c.clipDir, maxFiles: c.clipMaxFiles, keepFiles: c.clipKeepFiles,
    bps: CLIP_BPS, maxBytes: CLIP_MAX_BYTES, maxSec: CLIP_MAX_SEC,
    ffmpeg: c.ffmpegPath,
  };
}

// 缓存文件名：sha1("<库目录>|<rel>|<t>|<d>|<bps>|<rate>|<v>") 的前 24 位 + ".mp3"。键里**不含 sid**（换会话
// 不重切）；**含采样率**（ffmpeg 的 -ar：一改字节就不同，不进键就会把旧字节当新的发出去）；
// **含曲库身份**（ADR-0045）：同一个相对路径在两个曲库里是两首不同的歌（认错一次就是放错歌），
// 所以库目录（主机_端口_路径）必须进键。
export function clipKey(sess, rel, t, d) {
  const lib = songCache().libraryDir(sess);
  const h = createHash('sha1').update(`${lib}|${rel}|${t}|${d}|${CLIP_BPS}|${CLIP_RATE}|${CLIP_V}`).digest('hex');
  return `${h.slice(0, 24)}.mp3`;
}

// 解析切片参数 → { mode, t, d, reason }：raw（没带参数 → 调用方**逐字**走原来的 proxyDav）
// / info（?info=1）/ clip（?t=&d= 都给且合法）/ bad（参数不合法 → 400，reason 是给人看的短词）。
export function parseClipParams(url) {
  const q = url.searchParams;
  const ts = q.get('t');
  const ds = q.get('d');
  const hasT = ts !== null && ts !== '';
  const hasD = ds !== null && ds !== '';
  const infoRaw = q.get('info');
  const hasInfo = infoRaw !== null;
  if (!hasT && !hasD && !hasInfo) return { mode: 'raw', t: null, d: null, reason: '' };
  // info 只认字面 1（`server/SPEC.md` 的「端点」一节的规则）：别的值就是写错了，别当没看见。
  if (hasInfo && infoRaw !== '1') return { mode: 'bad', t: null, d: null, reason: 'bad info' };
  // info 与 t/d 不许同给：两套语义打架，判 400。
  if (hasInfo && (hasT || hasD)) return { mode: 'bad', t: null, d: null, reason: 'info with t/d' };
  // 这行写全 !hasT && !hasD 是故意的：把上面那条守卫拔掉做变异检验时，
  // ?t=1&d=2&info=1 会落到下面的 clip 分支 —— 正好暴露「守卫一没就放行」的严重性。
  if (hasInfo && !hasT && !hasD) return { mode: 'info', t: null, d: null, reason: '' };
  if (!hasT || !hasD) return { mode: 'bad', t: null, d: null, reason: 'need t and d' };
  const t = Number(ts);
  const d = Number(ds);
  if (!Number.isFinite(t) || !Number.isFinite(d)) return { mode: 'bad', t: null, d: null, reason: 'bad number' };
  if (t < 0 || d < 0) return { mode: 'bad', t: null, d: null, reason: 'negative' };
  // 夹取语义（`server/SPEC.md` 的「端点」一节的规则）：t 取整；d 夹到 [1, CLIP_MAX_SEC]（不是拒绝）。
  const ti = Math.round(t);
  const di = Math.min(CLIP_MAX_SEC, Math.max(1, Math.round(d)));
  if (ti + di > CLIP_MAX_T_SEC) return { mode: 'bad', t: null, d: null, reason: 'too long' };
  return { mode: 'clip', t: ti, d: di, reason: '' };
}

// ffmpeg 在不在：**只在启动时探一次**（每请求 fork 一次 ffmpeg 会把首声拖垮）。
// ffmpeg 是硬依赖（ADR-0046）：没有它，切片与 info 都做不出来 ⇒ 服务**起不来**，
// 而不是「起得来但放整首」。探不到就抛错，由 serve.mjs 接住并 exit 1 ——
// 请求路径上从此没有「能不能切」这个分支（`server/SPEC.md` 的「ffmpeg 是硬依赖」一节）。
export function assertFfmpeg() {
  const path = config().ffmpegPath;
  const r = spawnSync(path, ['-version'], { stdio: 'ignore' });
  if (r.error || r.status !== 0) {
    const why = r.error ? String(r.error.message || r.error) : `退出码 ${r.status}`;
    throw new Error(`没有可用的 ffmpeg（${path}：${why}）。切片音频是硬依赖，服务不提供「放整首」的降级：装好 ffmpeg，或用 FFMPEG_PATH 指到它。`);
  }
  return path;
}

// 跑一次 ffmpeg：stdin 喂字节、stdout 收字节；超时就杀掉进程（不许把请求挂死）。
function ffmpegRun(args, input, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    const p = spawn(config().ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let timer = null;
    if (timeoutMs > 0) timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* 已经退了 */ } }, timeoutMs);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (data) => err.push(data));
    p.on('error', (e) => { if (timer) clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code !== 0) { reject(new Error(`ffmpeg 退出码 ${code}：${Buffer.concat(err).toString('utf8').slice(0, 200)}`)); return; }
      resolve(Buffer.concat(out));
    });
    p.stdin.on('error', () => { /* ffmpeg 提前退出时 stdin 会 EPIPE，忽略 */ });
    p.stdin.end(input || undefined);
  });
}

// 副歌分析的 worker（懒起，起一次用很久）：见 ADR-0041。
let analyzeWorker = null;
let analyzeSeq = 0;
const analyzePending = new Map();   // id → { resolve, reject }

// worker 挂了就把它丢掉：下一次再起一个；起不来就走主线程兜底（慢一点，但能出结果）。
// 导出来给测试用：worker 一直在 ⇒ 进程退不出来（测试要自己收尾）。
export function dropAnalyzeWorker(why) {
  const w = analyzeWorker;
  analyzeWorker = null;
  for (const [, p] of analyzePending) p.reject(new Error(why));
  analyzePending.clear();
  if (w) { try { w.terminate(); } catch { /* 已经退了 */ } }
}

function workerForAnalyze() {
  if (!analyzeWorker) {
    analyzeWorker = new Worker(new URL('./clip-analyze-worker.mjs', import.meta.url));
    analyzeWorker.on('error', (e) => { console.warn('[clip] 副歌分析的 worker 出错：', String((e && e.message) || e)); dropAnalyzeWorker('worker 出错'); });
    analyzeWorker.on('exit', (code) => { if (analyzeWorker) dropAnalyzeWorker(`worker 退了（code ${code}）`); });
  }
  return analyzeWorker;
}

// 把 PCM 丢给 worker 算（不堵主线程）。worker 不可用 ⇒ 抛错，调用方走主线程兜底。
export function analyzePcmInWorker(pcm, rate) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = workerForAnalyze(); } catch (e) { reject(e); return; }
    const id = ++analyzeSeq;
    analyzePending.set(id, { resolve, reject });
    const onMessage = (msg) => {
      if (!msg || msg.id !== id) return;
      w.off('message', onMessage);
      const p = analyzePending.get(id);
      if (p) { analyzePending.delete(id); p.resolve(msg); }
    };
    w.on('message', onMessage);
    // PCM 的底层 buffer 搬过去（transfer：零拷贝）。
    const ab = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
    w.postMessage({ id, pcm: ab, rate }, [ab]);
  });
}

// 分析一段音频：buf 是音频文件的原始字节（ffmpeg 自己认格式）。
// 返回 { chorusAt, total }：chorusAt 是副歌起点（秒，整数；分析不出来是 null），total 是歌总长（秒）。
// 副歌算法**只从 js/chorus-core.js 来**（服务端与浏览器同一函数同一组常量，`server/SPEC.md` 的「端点」一节）。
export async function analyze(buf, rate = ANALYZE_RATE) {
  const pcm = await ffmpegRun(
    ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', String(rate), 'pipe:1'],
    buf, ANALYZE_TIMEOUT_MS,
  );
  return pcmToChorus(pcm, rate);
}

// 分析一个**本地文件**（ADR-0045：整曲缓存里的那一份）：`-i <文件>` 让 ffmpeg 自己读盘，
// 不用把整首再搬一遍进内存 —— 整曲缓存存在的意义之一。
export async function analyzeFile(file, rate = ANALYZE_RATE) {
  const pcm = await ffmpegRun(
    ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 's16le', '-ac', '1', '-ar', String(rate), 'pipe:1'],
    null, ANALYZE_TIMEOUT_MS,
  );
  return pcmToChorus(pcm, rate);
}

// PCM → { chorusAt, total }：「PCM 换算 + 能量包络」是同步重活 ⇒ 放 worker 里跑，别把事件循环堵住（ADR-0041）。
// worker 起不来 ⇒ 退回主线程算（慢一点，但出得来结果）。
async function pcmToChorus(pcm, rate) {
  let r;
  try {
    r = await analyzePcmInWorker(pcm, rate);
  } catch (e) {
    r = analyzePcm(pcm, rate);   // worker 起不来 ⇒ 退回主线程算
  }
  if (r.error) console.warn('[clip] 副歌起点算不出来：', r.error);
  return { chorusAt: r.chorusAt ?? null, total: r.total };
}

// 副歌分析的入口：源要么是缓存里的**文件路径**（{ path }），要么是刚下回来的**字节**（{ bytes }）。
// 落盘失败（磁盘满 / 目录不可写）时只有字节 ⇒ 走字节那条老路。
export async function analyzeSource(src, rate = ANALYZE_RATE) {
  if (src && src.path) return analyzeFile(src.path, rate);
  return analyze(src && src.bytes, rate);
}

// 这一首的 info 缓存里有没有歌长（**精确值**：整首解码算出来的）：命中返回秒数，没有 / 缓存坏了返回 0。
// 服务端自己拿歌长时用（server/duration.mjs）：命中 ⇒ 精确值（客户端后来说的数一样准）；
// 不命中 ⇒ 去 ffprobe 探（那是**估计值**，VBR-无 Xing 的 mp3 会偏小 ⇒ 标出来，别拿它换段）。
// info 现在住在整曲缓存里（ADR-0045）⇒ 认歌要带曲库身份（同 rel 在两个库里是两首歌）。
export function cachedTotalFor(sess, rel) {
  if (!rel) return 0;
  const info = songCache().readInfo(sess, rel);
  return Math.round(Number(info && info.total) || 0);
}

// info 的响应体（`server/SPEC.md` 的「端点」一节）：只有两种形状 —— 算出来了 / 算不出来（都带 total 与 chorusAt）。
function infoJson(res, obj) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// 这一首的 info（总长 + 副歌起点）：命中缓存直接给；没有就现算一次并落缓存。
// 算 info 需要**整首**：整曲缓存里有就用缓存里的那份，没有就下一次落盘（ADR-0045）——
// 于是「一首歌只下载一次」：info 与片段共用同一份整曲。
// read / compute 允许外面塞（测试用），默认走「整曲缓存」+ ffmpeg 整首解码。
// 响应体**没有 `clip` 字段**（ADR-0046：ffmpeg 是硬依赖，不存在「服务端能不能切」这件事）。
async function infoFor(rel, sess, read = readWholeSong, compute = analyzeSource) {
  const cache = songCache();
  const hit = cache.readInfo(sess, rel);
  if (hit) return hit;
  const src = await cache.ensureSong(sess, rel, read);
  if (!src) return { total: null, chorusAt: null };   // 缓存写不进去又没字节：当作「分析不出来」
  const r = await compute(src);
  const payload = { total: r?.total ?? null, chorusAt: r?.chorusAt ?? null };
  cache.writeInfo(sess, rel, payload);
  return payload;
}

// info 的在途（键 → Promise）：**同一首歌同时只算一次** —— 几个玩家一起问、或者服务端后台预热撞上
// 客户端那一发，都等同一个 Promise：不重复下载整首、不重复整首解码（`server/SPEC.md` 的「缓存」一节）。
// 键里带曲库身份（ADR-0045）：两个曲库里同名的歌是两首歌，各算各的。
const infoJobs = new Map();
export function infoJob(rel, sess, read, compute) {
  const key = `${songCache().libraryDir(sess)}|${rel}`;
  let job = infoJobs.get(key);
  if (job) return job;
  const p = infoFor(rel, sess, read, compute)
    .finally(() => { if (infoJobs.get(key) === p) infoJobs.delete(key); });
  infoJobs.set(key, p);
  return p;
}

// 后台预热：抽到歌时就把这一首的 info 算好（`server/SPEC.md` 的「缓存」一节）——
// 客户端那发 `?info=1` 于是多半是读缓存（毫秒级），不必在开局的关键路径上等整首下载 + 整首解码。
export function warmInfo(sess, rel) {
  if (!rel) return Promise.resolve(null);
  return infoJob(rel, sess).catch((e) => {
    console.warn('[clip] 预热 info 失败：', rel, String(e?.message || e));
    return null;
  });
}

// ?info=1：报这首歌的副歌起点与总长（`server/SPEC.md` 的「端点」一节）。
export async function serveInfo(req, res, { rel, sess, read }) {
  try {
    const payload = await infoJob(rel, sess, read);
    infoJson(res, payload);
  } catch (e) {
    // 分析不出来是「这首文件的性质」，不是服务能力缺失：200 + 一行 warn，**不是** 502（`server/SPEC.md` 的「端点」一节）。
    console.warn('[clip] 分析不出来：', rel, String(e?.message || e));
    infoJson(res, { total: null, chorusAt: null });
  }
}

// 参数不合法（`server/SPEC.md` 的「端点」一节）：400 + text/plain + 体逐字 `bad clip`（不是 JSON）。
export function badClip(res) {
  res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('bad clip');
}

// 发音频：命中缓存时按 Range 应（206/416），没 Range 就 200 整段（与 proxyDav 同口径）。
function sendAudio(req, res, buf) {
  const total = buf.length;
  const head = { 'content-type': 'audio/mpeg', 'cache-control': 'private, max-age=86400', 'accept-ranges': 'bytes' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req?.headers?.range || '').trim());
  if (m) {
    let start = m[1] === '' ? null : Number(m[1]);
    const end = m[2] === '' ? null : Number(m[2]);
    if (start === null) start = end === null ? 0 : Math.max(0, total - end);  // 后缀范围 bytes=-N
    const last = end === null || end >= total ? total - 1 : end;
    if (!Number.isFinite(start) || start > last || start >= total) {
      res.writeHead(416, { ...head, 'content-range': `bytes */${total}` });
      res.end();
      return;
    }
    const slice = buf.subarray(start, last + 1);
    res.writeHead(206, { ...head, 'content-length': String(slice.length), 'content-range': `bytes ${start}-${last}/${total}` });
    res.end(slice);
    return;
  }
  res.writeHead(200, { ...head, 'content-length': String(total) });
  res.end(buf);
}

// 每生成 40 片扫一次缓存目录（`server/SPEC.md` 的「缓存」一节）：切片文件超过上限就按「最久没用」（atimeMs || mtimeMs）删到保留线。
let genCount = 0;
function countClip() {
  genCount += 1;
  if (genCount % SWEEP_EVERY === 0) sweep();
}

function sweep() {
  const cfg = config();
  const now = Date.now();   // .part：写一半挂掉的半成品（writeAtomic 先写 .part 再 rename），mtime 超过 1 小时的删掉
  try { for (const f of readdirSync(cfg.clipDir).filter((f) => f.endsWith('.part'))) {
    try { if (now - statSync(join(cfg.clipDir, f)).mtimeMs > PART_TTL_MS) rmSync(join(cfg.clipDir, f)); } catch { /* 已经不在了 */ }
  } } catch { /* 目录不在了 */ }
  // 旧口径的 info 缓存（*.info.json）搬去整曲缓存了（ADR-0045）⇒ 这里剩下的是死文件，顺手删掉。
  try { for (const f of readdirSync(cfg.clipDir).filter((f) => f.endsWith('.info.json'))) {
    try { rmSync(join(cfg.clipDir, f)); } catch { /* 删不掉就算了 */ }
  } } catch { /* 目录不在了 */ }
  let names = [];
  try { names = readdirSync(cfg.clipDir).filter((f) => f.endsWith('.mp3')); } catch { return; }
  if (names.length <= cfg.clipMaxFiles) return;
  const timed = names.map((f) => {
    let at = 0;
    try { const st = statSync(join(cfg.clipDir, f)); at = st.atimeMs || st.mtimeMs; } catch { /* 刚被删了 */ }
    return { f, at };
  }).sort((a, b) => a.at - b.at);
  const drop = timed.length - cfg.clipKeepFiles;
  for (let i = 0; i < drop; i += 1) {
    try { rmSync(join(cfg.clipDir, timed[i].f)); } catch { /* 已经不在了 */ }
  }
}

// 切不出来（`server/SPEC.md` 的「端点」一节）：502 + 固定文案，**不许**返回空的 200。
function clipFail(res) {
  res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: '切不出这一段：文件读不到，或者不是音频' }));
}

// 切一片：ffmpeg 从源音频里取 [t, t+d) 秒，编成 128 kbps 单声道 mp3（字节从 stdout 出）。`-vn` = 不要视频流：封面在源 mp3 里是 mjpeg attached-pic 流，不加 `-vn` 时 `-f mp3` 会把它**重编码成 PNG** 写进 ID3v2 APIC 帧 —— 多出来的字节随封面分辨率变（纯色 600×600 只 +2.4 KB，真照片才是 190 KB 级），不是固定值。
//
// 源是**文件**而不是 pipe：这样 `-ss` 才能放在 `-i` 前面（输入侧 seek）。
// 为什么：pipe 输入没法 seek ⇒ `-ss` 只能放在 `-i` 后面 ⇒ ffmpeg 得从歌头一路解码到 t
//（三分半的歌上，副歌那一段就是解三分半）⇒ 几片一起切就把 CPU 吃满，连带把 HTTP 响应拖慢
//（线上实测：副歌里那句「准备好了」等了两秒 —— ADR-0041）。
// 输入侧 seek 把解码量降到「一个关键帧间隔」；起点仍然准（ffmpeg 默认 accurate seek：
// 先 seek 到 t 之前的关键帧，再解到 t 把前面的丢掉 ⇒ 出来的这一段就是从 t 开始的）。
// 切片的 ffmpeg 参数（导出来是为了让测试能锁住「-ss 在 -i 前面」这条口径）。
// **输入侧 seek**：`-ss` 放在 `-i` **前面** ⇒ ffmpeg 直接跳到 t 附近解（老口径 `-ss` 在 `-i` 后面
// ⇒ 只能从歌头一路解到 t：pipe 不可 seek ⇒ 一首歌的三段 + 副歌要解 450 秒音频，
// NAS 的 CPU 被吃满 ⇒ Node 抢不到 CPU ⇒ 连 /ready 都要等一两秒（ADR-0041））。
export function clipFfmpegArgs(file, t, d) {
  return [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(t), '-i', file, '-t', String(d), '-vn',
    '-b:a', String(CLIP_BPS), '-ac', '1', '-ar', String(CLIP_RATE), '-f', 'mp3', 'pipe:1',
  ];
}

export function ffmpegClip(file, t, d) {
  return ffmpegRun(clipFfmpegArgs(file, t, d), null, ANALYZE_TIMEOUT_MS);
}

// 源音频落临时文件（给输入侧 seek 用）：名字带内容哈希 + 序号（同一首歌并发切也不会互相踩），
// 扩展名跟曲库里那个文件一致（ffmpeg 先看扩展名再探内容 ⇒ 名字要对得上）。
// 放系统临时目录（不是曲库那个盘）：写的是本地盘，不是网络盘。
let tmpSeq = 0;
async function writeTempSource(src, rel) {
  const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(String(rel || '')) || [null, 'bin'])[1].toLowerCase();
  const h = createHash('sha1').update(`${rel}|${src.length}`).digest('hex').slice(0, 12);
  const file = join(tmpdir(), `gts-clip-src-${h}-${process.pid}-${tmpSeq++}.${ext}`);
  await writeFile(file, src);
  return file;
}

// 切一片：?t=&d= → 200 audio/mpeg（命中缓存按 Range 应 206/416）；切不出来 → 502（不泄 500、不许空 200）。
// 并发规矩（ADR-0004）：
//   - 同一段只切一次（单飞）：几个人同时预取同一段，只跑一次 ffmpeg。
//   - 正式取优先于预取：预取是「提前来取」，正式取是「到点要播的那一段」——
//     后者永远排前面（弱网机器上几个 ffmpeg 一起跑会互相拖慢，实测三个请求 1.85 / 3.2 / 2.04 秒）。
//   - ffmpeg 同时最多跑 MAX_CLIP_JOBS 个：再多的排队，不许把机器打满。
export async function serveClip(req, res, { rel, t, d, sess }) {
  const cfg = config();
  const file = join(cfg.clipDir, clipKey(sess, rel, t, d));
  try {
    await ensureClipDir(cfg.clipDir);
    let buf = null;
    if (existsSync(file)) buf = readFileSync(file);
    if (!buf) {
      buf = await cutClip(file, rel, t, d, sess, isPrefetchReq(req));
    } else if (buf.length < CLIP_MIN_BYTES) throw new Error(`切不出这一段：缓存里只有 ${buf.length} 字节（低于下限 ${CLIP_MIN_BYTES}，没有音频帧）`);
    sendAudio(req, res, buf);
  } catch (e) {
    console.error('[clip] 切片失败：', rel, String(e?.message || e));
    if (res.headersSent) { try { res.destroy(); } catch {} }
    else clipFail(res);
  }
}

// 预取请求带这个头（客户端提前来取下一段时加）：服务端据此把它排到正式取后面。
// 走请求头而不是 query 参数：query 会进 URL，浏览器缓存就按两个不同的 URL 存两份字节。
function isPrefetchReq(req) {
  const h = req && req.headers ? req.headers['x-gts-prefetch'] : '';
  return !!h;
}

// 切一段（带单飞与排队）。同一段已经在切 ⇒ 等它切完，不重复跑 ffmpeg。
async function cutClip(file, rel, t, d, sess, prefetch) {
  const key = clipKey(sess, rel, t, d);
  let job = clipJobs.get(key);
  if (!job) {
    job = (async () => {
      await takeClipJob(prefetch);
      try {
        // 整首从哪儿来（ADR-0045）：**整曲缓存**里有就直接用 —— 不再为切一段下载一次整首；
        // 没有就下一次并落盘（以后切别的段、算 info 都用这一份）。落盘失败（磁盘满 / 目录不可写）
        // 才退回老路：写临时文件再切。
        // 下载那一下放宽到 20 秒（跟 SPEC 里「读文件头 20s」一个口径）：NAS 慢一点（等第一个
        // 字节超过 5 秒）就掐掉的话切片直接失败、这一段没声音（502，没有片段可取 —— 服务端
        // 不再有「放整首」那条降级路，ADR-0046）。
        const src = await songCache().ensureSong(sess, rel);
        let out;
        if (src && src.path) {
          // 缓存里的整曲就是本地文件 ⇒ ffmpeg 直接输入侧 seek（ADR-0041），不用再复制一份。
          out = await ffmpegClip(src.path, t, d);
        } else {
          // 退化路径：只有字节（缓存写不进去）⇒ 落成临时文件再切（ffmpeg 能输入侧 seek ⇒ 不用从歌头解到 t）。
          const bytes = src && src.bytes ? src.bytes : Buffer.from(await davRead(sess, rel, '', 20000));
          const tmp = await writeTempSource(bytes, rel);
          try {
            out = await ffmpegClip(tmp, t, d);
          } finally {
            await rm(tmp, { force: true }).catch(() => {});
          }
        }
        if (out.length < CLIP_MIN_BYTES) throw new Error(`切不出这一段：ffmpeg 只吐了 ${out.length} 字节（低于下限 ${CLIP_MIN_BYTES}，没有音频帧）`);
        // 字节上限：超了就是「切不出来」（502），**不许**静默截断（`server/SPEC.md` 的「缓存」一节的 CLIP_MAX_BYTES）。
        if (out.length > CLIP_MAX_BYTES) throw new Error(`切出的字节超上限：${out.length} > ${CLIP_MAX_BYTES}`);
        writeAtomic(file, out);
        countClip();
        return out;
      } finally { giveClipJob(); }
    })();
    clipJobs.set(key, job);
    // 这一趟失败/结束以后，同一段下次再来重新切（缓存里没有成品）
    job.catch(() => {}).then(() => { if (clipJobs.get(key) === job) clipJobs.delete(key); });
  }
  return job;
}
