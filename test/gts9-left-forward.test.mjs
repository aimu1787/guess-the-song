// GTS-9 客户端：服务端说「你被移出房间」时，房间页要把这句话递到页面（ADR-0035）。
//
// 缝：js/room-page/page.mjs 装配 createNet 时的 hooks 清单 ——
// 服务层（js/room-page/net.mjs）认得 `event: left`，会叫 `hooks.onLeft(reason)`；
// 房间页要是没把页面自己的 onLeft 递下去，被移出的人就只丢了身份，
// 还杵在结算页上不知道发生了什么（GTS-9 报的问题）。
//
// 不开浏览器：window / els / hooks / EventSource 都是替身，替的是浏览器环境，不是产品代码。

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// —— 假 sessionStorage / localStorage ——
const ss = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (ss.has(k) ? ss.get(k) : null),
  setItem: (k, v) => { ss.set(k, String(v)); },
  removeItem: (k) => { ss.delete(k); },
};
const ls = new Map();
globalThis.localStorage = {
  getItem: (k) => (ls.has(k) ? ls.get(k) : null),
  setItem: (k, v) => { ls.set(k, String(v)); },
  removeItem: (k) => { ls.delete(k); },
};

// —— 假 EventSource：能被人为地点燃一个事件 ——
let lastEs = null;
class FakeEventSource {
  constructor(url) { this.url = url; this.readyState = 1; this.listeners = new Map(); lastEs = this; }
  close() { this.readyState = 2; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  fire(type, data) {
    for (const fn of this.listeners.get(type) || []) fn({ data });
  }
}
globalThis.EventSource = FakeEventSource;

const { createRoomPage } = await import('../js/room-page/page.mjs');

function mkText() {
  let value = '';
  return {
    get textContent() { return value; },
    set textContent(v) { value = String(v); },
    className: '',
    disabled: false,
    hidden: false,
    innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
}

function mkEls() {
  return {
    status: mkText(),
    lobby: mkText(),
    arena: mkText(),
    mhead: mkText(),
    countdown: mkText(),
    btnLeave: mkText(),
  };
}

// 一份够用的房间页：页面自己的 hook 全是空实现（这一份只盯 onLeft 透传）
function mkPage(hooks = {}) {
  const events = [];
  const page = createRoomPage({
    mode: 'solo',
    els: mkEls(),
    hooks: {
      getPid: () => 'pA',
      getRoomId: () => 'room1234',
      homeHref: './',
      setIdentity: () => {},
      onEnterRoom: () => {},
      onEntered: () => {},
      onRejoin: () => {},
      clearKeys: () => events.push('clearKeys'),
      clearIdentity: () => {},
      onCredentialLost: () => events.push('credentialLost'),
      onLeft: (reason) => events.push(['left', reason]),
      updateCountVeil: () => {},
      getMyRematchVote: () => '',
      isInRoom: () => true,
      renderHeader: () => {},
      renderScoreBoard: () => {},
      renderChat: () => {},
      playLogSfx: () => {},
      renderLobby: () => {},
      renderArena: () => {},
      renderSettle: () => {},
      syncPlayback: () => {},
      maybeReplayTogether: () => {},
      ...hooks,
    },
  });
  return { page, events };
}

describe('GTS-9 · 客户端：被移出房间的人得知道', () => {
  beforeEach(() => { ss.clear(); ls.clear(); lastEs = null; });

  test('服务端递「left」事件 ⇒ 页面被告知为什么走（被移出 / 30 秒没选）', () => {
    const { page, events } = mkPage();
    page.connect();
    lastEs.fire('left', JSON.stringify({ reason: 'moved' }));

    const left = events.find((e) => Array.isArray(e) && e[0] === 'left');
    assert.ok(left, '房间页要把「left」递给页面（不然人杵在原地不知道怎么了）');
    assert.equal(left[1], 'moved', '把服务端给的理由原样递过去');
    assert.ok(events.includes('clearKeys'), '走之前先把记住的房间与身份清掉');
  });

  test('「30 秒没选」的理由也是原样递过去', () => {
    const { page, events } = mkPage();
    page.connect();
    lastEs.fire('left', JSON.stringify({ reason: 'timeout' }));
    const left = events.find((e) => Array.isArray(e) && e[0] === 'left');
    assert.ok(left);
    assert.equal(left[1], 'timeout');
  });
});
