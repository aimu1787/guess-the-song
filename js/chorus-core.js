// 副歌算法的唯一权威（阶段 8 · S8-1 抽出）：常量 + 纯函数，一份就够。
// 页面（js/player.js）与服务端切片（server/clip.mjs）都从这里 import —— 两边算出的
// 副歌起点必须是同一个口径；以前各抄一份常量与算法，抄到第三份就漂了。
//
// 本文件只做纯计算：不碰 DOM、不碰 window、不发请求、不读本地存储，
// 浏览器与 node 都能直接 import。
//
// 常量块在下面（行号与原 js/player.js:9-14 一一对应，SPEC 锚点按这个定位）。
export const CHORUS_LEN = 45;
export const CHORUS_V = 6;            // 算法版本：改了算法就把缓存作废
export const CHORUS_PRE_ROLL = 1.5;   // 副歌起点再往前留 1.5 秒，别从高潮硬切
export const CHORUS_MAX_BACK = 30;    // 从最响点往回找副歌起点，最多 30 秒
export const CHORUS_FLOOR = 0.75;     // 能量掉到“副歌响度”的 75% 以下，就认为副歌从下一格才开始
export const CHORUS_LEVEL_Q = 0.9;    // 用全曲能量的 90 分位当“副歌响度”（比最大值稳）

// 片段（切片）单段最长多少秒：46 而不是 45 —— 给「45 秒 + pre-roll 取整 + mp3 帧对齐」
// 留 1 秒（`server/SPEC.md` 的「缓存」一节用断言锁住 46 ≥ 45）。
// **两处同值**：js/chorus-core.js（本处）/ server/clip.mjs:23 ——
// 改一处要同时改另一处（js/player.js 不算一处：它从本文件 import CLIP_MAX_SEC）。
export const CLIP_MAX_SEC = 46;

// 切片重编码的码率（服务端 ffmpeg 的 `-b:a`）：128 kbps。
// 放在这个「两边共用」的文件里，是因为**浏览器也要用它**：客户端得靠它分清
// 「拿回来的是一段」还是「服务端切不了、把整首代理过来了」（`js/room-page/song.mjs` 的
// `looksLikeSegment`）。服务端从本文件 import（`server/clip.mjs`）——
// 数字只在**一处**定义（`server/SPEC.md` 的「缓存」一节「常量写一次」）。
export const CLIP_BPS = 128000;
// 一秒多少字节：码率是「每秒多少**比特**」，要字节得除以 8。
export const CLIP_BYTES_PER_SEC = CLIP_BPS / 8;
// 服务端拒绝比这更大的片段（切出来也不给）⇒ 比它大的响应**一定不是**一段。
export const CLIP_MAX_BYTES = 768000;

// 副歌起点检测（纯函数）：从单声道 PCM 算出副歌起点（秒）。
// pcm: Float32Array 采样；rate: 采样率（Hz）。音频太短就抛错（与原实现逐字一致）。
export function chorusFromPcm(pcm, rate) {
  const hop = Math.max(1, Math.round(rate * 0.25));
  const env = [];
  for (let i = 0; i < pcm.length; i += hop) {
    let sum = 0, n = 0;
    for (let j = i; j < Math.min(i + hop, pcm.length); j += 16) { sum += pcm[j] * pcm[j]; n++; }
    env.push(n ? Math.sqrt(sum / n) : 0);
  }
  if (env.length * 0.25 < CHORUS_LEN) throw new Error('音频太短，找不到副歌');

  // 2 秒滑动平均，抹掉鼓点瞬态
  const smooth = env.map((_, i) => {
    let sum = 0, n = 0;
    for (let j = Math.max(0, i - 4); j <= Math.min(env.length - 1, i + 4); j++) { sum += smooth0(env, j); n++; }
    return sum / n;
  });
  function smooth0(arr, j) { return arr[j]; }

  // 1) 全曲最响的一点 —— 副歌高潮就在这附近
  let peak = 0;
  for (let i = 1; i < smooth.length; i++) if (smooth[i] > smooth[peak]) peak = i;

  // 2) “副歌响度”取全曲能量的 90 分位（比最大值稳，不会被一下爆音带偏）
  const sorted = smooth.slice().sort((a, b) => a - b);
  const level = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * CHORUS_LEVEL_Q))];

  // 3) 从最响点往回找：只要能量还在副歌响度的 75% 以上，就还在副歌里；
  //    遇到明显安静下去的那一格，那里就是副歌真正开始的地方。最多往回找 30 秒。
  const maxBack = Math.round(CHORUS_MAX_BACK / 0.25);
  let startIdx = peak;
  while (startIdx > peak - maxBack && smooth[startIdx - 1] >= level * CHORUS_FLOOR) startIdx--;

  // 4) 再往前留一点余量，别从高潮硬切
  startIdx = Math.max(0, startIdx - Math.round(CHORUS_PRE_ROLL / 0.25));

  // 5) 起点太靠前/太靠后都要夹住，保证能播满 45 秒
  const maxStartSec = Math.max(0, Math.floor(env.length * 0.25 - CHORUS_LEN));
  const at = Math.min(Math.round(startIdx * 0.25), maxStartSec);
  return at;
}

// 副歌片段窗口（唯一口径，阶段 8 · S8-5）：
// 「预取下一首那一段」与「副歌开播那一段」都必须走这里 —— 两边算出来的 {t,d} 逐字相同，
// 浏览器缓存才命得上（`js/room-page/SPEC.md` 的「问题与验收判据」一节 G2：一首歌跑完猜歌段 + 副歌段 ≤2 个片段）。
// 以前这两处各算各的（预取取整过、播放取整过、起点还差一个 pre-roll），于是同一段音频
// 被当成两段各下一次 —— 缓存命不中，G2 直接破。
//   - t：副歌起点往前留 PRE_ROLL（别从高潮硬切），**再取整**：播放器的段起点会 floor
//     （js/player.js setStartSeconds），取整之后「段起点 = 片段起点」才成立，
//     不然播放时会以为自己在片段外、又去取一段新的（多一次请求）。
//   - d：副歌长 + PRE_ROLL，按 CLIP_MAX_SEC 夹住（服务端也按同一个值夹）。
// 副歌起点不知道（null / undefined / 非有限）→ 返回 null，调用方走整首降级，不猜。
export function chorusWindow(chorusAt) {
  if (chorusAt === null || chorusAt === undefined || chorusAt === '') return null;
  const at = Number(chorusAt);
  if (!Number.isFinite(at)) return null;
  const t = Math.max(0, Math.round(at - CHORUS_PRE_ROLL));
  const d = Math.min(CLIP_MAX_SEC, Math.max(1, Math.round(CHORUS_LEN + CHORUS_PRE_ROLL)));
  return { t, d };
}
