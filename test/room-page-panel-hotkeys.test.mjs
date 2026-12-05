// GTS-15：Alt+T 展开 / 收起聊天框，Alt+S 展开 / 收起分数榜。
//
// 缝：事件接线的公开接口 —— bindEvents()（两页共用的那一份真身）+ js/hotkeys.mjs 的键位表。
// 观察的是「按了键之后，这两块面板开没开、焦点有没有落进聊天输入框」。
// 不开浏览器：document / window 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   ① 这两条是本项目第一批「Alt + 字母」的键位，而 macOS 上 Option+T 打出来的是「≈」、
//      Option+S 是「ß」—— 认错了字符就等于「按了没反应」，所以必须按物理键位（e.code）认。
//   ② 「焦点在输入框里也照样响应」是它们跟别的快捷键唯一的不同，也最容易在重构时被抹掉：
//      别的键在输入框里都直接返回，唯独这两条要吃掉。
//   ③ 前提条件（还没进房 / 结算浮层盖着 / 分数榜不存在）各有一条岔路，选错了就是
//      「在大厅里按 Alt+S 把不存在的分数榜打开」或「结算页上把面板抽走」。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { bindEvents } = await import('../js/room-page/wiring.mjs');
const { hotkeyDisplay, isHotkey } = await import('../js/hotkeys.mjs');

/* ------------------------------------------------------------------ *
 * 一、键位表：这两条认的是物理键位
 * ------------------------------------------------------------------ */

describe('Alt+T / Alt+S 的键位', () => {
  function key(over = {}) {
    return {
      code: '', key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
      repeat: false, target: null,
      preventDefault() {}, ...over,
    };
  }

  test('按物理键位认：macOS 上 Option+T 是「≈」、Option+S 是「ß」也算', () => {
    assert.equal(isHotkey(key({ code: 'KeyT', key: '≈', altKey: true }), 'room.toggleChat'), true);
    assert.equal(isHotkey(key({ code: 'KeyS', key: 'ß', altKey: true }), 'room.toggleScore'), true);
  });

  test('只有 Alt 才算：光按字母不算，加上 Ctrl/⌘/Shift 也不算', () => {
    assert.equal(isHotkey(key({ code: 'KeyT', key: 't' }), 'room.toggleChat'), false);
    assert.equal(isHotkey(key({ code: 'KeyT', key: 't', altKey: true, ctrlKey: true }), 'room.toggleChat'), false);
    assert.equal(isHotkey(key({ code: 'KeyT', key: 't', altKey: true, metaKey: true }), 'room.toggleChat'), false);
    assert.equal(isHotkey(key({ code: 'KeyT', key: 't', altKey: true, shiftKey: true }), 'room.toggleChat'), false);
    assert.equal(isHotkey(key({ code: 'KeyS', key: 's' }), 'room.toggleScore'), false);
  });

  test('两条互不串：Alt+T 不开分数榜，Alt+S 不开聊天框', () => {
    assert.equal(isHotkey(key({ code: 'KeyT', key: 't', altKey: true }), 'room.toggleScore'), false);
    assert.equal(isHotkey(key({ code: 'KeyS', key: 's', altKey: true }), 'room.toggleChat'), false);
  });

  test('显示名就是徽章上写的那两个', () => {
    assert.equal(hotkeyDisplay('room.toggleChat'), 'Alt + T');
    assert.equal(hotkeyDisplay('room.toggleScore'), 'Alt + S');
  });
});

/* ------------------------------------------------------------------ *
 * 二、接线：按了键之后面板开没开
 * ------------------------------------------------------------------ */

// 假的 document / window：只接住事件，谁注册了就记下来
function mkDom() {
  const handlers = { document: {}, window: {} };
  const doc = { addEventListener(type, fn) { (handlers.document[type] ||= []).push(fn); } };
  const win = {
    innerWidth: 1280,
    addEventListener(type, fn) { (handlers.window[type] ||= []).push(fn); },
  };
  return { doc, win, handlers };
}

// 一次按键发给所有挂在 document 上的 keydown 处理器（wiring.mjs 挂了五六个）
function press(handlers, ev) {
  for (const fn of handlers.document.keydown || []) fn(ev);
}

function keyEvent(over = {}) {
  return {
    code: '', key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
    repeat: false, target: null, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...over,
  };
}

/**
 * 一套接线。
 * @param {object} opts
 * @param {boolean} [opts.inRoom]   还在房间里？默认在。
 * @param {boolean} [opts.settle]   结算浮层盖着？
 * @param {boolean} [opts.scoreInRoom] 分数榜此刻在不在房间里？
 * @param {boolean} [opts.scoreOpen]   分数榜此刻展开着？
 * @param {boolean} [opts.floatOpen]   聊天框此刻展开着？
 */
