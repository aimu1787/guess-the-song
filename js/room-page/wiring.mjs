/* 事件接线（阶段 2e 前半新增）：两页内联脚本里的**全部**注册点收在这里。
 *
 * 以前 solo.html / bid.html 各抄了一份事件接线（28 / 35 个注册点）：改一个快捷键要改两遍，
 * 改漏一处就是「一个页面能按、另一个页面不能按」。现在真身只有一份，页面那边只剩一句
 * bindEvents(...) 调用。
 *
 * 两页的差别一律从 hooks / view 递进来 —— 共享模块里**不许**出现 if (mode === 'bid')：
 *   hooks（两页都有的那几件能力，页面把自己的薄包装递进来）
 *     api / setStatus / applyState / leaveRoom / submitGuess / onGuessHistoryKey /
 *     showScoreBoard / showFloatPanel / toggleChorusPause /
 *     syncToastBottom / pushLocalLine / renderChat /
 *     getRoomId / getPid / getPlayer / getState /
 *     isScoreOpen / isScoreInRoom / setSettleStopped / unlockSfx
 *   view（两页各自的那几个接线，见文件尾的 createSoloWiringView / createBidWiringView）
 *     homeHref / onCreate / onNameEnter / onReplay / onCancelReady / waitingTail /
 *     onPickSide / onBid / onClaimRandom / onClaimGo / onSongCount / onSwitchSide / onRename
 *
 * 两页**既有**的不对称原样保留，不许在这里统一：
 *   - 单排页的名字框回车 = 点「建房」，拍卖页没有这一条；
 *   - 单排页的「重播这一段」只放给自己听，拍卖页交给服务端定大家一起开始的时刻；
 *   - 单排页的「取消准备」先置灰再复原，拍卖页没有房间号就直接不管；
 *   - 拍卖页「都准备好了，但……」后面多一句「等人数配平了自动开始」。
 *
 * 顶层零副作用：不碰 document / window / storage，绑定全在 bindEvents(...) 调用时发生；
 * `node -e "import('./js/room-page/wiring.mjs')"` 只加载代码，不动页面。
 */
import { ssSet, SS_ROOM, SS_PID } from './storage.mjs';
import { isHotkey } from '../hotkeys.mjs';
import { MASK_HINT } from './toast.mjs';

/**
 * 把一段文字写进系统剪贴板。
 *
 * 先走 `execCommand('copy')`：它是同步的用户手势复制，写的是普通纯文本剪贴板，
 * macOS / iOS 的通用剪贴板（Universal Clipboard）会正常同步；而 `navigator.clipboard.writeText`
 * 在局域网 HTTP 下会因非安全上下文直接不可用。
 * 只有 execCommand 不可用或返回 false 时才退回 Clipboard API。
 */
async function copyText(text) {
  const prev = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;pointer-events:none;';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  if (prev && typeof prev.focus === 'function') { try { prev.focus(); } catch { /* ignore */ } }
  if (ok) return true;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* ignore */ }
  }
  return false;
}

/**
 * 焦点是不是在这块面板里（玩家正在它的输入框里打字）。
 *
 * 收面板 = 把面板从布局里拿走 ⇒ 里面的输入框失焦 ⇒ 安卓上软键盘跟着关掉、已经打的字也没了。
 * 所以「窄屏收起」这条规则要绕开正在打字的这一块。
 *
 * @param {Element|null} panel
 * @returns {boolean}
 */
function focusInside(panel) {
  const a = document.activeElement;
  return !!(a && panel && typeof panel.contains === 'function' && panel.contains(a));
}

/**
 * 把两页的事件接线一次性绑上。
 *
 * @param {object} deps
 * @param {object} deps.els     收集好的 DOM（js/room-page/els.mjs）
 * @param {object} deps.page    房间页实例（page.state / setBackToLobby / refresh）
 * @param {object} [deps.hooks] 两页都有的那几件能力
 * @param {object} [deps.view]  两页各自的那几个接线（见 createSoloWiringView / createBidWiringView）
 * @returns {{ points: number }} 实际绑上去的注册点个数（自测脚本用）
 */
