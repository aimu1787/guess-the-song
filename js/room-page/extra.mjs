/* 两页各自的「差异函数」（阶段 2d 新增）：拍卖页独有的那几件（重播时序 / 两队比分 /
 * 大厅里的队框 / 选起点 / 报时长）+ 单排页那个「所有人」队伍。
 *
 * 这些函数原来留在两个页面的内联脚本里（拍卖页 108 行 / solo 3 行），这一份把真身收进来，
 * 页面那边只剩同名薄包装（sideMaybeReplayTogether / flushPendingReplay / onPhaseExtra /
 * renderSideScores / renderSideLobby / syncClaimButtons / reportRoomDuration /
 * fetchRoomDuration / randomStart / soloSide），调用点一行不改。
 *
 * 拍卖页的重播时序（live 判断 / pendingReplay 补播 / 8 秒窗口）**不跟单排页统一**：
 * 它原样搬过来（SPEC 风险④）。
 *
 * 状态（重播游标 / 选起点秒数 / 歌长）由 createBidExtra() 的**实例闭包**持有，
 * 页面那边经 extra.state 读写（不再有模块级 let，也不再散在页面里）。
 *
 * 顶层零副作用：模块只导出纯函数与工厂，不碰 document / window / localStorage。
 * `node -e "import('./js/room-page/extra.mjs')"` 只加载代码，不动页面。
 */
import { isNum, fmtTime } from '../util.js';
import { clockSkewOf } from './clock.mjs';
import { ssSet, SS_SIDE } from './storage.mjs';

/* 单排页那个「所有人」队伍（纯函数：谁都在这一队里） */
export function soloSide(s) {
  return (s && s.sides && s.sides.solo) || { name: '所有人', members: [], captain: null };
}

