/* boot.mjs —— 两页的「实例装配 + 启动链 + 调试钩子」（阶段 2e 后半新增）。
 *
 * 以前 solo.html / bid.html 的内联脚本各自装着：实例装配（~99 / ~96 行）、顶层声明、
 * 一行转发的薄包装（48 / 52 个）、启动链（bindEvents(...) → player.bind() → startTick() → davEnvReady 链）、
 * 还有 window.__solo / window.__bid 那两个公开接口。现在真身只有这一份，
 * 页面那边只剩一句 bootSolo() / bootBid()。
 *
 * 三条铁律（2d 审校 + SPEC 风险①③）：
 *   1. 装配顺序：共用小件 → page → gate / extra → song → chorus → arena。
 *      extra / gate 必须早于 songRuntime —— 拍卖页的 onNewSong / onBeforePlay 闭包捕获 extra；
 *      chorusPaused / settleStopped 必须在 chorusRuntime 之后声明。
 *   2. player 是页面级单例、装配末尾才赋值：各模块只能经 hooks.getPlayer() 取，
 *      不许在模块顶层捕获它（SPEC 风险③）。
 *   3. davEnvReady 链的顺序不许动：/dav/config → tryRejoin() → openGate()。
 *
 * 两页的差别一律从入参递进去（共享模块里不许出现 if (mode === 'bid')）：
 *   - 单排页的时长文案（clipDurationText / tempoText）只有 solo 这一边有；
 *   - 拍卖页独有的「选起点输入框」由页面递进来（attachStartInput 的真身在 js/player.js，
 *     它自己注册 focus/click/input/blur/keydown，属于「被调用的 API」而不是页面内联的注册点，
 *     所以那一小段按 2d 审校的决定留在页面里）。
 *
 * 顶层零副作用：不碰 document / window / storage（DOM 只在 bootSolo() / bootBid() 被调用时摸），
 * `node -e "import('./js/room-page/boot.mjs')"` 只加载代码，不动页面。
 */
import { isNum, fmtTime, lsGet, lsSet } from '../util.js';
import { SOLO_TEMPOS, SOLO_TEMPO_ORDER, SOLO_TEMPO_NAMES, SOLO_DEFAULT_TEMPO } from '../room-protocol.mjs';
import { createSfx } from '../sfx.js';
import { $ } from './dom.mjs';
import { collectSoloEls, collectBidEls } from './els.mjs';
import { createRoomPage } from './page.mjs';
import { clockSkewOf } from './clock.mjs';
import { ssGet, ssSet, SS_ROOM, SS_PID, SS_SIDE, SS_SECRET, LS_NAME, LS_GUIDE_SEEN, clientId } from './storage.mjs';
import { createPlaylistsUI } from '../playlists.mjs';
import { createToast } from './toast.mjs';
import { renderChat as renderChatShared } from './chat.mjs';
import { createCountdown } from './countdown.mjs';
import { waitCanPlay as waitCanPlayShared } from './audio-ready.mjs';
import { createLog } from './log.mjs';
import { createSoloGate, createBidGate } from './gate.mjs';
import { createBidExtra, soloSide as soloSideShared } from './extra.mjs';
import { createSongRuntime } from './song.mjs';
import { createChorusRuntime } from './chorus.mjs';
import { createMediaSession } from './media-session.mjs';
import { createArena, createSoloView, createBidView } from './arena.mjs';
import { bindEvents, createSoloWiringView, createBidWiringView } from './wiring.mjs';
import { installTips, setTip } from '../tips.mjs';
import { installTheme } from '../theme.mjs';
import { createGuide } from './guide.mjs';
import { createCorrectionDialog } from '../corrections.mjs';   // 报错弹窗（ADR-0022）
import { APP_VERSION } from '../version.mjs';      // 版本号（ADR-0027：全仓库只有 js/version.mjs 手写）
import { installReleaseUI } from '../release-ui.mjs';  // 页脚版本号 + 更新记录（ADR-0027）

/* 曲库配置（服务器环境变量里给了哪几样）：先问服务端，**问完再画建房页** ——
 * 以前是先画页面再补这个判断，结果服务端配好了 DAV_URL / DAV_USER / DAV_PASS，
 * 页面上还是那句「下面填曲库地址建房」，手快的人还得白填一遍地址。 */
function createDavEnv(els) {
  const env = { url: '', user: '', hasUser: false, hasPass: false };
  let configured = false;
  const load = () => fetch('/dav/config')
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => {
      if (!c) return;
      env.url = c.url || '';
      env.user = c.user || '';
      env.hasUser = !!c.hasUser;
      env.hasPass = !!c.hasPass;
      if (c.configured) {
        configured = true;
        els.davBox.classList.remove('on');
      }
    })
    .catch(() => {});
  return { env, isConfigured: () => configured, load };
}

/* 每一拍（250ms）要刷的计数遮罩。
 * 这层只数倒计时了（ADR-0037）：加载中不再问「准备好了没」，所以不用再问 songRuntime。 */
function createCountVeilUpdater({ els, sfx, countdown }) {
  return (s) => countdown.updateCountVeil(s, { els, sfx });
}

/* 两页共用的那组能力（wiring.mjs 要的那 20 件）：真身直接递进去，
 * 页面那边不再留同名转发（以前是 48 个一行薄包装）。 */
function createWiringHooks({ els, page, arena, chorus, toast, sfx, renderChat,
                             getRoomId, getPid, getPlayer, setSettleStopped, getSecret }) {
  // 报错弹窗（ADR-0022）：副歌阶段才开得了
  const roomCorrection = createRoomCorrection({ els, page, toast, getRoomId, getPid, getSecret });
  return {
    api: page.api,
    setStatus: page.setStatus,
    applyState: page.applyState,
    leaveRoom: page.leaveRoom,
    submitGuess: () => arena.submitGuess(),
    // 猜歌输入框的 ↑ / ↓：翻这一首这一轮提交过的猜测
    onGuessHistoryKey: (e) => arena.handleGuessHistoryKey(e),
    showScoreBoard: (open) => arena.showScoreBoard(open),
    showFloatPanel: (open) => arena.showFloatPanel(open),
    toggleChorusPause: () => chorus.toggleChorusPause(),
    openCorrection: roomCorrection.openCorrection,
    syncToastBottom: () => toast.syncToastBottom({ els }),
    pushLocalLine: (text, cls) => toast.pushLocalLine(text, cls),
    // 服务端说这句话被脱敏了（命中歌名）⇒ 给写的人自己弹一句提示（ADR-0026）
    showToast: (text, tone) => toast.showToast(text, { els, tone }),
    renderChat,
    getRoomId,
    getPid,
    getPlayer,
    getState: () => page.state,
    isScoreOpen: () => arena.scoreOpen,
    // 分数榜此刻在不在房间里（大厅里没有、练习模式也不计分 ⇒ 没有）：
    // Alt+S 只在它真的存在时才开合（GTS-15）
    isScoreInRoom: () => arena.scoreInRoom,
    setSettleStopped,
    unlockSfx: () => sfx.unlock(),
  };
}

