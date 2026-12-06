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
 * nextAudioReadyFor / prefetchedSongId / lastNextLoadTry / reportedLoadedFor）
 * 都是闭包里的实例变量，绝不落成模块级 let（阶段 1 踩过模块级游标跨文档串状态的坑）。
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
  let nextAudioReadyFor = '';  // 下一首的字节已经在本机
  let prefetchedSongId = '';   // 正在预取哪一首（取完就清空）
  let lastNextLoadTry = 0;     // 上一次试着取下一首的时刻（失败以后隔两秒再试）
  let reportedDuration = 0;    // 报出去的歌长
  let reportedDurationFor = ''; // 报的是哪一首（同一首不重复报）
  let reportedChorusFor = '';  // 已经报过副歌起点的歌（同一首不重复报）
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
  // 「下一段预取」的在途 Promise（ADR-0011）：下一首的片段要排在这一首自己的下一段之后
  // ⇒ 得记住它才能串起来。
  let lastNextSegmentP = Promise.resolve();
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
  // 下一首的那份由 reportNextSongDuration / reportNextSongChorus 报（带歌号，服务端按歌号存）。
  async function writeClipInfo(plan, s, songId) {
    if (!plan || !s) return;
    const sid = songId || s.songId;
    if (sid !== s.songId) return;      // 不是当前这一首 ⇒ 不往「当前这一首」身上写
    if (plan.total > 0) await reportDur(plan.total, s);
    // 副歌起点只报「现在这一首」（/chorus 记的就是当前这一首的副歌）
    // 同一首只报一次：倒计时里的准备、正式加载、猜歌阶段的后台取字节都会走到这儿
    //（不按歌去重 ⇒ 实测同一首报了 3 次，Network 面板里看着像出了三回事）。
    if (plan.chorusAt != null && s.songId && reportedChorusFor !== s.songId) {
      // **服务端已经知道这一首的副歌起点时不报**（ADR-0036）：
      // 换歌倒计时里客户端已经报过一次（带歌号的那一声）⇒ 服务端按歌号存进了副歌缓存
      // ⇒ 换到这一首时 `pickSong` 从缓存里读出来（`room.chorusAt`）⇒ 快照里就带着它。
      // 这时候再报一遍就是重复（用户要的就是把这一声挪进倒计时里 ⇒ 换歌之后就不该再有它）。
      const known = s.chorusAt != null && Number(s.chorusAt) >= 0;
      if (known) { reportedChorusFor = s.songId; return; }
      reportedChorusFor = s.songId;
      const roomId = h.getRoomId ? h.getRoomId() : '';
      if (roomId) { try { await h.api(`/api/room/${roomId}/chorus`, { at: plan.chorusAt }); } catch { /* 报不上就算了 */ } }
    }
  }

  /* ================= 下一首的「排期」：歌长揭底后报、副歌起点倒计时里报（ADR-0036） ================= */
  // 下一首有三件事要跟服务端说，各有各的时机（先后顺序不是碰巧，是定下来的）：
  //
  // ① **整首长度**（POST /duration，带歌号）—— **揭底之后立刻报**。
  //    服务端收到就把下一首的两段起点定好（nextSongStartAt）并推快照 ⇒ 客户端趁这一首
  //    还在副歌里把两段都取回来 ⇒ 换歌那一刻直接出声（不必现取：现取要等服务端现切，
  //    弱网下 1~3 秒 ⇒ 开播那一刻是空的 —— 上一轮实测整首歌晚开约 0.65 秒）。
  //    **早报不会白报**：下一首是**这一首开始时就定好的**（`js/room/songs.mjs` 的
  //    prepareNextSong 只定一次，换歌那一刻不重抽）⇒ 现在报的就是马上要播的那一首。
  //
  // ② **副歌起点**（POST /chorus，带歌号）—— **换下一首的倒计时里报**。
  //    下一首的副歌片段是它里面最重的一个下载（46 秒 ≈ 745KB），要到换歌之后 45 秒
  //    才用得上 ⇒ 太早取可能白下（ADR-0005 否决的就是那一条）。倒计时里报，副歌片段
  //    也能在同一段时间里取（ADR-0034）⇒ 两件事凑在一起。
  //
  // ③ **「下一首准备好了」**（POST /loaded，带歌号）—— 段字节到手时先报一次（揭底阶段），
  //    换歌前的倒计时里再确认一次。
  //    服务端在倒计时数完时要看「在线的人都报好了没有」（`onlineNextLoadedAll`）——
  //    有人没报上，它就停在副歌等（`awaitingLoad`，页面上显示「正在加载中」）⇒ 换歌那一刻还得等。
  //
  // 顺序「报告 → 音频」是**依赖关系**保证的，不靠约定：客户端要取下一首的第一段，
  // 就必须先在快照里看到服务端给出的起点，而服务端只有收到 /duration 才会给那个起点。
  let reportedNextChorusFor = '';   // 下一首的歌号：副歌起点报过了
  let reportedNextDurFor = '';      // 下一首的歌号：整首长度报过了
  let nextDurInFlight = '';        // 正在报歌长的那一首（防重复：快照每 400ms 来一份，
                                    // 而这个函数是 async ⇒ await 期间下一份快照又进来了 ⇒
                                    // 实测同一首的 /chorus 报了 2 次、/duration 报了 3 次）
  let nextChorusInFlight = '';     // 正在报副歌起点的那一首（同上）
  // 倒计时里的两声，顺序是定下来的：**先「准备好了」，再报副歌起点**。
  let confirmedNextFor = '';        // 倒计时里确认过的「下一首准备好了」（键 = 歌号@倒计时时刻）
  let pendingConfirmSid = '';       // 欠着的「准备好了」：歌号（字节还没到手时先欠着）
  let pendingConfirmSnap = null;    // 欠着的那份快照（倒计时里的那份 ⇒ nextSongAt 非 0）

  // ① 下一首的整首长度：揭底之后就报（服务端据此定下一首的段起点 ⇒ 两段趁副歌里取回来）
  async function reportNextSongDuration(s) {
    if (!s || s.phase !== 'chorus' || !s.nextSongId) return;
    const sid = s.nextSongId;
    if (reportedNextDurFor === sid) return;
    // **在飞守卫**：同一首同时只跑一趟（报之前就占位，不等报完）
    if (nextDurInFlight === sid) return;
    nextDurInFlight = sid;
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
      // 这一趟结束了（成功、失败、还是提前 return）⇒ 放位子，下一份快照可以再跑
      if (nextDurInFlight === sid) nextDurInFlight = '';
    }
  }

  // ② 下一首的副歌起点：换下一首的倒计时里报（带歌号 ⇒ 服务端按歌号存，不污染当前这一首）
  async function reportNextSongChorus(s) {
    if (!s || s.phase !== 'chorus' || !s.nextSongId || !s.nextSongAt) return;
    const sid = s.nextSongId;
    if (reportedNextChorusFor === sid) return;
    // 顺序：「准备好了」（/loaded）在前，副歌起点（/chorus）在后 —— 「准备好了」那一声是
    // 同步发出的（confirmNextSongLoaded 里），这一声要等一次问回来的信息 ⇒ 天然在后。
    // （字节还没到手时，「准备好了」会晚一点到；那时这一声已经先走了 —— 宁可顺序不完全，
    //  也不能因为等不到那一身而把副歌起点永远压住：它还有兜底，见 writeClipInfo。）
    if (nextChorusInFlight === sid) return;
    nextChorusInFlight = sid;
    try {
      const roomId = h.getRoomId ? h.getRoomId() : '';
      if (!roomId) return;
      const plan = await askClipInfo(s, sid);
      if (!plan || plan.failed) return;
      // 副歌起点（片段模式下服务端 ?info=1 给的 chorusAt 就是权威值；整首模式客户端自己算，
      // 那是副歌那条路的活 ⇒ 这里不报）
      if (plan.clip !== true || plan.chorusAt == null) return;
      await h.api(`/api/room/${roomId}/chorus`, { at: Math.round(Number(plan.chorusAt)), song: sid });
      reportedNextChorusFor = sid;
    } catch { /* 报不上就算了：下一份快照会再试 */ }
    finally {
      if (nextChorusInFlight === sid) nextChorusInFlight = '';
    }
  }

  // ③ 换歌前的倒计时里，再跟服务端确认一次「下一首准备好了」。
  //   揭底后已经报过一声（第一段字节到手那一刻）—— 那一声是「下一首的字节在手了」；
  //   这一声是**倒计时里**的最后一次确认：服务端数完倒计时就看它（`onlineNextLoadedAll`）
  //   ⇒ 换歌那一刻不用再等任何人。
  //   **只在字节真在手里时才报**（nextAudioReadyFor）：没取到还说「准备好了」＝骗服务端
  //   ⇒ 它会换过去，而这一页是哑的（这正是 ADR-0036 要修的那个毛病，不能自己再犯一遍）。
  //   字节还没到手 ⇒ 先欠着（pendingConfirm*），等取到了再补上（见 prefetchNextSongSegment）。
  //   用**另一个键**报（'confirm'）：'next' 那一键揭底后已经用过了，同一首不会再发第二声。
  //   服务端那边是幂等的（song === nextSongId ⇒ 记进 nextLoaded，不多推快照）⇒ 不会多出噪音。
  function confirmNextSongLoaded(s) {
    if (!s || s.phase !== 'chorus' || !s.nextSongId || !s.nextSongAt) return;
    const sid = s.nextSongId;
    const key = `${sid}@${s.nextSongAt}`;
    if (nextAudioReadyFor !== sid) {
      // 字节还没到手 ⇒ 这一声先欠着（取到了再补，顺带把副歌起点也报出去）
      pendingConfirmSid = sid;
      pendingConfirmSnap = s;
      return;
    }
    if (confirmedNextFor === key) return;
    confirmedNextFor = key;
    if (pendingConfirmSid === sid) { pendingConfirmSid = ''; pendingConfirmSnap = null; }
    reportLoaded(sid, 'confirm');
    // 「准备好了」说完了才报副歌起点（顺序：/loaded → /chorus）
    reportNextSongChorus(s);
  }

  /* ================= 播放同步 ================= */
  function syncPlayback(s, prev) {
    if (!s) return;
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
          if (sameSong) resumeSegment(s);
          else loadRoomSong(s);
        }
        // 下一段的字节：每一份快照都看一眼（起点被服务端重算过 ⇒ 窗口变了 ⇒ 重新取）
        const nextP = startNextSegmentPrefetch(s);
        // 副歌片段：排在下一段之后取（ADR-0010 的串行：当前 → 下一段 → 副歌）
        chainChorusClip(s, nextP);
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
    prefetchNextSongSegment(s);
    // 换下一首的倒计时一开始（服务端已经定下 nextSongId）就去把下一首取下来，
    // 别等 3 秒数完再开始下载。
    // **不限于最后 3 秒**（ADR-0011）：副歌一进来就去问下一首的信息 ⇒ 服务端拿到精确歌长
    // ⇒ 它的段起点定好 ⇒ 客户端拿到下一份快照就能取下一首的片段（慢慢取，别挤在 3 秒里）。
    if (s.phase === 'chorus' && s.nextSongId) prefetchNextSong(s);
    // 下一首的**整首长度**：揭底之后就报（ADR-0036）⇒ 服务端定下下一首的段起点
    // ⇒ 客户端才有窗口去取下一首的第一段（上面那句）⇒ 换歌那一刻直接出声。
    reportNextSongDuration(s);
    // 换下一首的倒计时里（快照里 nextSongAt 非 0）：先跟服务端确认「下一首准备好了」，
    // 再报下一首的副歌起点。顺序有讲究 —— 服务端数完倒计时就看「准备好了」这一声
    // ⇒ 它该排在最前面（reportLoaded 同步发出 ⇒ 网络上的先后就是这个先后）。
    confirmNextSongLoaded(s);
    reportNextSongChorus(s);
    // 下一首的**副歌片段**：换下一首的倒计时一开始就去取（ADR-0034）。
    // 那时候下一首已经定了（快照里 nextSongAt 非 0 = 服务端定下了下一首、这一首的人都点了「进入下一首」）
    // ⇒ 不会白下；再早不行（副歌一进来时下一首还没定，可能换歌 ⇒ 白下 745KB）。
    prefetchNextChorusClip(s);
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
    if (!await loadP) {
      // 装不上 ⇒ 这一段暂时没声（roomAudio 自己会重试），但**不许把后面的预取一起带走**：
      // 下一段与副歌片段是这一题后面要用的 —— 一句 return 把它们一起消掉，
      // 换段那一刻就得现取、副歌也得现取（ADR-0034 修的正是这个洞）。
      const skew0 = h.serverSkew ? h.serverSkew(s) : clockSkewOf(s);
      const nextP0 = startNextSegmentPrefetch(s);
      chainChorusClip(s, nextP0);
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
    // 本段开着的时候就把下一段取回来（服务端早把下一段的起点定好了，ADR-0001）
    const nextP = startNextSegmentPrefetch(s);
    // 副歌片段排在下一段后面（ADR-0010 的严格串行：当前 → 下一段 → 副歌）
    chainChorusClip(s, nextP);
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
      await roomAudio.preload(s);
      // ② 预取片段：下一段（服务端早把起点定好了）紧接着取，别等换段那一刻
      const nextP = startNextSegmentPrefetch(s);
      // ③ 副歌片段：**排在这两个后面**（ADR-0010 的严格串行：当前 → 下一段 → 副歌）。
      //    她是这一首里最重的一个下载（46 秒 ≈ 745KB）⇒ 晚一点取就少跟上面两段抢带宽与服务端的 ffmpeg；
      //    但不再是「等这题快结束才取」（ADR-0007 那条已被 ADR-0010 取代）：
      //    她在倒计时里就排上队，这一题的整个 60 秒都有时间取，等不到就跳过（取不到就照旧现取）。
      chainChorusClip(s, nextP);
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
  const chorusQueue = { songId: '', status: '', at: 0 };
  const CHORUS_RETRY_MS = 10000;
  function chainChorusClip(s, nextP) {
    if (!s || !s.songId) return;
    if (chorusQueue.songId === s.songId) {
      if (chorusQueue.status === 'ok') return;                  // 取到了：不来第二趟
      if (chorusQueue.status === 'skipped') return;             // 这一首压根没法预取（终态）：不来第二趟
      if (chorusQueue.status === 'queued') return;              // 已经在取：等它（快照每 400ms 一份，别排成一串）
      if (chorusQueue.status === 'failed' && Date.now() - chorusQueue.at < CHORUS_RETRY_MS) return;  // 退避中
    }
    chorusQueue.songId = s.songId;
    chorusQueue.status = 'queued';
    chorusQueue.at = Date.now();
    // 等下一段取完（顺序契约）⇒ 再取副歌片段
    Promise.resolve(nextP).catch(() => {}).then(() => prefetchChorusClip(s)).then((r) => {
      if (chorusQueue.songId !== s.songId) return;   // 已经换歌了：这一份的结果不作数
      // **'skipped' 不是 'ok'**（ADR-0034）：记成 'ok' 等于说「这一首的副歌片段取到了」，
      // 那一首就永远不再取（取不到也当成了取到）。
      // 两种「没取到」要分开：
      //   'skipped' = 这一首压根没法预取（切不了 / 没有副歌起点）⇒ 终态，不再来；
      //   'failed'   = 这一趟没成（网络 / 播放器还没就绪）⇒ 走 10 秒退避再试
      //                （问过的结果有缓存 ⇒ 重试不重新发问）。
      chorusQueue.status = r;
      chorusQueue.at = Date.now();
    }).catch(() => {
      if (chorusQueue.songId !== s.songId) return;
      chorusQueue.status = 'failed';
      chorusQueue.at = Date.now();
    });
  }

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
    // 本段开着的时候就把下一段取回来（服务端早把下一段的起点定好了）
    const nextP = startNextSegmentPrefetch(s);
    // 副歌片段：排在下一段之后取（ADR-0010 的串行：当前 → 下一段 → 副歌）
    chainChorusClip(s, nextP);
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
  // 告诉服务端「这一首（或副歌里预取的下一首）的音频我取到本机了」。
  // 带上歌号：服务端据此区分「这一首加载好」和「下一首预取好」——
  // 换歌前必须所有人都预取完，否则会有人边下边听、那一首还会被重新请求一遍。
  async function reportLoaded(songId, kind = 'cur') {
    const roomId = h.getRoomId ? h.getRoomId() : '';
    if (!roomId) return;
    // **这一首已经报过「下一首加载好」就不用再报「这一首加载好」**（ADR-0036）：
    // 「下一首加载好」现在的意思是「下一首第一段的字节已经在手里」⇒ 换过去就是「这一首加载好了」
    // ⇒ 服务端把那批报告带过去（`js/room/game.mjs` 的 carry）⇒ 这一首不用再问一次。
    // 而那一声「这一首加载好」落在换歌之后（换歌那一刻才装播放器）⇒ 正是要挪进倒计时里的那一声。
    if (kind === 'cur' && songId && reportedLoadedFor.has(`next:${songId}`)) return;
    // 「下一首已经预取好」和「这一首已经加载好」是两件事，同一个歌号会同时出现在两边
    //（副歌里预取的就是马上要换成的那一首）：键里必须带上用途，
    // 否则第二次报告会被这里吞掉，服务端一直在等，页面就卡在「正在加载中」。
    const k = `${kind}:${songId || 'now'}`;
    if (reportedLoadedFor.has(k)) return;
    reportedLoadedFor.add(k);
    if (reportedLoadedFor.size > 8) reportedLoadedFor.delete([...reportedLoadedFor][0]);
    try { await h.api(`/api/room/${roomId}/loaded`, songId ? { song: songId } : {}); } catch { /* 报不上就算了，不能卡住流程 */ }
  }

  /* ================= 下一首 ================= */
  // 倒计时 3 秒里预取下一首：整首存到播放器的内存里，顺带量出长度报给服务端
  // （换歌时歌长已经是知道的，起点不用再落到 0:00）。
  // 注意「只报一次 loaded」是**每首歌一次**，不是每一局一次 ——
  // 少报一首，服务端就一直在副歌等，页面永远卡在「正在加载中」。
  async function prefetchNextSong(s) {
    if (!s || !s.nextSongId) return;
    const id = s.nextSongId;
    if (reportedLoadedFor.has(`next:${id}`)) return;   // 这一首已经报过了
    if (prefetchedSongId === id) return;     // 正在取，别并起来取两遍
    prefetchedSongId = id;
    const src = audioBaseOf(s, id);
    // 「下一首的字节真在手里了吗」——决定要不要报「下一首加载好」（ADR-0036）。
    let bytesInHand = false;
    try {
      const pl = player();
      if (!pl) {
        // 播放器还没起来：这一首没取到。nextAudioReadyFor 不能再照着填
        // （填了就等于骗自己「字节已经在本机」，换歌时那一下会直接哑掉），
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
        // 片段模式下这一首的**段字节**由 prefetchNextSongSegment 取（它知道起点）⇒
        // 这里不再说「下一首的音频已在手」（nextAudioReadyFor）——
        // 段字节到手那一刻才填（ADR-0036：加载遮罩与「加载好」要说同一件事）。
        // 歌长**不在这里报**：reportNextSongDuration 统一报（同一首歌只报一次、带上歌号），
        // 这两个口子都报就是同一首歌报两遍（服务端不介意，但没必要）。
        return;   // 片段模式下这里没别的事可做了（早退 ⇒ 不用每份快照都重算一遍窗口）
      } else if (plan && plan.clip === false) {
        // 降级（**整首预取只走这一条**）：服务端说这一首切不了（clip=false = 没装 ffmpeg）
        // ⇒ 换歌之后这一首本来就要整首放，这时先把整首取下来是对的
        //（和 load 那条路一致：那里也是「明确切不了」才走整首 —— 问不到不算切不了）。
        const total = await pl.prefetchSong(src);
        nextAudioReadyFor = id;    // 字节到手了，换过去不用再下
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
    //    片段模式的那一声由 `prefetchNextSongSegment` 报（第一段字节到手那一刻）。
    if (bytesInHand) await reportLoaded(id, 'next');
    if (!reportedLoadedFor.has(`next:${id}`)) lastNextLoadTry = Date.now();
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
    // 取下来（fetch 一次）：浏览器把它留在缓存里，副歌开播时同一个地址直接命中；
    // 字节也留在手里（ADR-0003）—— 副歌一开播就能直接装进播放器。
    // 这一趟**排在最后**：当前片段、预取片段都到手了才轮到她（ADR-0005 / ADR-0010）。
    const p = (async () => {
      try {
        // 走片段那条路同一个函数：它认得出「服务端把整首代理过来了」（降级服务器），
        // 认出来就记成「切不了」，并把整首的字节交出去（别下两遍）——
        // **不认的话**会把整首当成这一段的字节留在手里（喂错位置）。
        const got = await takeSegment(url, win.d, { 'x-gts-prefetch': '1' }, songId, totalSec);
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

  // 当前这一首的副歌片段（chainChorusClip 用的那一趟）
  function prefetchChorusClip(s) {
    if (!s) return Promise.resolve('skipped');
    return prefetchChorusClipOf(s, s.songId, s.songDuration);
  }

  /* ================= 下一首的副歌片段：换下一首的倒计时一开始就取（ADR-0034） ================= */
  // 这一首的副歌阶段：服务端把下一首定好了（nextSongId）、这一首的人都点了「进入下一首」
  // ⇒ 快照里 nextSongAt 非 0 ⇒ 下一首跑不掉了 ⇒ 这时候取下一首的副歌片段不会白下。
  // （再早不行：副歌一进来时下一首还没定，可能换歌 ⇒ 白下 745KB —— ADR-0005 当初否决的就是那一条。）
  // 排在下一首的两段之后（顺序契约：下一首的第一段 → 第二段 → 下一首的副歌片段）：
  // 她是下一首里最不急的一份（换歌后 3 秒用第一段、20 秒后用第二段、约 45 秒后才用副歌片段）。
  // 同一首只发一次（快照每 400ms 来一份）。取不到不退避重试：换歌那一刻那一趟会补（ADR-0034）。
  let nextChorusTried = '';    // 「这一首 + 下一首」这一对，已经发过这一取
  function prefetchNextChorusClip(s) {
    if (!s || s.phase !== 'chorus' || !s.nextSongId || !s.nextSongAt) return;
    const key = `${s.songId || ''}|${s.nextSongId}`;
    if (nextChorusTried === key) return;      // 这一对已经发过了
    nextChorusTried = key;
    // 等下一首的两段取完再取她（顺序契约）
    lastNextSegmentP.catch(() => {})
      .then(() => prefetchChorusClipOf(s, s.nextSongId, s.nextSongDuration))
      .catch(() => {});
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
  // 取这一段的字节（取不到就抛 ⇒ 调用方决定回落）
  // `headers` 用来标「这是预取」：服务端据此把预取排在正式取后面（ADR-0004 的并发规矩）。
  async function fetchSegmentBytes(url, headers) {
    const res = await fetch(url, headers ? { headers } : {});
    if (!res || !res.ok) throw new Error(`clip ${res && res.status}`);
    const bytes = await res.arrayBuffer();     // 读掉：浏览器才把它留在 HTTP 缓存里
    const type = (res.headers && res.headers.get && res.headers.get('content-type')) || 'audio/mpeg';
    return { bytes, type };
  }

  // 这份字节像不像「一段」而不是「整首」（降级服务器把整首代理过来时靠它认出来）。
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
  function looksLikeSegment(buf, durSec, songSec) {
    const bytes = buf && buf.byteLength ? buf.byteLength : 0;
    if (!bytes) return false;
    const d = Math.max(1, Math.round(Number(durSec) || 1));
    let limit = Math.min(CLIP_MAX_BYTES, d * CLIP_BYTES_PER_SEC * 2 + 32 * 1024);
    const total = Math.round(Number(songSec) || 0);
    if (total > 0) {
      limit = Math.min(limit, Math.max(Math.round(total * CLIP_BYTES_PER_SEC * 0.5), d * CLIP_BYTES_PER_SEC * 2));
    }
    return bytes <= limit;
  }

  // 整首的字节（降级服务器：任何片段地址都代理整首）：**同一首只取一次**——
  // 谁先取到就记在这儿，另一条路（预取 / 正式加载）直接用这份，不用再下一遍。
  const wholeBytes = new Map();   // songId → { bytes, type }

  // 取这一段的字节，并认一认它是「一段」还是「整首」（降级服务器把整首代理给片段地址时靠它认出来）。
  // 返回 { bytes, type }（是一段）或 { whole: true, bytes, type }（服务端把整首代理过来了）。
  // 认出是整首时**顺手记下「服务端切不了」**（serverCanClip）—— 后面的片段就别再费劲取了；
  // 整首的字节也一起交出去（正式加载那条路直接拿它当整首放 ⇒ 整首不用下两遍）。
  async function takeSegment(url, durSec, headers, songId, songSec) {
    const known = songId ? wholeBytes.get(songId) : null;
    if (known) return { whole: true, bytes: known.bytes, type: known.type };
    const { bytes, type } = await fetchSegmentBytes(url, headers);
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
      } catch { /* 取不到：下面统一记 failed */ }
      mark('failed');
      return 'failed';
    })();
    return entry.promise;
  }

  // 本段开始了 ⇒ 立刻去取下一段（服务端早把起点定好了，客户端只管去取）。
  // 不是片段模式（整首放）不用预取：整首本来就在下，没有「下一段」这回事。
  // **返回一个 Promise**：调用方拿它排下一件事（副歌片段必须排在下一段之后，ADR-0010 的串行）。
  function startNextSegmentPrefetch(s) {
    const pl = player();
    if (!pl || !pl.clip) return Promise.resolve();      // 整首模式没有「下一段」这回事
    const win = nextSegmentWindow(s);
    if (!win || !s.songId) return Promise.resolve();
    // 等这一首的「当前片段」落定再取下一段（ADR-0005 的下载顺序：当前 → 预取 → 副歌；
    // 降级服务器（切不了）时两条路同时打过去 ⇒ 整首会被下两遍）。
    const p = currentFetch.catch(() => {}).then(() => prefetchSegmentFor(s, s.songId, win, segKey(s.songId, win)));
    lastNextSegmentP = p;
    return p;
  }

  /* ================= 下一首的片段：趁还在这一首里就取（ADR-0011） ================= */
  // 服务端把下一首的**段起点**定好了就下发（`nextSongStartAt` / `nextSongNextStartAt`，
  // 它是唯一定义起点的人，ADR-0001）⇒ 客户端趁这一首还在播，就把下一首的片段取回来。
  // 换歌那一刻直接出声（不用现取：现取要等服务端现切，弱网下 1~3 秒 ⇒ 开播那一刻是空的）。
  // 下一首的两段都取：第一段（换歌就播）、第二段（开播 20 秒后换段）。
  // 幂等：`segPrefetches` 按「歌号 + 起点 + 时长」去重 ⇒ 快照每 400ms 来一份也不会取两遍。
  // 排在**这一首自己的**片段之后（ADR-0010 的顺序契约）：这一首的更要紧（20 秒后就用）。
  function prefetchNextSongSegment(s) {
    const pl = player();
    if (!pl || !pl.clip) return;
    if (!s || !s.nextSongId) return;
    const total = Math.round(Number(s.nextSongDuration) || 0);
    const first = Number(s.nextSongStartAt);
    if (!isFinite(first) || first <= 0) return;      // 服务端还没定下一首的起点（等它的歌长）
    const win = segmentWindow(first, s.soloDur || 1);
    const key = segKey(s.nextSongId, win);
    const rec = segPrefetches.get(key);
    if (rec && (rec.state === 'ok' || rec.state === 'busy')) return;   // 取到了 / 在取
    // 取失败（网络抖）⇒ 隔两秒再来一次。快照每 400ms 来一份，不退避就是每份都重取一趟。
    if (rec && Date.now() - (rec.at || 0) < 2000) return;
    // 等这一首自己的「下一段」取完再取下一首的（顺序契约：当前歌的先）
    const p = lastNextSegmentP.catch(() => {}).then(() => prefetchSegmentFor(s, s.nextSongId, win, key, { totalSec: total }));
    // **下一首的第一段字节到手了** ⇒ 报一声「下一首加载好」（ADR-0036）。
    // 服务端换歌前等的就是这一声（`onlineNextLoadedAll`）⇒ 早报 ⇒ 换歌那一刻不等人。
    p.then((r) => {
      if (r !== 'ok') return;
      nextAudioReadyFor = s.nextSongId;    // 下一首的音频真在手里了（加载遮罩也是这句话）
      reportLoaded(s.nextSongId, 'next');
      // 倒计时里欠着的「下一首准备好了」：字节到了 ⇒ 补上那一声（顺带把副歌起点也报出去）
      if (pendingConfirmSid === s.nextSongId && pendingConfirmSnap) {
        confirmNextSongLoaded(pendingConfirmSnap);
      }
    }).catch(() => {});
    lastNextSegmentP = p;
    // 第二段：接着第一段取（它 20 秒后才用得上，别跟第一段抢带宽）
    const second = Number(s.nextSongNextStartAt);
    if (isFinite(second) && second > 0) {
      const win2 = segmentWindow(second, s.soloDur || 1);
      const key2 = segKey(s.nextSongId, win2);
      if (!segPrefetches.has(key2)) {
        lastNextSegmentP = p.then(() => prefetchSegmentFor(s, s.nextSongId, win2, key2, { totalSec: total })).catch(() => {});
      }
    }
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
        if (!s.songId || (plan && plan.clip === false) || serverCanClip === false || clipFallback.has(s.songId)) {
          // 降级一：这一首明确切不了（没歌号 / 服务端没 ffmpeg）→ 整首放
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
              await pl.setExternalSong({ ...song, total: knownTotal, src: url }, { clip: win });
            } else {
              const got = await takeSegment(url, win.d, null, s.songId, s.songDuration);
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
            // 降级二：这一段切不出来（400 / 502）→ 回落整首，**只回落这一次**
            console.info('[clip] 这一段切不出来，改放整首：', s.songId, String((e && e.message) || e));
            clipFallback.add(s.songId);
            await pl.setExternalSong(song, { whole: true });
          }
        }
      } finally { if (preloadPendingId === s.songId) preloadPendingId = ''; }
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
      reportLoaded(s.songId, 'cur');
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
    get preloadPendingId() { return preloadPendingId; },
    get audioReadyFor() { return audioReadyFor; },
    get nextAudioReadyFor() { return nextAudioReadyFor; },
    // 这一首的副歌那一趟的状态（'queued' / 'ok' / 'skipped' / 'failed'）：
    // 'ok' = 取到了；'skipped' = 这一首压根没法预取（终态）；'failed' = 这一趟没成（退避后会再来）。
    get chorusQueueStatus() { return chorusQueue.status; },
  };
}
