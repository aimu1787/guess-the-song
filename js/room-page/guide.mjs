/* 练习模式的新手引导（ADR-0019）：第一次进练习房时，按步数把这个页面怎么用讲一遍。
 *
 * 为什么单独一个模块：
 *   - 引导只在练习房出现，而练习房只在单排页存在（ADR-0015）⇒ 这个模块只由 bootSolo 装配一次；
 *     共享模块里不许出现 mode 判断（SPEC 不变量 2），所以这里连 mode 都不问。
 *   - 状态（走到第几步、卡片开没开、描着谁）全在 createGuide() 的闭包里：模块顶层零副作用，
 *     不碰 document / window / localStorage（不变量 4）。
 *   - 时长（30 秒 / 10 秒 / 3 秒）一个都不写死：全部从快照里取（不变量 13）。
 *
 * 步子跟着相位走：进房那一刻页面上一个按钮都还没出现（猜歌框要等 guessing，副歌面板要等 chorus），
 * 所以第一步是纯文字的规则步；后面几步分别指真按钮 —— 目标还没出现时卡片收成一颗小点，
 * 等它出现了再自动展开。
 */
import { isNum } from '../util.js';

/* 一步 = 指哪儿 + 说什么。target 是 els 里的键；没有 target 的那一步是纯文字规则步。
 * always = 这一步的目标一直都在（顶栏的「离开」）⇒ 不能拿它当「相位到了」的信号。 */
export const GUIDE_STEPS = [
  { id: 'rules',  target: null,        title: '练习模式怎么玩' },
  { id: 'guess',  target: 'guessInput', title: '在这里写歌名' },
  { id: 'replay', target: 'btnReplay',  title: '没听清？再听一遍' },
  { id: 'giveup', target: 'btnGiveUp',  title: '实在猜不出来' },
  { id: 'next',   target: 'readyBtn',   title: '换下一首' },
  { id: 'leave',  target: 'btnLeave',   title: '练完了就退出', always: true },
];

/* 这一局真正的节奏：一个数都不写死（不变量 13）。
 * 单位不一样，别混：roundMs / segmentMs 是毫秒，soloDur 是秒（服务端 clampInt 到 1..30）。
 * 服务端还没算出来的字段（null / undefined）就留空，别拿 0 冒充「0 秒」。 */
export function guideFacts(s) {
  const ms = (v) => (isNum(v) && v > 0 ? v : null);
  const roundMs = ms(s && s.roundMs);
  const segmentMs = ms(s && s.segmentMs);
  const soloDur = ms(s && s.soloDur);
  return {
    roundSec: roundMs ? Math.round(roundMs / 1000) : null,
    segSec: segmentMs ? Math.round(segmentMs / 1000) : null,
    clipSec: soloDur ? Math.round(soloDur) : null,
    segCount: roundMs && segmentMs ? Math.max(1, Math.round(roundMs / segmentMs)) : null,
  };
}

/* 节奏那一段话：知道几个说几个，不知道的不硬凑 */
function rhythmText(f) {
  const bits = [];
  if (f.roundSec != null) bits.push(`一题 ${f.roundSec} 秒`);
  if (f.segSec != null) bits.push(`每 ${f.segSec} 秒换一段`);
  if (f.segCount != null) bits.push(`一共 ${f.segCount} 段`);
  if (f.clipSec != null) bits.push(`每段只放 ${f.clipSec} 秒`);
  if (!bits.length) return '一个人练：一题的节奏由这局房间决定。';
  return `一个人练：${bits.join('，')}。`;
}

function rulesText(f) {
  return [
    rhythmText(f),
    '猜对了就进副歌，副歌循环着放 —— 那就是答案；没猜对，时间到也一样进副歌，答案照样给。',
    '练习不计分，也没有首数上限，练几首都行。',
  ].join('\n');
}

/* 每一步说的话 */
function bodyOf(id, f) {
  switch (id) {
    case 'rules':
      return `${rulesText(f)}\n下面一步步带你看这个页面。`;
    case 'guess':
      return '听到的那一段是什么歌，就把歌名写在下面这个框里，按回车（或点「猜」）提交。\n歌名要写全 —— 少一个字不算对。';
    case 'replay':
      return '这一段没听清，点这颗按钮原样再放一遍。它只重放本机的这一段，别的段照旧往前走。';
    case 'giveup':
      return '实在猜不出来就点它 —— 直接进副歌听答案。一个人练的时候，放弃就是「我要看答案」。';
    case 'next':
      return '副歌里点它换下一首，下一题重新计时。练习没有首数上限，练到不想练为止。';
    case 'leave':
      return '练完了点顶栏这颗「离开」出去。出去以后再点一次「练习模式」就能接着练。';
    default:
      return '';
  }
}