/* 两页的唱机：真身是 js/player.js 的 createPlayer（那一份在禁改区，页面只把工厂递进来）。
 * 配置两页一样：进度条不让拖（起点和时长由房间统一决定），播报用 warn 样式（提醒）。 */
function createRoomPlayer(createPlayer, { els, audio }) {
  const player = createPlayer({
    els, audio,
    dav: null,
    getJamendo: null,
    // 播放器自己的播报用 warn 样式（提醒），不要带上猜对/猜错的颜色
    setStatus: (t, warn) => {
      els.status.textContent = t;
      els.status.classList.toggle('ok', false);
      els.status.classList.toggle('err', false);
      els.status.classList.toggle('warn', !!warn);
    },
    getSource: () => 'webdav',
    lockTimeline: true          // 起点和时长由房间统一决定，不让拖
  });
  player.bind();
  return player;
}

/* ================= 时长文案与建房控件 ================= */
/* 片段时长：每段放几秒音频。档位名跟「猜歌时长」一样用短/中/长（ADR-0023）——
 * 原来叫「播放难度」用易/中/难，同一套档位名里混两套叫法不好认。 */
const CLIP_DURATIONS = [
  { sec: 1, name: '短' },
  { sec: 3, name: '中' },
  { sec: 5, name: '长' }
];

/* 片段时长的文案：「中（每段 3 秒）」。服务端存的就是秒数，这儿只负责把它说成人话。 */
export function clipDurationText(sec) {
  const d = CLIP_DURATIONS.find((x) => x.sec === Number(sec)) || CLIP_DURATIONS[1];
  return `${d.name}（每段 ${d.sec} 秒）`;
}

/* 猜歌时长的文案：「长（60 秒）」。秒数从快照的 roundMs 读（服务端给的那份），
 * 档位名从快照的 tempo 读；两者对不上时以 roundMs 为准（那才是真的题长）。 */
export function tempoText(s) {
  const t = (s && s.tempo) || SOLO_DEFAULT_TEMPO;
  const name = SOLO_TEMPO_NAMES[t] || '';
  const roundMs = (s && s.roundMs > 0) ? s.roundMs
    : (SOLO_TEMPOS[t] ? SOLO_TEMPOS[t].roundMs : 0);
  return `${name}（${Math.round(roundMs / 1000)} 秒）`;
}

/* 把「猜歌时长」下拉的选项按服务端的档位表填出来（秒数不在 HTML 里抄一份） */
function fillTempoOptions(select) {
  if (!select) return;
  select.innerHTML = '';
  for (const key of SOLO_TEMPO_ORDER) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = `${SOLO_TEMPO_NAMES[key]}（${Math.round(SOLO_TEMPOS[key].roundMs / 1000)} 秒）`;
    if (key === SOLO_DEFAULT_TEMPO) opt.selected = true;
    select.appendChild(opt);
  }
}

/* ================= 单排页（solo.html） ================= */
/* 报错（ADR-0022）：副歌阶段弹一个窗，勾哪几项不对 → 送到服务端的收件箱。
 *
 * 房间页只报、不处理（曲库主人是单机模式那边）：报告进 SQLite 的一张表，
 * 房间里记一行「某某 报了一条纠错（N 项）」（服务端记，不带歌名）。
 * 房间状态一个字都不动 —— 报错**不是**房间动作（22 个 msg.action 的字面值集合是冻结的），
 * 走的是单独的 HTTP 路由。
 */