/* 拍卖页独有的那几件（真身）。页面那边：function randomStart() { return extra.randomStart(); } …… */
export function createBidExtra({
  els,
  api,
  setStatus = () => {},
  getPlayer = () => null,      // player 是页面级单例（末尾才赋值）：只能经这个口子取
  getState = () => null,       // 当前快照（page.state）
  getRoomId = () => '',
  getPid = () => '',
  getMySide = () => 'red',      // 我在哪队（页面那边持有：顶栏 / 大厅 / 结算都要用）
  setMySide = () => {},
  getClaimInput = () => null,  // 选起点的那个输入框（页面那边 attachStartInput 装的）
  isSongLoaded = () => false,  // 这首歌的音频在本机加载好了没有（songRuntime.roomAudio）
} = {}) {
  // —— 这一份的游标（每个实例各持一份，绝不落成模块级 let）——
  const state = {
    lastReplaySeq: 0,        // 最近一次「大家一起重播」的序号
    replaySeen: false,       // 刚进房间时先记下已有的序号，别一上来就重播
    pendingReplay: null,     // 那会儿音频还没加载好：先记下来，加载完再补播，别悄悄漏掉
    lastReplayAppliedAt: 0,  // 本机最近一次真的按「重播」开播的时刻（用来压过还在加载中的那次普通播放）
    lastReplay: null,        // 最近一次重播的区间（{start, len, songId}）：加载好这首歌时如果刚好在重播，就照它播
    roomDuration: 0,         // 这首歌有多长（浏览器解一下码就知道）
    roomDurationFor: '',     // 上面那个长度是哪一首的
    reportedDuration: 0,     // 已经报给服务端的长度
    reportedDurationFor: '', // 报的是哪一首（同一首不重复报）
    claimSec: 0,             // 选起点：这一首从第几秒开始
  };

  // 有人喊「再听一遍」：服务端定好了一个大家一起开始的时刻，
  // 各端等到那一刻再开播，唱片机动画和进度条就对得上。
  // 这是拍卖页自己的重播时序（live 判断 / pendingReplay 补播 / 8 秒窗口），
  // **不跟单排页统一**：它从 bidOnly.maybeReplayTogether 递进竞技面板。
  function sideMaybeReplayTogether(s) {
    const r = s && s.replay;
    const seq = r && isNum(r.seq) ? r.seq : 0;
    // 服务端时钟和本机时钟差多少：跟着这份快照走（ADR-0008）——现算会算出「真实时差 − 快照年龄」
    const skew = clockSkewOf(s);
    const start = isNum(r && r.start) ? r.start : (s.startAt || 0);
    const len = isNum(r && r.len) ? r.len : (s.dur || 1);
    // 这一遍重播还在放（包括还等着一起开播的那一下）：跟着一起放
    const live = !!(r && isNum(r.at)) && Date.now() < r.at - skew + len * 1000;
    if (!state.replaySeen) {
      state.replaySeen = true;
      // 刚进房间 / 刚把这一首加载好：早就放完的那一遍不要补播；还在放的这一遍要跟着放
      // （还在放的时候不能先推进 lastReplaySeq，否则 pendingReplay 会被当成旧的丢掉）
      if (!(seq > 0 && live)) { state.lastReplaySeq = seq; return; }
    } else if (!(seq > 0) || seq === state.lastReplaySeq) {
      return;
    }
    if (s.phase !== 'guessing') return;
    // 歌曲对象有了、但播放按钮还灰着（音频正在缓冲 / 页面还在收歌）：
    // 这时候 playSegment 会闷声返回，状态行一个字都不写，所以也算「还没准备好」
    const player = getPlayer();
    if (!player || !player.song || (player.els && player.els.play && player.els.play.disabled)) {
      // 这一首的音频还没加载好：记下来，等 loadRoomSong 播完再补上这一遍重播
      state.pendingReplay = { seq: r.seq, at: r.at, start, len, tries: 0 };
      return;
    }
    state.lastReplaySeq = r.seq;
    state.lastReplayAppliedAt = Date.now();
    state.lastReplay = { start, len, songId: s.songId || '' };
    player.playSegmentAt(start, len, '重播这一段', { atMs: r.at - skew });
  }

  // 音频终于加载好了：把刚才漏掉的那次重播补上（已经过去太久就算了，别莫名其妙从中间炸出来）
  function flushPendingReplay() {
    const pr = state.pendingReplay;
    if (!pr) return;
    state.pendingReplay = null;
    if (!pr.seq || pr.seq <= state.lastReplaySeq) return;
    const player = getPlayer();
    if (!player || !player.song) return;
    // 还在缓冲（播放按钮还灰着）：过一会儿再试，别把这一遍弄丢
    if (player.els && player.els.play && player.els.play.disabled) {
      pr.tries = (pr.tries || 0) + 1;
      if (pr.tries > 20) return false;
      state.pendingReplay = pr;
      setTimeout(() => { if (state.pendingReplay === pr) flushPendingReplay(); }, 300);
      return false;
    }
    const st = getState();
    const skew = clockSkewOf(st);
    // 那一刻早过去了（比如切歌了、或者加载卡了很久）：就别突然从中间冒出来一段重播
    if (pr.at && Date.now() - (pr.at - skew) > 15000) return false;
    state.lastReplaySeq = pr.seq;
    state.lastReplayAppliedAt = Date.now();
    state.lastReplay = { start: pr.start, len: pr.len, songId: (st && st.songId) || '' };
    const atMs = Math.max(Date.now() + 150, (pr.at || 0) - skew);   // 错过那一刻就马上补，别等到过去的时间点
    player.playSegmentAt(pr.start, pr.len, '重播这一段', { atMs });
    return true;
  }

  // 我在哪队：以服务端为准（换过队）。
  // 这个钩子会被叫两遍（骨架一次 + 竞技面板渲染顶栏时一次）：同一份快照算两遍结果一样，幂等。
  function onPhaseExtra(s) {
    const inRed = s.sides.red.members.some((m) => m.id === getPid());
    const inBlue = s.sides.blue.members.some((m) => m.id === getPid());
    if (inRed) setMySide('red'); else if (inBlue) setMySide('blue');
    ssSet(SS_SIDE, getMySide());
  }

  // 顶栏的两队比分（拍卖页独有）
  function renderSideScores(s) {
    const mySide = getMySide();
    const foeKey = mySide === 'red' ? 'blue' : 'red';
    els.mySideName.textContent = s.sides[mySide].name;
    els.mySideScore.textContent = String((s.score && s.score[mySide]) || 0);
    els.mySideChip.className = 'sidescore ' + mySide;
    els.foeSideName.textContent = s.sides[foeKey].name;
    els.foeSideScore.textContent = String((s.score && s.score[foeKey]) || 0);
    els.foeSideChip.className = 'sidescore ' + foeKey;
  }

  // 大厅里红蓝两队的那几块（队名 / 队长标记 / 改名框 / 换队按钮，拍卖页独有）
  function renderSideLobby(s) {
    const mySide = getMySide();
    const pid = getPid();
    els.lnameRed.textContent = s.sides.red.name;
    els.lnameBlue.textContent = s.sides.blue.name;
    const isCapRed = s.sides.red.captain === pid, isCapBlue = s.sides.blue.captain === pid;
    els.lboxRed.classList.toggle('captain', isCapRed);
    els.lboxBlue.classList.toggle('captain', isCapBlue);
    // 正在改名的输入框别被状态推送覆盖掉（以前每次 SSE 推送都重写 value，改名永远发不出去）
    if (document.activeElement !== els.lrenameRed) els.lrenameRed.value = s.sides.red.name;
    if (document.activeElement !== els.lrenameBlue) els.lrenameBlue.value = s.sides.blue.name;
    // 结算里选了「再来一局」回大厅等着：房间还没真正重开（等别人表态），换队先别点
    const waitingVotes = s.phase !== 'lobby';
    els.btnSwitchSide.disabled = waitingVotes;
    els.btnSwitchSide.textContent = `换到${mySide === 'red' ? s.sides.blue.name : s.sides.red.name}`;
  }

  // 弹窗关掉了就把选起点的按钮禁掉
  function syncClaimButtons(can) {
    els.claimStart.disabled = !can;
    els.claimRandom.disabled = !can;
    els.claimGo.disabled = !can;
  }

  // 这首歌有多长（浏览器解一下码就知道），用来算随机起点
  async function reportRoomDuration(dur, s) {
    const roomId = getRoomId();
    if (!roomId || !dur) return;
    // 服务端已经有长度，但差了 2 秒以上（标签里的时长不准）：照样报上去纠正它
    if (s && Number(s.songDuration) > 0 && Math.abs(Number(s.songDuration) - dur) <= 2) return;   // 服务端已经知道这一首多长，别再发一遍
    const sid = (s && s.songId) || '';
    if (dur === state.reportedDuration && sid === state.reportedDurationFor) return;
    state.reportedDuration = dur;
    state.reportedDurationFor = sid;
    // **带上歌号**：服务端按歌号核对 —— 报的是别的歌（换歌那一刻的旧上报）就不写，
    // 免得把这一首的 `songDuration` 污染了（随机起点靠它选段）。
    try { await api(`/api/room/${roomId}/duration`, { duration: dur, song: sid }); } catch (e) { /* 忽略 */ }
  }

  async function fetchRoomDuration(s) {
    // 量歌长只量一次「每首」。以前是「一个房间只量一次」，第二首起直接返回上一首的长度、
    // 也就不再报给服务端了；而且那一次还是另开一个 <audio> 去下载整首歌，白跑一趟。
    if (!s || !s.songId) return 0;
    if (state.roomDuration && state.roomDurationFor === s.songId) return state.roomDuration;
    const player = getPlayer();
    if (player && player.song && isSongLoaded(s.songId)) {
      const known = Math.round(player.song.total || 0);
      if (known > 0) { state.roomDuration = known; state.roomDurationFor = s.songId; return known; }
    }
    return 0;
  }

  async function randomStart() {
    const st = getState();
    const total = (st && st.songDuration) || (await fetchRoomDuration(st || {}));
    const lo = 3, hi = Math.max(lo, total - 30);
    const sec = total ? Math.floor(lo + Math.random() * (hi - lo)) : 0;
    state.claimSec = sec;
    const claimInput = getClaimInput();
    if (claimInput) claimInput.show();
    if (total) setStatus(`这首歌 ${fmtTime(total)}，随机起点 ${fmtTime(sec)}`);
  }

  return { state, sideMaybeReplayTogether, flushPendingReplay, onPhaseExtra, renderSideScores,
           renderSideLobby, syncClaimButtons, reportRoomDuration, fetchRoomDuration, randomStart };
}
