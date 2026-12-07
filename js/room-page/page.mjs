/* 房间页的共享骨架（阶段 2a 建）：服务层装配 + 状态容器 + 250ms 节拍。
 *
 * 这里**只**管「一次房间快照怎么落到 DOM 上」的顺序、以及谁该在什么时候被叫一遍；
 * 渲染、歌曲/副歌、播放器、建房与选队 UI 全都还是页面自己的事，通过 hooks 传进来。
 *
 * `st` / `prev` / `backToLobby` / `tickTimer` 都是每个实例（= 每个页面）私有：
 * 阶段 1 踩过模块级游标跨文档串状态的坑，这里一律藏在 createRoomPage 的闭包里。
 *
 * 两页的差别只出现在 hooks 的默认值里（`mode`）：
 *   - 回到大厅：拍卖页只认 `done`，solo 还认 `settled`（单人局答完先结算再等副歌放完）；
 *   - 顶栏倒计时：拍卖页盯三个 deadline（叫价 / 选起点 / 猜歌），solo 只有猜歌；
 *   - 剩下的（算 mySide、quit 分支判在场、计数遮罩、各段渲染）一律走页面传进来的 hook。
 */
import { createNet } from './net.mjs';
import { stampClockSkew, clockSkewOf } from './clock.mjs';

// 「这一局已经重新开起来了」的相位：见到它们就说明房间不在结算里 ⇒「回大厅等」的标记该清掉。
// **'chorus' 与 'done' 不在里面**：单人局的结算就是停在副歌上（phase='chorus' + settled=true），
// 拍卖局的结算停在 'done' —— 那两段时间里标记要留着（玩家点了「再来一局」，正在大厅里等别人）。
//
// 为什么不能只认 phase='lobby'：服务端在**同一个请求**里「复位回大厅」+「立刻开播」
//（js/room/actions-play.mjs 的 ready 分支：resetForNext 之后紧接着 startGame），
// 客户端只会收到一份 phase='starting' 的快照 ⇒ 靠 'lobby' 清标记就永远清不掉
// ⇒ 页面停在大厅、歌曲已经在放（ADR-0041）。
const FRESH_ROUND_PHASES = new Set(['lobby', 'starting', 'bidding', 'claiming', 'guessing']);