function createRoomCorrection({ els, page, toast, getRoomId, getPid, getSecret }) {
  const dialog = createCorrectionDialog({
    onSubmit: async (fields) => {
      const st = page.state;
      const res = await fetch('/api/corrections', {
        method: 'POST',
        // 房里那支按**凭据**认人（ADR-0030）：不再送 pid（谁都能抄）
        headers: { 'content-type': 'application/json', 'x-player-id': getPid(), 'x-player-secret': getSecret() },
        body: JSON.stringify({
          roomId: getRoomId(),
          // 带上这一首的键：服务端要核「报的还是不是这一首」（中途换歌就拒了）
          songKey: st ? (st.songKey || '') : '',
          fields
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || `提交失败（${res.status}）`);
      toast.showToast('报上去了，等曲库主人处理', { els, tone: 'ok' });
    }
  });
  return {
    openCorrection: () => {
      const st = page.state;
      // 只在副歌阶段报：那时歌名 / 歌手已经亮出来了（猜歌阶段报的是空气）
      if (!st || st.phase !== 'chorus') return;
      const song = st.song || {};
      dialog.open({ title: song.title || '', artist: song.artist || '', year: song.year || '' });
    }
  };
}

/* 装配顺序（SPEC 2e 钉死的）：共用小件 → page → gate / extra → song → chorus → arena
 * → bindEvents(...) → player.bind() → startTick() → davEnvReady 链。
 * 两页的差别从入参递进去（共享模块里不许出现 if (mode === 'bid')）。 */
// 服务端说「你走了」时，建房页上写一句为什么（ADR-0035）：
// timeout = 30 秒没表态，系统替他按「离开房间」；moved = 被移出房间。
function leftMessage(reason) {
  if (reason === 'timeout') return '30 秒没选，已自动离开房间';
  return '这一局重新开始了，你被移出了房间';
}

export function bootSolo({ createPlayer } = {}) {
  if (typeof createPlayer !== 'function') {
    throw new Error('bootSolo: 页面要把 createPlayer 递进来（js/player.js 在禁改区，js/room-page/** 不依赖它）');
  }
  const audio = $('#audio');
  const els = collectSoloEls();

  // 按钮提示（GTS-39）：先装上，后面渲染时改说明（setTip）才有地方可写
  installTips();

  // 主题（ADR-0024）：把主题钮接上（首帧颜色在 <head> 的内联脚本里已经定好，
  // 这里只负责钮上的图标和点一下换一套）
  installTheme();

  // 页脚版本号 + 更新记录（ADR-0027）：房间页不弹窗（正在做的事不打断），只在版本号右上角挂颗 ✨（纯装饰）
  installReleaseUI({ chip: els.roomVer, badge: els.roomVerBadge, repoLink: els.verGh, version: APP_VERSION, prompt: 'badge' });

  // —— 共用小件（真身是工厂：提示条的收起定时器、倒计时的数字游标、日志的游标都住在
  // 各自的实例闭包里，顶层依旧零副作用（不碰 document / window / localStorage））——
  const toast = createToast();
  const countdown = createCountdown();
  const log = createLog();
  // 音效：答对「叮」、猜错、准备/取消、倒计时嘀嗒（都是 WebAudio 现合成的，没有素材文件）
  const sfx = createSfx();
  // 练习模式的新手引导（ADR-0019）：练习房只在单排页存在 ⇒ 只在单排页装配这一份。
  // 「看过没」放 localStorage（本机一个标记）：键名在 storage.mjs 的键名单点里。
  const guide = createGuide({
    els,
    seen: () => lsGet(LS_GUIDE_SEEN) === 1,
    markSeen: () => lsSet(LS_GUIDE_SEEN, 1),
  });

  // —— 顶层声明 ——
  let roomId = null, pid = null;
  let player = null;         // 唱机：页面级单例，装配末尾才赋值（各模块只经 hooks.getPlayer() 取）
  let myRematchVote = '';    // 结算页的表态：again / quit

  // 建房页：带 ?room= 进来是加入别人的房间，不带才是建房（这条差别走 view.onCreate）
  const urlRoom = new URLSearchParams(location.search).get('room');
  const urlDebug = new URLSearchParams(location.search).get('debug') === '1';
  // 凭据作废被赶回来时带这个标记（ADR-0030）：建房页上写一句「身份失效了」
  const urlExpired = new URLSearchParams(location.search).get('expired') === '1';
  // 被服务端请出房间时带这个标记（ADR-0035）：moved = 被移出房间，timeout = 30 秒没选
  const urlLeft = new URLSearchParams(location.search).get('left') || '';

  // 建房页的「猜歌时长」下拉：选项按服务端的档位表填（秒数只存一份，在 room-protocol.mjs）
  fillTempoOptions(els.soloTempo);
  // 「练习模式」按钮的小字是写死的一句（一个人 · 不限歌曲数）：练习房也是一局，
  // 时长跟上面那个下拉走，所以这儿不再写秒数（ADR-0023）。

  // 曲库配置：先问服务端，问完再画建房页（见 createDavEnv）
  const dav = createDavEnv(els);

  // 这三个适配闭包要递本页状态（我是谁 / 面板开着没有），所以留在这一页的装配里：
  //   - 聊天框只放服务端下发的事件（谁进来了、谁猜了什么）和本机那几句提示，
  //     状态行（`#status`）自己的文字一律不进聊天 —— 以前这里挂了个 MutationObserver 把状态行
  //     逐句抄进聊天，结果是同一个猜歌结果记两遍（提交时一次、状态行又一次）。
  const renderChat = (s) => renderChatShared(s, { els, pid, withSide: false, toast });
  const playLogSfx = (s) => log.playLogSfx(s, { sfx, pid });
  const updateCountVeil = createCountVeilUpdater({ els, sfx, countdown });

  /* ---- 与房间通信：真身在 js/room-page/page.mjs（阶段 2a 建） ----
   * 服务层（HTTP + SSE）与状态容器都在那边；这里只留「这个页面怎么接上它」：
   * 身份打哪来、建房页怎么让位、各段渲染叫什么名字。
   */
  const page = createRoomPage({
    mode: 'solo',
    els,
    hooks: {
      getPid: () => pid,
      getRoomId: () => roomId,
      homeHref: './solo',
      setIdentity: (id, myPid, secret) => { roomId = id; pid = myPid; ssSet(SS_ROOM, id); ssSet(SS_PID, myPid); ssSet(SS_SECRET, secret || null); },
      clearIdentity: () => { roomId = null; pid = null; },
      clearKeys: () => { ssSet(SS_ROOM, null); ssSet(SS_PID, null); ssSet(SS_SECRET, null); },
      // 凭据作废（ADR-0030）：座位已经不是我的了 ⇒ 回建房页，提示重新进房
      onCredentialLost: () => {
        const back = urlRoom || roomId || '';
        location.replace(back ? `./solo?room=${back}&expired=1` : './solo?expired=1');
      },
      // 服务端把我请出去了（ADR-0035）：回建房页，写一句为什么走的
      onLeft: (reason) => {
        const back = urlRoom || roomId || '';
        location.replace(back ? `./solo?room=${back}&left=${reason || 'moved'}` : `./solo?left=${reason || 'moved'}`);
      },
      onEnterRoom: () => {
        els.create.hidden = true;
        // 窄屏进房间：聊天框和分数榜都先收起来，把中间的操作区让出来（宽屏保持展开的侧栏）
        if (window.innerWidth < 900) { arena.showScoreBoard(false); arena.showFloatPanel(false); }
        else arena.showFloatPanel(true);
        els.mhead.hidden = false;
      },
      onEntered: (id) => {
        // 进房间先验一下曲库能不能连上（开赛按钮要等这个结果）
        setTimeout(() => arena.checkDav(true), 250);
        history.replaceState(null, '', `${location.pathname}?room=${id}`);
      },
      onRejoin: (r, room) => page.enterRoom(r.roomId || room, r.pid, r.state, r.secret),
      onQuitGone: () => { ssSet(SS_ROOM, null); ssSet(SS_PID, null); ssSet(SS_SECRET, null); location.href = './solo'; },
      getMyRematchVote: () => myRematchVote,
      isInRoom: (s) => soloSideShared(s).members.some((m) => m.id === pid),
      updateCountVeil,
      tickExtra: (args) => arena.tickExtra(args),
      renderHeader: (s) => arena.renderHeader(s),
      renderScoreBoard: (s) => arena.renderScoreBoard(s),
      renderChat,
      playLogSfx,
      renderLobby: (s) => arena.renderLobby(s),
      // 引导跟着竞技区一起刷新：它要看的正是竞技区那几个按钮什么时候露出来
      renderArena: (s) => { arena.renderArena(s); guide.sync(s); },
      renderSettle: (s) => arena.renderSettle(s),
      syncPlayback: (s, prev) => { songRuntime.syncPlayback(s, prev); if (media) media.sync(s); },
      maybeReplayTogether: (s) => arena.maybeReplayTogether(s),
    }
  });

  /* ---- 建房页：真身在 js/room-page/gate.mjs（阶段 2d 抽出来的） ----
   * 建房 / 加入房间这一块两页各抄了一份（拍卖页还多两支队伍），现在真身只有一份；
   * 两页的差别一律从入参递进去（共享模块里不许写 if (mode === 'bid')）。
   * 顶层零副作用：定时器、游标都在 gate 实例的闭包里。
   */
  // 歌单（ADR-0049）：建房页先在服务端曲库上开一个会话拿歌单列表；选中的 id 随建房请求带上
  const playlistUI = createPlaylistsUI({
    els,
    ensureSid: async () => {
      const cfg = dav.isConfigured() ? null : {
        url: (els.davUrl.value || '').trim() || dav.env.url || '',
        user: (els.davUser.value || '').trim() || dav.env.user || '',
        pass: els.davPass.value || ''
      };
      if (!dav.isConfigured()) {
        if (!cfg.url || (!dav.env.hasUser && !cfg.user) || (!dav.env.hasPass && !cfg.pass)) return '';
      }
      const r = await fetch('/api/playlists/connect', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dav: cfg })
      });
      const data = await r.json().catch(() => ({}));
      return data.ok ? data.sid : '';
    },
    getClientId: clientId,
  });
  playlistUI.bind();
  // 没配环境变量时曲库是页面里填的：填完一项再拉一次歌单
  for (const k of ['davUrl', 'davUser', 'davPass']) {
    els[k]?.addEventListener('change', () => { if (!urlRoom && !dav.isConfigured()) playlistUI.refresh({ silent: true }); });
  }

  const gate = createSoloGate({
    els,
    api: page.api,
    enterRoom: page.enterRoom,
    getPid: () => pid,
    urlRoom,
    urlDebug,
    getDavEnv: () => dav.env,
    isDavConfigured: dav.isConfigured,
    clipDurationText,
    tempoText,
    getPlaylistId: () => playlistUI.selectedId(),
  });

  /* ---- 歌曲 / 副歌运行时：真身在 song.mjs 与 chorus.mjs（阶段 2b 抽出来的） ----
   * 播放同步、取歌、清画面、报时长 / 报加载好、预取下一首、时长 / 年代徽标；
   * 副歌的算起点 / 等起点 / 放副歌 / 看门狗 / 暂停继续。
   * 播放态（songKey / 已加载 / 预载中 / 下一首…）都在运行时实例的闭包里，不是模块级变量：
   * 换个房间不会把上一间的游标带过去。
   */
  // chorusRuntime 先占位、后赋值：songRuntime 的 getChorus 口子指向它，
  // 两边谁先谁后都碰不到 TDZ（真身在下面创建，闭包里求值）。
  let chorusRuntime = null;
  // 系统媒体控制（锁屏 / 控制中心）那套也一样：装配末尾才赋值（player 那时才有）
  let media = null;
  const songRuntime = createSongRuntime({
    mode: 'solo',
    els,
    hooks: {
      getPlayer: () => player,
      getRoomId: () => roomId,
      getState: () => page.state,
      api: page.api,
      setStatus: page.setStatus,
      waitCanPlay: (ms) => waitCanPlayShared(audio, ms),
      getChorus: () => chorusRuntime,
      // 提示条（右下角横条）：「这一段没取到」就靠它说一声（ADR-0002）
      toast,
      // —— 单排页自己的那点差异 ——
      // 一首歌分 3 段（每 30 秒换一个随机片段）：段号 + 这一段的开播时刻都算进 key 里
      //（歌长后来才读出来时，服务端会原地换一个随机起点，只看歌号看不出来）
      playbackKey: (s) => {
        const seg = isFinite(s.segmentIndex) ? s.segmentIndex : 0;
        const segAt = isNum(s.segmentAt) ? s.segmentAt : 0;
        return s.phase === 'chorus' ? `${s.songId}|chorus` : `${s.songId}|${seg}|${segAt}`;
      },
      // 同一首歌换段：不重新加载音频，直接改起播点
      isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
      guessPhases: ['starting', 'guessing'],
      preloadPhases: ['starting'],
      clearPhases: ['starting'],
      stopPlaybackOnClear: (s) => s.phase === 'starting',
      resetRoomAudioOnClear: () => true,
      clearOncePerSong: () => true,
      // 服务端时钟和本机时钟差多少（各端按同一个时刻一起开播）
      // 两端时钟差在快照到达时量一次就固定住（ADR-0008）：现算会算出「真实时差 − 快照年龄」
      serverSkew: (s) => clockSkewOf(s),
      startAtMs: (s, skew) => (isFinite(s.guessStartAt) && s.guessStartAt > 0 ? s.guessStartAt - skew : 0),
      segmentAtMs: (s, skew) => (isFinite(s.segmentAt) && s.segmentAt > 0 ? s.segmentAt - skew : 0),
    },
  });

  chorusRuntime = createChorusRuntime({
    mode: 'solo',
    els,
    hooks: {
      getPlayer: () => player,
      getAudio: () => audio,
      getState: () => page.state,
      api: page.api,
      setStatus: page.setStatus,
      isChorusPaused: () => chorusPaused,
      setChorusPaused: (v) => { chorusPaused = !!v; },
      isSettleStopped: () => settleStopped,
      setSettleStopped: (v) => { settleStopped = !!v; },
      settledIsChorus: (s) => !!s.settled,
    },
    song: songRuntime,
  });

  /* ---- 系统媒体控制（锁屏 / 控制中心 / 耳机按键）：只有副歌阶段有反应（ADR-0021）----
   * 房间页跟单机页共用 js/player.js，也就共用播放器那套 mediaSession 动作 ——
   * 那套在单机页是对的（暂停＝停掉这一段、下一首＝抽下一首），在房间里全错位
   *（暂停会把副歌收掉、下一首会去碰房间里没有的 els.next）。所以这里递一套自己的：
   * 暂停 / 继续 = 页面上那颗「暂停副歌」按钮的同一个显式状态；下一首 = 那颗「进入下一首」。
   */
  media = createMediaSession({
    getState: () => page.state,
    getPid: () => pid,
    getRoomId: () => roomId,
    api: page.api,
    chorus: {
      isPaused: () => chorusRuntime.isPaused(),
      pause: () => chorusRuntime.pauseChorus(),
      resume: () => chorusRuntime.resumeChorus(),
    },
    hooks: { soloSideOf: (s) => soloSideShared(s) },
    setActions: (t) => player.setMediaActions(t),
  });

  // 副歌里的「暂停 / 继续」：只作用在本机（各人想停就停，互不影响）
  let chorusPaused = false;
  // 在结算里点了「再来一局」/「离开房间」：副歌不再响，看门狗也别把它拉起来
  let settleStopped = false;

  /* ---- 竞技面板：真身在 js/room-page/arena.mjs（阶段 2c 抽出来的） ----
   * 顶栏 / 大厅 / 猜歌条 / 副歌 / 结算 / 成员列表 / 曲库状态 / 分数榜 / 浮动面板
   * 这一面渲染两页原本各抄了一份，现在真身只有一份；两页的差别一律从 hooks 递进去
   * （共享模块里不许写 if (mode === 'bid')）。
   * 顶层零副作用：分数榜开合、曲库重试定时器、重播序号这些游标都在 arena 实例的闭包里。
   */
  const arena = createArena({
    mode: 'solo',
    els,
    hooks: {
      getRoomId: () => roomId,
      getPid: () => pid,
      getPlayer: () => player,
      getState: () => page.state,
      api: page.api,
      setStatus: page.setStatus,
      applyState: page.applyState,
      getSfx: () => sfx,
      // 提示条 / 本地状态行：页面自己的那一份实例（阶段 2d：游标不再落成模块级）
      toast,
      // page.backToLobby 是布尔属性：arena 要的是「现在是不是在等大家表态」
      isBackToLobby: () => page.backToLobby,
      renderChat,
      updateCountVeil,
      // 单排页那个「所有人」队伍：arena 靠它区分「一支队伍」和「两支队伍」
      soloSideOf: (s) => soloSideShared(s),
      view: createSoloView({ els, pid: () => pid, clipDurationText, tempoText, soloSideOf: (s) => soloSideShared(s) }),
    },
    song: songRuntime,
    chorus: chorusRuntime,
  });

  /* ---- 事件接线：真身在 js/room-page/wiring.mjs（阶段 2e 前半抽出来的） ----
   * 这一段原来两页各抄了一份（单排 28 个注册点 / 拍卖 35 个），现在真身只有一份，
   * 改一个快捷键只改一处，不会漏掉另一页。
   * 两页的差别一律从 hooks / view 递进去（共享模块里不许写 if (mode === 'bid')）。
   */
  const wiringHooks = createWiringHooks({
    els, page, arena, chorus: chorusRuntime, toast, sfx, renderChat,
    getRoomId: () => roomId,
    getPid: () => pid,
    getPlayer: () => player,
    setSettleStopped: (v) => { settleStopped = v; },
    getSecret: () => ssGet(SS_SECRET) || '',
  });
  bindEvents({
    els,
    page,
    hooks: wiringHooks,
    view: createSoloWiringView({
      els,
      hooks: wiringHooks,
      urlRoom,
      joinExisting: gate.joinExisting,
      createRoom: gate.createRoom,
      createPractice: gate.createPractice,
    }),
  });

  /* ================= 启动 ================= */
  // 唱机：页面级单例，装配到这里才赋值（各模块只经 hooks.getPlayer() 取）
  player = createRoomPlayer(createPlayer, { els, audio });
  // 立刻把播放器自带的那套系统媒体控制换成房间页那套
  // （自带那套是单机页的：按「下一首」会去碰 els.next —— 房间里没有那个元素，会抛）
  media.install();
  page.startTick();

  // 给自测脚本留个入口（模块里的函数不是全局的，外部调不到）—— 键名一个都不能少
  window.__solo = {
    api: (p, b) => page.api(p, b),
    room: () => roomId,
    pid: () => pid,
    state: () => page.state,
    player: () => player,
    page,
    es: () => page.es,
    showToast: (text, tone) => toast.showToast(text, { els, tone })
  };

  // 曲库配置：先问服务端，问完再试着重连回房；重连不上才画建房页
  dav.load()
    .then(() => page.tryRejoin(urlRoom))
    .then((ok) => {
      if (ok) return;
      gate.openGate();
      if (!urlRoom) playlistUI.refresh();
      if (urlExpired) gate.gateErr('身份失效了，请重新进房间');
      if (urlLeft) gate.gateErr(leftMessage(urlLeft));
    });
}

