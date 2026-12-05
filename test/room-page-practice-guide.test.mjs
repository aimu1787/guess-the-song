// GTS-38：第一次进练习模式时的界面操作与流程引导（ADR-0019）。
//
// 缝：页面运行时的公开接口 ——
//   createGuide({ els, seen, markSeen }) 的 sync(快照) / next() / prev() / skip()
//   / openHelp() / closeHelp() / replay()
// 不开浏览器：window / els 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么这是毛病（不写引导的后果）：
//   练习模式是单排模式的一个节奏档位（ADR-0015）：一个人开练、一题 30 秒、每 10 秒
//   一段、每段只放 3 秒、不计分、没有首数上限、副歌循环着当答案放。这些规则全在服务端，
//   页面上一个字都没说 ⇒ 第一次进练习房的人不知道该往哪写歌名、不知道「重播」是干嘛的、
//   不知道副歌里为什么要点「进入下一首」。
//
// 这套测试盯住几件事：
//   ① 「首次」是本机一次（localStorage 标记），不是每个房间一次；
//   ② 进房那一刻页面上一个按钮都还没出现（猜歌框要等 guessing、副歌面板要等 chorus）
//      ⇒ 引导必须跟相位走：目标没出现就收成小点，出现了才展开并描边；
//   ③ 规则里的时长一个都不许写死在客户端（不变量 13）：全部从快照取。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window = { innerWidth: 1200, innerHeight: 800 };

const { createGuide, guideFacts, GUIDE_STEPS } = await import('../js/room-page/guide.mjs');

/* —— 替身 —— */

const mkText = () => {
  let value = '';
  return {
    get textContent() { return value; },
    set textContent(v) { value = String(v); },
  };
};

const mkClassList = () => {
  const set = new Set();
  return {
    set,
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
};

/* 能被量出大小的元素：hidden 时量出来是 0（跟浏览器一样） */
const mkEl = (hidden = false) => {
  const el = {
    hidden,
    textContent: '',
    disabled: false,
    classList: mkClassList(),
    style: {},
    offsetWidth: 300,
    offsetHeight: 200,
    tagName: 'BUTTON',
    focused: 0,
    getBoundingClientRect() {
      if (el.hidden) return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 };
      return { top: 100, left: 100, width: 120, height: 40, bottom: 140, right: 220 };
    },
    focus() { el.focused += 1; },
    addEventListener(type, fn) { (el.handlers ||= {})[type] = fn; },
  };
  return el;
};

const mkEls = () => ({
  btnGuideHelp: mkEl(true),
  guideCard: mkEl(true),
  guideTitle: mkText(),
  guideBody: mkText(),
  guideMeta: mkText(),
  guidePrev: mkEl(),
  guideNext: mkEl(),
  guideSkip: mkEl(),
  guideDot: mkEl(true),
  guideHelp: mkEl(true),
  guideHelpBody: mkText(),
  guideHelpReplay: mkEl(),
  guideHelpClose: mkEl(),
  // 被指的那几个目标
  guessInput: mkEl(),
  btnReplay: mkEl(),
  btnGiveUp: mkEl(),
  readyBtn: mkEl(),
  btnLeave: mkEl(),
});

/* 练习房的快照：30 秒一题 / 每 10 秒一段 / 每段放 3 秒（ADR-0015 / ADR-0023） */
const practiceSnap = (over = {}) => ({
  tempo: 'short',
  practice: true,
  phase: 'starting',
  roundMs: 30000,
  segmentMs: 10000,
  soloDur: 3,
  ...over,
});

/* 页面上的按钮什么时候露出来，是相位说了算（arena.mjs 的 renderArena）：
   猜歌框/重播/放弃只在 guessing，「进入下一首」只在 chorus。 */
const applyPhase = (els, phase) => {
  const guessing = phase === 'guessing';
  els.guessInput.hidden = !guessing;
  els.btnReplay.hidden = !guessing;
  els.btnGiveUp.hidden = !guessing;
  els.readyBtn.hidden = phase !== 'chorus';
};

const mkGuide = (opts = {}) => {
  const els = opts.els || mkEls();
  const seen = opts.seen || (() => false);
  let marked = 0;
  const guide = createGuide({ els, seen, markSeen: () => { marked += 1; } });
  const snap = (s) => { applyPhase(els, s && s.phase); guide.sync(s); };
  return { els, guide, snap, marked: () => marked };
};

/* —— 测试 —— */

