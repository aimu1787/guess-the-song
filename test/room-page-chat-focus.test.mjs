// 点那颗「聊天」圆钮展开聊天框时，焦点要落进聊天输入框。
//
// 缝：事件接线（js/room-page/wiring.mjs 的 bindEvents）—— 点圆钮 / 点「收起」钮 / 点提示条。
// 替身：document / window / els / hooks。替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   展开聊天框的人是想说话 —— 展开完还得再点一下输入框才能打字，多一次点击。
//   Alt+T 展开时早就把焦点放进去了（键盘快捷键那条路），鼠标这条路却一直没有，
//   两边不一致很容易在重构里被抹掉（改 Alt+T 那段时顺手把共用逻辑抽掉就露馅了）。
//
// 一条相反的口径也要钉住：点右下角那条提示展开的**不聚焦** ——
// 那是「看一眼别人说了什么」，弹软键盘会把刚展开的聊天记录挡住。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { bindEvents } = await import('../js/room-page/wiring.mjs');

/* —— 假的 document / window —— */
function mkDom() {
  const handlers = { document: {}, window: {} };
  const doc = {
    addEventListener(type, fn) { (handlers.document[type] ||= []).push(fn); },
    activeElement: null,
  };
  const win = {
    innerWidth: 390,          // 手机竖屏（窄屏）：两块面板默认收着
    addEventListener(type, fn) { (handlers.window[type] ||= []).push(fn); },
  };
  return { doc, win, handlers };
}

// 一颗能真的点一下的按钮：click() 把注册在它身上的 click 处理器跑一遍
function mkBtn(extra = {}) {
  const handlers = [];
  return {
    hidden: false,
    addEventListener(type, fn) { if (type === 'click') handlers.push(fn); },
    click() { for (const fn of handlers) fn({ type: 'click', preventDefault() {}, target: null }); },
    ...extra,
  };
}

/**
 * 一套接线。
 * @param {object} o
 * @param {boolean} [o.floatOpen] 聊天框一开始开着吗
 */
function mkWiring({ floatOpen = false } = {}) {
  const { doc, win, handlers } = mkDom();
  globalThis.document = doc;
  globalThis.window = win;

  const chatInput = {
    focused: false,
    focus() { this.focused = true; },
    addEventListener() {},
  };
  const els = {
    floatPanel: mkBtn({ hidden: !floatOpen }),
    btnFloatOpen: mkBtn({ hidden: floatOpen }),
    btnFloatToggle: mkBtn({ hidden: !floatOpen }),
    toast: mkBtn({ hidden: true }),
    chatGame: mkBtn({ scrollTop: 0, scrollHeight: 0 }),
    chatInGame: chatInput,
    scoreBoard: mkBtn({ hidden: true }),
    btnScoreOpen: mkBtn({ hidden: true }),
    btnScoreToggle: mkBtn({ hidden: true }),
  };

  const calls = [];
  bindEvents({
    els,
    page: { state: null, leaveRoom() {}, setBackToLobby() {}, refresh() {} },
    hooks: {
      getRoomId: () => 'r1',
      getPid: () => 'p1',
      getState: () => null,
      getPlayer: () => null,
      api: async () => ({ ok: true }),
      setStatus() {}, applyState() {}, leaveRoom() {}, submitGuess() {},
      onGuessHistoryKey: () => false, toggleChorusPause() {}, syncToastBottom() {},
      pushLocalLine() {}, renderChat() {}, setSettleStopped() {}, unlockSfx() {},
      isScoreOpen: () => false,
      isScoreInRoom: () => true,
      showScoreBoard: (open) => { calls.push(['score', open]); },
      showFloatPanel: (open) => { calls.push(['float', open]); els.floatPanel.hidden = !open; },
    },
    view: { homeHref: './solo' },
  });

  return { handlers, els, calls, chatInput };
}

let savedDocument, savedWindow;

beforeEach(() => {
  savedDocument = globalThis.document;
  savedWindow = globalThis.window;
});

afterEach(() => {
  globalThis.document = savedDocument;
  globalThis.window = savedWindow;
});

describe('展开聊天框就把焦点放进输入框', () => {
  test('点那颗「聊天」圆钮：展开 + 焦点落进输入框', () => {
    const { els, calls, chatInput } = mkWiring({ floatOpen: false });
    els.btnFloatOpen.click();
    assert.deepEqual(calls, [['float', true]], '圆钮要点开聊天框');
    assert.equal(chatInput.focused, true, '展开之后焦点没落进输入框：还得再点一下才能打字');
  });

  test('点「收起」钮（这时面板开着）：收起来，不抢焦点', () => {
    const { els, calls, chatInput } = mkWiring({ floatOpen: true });
    els.btnFloatToggle.click();
    assert.deepEqual(calls, [['float', false]]);
    assert.equal(chatInput.focused, false, '收起时不该抢焦点（正在打的字会被拽走）');
  });

  test('面板收着时点「收起」钮：那是要重新展开 —— 展开就聚焦', () => {
    const { els, calls, chatInput } = mkWiring({ floatOpen: false });
    els.btnFloatToggle.click();
    assert.deepEqual(calls, [['float', true]]);
    assert.equal(chatInput.focused, true);
  });

  test('点右下角那条提示：展开，但不聚焦（那是「看一眼」）', () => {
    const { els, calls, chatInput } = mkWiring({ floatOpen: false });
    els.toast.click();
    assert.deepEqual(calls, [['float', true]], '点提示条要展开聊天框');
    assert.equal(chatInput.focused, false, '点提示条是去看消息，不该弹软键盘挡住聊天记录');
  });
});
