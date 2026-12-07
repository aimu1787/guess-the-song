/* 房间这一首的「歌曲运行时」（阶段 2b 建）：两页共用的播放同步 + 音频预载接线。
 *
 * 这一份收走两页原来一字不差抄着的那些活儿：
 *   - 播放同步（syncPlayback）、取歌（loadRoomSong）、清画面（clearSongDisplay）；
 *   - 报时长 / 报「加载好」（reportDuration / reportLoaded）；
 *   - 预取下一首（prefetchNextSong / ensureNextSongLoaded）；
 *   - 时长徽标、年代徽标（syncDurBadge / syncEraBadge）；
 *   - **音频预载的装配**：js/room-audio.js 是唯一实现，这里把它的七个口子
 *     （setStatus / waitCanPlay / load / probe / onDuration / onReady / getState）接起来 ——
 *     两页原来各 29 行的 createRoomAudio({...}) 装配块收成这一份，行为参数一个字没动。
 *
 * 两页不一样的地方一律走 hooks —— 这里**不许**出现 if (mode === 'bid')：
 *   - 哪些阶段算「猜歌中 / 要清屏 / 要预载」（guessPhases / clearPhases / preloadPhases）；
 *   - 播放 key 怎么算（playbackKey）、同一首歌换段是续播还是重载（isSameSong）；
 *   - 开播时刻怎么算（serverSkew / startAtMs / segmentAtMs）；
 *   - 报时长用哪个口径（reportDuration）、拍卖页独有的重播时序
 *     （onLoadStart / onAfterPreload / onBeforePlay / onNewSong）。
 *
 * 播放器（player）在页面末尾才赋值，所以一律经 hooks.getPlayer() 现取现用；
 * 这一份的播放态（songKey / clearedSongId / preloadPendingId / audioReadyFor /
 * prefetchedSongId / lastNextLoadTry / reportedLoadedFor）
 * 都是闭包里的实例变量，绝不落成模块级 let（阶段 1 踩过模块级游标跨文档串状态的坑）。
 * （这三个「加载」游标只在本模块里用：从 ADR-0038 起它们不再对外暴露 —— 加载遮罩没了，
 *   没人需要从外面问「这一首装好了吗」。）
 *
 * 顶层不碰 document / window / localStorage：
 * `node -e "import('./js/room-page/song.mjs')"` 只加载代码，不动页面。
 */
import { fmtTime, decadeOf, isNum } from '../util.js';
import { createRoomAudio } from '../room-audio.js';
// 两端时钟的差：全页只有 clock.mjs 这一处算（ADR-0008）——这里只读它算好的那份。
import { clockSkewOf } from './clock.mjs';
// 副歌那一段的窗口：走 js/chorus-core.js 的 chorusWindow（唯一口径）
//（服务端算副歌用的是同一组常量，`server/SPEC.md`「端点」一节 / `js/room-page/SPEC.md`「播放器接口」一节 P1）——这里**不许写 45 / 1.5 这种字面量**。
import { chorusWindow, CLIP_BYTES_PER_SEC, CLIP_MAX_BYTES } from '../chorus-core.js';
// 封面地址：揭底那一刻与副歌装歌那一刻都要写，两处地址必须逐字相同（见 cover-url.mjs）
import { coverUrl } from './cover-url.mjs';
// 片段字节怎么取：一次取完整段，还是分块顺序取（ADR-0044 —— 副歌片段那 750KB
// 一次下手会把同一拍里的小请求压在它后面；分块取之后就没这个问题了）。
// 理由与实测见 js/room-page/clip-fetch.mjs 的文件头。
import { fetchClipBytes } from './clip-fetch.mjs';
// 排查埋点：把「新一轮开始 → 装进播放器 → 报加载好 → 出声」这条链摊成时间线。
// 默认就打控制台（每行带 [trace] 前缀），想安静就 URL 带 ?trace=0。详见 js/trace.js。
import { trace } from '../trace.js';

// 问服务端「这一首能不能切片」（?info=1）的上界，毫秒。**唯一权威处是
// `js/room-page/SPEC.md` 的 `CLIP_INFO_TIMEOUT_MS` 声明**（那里写清了取这个值的理由与代价）；
// 本行只引用那个值，不在别处再写一遍数字。
export const CLIP_INFO_TIMEOUT_MS = 8000;

// 没有 hook 时的兜底口径：以拍卖页为准（SPEC「已定 2」：阶段 2 合并以拍卖为准，
// 单排页的差异用自己的 hook 保留）。
const DEFAULT_PLAYBACK_KEY = (s) => `${s.songId}|${s.startAt}|${s.dur}`;
const DEFAULT_GUESS_PHASES = ['guessing'];
const DEFAULT_CLEAR_PHASES = [];
const DEFAULT_PRELOAD_PHASES = [];

// 年代徽章的文案：**服务端一直下发 songYear**（是提示、不是剧透）⇒ 拿它算，
// 不必等 250ms 一次的 syncEraBadge 那一拍补。
// 为什么单独拎出来：徽章只有这一格在猜歌阶段是**看得见的**
//（`body.guess` 把曲名 / 歌手 / 专辑的文字改成透明并盖上灰条，只有年代露着），
// 所以这一格一写错就是一眼看得见的闪（GTS-10：换段时闪成「年代未知」107~188ms）。
export function eraTextOf(s) {
  const year = Number((s && s.song && s.song.year) || (s && s.songYear) || 0);
  return year > 0 ? decadeOf(year) : '年代未知';
}

