// GTS-2：Ctrl+Q 也要先弹确认框；按住不放只认第一次；结算页上它等于「离开房间」。
//
// 缝：事件接线的公开接口 —— bindEvents()（两页共用的那一份真身）。
// 观察的是「按 Ctrl+Q 之后弹了哪个确认框、发了哪个请求」。
// 不开浏览器：document / window / confirm / fetch 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   ① Ctrl+Q 有三条岔路：结算页上是「离开房间」，别的地方是「离开房间」，
//      而输入框里打字时必须什么都不做。岔路选错了就是「按 Ctrl+Q 把副歌停了」这种怪事。
//   ② 确认框是 GTS-2 补的：原来 Ctrl+Q 走的是不确认那条路（leaveRoom(false)）。
//      这条测试盯住「弹的是哪一句」—— 问错了对象就等于没问。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { createRoomPage } = await import('../js/room-page/page.mjs');
const { bindEvents } = await import('../js/room-page/wiring.mjs');

function mkText() {
  return { textContent: '', classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false } };
}

// 一颗按钮：click() 会真的把注册在它身上的 click 处理器跑一遍
function mkBtn() {
  const handlers = [];
  return {
    disabled: false,
    hidden: false,
    handlers,
    addEventListener(type, fn) { if (type === 'click') handlers.push(fn); },
    click() { for (const fn of handlers) fn({ type: 'click', preventDefault() {}, target: null }); },
  };
}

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

function keyEvent({ code = 'KeyQ', key = 'q', repeat = false } = {}) {
  return {
    ctrlKey: true, shiftKey: false, altKey: false, metaKey: false,
    code, key, repeat, target: null,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
}

// 把一次按键发给所有挂在 document 上的 keydown 处理器（wiring.mjs 挂了四五个）
function press(handlers, ev) {
  for (const fn of handlers.document.keydown || []) fn(ev);
}

function mkFetch() {
  const calls = [];
  globalThis.fetch = (path, opts) => {
    calls.push({ path, opts });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
  };
  return { calls };
}

// 一套页面 + 接线：settle = true 表示结算浮层盖在上面
function mkWiring({ settle = false } = {}) {
  const { doc, win, handlers } = mkDom();
  globalThis.document = doc;
  globalThis.window = win;

  const els = {
    status: mkText(),
    btnLeave: mkBtn(),
    btnQuitGame: mkBtn(),
    settleVeil: { hidden: !settle },
  };

  const page = createRoomPage({
    mode: 'solo',
    els,
    hooks: {
      getPid: () => 'p1',
      getRoomId: () => 'r1',
      homeHref: './solo',
      setIdentity: () => {},
      onEnterRoom: () => {},
      onEntered: () => {},
      onRejoin: () => {},
      clearKeys: () => {},
      clearIdentity: () => {},
    },
  });

  const apiCalls = [];
  bindEvents({
    els,
    page,
    hooks: {
      leaveRoom: page.leaveRoom,        // 真身：会弹确认框的那条路
      getRoomId: () => 'r1',
      getPid: () => 'p1',
      api: async (path, body) => { apiCalls.push({ path, body }); return { ok: true, left: true }; },
      setStatus: () => {},
      getPlayer: () => null,
      setSettleStopped: () => {},
      unlockSfx: () => {},
      getState: () => null,
      isScoreOpen: () => false,
      showScoreBoard: () => {},
      showFloatPanel: () => {},
      toggleChorusPause: () => {},
      syncToastBottom: () => {},
      pushLocalLine: () => {},
      renderChat: () => {},
      submitGuess: () => {},
    },
    view: { homeHref: './solo' },
  });

  return { handlers, els, page, apiCalls };
}

let savedFetch, savedConfirm, savedLocation, savedDocument, savedWindow;

beforeEach(() => {
  savedFetch = globalThis.fetch;
  savedConfirm = globalThis.confirm;
  savedLocation = globalThis.location;
  savedDocument = globalThis.document;
  savedWindow = globalThis.window;
  globalThis.location = { href: '' };
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  globalThis.confirm = savedConfirm;
  globalThis.location = savedLocation;
  globalThis.document = savedDocument;
  globalThis.window = savedWindow;
});

describe('GTS-2：Ctrl+Q 的三条岔路', () => {
  test('不在结算页：先问「确定离开这个房间吗？」', () => {
    const { handlers } = mkWiring({ settle: false });
    const asks = [];
    globalThis.confirm = (msg) => { asks.push(msg); return false; };
    const f = mkFetch();

    press(handlers, keyEvent());

    assert.equal(asks.length, 1);
    assert.equal(asks[0], '确定离开这个房间吗？');
    assert.equal(f.calls.length, 0);        // 点了「取消」就一步都不走
  });

  test('按住不放：只认第一次', () => {
    const { handlers } = mkWiring({ settle: false });
    let asks = 0;
    globalThis.confirm = () => { asks += 1; return false; };

    press(handlers, keyEvent());                       // 第一次：弹框
    press(handlers, keyEvent({ repeat: true }));       // 按住不放：忽略
    press(handlers, keyEvent({ repeat: true }));

    assert.equal(asks, 1);
  });

  test('结算页上：点的是「离开房间」那颗', () => {
    const { handlers, els } = mkWiring({ settle: true });
    globalThis.confirm = () => false;
    let clicked = 0;
    els.btnQuitGame.click = () => { clicked += 1; };

    press(handlers, keyEvent());

    assert.equal(clicked, 1);
  });

  test('结算页上：问的是「确定离开这个房间吗？」', () => {
    const { handlers, apiCalls } = mkWiring({ settle: true });
    const asks = [];
    globalThis.confirm = (msg) => { asks.push(msg); return false; };

    press(handlers, keyEvent());

    assert.equal(asks.length, 1);
    assert.equal(asks[0], '确定离开这个房间吗？');
    assert.equal(apiCalls.length, 0);       // 点了「取消」就不该发 rematch
  });
});