export function bindEvents({ els, page, hooks = {}, view = {} } = {}) {
  const h = hooks;
  const v = view;
  let points = 0;
  let quitting = false;   // 「离开房间」已经在途：重复点直接忽略
  const on = (target, type, fn, opts) => {
    if (!target) return;
    target.addEventListener(type, fn, opts);
    points += 1;
  };

  // 把焦点放进聊天输入框：展开之后能直接打字、回车就发出去。
  // 只在「主动展开」的时候做 —— 收起时不碰焦点（正在打的字不该被拽走）。
  const focusChatInput = () => {
    if (els.chatInGame && typeof els.chatInGame.focus === 'function') els.chatInGame.focus();
  };

  /* ================= 建房页 ================= */
  // 拍卖页先选队再建房：选红 / 选蓝（单排页没有这两颗）
  if (v.onPickSide) {
    on(els.pickRed, 'click', () => v.onPickSide('red'));
    on(els.pickBlue, 'click', () => v.onPickSide('blue'));
  }
  // 「建房 / 加入」那颗按钮：带 ?room= 进来是加入别人的房间，不带才是建房
  on(els.btnCreate, 'click', () => v.onCreate());
  // 「练习模式」那颗按钮（只有单排页有）：一个人直接开练（ADR-0015）
  if (v.onPractice && els.btnPractice) {
    on(els.btnPractice, 'click', () => v.onPractice());
  }
  // 名字框里按回车 = 点「建房」（只有单排页有这一条）
  if (v.onNameEnter) {
    on(els.nameInput, 'keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); v.onNameEnter(); }
    });
  }

  /* ================= 提示条（右下角） ================= */
  // 提示条永远贴在底部操作条上方一点：底栏高度会变（窄屏上换行、相位不同换按钮），
  // 所以底边要实时跟着算，不能只在弹出来那一刻量一次。
  if (window.ResizeObserver && els.bottombar) {
    new ResizeObserver(() => { if (!els.toast.hidden) h.syncToastBottom(); }).observe(els.bottombar);
  }
  on(window, 'resize', () => { if (!els.toast.hidden) h.syncToastBottom(); }, { passive: true });
  // 点提示条 = 收起它，顺手把聊天面板展开（点条上那句「某人猜对了」就去看聊天）
  on(els.toast, 'click', () => {
    els.toast.hidden = true;
    h.showFloatPanel(true);
    els.chatGame.scrollTop = els.chatGame.scrollHeight;
  });

  /* ================= 交互 ================= */
  // 拍卖：点那颗出价按钮（只有拍卖页有）
  if (v.onBid) on(els.bidBtns, 'click', (e) => v.onBid(e));

  // 放弃 / 收回放弃
  on(els.btnGiveUp, 'click', async () => {
    try {
      const r = await h.api(`/api/room/${h.getRoomId()}/giveup`, { give: !((page.state && page.state.giveUps) || []).includes(h.getPid()) });
      if (r && r.state) h.applyState(r.state);
    } catch (e) { h.setStatus(e.message, 'err'); }
  });

  // 重播这一段（两页不一样：单排 ①②③ 只放给自己听，拍卖交给服务端定时刻）
  on(els.btnReplay, 'click', (e) => v.onReplay(e));

  // 副歌里的「暂停 / 继续」：只作用在本机（各人想停就停，互不影响）
  on(els.btnChorusPause, 'click', h.toggleChorusPause);

  // 「报错」：副歌阶段才开得了，弹窗里勾哪几项不对（ADR-0022）
  on(els.btnCorrection, 'click', h.openCorrection);

  // Ctrl+Shift+Space：副歌里是「暂停 / 继续」，猜歌里是「重播这一段」
  // 键位查 js/hotkeys.mjs 那张表：按钮提示上的键位徽章与这里认的键是同一份（GTS-39 · ADR-0020）
  on(document, 'keydown', (e) => {
    if (!isHotkey(e, 'room.replay')) return;
    e.preventDefault();
    if (page.state && page.state.phase === 'chorus') { h.toggleChorusPause(); return; }
    // 单排有 ①②③ 三颗：快捷键重播已经放到的最新那一段；拍卖只有一颗 btnReplay
    if (els.btnReplay1) {
      const b = [els.btnReplay3, els.btnReplay2, els.btnReplay1].find((x) => x && !x.hidden && !x.disabled);
      if (!b) return;
      b.click();
      return;
    }
    if (!els.btnReplay || els.btnReplay.hidden || els.btnReplay.disabled) return;
    els.btnReplay.click();
  });

  // Ctrl+G：放弃 / 收回放弃（就是猜歌条右边那颗「放弃（1/2）」）
  // 只在它真的可点时才拦（带修饰键的组合键本来就是浏览器在用的）
  on(document, 'keydown', (e) => {
    if (!isHotkey(e, 'room.giveUp')) return;
    const b = els.btnGiveUp;
    if (!b || b.hidden || b.disabled) return;
    e.preventDefault();
    b.click();
  });

  // 结算页：回车 / 空格 = 「再来一局」，Ctrl+Q = 「离开房间」
  // （只在结算浮层真的盖上来时生效，别和猜歌输入框里的回车、大厅里的空格抢）
  on(document, 'keydown', (e) => {
    // Ctrl+Q 在结算页是「离开房间」；其它时候（大厅、副歌）也是顶栏那颗「离开房间」
    if (isHotkey(e, 'room.quit')) {
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      e.preventDefault();
      if (e.repeat) return;   // 按住不放：只认第一次，不然会一个接一个弹确认框
      if (els.settleVeil && !els.settleVeil.hidden) {
        if (!els.btnQuitGame.disabled) els.btnQuitGame.click();
      } else {
        h.leaveRoom();
      }
      return;
    }
    if (!els.settleVeil || els.settleVeil.hidden) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (!isHotkey(e, 'room.rematch')) return;
    if (e.repeat) return;
    e.preventDefault();
    if (!els.btnRematch.disabled) els.btnRematch.click();
  });

  // 空格 = 当前页面上那颗「准备 / 进入下一首 / 取消准备」：
  // 大厅里准备、副歌里进下一首、倒计时遮罩里撤掉准备，按空格都能做到。
  // 在输入框里打字时不管（空格要能正常打出来）。
  on(document, 'keydown', (e) => {
    if (!isHotkey(e, 'room.primary')) return;
    if (e.repeat) return;
    if (els.settleVeil && !els.settleVeil.hidden) return;            // 结算页：空格是「再来一局」，见上面那个处理器
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const visible = (b) => !!b && !b.hidden && !b.disabled && b.getClientRects().length > 0;
    // 从最「当下」的那颗开始找：倒计时遮罩 → 副歌「进入下一首」→ 大厅「准备」
    for (const b of [els.btnCancelReady, els.readyBtn, els.btnReady]) {
      if (!visible(b)) continue;
      e.preventDefault();       // 别让空格顺手滚一屏，也别让聚焦中的按钮被浏览器再点一次
      b.click();
      return;
    }
  });

  // 选起点弹窗（只有拍卖页有）：随机起点 / 用这个起点开局
  if (v.onClaimRandom) on(els.claimRandom, 'click', () => v.onClaimRandom());
  if (v.onClaimGo) on(els.claimGo, 'click', () => v.onClaimGo());

  // 猜歌条：表单提交 / 输入框回车 / 输入框里的 ↑ ↓
  on(els.guessForm, 'submit', (e) => { e.preventDefault(); h.submitGuess(); });
  on(els.guessInput, 'keydown', (e) => {
    if (isHotkey(e, 'room.submit')) { e.preventDefault(); h.submitGuess(); return; }
    // ↑ / ↓：翻这一首这一轮提交过的猜测（接管的细节在 js/room-page/guess-history.mjs；
    // 它说没接管就放行原生行为，比如 ↓ 在没翻历史时还是「光标到行尾」）
    if (h.onGuessHistoryKey && h.onGuessHistoryKey(e)) e.preventDefault();
  });

  // 副歌阶段的「进入下一首」
  on(els.readyBtn, 'click', async () => {
    const r = await h.api(`/api/room/${h.getRoomId()}/ready`, {});
    if (!r.ok) h.setStatus(r.error || '操作失败');
    else h.applyState(r.state);
  });

  // 顶栏的「复制链接」：把这个房间的地址复制走，方便发给别人
  on(els.btnCopyLink, 'click', async () => {
    const url = location.href;
    if (await copyText(url)) h.setStatus('房间链接已复制');
    else h.setStatus(`复制不了，手动复制这个地址：${url}`, 'err');
  });

  // 顶栏的「离开房间」
  on(els.btnLeave, 'click', () => h.leaveRoom());

  // 倒计时里的「取消准备」（两页的差别在 view.onCancelReady 里）
  on(els.btnCancelReady, 'click', () => v.onCancelReady());

  // 结算页的两个按钮：再来一局（参加下一局）/ 离开房间（自己走）
  // 「再来一局」＝本局玩家：回大厅再点一次「准备」就起跑（ADR-0035）
  on(els.btnRematch, 'click', async () => {
    if (!h.getRoomId()) return;
    h.setSettleStopped(true);
    const player = h.getPlayer();
    if (player) player.stopPlayback();     // 结算页点了表态：当前副歌立刻停
    const r = await h.api(`/api/room/${h.getRoomId()}/rematch`, { choice: 'again' });
    if (!r.ok) { h.setStatus(r.error || '操作失败'); return; }
    // 表态完就回大厅等着（别把人按在结算页上看别人表态）
    page.setBackToLobby(true);
    els.settleVeil.hidden = true;
    page.refresh();
    h.setStatus('已选择「再来一局」，回大厅点「准备」就能参加下一局');
  });
  on(els.btnQuitGame, 'click', async () => {
    if (!h.getRoomId()) return;
    if (quitting) return;      // 「离开房间」已经在途：重复点直接忽略
    // 确认框排在「置灰 + 停副歌」前面：用户点「取消」时副歌还在播、按钮还能再点（GTS-2）
    if (!confirm('确定离开这个房间吗？')) return;
    quitting = true;
    els.btnQuitGame.disabled = true;
    h.setSettleStopped(true);
    const player = h.getPlayer();
    if (player) player.stopPlayback();     // 结算页点了表态：当前副歌立刻停
    const r = await h.api(`/api/room/${h.getRoomId()}/rematch`, { choice: 'quit' });
    // 选「离开房间」＝直接走人，不用等别人表态：服务端已经把我移出房间了
    if (r.ok && r.left) {
      ssSet(SS_ROOM, null);
      ssSet(SS_PID, null);
      location.href = v.homeHref;
      return;
    }
    els.btnQuitGame.disabled = false;
    quitting = false;
    h.setStatus(r.error || '操作失败');
  });

  // 大厅的「准备」：随时可以点；再点一下取消。
  // 什么时候开始由服务端定：两队都有人、人数相差不超过 1、曲库连得上，才会自动倒计时。
  on(els.btnReady, 'click', async () => {
    els.lobbyErr.textContent = '';
    const r = await h.api(`/api/room/${h.getRoomId()}/ready`, {});
    if (!r.ok) {
      els.lobbyErr.textContent = r.error || '操作失败';
      return;
    }
    // 结算窗口里服务端会回一句「等本局的人都准备好」——那句话不再单独显示：
    //   上面那行「已准备 N/M 人」已经说清楚了，再写一遍是噪音（GTS-9 追加）
    if (r.waiting && !(r.state && r.state.phase !== 'lobby')) {
      els.lobbyErr.textContent = `都准备好了，但${r.waiting}${v.waitingTail || ''}`;
    }
  });

  // 一局几首歌（拍卖页建房时设定；改完立刻夹回 1..50）
  if (v.onSongCount) on(els.songCount, 'change', () => v.onSongCount());

  // 中途换队（只有拍卖页有）
  if (v.onSwitchSide) on(els.btnSwitchSide, 'click', () => v.onSwitchSide());

  // 改队名（只有拍卖页有，红蓝两个输入框）
  if (v.onRename) {
    for (const inp of [els.lrenameRed, els.lrenameBlue]) {
      on(inp, 'change', () => v.onRename(inp));
    }
  }

  // 聊天：右下角悬浮面板里一个输入框 everybody 都能用
  on(els.chatFormGame, 'submit', async (e) => {
    e.preventDefault();
    const input = els.chatInGame;
    const text = (input.value || '').trim();
    if (!text) return;
    const r = await h.api(`/api/room/${h.getRoomId()}/chat`, { text });
    if (!r.ok) {
      input.value = text;   // 没发出去就把字还回去，别吞了
      const msg = r.error || '没发出去';
      els.lobbyErr.textContent = msg;
      h.pushLocalLine(msg, 'err');
      h.renderChat(page.state);
    } else {
      input.value = '';
      els.lobbyErr.textContent = '';
      // 服务端把这句话脱敏了（命中歌名）⇒ 给写的人自己弹一句提示（ADR-0026）
      // 聊天框里所有人看到的都是同一份脱敏版，包括写的人自己
      if (r.masked) h.showToast(MASK_HINT, 'warn');
    }
  });

  /* ================= 分数榜 / 浮动面板 ================= */
  // 分数榜和聊天框一样：收起时左下角留一个图标按钮，展开时右上角能再收起；
  // 手机屏（< 900px）上两块只能开一块 —— 开这个就把那个收起来。
  on(els.btnScoreOpen, 'click', () => h.showScoreBoard(true));
  on(els.btnScoreToggle, 'click', () => h.showScoreBoard(false));

  // 「收起」那颗钮：面板开着时点它就收起来；万一收着时点（面板被别的路子收走了），
  // 那就是重新展开 —— 展开就顺手把焦点放进输入框。
  on(els.btnFloatToggle, 'click', () => {
    const open = !!els.floatPanel.hidden;   // 现在收着就打开
    h.showFloatPanel(open);
    if (open) focusChatInput();
  });

  // 窄屏收起：只在**宽度真的从宽屏掉进窄屏**（跨过 900px）时才收两块。
  // 安卓上点输入框会弹软键盘 ⇒ 浏览器发一次 resize（视口高度变了，宽度一般没变）；
  // 输入框字号要是小了，安卓聚焦时还会把页面放大（宽度在窄屏里也变）—— 这两种 resize 都不是
  // 「变窄」，照着收就会把玩家刚点开的聊天框收回去：输入框失焦 ⇒ 软键盘关 ⇒ 面板缩回，
  // 一点就打不了字（GTS-23）。所以这里记着上一次的宽度，只认「宽 → 窄」这一跳。
  let lastWidth = window.innerWidth;
  on(window, 'resize', () => {
    const w = window.innerWidth;
    const crossed = lastWidth >= 900 && w < 900;
    lastWidth = w;
    if (!crossed) return;
    // 变窄了：两块都收起来（它们现在是透明无边框的，展开会压住中间）
    if (!els.floatPanel.hidden && !focusInside(els.floatPanel)) h.showFloatPanel(false);
    if (h.isScoreOpen() && !focusInside(els.scoreBoard)) h.showScoreBoard(false);
  });
  // 点那颗「聊天」圆钮展开聊天框 ⇒ 焦点直接放进输入框：点开就是为了说句话，
  // 能马上打字、回车就发出去（跟 Alt+T 展开时一个样）。
  on(els.btnFloatOpen, 'click', () => {
    h.showFloatPanel(true);
    focusChatInput();
  });

  // Alt+T / Alt+S：展开 / 收起聊天框与分数榜（GTS-15）。
  // 键位查 js/hotkeys.mjs 那张表（跟按钮提示上的徽章是同一份，ADR-0020）。
  //
  // 与别的快捷键**唯一的不同**：焦点在输入框里也照样响应 —— Alt 系键位一律吃掉。
  // 理由：这两块面板里就有输入框（聊天框），要是照别的键那样「输入框里不管」，
  // 想收面板的时候正好在打字就收不了。代价：Windows 上 Alt+字母本来能打出字母，这里被吃掉。
  //
  // 前提条件都留在这儿（键位表只管「键本身」，「此刻该不该生效」是页面的事）：
  //   还没进房 —— 这两块面板不在，别管；
  //   结算浮层盖着 —— 先让玩家表态，面板的事往后放；
  //   分数榜不存在（大厅里没有、练习模式不计分）—— Alt+S 不响应（Alt+T 不受影响）。
  on(document, 'keydown', (e) => {
    const chat = isHotkey(e, 'room.toggleChat');
    const score = isHotkey(e, 'room.toggleScore');
    if (!chat && !score) return;
    if (!h.getRoomId()) return;             // 还没进房：不响应，这个键也不吃掉
    e.preventDefault();                     // 一律吃掉：别让浏览器顺手打出一个字符
    if (e.repeat) return;                   // 按住不放：只认第一次
    if (els.settleVeil && !els.settleVeil.hidden) return;   // 结算浮层盖着：不响应
    if (chat) {
      const open = !!(els.floatPanel && els.floatPanel.hidden);   // 现在收着就打开
      h.showFloatPanel(open);
      // 打开时把焦点放进聊天输入框：可以直接打字、回车就发出去。
      if (open) focusChatInput();
      return;
    }
    // 分数榜不在就没有可开合的东西（大厅里不显示、练习模式不计分）
    if (!h.isScoreInRoom || !h.isScoreInRoom()) return;
    h.showScoreBoard(!h.isScoreOpen());
  });

  // 窄屏上点这两块的外面就收起来：点面板自己、点开关按钮、点聊天提示条都不算「外面」
  on(document, 'click', (e) => {
    if (window.innerWidth >= 900) return;        // 宽屏是常驻侧栏，不跟着点
    const t = e.target instanceof Element ? e.target : null;
    if (!t) return;
    const onChat = t.closest('#floatPanel, #btnFloatOpen, #btnFloatToggle, #toast');
    const onScore = t.closest('#scoreBoard, #btnScoreOpen, #btnScoreToggle');
    if (!onChat && !els.floatPanel.hidden) h.showFloatPanel(false);
    if (!onScore && !els.scoreBoard.hidden) h.showScoreBoard(false);
  });

  // 音效解锁：浏览器要求用户先动一下才让播声（答对「叮」、猜错、准备/取消、倒计时嘀嗒）
  // capture + once：第一次 pointerdown / keydown / touchstart 就解锁，之后就不管了
  for (const t of ['pointerdown', 'keydown', 'touchstart']) {
    on(document, t, () => h.unlockSfx(), { once: true, capture: true, passive: true });
  }

  return { points };
}