export function createRoomPage({ mode = 'solo', els, hooks } = {}) {
  const h = hooks;
  let st = null;            // 最近一次房间快照
  let prev = null;          // 上一份快照（syncPlayback 靠它做差分）
  let backToLobby = false;  // 结算里选了「再来一局」：房间还停在 done，先回大厅等其他人
  let tickTimer = null;

  const isBackToLobby = h.isBackToLobby || (mode === 'bid'
    ? (s) => s.phase === 'done'
    : (s) => s.phase === 'done' || !!s.settled);
  const deadlineOf = h.deadlineOf || (mode === 'bid'
    ? (s) => (s.phase === 'bidding' ? s.bidDeadline
      : s.phase === 'claiming' ? s.claimDeadline
      : s.phase === 'guessing' ? s.guessDeadline : 0)
    : (s) => (s.phase === 'guessing' ? s.guessDeadline : 0));

  // 写状态行：猜对/猜错要上色（成功色/危险色），别的文字一律回到默认色
  function setStatus(text, cls) {
    els.status.textContent = text;
    els.status.classList.toggle('ok', cls === 'ok');
    els.status.classList.toggle('err', cls === 'err');
  }

  function applyState(s) {
    if (!s) return;
    // 两端时钟差：快照**到达时**量一次，量完就跟着这份快照走（ADR-0008）。
    // 旧的口径每次现算 ⇒ 算出的是「真实时差 − 快照年龄」⇒ 一份 20 秒前的快照偏 20 秒
    // ⇒ 换段时起播时刻被推到 20 秒后 ⇒ 那一段装好了却不出声。
    stampClockSkew(s);
    prev = st;
    st = s;
    if (h.onPhaseExtra) h.onPhaseExtra(s, prev);
    // 结算里选了「再来一局」就直接回大厅等：房间还停在 done，等大家都表完态才真正重开。
    // 刷新页面也能接上（myVote 会从快照里带回来），不用再盯着结算页。
    const rmVote = (s.rematch && s.rematch.myVote) || '';
    if (FRESH_ROUND_PHASES.has(s.phase)) backToLobby = false;
    else if (rmVote === 'again' && isBackToLobby(s)) backToLobby = true;
    const showLobby = s.phase === 'lobby' || backToLobby;
    els.lobby.hidden = !showLobby;
    els.arena.hidden = showLobby;
    // 计数遮罩（js/room-page/countdown.mjs 的 updateCountVeil）由页面包一层传进来：
    // 它还要问「这首歌 / 下一首准备好了没」，那是播放层的事
    h.updateCountVeil(s);
    els.mhead.hidden = false;
    // 相位换了就**立刻**把顶栏倒计时清掉（理由见 clearCountdownSlot）
    if (!deadlineOf(s)) clearCountdownSlot();

    // 选了「离开房间」的人：服务器把他移出房间了，回建房页
    if (h.getMyRematchVote() === 'quit' && s.phase !== 'done' && !h.isInRoom(s)) {
      h.onQuitGone();
      return;
    }

    h.renderHeader(s);
    h.renderScoreBoard(s);
    h.renderChat(s);
    h.playLogSfx(s);
    // 播放在前、界面在后：播放器那边也会写「纠错」那颗按钮的显隐
    //（js/player.js:533「没有曲库位置就藏起来」—— 房间页的歌没有曲库位置 ⇒ 它会藏）。
    // 房间页自己的规则是「只在副歌阶段显示」（js/room-page/arena.mjs）⇒ 谁最后写谁说了算，
    // 所以界面要放在播放器后面（ADR-0039：这两处规则原本互相盖，一首歌超时没人猜对时
    // 状态冻结、再没有快照 ⇒ 按钮永远出不来）。
    h.syncPlayback(s, prev);
    if (showLobby) h.renderLobby(s);
    else h.renderArena(s);
    h.renderSettle(s);
    h.maybeReplayTogether(s);
  }

  // 顶栏那一格倒计时只在**有 deadline 的相位**里有内容
  //（拍卖：叫价 / 选起点 / 猜歌；单排：猜歌）。相位一换（猜歌提前结束进副歌：
  // 过半的人放弃 / 全员答对）就立刻清掉 —— 等 250ms 那一拍来清的话，
  // 中间这四分之一秒里顶栏还挂着旧数字，看着就像「倒计时没归 0 就跳到副歌页面了」（GTS-1）。
  function clearCountdownSlot() {
    els.countdown.textContent = '';
    els.countdown.classList.remove('urgent');
  }

  // 手上这份快照重新落一遍 DOM（结算里点了「再来一局」这种自己改本地状态的时候用）
  function refresh() {
    if (st) applyState(st);
  }

  function startTick() {
    if (tickTimer) return;
    tickTimer = setInterval(() => {
      if (!st) return;
      const s = st;
      // 「现在」一律用**服务端口径**（P9）：dl 是服务端给的 deadline（服务端时钟），
      // 拿本机时间直接减 ⇒ 差一个两端时差 —— 客户端时钟慢 3 秒，倒计时就一直多 3 秒
      //（线上实测：切副歌那一刻顶栏写着 00:03，2026-12-03 的 GTS-1）。
      // 改这一处，tickExtra 里拿服务端时刻比的重播锁（s.replayLockUntil）也跟着对上了。
      const now = Date.now() + clockSkewOf(s);
      const dl = deadlineOf(s);
      // 开播那一刻才真正开始计时（换歌留的那 1 秒空白不算进倒计时里）
      const round = s.phase === 'guessing' && s.guessStartAt ? Math.round((dl - s.guessStartAt) / 1000) : 0;
      const left = dl ? Math.max(0, Math.min(round || Infinity, Math.ceil((dl - now) / 1000))) : 0;
      // 页面自己的每一拍：计数遮罩、段徽标、副歌看门狗、重播锁……全在 tickExtra 里
      h.tickExtra({ state: s, left, now });
      if (!dl) { clearCountdownSlot(); return; }
      const mm = String(Math.floor(left / 60)).padStart(2, '0');
      const ss = String(left % 60).padStart(2, '0');
      els.countdown.textContent = `${mm}:${ss}`;
      els.countdown.classList.toggle('urgent', left <= 10);
    }, 250);
  }

  function stopTick() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  const net = createNet({
    getPid: () => h.getPid(),
    getRoomId: () => h.getRoomId(),
    onStatus: (text, cls) => setStatus(text, cls),
    refetchState: (s) => applyState(s),
    onGone: () => { location.href = h.homeHref; },
    hooks: {
      setIdentity: (id, myPid, secret) => h.setIdentity(id, myPid, secret),
      onEnterRoom: (id) => h.onEnterRoom(id),
      onEntered: (id) => h.onEntered(id),
      onRejoin: (r, room) => h.onRejoin(r, room),
      clearKeys: () => h.clearKeys(),
      clearIdentity: () => h.clearIdentity(),
      // 凭据作废（ADR-0030）：服务端说「这个座位已经不是你的了」⇒ 页面决定去哪儿
      onCredentialLost: () => { if (h.onCredentialLost) h.onCredentialLost(); },
      // 服务端说「你被移出房间了」（ADR-0035）：同样是页面决定去哪儿 ——
      // 少了这一条，被移出的人只丢了身份，还杵在结算页上不知道发生了什么。
      onLeft: (reason) => { if (h.onLeft) h.onLeft(reason); },
      // 离开按钮的禁用/报错两页写法一模一样，就搁这儿
      onLeaveStart: () => { els.btnLeave.disabled = true; },
      onLeaveFail: (r) => { els.btnLeave.disabled = false; setStatus(r.error || '离开失败'); },
      onStream: (es) => { if (h.onStream) h.onStream(es); },
      onStreamError: (es) => { if (h.onStreamError) h.onStreamError(es); }
    }
  });

  return {
    get state() { return st; },
    get prev() { return prev; },
    get backToLobby() { return backToLobby; },
    setBackToLobby(v) { backToLobby = v; },
    get es() { return net.es(); },
    api: (path, body, method) => net.api(path, body, method),
    connect: () => net.connect(),
    checkRoomGone: () => net.checkRoomGone(),
    enterRoom: (id, myPid, state, secret) => net.enterRoom(id, myPid, state, secret),
    leaveRoom: () => net.leaveRoom(),
    tryRejoin: (urlRoom) => net.tryRejoin(urlRoom),
    close: () => net.close(),
    setStatus,
    applyState,
    refresh,
    startTick,
    stopTick
  };
}