export function createSongRuntime({ mode = 'solo', els, hooks = {} } = {}) {
  const h = hooks;
  // mode 只跟 createRoomPage 保持签名对称：这里**不给它开 if (mode === 'bid') 的后门**，
  // 两页的差异一律从 hooks 递进来（见文件头的说明）。
  void mode;

  // 提示条（右下角横条）：页面建好了递进来（一个实例，js/room-page/arena.mjs 同款）。
  // 「这一段没取到」就靠它告诉本机的玩家一句（ADR-0002）。
  const toast = h.toast || null;

  // —— 这一份播放态（每个实例各持一份，绝不落成模块级 let）——
  let songKey = '';            // 现在这一首的播放 key（差分用）
  let clearedSongId = '';      // 已经在倒计时里清过画面的那首歌（别每次快照都清一遍）
  let preloadPendingId = '';   // 正在装哪一首（装好就清空）
  let audioReadyFor = '';      // 本机这一首真的能出声了
  let prefetchedSongId = '';   // 正在预取哪一首（取完就清空）
  let nextPrepTried = '';      // 「下一首的问信息 + 整首降级」那一趟跑过的歌号
  let nextPrepAt = 0;          // 上一次跑的时刻（退避 2 秒再跑）
  let lastNextLoadTry = 0;     // 上一次试着取下一首的时刻（失败以后隔两秒再试）
  let reportedDuration = 0;    // 报出去的歌长
  let reportedDurationFor = ''; // 报的是哪一首（同一首不重复报）
  // 上一次挂上去的封面地址：变了 = 封面**刚挂上**（刚换歌）
  let lastCoverUrl = '';
  // 封面刚挂上时，「下一首的准备」晚一个宏任务再发（见 prepNextSong 的注释）
  let coverPrepPending = false;
  let coverPrepTimer = null;
  const reportedLoadedFor = new Set();   // 已经报过「加载好」的键（每首歌一次）
  // —— 猜歌阶段的「下一段预取」（ADR-0001 / ADR-0002）——
  // 键 = 歌号 + 这一段的窗口（起点秒 + 时长秒）：同一个键 = 同一段字节。
  // state：'busy' 在取 / 'ok' 取到了（字节在本机缓存里）/ 'failed' 取不到。
  const segPrefetches = new Map();
  let segRetryTimer = null;    // 「切段前 3 秒再试一次」的那一下
  const startPreps = new Map(); // 键 → 开播前那一趟准备工作的 Promise（同一段只做一次）
  // 副歌片段的在途请求：地址 → 那个 Promise（同一段不许并起来取两遍）
  const chorusFetches = new Map();
  // —— 片段（切片）这一层的记忆（阶段 8）——
  const clipPlans = new Map();    // 歌号 → { clip, total, chorusAt }（问过 ?info=1 的结果；同一首只问一次）
  // 正在问的歌号 → **在飞的那个** Promise<plan>（同一首不许并发问两次）
  // 早先这是个 Set，撞上「已经在问了」就 return null —— 那把「还在问」说成了「问不到」，
  // 调用方（load）拿到 null 就判成「这一首切不了」，改放整首（服务端明明说能切）。
  const clipAsking = new Map();
  // 「问过、没问到」的歌号 → 那份 unknown plan（{ clip: null, failed: true, why }，原因也在里面）。
  // **只记「问过」**（不记「切不了」）：问失败也算问过 —— 「一首歌 ?info=1 至多一次」
  // （这一首的 ?info=1 恰好 1 条、换第二首之后总条数恰好 2）：不然同一首会被问出好几条（换歌那一刻再问一次、
  // 副歌后台再问一次 ⇒ 条数破约）。
  // **为什么故意不淘汰**（`clipPlans` 那个表有 8 条 LRU，这张表没有）：一局里歌数有限（几十首），
  // 几十字节一条；淘汰它 ⇒ 同一首会被重问 ⇒ 上面那条「至多一次」就破了。
  // 它同时是「这一首本局按 unknown 处理」的**唯一**记录（`clipUnknownFor` 读它）。
  const clipUnknown = new Map();
  const clipFallback = new Set(); // 这一首已经回落整首了（这一段切不出来过）：不再试片段
  // 服务端**不认**的歌号（404）：那个号被退回曲库了、或房间已经不在。
  // 整首也是同一个号 ⇒ 回落整首必然也 404 ⇒ 认出来就别再追它（ADR-0041）。
  const clipGone = new Set();
  // 服务端**切不出来**的歌号（502，`server/clip.mjs` 的 cutClip）：那个文件自己没音频帧 /
  // DAV 上读不到 ⇒ 同一首的每一段都会是 502（ADR-0048）。
  // 认出来之后：其余的段一律不发请求（预取照样记 failed，流水线照样往下走）——
  // 不然 3 块 × 3 次重试 = 白等 20 秒网络，还把换歌门拖到 8 秒超时。
  // 注意和 clipGone 分开：502 不意味着「歌号不认了」（那个号还是有效的，整首回落那条路留着）。
  const clipDead = new Set();
  // 服务端**能不能切片**：这是**服务端进程级**的能力，不是某一首歌的事
  // （`server/clip.mjs` 的 `usable()` 只探一次 ffmpeg；探不到就一直探不到）。
  // 问任何一首的 ?info=1 都能学到 ⇒ 学到一次就一直用（换歌不用再问）。
  // null = 还没学到（不知道）。
  let serverCanClip = null;
  // 这一首的「当前片段」正在取/装（取字节 + 装进播放器）：下一段的预取等它**落定**再开始。
  // 两个理由：① 下载顺序（ADR-0005）：当前片段 → 预取片段 → 副歌片段（两条路同时打过去
  // 就不是这个顺序了）；② 降级服务器（切不了，任何片段地址都代理整首）：两条路同时打过去
  // ⇒ 整首被下两遍。
  let currentFetch = Promise.resolve();
  // 每首歌一条串行链（ADR-0039）：同一首歌的四块按「第 1 段 → 第 2 段 → 第 3 段 → 副歌」取，
  // **别的歌不参与排队**。
  //
  // 为什么不是一条全局链（ADR-0011 那句「下一首排在这一首的下一段之后」已被 ADR-0039 取代）：
  // 一条全局链会把下一首的第 1 段排在当前这一首的**副歌片段**（46 秒 ≈ 745KB）后面
  // ⇒ 换歌那道门（服务端只认下一首的第 1 段，`onlineNextLoadedAll`）就被那一大块拖住
  // ⇒ 「等副歌加载完才换歌」。实测（慢网下）：全局链里下一首的第 1 段比当前这一首的
  // 副歌片段**晚 600ms**才开始取 ⇒ 门就晚 600ms 才被喂到。
  //
  // 键是「角色 + 歌号」：换歌之后同一首歌会同时占两个角色（刚才是「下一首」、现在是「当前这一首」）
  // ⇒ 两个角色各走各的链，换歌那一刻不用等另一条链的尾巴
  // （字节是同一份，`segPrefetches` 按「歌号+窗口」去重 ⇒ 不会下两遍）。
  const songChains = new Map();   // '角色|歌号' → 这条链的尾巴（在途的那一趟）
  // 换房 ⇒ 上面那两张表里的记录全是**上一个房间**的（歌号可能撞号）⇒ 连带作废。
  // 这正是「本局不重问、下一局/换房再问」里「换房再问」的落点：不清表的话，
  // 新房撞上同一首歌号时会命中上一房的 unknown ⇒ 这一局永远不重问。
  let clipRoomId = '';
  function syncClipRoom() {
    const rid = (h.getRoomId ? h.getRoomId() : '') || '';
    if (rid === clipRoomId) return;
    clipRoomId = rid;
    clipPlans.clear();
    clipUnknown.clear();
    wholeBytes.clear();   // 换房 ⇒ 上一房认出来的「整首代理」不算数（别拿别的房的判断当这一首的）
    serverCanClip = null;
  }

  const player = () => (h.getPlayer ? h.getPlayer() : null);
  const state = () => (h.getState ? h.getState() : null);
  const chorus = () => (h.getChorus ? h.getChorus() : null);
  const playbackKey = h.playbackKey || DEFAULT_PLAYBACK_KEY;
  // guessPhases 只驱动 body.classList.toggle('guess')，**不是**加载分支开关
  // （真正的加载分流见下面 87/96/139 那几处硬编码相位）。
  const guessPhases = h.guessPhases || DEFAULT_GUESS_PHASES;
  const clearPhases = h.clearPhases || DEFAULT_CLEAR_PHASES;
  const preloadPhases = h.preloadPhases || DEFAULT_PRELOAD_PHASES;

  // 报时长：默认是单排页的口径（取整），拍卖页用自己的 hook 报原值
  async function reportDuration(dur, s) {
    const roomId = h.getRoomId ? h.getRoomId() : '';
    if (!roomId || !dur) return;
    const sid = (s && s.songId) || '';
    // 服务端已经有长度，但差了 2 秒以上（标签里的时长不准）：照样报上去纠正它
    if (s && Number(s.songDuration) > 0 && Math.abs(Number(s.songDuration) - dur) <= 2) return;
    if (dur === reportedDuration && sid === reportedDurationFor) return;
    reportedDuration = dur;
    reportedDurationFor = sid;
    // **带上歌号**：不带的话服务端分不清「这一首的长度」还是「上一首/下一首的长度」，
    // 写进 `room.songDuration` 就污染了随机起点（服务端按歌号核对，见 `js/room/actions-lobby.mjs`）。
    try { await h.api(`/api/room/${roomId}/duration`, { duration: Math.round(dur), song: sid }); } catch { /* 忽略 */ }
  }
  const reportDur = (dur, s) => (h.reportDuration ? h.reportDuration(dur, s) : reportDuration(dur, s));

  /* ================= 片段（切片）这一层 ================= */
  // 这一首的音频地址（整首形状）：片段地址是在它后面挂 &t=&d=
  const audioBaseOf = (s, songId) => `/api/room/${s.id}/audio?song=${encodeURIComponent(songId)}`;

  // 为什么退回整首：四个原因分开写（`grep '[clip] 退回整首'` 就能看出是哪一种）
  //   plan=null       这一首**没有歌号**（没有歌号 ⇒ 压根没有可切的那一段）
  //   clip=false      服务端说这一首切不了（没装 ffmpeg）
  //   canClip=false   已经学到「服务端切不了」（ADR-0009：预取时按字节数认出来的）
  //   clipFallback=1  这一段之前切不出来过（不再试片段）
  function wholeFallbackWhy(plan, songId) {
    const why = [];
    if (!plan) why.push('plan=null');
    if (plan && plan.clip === false) why.push('clip=false');
    if (serverCanClip === false) why.push('canClip=false');
    if (clipFallback.has(songId)) why.push('clipFallback=1');
    if (plan && plan.why) why.push(`why=${plan.why}`);
    return why.join(',');
  }

  // 记住一个切片计划：最多 8 条，超了淘汰最久没用过的那一条。
  // 命中时先删后插 ⇒ 顺序变成「最近用过」（长局里正在用的那一首不会被后来的挤掉：
  // 被挤掉 ⇒ `js/room-page/chorus.mjs` 拿不到 plan ⇒ 副歌那一步空等 20 秒）。
  const rememberPlan = (songId, plan) => {
    clipPlans.delete(songId);
    clipPlans.set(songId, plan);
    while (clipPlans.size > 8) clipPlans.delete(clipPlans.keys().next().value);
  };
  // 「问过、没问到」的结果（一首一份）：**不是**「切不了」，只是「不知道」
  const unknownPlan = (why) => ({ clip: null, failed: true, total: 0, chorusAt: null, why: why || '问过没问到' });

  // 真去问一次（只有 askClipInfo 会调它）：**问到了**才记进 clipPlans；问不到（超时 / 网络坏 / 500）**不记** ——
  // 「暂时问不到」不是「这首切不了」：记下来等于把这首永久记成切不了（一次抖动就毁掉这一首的片段模式）。
  async function fetchClipPlan(s, songId) {
    try {
      // 上界：服务端算副歌起点是分钟级的（ANALYZE_TIMEOUT_MS = 180000），不设上界 ⇒ 换歌那一刻干等好几分钟
      // （取这个值的理由见 `js/room-page/SPEC.md` 的 `CLIP_INFO_TIMEOUT_MS` 声明）
      const res = await fetch(`${audioBaseOf(s, songId)}&info=1`, { cache: 'no-store', signal: AbortSignal.timeout(CLIP_INFO_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`info ${res.status}`);
      const info = await res.json();
      const plan = {
        clip: !!(info && info.clip === true),
        total: Number(info && info.total) || 0,
        chorusAt: (info && isNum(info.chorusAt)) ? Number(info.chorusAt) : null,
      };
      // 学到服务端的能力（ADR-0009）：这一条对**所有**歌都成立 ⇒ 记住，别每首都问一遍
      if (plan.clip === true) serverCanClip = true;
      else if (plan.clip === false) serverCanClip = false;
      rememberPlan(songId, plan);
      return plan;
    } catch (e) {
      // 问失败 = **不知道**（不是「切不了」）：**不写 clipPlans**（那里只放「问到了」的答案，
      // 写进去等于把这首永久记成切不了 —— 那正是 BL-63 的病灶）；记进 clipUnknown（=「问过、没问到」）。
      const why = (e && e.name === 'TimeoutError')
        ? '超时(' + Math.round(CLIP_INFO_TIMEOUT_MS / 1000) + 's)'
        : String((e && e.message) || e);
      const plan = unknownPlan(why);
      clipUnknown.set(songId, plan);
      console.info('[clip] 问不到这一首的切片信息（' + why + '），这一首先按片段试：', songId);
      return plan;
    }
  }

  // 问服务端一次：这一首能不能切片、整首多长、副歌在哪（?info=1）。
  // 同一首只问一次（问**到了**记在 clipPlans 里，问**不到**记在 clipUnknown 里）：一首歌 ?info=1 至多一次
  // （口径出自阶段 8 的切片音频算式：这一首恰好 1 条、换第二首之后总条数恰好 2）。
  // 问**到了**才记：只有服务端明确说切不了（clip=false）才记成「这一首按整首放」——
  // 问失败（超时 / 网络坏 / 500）**不记**（「暂时问不到」不是「切不了」），降级写在明处（`server/SPEC.md`「降级三态」一节）。
  // **已经在问这一首的时候：等那个在飞的 Promise**（拿到同一个 plan）——
  // 不许当成「问不到」：副歌倒计时里预取下一首，换歌那一刻又要问同一首，
  // 那次问要是被当成「问不到」，这一首就被整首放了（实测过：整首请求来自 js/player.js 的 loadWhole）。
  async function askClipInfo(s, songId) {
    if (!songId) return null;
    syncClipRoom();   // 换房 ⇒ 上一房的记录作废（先清，再查缓存）
    const cached = clipPlans.get(songId);
    if (cached) { rememberPlan(songId, cached); return cached; }   // 命中即刷新（LRU：常用的不被挤掉）
    if (clipUnknown.has(songId)) return clipUnknown.get(songId);   // 问过了、没问到：不再重问（一首歌 ?info=1 至多一次）
    const inflight = clipAsking.get(songId);
    if (inflight) return inflight;    // 已经在问了：等它（同一个 plan），不重问也不返回 null
    const p = fetchClipPlan(s, songId);
    clipAsking.set(songId, p);
    try {
      return await p;
    } finally {
      // 只清自己那一条：后来者（万一有）不能被这次清理带走
      if (clipAsking.get(songId) === p) clipAsking.delete(songId);
    }
  }

  // 这一段的窗口（歌内起点秒 + 时长秒）：**唯一一套取整口径**。
  // 预取下一段时也用它 —— 口径不一样，预取出来的地址和正式播放的地址对不上，
  // 浏览器缓存命不中，那一段等于白下（字节数也白花）。
  function segmentWindow(t0, dur) {
    const t = Math.max(0, Math.round(Number(t0) || 0));
    const d = Math.max(1, Math.round(Number(dur) || 1));
    return { t, d };
  }

  // 这一趟要取哪一段：猜歌段就是 [起点, 起点+时长]。
  // 时长退回 soloDur：倒计时（'starting'）里服务端还没填 `dur`（那是正式开播时才定的），
  // 退 0 的话窗口会算成「0 秒起、1 秒长」的占位片段 —— 服务端要为此白切一段，
  // 还跟真正要用的那一段抢 ffmpeg（ADR-0004）。
  function clipWindow(s) {
    return segmentWindow(s && s.startAt, (s && s.dur) || (s && s.soloDur) || 1);
  }

  // 问回来的东西写回服务端：整首多长走既有的报时长，副歌起点走既有的报副歌
  //（都是既有通道，不新开路由）。片段模式下报的一定是**整首**长度，不是这一段多长。
  // **这份 plan 是哪一首歌的**：songId（不传 = 当前这一首）。
  // 预取下一首时问回来的那份 plan 是**下一首**的 ⇒ 拿它报「当前这一首」会把下一首的歌长
  // 与副歌起点写进当前这一首（服务端按歌号核对 ⇒ 写错歌号就是污染，ADR-0036）。
  // 下一首的那份由 reportNextSongDuration 报（带歌号，服务端按歌号存）。
  async function writeClipInfo(plan, s, songId) {
    if (!plan || !s) return;
    const sid = songId || s.songId;
    if (sid !== s.songId) return;      // 不是当前这一首 ⇒ 不往「当前这一首」身上写
    if (plan.total > 0) await reportDur(plan.total, s);
    // **副歌起点不报**（ADR-0040）：切片模式下服务端自己就分析出来了（?info=1 回的
    // chorusAt 就是它算的，缓存在 clip 目录里）⇒ 客户端再报一遍，是把同一个数在房间里
    // 传一趟（实测还比取副歌片段晚了 8 秒）。
    // 整首模式（服务端没装 ffmpeg）由 js/room-page/chorus.mjs 那条路报：那时服务端算不出来，
    // 客户端本地算出来再报给全房间。
  }

  /* ================= 下一首的「排期」：歌长揭底后报、副歌起点不报（ADR-0036 / ADR-0040） ================= */
  // 下一首有三件事要跟服务端说，各有各的时机（先后顺序不是碰巧，是定下来的）：
  //
  // ① **整首长度**（POST /duration，带歌号）—— **揭底之后立刻报**。
  //    服务端收到就把下一首的两段起点定好（nextSongStartAt）并推快照 ⇒ 客户端趁这一首
  //    还在副歌里把两段都取回来 ⇒ 换歌那一刻直接出声（不必现取：现取要等服务端现切，
  //    弱网下 1~3 秒 ⇒ 开播那一刻是空的 —— 上一轮实测整首歌晚开约 0.65 秒）。
  //    **早报不会白报**：下一首是**这一首开始时就定好的**（`js/room/songs.mjs` 的
  //    prepareNextSong 只定一次，换歌那一刻不重抽）⇒ 现在报的就是马上要播的那一首。
  //
  // ② **「下一首的这一块好了」**（POST /loaded，带歌号）—— 资源流水线每取完一块报一声
  //    （ADR-0039：第 1 段 → 第 2 段 → 第 3 段 → 副歌，揭底就开始跑，不等倒计时）。
  //    服务端在倒计时数完时看的是「在线的人都报好了第 1 段没有」（`onlineNextLoadedAll`）：
  //    **门只认第 1 段**（换歌那一刻要播的就是它）⇒ 其余几块 20 秒后才用得上，不喂门。
  //    副歌起点**不再由客户端报**（ADR-0040）：切片模式下服务端自己算得出（?info=1 就带着它），
  //    客户端再报是把同一个数传一趟；整首模式才由客户端本地算出来报（chorus.mjs）。
  //
  // 顺序「报告 → 音频」是**依赖关系**保证的，不靠约定：客户端要取下一首的第一段，
  // 就必须先在快照里看到服务端给出的起点，而服务端只有收到 /duration 才会给那个起点。
  let reportedNextDurFor = '';      // 下一首的歌号：整首长度报过了
  let nextDurPromise = null;       // 正在报歌长的那一趟（防重复：快照每 400ms 来一份，
                                    // 而这个函数是 async ⇒ await 期间下一份快照又进来了 ⇒
                                    // 实测同一首的 /chorus 报了 2 次、/duration 报了 3 次）。
                                    // **谁都能等它**：下一首的流水线要等它报完才开跑（顺序契约）。
  let nextDurFor = '';             // 正在报的是哪一首

  // ① 下一首的整首长度：揭底之后就报（服务端据此定下一首的段起点 ⇒ 客户端才有窗口去取段）
  //    **返回这一趟的 Promise**：调用方要能等「报完了」——
  //    下一首的流水线得排在它后面（用户要的那条线：?info=1 → /duration → 第 1 段 → …，ADR-0039）。
  async function reportNextSongDuration(s) {
    if (!s || s.phase !== 'chorus' || !s.nextSongId) return;
    const sid = s.nextSongId;
    if (reportedNextDurFor === sid) return;
    // **在飞守卫**：同一首同时只跑一趟（报之前就占位，不等报完）
    if (nextDurPromise) {
      if (nextDurFor === sid) { await nextDurPromise; return; }   // 等那一趟报完
      return;
    }
    nextDurFor = sid;
    nextDurPromise = (async () => {
      try {
        const roomId = h.getRoomId ? h.getRoomId() : '';
        if (!roomId) return;
        const plan = await askClipInfo(s, sid);
        if (!plan || plan.failed) return;      // 问不到：不知道就别报（别拿猜的值去污染服务端）
        if (!(plan.total > 0)) return;
        await h.api(`/api/room/${roomId}/duration`, { duration: Math.round(plan.total), song: sid });
        reportedNextDurFor = sid;               // 报上了才记：报不上要能再来一次
      } catch { /* 报不上就算了：下一份快照会再试 */ }
      finally {
        if (nextDurFor === sid) { nextDurFor = ''; nextDurPromise = null; }
      }
    })();
    return nextDurPromise;
  }

  /* ================= 资源流水线（ADR-0039） ================= */
  // 一首歌的资源按**同一条顺序**取，每取完一块报一声「加载好」：
  //   第 1 段 →（已加载）→ 第 2 段 →（已加载）→ 第 3 段 →（已加载）→ 副歌 →（已加载）
  // 两条流水线：
  //   · 下一首：**揭底就跑**（这一首还在唱；下一首的副歌片段要到换歌之后 45 秒才用得上 ⇒ 这会儿取正好）；
  //   · 当前这一首：**进猜歌页面就跑**（开场那 3 秒倒计时里）。
  // 流水线**不受倒计时影响**，也不打断倒计时 —— 它只是一串后台下载。
  // （这一条取代 ADR-0034 的第 ② 条：下一首的副歌片段不再等「进入下一首」的倒计时，
  //   改到揭底时按同一条流水线取。）
  //
  // 「已加载」带 part（seg1 / seg2 / seg3 / chorus）：服务端换歌的门**只认第 1 段**
  //（换歌那一刻要播的就是它）；其余几段报上去服务端收下但不记账（20 秒后才用得上）。
  const PIPE_PARTS = ['seg1', 'seg2', 'seg3', 'chorus'];
  const PIPE_MAX_TRIES = 3;     // 一块取不到 ⇒ 试三次还不成 ⇒ 跳过这一块（不谎报「加载好」）
  const PIPE_RETRY_MS = 2000;   // 退避：快照每 400ms 一份，不退避就是每份都重取一趟
  const pipes = { cur: null, next: null };
  // 埋点用：上一次见到的相位（变了就记一笔 ⇒ 时间线能看出揭底→开赛→猜歌的间隔）。
  let lastPhase = '';

  // 排到**这一条**链上（ADR-0039）：链上排在前面的先取完 ⇒ 同一首歌的四块按顺序取；
  // 别的歌不在这儿排队（下一首不用等当前这一首的副歌片段）。
  function enqueueChain(key, task) {
    const prev = songChains.get(key) || Promise.resolve();
    const p = prev.catch(() => {}).then(task);
    const tail = p.catch(() => {});
    songChains.set(key, tail);
    // 链空了就把这一条记录删掉（歌一首接一首地换，这张表不能一直长）
    tail.then(() => { if (songChains.get(key) === tail) songChains.delete(key); });
    return p;
  }

  // 这一块（某一段）的歌内起点（服务端唯一定义起点，ADR-0001）：
  //   数字 = 起点（秒）；null = 没有这一块（跳过）；0 = 还没定（等下一份快照）。
  //   当前这一首：第 1 段 startAt、第 2 段 nextStartAt、第 3 段 thirdStartAt；
  //   下一首：nextSongStartAt / nextSongNextStartAt / nextSongThirdStartAt。
  function pipeStartAt(s, kind, part) {
    const raw = (kind === 'cur')
      ? (part === 'seg1' ? s.startAt : (part === 'seg2' ? s.nextStartAt : s.thirdStartAt))
      : (part === 'seg1' ? s.nextSongStartAt : (part === 'seg2' ? s.nextSongNextStartAt : s.nextSongThirdStartAt));
    if (raw === null || raw === undefined) return null;    // 没有这一块
    const t = Number(raw);
    return isFinite(t) ? t : 0;                          // 0 = 待定
  }

  // 强行把链条往后推一格（比如当前这一段装不上 ⇒ 别把后面的下载一起带走，ADR-0010）。
  // 只是**不报**那一段的「加载好」：它确实没装好 ⇒ 不谎报。
  function advancePipeline(s, kind, step) {
    let st = pipes[kind];
    if (!st) {
      st = { songId: kind === 'cur' ? (s.songId || '') : (s.nextSongId || ''), step: 0, busy: false, tries: 0, at: 0, durWaitAt: 0 };
      pipes[kind] = st;
    }
    if (step > st.step) st.step = step;
    pumpPipeline(s, kind);
  }

  // 推进一条流水线：能往下走就走一步（一步取完才走下一步）。
  function pumpPipeline(s, kind) {
    if (!s) return;
    const pl = player();
    if (!pl || !pl.clip) return;          // 整首模式没有「段」这回事（那条路走整首）
    const songId = kind === 'cur' ? (s.songId || '') : (s.nextSongId || '');
    if (!songId) return;
    let st = pipes[kind];
    if (!st || st.songId !== songId) {
      st = { songId, step: 0, busy: false, tries: 0, at: 0, durWaitAt: 0 };
      pipes[kind] = st;
    }
    if (st.busy) return;
    const part = PIPE_PARTS[st.step];
    if (!part) return;                    // 跑完了
    // 当前这一首的第 1 段是「装进播放器」那一步（prepareSongForStart / loadRoomSong 干的）：
    // 它装好了才有第 2 段可取（顺序契约：第 1 段 → 第 2 段 → 第 3 段 → 副歌）。
    if (kind === 'cur' && st.step === 0) {
      if (audioReadyFor !== songId) return;   // 第 1 段还没装好 ⇒ 等它（下一份快照再来）
      st.step = 1;
      return pumpPipeline(s, kind);
    }
    // 这一块要什么？段要服务端的起点（还没定 ⇒ 等下一份快照）；副歌要问回来的信息。
    let win = null;
    if (part !== 'chorus') {
      const t = pipeStartAt(s, kind, part);
      if (t === null) { st.step += 1; return pumpPipeline(s, kind); }   // 没有这一块 ⇒ 跳过
      if (!(t > 0)) return;                                            // 还没定 ⇒ 等
      win = segmentWindow(t, (s.dur || s.soloDur || 1));
    }
    // 退避：这一块刚试过 ⇒ 等一会儿再试（快照每 400ms 一份）
    if (st.at && Date.now() - st.at < PIPE_RETRY_MS) return;
    st.busy = true;
    st.at = Date.now();
    const total = Math.round(Number(kind === 'cur' ? s.songDuration : s.nextSongDuration) || 0);
    // 这一步在等什么、等了多久：链上的排队 + 下载都算在里面。
    const stepT0 = Date.now();
    trace('room.pipeline 开始', { chain: kind, song: songId, part, t: win ? win.t : null, d: win ? win.d : null });
    const p = enqueueChain(`${kind}|${songId}`, () => (part === 'chorus'
      ? prefetchChorusClipOf(s, songId, kind === 'cur' ? s.songDuration : s.nextSongDuration)
      : prefetchSegmentFor(s, songId, win, segKey(songId, win), { totalSec: total })));
    p.then((r) => {
      trace('room.pipeline 完成', { chain: kind, song: songId, part, r, ms: Date.now() - stepT0 });
      st.busy = false;
      if (r === 'ok') {
        // 这一块的字节真在手里了 ⇒ 报一声「加载好了」（带 part）
        reportLoaded(songId, part);
        st.step += 1;
        st.tries = 0;
        st.at = 0;
      } else if (r === 'skipped') {
        // 这一块压根没法预取（切不了 / 没有副歌起点）⇒ 终态，往下走（不谎报「加载好」）
        st.step += 1;
        st.at = 0;
      } else {
        st.tries += 1;
        if (st.tries >= PIPE_MAX_TRIES) { st.step += 1; st.tries = 0; st.at = 0; }
      }
      pumpPipeline(s, kind);
    }).catch(() => { st.busy = false; });
  }

  /* ================= 播放同步 ================= */
  function syncPlayback(s, prev) {
    if (!s) return;
    // 相位变了就记一笔：揭底（chorus）→ 开赛（starting）→ 猜歌（guessing）的时间线靠它拼出来。
    if (s.phase !== lastPhase) {
      trace('room.相位变了', { phase: s.phase, song: s.songId, nextSongId: s.nextSongId, nextSongAt: s.nextSongAt, countdownUntil: s.countdownUntil });
      lastPhase = s.phase;
    }
    // 播放 key：变了才重新取歌 / 重新起播（同一首歌换段时 key 也要变）
    const key = playbackKey(s);
    if (s.phase === 'guessing' && s.songId) {
      // 迟到的旧快照（ADR-0006）：服务端每 400ms 才看一次房间 ⇒ 切段那一刻的推送最晚晚 400ms。
      // 客户端已经按 ADR-0004 在边界准点自己切到下一段了，服务端那份「还停在上一段」的快照
      // 到达时**不许倒回上一段**（实测：40 秒那段晚了 338ms 才出声，中途还重播了上一段）。
      // 判据：这份快照的段序号比手上那段更小 ⇒ 迟到的旧消息，整块丢掉。
      // 同一段（segmentIndex 相同）或更新的段 ⇒ 照旧以服务端为准（起点被重算过的情况）。
      const stale = curSegment && curSegment.songId === s.songId
        && isFinite(s.segmentIndex) && isFinite(curSegment.segIndex)
        && s.segmentIndex < curSegment.segIndex;
      if (!stale) {
        if (key !== songKey) {
          const sameSong = h.isSameSong ? !!h.isSameSong(songKey, s) : false;
          songKey = key;
          // 新一轮：这一刻就是「用户看到猜歌页面的那一刻」⇒ 从这儿往后每一毫秒都算「等」。
          trace('room.新一轮开始', {
            song: s.songId, startAt: s.startAt, dur: s.dur, segmentMs: s.segmentMs,
            guessStartAt: s.guessStartAt, phase: s.phase, sameSong,
          });
          if (sameSong) resumeSegment(s);
          else loadRoomSong(s);
        }
        // 资源流水线（ADR-0039）：当前这一首接着取（第 1 段已在播放器里 ⇒ 从第 2 段开始）
        pumpPipeline(s, 'cur');
        // 到点自己切（ADR-0004）：服务端每 400ms 才看一次房间，等它开口要晚几百毫秒
        scheduleLocalSegmentSwitch(s);
      }
    } else {
      // 不在猜歌阶段了 ⇒ 这一题专属的定时器一律撤掉（ADR-0012）：
      // 猜歌提前结束（全员答对 / 过半放弃）时，客户端手上那份「还在切段」的快照会晚几十毫秒
      // 才被相位变更那份推送覆盖；那一下里到点照样切 ⇒ 副歌播到一半被换成预取的下一段，
      // 封面和歌名一起丢（副歌的播放 key 也被冲掉 ⇒ 点「进入下一首」还会重装一次副歌）。
      // 服务端撤手之后（nextSegmentAt = 0 / nextStartAt = null）这里本来就排不出窗口，
      // 但**撤定时器要主动做**：那份旧快照还在手上时，光靠「排不出窗口」不够。
      clearLocalSegmentSwitch();
      clearSegmentRetry();
      // 副歌片段那一趟**不撤**：那是同一首歌的副歌，提前进副歌时正好用得上（ADR-0010 的取法
      // 是「下一段取完就取」，它早就在路上了）。
    }
    if (s.phase === 'chorus' && s.songId && key !== songKey) {
      songKey = key;
      // 不 return：下面那段「揭底」要靠这一份快照把歌名亮出来，
      // 一 return 就得等下一次状态推送（可能一直都不来），答案就一直挂着「？？？」
      const c = chorus();
      if (c) c.playChorusForRoom(s);
    }
    // 换歌 / 进入猜歌阶段：把上一首留在页面上的痕迹擦掉
    if (clearPhases.includes(s.phase)) {
      const newSong = !prev || prev.songId !== s.songId;
      if (songKey && (!h.stopPlaybackOnClear || h.stopPlaybackOnClear(s))) {
        songKey = '';
        if (!h.resetRoomAudioOnClear || h.resetRoomAudioOnClear(s)) roomAudio.reset();
        const pl = player();
        if (pl && pl.stopPlayback) pl.stopPlayback();
      }
      // 换歌了：把「这一首专属」的游标清零（拍卖页的时长 / 选起点）
      if (newSong && h.onNewSong) h.onNewSong(s, prev);
      // 只在这一首刚换上来的时候清一次：倒计时里每一份快照都清的话，封面会被
      // 「撤掉再挂上」反复触发，一首歌能发出好几次 /cover
      const once = h.clearOncePerSong ? !!h.clearOncePerSong(s) : false;
      const need = once ? clearedSongId !== s.songId : true;
      if (need) {
        if (once) clearedSongId = s.songId || '';
        clearSongDisplay();
      }
    }
    document.body.classList.toggle('guess', guessPhases.includes(s.phase));
    // 揭底：把歌名显示出来（猜歌阶段除外）
    if (s.song && s.phase !== 'guessing') {
      els.title.textContent = s.song.title || '—';
      els.artist.textContent = s.song.artist || '—';
      els.album.textContent = s.song.album
        ? `${s.song.album}${s.song.year ? ' · ' + s.song.year : ''}`
        : (s.song.year ? String(s.song.year) : '—');
      syncEraBadge(s);
      if (s.songId) {
        // 封面归播放器管（页面不直接写 els.art）：地址报给它，请求与样式它自己管
        const cover = coverUrl(s.id, s.songId);
        const pl = player();
        if (cover && pl && pl.setCover) {
          pl.setCover(cover);
          // 封面**刚挂上**（换了歌）⇒ 下面「下一首的准备」晚一个宏任务再发。
          // 为什么：浏览器把 `<img>` 的取图排在同一个 tick 里的 fetch **后面**
          // （实测：同一拍里先设 img.src 再 fetch ⇒ 服务器先收到 fetch；
          //  隔一个 setTimeout(0) ⇒ 封面先到）⇒ 不让一拍的话，网络日志里
          //  就是「先 ?info=1 后封面」，而我们要的顺序是封面先（ADR-0036）。
          if (cover !== lastCoverUrl) {
            lastCoverUrl = cover;
            coverPrepPending = true;
          }
        }
      }
    }
    // 倒计时那几秒就把这一首的音频装好（只装不出声），省得开播那一刻才开始下载
    if (preloadPhases.includes(s.phase) && s.songId) {
      // 单排的 'starting'：不装「占位片段」，改成把**真的要播的那一段**提前取好（ADR-0004）
      if (s.phase === 'starting') prepareSongForStart(s).catch(() => {});
      else roomAudio.preload(s).catch(() => {});
    }
    if (coverPrepPending) {
      // 封面刚挂上 ⇒ 下一首的这些请求晚一个宏任务（见 prepNextSong 的注释）
      scheduleNextSongPrep();
    } else {
      prepNextSong(s);
    }
  }

  // 「下一首」这一摊事（ADR-0034 / ADR-0036）：问信息、报歌长、报副歌起点、
  // 取下一首的片段、跟服务端确认「准备好了」。
  function prepNextSong(s) {
    if (!s) return;
    // 下一首的片段：服务端把它的起点定好了就取（ADR-0011）⇒ 换歌那一刻直接出声。
    // 幂等：每份快照都会调，但同一段只取一次。
    // 换下一首的倒计时一开始（服务端已经定下 nextSongId）就去把下一首取下来，
    // 别等 3 秒数完再开始下载。
    // **不限于最后 3 秒**（ADR-0011）：副歌一进来就去问下一首的信息 ⇒ 服务端拿到精确歌长
    // ⇒ 它的段起点定好 ⇒ 客户端拿到下一份快照就能取下一首的片段（慢慢取，别挤在 3 秒里）。
    if (s.phase === 'chorus' && s.nextSongId) prefetchNextSong(s);
    // 下一首的**整首长度**：揭底之后就报（ADR-0036）⇒ 服务端定下下一首的段起点
    // ⇒ 客户端才有窗口去取下一首的第一段（上面那句）⇒ 换歌那一刻直接出声。
    // **等它报完再开下一首的流水线**（顺序契约，ADR-0039）：
    // 用户要的那条线是「?info=1 → /duration → 第 1 段 → 已加载 → 第 2 段 → …」。
    // 下一首的**副歌起点不报**（ADR-0040）：切片模式下服务端自己算得出（?info=1 就带着它）。
    const durP = reportNextSongDuration(s);
    // 下一首的资源流水线（ADR-0039）：**揭底（副歌阶段）一进来就跑** ——
    // 第 1 段 → 第 2 段 → 第 3 段 → 副歌，每取完一块报一声「加载好」。
    // **不等倒计时**：那 3 秒里它照样在后台取（ADR-0039）。
    //
    // **只在揭底跑**（跟旧的一样）：用户要的那条线是「揭底 → 封面 → ?info=1 → /duration
    // → 第 1 段 → 已加载 → …」（ADR-0039）。不等揭底就跑的话，下一首那几个下载
    // （连 46 秒的副歌片段）会提前一整轮跑到本轮的猜歌阶段去 ——
    // 提前下那么多字节，等于提前把上一轮还没听完的带宽吃掉了。
    if (s.phase === 'chorus') {
      trace('room.prepNextSong 下一首流水线开跑', { nextSongId: s.nextSongId });
      Promise.resolve(durP).then(() => {
        // 用**最新**快照：等这一趟的工夫快照可能又换了（歌换了 ⇒ 歌号变了 ⇒ 取错歌）。
        // 最新快照里没有下一首（还在等）⇒ 就用手上这份。
        const st = state();
        const snap = (st && st.nextSongId) ? st : s;
        pumpPipeline(snap, 'next');
      });
    }
  }

  // 封面刚挂上时，「下一首的准备」晚一个宏任务（setTimeout 0）再发。
  //
  // 为什么要这一拍：浏览器把 `<img>` 的取图排在**同一个 tick 里的 fetch 后面**
  // （实测：同一拍里先设 img.src 再 fetch ⇒ 服务器先收到 fetch，封面后到；
  //  隔一个宏任务 ⇒ 封面先到）。我们要的顺序是「封面 → ?info=1 → /duration
  //  → 第一段 → 「加载好」 → 第二段」（ADR-0036）⇒ 封面这一拍得先出去。
  // 差一个宏任务（几毫秒）换这条顺序，值得。
  //
  // 用**最新**快照重跑：这一刻手上的快照可能已经旧了（歌换了 ⇒ 歌号变了 ⇒ 报错歌号）。
  function scheduleNextSongPrep() {
    if (coverPrepTimer) return;   // 同一拍里排一次就够了
    coverPrepTimer = setTimeout(() => {
      coverPrepTimer = null;
      coverPrepPending = false;
      const st = state();
      if (st) prepNextSong(st);
    }, 0);
  }

  // 把这一首的音频装进播放器（只装、不出声）。
  // 倒计时那几秒就该干这件事：等真开播时音频已经在缓冲了，不用再从 0 字节开始要。
  // 同时把读到的歌长报给服务端 —— 服务端要靠它随机取起点，别再另开一个 <audio> 去量。
  async function loadRoomSong(s) {
    curSegment = { songId: s.songId, segIndex: 0 };
    els.title.textContent = '？？？';
    els.artist.textContent = '？？？';
    els.album.textContent = '';
    // 年代直接写服务端给的那个：写「年代未知」再等 250ms 那一拍补回来，中间会闪一下（GTS-10）
    els.era.textContent = eraTextOf(s);
    if (!(s.songDuration > 0)) els.durBadge.textContent = '—';   // 已经知道歌长就留着，别抹成「—」
    document.body.classList.add('guess');
    if (h.onLoadStart) h.onLoadStart(s, roomAudio);
    else if (audioReadyFor !== (s.songId || '')) h.setStatus('音频还在加载…（照常猜）');
    els.start.value = fmtTime(s.startAt || 0);
    els.dur.value = String(s.dur || 1);
    // 这一首还没装上（取音频失败 / 正在重试）：先别出声，等重试装好了再说
    const loadP = roomAudio.preload(s);
    currentFetch = loadP.catch(() => {});
    trace('room.loadRoomSong 等装歌', { song: s.songId });
    if (!await loadP) {
      trace('room.loadRoomSong 装不上', { song: s.songId });
      // 装不上 ⇒ 这一段暂时没声（roomAudio 自己会重试），但**不许把后面的预取一起带走**：
      // 下一段与副歌片段是这一题后面要用的 —— 一句 return 把它们一起消掉，
      // 换段那一刻就得现取、副歌也得现取（ADR-0034 修的正是这个洞）。
      const skew0 = h.serverSkew ? h.serverSkew(s) : clockSkewOf(s);
      // 这一段没装上 ⇒ 链条从第 2 段接着走（不报这一段的「加载好」：它确实没装好）
      advancePipeline(s, 'cur', 1);
      scheduleSegmentRetry(s, skew0);
      return;
    }
    if (h.onAfterPreload) h.onAfterPreload(s);
    // 加载这段时间里（或者刚好在这之前）有人点了重播：以重播那一次为准，
    // 别让这次普通播放把「重播这一段」的状态行和进度条盖回去
    if (h.onBeforePlay && h.onBeforePlay(s)) return;
    // 服务端定了一个大家一起开播的时刻：各端都等到那一刻再出声
    const skew = h.serverSkew ? h.serverSkew(s) : clockSkewOf(s);
    const atMs = h.startAtMs
      ? h.startAtMs(s, skew)
      : (isNum(s.guessStartAt) && s.guessStartAt - skew > Date.now() ? s.guessStartAt - skew : 0);
    const pl = player();
    if (pl) pl.playSegmentAt(s.startAt || 0, s.dur || 1, '', { atMs });
    // 往后接着取（ADR-0039 的流水线）：第 2 段 → 第 3 段 → 副歌片段
    pumpPipeline(s, 'cur');
    scheduleSegmentRetry(s, skew);
  }

  /* ================= 开播前（倒计时里）：把这一首的段提前取好 ================= */
  // ADR-0004：开播那一刻不再现取第一段。
  // ADR-0005：下载的**顺序**也是契约 —— 按「马上要用」排：
  //   ① 当前片段（60 秒后就要响）→ ② 下一段（20 秒后要用）→ ③ 副歌片段（60 秒后才用得上）。
  //   副歌片段是最重的一个（46 秒音频 ≈ 745KB，服务端要切整整 46 秒）：它要是插在前面，
  //   就会把当前片段和下一段一起挤慢（服务端抢 ffmpeg、客户端抢带宽）—— 开播那一刻就迟了。
  // 顺带做的事：
  //   · 问一次 ?info=1：拿整首长度（写回服务端 —— 服务端靠它抽起点）和副歌起点；
  //   · 取完当前片段装进播放器（只装不出声）⇒ 报「加载好」—— 服务端等人齐了才开播。
  // 不再装「t=0&d=1」的占位片段：那个窗口是「起点和时长都还不知道」时算出来的，
  // 服务端要为此白切一段 1 秒音频，还跟真正要用的那一段抢 ffmpeg（弱网下三个请求一起变慢）。
  async function prepareSongForStart(s) {
    if (!s || !s.songId) return;
    const songId = s.songId;
    const win = clipWindow(s);                 // 第一段：服务端定的起点 + 本段时长
    const key = segKey(songId, win);
    if (startPreps.has(key)) { await startPreps.get(key); return; }
    const p = (async () => {
      // 问 ?info=1 挪到**后台**（ADR-0009）：它要等一个网络往返（弱网 1~3 秒），
      // 而它给的东西（整首长度、副歌起点）都不是「现在就要」⇒ 不挡取字节。
      // 顺带在问的时候学到「服务端能不能切片」（`serverCanClip`）。
      const infoP = askClipInfo(s, songId)
        .then((plan) => { if (plan) writeClipInfo(plan, s, songId).catch(() => {}); return plan; })
        .catch(() => null);
      if (s.startAt > 0) {
        // 起点已经定好了（服务端算的）⇒ 这一段就是「马上要播的那一段」⇒ 直接取，不等 info
        await prefetchSegmentFor(s, songId, win, key);
      } else {
        // 起点还没定下来 ⇒ 此刻的窗口是「0 秒起」那个占位窗口：服务端要为此白切一段，
        // 还跟真正要用的那一段抢 ffmpeg（实测真片段从 200ms 被拖到 875ms / 1177ms ⇒
        // 本机报「加载好」晚 ⇒ 服务端等人齐了才开播 ⇒ 全房晚开）。
        // 但服务端**能不能**定要看它知不知道歌长 ⇒ 只在这一种情况下要等一次 info：
        //   它知道（total > 0）⇒ 我们报上去之后它就会定起点 ⇒ 等下一份快照（一个字节都别取）；
        //   它也不知道（total = 0）⇒ 服务端会从 0:00 开播 ⇒ 那个窗口就是真正要播的那一段，照取不误。
        const plan = await infoP;
        if (plan && plan.total > 0) return;
        await prefetchSegmentFor(s, songId, win, key);
      }
      // 装进播放器（只装不出声）：报「加载好」的是它（onReady），服务端等人齐了才开播
      const ok = await roomAudio.preload(s);
      // 往后接着取（ADR-0039 的流水线）：第 2 段 → 第 3 段 → 副歌片段。
      // **不等倒计时**：流水线只是后台下载，倒计时该数还是数（ADR-0039）。
      // 这一段装不上（切不出来）⇒ 别把后面的下载一起带走（ADR-0010）：
      //   链条从第 2 段接着走，只是不报这一段的「加载好」（它确实没装好）。
      if (!ok) { advancePipeline(s, 'cur', 1); return; }
      pumpPipeline(s, 'cur');
    })();
    startPreps.set(key, p);
    if (startPreps.size > 8) startPreps.delete(startPreps.keys().next().value);
    await p;
  }

  /* ================= 副歌片段：排在下一段之后取（ADR-0010） ================= */
  // 副歌片段是这一首里最重的一个下载（46 秒 ≈ 745KB，服务端要切整整 46 秒）。
  // 取她的**顺序**是契约（ADR-0005）：当前片段 → 下一段 → 副歌片段 ——
  // 她要是插在前面，会把「马上要用的当前片段」和「下一段」一起挤慢（服务端抢 ffmpeg、客户端抢带宽）。
  // 取她的**时刻**也改了（ADR-0010 取代 ADR-0007 的第 ② 条）：
  //   老做法 = 这题还剩 15 秒时才发起（`CHORUS_PREFETCH_LEAD_MS`），倒计时里不取；
  //   现在 = 上一段（下一段）取完就发起 ⇒ 倒计时里就排上了队，这一题的 60 秒有的是时间取；
  //   「取不到就跳过」的老口径不变（取不到照旧现取，不拦着别人）。
  // **不 await**：她这一题用不上（这一题结束才用）⇒ 不许她挡着「加载好」的上报。
  //
  // 失败要退避：快照每 400ms 来一份 ⇒ 不退避的话，一次网络失败会变成每份快照都重取一趟。

  /* ================= 到点自己切段（ADR-0004） ================= */
  // 服务端每 400ms 才看一次房间（`serve.mjs` 的 tick）⇒ 换段这件事最晚要晚 400ms 才被说出来
  //（再加上推送的网络时间）。快照里已经写着「下一段什么时候换」和「下一段从哪开始」
  // ⇒ 客户端自己到点切；服务端那条推送只做核对（说的是另一段 ⇒ 以服务端为准）。
  let segSwitchTimer = null;
  let curSegment = null;      // 现在放着的是哪一段（防重复切）
  function scheduleLocalSegmentSwitch(s) {
    if (segSwitchTimer) { clearTimeout(segSwitchTimer); segSwitchTimer = null; }
    if (!s || !s.songId) return;
    const skew = h.serverSkew ? h.serverSkew(s) : clockSkewOf(s);
    const at = nextSwitchAt(s, skew);
    const win = nextSegmentWindow(s);
    if (!at || !win) return;
    const delay = at - Date.now();
    if (delay <= 0) return;      // 已经过了：等服务端那条推送
    const songId = s.songId;
    const segIndex = (isFinite(s.segmentIndex) ? s.segmentIndex : 0) + 1;
    segSwitchTimer = setTimeout(() => {
      segSwitchTimer = null;
      // 到点自查（ADR-0012）：这一刻房间还在猜歌阶段吗？
      // 猜歌提前结束时，那份「还在切段」的快照会晚几十毫秒才被相位变更那份推送覆盖 ——
      // 那一下里切下去就把正在放的副歌冲掉了（封面和歌名一起丢）。
      const cur = state();
      if (cur && cur.phase && cur.phase !== 'guessing') return;   // 已经进副歌了：不切
      if (cur && cur.songId && cur.songId !== songId) return;      // 已经换歌了：不切
      switchToNextSegment(s, win, segIndex);
    }, delay);
  }

  // 相位变了（猜歌提前结束 / 换歌）⇒ 撤掉「到点自己切」的那个定时器。
  function clearLocalSegmentSwitch() {
    if (segSwitchTimer) { clearTimeout(segSwitchTimer); segSwitchTimer = null; }
  }

  // 到点了：按快照里定好的下一段起点自己切过去。
  function switchToNextSegment(s, win, segIndex) {
    if (curSegment && curSegment.songId === s.songId && curSegment.segIndex >= segIndex) return;  // 已经切过了
    const next = {
      ...s,
      segmentIndex: segIndex,
      startAt: win.t,
      dur: win.d,
      segmentAt: s.nextSegmentAt,     // 这一段的边界（= 上一段的 nextSegmentAt）
      nextSegmentAt: 0,              // 再下一段的边界还不知道（等服务端说）
      nextStartAt: null,             // 同上
    };
    curSegment = { songId: s.songId, segIndex };
    // 播放 key 跟着走：服务端那条推送说的是同一段时，key 一样 ⇒ 不会重复切一次
    songKey = playbackKey(next);
    resumeSegment(next);
  }

  // 同一首歌换到下一段（ADR-0001 / ADR-0002）：
  // 片段模式下换段 = 换了个随机起点 = 换了一段字节（手头那一片里没有它）。
  function resumeSegment(s) {
    const skew = h.serverSkew ? h.serverSkew(s) : clockSkewOf(s);
    const atMs = h.segmentAtMs
      ? h.segmentAtMs(s, skew)
      : (isNum(s.segmentAt) && s.segmentAt > 0 ? s.segmentAt - skew : 0);
    els.start.value = fmtTime(s.startAt || 0);
    els.dur.value = String(s.dur || 1);
    const seg = (isFinite(s.segmentIndex) ? s.segmentIndex : 0) + 1;
    curSegment = { songId: s.songId, segIndex: (isFinite(s.segmentIndex) ? s.segmentIndex : 0) };
    h.setStatus(`第 ${seg} 段：从 ${fmtTime(s.startAt || 0)} 开始（${s.dur || 1} 秒）`);
    const pl = player();
    if (!pl) return;
    // 片段模式：重新取这一段再起播（还是片段，不整首下；整首模式下这一步是多余的）
    if (pl.clip) {
      // 这一段本机取到没有？
      //   'ok'（取到了）⇒ 照常放：同一个地址，浏览器缓存命中，秒开；
      //   'failed' / 'busy'（取不到 / 还在路上）⇒ 跳过这一段（题照常计时、照常能猜、计分不受影响）；
      //   压根没有记录（中途进房 / 刷新页面，从没机会预取）⇒ 照今天的样子走正式加载，不算跳过。
      const win = segmentWindow(s.startAt, s.dur);
      const rec = segPrefetches.get(segKey(s.songId, win));
      if (rec && rec.state !== 'ok') {
        skipSegment(s, seg);
      } else {
        if (audioReadyFor !== (s.songId || '')) h.setStatus(`第 ${seg} 段：音频还在加载…（照常猜）`);
        reloadSegment(s);
      }
    } else {
      pl.playSegmentAt(s.startAt || 0, s.dur || 1, '', { atMs });
    }
    // 往后接着取（ADR-0039 的流水线）：第 2 段 → 第 3 段 → 副歌片段
    pumpPipeline(s, 'cur');
    scheduleSegmentRetry(s, skew);
  }

  // 片段模式下换段：把新起点那一段取下来再起播
  //（取不到就不出声：roomAudio 自己会重试；宁可这一段没声音，也别放错位置）
  async function reloadSegment(s) {
    const pl = player();
    if (!pl) return;
    roomAudio.reset();                       // 同一首也得重装：手头那一片是上一段的
    const loadP = roomAudio.preload(s);     // 装不上就别起播
    currentFetch = loadP.catch(() => {});
    if (!await loadP) return;
    const skew = h.serverSkew ? h.serverSkew(s) : clockSkewOf(s);
    const atMs = h.segmentAtMs
      ? h.segmentAtMs(s, skew)
      : (isNum(s.segmentAt) && s.segmentAt > 0 ? s.segmentAt - skew : 0);
    pl.playSegmentAt(s.startAt || 0, s.dur || 1, '', { atMs });
  }

  // 把页面上上一首歌的痕迹全清掉（换歌时用）
  function clearSongDisplay() {
    els.title.textContent = '—';
    els.artist.textContent = '—';
    els.album.textContent = '';
    els.era.textContent = '年代未知';
    els.durBadge.textContent = '—';
    const pl = player();
    if (pl && pl.setCover) pl.setCover('');   // 换歌：封面也撤（归播放器管，页面不碰 els.art）
    if (pl && pl.resetStart) pl.resetStart();
    els.start.value = '00:00';
    els.dur.value = '1';
  }

  /* ================= 徽标 ================= */
  // 时长徽章一直挂着：服务端知道歌长就用它，服务端还不知道（歌刚选出来）就看播放器读出来的
  // 年代徽章：选起点 / 猜歌期间也挂着（服务端一直下发 songYear，这不算剧透，是给猜的人留的线索）
  function syncDurBadge(s) {
    const pl = player();
    const sec = Math.round((s && s.songDuration) || (pl && pl.song && pl.song.total) || 0);
    // 歌长是晚一步才知道的（慢网下音频先到、元数据后到）：知道了就补报一次，
    // 不然服务端一直「还不知道这首歌有多长」，只能等 60 秒超时才开赛。
    // 只在还没进副歌时报：副歌里这首已经放过了，再报一次只会让服务端换段、把正在放的副歌打断
    if (sec > 0 && s && s.songId && (s.phase === 'starting' || s.phase === 'bidding' || s.phase === 'claiming')
        && !(Number(s.songDuration) > 0)) reportDur(sec, s);
    if (sec > 0 && els.durBadge.textContent !== fmtTime(sec)) els.durBadge.textContent = fmtTime(sec);
  }

  function syncEraBadge(s) {
    const text = eraTextOf(s);
    if (els.era.textContent !== text) els.era.textContent = text;
  }

  /* ================= 报给服务端 ================= */
  // 告诉服务端「这一块加载好了」—— 一块一块地报（ADR-0039）。
  // body 带歌号（哪一首）与 part（哪一块：seg1 / seg2 / seg3 / chorus）。
  // **不带「用途」**（ADR-0040）：「这一首」还是「下一首」由**服务端**按房间当下的状态判
  //（带歌号、且歌号就是下一首 ⇒ 记「下一首」，否则记「这一首」）。
  // 客户端自己声明用途反而惹事：同一首歌的同一块在换歌那一刻会被报两遍
  //（揭底时当「下一首」报一遍，换歌后当「这一首」又报一遍 —— 字节早就在手边 ⇒ 三声纯噪音）。
  // 服务端的换歌门**只认第 1 段**（换歌那一刻要播的就是它）⇒ 其余几块照样报、照样记，
  // 但它们不喂门。
  async function reportLoaded(songId, part = 'seg1') {
    const roomId = h.getRoomId ? h.getRoomId() : '';
    if (!roomId) return;
    const p = part || 'seg1';
    // 同一首歌的同一块**只报一次**（ADR-0040）：键 = 块 + 歌号。
    // 换歌那一刻客户端会把「当前这一首」的链重跑一遍，但字节早就在手边 ⇒ 以前会连着报三声
    // （seg2 / seg3 / 副歌）。服务端对重复是幂等的（不重记、不落盘、不广播）⇒ 纯噪音。
    const k = `${p}:${songId || 'now'}`;
    if (reportedLoadedFor.has(k)) return;
    reportedLoadedFor.add(k);
    if (reportedLoadedFor.size > 16) reportedLoadedFor.delete([...reportedLoadedFor][0]);
    trace('room.reportLoaded', { song: songId, part: p });
    try { await h.api(`/api/room/${roomId}/loaded`, songId ? { song: songId, part: p } : {}); } catch { /* 报不上就算了，不能卡住流程 */ }
  }

  /* ================= 下一首 ================= */
  // 倒计时 3 秒里预取下一首：整首存到播放器的内存里，顺带量出长度报给服务端
  // （换歌时歌长已经是知道的，起点不用再落到 0:00）。
  // 注意「只报一次 loaded」是**每首歌一次**，不是每一局一次 ——
  // 少报一首，服务端就一直在副歌等，页面永远卡在「正在加载中」。
  async function prefetchNextSong(s) {
    if (!s || !s.nextSongId) return;
    const id = s.nextSongId;
    if (reportedLoadedFor.has(`seg1:${id}`)) return;   // 这一首已经报过了
    if (prefetchedSongId === id) return;     // 正在取，别并起来取两遍
    if (nextPrepTried === id && Date.now() - nextPrepAt < 2000) return;   // 刚跑过这一趟，退避一下
    nextPrepTried = id;
    nextPrepAt = Date.now();
    prefetchedSongId = id;
    const src = audioBaseOf(s, id);
    // 「下一首的字节真在手里了吗」——决定要不要报「下一首加载好」（ADR-0036）。
    let bytesInHand = false;
    try {
      const pl = player();
      if (!pl) {
        // 播放器还没起来：这一首没取到。
        // （填了「字节已经在本机」＝骗自己，换歌时那一下会直接哑掉，）
        // loaded 也不报 —— 服务端等下一轮重试（隔两秒）再收。
        console.warn('[room] player 未就绪，跳过预取下一首');
        lastNextLoadTry = Date.now() + 2000;
        return;
      }
      // 下一首要取的是「副歌那一段」，不是整首（`js/room-page/SPEC.md`「播放器接口」一节 P1）：
      // 先问一次 ?info=1 拿副歌起点（问过的记在 clipPlans 里，一首歌只问一次）。
      const plan = await askClipInfo(s, id);
      // 这一趟的 plan 有三种形状：**问到了**（{ clip: true|false, total, chorusAt }）、
      // **问过、没问到**（unknown：{ clip: null, failed: true } —— 本局不再问、也不猜切片信息）、
      // **压根没问**（plan 为空）。下面三格分别按它们走：按问到的走 / 明确切不了才预取整首 /
      // 其余一律不许猜、也不许退回整首。
      // 副歌窗口：走 js/chorus-core.js 的 chorusWindow —— **副歌开播那一段也调它**。
      // （S8-5：两个地方算出来的窗口必须逐字相同，浏览器缓存才命得上。
      //  上一棒这里自己算（chorusAt - pre-roll 取整 / 副歌长 + pre-roll），
      //  播放那边算的是另一套，地址对不上 → 这一段白下了一遍，缓存命中不了，
      //  G2「一首歌 ≤2 个片段」也破了。）
      const win = (plan && plan.clip) ? chorusWindow(plan.chorusAt) : null;
      if (win) {
        // 下一首的**副歌片段不在这里取**（ADR-0005）：它是下一首里最重的一个下载
        // （46 秒音频 ≈ 745KB，服务端要切整整 46 秒），可它要到换歌之后 45 秒才用得上。
        // 在这里取（副歌一进来就取），下一首那时还没定 —— 可能换歌 ⇒ 白下 745KB。
        // 它改到**换下一首的倒计时一开始**取（ADR-0034）：那时下一首已经定了，跑不掉。
        // 片段模式下这一首的**段字节**由资源流水线取（它知道起点）⇒
        // 这里不再管「下一首的音频已在手」——
        // 段字节到手那一刻流水线会报一声「加载好了」（ADR-0036：加载遮罩与「加载好」要说同一件事）。
        // 歌长**不在这里报**：reportNextSongDuration 统一报（同一首歌只报一次、带上歌号），
        // 这两个口子都报就是同一首歌报两遍（服务端不介意，但没必要）。
        return;   // 片段模式下这里没别的事可做了（早退 ⇒ 不用每份快照都重算一遍窗口）
      } else if (plan && plan.clip === false) {
        // 降级（**整首预取只走这一条**）：服务端说这一首切不了（clip=false = 没装 ffmpeg）
        // ⇒ 换歌之后这一首本来就要整首放，这时先把整首取下来是对的
        //（和 load 那条路一致：那里也是「明确切不了」才走整首 —— 问不到不算切不了）。
        const total = await pl.prefetchSong(src);
        bytesInHand = true;        // 整首在手里 ⇒ 「下一首加载好」可以报
        // 歌长：整首模式拿不到服务端的 total（没 ffmpeg 时 ?info=1 不给 total）
        // ⇒ 这里量到的长度就是唯一的来源，要报（reportNextSongDuration 报不了这个数）。
        if (total > 0) await h.api(`/api/room/${s.id}/duration`, { duration: total, song: id });
      } else {
        // 这一格**不许**退回整首（`js/room-page/SPEC.md`「问题与验收判据」一节 G1：整首请求 = 0）：
        //   · clip===true 但副歌起点算不出来（chorusAt 那个字段是空的：分析失败 / 还没算出来）
        //     ⇒ 换歌后这一首走的是片段模式，只取副歌那一段；整首预取对它**没用**（`chorusAt` 是 `null` 时尤其没用），
        //       只会白下一整首（还顺手把整首 decodeAudioData 解一遍）。
        //   · 没有歌号（askClipInfo 直接回空）⇒ 同样不许猜。
        //   · 问不到信息（超时 / 网络坏 / 500）⇒ 同样不许猜（问不到 ≠ 切不了）。
        // 这一趟就跳过预取：换歌时那一段自己会去取（取不到，再按那一首的降级规则走）。
        console.info('[clip] 下一首的副歌起点还不知道（clip=' + (plan && plan.clip ? 'true' : '未知') + '），跳过整首预取');
        // 服务端要的是**整首**长度（换歌时随机起点用），这时候还知道就报
        if (plan && plan.total > 0) await h.api(`/api/room/${s.id}/duration`, { duration: plan.total, song: id });
      }
    } catch { /* 预取失败也不要紧：真换歌时会再取一次，这里只保证「报过」 */ }
    finally {
      // 这把锁一定要在这一步放（原来放在 reportLoaded 之后）：这一趟卡住或抛错时锁不放
      // ⇒ `prefetchedSongId === id` 把 2 秒后的重试吃掉、loaded 也报不出去。
      prefetchedSongId = '';
    }
    // 「下一首加载好」**只在字节真在手里时报**（ADR-0036）：
    //  · 整首模式：整首已经取下来 ⇒ 报（换过去不用再下，服务端可以放心换歌）。
    //  · 片段模式：这里只拿到了信息，**段字节还没到手** ⇒ 不报 ——
    //    报了服务端就会以为下一首准备好了、到点就换歌 ⇒ 换歌那一刻有人手里还没有那一段
    //    ⇒ 那个人一个人迟到（破「所有人同一刻听同一段」）。
    //    片段模式的那一声由资源流水线报（第一段字节到手那一刻）。
    if (bytesInHand) await reportLoaded(id, 'seg1');
    if (!reportedLoadedFor.has(`seg1:${id}`)) lastNextLoadTry = Date.now();
  }

  // 兜底：倒计时里那一次没取成（网络抖、或者那一刻页面还没拿到 nextSongId），
  // 隔两秒再试，直到报上去为止 —— 否则服务端只能等超时才放行。
  function ensureNextSongLoaded(s) {
    if (!s || s.phase !== 'chorus' || !s.nextSongId) return;
    if (s.iLoadedNext) return;
    if (Date.now() < lastNextLoadTry) return;
    lastNextLoadTry = Date.now() + 2000;
    prefetchNextSong(s);
  }

  /* ================= 猜歌阶段：下一段的预取（ADR-0001 / ADR-0002） ================= */
  // 预取**某一首的副歌片段**（ADR-0003）：副歌开播时现取要下 46 秒的音频（≈700KB），
  // 弱网下那一下就是「副歌开头一卡」。猜歌阶段有整一分钟，提前取好，副歌一开播就能出声。
  // 跟下一首的副歌预取（prefetchNextSong）同一套：同一首歌的 ?info=1 只问一次，
  // 窗口走 js/chorus-core.js 的 chorusWindow —— 跟副歌开播那边算出来的必须逐字相同。
  // `songId` / `songSec` 是「取哪一首」：当前这一首用 s.songId / s.songDuration；
  // 下一首用 s.nextSongId / s.nextSongDuration（ADR-0034）——
  // 认整首时算字节上限要的是**那一首**的长度（拿别的歌的长度算，上限就错了）。
  async function prefetchChorusClipOf(s, songId, songSec) {
    const pl = player();
    // 不看 `pl.clip`（那是播放器**当前**是不是片段模式）：这一首还没装上时它还指着上一首。
    // 这首歌能不能切片由 `plan.clip` 说（问不到就当不能，不预取）。
    if (!pl) return 'failed';                 // 播放器还没就绪 ⇒ 后面再试（退避）
    if (!songId) return 'skipped';
    const plan = await askClipInfo(s, songId);
    if (!plan || plan.clip !== true) return 'skipped';   // 切不了就别预取（整首路径由正式加载那条路管）
    const win = chorusWindow(plan.chorusAt);
    if (!win) return 'skipped';
    // 认整首时算字节上限要的是**那一首**的长度：快照里的 nextSongDuration 可能还是 0
    // （下一首的段起点还没定）⇒ 用 ?info=1 问回来的精确歌长兜底（问不到就不知道 ⇒ 按最宽的上限算）。
    const totalSec = (Number(songSec) > 0) ? Number(songSec) : (Number(plan.total) || 0);
    const url = pl.clipSrcFor(audioBaseOf(s, songId), win.t, win.d);
    if (pl.hasClipBytes && pl.hasClipBytes(url)) return 'ok';   // 已经在手边了
    if (chorusFetches.has(url)) return chorusFetches.get(url);   // 已经在取：等同一趟，不并起来取两遍
    // 取下来（分几趟 fetch）：字节留在手里（ADR-0003）—— 副歌一开播就能直接装进播放器，
    // 不用让浏览器按同一个地址再请求一次。
    // 这一趟**排在最后**：当前片段、预取片段都到手了才轮到她（ADR-0005 / ADR-0010）。
    const p = (async () => {
      try {
        // 走片段那条路同一个函数：它认得出「服务端把整首代理过来了」（降级服务器），
        // 认出来就记成「切不了」，并把整首的字节交出去（别下两遍）——
        // **不认的话**会把整首当成这一段的字节留在手里（喂错位置）。
        // 分块顺序取（ADR-0044）：这一块是 46 秒 ≈ 750KB —— 一次下手会把同一拍里的
        // 小请求（点「进入下一首」的 /ready 就在这一拍）压在它后面（实测 1.97s）。
        // 分成 48KB 一块顺序取 ⇒ 同一拍里最多只有 48KB 在飞 ⇒ 小请求不等它。
        const got = await takeSegment(url, win.d, { 'x-gts-prefetch': '1' }, songId, totalSec, { chunked: true });
        if (got.whole) {
          if (pl.rememberWholeBytes) pl.rememberWholeBytes(audioBaseOf(s, songId), got.bytes, got.type);
          return 'failed';
        }
        if (pl.rememberClipBytes) pl.rememberClipBytes(url, got.bytes);
        return 'ok';
      } catch { return 'failed'; }   // 取不到也不拦着：副歌开播时照旧现取
    })();
    chorusFetches.set(url, p);
    p.finally(() => chorusFetches.delete(url));
    return p;
  }


  // 下一段的窗口：服务端在**本段开始时**就把下一段的歌内起点定好了，随快照下发（字段 nextStartAt）：
  //   null = 没有下一段（已经是最后一段）；0 = 下一段存在但起点待定（歌长还不知道）。
  // 起点待定 ⇒ 不预取（等服务端重算（歌长读出来后会 resegment）之后快照会再给一次）。
  function nextSegmentWindow(s) {
    if (!s) return null;
    const t = Number(s.nextStartAt);
    if (!isFinite(t) || t <= 0) return null;
    return segmentWindow(t, (s && s.dur) || (s && s.soloDur) || 1);
  }

  // 预取表里一把键：同一个键 = 同一段字节
  const segKey = (songId, win) => `${songId || ''}|${win.t}|${win.d}`;

  // 这一段该有多大：服务端按 CLIP_BPS 重编码（`js/chorus-core.js` 里**两边共用**的那份常量）
  // ⇒ 一秒 CLIP_BYTES_PER_SEC 字节。拿回来的字节远大于这个 ⇒ 那**不是一段**，是整首
  // （服务端切不了 ⇒ 把整首代理过来了，见 `server/rooms-http.mjs` 的 clip 分支）
  // ⇒ 认出来、记成「切不了」，别把整首当成 3 秒片段喂给播放器（那会播错位置）。
  //
  // 上限怎么算（每个数都有出处，别凭感觉调）：
  //   · 一段该多大：服务端按 CLIP_BPS 重编码 ⇒ 一秒 CLIP_BYTES_PER_SEC 字节
  //     （常量在 js/chorus-core.js：服务端与浏览器共用一份，改码率两边一起改）；
  //   · ×2 ⇒ 容平均码率的偏差（`-b:a 128k` 是**平均**码率，瞬时码率能到 2 倍）；
  //   · +32KB ⇒ 容器头与 mp3 帧对齐的余量。
  //   · 再夹一个 CLIP_MAX_BYTES：服务端切出来的片段**不可能**比它大（超了就是 502）
  //     ⇒ 比它大的响应一定不是一段。
  //   · 知道歌多长时再夹一层「整首的一半」：一段不可能比整首的一半还大。
  //     （下限取「这一段自己该有多大」：免得 d 很大时把 legit 的一段误判成整首。）
  // 判错的后果：把整首当成片段留在手里 ⇒ 喂错位置（所以宁可宽松一点也不可太紧）。
  // 3 秒的一段 ≈ 48KB ⇒ 上限 ≈ 128KB；一首十秒的歌就有 160KB ⇒ 认得出是整首。
  //
  // 这个上限有两个用处：① 认出「整首」（looksLikeSegment）；
  // ② 分块取之前先问一句「这一段到底多大」（ADR-0044：服务端把整首代理过来时，
  // 别分块下几 MB 的整首 —— 改回整段取一次，让调用方照旧认出它是整首）。
  function segmentByteLimit(durSec, songSec) {
    const d = Math.max(1, Math.round(Number(durSec) || 1));
    let limit = Math.min(CLIP_MAX_BYTES, d * CLIP_BYTES_PER_SEC * 2 + 32 * 1024);
    const total = Math.round(Number(songSec) || 0);
    if (total > 0) {
      limit = Math.min(limit, Math.max(Math.round(total * CLIP_BYTES_PER_SEC * 0.5), d * CLIP_BYTES_PER_SEC * 2));
    }
    return limit;
  }
  // 这份字节像不像「一段」而不是「整首」（降级服务器把整首代理过来时靠它认出来）。
  function looksLikeSegment(buf, durSec, songSec) {
    const bytes = buf && buf.byteLength ? buf.byteLength : 0;
    if (!bytes) return false;
    return bytes <= segmentByteLimit(durSec, songSec);
  }

  // 整首的字节（降级服务器：任何片段地址都代理整首）：**同一首只取一次**——
  // 谁先取到就记在这儿，另一条路（预取 / 正式加载）直接用这份，不用再下一遍。
  const wholeBytes = new Map();   // songId → { bytes, type }

  // 取这一段的字节，并认一认它是「一段」还是「整首」（降级服务器把整首代理给片段地址时靠它认出来）。
  // 返回 { bytes, type }（是一段）或 { whole: true, bytes, type }（服务端把整首代理过来了）。
  // 认出是整首时**顺手记下「服务端切不了」**（serverCanClip）—— 后面的片段就别再费劲取了；
  // 整首的字节也一起交出去（正式加载那条路直接拿它当整首放 ⇒ 整首不用下两遍）。
  async function takeSegment(url, durSec, headers, songId, songSec, opts = {}) {
    const known = songId ? wholeBytes.get(songId) : null;
    if (known) return { whole: true, bytes: known.bytes, type: known.type };
    // `opts.chunked` ⇒ 分块顺序取（ADR-0044）：只有副歌片段（46 秒 ≈ 750KB）要分。
    // `maxBytes` 顺手给上「这一段最多该有多大」：服务端把整首代理过来时，
    // 分块那条路会认出整段太大 ⇒ 改回整段取一次（别分块下几 MB 的整首）。
    const { bytes, type } = await fetchClipBytes(url, headers, {
      chunked: !!opts.chunked,
      maxBytes: segmentByteLimit(durSec, songSec),
    });
    if (looksLikeSegment(bytes, durSec, songSec)) return { bytes, type };
    serverCanClip = false;
    if (songId) wholeBytes.set(songId, { bytes, type });
    return { whole: true, bytes, type };
  }

  // 下一段什么时候切（本地时钟）：服务端时钟减去两端时钟差
  function nextSwitchAt(s, skew) {
    const at = Number(s && s.nextSegmentAt) || 0;
    if (!at) return 0;
    return at - (skew || 0);
  }

  // 把下一段取到本机（**只是取到**，不装进播放器 —— 装不装是换段那一刻的事）。
  // 这份字节留在手里（ADR-0003）：换段时直接装进播放器，不必再让浏览器回源一次
  // （P1「audio.src 直接指片段 URL」在「字节已经在手边」这条上有例外，见 ADR-0003）。
  // 这一路**不许**回落整首、也不许记 clipFallback：预取失败只说明「这一段没取到」，
  // 跟这一首能不能整首放没关系（那件事由正式加载那条路决定）。
  async function prefetchSegmentFor(s, songId, win, key, opts = {}) {
    const pl = player();
    if (!pl) return 'failed';
    const rec = segPrefetches.get(key);
    if (rec && rec.state === 'busy') return rec.promise || 'busy';   // 在取了：等它
    if (rec && rec.state === 'ok' && !opts.retried) return 'ok';     // 取到了
    const keep = { retried: !!(opts.retried || (rec && rec.retried)) };
    const entry = { state: 'busy', at: Date.now(), ...keep, promise: null };
    segPrefetches.set(key, entry);
    const mark = (state) => { entry.state = state; entry.promise = null; };
    entry.promise = (async () => {
      try {
        // **不等 ?info=1**（ADR-0009）：能不能切是服务端进程级的能力（`serverCanClip`），
        // 问一次要等一个网络往返（弱网下 1~3 秒）——它不该挡在「马上要播的那一段」前面。
        // 还没学到能力时**乐观按能切处理**：切不出来（400 / 502）由下面统一记 failed。
        // 已经学到「切不了」就别费劲了（预取会把整首拉下来，违反 G1「整首请求数 = 0」）。
        if (serverCanClip === false) { mark('failed'); return 'failed'; }
        // 服务端不认这个歌号了 ⇒ 追它没有意义（必然 404），别再发请求（ADR-0041）。
        if (songId && clipGone.has(songId)) { mark('failed'); return 'failed'; }
        // 这一首已经证实切不出来（502）：别再发请求（ADR-0048）
        if (songId && clipDead.has(songId)) { mark('failed'); return 'failed'; }
        const url = pl.clipSrcFor(audioBaseOf(s, songId), win.t, win.d);
        // 「这一首有多长」：认整首时要用它算上限（`looksLikeSegment`）。
        // 取**别的**歌（下一首）时传它自己的长度（`opts.totalSec`）—— 用这一首的长度会把上限算错。
        const songSec = (opts.totalSec > 0) ? opts.totalSec : s.songDuration;
        const got = await takeSegment(url, win.d, { 'x-gts-prefetch': '1' }, songId, songSec);
        if (got.whole) {
          // 服务端把**整首**代理过来了（它切不了）⇒ `takeSegment` 已经记成「切不了」，
          // 后面的片段都不再取。整首的字节别扔：交给正式加载那条路当整首放（别下两遍）。
          if (pl.rememberWholeBytes) pl.rememberWholeBytes(audioBaseOf(s, songId), got.bytes, got.type);
          mark('failed');
          return 'failed';
        }
        // 字节留在手里（ADR-0003）：换段时直接装进播放器，起播不再等网络
        if (pl.rememberClipBytes) pl.rememberClipBytes(url, got.bytes);
        mark('ok');
        return 'ok';
      } catch (e) {
        // 404 = 服务端不认这个歌号了 ⇒ 记下来，后面别再追（ADR-0041）。
        if (e && e.status === 404 && songId) clipGone.add(songId);
        // 502 = 这一段**切不出来**（"文件读不到，或者不是音频"，`server/clip.mjs` 的 cutClip）：
        // 这是那个文件自己的性质（DAV 上读不到 / 压根没音频帧），多半不是一时的抖动 ——
        // 同一首的每一段再问一次还是 502（ADR-0048）⇒ 记下来，后面的段不再发请求。
        // 别再按 PIPE_MAX_TRIES 把每一块都等 2 秒重试：那要白占 20 秒网络和服务端的 ffmpeg 名额，
        // 还会把换歌门拖到 AWAIT_LOAD_MS（8 秒）超时 —— 大家干等，等到还是静音。
        if (e && e.status === 502 && songId) clipDead.add(songId);
        /* 取不到：下面统一记 failed */
      }
      mark('failed');
      return 'failed';
    })();
    return entry.promise;
  }



  // 切段前 3 秒还没取到 ⇒ 再试一次（只试一次；还不成就在到点时跳过这一段）。
  // 参数是「本段开始时看到的那份快照」：下一段的起点和切段时刻都从它算
  //（中途重算过起点的话，服务端会再推一次快照，那时这里会重新排一次）。
  function scheduleSegmentRetry(s, skew) {
    clearSegmentRetry();
    const win = nextSegmentWindow(s);
    const switchAt = nextSwitchAt(s, skew);
    if (!win || !switchAt) return;
    const delay = switchAt - 3000 - Date.now();
    if (delay <= 0) return;      // 离切段不到 3 秒了：来不及了
    const songId = s.songId;
    const key = segKey(songId, win);
    segRetryTimer = setTimeout(() => {
      segRetryTimer = null;
      const rec = segPrefetches.get(key);
      if (rec && (rec.state === 'ok' || rec.state === 'busy')) return;  // 取到了 / 还在路上
      if (rec && rec.retried) return;                                   // 已经试过一次了
      prefetchSegmentFor(s, songId, win, key, { retried: true });
    }, delay);
  }

  // 相位变了 ⇒ 「切段前 3 秒再试一次」的那个预取也不该再跑（这一题已经结束，没有下一段了）。
  function clearSegmentRetry() {
    if (segRetryTimer) { clearTimeout(segRetryTimer); segRetryTimer = null; }
  }

  // 这一段没取到 ⇒ 跳过这一段（ADR-0002）：
  // 只影响「听」—— 这一题照常计时、照常能猜、答对照常计分（计分在服务端算，跟本机有没有声没关系）。
  // 只在本机提示一句：各端网络情况不同，跳过是本机的事，别人那边照常放他们那一段。
  function skipSegment(s, seg) {
    h.setStatus(`第 ${seg} 段没取到，跳过了（照常猜）`);
    if (toast) toast.showToast('这一段没取到，跳过了', { els, tone: 'warn' });
  }

  /* ================= 音频预载（唯一实现：js/room-audio.js） ================= */
  // 这一首的音频装进播放器（只装、不出声）：装不上要看得见、装不上还能再试、
  // 等真能出声了才算「加载好」（报早了服务端就开播，玩家却什么都听不到）——
  // 逻辑与行为参数（maxTries / waitBudgets / retryGap）在 js/room-audio.js 里，这里只接线。
  const roomAudio = createRoomAudio({
    setStatus: (t, cls) => h.setStatus(t, cls),
    waitCanPlay: (ms) => h.waitCanPlay(ms),
    load: async (s) => {
      const base = audioBaseOf(s, s.songId);
      const pl = player();
      preloadPendingId = s.songId;
      // 装歌这一趟的起点：后面每一处 await 都记一笔 ⇒ 能看出「卡在哪一步」。
      const loadT0 = Date.now();
      trace('room.load 开始', { song: s.songId, startAt: s.startAt, dur: s.dur });
      try {
        if (!pl) { console.warn('[room] player 未就绪，跳过装这一首（出声不了）'); return; }
        // 问 ?info=1 挪到**后台**（ADR-0009）：它要等一个网络往返（弱网 1~3 秒），
        // 不该挡在「装进播放器」前面（这里报「加载好」的时刻 = 服务端开播的门槛）。
        // 问过的结果照旧用（同一首只问一次）；还没问到就**乐观按能切**处理 ——
        // 切不出来（400 / 502）由下面既有的 catch 回落整首兜住。
        syncClipRoom();
        const plan = clipPlans.get(s.songId) || null;
        askClipInfo(s, s.songId).then((p) => { if (p) writeClipInfo(p, s).catch(() => {}); }).catch(() => {});
        // 年代：服务端一直下发 songYear（是提示、不是剧透）⇒ 片段也带上它。
        // 不带的话每次换段重装播放器时年代徽章都会被抹成「年代未知」，
        // 要等 250ms 一次的 syncEraBadge 那一拍才补回来（线上实测闪 107~188ms，GTS-10）。
        const song = { title: '？？？', artist: '', album: '', year: Number(s.songYear) || 0, art: '', src: base, total: (plan && plan.total) || 0 };
        // 这一首的**整首**长度：问到的 ?info=1 total 优先；问不到（unknown）就用快照里服务端
        // 已经知道的那个（`s.songDuration`，秒 —— 「播放器接口」P2：total 只认 ?info=1 的 total 或快照的 songDuration）。
        // 有了它播放器的越界守卫（avail > 0）才判得住起点；没有就真的是「不知道」（0）。
        const knownTotal = (plan && plan.total) || Math.round(Number(s.songDuration) || 0);
        // 整首只兜**明确切不了**的三种：没有歌号、服务端确认没装 ffmpeg（clip=false）、
        // 以及「服务端把整首代理过来了」（`serverCanClip === false`：学到的事实）。
        // 「问不到」（超时 / 网络坏 / 500）是**不知道** ⇒ 乐观按片段装：切不出来由既有的
        // 502 → 整首降级兜住（`js/player.js` 对 mediaErr 真 reject ⇒ setExternalSong 抛 ⇒ 下面 catch 里改放整首）。
        // 服务端**不认**这个歌号了（前面那一发已经 404）⇒ 这一首没法放：
        // 整首用的是同一个号，必然也 404 ⇒ 别回落、也别再发请求（ADR-0041）。
        if (s.songId && clipGone.has(s.songId)) {
          console.info('[clip] 服务端不认这个歌号了，这一首没法放：', s.songId);
          return;
        }
        if (!s.songId || (plan && plan.clip === false) || serverCanClip === false || clipFallback.has(s.songId) || clipDead.has(s.songId)) {
          // 降级一：这一首明确切不了（没歌号 / 服务端没 ffmpeg / 已经证实切不出来）→ 整首放
          // 为什么退回整首，写在同一行里（grep '[clip] 退回整首' 就能分清是哪一种）
          console.info('[clip] 退回整首：', s.songId, wholeFallbackWhy(plan, s.songId));
          await pl.setExternalSong(song, { whole: true });
        } else {
          // 片段模式：只取这一段（猜歌段就 3-5 秒），整首一个字节都不下（`js/room-page/SPEC.md`「问题与验收判据」一节 G1）
          const win = clipWindow(s);
          const url = pl.clipSrcFor(base, win.t, win.d);
          try {
            // **自己取这段的字节**，顺带认一认这是不是一段（ADR-0009 的代价）：
            // 降级服务器（没装 ffmpeg）会把**整首**代理给任何片段地址 ⇒ 直接交给播放器的话，
            // 它会把整首当成「从这一段的起点开始的那一段」⇒ 播错内容（还破 G1：整首请求数 = 0）。
            // 自己取字节才能按大小认出它（`looksLikeSegment`）⇒ 认出是整首就走降级一（整首放）。
            if (pl.hasClipBytes && pl.hasClipBytes(url)) {
              // 字节已经在手边（ADR-0003 的预取）：取过一次、也认过了 ⇒ 直接装
              trace('room.load 命中预取字节', { song: s.songId, t: win.t, d: win.d, ms: Date.now() - loadT0 });
              await pl.setExternalSong({ ...song, total: knownTotal, src: url }, { clip: win });
            } else {
              const got = await takeSegment(url, win.d, null, s.songId, s.songDuration);
              trace('room.load 自己取这一段', { song: s.songId, t: win.t, d: win.d, ms: Date.now() - loadT0, whole: !!got.whole });
              if (got.whole) {
                // 服务端把整首代理过来了 ⇒ 它切不了 ⇒ 改放整首（降级一）。
                // 整首的字节已经在手边 ⇒ 交给播放器（`rememberWholeBytes` 进 wholeCache），
                // 播放器的 `loadWhole` 会命中它 ⇒ 整首不用下两遍。
                if (pl.rememberWholeBytes) pl.rememberWholeBytes(base, got.bytes, got.type);
                console.info('[clip] 服务端把整首代理过来了，改放整首：', s.songId);
                await pl.setExternalSong(song, { whole: true });
                return;
              }
              // 字节留在手里（ADR-0003）：播放器直接用这份，不用再让浏览器回源一次
              if (pl.rememberClipBytes) pl.rememberClipBytes(url, got.bytes);
              await pl.setExternalSong({ ...song, total: knownTotal, src: url }, { clip: win });
            }
          } catch (e) {
            // 404 = 服务端**不认这个歌号**了（那个号被退回曲库、或房间已经不在）：
            // 整首也是同一个号 ⇒ 回落整首必然也 404 ⇒ 别回落、也别重试（ADR-0041）。
            if (e && e.status === 404) {
              console.info('[clip] 服务端不认这个歌号了，不回落整首：', s.songId);
              if (s.songId) clipGone.add(s.songId);
              return;
            }
            // 降级二：这一段切不出来（400 / 502）→ 回落整首，**只回落这一次**
            // 502 还多一层意思：那个文件自己就切不出来（ADR-0048）⇒ 记下来，同一首的其他段不用再试。
            if (e && e.status === 502 && s.songId) clipDead.add(s.songId);
            console.info('[clip] 这一段切不出来，改放整首：', s.songId, String((e && e.message) || e));
            clipFallback.add(s.songId);
            await pl.setExternalSong(song, { whole: true });
          }
        }
      } finally {
        if (preloadPendingId === s.songId) preloadPendingId = '';
        trace('room.load 结束', { song: s.songId, ms: Date.now() - loadT0 });
      }
    },
    // 这一首有多长（0 = 不知道）：
    // 片段模式：整首长度服务端已经知道（?info=1 的 total）——**立刻返回，不等网络**
    //（`js/room-page/SPEC.md`「播放器接口」一节 P4：probe 不许把开播卡在一次网络往返上）；问到的 total / chorusAt
    // 在后台写回既有通道（报时长 / 报副歌），不新开路由。
    // 整首模式：<audio> 没给出长度（慢网 / VBR 没有头 / 页面在后台没出声）就从字节里量
    // —— 服务端要靠它挑起点
    probe: async (s) => {
      const pl = player();
      if (!pl) { console.warn('[room] player 未就绪，跳过测长'); return 0; }
      syncClipRoom();   // 换房 ⇒ 上一房的记录作废（别拿上一房的 unknown 当这一首的）
      const sid = (s && s.songId) || '';
      const plan = clipPlans.get(sid);
      if (plan && plan.clip) {
        return Math.round((s && Number(s.songDuration)) || plan.total || 0);
      }
      // 这一首**问过、没问到**（unknown）：本局不再问（问也是白问），也不猜切片信息。
      const unknown = !!sid && clipUnknown.has(sid);
      if (!plan && sid && !unknown) {
        // 还没问过这一首能不能切片：后台问一次（不阻塞），问到了再写回既有通道
        askClipInfo(s, sid).then((p) => { if (p) writeClipInfo(p, s); });
      }
      if (unknown) {
        // 时长先用**服务端已经知道的**那个（快照里的 `songDuration`，秒；换歌时服务端会把它清 0，
        // 它是这一首自己的长度，不是上一首的）—— 「播放器接口」P2 也只认 `?info=1` 的 total 或快照的 songDuration。
        // 快照也没有就退播放器自己知道的（整首回落时 audio.duration 就在手上）；都拿不到才退 0。
        // 「不知道」不是「0 秒」：这里退的是「服务端已知的长度或 0」——它**到不了**随机起点（随机起点是服务端算的：
        // `js/room/flow.mjs` 的 `randomStartSec(room.songDuration)`，页面侧零调用）；它的用处是 `load()` 把它填进播放器的 `total`，让越界守卫判得住起点。
        const fromSnapshot = Math.round(Number(s && s.songDuration) || 0);
        const fromPlayer = Math.round((pl.song && pl.song.total) || 0);
        return fromSnapshot > 0 ? fromSnapshot : fromPlayer;
      }
      let known = Math.round((pl.song && pl.song.total) || 0);
      if (!(known > 0) && pl.durationOfCached) {
        const key = (pl.song && (pl.song.fetchSrc || pl.song.src)) || '';
        const fromBytes = await pl.durationOfCached(key).catch(() => 0);
        if (fromBytes > 0) known = fromBytes;
      }
      return known;
    },
    onDuration: (known, s) => { els.durBadge.textContent = fmtTime(known); reportDur(known, s); },
    onReady: async (s) => {
      audioReadyFor = s.songId;
      trace('room.onReady 可以出声了', { song: s.songId });
      reportLoaded(s.songId, 'seg1');
      const pl = player();
      const c = chorus();
      // 片段模式：副歌起点由服务端算（?info=1 的 chorusAt → 既有 /chorus 通道），
      // 浏览器不再整首解码（`js/room-page/SPEC.md`「问题与验收判据」一节 G3：省下来的就是整首那一份字节）。
      // 整首模式维持原样：副歌也在这里算：猜歌开始以后不再有下载 / 解码这类重活
      if ((!pl || !pl.clip) && c) c.prefetchChorus(s);
    },
    getState: () => state(),
  });

  return {
    syncPlayback,
    loadRoomSong,
    clearSongDisplay,
    reportLoaded,
    reportDuration: reportDur,
    ensureNextSongLoaded,
    prefetchNextSong,
    syncDurBadge,
    syncEraBadge,
    resumeSegment,
    roomAudio,
    // 这一首的片段计划（?info=1 问回来的 { clip, total, chorusAt }），没有就 null。
    // 副歌播放（js/room-page/chorus.mjs）用它算副歌窗口 ——
    // 副歌起点**只认这一个来源**，别处再算一遍就会跟预取那一段对不上。
    clipPlanFor: (songId) => { syncClipRoom(); return clipPlans.get(songId) || null; },
    // 这一首是不是「问过、没问到」（unknown）：问过没问到的那份 plan（{ clip:null, failed:true, why }），
    // 不是 unknown 就 null。副歌那一步靠它决定**要不要空等**（`js/room-page/chorus.mjs`）。
    clipUnknownFor: (songId) => { syncClipRoom(); return clipUnknown.get(songId) || null; },
    // 两条资源流水线（ADR-0039）的状态：每条 = { songId, step（下一块是第几块）, busy, tries }。
    // 'step' 走完 PIPE_PARTS 就是取完了；某一块取不到会重试（PIPE_MAX_TRIES 次）再跳过。
    get pipeStatus() {
      const brief = (st) => (st ? { songId: st.songId, step: st.step, part: PIPE_PARTS[st.step] || null, busy: !!st.busy } : null);
      return { cur: brief(pipes.cur), next: brief(pipes.next) };
    },
  };
}
