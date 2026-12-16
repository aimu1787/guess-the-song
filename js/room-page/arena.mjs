/* 竞技面板（阶段 2c 新增）：两页的「顶栏 / 大厅 / 猜歌条 / 副歌 / 结算 /
 * 成员列表 / 曲库状态 / 浮动面板 / 分数榜 / 猜歌提交」这一面渲染收在这里。
 *
 * 两页原来把这些函数一字不差地抄了两份（结算、成员列表、曲库状态、浮动面板、
 * 分数榜那几行几乎逐字相同），这一份把真身收成一份，页面那边只剩同名薄包装：
 * 调用点一行不改。
 *
 * 两页的差别只从 hooks 递进来 —— 共享模块里**不许**出现 if (mode === 'bid')：
 *   - 通用件：getRoomId / getPid / getPlayer / getState / api / setStatus /
 *     applyState / getSfx / isBackToLobby / renderChat / updateCountVeil；
 *   - soloSideOf(state)   单排页：那个「所有人」队伍（单排页才提供，靠它区分
 *                         「一支队伍」和「两支队伍」）；
 *   - mySide()            拍卖页：我在哪支队伍；
 *   - onPhaseExtra(state) 拍卖页：每次快照到达后的额外处理（先定下我在哪队）；
 *   - onTickExtra({state,left,now}) 拍卖页：每一拍（250ms）的额外处理
 *                         （重播锁 / 选起点弹窗的倒计时）；
 *   - bidOnly({...})      拍卖页独有的那几件（重播时序 / 两队比分 / 大厅里的队框 …）；
 *   - view({...})          两页各出一套的面板内容（见 createSoloView / createBidView）。
 *
 * 拍卖页的重播时序（live 判断 / pendingReplay 补播 / 8 秒窗口 / lastReplay）
 * 与单排页不是一回事，那一份由拍卖页自己递进来（bidOnly.maybeReplayTogether），
 * **不许**在这里跟单排页统一。
 *
 * 顶层零副作用：定时器、分数榜开合、重播序号这些游标都在 createArena(...) 的
 * 实例闭包里（阶段 1 踩过模块级游标跨文档串状态的坑）。
 * `node -e "import('./js/room-page/arena.mjs')"` 只加载代码，不动页面。
 */
import { escapeHtml, createDom } from './dom.mjs';
import { createGuessHistory } from './guess-history.mjs';
import { renderScoreBoard as renderScoreBoardShared, applyScoreBoard as applyScoreBoardShared,
         showScoreBoard as showScoreBoardShared } from './scoreboard.mjs';
import { fmtTime, decadeOf } from '../util.js';
import { clockSkewOf } from './clock.mjs';
// 分档计分（ADR-0014）：分档表与服务端算分用的是同一份定义（js/score-ladder.mjs），
// 页面只负责画出来，不自己另写一套分数规则。
import { ladderOf, ladderText } from '../score-ladder.mjs';
import { SOLO_TEMPOS } from '../room-protocol.mjs';
import { setTip } from '../tips.mjs';
// 房里的人 / 「进入下一首」的判据：抽成共享模块是因为系统媒体控制（锁屏）
// 上的「下一首」键看的是同一份口径（ADR-0021）
import { roomMembers as sharedRoomMembers, onlineOnly } from './members.mjs';
import { readyInfo } from './ready-action.mjs';
import { MASK_HINT } from './toast.mjs';

// 两页合起来的相位表（各页只会出现自己那几个相位；拍卖页「选起点」那句另写）
const PHASE_NAMES = {
  lobby: '大厅', starting: '准备中', bidding: '拍卖', claiming: '选起点',
  guessing: '猜歌', chorus: '副歌', done: '结束',
};