/* ================= 两页各自的那几个接线 ================= */

/**
 * 单排页独有的那几件接线。
 * 与拍卖页的差别（不許在这里跟拍卖页统一）：
 *   - 带 ?room= 进来是「加入别人的房间」，不带才是建房；
 *   - 名字框回车 = 点「建房」（拍卖页没有这一条）；
 *   - 「重播这一段」只放给自己听，不通知服务器；
 *   - 「取消准备」先置灰、回来再放开（拍卖页没有房间号就直接不管）。
 */
export function createSoloWiringView({ els, hooks = {}, urlRoom = null, joinExisting = null, createRoom = null, createPractice = null } = {}) {
  const h = hooks;
  return {
    homeHref: './solo',
    onCreate: () => (urlRoom ? joinExisting() : createRoom()),
    // 练习模式：进别人的房时不许开练习（按钮那时是藏起来的）
    onPractice: () => (urlRoom ? null : (createPractice ? createPractice() : null)),
    onNameEnter: () => els.btnCreate.click(),
    onReplay: async (e) => {
      const state = h.getState();
      if (!state || state.phase !== 'guessing') return;
      // 单排模式的重播只放给自己听：不通知服务器，别人的耳机里不会跟着重播
      const player = h.getPlayer();
      if (!player) return;
      // 点的是哪一颗 ①②③：段号从 data-seg 取（0 起）
      const btn = e && e.target && e.target.closest ? e.target.closest('.replaybtn') : null;
      const seg = btn && btn.dataset ? Number(btn.dataset.seg) : NaN;
      if (!Number.isInteger(seg) || seg < 0) return;
      const starts = Array.isArray(state.segmentStarts) ? state.segmentStarts : [];
      let start = starts[seg];
      // 老快照 / 测试快照没有段起点历史时，只认得当前这一段
      if (typeof start !== 'number') {
        if (seg !== (state.segmentIndex || 0)) return;
        start = state.startAt;
      }
      try {
        await player.playSegmentAt(start, state.dur, `重播第 ${seg + 1} 段`, { atMs: Date.now() + 200 });
        h.setStatus(`重播第 ${seg + 1} 段`);
      } catch (err) {
        h.setStatus((err && err.message) || '重播失败');
      }
    },
    onCancelReady: async () => {
      els.btnCancelReady.disabled = true;
      const r = await h.api(`/api/room/${h.getRoomId()}/cancel-countdown`, {});
      if (!r.ok) h.setStatus(r.error || '取消失败');
      else h.applyState(r.state);   // 取消的声音由服务端那条日志广播给所有人（包括自己）
      els.btnCancelReady.disabled = false;
    },
    waitingTail: '',
  };
}