function mkWiring({ inRoom = true, settle = false, scoreInRoom = true, scoreOpen = false, floatOpen = false } = {}) {
  const { doc, win, handlers } = mkDom();
  globalThis.document = doc;
  globalThis.window = win;

  const chatInput = { focused: false, focus() { this.focused = true; }, addEventListener() {} };
  // 每个元素都得像个能被 addEventListener 的节点（wiring.mjs 的 on() 直接调它）
  const el = (extra = {}) => ({ hidden: false, addEventListener() {}, ...extra });
  const els = {
    status: el({ textContent: '' }),
    toast: el({ hidden: true }),
    settleVeil: el({ hidden: !settle }),
    floatPanel: el({ hidden: !floatOpen }),
    chatGame: el({ scrollTop: 0, scrollHeight: 0 }),
    chatInGame: chatInput,
    scoreBoard: el({ hidden: true }),
  };

  const calls = [];
  const page = {
    state: null,
    leaveRoom() {},
    setBackToLobby() {},
    refresh() {},
  };

  bindEvents({
    els,
    page,
    hooks: {
      getRoomId: () => (inRoom ? 'r1' : ''),
      getPid: () => 'p1',
      getState: () => null,
      getPlayer: () => null,
      api: async () => ({ ok: true }),
      setStatus: () => {},
      applyState: () => {},
      leaveRoom: () => {},
      submitGuess: () => {},
      onGuessHistoryKey: () => false,
      toggleChorusPause: () => {},
      syncToastBottom: () => {},
      pushLocalLine: () => {},
      renderChat: () => {},
      setSettleStopped: () => {},
      unlockSfx: () => {},
      isScoreOpen: () => scoreOpen,
      isScoreInRoom: () => scoreInRoom,
      showScoreBoard: (open) => { calls.push(['score', open]); },
      showFloatPanel: (open) => { calls.push(['float', open]); },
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

describe('Alt+T：聊天框的开与关', () => {
  test('收着的时候按：打开', () => {
    const { handlers, calls } = mkWiring({ floatOpen: false });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    assert.deepEqual(calls, [['float', true]]);
  });

  test('开着的时候按：收起', () => {
    const { handlers, calls } = mkWiring({ floatOpen: true });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    assert.deepEqual(calls, [['float', false]]);
  });

  test('打开时焦点落进聊天输入框（可以直接打字，回车就发）', () => {
    const { handlers, chatInput } = mkWiring({ floatOpen: false });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    assert.equal(chatInput.focused, true);
  });

  test('收起时不抢焦点（输入框里正在打的字不该被拽走）', () => {
    const { handlers, chatInput } = mkWiring({ floatOpen: true });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    assert.equal(chatInput.focused, false);
  });

  test('焦点在输入框里也照样响应（这两条键唯一的不同）', () => {
    const { handlers, calls } = mkWiring({ floatOpen: false });
    const input = { tagName: 'INPUT' };
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true, target: input }));
    assert.deepEqual(calls, [['float', true]]);
  });

  test('按住的第二次不算（只认第一次）', () => {
    const { handlers, calls } = mkWiring({ floatOpen: false });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true, repeat: true }));
    assert.equal(calls.length, 1);
  });

  test('还没进房：不响应，也不吃掉这个键', () => {
    const { handlers, calls } = mkWiring({ inRoom: false });
    const ev = keyEvent({ code: 'KeyT', key: '≈', altKey: true });
    press(handlers, ev);
    assert.deepEqual(calls, []);
    assert.equal(ev.defaultPrevented, false);
  });

  test('结算浮层盖着：不响应', () => {
    const { handlers, calls } = mkWiring({ settle: true });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    assert.deepEqual(calls, []);
  });

  test('这个键被吃掉：浏览器不会顺手打出一个字符', () => {
    const { handlers } = mkWiring({});
    const ev = keyEvent({ code: 'KeyT', key: '≈', altKey: true });
    press(handlers, ev);
    assert.equal(ev.defaultPrevented, true);
  });
});

describe('Alt+S：分数榜的开与关', () => {
  test('收着的时候按：打开', () => {
    const { handlers, calls } = mkWiring({ scoreOpen: false });
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    assert.deepEqual(calls, [['score', true]]);
  });

  test('开着的时候按：收起', () => {
    const { handlers, calls } = mkWiring({ scoreOpen: true });
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    assert.deepEqual(calls, [['score', false]]);
  });

  test('分数榜不存在（大厅 / 练习模式）：不响应', () => {
    const { handlers, calls } = mkWiring({ scoreInRoom: false });
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    assert.deepEqual(calls, []);
  });

  test('焦点在输入框里也照样响应', () => {
    const { handlers, calls } = mkWiring({ scoreOpen: false });
    const input = { tagName: 'TEXTAREA' };
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true, target: input }));
    assert.deepEqual(calls, [['score', true]]);
  });

  test('按住的第二次不算', () => {
    const { handlers, calls } = mkWiring({ scoreOpen: false });
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true, repeat: true }));
    assert.equal(calls.length, 1);
  });

  test('还没进房：不响应', () => {
    const { handlers, calls } = mkWiring({ inRoom: false });
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    assert.deepEqual(calls, []);
  });

  test('结算浮层盖着：不响应', () => {
    const { handlers, calls } = mkWiring({ settle: true });
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    assert.deepEqual(calls, []);
  });
});

describe('两块面板互不影响', () => {
  test('Alt+T 不碰分数榜，Alt+S 不碰聊天框', () => {
    const { handlers, calls } = mkWiring({ floatOpen: false, scoreOpen: false });
    press(handlers, keyEvent({ code: 'KeyT', key: '≈', altKey: true }));
    press(handlers, keyEvent({ code: 'KeyS', key: 'ß', altKey: true }));
    assert.deepEqual(calls, [['float', true], ['score', true]]);
  });
});