export function createArena({ mode = 'solo', els, hooks = {}, song = null, chorus = null } = {}) {
  const h = hooks;
  // mode 只跟 createRoomPage / createSongRuntime 保持签名对称：这里**不给它开
  // if (mode === 'bid') 的后门**，两页的差异一律从 hooks 递进来（见文件头的说明）。
  void mode;

  const view = h.view || {};
  const bidOnly = h.bidOnly || {};

  // —— 这一份的游标（每个实例各持一份，绝不落成模块级 let）——
  let davRetryTimer = null;   // 曲库没连上时的重试定时器
  let scoreOpen = window.innerWidth >= 900;   // 分数榜是不是展开着
  let scoreInRoom = false;     // 当前快照里我在不在房间里（分数榜据此决定显不显示）
  let replaySeen = false;      // 刚进房间时先记下已有的重播序号，别一上来就重播
  let lastReplaySeq = 0;       // 最近一次「重播」的序号

  // —— 这两个也是实例级的（阶段 2d：SPEC 风险①的模块级游标改成 createXxx()）——
  // 猜歌输入框的聚焦游标、提示条/本地状态行：页面把自己的实例递进来（hooks.toast）。
  // 阶段 2e 起**必传**：以前是 `h.toast || createToast()` 静默回落，漏传就会多出一个
  // 没人看见的空提示条（页面那份状态行和这个不是同一个实例），接线一搬家更难看，
  // 所以改成显式报错 —— 漏传当场炸，别等到界面上出现「空洞」才发现。
  const dom = createDom();
  // 猜歌输入历史（↑ / ↓ 翻这一首这一轮提交过的猜测）：只在本机内存里，不上报服务端。
  // 跟聚焦游标一样是**实例级**的 —— 每个页面实例各持一份（SPEC 不变量④）。
  const guessHistory = createGuessHistory();
  const toast = h.toast;
  if (!toast) {
    throw new Error('createArena: hooks.toast 必传（提示条/本地状态行只能有一个实例）');
  }

  const roomId = () => (h.getRoomId ? h.getRoomId() : '');
  const pid = () => (h.getPid ? h.getPid() : '');
  const player = () => (h.getPlayer ? h.getPlayer() : null);
  const state = () => (h.getState ? h.getState() : null);
  const backToLobby = () => !!(h.isBackToLobby && h.isBackToLobby());
  const soloSideOf = (s) => (h.soloSideOf ? h.soloSideOf(s) : { name: '所有人', members: [] });

  // 房里的人：单排页是那个「所有人」队伍，拍卖页是两支队伍合起来
  // （真身在 members.mjs —— 系统媒体控制（锁屏）看的是同一份口径，ADR-0021）
  const roomMembers = (s) => sharedRoomMembers(s, h);

  /* ================= 顶栏 ================= */
  function renderHeader(s) {
    // 拍卖页「我在哪队」以服务端为准：渲染之前先把它定下来
    if (h.onPhaseExtra) h.onPhaseExtra(s);
    // 顶栏左侧只放「第 N/M 首」——玩家名和分数在左下角的分数榜里
    // 练习模式没有首数上限 ⇒ 只写「第 N 首」（ADR-0015）
    const practice = !!s.practice;
    const total = s.totalSongs || 0;
    const idx = practice ? (s.songIndex || 0) + 1 : Math.min(total, (s.songIndex || 0) + 1);
    els.songProgress.textContent = practice ? `第 ${idx} 首` : (total ? `${idx}/${total}` : '—');
    const custom = view.phaseText ? view.phaseText(s) : null;
    els.phase.textContent = custom || PHASE_NAMES[s.phase] || s.phase;
    els.phase.className = 'phase ph-' + s.phase;   // ph- 前缀：别撞上大厅卡片的 .lobby 样式
    // 两队比分只有拍卖页有
    if (bidOnly.renderScores) bidOnly.renderScores(s);
  }

  /* ================= 大厅 ================= */
  function renderLobby(s) {
    // 拍卖页的大厅多两块（队名 / 队长标记 / 改名框 / 换队按钮）
    if (bidOnly.renderLobby) bidOnly.renderLobby(s);
    // 成员列表：单排页一份，拍卖页红蓝各一份
    const sides = view.lobbySides ? view.lobbySides(s) : [];
    for (const t of sides) {
      if (t.el) t.el.innerHTML = memberListHTML(t.members);
    }
    const members = roomMembers(s);
    const iAmReady = members.some((m) => m.id === pid() && m.ready);
    // 人数只算在线的（ADR-0033）：掉线的人不进分母（已离场的已经不在成员表里了）
    const online = onlineOnly(members);
    const readyNum = online.filter((m) => m.ready).length;
    const allNum = online.length;
    // 结算阶段（房间还没重开）：本局玩家（选了「再来一局」的人）能点「准备」，
    // 其他人还在结算页等着表态（ADR-0035）
    const rm = s.rematch || { again: 0, quit: 0 };
    const inNext = rm.myVote === 'again';      // 我选了「再来一局」＝ 我在下一局里
    const waitingVotes = s.phase !== 'lobby';
    // 表了态回到大厅以后，就是普通大厅：键还是「准备」，话也是普通大厅那套
    //   （不另起一套「你选了再来一局…」的说法 —— 那种话像还有别的步骤，其实没有，ADR-0035）
    els.btnReady.textContent = waitingVotes && !inNext
      ? '等其他人表态'
      : (s.startingUp ? '马上开始…' : (iAmReady ? '已准备 ✓' : '准备'));
    // 正在开局（ADR-0047）：曲库在验、歌在抽 ⇒ 这不到一秒里取消准备会被服务端拒
    // ⇒ 按钮先按下去，别让人点了挨一句「正在开局」。
    els.btnReady.disabled = (waitingVotes && !inNext) || !!s.startingUp;
    setTip(els.btnReady, waitingVotes && !inNext
      ? '房间还在结算页，等本局的人都表态完'
      : (s.startingUp ? '正在开局，等一下就好' : (view.lobbyReadyTitle ? view.lobbyReadyTitle(s, { iAmReady }) : '')));
    // 人不够（一个人 / 一队没人）：点了准备也只是等
    const blocker = view.lobbyBlocker ? view.lobbyBlocker(s, { allNum, readyNum }) : null;
    els.readyLine.textContent = blocker || `已准备 ${readyNum}/${allNum} 人${readyNum >= allNum ? ' —— 马上开始' : '，大家都点「准备」就开始'}`;
    els.readyLine.classList.toggle('on', readyNum > 0);
    // 歌曲数和每首播放时长只在建房时设定，房里谁都不能改，大家看的都是同一行字
    const countLine = view.lobbySongCount ? view.lobbySongCount(s) : '';
    els.songCountView.textContent = countLine + (s.playlistName ? ` · 歌单「${s.playlistName}」` : '');
    renderDavState(s.dav || { status: 'unknown', count: 0, error: '' });
  }

  /* ================= 成员列表 ================= */
  // 成员条目两页长得一样（在线小圆点 / 名字 / 「房主」或「队长」标记 / 「已准备」）
  function memberListHTML(list) {
    const ms = list || [];
    if (!ms.length) return '<li style="opacity:.5">还没有人</li>';
    const tag = view.leaderTag ? view.leaderTag : () => '';
    return ms.map((m) => `
    <li class="${m.id === pid() ? 'me' : ''}">
      <span class="tagon ${m.online ? '' : 'off'}" title="${m.online ? '在线' : '掉线了'}"></span>
      <span>${escapeHtml(m.name)}</span>
      ${tag(m)}
      ${m.ready ? '<span class="rdy">已准备</span>' : ''}
    </li>`).join('');
  }

  // sideKey 为空 = 单排页那个「所有人」队伍；拍卖页传 'red' / 'blue'
  function memberHTML(s, sideKey) {
    const t = sideKey ? ((s.sides && s.sides[sideKey]) || {}) : soloSideOf(s);
    return memberListHTML(t.members);
  }

  /* ================= 曲库状态 ================= */
  // 曲库连接状况：开赛前必须真的连得上
  function renderDavState(dav) {
    const d = dav || { status: 'unknown', count: 0, error: '' };
    const text = {
      ok: `曲库：已连接 · ${d.count} 首 ✓`,
      empty: `曲库：连上了，但是空的（${d.error || '曲库里还没有歌'}）`,
      error: `曲库：连不上（${d.error || '未知原因'}）`,
      unknown: '曲库：还没检查',
    }[d.status] || '曲库：还没检查';
    els.davState.textContent = text;
    els.davState.className = 'dav-state' + (d.status === 'ok' ? ' ok' : (d.status === 'unknown' ? '' : ' bad'));
  }

  async function checkDav(silent) {
    const rid = roomId();
    if (!rid) return null;
    els.davState.textContent = '曲库：检查中…';
    const r = await h.api(`/api/room/${rid}/check`, {});
    if (r && r.state) h.applyState(r.state);
    else if (r && r.dav) renderDavState(r.dav);
    if (!silent && r && !r.ok && r.dav) els.lobbyErr.textContent = r.dav.error || '曲库连不上';
    // 没连上就自己隔几秒再试一次（页面上没有「检查曲库」按钮了）
    scheduleDavRetry(!!(r && r.ok));
    return r;
  }

  // 曲库没连上时自动重试
  function scheduleDavRetry(ok) {
    if (davRetryTimer) { clearTimeout(davRetryTimer); davRetryTimer = null; }
    if (ok || !roomId()) return;
    davRetryTimer = setTimeout(() => { davRetryTimer = null; checkDav(true); }, 5000);
  }

  /* ================= 猜歌条 / 副歌 / 结算 ================= */
  function renderArena(s) {
    els.bottombar.hidden = s.phase === 'lobby';
    els.panelGuess.hidden = s.phase !== 'guessing';
    els.panelChorus.hidden = s.phase !== 'chorus';
    // 「报错」那颗只在副歌阶段有：那时歌名 / 歌手已经亮出来了，报的才是真东西（ADR-0022）
    if (els.btnCorrection) els.btnCorrection.hidden = s.phase !== 'chorus';
    els.panelDone.hidden = s.phase !== 'done';
    // 拍卖页多出来的那两块（拍卖 / 选起点）
    if (view.renderExtra) view.renderExtra(s);

    // 猜歌条的规则两页不一样（谁能猜、放弃怎么算、标题写什么），模型从 view 拿
    const g = view.guess ? view.guess(s) : {
      canGuess: false, canType: false, giveDisabled: true, gaveN: 0, totalN: 0, giveTitle: '', title: '',
    };
    const giveUps = s.giveUps || [];
    const myGive = giveUps.includes(pid());
    // 放弃这一首的人不能再猜（输入框和「猜」都锁住）；再点一下收回放弃就又放开
    els.guessInput.disabled = !g.canType;
    els.btnGuess.disabled = !g.canType;
    // 输入框刚被清空 = 进了新的一首 / 新的一轮 ⇒ 这一首这一轮的输入历史也跟着清
    if (dom.focusGuessInput(s, { els })) guessHistory.reset();
    els.btnReplay.hidden = !g.canGuess;
    // 单排 ①②③：只露出已经放到的那几段（第 1 段开始出 ①，第 2 段开始出 ②，以此类推）
    if (els.btnReplay1) {
      const shown = g.replaySegs || 0;
      [els.btnReplay1, els.btnReplay2, els.btnReplay3].forEach((b, i) => {
        if (b) b.hidden = !g.canGuess || i >= shown;
      });
    }
    els.btnGiveUp.hidden = !g.canGuess;
    els.btnGiveUp.disabled = !!g.giveDisabled;
    els.btnGiveUp.textContent = `放弃（${g.gaveN}/${g.totalN}）`;
    els.btnGiveUp.classList.toggle('on', myGive);
    setTip(els.btnGiveUp, g.giveTitle);
    // 猜歌条标题：分档表**只靠悬停**（原生 title 属性）展开 —— 点它不展开
    //（点开会把猜歌条那一行占掉，而大多数时候没人要看；悬浮提示不占地方）。
    els.guessTitle.textContent = g.title;
    els.guessTitle.title = g.ladder || '';

    if (s.phase === 'chorus') {
      // 这里不再写「答案是：歌手 - 歌名」——答案由上面那块歌曲信息自己亮出来
      const c = view.chorus ? view.chorus(s) : {};
      if (c.hidden !== undefined) els.readyBtn.hidden = c.hidden;
      els.readyState.textContent = c.text || '';
      // 点一下算「进入下一首」，再点一下收回准备
      // 判据在 ready-action.mjs：系统媒体控制上的「下一首」键看的是同一份口径（ADR-0021）
      const ri = readyInfo(s, pid(), h);
      els.readyBtn.textContent = ri.buttonText;
      // 这一按钮**不被「我这一首还没加载完」锁住**（ADR-0017）：中途加入的人本来就没参与
      // 这一首，他不该被卡在这儿、也卡不住别人（服务端只等「这一首里的人」）
    }
    if (s.phase === 'done') {
      els.doneTitle.textContent = '比赛结束';
      els.doneScore.textContent = view.doneScore ? view.doneScore(s) : '';
    }
  }

  // 结算浮层上「离开房间」按钮的文案：带着还剩几秒（「离开房间（12 秒）」）
  //   —— 不再单起一行字说「⭕ N 秒后自动离开房间」（GTS-9 追加：并到按钮上）
  // 倒计时每 250ms 走一格 ⇒ 文案得随时能重算，所以 renderSettle 和 tickExtra 都调它
  function quitLabel(s, now) {
    const rm = s.rematch || {};
    if (rm.myVote === 'quit') return '已选择离开房间 ✓';
    const dl = s.rematchDeadline || 0;
    if (!dl || !now) return '离开房间';
    return `离开房间（${Math.max(0, Math.ceil((dl - now) / 1000))} 秒）`;
  }

  // 结算浮层：两页的表格结构一样（几个队框 + 几列排名），内容从 view 拿
  function renderSettle(s) {
    const st = view.settle ? view.settle(s) : null;
    const over = !!(st && st.over);
    if (!over || backToLobby()) { els.settleVeil.hidden = true; return; }
    els.settleVeil.hidden = false;
    els.settleTitle.textContent = '比赛结束';
    els.settleSides.innerHTML = (st.sides || []).map((t) => `<div class="settle-side${t.cls ? ' ' + t.cls : ''}">
        <div class="st-name">${escapeHtml(t.name)}</div>
        ${t.score === null || t.score === undefined ? '' : `<div class="st-score">${t.score} 分</div>`}
        ${t.win === null || t.win === undefined ? '' : `<div class="st-win">${t.win}</div>`}
      </div>`).join('');
    // 表态：等大家都选完就重开（排名表里要用 votes 给选了「再来一局」的人挂标记）
    const rm = s.rematch || { myVote: '', again: 0, quit: 0, waiting: 0, total: 0 };
    els.settleCols.innerHTML = (st.cols || []).map((c) => `<div class="settle-col"><h3>${escapeHtml(c.title)}</h3><ul class="settle-rank">${settleRows(c, rm.votes || {})}</ul></div>`).join('');
    els.btnRematch.disabled = rm.myVote === 'again';
    els.btnRematch.textContent = rm.myVote === 'again' ? '已选择再来一局 ✓' : '再来一局';
    els.btnQuitGame.disabled = rm.myVote === 'quit';
    // 按钮上带着倒计时（口径跟页面其它地方一样：服务端时钟）
    els.btnQuitGame.textContent = quitLabel(s, Date.now() + clockSkewOf(s));
  }

  function settleRows(col, votes = {}) {
    if (!col.rows || !col.rows.length) return `<li style="opacity:.55">${col.empty || '没有人得分'}</li>`;
    return col.rows.map((r) => {
      const again = r.id && votes[r.id] === 'again';
      return `<li class="${r.me ? 'me' : ''}">
        <span class="rk-no">${r.rank}</span>
        <span class="rk-who${r.me ? ' rk-me' : ''}">
          <span class="rk-name">${escapeHtml(r.name)}</span>${again ? '<span class="rk-again">✓ 再来一局</span>' : ''}
        </span>
        <span class="rk-pt">${r.points} 分${r.sub ? `<span class="rk-sub">${r.sub}</span>` : ''}</span>
      </li>`;
    }).join('');
  }

  /* ================= 猜歌提交 ================= */
  // 猜测结果：不再弹整页遮罩，只在右下角的聊天里说一句
  // （猜对了用成功色 ?ok、猜错用危险色 ?err）
  async function submitGuess() {
    const text = (els.guessInput.value || '').trim();
    if (!text) return;
    const r = await h.api(`/api/room/${roomId()}/guess`, { text });
    if (!r.ok) {
      h.setStatus(r.error || '猜不了', 'err');
      toast.pushLocalLine(r.error || '现在还不能猜', 'err');
      h.renderChat(state());
      return;
    }
    els.guessInput.value = '';            // 发出去了就清空输入框
    // 服务端收下了才记一条（猜错也记）：被拒的那条还留在框里，用不着找回
    guessHistory.record(text);
    if (r.correct) {
      // 猜对这一句由服务端记进聊天（带成功色，房里所有人都看得到），
      // 本机再补一条就重复了；状态行照写，给自己一个即时反馈
      h.setStatus(`猜对了，+${r.points} 分`, 'ok');
      // 绿条由服务端那行「某某 猜对了，+N 分」统一弹（别人猜对时也一样）
    } else {
      // 猜错同样由服务端记成一行危险色的房间日志，本机不用再补一条
      h.setStatus(`「${text}」不对，再想想`, 'err');
      toast.showToast(`「${text}」不对，再想想`, { els, tone: 'err' });
      const sfx = h.getSfx ? h.getSfx() : null;
      if (sfx) sfx.error();   // 猜错只给自己听（别人的界面不该响）
      // 服务端把这句话脱敏了（命中歌名）⇒ 另给本人一句提示（ADR-0026）。
      // 提示条只有一行 ⇒ 这一句盖掉上面那句「不对，再想想」（那句还写在状态行里）
      if (r.masked) toast.showToast(MASK_HINT, { els, tone: 'warn' });
    }
    h.renderChat(state());
  }

  /* ================= 分数榜 / 浮动面板 ================= */
  function renderScoreBoard(s) {
    // 练习模式不计分 ⇒ 分数榜和右下角那颗分数按钮都不出现（ADR-0015）
    if (s.practice) {
      scoreInRoom = false;
      applyScoreBoard();
      return;
    }
    scoreInRoom = renderScoreBoardShared(s, {
      els, pid: pid(), roomId: roomId(), open: scoreOpen, withSide: !!view.withSide,
    });
  }

  function applyScoreBoard() {
    applyScoreBoardShared({ els, inRoom: scoreInRoom, open: scoreOpen });
  }

  function showScoreBoard(open) {
    scoreOpen = showScoreBoardShared(open, {
      els, inRoom: scoreInRoom, narrow: window.innerWidth < 900,
      floatOpen: !els.floatPanel.hidden, closeFloat: () => showFloatPanel(false),
    });
    return scoreOpen;
  }

  function showFloatPanel(open) {
    if (open && window.innerWidth < 900 && scoreOpen) { scoreOpen = false; applyScoreBoard(); }
    els.floatPanel.hidden = !open;
    els.btnFloatOpen.hidden = open;
    els.btnFloatToggle.hidden = !open;
    document.body.classList.toggle('float-open', open);
    // 收起期间来的消息，重新展开时要能看见最新那条（收起着的时候 scrollTop 赋值是空操作）
    if (open) els.chatGame.scrollTop = els.chatGame.scrollHeight;
  }

  /* ================= 重播 ================= */
  // 拍卖页的重播时序跟单排页不是一回事（live 判断 / pendingReplay 补播 / 8 秒窗口），
  // 那一份由拍卖页自己递进来（bidOnly.maybeReplayTogether），这里不统一。
  function maybeReplayTogether(s) {
    if (bidOnly.maybeReplayTogether) { bidOnly.maybeReplayTogether(s); return; }
    const r = s && s.replay;
    if (!replaySeen) {
      replaySeen = true;
      lastReplaySeq = (r && isFinite(r.seq)) ? r.seq : 0;
      return;
    }
    if (!r || !isFinite(r.seq) || r.seq <= 0) return;
    if (r.seq === lastReplaySeq) return;
    lastReplaySeq = r.seq;
    if (s.phase !== 'guessing') return;
    // 两端时钟差：跟着这份快照走（ADR-0008）——现算会算出「真实时差 − 快照年龄」
    const skew = clockSkewOf(s);
    const atMs = r.at - skew;
    const start = isFinite(r.start) ? r.start : (s.startAt || 0);
    const len = isFinite(r.len) ? r.len : (s.dur || 1);
    const pl = player();
    if (!pl) return;
    pl.playSegmentAt(start, len, '重播这一段', { atMs });
  }

  /* ================= 每一拍（250ms） ================= */
  // 计数遮罩、段徽标、副歌看门狗、下一首的预取……两页一样；拍卖页多的两段走 hook
  function tickExtra({ state: s, left, now }) {
    if (h.updateCountVeil) h.updateCountVeil(s);
    // 表态窗口的倒计时（ADR-0035）：不单起一行字，写在结算浮层的「离开房间」按钮上
    if (els.btnQuitGame) els.btnQuitGame.textContent = quitLabel(s, now);
    if (song) song.syncDurBadge(s);
    if (chorus) chorus.syncChorusVolume(s);
    if (song) song.syncEraBadge(s);
    if (chorus) chorus.ensureChorusLoop(s);
    if (chorus) chorus.syncChorusPauseBtn();
    if (song) song.ensureNextSongLoaded(s);
    // 拍卖页独有的：重播锁 + 选起点弹窗里的倒计时（与上面那几段不写同一处 DOM）
    if (h.onTickExtra) h.onTickExtra({ state: s, left, now });
  }

  return {
    renderHeader,
    renderLobby,
    renderArena,
    renderSettle,
    memberHTML,
    renderDavState,
    checkDav,
    scheduleDavRetry,
    showFloatPanel,
    maybeReplayTogether,
    submitGuess,
    // 猜歌输入框上的 ↑ / ↓：翻这一首这一轮提交过的猜测（接线在 wiring.mjs）
    handleGuessHistoryKey: (e) => guessHistory.handleKey(e, els.guessInput),
    renderScoreBoard,
    applyScoreBoard,
    showScoreBoard,
    tickExtra,
    get scoreOpen() { return scoreOpen; },
    // 分数榜此刻在不在房间里（大厅里没有、练习模式也不计分 ⇒ 没有）
    get scoreInRoom() { return scoreInRoom; },
  };
}