describe('GTS-38 · 练习模式的新手引导（ADR-0019）', () => {
  test('首次进练习房：自动弹第一张卡（纯文字规则步，不指按钮）', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap());

    assert.equal(guide.isOpen(), true, '第一次进练习房该自动弹引导');
    assert.equal(els.guideCard.hidden, false, '规则步的卡片该露出来');
    assert.equal(els.guideTitle.textContent, '练习模式怎么玩');
    assert.equal(GUIDE_STEPS[0].target, null, '第一步不指任何按钮：进房那一刻页面上一个按钮都还没出现');
  });

  test('规则文案里的时长全部来自快照，客户端一个都不写死', () => {
    const { els, snap } = mkGuide();

    snap(practiceSnap());

    const body = els.guideBody.textContent;
    assert.match(body, /一题 30 秒/, '题长来自快照的 roundMs');
    assert.match(body, /每 10 秒换一段/, '段长来自快照的 segmentMs');
    assert.match(body, /一共 3 段/, '段数是 roundMs ÷ segmentMs 算出来的');
    assert.match(body, /每段只放 3 秒/, '每段放多久来自快照的 soloDur');
    assert.match(body, /不计分/, '练习不计分（ADR-0015）');
    assert.match(body, /没有首数上限/, '练习没有首数上限（ADR-0015）');
  });

  test('快照给的节奏变了，文案跟着变（不是写死的 30/10/3）', () => {
    const f = guideFacts({ roundMs: 60000, segmentMs: 20000, soloDur: 3 });
    assert.equal(f.roundSec, 60);
    assert.equal(f.segSec, 20);
    assert.equal(f.segCount, 3);

    const g = guideFacts({ roundMs: null, segmentMs: undefined, soloDur: 0 });
    assert.equal(g.roundSec, null, '服务端还没算出来的时长就留空，别拿 0 冒充');
    assert.equal(g.segSec, null);
    assert.equal(g.clipSec, null);
  });

  test('本机已经看过：不再自动弹（想看用顶栏的「?」）', () => {
    const { els, snap, guide } = mkGuide({ seen: () => true });

    snap(practiceSnap());

    assert.equal(guide.isOpen(), false, '看过就不该再自动弹');
    assert.equal(els.guideCard.hidden, true);
    assert.equal(els.btnGuideHelp.hidden, false, '但顶栏那颗「?」要在');
  });

  test('不是练习房：不弹，「?」也藏着', () => {
    const { els, snap, guide } = mkGuide();

    snap({ tempo: 'mid', practice: false, phase: 'lobby' });

    assert.equal(guide.isOpen(), false, '普通单排房不该弹练习模式的引导');
    assert.equal(els.btnGuideHelp.hidden, true, '「?」是练习模式专属的');
  });

  test('目标还没出现：卡片收成一颗小点（进房那一刻的猜歌框还没露）', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap({ phase: 'starting' }));
    guide.next();   // 第 2 步指猜歌框：这会儿还没出现

    assert.equal(els.guideCard.hidden, true, '目标不在就别挡着页面');
    assert.equal(els.guideDot.hidden, false, '收成一颗小点，等它出现');
  });

  test('点了那颗小点：卡片回来，但不描边（目标还没出来，没东西可描）', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap({ phase: 'starting' }));
    guide.next();
    els.guideDot.handlers.click();

    assert.equal(els.guideCard.hidden, false, '点了小点就该把卡片叫回来');
    assert.equal(els.guessInput.classList.contains('guide-hl'), false, '目标还没出来，不能描边');
    assert.match(els.guideMeta.textContent, /还没出来/, '要说清楚在等什么');

    // 目标一出来就恢复正常：展开、描边
    snap(practiceSnap({ phase: 'guessing' }));
    assert.equal(els.guessInput.classList.contains('guide-hl'), true);
    assert.equal(els.guideDot.hidden, true);
  });

  test('目标出现了：卡片展开并给目标描边', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap({ phase: 'starting' }));
    guide.next();
    assert.equal(els.guideCard.hidden, true);

    // 第一题开始 ⇒ 猜歌框露出来了
    snap(practiceSnap({ phase: 'guessing' }));

    assert.equal(els.guideCard.hidden, false, '目标出现了就把卡片展开');
    assert.equal(els.guideDot.hidden, true, '小点收起来');
    assert.equal(els.guideTitle.textContent, '在这里写歌名');
    assert.equal(els.guessInput.classList.contains('guide-hl'), true, '被指的那颗按钮要有描边');
  });

  test('副歌那一步要等到副歌真的出现（等副歌最长 30 秒）', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap({ phase: 'guessing' }));
    guide.next(); // 猜歌框
    guide.next(); // 重播
    guide.next(); // 放弃
    guide.next(); // 进入下一首（要等副歌）
    assert.equal(els.guideCard.hidden, true, '副歌还没到，先收成小点');

    snap(practiceSnap({ phase: 'chorus' }));
    assert.equal(els.guideCard.hidden, false, '副歌到了就展开');
    assert.equal(els.readyBtn.classList.contains('guide-hl'), true);
  });

  test('相位往前走了一步：引导自动跟到后面那步（不再卡在「按钮还没出来」上）', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap({ phase: 'guessing' }));
    guide.next(); // 猜歌框
    guide.next(); // 重播
    guide.next(); // 放弃
    assert.equal(els.guideTitle.textContent, '实在猜不出来', '这一步的按钮在就指着它');

    // 这一题时间到 ⇒ 进了副歌：「放弃」没了，「进入下一首」出来了
    snap(practiceSnap({ phase: 'chorus' }));

    assert.equal(els.guideTitle.textContent, '换下一首', '引导跟到副歌那一步');
    assert.equal(els.readyBtn.classList.contains('guide-hl'), true, '指着「进入下一首」');
    assert.equal(els.guideCard.hidden, false);
  });

  test('「上一步」能退回去，「下一步」能往前走', () => {
    const { els, snap, guide } = mkGuide();

    snap(practiceSnap({ phase: 'guessing' }));
    guide.next();
    assert.equal(els.guideTitle.textContent, '在这里写歌名');

    guide.prev();
    assert.equal(els.guideTitle.textContent, '练习模式怎么玩');
    assert.equal(els.guidePrev.disabled, true, '第一步没有上一步了');

    guide.next();
    guide.next();
    assert.equal(els.guideTitle.textContent, '没听清？再听一遍');
  });

  test('最后一步点「知道了」：卡片关掉，并写上「已看过」', () => {
    const { els, snap, guide, marked } = mkGuide();

    snap(practiceSnap({ phase: 'guessing' }));
    for (let i = 0; i < GUIDE_STEPS.length - 1; i += 1) guide.next();
    assert.equal(els.guideNext.textContent, '知道了', '最后一步的按钮换个说法');

    guide.next();

    assert.equal(guide.isOpen(), false);
    assert.equal(els.guideCard.hidden, true);
    assert.equal(marked(), 1, '走完了就算看过');
  });

  test('没走完就关掉也算「已看过」（下次不再自动弹）', () => {
    const { snap, guide, marked } = mkGuide();

    snap(practiceSnap());
    guide.skip();

    assert.equal(guide.isOpen(), false);
    assert.equal(marked(), 1, '跳过也算看过');
  });

  test('顶栏「?」打开一张完整说明卡，卡上能「从头走一遍」', () => {
    const { els, snap, guide } = mkGuide({ seen: () => true });

    snap(practiceSnap());
    guide.openHelp();

    assert.equal(els.guideHelp.hidden, false, '说明卡该露出来');
    const text = els.guideHelpBody.textContent;
    assert.match(text, /一题 30 秒/);
    assert.match(text, /重播/);
    assert.match(text, /放弃/);
    assert.match(text, /进入下一首/);
    assert.match(text, /不计分/);

    guide.replay();
    assert.equal(els.guideHelp.hidden, true, '重放之前先把说明卡收起来');
    assert.equal(guide.isOpen(), true, '「从头走一遍」回到分步引导');
    assert.equal(els.guideTitle.textContent, '练习模式怎么玩');
  });

  test('关掉说明卡不写「已看过」（看说明卡不该把标记写掉）', () => {
    const { snap, guide, marked } = mkGuide({ seen: () => true });

    snap(practiceSnap());
    guide.openHelp();
    assert.equal(guide.isHelpOpen(), true);
    guide.closeHelp();

    assert.equal(guide.isHelpOpen(), false);
    assert.equal(marked(), 0, '看说明卡不该把「已看过」写掉');
  });

  // 假 DOM 看不见 display ⇒ 「hidden 到底藏没藏住」只能对账样式表。
  // 这颗「?」在非练习房里必须消失，而 .iconbtn 写了 display:inline-flex
  // ⇒ 会盖掉浏览器默认的 [hidden]{display:none} ⇒ 样式表里必须有守卫那条。
  // 守卫放在 css/app.css（三个页面共用那份）里，房间页自己也加载它 ⇒ 一处就够。
  test('样式表：顶栏「?」与引导自己的元素都有 [hidden] 守卫', () => {
    const appCss = readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
    const onlineCss = readFileSync(new URL('../css/online.css', import.meta.url), 'utf8');
    const guard = (css, sel) => {
      const re = new RegExp(sel.replace(/[.[\]()*+?^$|\\]/g, '\\$&') + '\\s*\\{[^}]*display\\s*:\\s*none');
      return re.test(css);
    };
    assert.ok(guard(appCss, '.iconbtn[hidden]'), '.iconbtn[hidden] 必须 display:none（否则「?」在普通房里也露着；单机页的「纠错」钮同样靠它）');
    assert.ok(guard(onlineCss, '.guidecard[hidden]'), '引导卡片要能被 hidden 收起来');
    assert.ok(guard(onlineCss, '.guidedot[hidden]'), '小圆点要能被 hidden 收起来');
    assert.ok(guard(onlineCss, '.guidehelp[hidden]'), '说明卡要能被 hidden 收起来');
  });
});