/* ================= 拍卖页（bid.html） ================= */
/* 装配顺序与单排页一样：共用小件 → page → gate / extra → song → chorus → arena
 * → bindEvents(...) → player.bind() → startTick() → davEnvReady 链。
 * 拍卖页多出来的那几件（选队 / 拍卖 / 选起点 / 两队比分 / 重播时序）走 extra 与 gate，
 * 共享模块里依旧不许出现 if (mode === 'bid')。
 */
export function bootBid({ createPlayer, attachClaimInput } = {}) {
  if (typeof createPlayer !== 'function') {
    throw new Error('bootBid: 页面要把 createPlayer 递进来（js/player.js 在禁改区，js/room-page/** 不依赖它）');
  }
  if (typeof attachClaimInput !== 'function') {
    throw new Error('bootBid: 页面要把 attachClaimInput 递进来（attachStartInput 的真身在 js/player.js）');
  }
  const audio = $('#audio');
  const els = collectBidEls();

  // 按钮提示（GTS-39）：先装上，后面渲染时改说明（setTip）才有地方可写
  installTips();

  // 主题（ADR-0024）：把主题钮接上（首帧颜色在 <head> 的内联脚本里已经定好，
  // 这里只负责钮上的图标和点一下换一套）
  installTheme();

  // 页脚版本号 + 更新记录（ADR-0027）：房间页不弹窗（正在做的事不打断），只在版本号右上角挂颗 ✨（纯装饰）
  installReleaseUI({ chip: els.roomVer, badge: els.roomVerBadge, repoLink: els.verGh, version: APP_VERSION, prompt: 'badge' });

  // —— 共用小件（真身是工厂，游标住在各自的实例闭包里，顶层依旧零副作用）——
  const toast = createToast();
  const countdown = createCountdown();
  const log = createLog();
  // 音效：答对「叮」、猜错、准备/取消、倒计时嘀嗒（都是 WebAudio 现合成的，没有素材文件）
  const sfx = createSfx();

  // —— 顶层声明 ——
  let roomId = null, pid = null, mySide = 'red';
  let player = null;         // 唱机：页面级单例，装配末尾才赋值
  let myRematchVote = '';    // 结算页的表态：again / quit
  let claimInput = null;     // 选起点输入框（页面那边 attachStartInput 装的，装好 extra 之后接上）

  // 建房页：带 ?room= 进来是加入别人的房间，不带才是建房
  // ?debug=1：给自测用的房间开调试钩子（提前结束倒计时之类的），正常房间别开
  const urlRoom = new URLSearchParams(location.search).get('room');
  const urlDebug = new URLSearchParams(location.search).get('debug') === '1';
  // 凭据作废被赶回来时带这个标记（ADR-0030）：建房页上写一句「身份失效了」
  const urlExpired = new URLSearchParams(location.search).get('expired') === '1';
  // 被服务端请出房间时带这个标记（ADR-0035）：moved = 被移出房间，timeout = 30 秒没选
  const urlLeft = new URLSearchParams(location.search).get('left') || '';

  // 曲库配置：先问服务端，问完再画建房页（见 createDavEnv）
  const dav = createDavEnv(els);

  // 这三个适配闭包要递本页状态（我是谁 / 面板开着没有），所以留在这一页的装配里
  const renderChat = (s) => renderChatShared(s, { els, pid, withSide: true, toast });
  const playLogSfx = (s) => log.playLogSfx(s, { sfx, pid });
  const updateCountVeil = createCountVeilUpdater({ els, sfx, countdown });

  // 进房间：队伍以服务端给的为准（本地记的那支只是兜底）
  const enterRoom = (id, myPid, side, state, secret) => {
    mySide = side;
    ssSet(SS_SIDE, side);
    page.enterRoom(id, myPid, state, secret);
  };

  /* ---- 与房间通信：真身在 js/room-page/page.mjs（阶段 2a 建） ---- */
  const page = createRoomPage({
    mode: 'bid',
    els,
    hooks: {
      getPid: () => pid,
      getRoomId: () => roomId,
      homeHref: './bid',
      setIdentity: (id, myPid, secret) => { roomId = id; pid = myPid; ssSet(SS_ROOM, id); ssSet(SS_PID, myPid); ssSet(SS_SECRET, secret || null); },
      clearIdentity: () => { roomId = null; pid = null; },
      clearKeys: () => { ssSet(SS_ROOM, null); ssSet(SS_PID, null); ssSet(SS_SIDE, null); ssSet(SS_SECRET, null); },
      // 凭据作废（ADR-0030）：座位已经不是我的了 ⇒ 回建房页，提示重新进房
      onCredentialLost: () => {
        const back = urlRoom || roomId || '';
        location.replace(back ? `./bid?room=${back}&expired=1` : './bid?expired=1');
      },
      // 服务端把我请出去了（ADR-0035）：回建房页，写一句为什么走的
      onLeft: (reason) => {
        const back = urlRoom || roomId || '';
        location.replace(back ? `./bid?room=${back}&left=${reason || 'moved'}` : `./bid?left=${reason || 'moved'}`);
      },
      onEnterRoom: () => {
        els.create.hidden = true;
        // 人数轮询是建房页的事，进了房间就停（定时器住在 gate 实例的闭包里）
        gate.stopSideCounts();
        // 窄屏进房间：聊天框和分数榜都先收起来，把中间的操作区让出来（宽屏保持展开的侧栏）
        if (window.innerWidth < 900) { arena.showScoreBoard(false); arena.showFloatPanel(false); }
        else arena.showFloatPanel(true);
        els.mhead.hidden = false;
      },
      onEntered: (id) => {
        // 进房间先验一下曲库能不能连上（开赛按钮要等这个结果）
        setTimeout(() => arena.checkDav(true), 250);
        history.replaceState(null, '', `${location.pathname}?room=${id}`);
      },
      onRejoin: (r, room) => {
        const st0 = r.state;
        // 队伍以服务端为准，其次看上次记下的那支队
        let side = ssGet(SS_SIDE) || 'red';
        for (const t of ['red', 'blue']) {
          if ((st0.sides[t].members || []).some((m) => m.id === r.pid)) { side = t; break; }
        }
        enterRoom(r.roomId || room, r.pid, side, st0, r.secret);
      },
      onQuitGone: () => {
        ssSet(SS_ROOM, ''); ssSet(SS_PID, ''); ssSet(SS_SIDE, ''); ssSet(SS_SECRET, '');
        location.href = './bid';
      },
      onStream: (es) => { window.__es = es; },
      onStreamError: (es) => { console.log('[es] error readyState=' + es.readyState, pid, roomId); },
      getMyRematchVote: () => myRematchVote,
      isInRoom: (s) => [...s.sides.red.members, ...s.sides.blue.members].some((m) => m.id === pid),
      onPhaseExtra: (s) => extra.onPhaseExtra(s),
      updateCountVeil,
      tickExtra: (args) => arena.tickExtra(args),
      renderHeader: (s) => arena.renderHeader(s),
      renderScoreBoard: (s) => arena.renderScoreBoard(s),
      renderChat,
      playLogSfx,
      renderLobby: (s) => arena.renderLobby(s),
      renderArena: (s) => arena.renderArena(s),
      renderSettle: (s) => arena.renderSettle(s),
      syncPlayback: (s, prev) => { songRuntime.syncPlayback(s, prev); if (media) media.sync(s); },
      maybeReplayTogether: (s) => arena.maybeReplayTogether(s),
    }
  });

  /* ---- 建房 / 选队 UI：真身在 js/room-page/gate.mjs（阶段 2d 抽出来的） ----
   * 「选中的队伍」「连点只进一次」「两队人数轮询」这些游标都住在 gate 实例的闭包里，
   * 绝不落成模块级变量 —— 两个文档同时开着也不会串状态。
   */
  // 歌单（ADR-0049）：建房页先在服务端曲库上开一个会话拿歌单列表；选中的 id 随建房请求带上
  const playlistUI = createPlaylistsUI({
    els,
    ensureSid: async () => {
      const cfg = dav.isConfigured() ? null : {
        url: (els.davUrl.value || '').trim() || dav.env.url || '',
        user: (els.davUser.value || '').trim() || dav.env.user || '',
        pass: els.davPass.value || ''
      };
      if (!dav.isConfigured()) {
        if (!cfg.url || (!dav.env.hasUser && !cfg.user) || (!dav.env.hasPass && !cfg.pass)) return '';
      }
      const r = await fetch('/api/playlists/connect', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dav: cfg })
      });
      const data = await r.json().catch(() => ({}));
      return data.ok ? data.sid : '';
    },
    getClientId: clientId,
  });
  playlistUI.bind();
  // 没配环境变量时曲库是页面里填的：填完一项再拉一次歌单
  for (const k of ['davUrl', 'davUser', 'davPass']) {
    els[k]?.addEventListener('change', () => { if (!urlRoom && !dav.isConfigured()) playlistUI.refresh({ silent: true }); });
  }

  const gate = createBidGate({
    els,
    api: page.api,
    enterRoom,
    getPid: () => pid,
    urlRoom,
    urlDebug,
    getDavEnv: () => dav.env,
    isDavConfigured: dav.isConfigured,
    getPlaylistId: () => playlistUI.selectedId(),
  });

  /* ---- 拍卖页独有的那几件（重播时序 / 两队比分 / 大厅队框 / 选起点 / 报时长）----
   * 真身在 js/room-page/extra.mjs（阶段 2d 抽出来的）。
   * 重播游标、歌长、选起点秒数这些状态都住在 extra 实例的闭包里（extra.state.*），
   * 绝不落成模块级变量 —— 两个文档同时开着也不会串状态。
   */
  const extra = createBidExtra({
    els,
    api: page.api,
    setStatus: page.setStatus,
    getPlayer: () => player,
    getState: () => page.state,
    getRoomId: () => roomId,
    getPid: () => pid,
    getMySide: () => mySide,
    setMySide: (t) => { mySide = t; },
    getClaimInput: () => claimInput,
    isSongLoaded: (songId) => songRuntime.roomAudio.isLoaded(songId),
  });

  // 选起点：和单排模式的「起始时间」框完全一样 —— 点一下显示 4 位数字并全选，
  // 输入（不足 4 位前面补 0），回车或点输入框外面确认，确认后显示成 01:23。
  // 秒数与歌长住在 extra 实例的闭包里（extra.state.*），页面那边只经它读写。
  // attachStartInput 的实现住在 js/player.js —— 它自己注册 focus/click/input/blur/keydown，
  // 属于「被调用的 API」而不是页面内联的注册点，所以那一小段按 2d 审校的决定留在页面里
  // （js/room-page/** 不依赖 js/player.js）：页面递进来的工厂负责装它，这里只负责接上。
  claimInput = attachClaimInput(els, extra);

  /* ---- 歌曲 / 副歌运行时：真身在 song.mjs 与 chorus.mjs（阶段 2b 抽出来的） ----
   * 拍卖页不一样的地方从 hooks 递进去 —— 共享模块里不许出现 if (mode === 'bid')。
   */
  let chorusRuntime = null;
  // 系统媒体控制（锁屏 / 控制中心）那套也一样：装配末尾才赋值（player 那时才有）
  let media = null;
  const songRuntime = createSongRuntime({
    mode: 'bid',
    els,
    hooks: {
      getPlayer: () => player,
      getRoomId: () => roomId,
      getState: () => page.state,
      api: page.api,
      setStatus: page.setStatus,
      waitCanPlay: (ms) => waitCanPlayShared(audio, ms),
      getChorus: () => chorusRuntime,
      // 提示条（右下角横条）：「这一段没取到」就靠它说一声（ADR-0002）
      toast,
      // —— 拍卖页自己的那点差异 ——
      // 拍卖 / 选起点 / 猜歌三个阶段都算「歌还没亮出来」
      playbackKey: (s) => (s.phase === 'chorus' ? `${s.songId}|chorus` : `${s.songId}|${s.startAt}|${s.dur}`),
      // 拍卖页没有「同一首歌换一段」这回事：每次都重新取歌
      isSameSong: () => false,
      guessPhases: ['bidding', 'claiming', 'guessing'],
      preloadPhases: ['bidding', 'claiming'],
      clearPhases: ['bidding', 'claiming'],
      stopPlaybackOnClear: () => true,
      resetRoomAudioOnClear: () => false,
      clearOncePerSong: () => false,
      // 换歌了：时长 / 选起点重新读（状态住在 extra 实例的闭包里）
      onNewSong: () => { extra.state.roomDuration = 0; extra.state.claimSec = 0; },
      // 服务端时钟和本机时钟差多少（各端按同一个时刻一起开播）
      // 两端时钟差在快照到达时量一次就固定住（ADR-0008）：现算会算出「真实时差 − 快照年龄」
      serverSkew: (s) => clockSkewOf(s),
      startAtMs: (s, skew) => (isNum(s.guessStartAt) && s.guessStartAt - skew > Date.now() ? s.guessStartAt - skew : 0),
      // 「正在取歌…」只在真的还没开始取的时候写
      onLoadStart: (s, ra) => {
        if (!(ra.currentId() === (s.songId || '') && ra.failedWhy)) page.setStatus('正在取歌…');
      },
      onAfterPreload: (s) => {
        page.setStatus(`正在播放：${fmtTime(s.startAt || 0)} → ${fmtTime((s.startAt || 0) + (s.dur || 1))}`);
      },
      // 加载这段时间里（或者刚好在这之前）有人点了重播：以重播那一次为准
      onBeforePlay: (s) => {
        const st = extra.state;
        if (st.pendingReplay && extra.flushPendingReplay()) return true;
        if (st.lastReplay && st.lastReplay.songId === (s.songId || '') && Date.now() - st.lastReplayAppliedAt < 8000) {
          player.playSegmentAt(st.lastReplay.start, st.lastReplay.len, '重播这一段', { atMs: Date.now() + 150 });
          return true;
        }
        return false;
      },
    },
  });

  chorusRuntime = createChorusRuntime({
    mode: 'bid',
    els,
    hooks: {
      getPlayer: () => player,
      getAudio: () => audio,
      getState: () => page.state,
      api: page.api,
      setStatus: page.setStatus,
      isChorusPaused: () => chorusPaused,
      setChorusPaused: (v) => { chorusPaused = !!v; },
      isSettleStopped: () => settleStopped,
      setSettleStopped: (v) => { settleStopped = v; },
      settledIsChorus: () => false,
    },
    song: songRuntime,
  });

  /* ---- 系统媒体控制（锁屏 / 控制中心 / 耳机按键）：只有副歌阶段有反应（ADR-0021）----
   * 房间页跟单机页共用 js/player.js，也就共用播放器那套 mediaSession 动作 ——
   * 那套在单机页是对的（暂停＝停掉这一段、下一首＝抽下一首），在房间里全错位
   *（暂停会把副歌收掉、下一首会去碰房间里没有的 els.next）。所以这里递一套自己的：
   * 暂停 / 继续 = 页面上那颗「暂停副歌」按钮的同一个显式状态；下一首 = 那颗「进入下一首」。
   */
  media = createMediaSession({
    getState: () => page.state,
    getPid: () => pid,
    getRoomId: () => roomId,
    api: page.api,
    chorus: {
      isPaused: () => chorusRuntime.isPaused(),
      pause: () => chorusRuntime.pauseChorus(),
      resume: () => chorusRuntime.resumeChorus(),
    },
    // 拍卖页的「房里的人」是两支队伍合起来（members.mjs 认这个差别）
    hooks: {},
    setActions: (t) => player.setMediaActions(t),
  });

  // 副歌里的「暂停 / 继续」：只作用在本机（各人想停就停，互不影响）
  let chorusPaused = false;
  // 在结算里点了「再来一局」/「离开房间」：副歌不再响，看门狗也别把它拉起来
  let settleStopped = false;

  /* ---- 竞技面板：真身在 js/room-page/arena.mjs（阶段 2c 抽出来的） ----
   * 顶栏 / 大厅 / 猜歌条 / 副歌 / 结算 / 成员列表 / 曲库状态 / 分数榜 / 浮动面板
   * 这一面渲染两页原本各抄了一份，现在真身只有一份；两页的差别一律从 hooks 递进去
   * （共享模块里不许写 if (mode === 'bid')）。
   */
  const arena = createArena({
    mode: 'bid',
    els,
    hooks: {
      getRoomId: () => roomId,
      getPid: () => pid,
      getPlayer: () => player,
      getState: () => page.state,
      api: page.api,
      setStatus: page.setStatus,
      applyState: page.applyState,
      getSfx: () => sfx,
      // 提示条 / 本地状态行：页面自己的那一份实例（阶段 2d：游标不再落成模块级）
      toast,
      // page.backToLobby 是布尔属性：arena 要的是「现在是不是在等大家表态」
      isBackToLobby: () => page.backToLobby,
      renderChat,
      updateCountVeil,
      // 我在哪队：以服务端为准（骨架和竞技面板各会叫一次，幂等）
      onPhaseExtra: extra.onPhaseExtra,
      // 拍卖页每一拍（250ms）多出来的两件：重播锁 + 选起点弹窗里的倒计时
      onTickExtra: ({ state: s, left, now }) => {
        // 重播锁：这一段还在放（外加 2 秒）时，同队的人都点不了「重播这一段」
        if (s.replaySide && mySide && s.replaySide === mySide && (s.replayLockUntil || 0) > now) {
          const wait = Math.ceil((s.replayLockUntil - now) / 1000);
          els.btnReplay.disabled = true;
          setTip(els.btnReplay, `这一段还在放，${wait} 秒后才能再重播`);
        } else if (els.btnReplay.disabled) {
          els.btnReplay.disabled = false;
          setTip(els.btnReplay, '再听一遍这一段');
        }
        // 选起点弹窗里的 30 秒倒计时
        if (s.phase === 'claiming' && !els.claimModal.hidden) {
          els.claimCount.textContent = `还剩 ${left} 秒`;
        }
      },
      // 拍卖页独有的那几件
      bidOnly: {
        renderScores: extra.renderSideScores,
        renderLobby: extra.renderSideLobby,
        maybeReplayTogether: extra.sideMaybeReplayTogether,
      },
      view: createBidView({
        els, pid: () => pid, mySide: () => mySide,
        randomStart: extra.randomStart, syncClaimButtons: extra.syncClaimButtons,
      }),
    },
    song: songRuntime,
    chorus: chorusRuntime,
  });

  /* ---- 事件接线：真身在 js/room-page/wiring.mjs（阶段 2e 前半抽出来的） ----
   * 两页的差别一律从 hooks / view 递进去（共享模块里不许写 if (mode === 'bid')）。
   */
  const wiringHooks = createWiringHooks({
    els, page, arena, chorus: chorusRuntime, toast, sfx, renderChat,
    getRoomId: () => roomId,
    getPid: () => pid,
    getPlayer: () => player,
    setSettleStopped: (v) => { settleStopped = v; },
    getSecret: () => ssGet(SS_SECRET) || '',
  });
  bindEvents({
    els,
    page,
    hooks: wiringHooks,
    view: createBidWiringView({
      els,
      hooks: wiringHooks,
      createRoom: gate.createRoom,
      pickSide: gate.pickSide,
      getMySide: () => mySide,
      getClaimSec: () => extra.state.claimSec,
      randomStart: extra.randomStart,
    }),
  });

  /* ================= 启动 ================= */
  // 唱机：页面级单例，装配到这里才赋值（各模块只经 hooks.getPlayer() 取）
  player = createRoomPlayer(createPlayer, { els, audio });
  // 立刻把播放器自带的那套系统媒体控制换成房间页那套
  // （自带那套是单机页的：按「下一首」会去碰 els.next —— 房间里没有那个元素，会抛）
  media.install();
  page.startTick();

  // 给自测脚本留个入口（模块里的函数不是全局的，外部调不到）—— 键名一个都不能少
  window.__bid = {
    api: (p, b) => page.api(p, b),
    room: () => roomId,
    pid: () => pid,
    side: () => mySide,
    state: () => page.state,
    player: () => player,
    page,
    es: () => page.es
  };

  // 曲库配置：先问服务端，问完再试着重连回房；重连不上才画建房页
  dav.load()
    .then(() => page.tryRejoin(urlRoom))
    .then((ok) => {
      if (ok) return;
      gate.openGate();
      if (!urlRoom) playlistUI.refresh();
      if (urlExpired) gate.gateErr('身份失效了，请重新进房间');
      if (urlLeft) gate.gateErr(leftMessage(urlLeft));
      if (urlRoom) {
        const savedName = lsGet(LS_NAME) || '';
        els.nameInput.value = savedName;
      }
    });
}