/**
 * 拍卖页独有的那几件接线。
 * 与单排页的差别（不許在这里跟单排页统一）：
 *   - 先选队再建房；「重播这一段」交给服务端定大家一起开始的时刻；
 *   - 「取消准备」没有房间号就直接不管；
 *   - 「都准备好了，但……」后面多一句「等人数配平了自动开始」；
 *   - 多出拍卖出价 / 选起点 / 改歌数 / 中途换队 / 改队名这五件。
 */
export function createBidWiringView({
  els, hooks = {}, createRoom = null, pickSide = null,
  getMySide = null, getClaimSec = null, randomStart = null,
} = {}) {
  const h = hooks;
  return {
    homeHref: './bid',
    onCreate: () => createRoom(),
    onPickSide: (side) => pickSide(side),
    onBid: async (e) => {
      const b = e.target.closest('.bidbtn');
      if (!b || b.disabled) return;
      const r = await h.api(`/api/room/${h.getRoomId()}/bid`, { seconds: Number(b.dataset.sec) });
      if (!r.ok) h.setStatus(r.error || '出价失败');
    },
    onReplay: async () => {
      const s = h.getState() || {};
      if (s.phase !== 'guessing' || s.activeSide !== getMySide()) return;   // 只有正在猜的那队能重播
      // 交给服务端定一个大家一起开始的时刻，本地不单独播，
      // 否则这一队先播、另一队后播，就对不上了。
      const r = await h.api(`/api/room/${h.getRoomId()}/replay`, {});
      if (!r.ok) h.setStatus(r.error || '重播失败');
    },
    onCancelReady: async () => {
      if (!h.getRoomId()) return;
      const r = await h.api(`/api/room/${h.getRoomId()}/cancel-countdown`, {});
      if (!r.ok) h.setStatus(r.error || '取消失败');
      else h.applyState(r.state);
    },
    waitingTail: '，等人数配平了自动开始',
    onClaimRandom: () => randomStart(),
    onClaimGo: async () => {
      const r = await h.api(`/api/room/${h.getRoomId()}/claim`, { start: getClaimSec() });
      if (!r.ok) h.setStatus(r.error || '选起点失败');
    },
    onSongCount: () => {
      const n = Math.min(50, Math.max(1, Number(els.songCount.value) || 10));
      els.songCount.value = String(n);
    },
    onSwitchSide: async () => {
      const other = getMySide() === 'red' ? 'blue' : 'red';
      const r = await h.api(`/api/room/${h.getRoomId()}/side`, { side: other });
      if (!r.ok) h.setStatus(r.error || '换队失败');
    },
    onRename: async (inp) => {
      const r = await h.api(`/api/room/${h.getRoomId()}/rename`, { name: inp.value });
      if (!r.ok) els.lobbyErr.textContent = r.error || '改不了队名';
      else els.lobbyErr.textContent = '';
    },
  };
}