/* 「?」按钮打开的那张完整说明卡 */
function helpText(f) {
  return [
    rulesText(f),
    '',
    '· 猜歌：听到的那段是什么歌，就把歌名写在底下的输入框里，回车或点「猜」。歌名要写全，少一个字不算对。',
    '· 重播：没听清就点「重播」，原样再放一遍这一段。',
    '· 放弃：实在猜不出来点「放弃」，直接进副歌听答案。',
    '· 副歌：猜对了就进副歌，副歌循环着放 —— 那就是答案；没猜对，时间到也一样进。',
    '· 换歌：副歌里点「进入下一首」，下一题重新计时。',
    '· 退出：顶栏的「离开」。',
    '· 练习不计分，也没有首数上限。',
  ].join('\n');
}

export function createGuide({ els = {}, seen = () => false, markSeen = () => {} } = {}) {
  let stepIndex = 0;        // 现在走到第几步
  let stepsOpen = false;    // 分步引导开着没有
  let helpOpen = false;     // 完整说明卡开着没有
  let autoTried = false;    // 自动弹过一次没有（一个页面实例只自动弹一次）
  let hl = null;            // 现在描着边的那个元素
  let facts = guideFacts(null);
  let focusedStep = -1;     // 上次把焦点送进哪个步骤的输入框
  let waitingOpen = false;  // 目标还没出来时，用户点了小点把卡片叫回来（不描边）

  const setText = (el, v) => { if (el) el.textContent = v; };
  const on = (el, type, fn) => {
    if (el && typeof el.addEventListener === 'function') el.addEventListener(type, fn);
  };

  /* 目标现在看不看得见：父容器 hidden 的元素量出来全是 0 ⇒ 看不见。
   * 替身（测试）没有 getBoundingClientRect，就只看 hidden。 */
  function visible(el) {
    if (!el) return false;
    if (el.hidden) return false;
    if (typeof el.getBoundingClientRect !== 'function') return true;
    const r = el.getBoundingClientRect();
    return !!(r && r.width > 0 && r.height > 0);
  }

  function hasSeen() { try { return !!seen(); } catch { return false; } }
  function writeSeen() { try { markSeen(); } catch { /* 写不进去就算了：顶多下次再弹一次 */ } }

  function highlight(el) {
    if (hl === el) return;
    if (hl && hl.classList) hl.classList.remove('guide-hl');
    hl = el || null;
    if (hl && hl.classList) hl.classList.add('guide-hl');
  }

  /* 光标只送进输入框：按钮的焦点别抢（抢了的话用户点完「下一步」就得再点一次按钮） */
  function focusTarget(target) {
    if (!target || typeof target.focus !== 'function') return;
    const tag = (target.tagName || '').toUpperCase();
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;
    try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch { /* 老浏览器 */ } }
  }

  /* 卡片贴着目标放：下面放不下就放上面，再放不下就横着挪进屏幕里 */
  function placeCard(target) {
    const card = els.guideCard;
    if (!card || !card.style) return;
    if (!target || typeof target.getBoundingClientRect !== 'function') {
      card.classList.add('center');
      card.style.left = '';
      card.style.top = '';
      return;
    }
    card.classList.remove('center');
    const r = target.getBoundingClientRect();
    const cw = card.offsetWidth || 300;
    const ch = card.offsetHeight || 200;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1200;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;
    let top = r.bottom + 12;
    if (top + ch > vh - 8) top = Math.max(8, r.top - ch - 12);
    let left = r.left + r.width / 2 - cw / 2;
    left = Math.min(Math.max(8, left), Math.max(8, vw - cw - 8));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
  }

  function showCard(st, target, waiting) {
    if (!els.guideCard) return;
    els.guideCard.hidden = false;
    setText(els.guideTitle, st.title);
    setText(els.guideBody, bodyOf(st.id, facts));
    setText(els.guideMeta, waiting
      ? `第 ${stepIndex + 1} 步 / 共 ${GUIDE_STEPS.length} 步 · 这一步的按钮还没出来，等它露出来`
      : `第 ${stepIndex + 1} 步 / 共 ${GUIDE_STEPS.length} 步`);
    if (els.guidePrev) els.guidePrev.disabled = stepIndex === 0;
    setText(els.guideNext, stepIndex === GUIDE_STEPS.length - 1 ? '知道了' : '下一步');
    highlight(target);
    placeCard(target);
    // 只在换步时送焦点：快照来一次就抢一次的话，用户在聊天框里打字会被拽走
    if (focusedStep !== stepIndex) {
      focusedStep = stepIndex;
      focusTarget(target);
    }
  }

  function hideCard() {
    if (els.guideCard) els.guideCard.hidden = true;
    highlight(null);
  }

  /* 往后找一步「目标现在就在」的：相位往前走了一步时（比如进了副歌），引导跟上去，
   * 别停在「那个按钮还没出来」上。always 那一步（离开）不算 —— 它一直都在。 */
  function nextVisibleStep(from) {
    for (let i = from; i < GUIDE_STEPS.length; i += 1) {
      const st = GUIDE_STEPS[i];
      if (st.always) continue;
      if (!st.target) return i;
      if (visible(els[st.target])) return i;
    }
    return -1;
  }

  /* 目标没出现 ⇒ 卡片收成一颗小点，等它出现了再展开（等副歌最长 30 秒）。
   * 用户点了那颗小点 ⇒ 把卡片叫回来，但不描边（目标还没出现，没东西可描）。 */
  function refresh() {
    let st = GUIDE_STEPS[stepIndex];
    let target = st.target ? els[st.target] : null;
    let shown = !st.target || visible(target);
    if (!shown && !waitingOpen) {
      const j = nextVisibleStep(stepIndex + 1);
      if (j >= 0) {
        stepIndex = j;
        st = GUIDE_STEPS[j];
        target = st.target ? els[st.target] : null;
        shown = !st.target || visible(target);
      }
    }
    if (els.guideDot) els.guideDot.hidden = shown;
    if (!shown && !waitingOpen) { hideCard(); return; }
    if (shown) waitingOpen = false;
    showCard(st, shown ? target : null, !shown);
  }

  function openSteps(i) {
    stepIndex = Math.max(0, Math.min(GUIDE_STEPS.length - 1, Number(i) || 0));
    stepsOpen = true;
    helpOpen = false;
    if (els.guideHelp) els.guideHelp.hidden = true;
    refresh();
  }

  /* mark = 算不算「已经看过」：关掉就算看过，下次不再自动弹（想看用顶栏的「?」） */
  function closeSteps(mark) {
    stepsOpen = false;
    waitingOpen = false;
    if (els.guideCard) {
      els.guideCard.hidden = true;
      els.guideCard.classList.remove('center');
    }
    if (els.guideDot) els.guideDot.hidden = true;
    highlight(null);
    if (mark) writeSeen();
  }

  function next() {
    if (stepIndex >= GUIDE_STEPS.length - 1) { closeSteps(true); return; }
    stepIndex += 1;
    refresh();
  }

  function prev() {
    if (stepIndex <= 0) return;
    stepIndex -= 1;
    refresh();
  }

  function openHelp() {
    helpOpen = true;
    setText(els.guideHelpBody, helpText(facts));
    if (els.guideHelp) els.guideHelp.hidden = false;
  }

  function closeHelp() {
    helpOpen = false;
    if (els.guideHelp) els.guideHelp.hidden = true;
  }

  /* 说明卡上的「从头走一遍」：回到第一步的分步引导 */
  function replay() {
    closeHelp();
    autoTried = true;
    openSteps(0);
  }

  /* 每次房间快照到达时叫一次：判断是不是练习房、要不要自动弹、当前步的目标出现了没有 */
  function sync(s) {
    const practice = !!s && !!s.practice;
    if (els.btnGuideHelp) els.btnGuideHelp.hidden = !practice;
    if (!practice) {
      // 不是练习房就收起来，但不写「已看过」：不是练习房的人不该被标记成看过
      if (stepsOpen) closeSteps(false);
      return;
    }
    facts = guideFacts(s);
    if (!stepsOpen && !helpOpen && !autoTried) {
      autoTried = true;
      if (!hasSeen()) { openSteps(0); return; }
    }
    if (stepsOpen) refresh();
  }

  /* 接线：引导这一摊的按钮都是它自己的（共享的 wiring.mjs 里不许出现练习房的东西） */
  on(els.btnGuideHelp, 'click', openHelp);
  on(els.guideNext, 'click', next);
  on(els.guidePrev, 'click', prev);
  on(els.guideSkip, 'click', () => closeSteps(true));
  on(els.guideDot, 'click', () => { waitingOpen = true; refresh(); });
  on(els.guideHelpClose, 'click', closeHelp);
  on(els.guideHelpReplay, 'click', replay);
  on(els.guideHelp, 'click', (e) => { if (e.target === els.guideHelp) closeHelp(); });
  if (typeof document !== 'undefined') {
    on(document, 'keydown', (e) => {
      if (e.key !== 'Escape' && e.code !== 'Escape') return;
      if (helpOpen) { closeHelp(); return; }
      if (stepsOpen) closeSteps(true);
    });
  }

  return {
    sync,
    openHelp,
    closeHelp,
    replay,
    next,
    prev,
    skip: () => closeSteps(true),
    isOpen: () => stepsOpen,
    isHelpOpen: () => helpOpen,
  };
}
