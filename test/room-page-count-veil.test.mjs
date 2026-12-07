// ADR-0038：「正在加载中…」那一层，任何时候都不弹。
//
// 用户原话（2026-12-06）：「进入猜歌页面后请求后面片段的 audio 时，不要弹出「正在加载中...」的遮罩」
// 与拍板（2026-12-06）：遮罩「任何时候都不弹」。
//
// 缝：页面自己的一层 —— js/room-page/countdown.mjs 的 updateCountVeil()。
// els 与 sfx 都是替身，替的是浏览器环境，不是产品代码。
// 判据只看那一层藏没藏、上面写的什么字。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { createCountdown } = await import('../js/room-page/countdown.mjs');

function mkEls() {
  const cls = new Set();
  const el = (hidden = false) => ({
    hidden,
    textContent: '',
    classList: {
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
      contains: (c) => cls.has(c),
      toggle: (c, on) => { if (on) cls.add(c); else cls.delete(c); },
    },
  });
  const els = {
    countVeil: el(true),
    countNum: el(),
    countCap: el(),
    btnCancelReady: el(true),
  };
  els.classes = cls;
  return els;
}

// 一份快照：倒计时都当成「已经数完」（left <= 0）
function snap(over = {}) {
  const past = Date.now() - 1000;
  return {
    phase: 'starting',
    countdownUntil: past,
    nextSongAt: 0,
    loadedCount: 1,
    serverNow: Date.now(),
    ...over,
  };
}

function run(s) {
  const els = mkEls();
  const beeps = [];
  const sfx = { tick: () => beeps.push('tick'), go: () => beeps.push('go') };
  createCountdown().updateCountVeil(s, { els, sfx });
  return { els, beeps };
}

describe('ADR-0038 · 「正在加载中…」任何时候都不弹', () => {
  test('单排的开场倒计时数完（starting）：不弹「正在加载中」', () => {
    // 旧口径：starting 阶段一律弹「正在加载中…」⇒ 弱网下这一题的 45 秒还没开始，
    // 猜歌条也点不着（那正是用户骂的那件事）。
    const { els } = run(snap({ phase: 'starting' }));
    assert.equal(els.countVeil.hidden, true, 'starting 阶段不许弹加载遮罩');
    assert.equal(els.classes.has('loading'), false, '也不许带 loading 类');
  });

  test('猜歌阶段（guessing）：不弹「正在加载中」（ADR-0002）', () => {
    const { els } = run(snap({ phase: 'guessing' }));
    assert.equal(els.countVeil.hidden, true, '猜歌阶段不许弹加载遮罩');
  });

  test('拍卖的出价/认领阶段：也不弹', () => {
    // 这一层不许一刀切掉：拍卖那 10 秒里要能点「出价」⇒ 以前是 soft（pointer-events:none）。
    // 现在连 soft 都不用了（ADR-0038）：任何时候都不弹 ⇒ 出价条永远点得到。
    const { els } = run(snap({ phase: 'bidding' }));
    assert.equal(els.countVeil.hidden, true, '拍卖阶段不许弹加载遮罩');
    assert.equal(els.classes.has('loading'), false);
    assert.equal(els.classes.has('soft'), false);
  });

  test('副歌里「即将进入下一首」那 3 秒：照常数 3/2/1', () => {
    const { els } = run(snap({
      phase: 'chorus',
      nextSongAt: Date.now() + 2500,
    }));
    assert.equal(els.countVeil.hidden, false, '那 3 秒要有倒计时');
    assert.equal(els.countNum.textContent, '3', '该数 3');
    assert.equal(els.countCap.textContent, '即将进入下一首');
    assert.equal(els.classes.has('loading'), false, '倒计时这一层不带 loading 类');
  });

  test('副歌里那 3 秒数完：也不弹「正在加载中」', () => {
    // 服务端这时可能还在等下一首的字节（ADR-0017 / ADR-0018）⇒ 那是**服务端**的事，
    // 页面不拿遮罩压着（ADR-0038）：弹出来只会把「还在等别人」演成「卡住了」。
    const { els } = run(snap({
      phase: 'chorus',
      nextSongAt: Date.now() - 100,
      nextLoadedCount: 0,
    }));
    assert.equal(els.countVeil.hidden, true, '副歌里数完那 3 秒不许弹加载遮罩');
  });

  test('开局那 3 秒：照常数 3/2/1（这层还在）', () => {
    const { els } = run(snap({
      phase: 'starting',
      countdownUntil: Date.now() + 2500,
    }));
    assert.equal(els.countVeil.hidden, false, '开局那 3 秒要有倒计时');
    assert.equal(els.countNum.textContent, '3');
    assert.equal(els.countCap.textContent, '大家都准备好了，比赛开始');
  });

  test('正在开局（ADR-0045）：后台开局那不到一秒里给一层遮罩', () => {
    // 大家都点完「准备」⇒ 服务端在后台开局（曲库在验、歌在抽）⇒ 这层遮罩是
    // 告诉人「在开局了」，不是 ADR-0038 说的「正在加载中…」（那一层永远不弹）。
    const { els } = run(snap({ phase: 'lobby', startingUp: true }));
    assert.equal(els.countVeil.hidden, false, '该有遮罩');
    assert.equal(els.countNum.textContent, '', '这一层没有数字');
    assert.equal(els.countCap.textContent, '正在开局…');
    assert.equal(els.btnCancelReady.hidden, true, '开局那一下不许取消准备');
  });

  test('开局跑完（startingUp 落）：遮罩收起（倒计时还没到就什么都不弹）', () => {
    const { els } = run(snap({ phase: 'lobby', startingUp: false }));
    assert.equal(els.countVeil.hidden, true, '不该弹遮罩');
  });
});