/* ================= 两页各出的那套面板内容 ================= */

// 单排页：没有队伍、没有拍卖、没有选起点
export function createSoloView({ els, pid, clipDurationText, tempoText, soloSideOf } = {}) {
  const meId = () => (pid ? pid() : '');
  const side = (s) => (soloSideOf ? soloSideOf(s) : { name: '所有人', members: [] });
  return {
    withSide: false,
    // 成员列表里给房主挂个标记
    leaderTag: (m) => m.isOwner ? '<span class="ownertag">房主</span>' : '',
    // 大厅里就一份成员列表
    lobbySides: (s) => [{ el: els.lmembers, members: side(s).members || [] }],
    lobbyReadyTitle: (s, { iAmReady }) => iAmReady
      ? '再点一下可以取消准备'
      : '点一下表示准备好了；房间里的人都点了就开始',
    // 一个人玩不起来：只有房主自己时，点了准备也只是等
    lobbyBlocker: (s, { allNum }) => (allNum < 2 ? '房间里只有你一个人，等别人进来才能开始' : null),
    lobbySongCount: (s) => `一局 ${s.totalSongs || 21} 首 · 猜歌时长 ${tempoText(s)} · 片段时长 ${clipDurationText(s.soloDur)}（房主建房时设定）`,
    guess(s) {
      const canGuess = s.phase === 'guessing';
      const already = (s.soloCorrect || []).some((x) => x.id === meId());
      // 「放弃」：一轮里谁点了就算一票，票数超过「还没猜出答案的人」的一半就直接公布答案
      // （n = 已经点放弃的人，m = 还没猜出来的人；已经猜对的人不占分母，也没有答案可交）
      const giveUps = s.giveUps || [];
      const members = side(s).members || [];
      const solvedIds = (s.soloCorrect || []).map((x) => x.id);
      // 分母只算「在线且还没猜出答案的人」（ADR-0033）：掉线的人不会点放弃，
      // 把他算进来这一题就永远收不了工 —— 服务端那道「过半」也是只数在线的人
      const pending = onlineOnly(members).filter((m) => !solvedIds.includes(m.id));
      const gaveN = pending.filter((m) => giveUps.includes(m.id)).length;
      const pendingN = pending.length;
      const myGive = giveUps.includes(meId());
      // 我这一首拿到了几分（服务端 soloCorrect 里带着每一手的得分，不是总分）
      const mine = (s.soloCorrect || []).find((x) => x.id === meId());
      // 「现在猜对得几分」由服务端算（快照里的 nowPoints）：两端时钟有差，
      // 页面自己算出来的数跟别人看到的不一样。快照里还没有（0）就退回首档分。
      const roundMs = s.roundMs || SOLO_TEMPOS.mid.roundMs;
      const nowPoints = s.nowPoints || (ladderOf(roundMs)[0] || { points: 1 }).points;
      return {
        canGuess,
        // ①②③ 各对应已经放过的第几段（0 起）：当前段也算「已经放到」
        replaySegs: canGuess ? Math.min(3, (s.segmentIndex || 0) + 1) : 0,
        canType: canGuess && !already && !myGive,
        giveDisabled: !canGuess || already,
        gaveN,
        totalN: pendingN,
        giveTitle: myGive
          ? '你点了放弃，再点一下收回'
          : pendingN > 0
            ? `放弃这一首：还没猜出来的人里过半（${Math.floor(pendingN / 2) + 1} 个）点放弃就直接公布答案`
            : '都猜出来了，不用放弃',
        title: canGuess
          ? (already
            ? (s.practice
              ? '你已经答对啦'
              : `你已经答对啦 · +${(mine && mine.points) || 0} 分`)
            : (s.practice
              ? '猜对了就能听答案'
              : `现在猜对得 ${nowPoints} 分 ⓘ`))
          : (s.phase === 'starting' ? '下一首马上到…' : '听歌猜名'),
        // 分档表（ⓘ 的悬浮提示）：分数怎么随用时往下掉（练习模式不计分 ⇒ 没有分档表）
        ladder: canGuess && !already && !s.practice ? ladderText(roundMs) : '',
      };
    },
    chorus(s) {
      // 最后一首：没有下一首可点了，副歌继续放，几秒后结算自己弹出来
      // 这里只报「多少人已经进入下一首」：加载到哪儿是加载遮罩的事，
      // 中途加入的人没参与这一首，把它算进来只会让人以为房间在等他（ADR-0017）
      // 「n/m 人已进入」：n 与 m 都只算在线的人（ADR-0033）——
      // 服务端等的也是「这一首里的在线的人都点了」（ADR-0017），口径得跟它一致
      const online = onlineOnly(side(s).members || []);
      const entered = online.filter((m) => m.ready).length;
      return {
        hidden: !!s.lastRound,
        text: s.lastRound
          ? (s.settled ? '比赛结束' : '最后一首 · 马上看结算')
          : `${entered}/${online.length} 人已进入`,
      };
    },
    doneScore(s) {
      const all = (s.playerScores || []).slice().sort((a, b) => a.rank - b.rank);
      return all.length
        ? all.slice(0, 5).map((x) => `${x.rank}. ${x.name} ${x.points} 分`).join(' · ')
        : '这一局没人得分';
    },
    settle(s) {
      // 最后一首猜完之后不再换歌：阶段留在 chorus（副歌继续循环），s.settled 一到就把结算盖上去
      const all = (s.playerScores || []).slice().sort((a, b) => a.rank - b.rank);
      const top = all[0];
      return {
        over: s.phase === 'done' || !!s.settled,
        sides: all.length
          ? [{ cls: 'win' + (top.id === meId() ? ' me' : ''), name: top.name, score: top.points, win: '🏆 本局最高分' }]
          : [{ cls: '', name: '没有人得分', score: null, win: null }],
        cols: [{
          title: '个人排名',
          empty: '这一局没人猜对',
          rows: all.map((x) => ({
            id: x.id, me: x.id === meId(), rank: x.rank, name: x.name, points: x.points,
            // 总用时：答对那几回的用时之和（同分时排先后；一次没答对的人不写这一项）
            // 已离场的人（ADR-0032）：他不在房间里了，但分还在这一局里 —— 标出来
            sub: `${x.left ? '已离场 · ' : ''}` + (x.correct > 0
              ? `（猜对 ${x.correct} 首 · 总用时 ${((x.timeMs || 0) / 1000).toFixed(1)} 秒）`
              : `（猜对 ${x.correct} 首）`),
          })),
        }],
      };
    },
  };
}

// 拍卖页：两支队伍、拍卖、选起点
export function createBidView({ els, pid, mySide, randomStart, syncClaimButtons } = {}) {
  const meId = () => (pid ? pid() : '');
  const mt = () => (mySide ? mySide() : 'red');
  return {
    withSide: true,
    // 选起点那一步：谁的队正在定起点
    phaseText: (s) => (s.phase === 'claiming' && s.claimTurnName ? `${s.claimTurnName} 正在定起点` : null),
    // 成员列表里给队长挂个标记
    leaderTag: (m) => m.captain ? '<span class="tagcap">队长</span>' : '',
    // 大厅里红蓝两队各一份
    lobbySides: (s) => {
      const t = (s && s.sides) || {};
      return [
        { el: els.lmembersRed, members: (t.red && t.red.members) || [] },
        { el: els.lmembersBlue, members: (t.blue && t.blue.members) || [] },
      ];
    },
    lobbyReadyTitle: (s, { iAmReady }) => {
      const dav = s.dav || { status: 'unknown', count: 0, error: '' };
      // 曲库没连上：先别让人以为是「点了没反应」
      if (dav.status !== 'ok') return dav.error || '曲库还没连上';
      return iAmReady
        ? '再点一下可以取消准备'
        : '点一下表示准备好了；两队都有人、人数相差不超过 1 时会自动开始倒计时';
    },
    // 两队都要有人：有一队空着的时候，点了准备也只是等
    lobbyBlocker: (s) => {
      const t = (s && s.sides) || {};
      const red = ((t.red && t.red.members) || []).some((p) => p.online !== false);
      const blue = ((t.blue && t.blue.members) || []).some((p) => p.online !== false);
      return (!red || !blue) ? '两队都要有人才能开始，等人进来再准备' : null;
    },
    lobbySongCount: (s) => `一局 ${s.totalSongs || 10} 首歌`,
    guess(s) {
      // 「放弃」：本队过半的人点了放弃，猜歌权就交给对方
      // （拍卖里一有人猜对就换轮了，所以「本队在线人数」就是「还没猜出答案的人数」）
      const giveUps = s.giveUps || [];
      const side = (s.sides && s.sides[mt()]) || { members: [] };
      // 本队在线的人（ADR-0033）：服务端「本队过半」的判据也是只数在线的人
      const myMates = onlineOnly(side.members);
      const mateN = myMates.length;
      const myGives = myMates.filter((m) => giveUps.includes(m.id)).length;
      const myGive = giveUps.includes(meId());
      const canGuess = s.phase === 'guessing' && s.activeSide === mt();
      const winPoints = 6 - (s.dur || 1);
      return {
        canGuess,
        canType: canGuess && !myGive,
        giveDisabled: !canGuess,
        gaveN: myGives,
        totalN: mateN,
        giveTitle: myGive
          ? '你点了放弃，再点一下收回'
          : `放弃这一首：你们队过半的人（${Math.floor(mateN / 2) + 1} 个）点放弃，猜歌权就交给对方`,
        title: canGuess
          ? `${s.round > 1 ? `第 ${s.round} 轮 · ` : ''}本轮猜对得 ${winPoints} 分`
          : (s.phase === 'guessing' ? `${s.sides[s.activeSide].name}在猜，你们先听` : '听歌猜名'),
      };
    },
    chorus(s) {
      // 两队合起来的在线人数（ADR-0033）
      const t = s.sides || {};
      const online = onlineOnly([...((t.red && t.red.members) || []), ...((t.blue && t.blue.members) || [])]);
      const entered = online.filter((m) => m.ready).length;
      return { text: `${entered}/${online.length} 人已准备` };
    },
    doneScore(s) {
      const r = s.score.red, b = s.score.blue;
      const win = r === b ? '打平' : (r > b ? `${s.sides.red.name} 赢` : `${s.sides.blue.name} 赢`);
      return `${s.sides.red.name} ${r} 分 · ${s.sides.blue.name} ${b} 分 —— ${win}`;
    },
    settle(s) {
      const r = s.score.red, b = s.score.blue;
      const win = r === b ? 'draw' : (r > b ? 'red' : 'blue');
      const teamBox = (key) => {
        const t = s.sides[key];
        const score = s.score[key] || 0;
        return {
          cls: key + (win === key ? ' win' : ''),
          name: t.name,
          score,
          win: win === key ? '🏆 本局最佳' : (win === 'draw' ? '打平' : ''),
        };
      };
      // 每队里每个人的得分（按分从高到低）
      const all = (s.playerScores || []).slice();
      const col = (key) => {
        const t = s.sides[key];
        // 按「这一行属于哪支队」分，不按现在在房里的成员名单分：
        // 已经离场的人（ADR-0032）分还是算在这支队头上，得在这份排名里看得见
        const list = all.filter((x) => x.side === key);
        return {
          title: `${t.name} · 个人排名`,
          empty: '没有人得分',
          rows: list.map((x) => ({
            id: x.id, me: x.id === meId(), rank: x.rank, name: x.name, points: x.points,
            sub: x.left ? '已离场' : '',
          })),
        };
      };
      return {
        over: s.phase === 'done',
        sides: [teamBox('red'), teamBox('blue')],
        cols: [col('red'), col('blue')],
      };
    },
    // 拍卖页多出来的两块：拍卖面板 + 选起点弹窗
    renderExtra(s) {
      // 底部固定操作条：出价 / 选起点 / 猜歌都放这儿
      els.panelBid.hidden = s.phase !== 'bidding';
      // 出价：一队一手，10 秒窗口。窗口里没出更低的价，上一手就成交；
      // 出了更低的价就把窗口交给对方，一直降到 1 秒立刻成交。
      const BID_WINDOW = 10;
      const myTurn = s.bidTurn === mt();
      els.bidTitle.textContent = myTurn ? `轮到你队出价（${BID_WINDOW} 秒）` : `轮到${s.sides[s.bidTurn].name}出价`;
      // 对方那一手（也是现在场上最短的一手）
      const foeSide = mt() === 'red' ? 'blue' : 'red';
      const foeSec = s.bids[foeSide];
      const mySec = s.bids[mt()];
      const leftSec = s.bidDeadline ? Math.max(0, Math.ceil((s.bidDeadline - (s.serverNow || Date.now())) / 1000)) : 0;
      // 开场那 3 秒倒计时里还不能出价（服务端会拒），按钮先别让人点
      const counting = !!(s.countdownUntil && !s.countdownDone && s.countdownUntil > (s.serverNow || Date.now()));
      els.bidBtns.querySelectorAll('.bidbtn').forEach((b) => {
        const sec = Number(b.dataset.sec);
        // 只能比对方低：跟对方一样、或者比对方高都不行
        const tooHigh = foeSec != null && sec >= foeSec;
        b.disabled = !(myTurn && s.phase === 'bidding' && !counting) || tooHigh;
        setTip(b, tooHigh ? `只能出比 ${foeSec} 秒更低的价` : '');
      });
      const lastLine = foeSec != null
        ? `${s.sides[foeSide].name} 出了 ${foeSec} 秒。`
        : (s.bids.red != null || s.bids.blue != null
          ? `${s.sides[s.bids.red != null ? 'red' : 'blue'].name} 出了 ${s.bids.red ?? s.bids.blue} 秒。`
          : '');
      if (counting) {
        els.bidNote.textContent = '开场倒计时结束才能出价，等一下。';
      } else if (myTurn) {
        els.bidNote.textContent = `你们队出价（${leftSec} 秒）：${lastLine}要出就得出得比它低；叫 1 秒立刻拿到猜歌权。`
          + (mySec != null ? `（你们队这轮出过 ${mySec} 秒）` : '');
      } else {
        els.bidNote.textContent = `${lastLine}轮到${s.sides[s.bidTurn].name}出价，${leftSec} 秒内不出更低的价，这手就成交。`;
      }

      // 选起点：只在轮到自己猜歌、而且队里正好轮到我时弹窗（队内按进队顺序依次来）
      const canClaim = s.phase === 'claiming' && s.activeSide === mt()
        && (!s.claimTurnId || s.claimTurnId === meId());
      els.claimModal.hidden = !canClaim;
      if (canClaim) {
        // 弹窗里的倒计时（30 秒）、年代、时长
        // 认领的倒计时也是服务端口径（P9）：deadline 是服务端时钟 ⇒ 换算到本机再减。
        const left = Math.max(0, Math.ceil(((s.claimDeadline || 0) - (Date.now() + clockSkewOf(s))) / 1000));
        els.claimCount.textContent = `还剩 ${left} 秒`;
        els.claimEra.textContent = s.songYear ? decadeOf(s.songYear) : '年代未知';
        els.claimDur.textContent = s.songDuration ? fmtTime(s.songDuration) : '时长未知';
      }
      syncClaimButtons(canClaim);
      if (canClaim && !els.claimStart.value) randomStart();
    },
  };
}
