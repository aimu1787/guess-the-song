// GTS-49（客户端这半边）：每个房间内的请求都带着凭据；凭据作废了就把人赶回建房页。
//
// 缝是房间页的服务层（js/room-page/net.mjs 的 api / connect / tryRejoin）
// 与存储层（js/room-page/storage.mjs 的 SS_SECRET）。
// 断言只看四件事：
//   ① 房间内的每个请求都带 x-player-secret；
//   ② 加房页那些「进房前」的请求不带（手里那把旧钥匙不该把建房页也锁死）；
//   ③ SSE 的地址里带凭据（EventSource 不能带自定义头）；
//   ④ 服务端说 401 ⇒ 清掉记住的房间与身份，并通知页面回建房页。
//
// 替身：sessionStorage / localStorage / fetch / EventSource —— 不开浏览器。

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// —— 假 sessionStorage / localStorage（存的是 JSON 字符串，跟 util.js 一个口径）——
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

const { SS_SECRET, SS_ROOM, SS_PID } = await import('../js/room-page/storage.mjs');
const { createNet } = await import('../js/room-page/net.mjs');

// —— 假 fetch：记下每次请求，按脚本回话 ——
let calls = [];
function mkFetch(handler) {
  globalThis.fetch = async (path, opts) => {
    calls.push({ path, headers: opts?.headers || {}, body: opts?.body });
    const r = (typeof handler === 'function' ? handler(path, opts) : handler) || { status: 200, body: { ok: true } };
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  return calls;
}

// —— 假 EventSource：记下地址，记下事件监听 ——
let esUrl = '';
let lastEs = null;
class FakeEventSource {
  constructor(url) { esUrl = url; this.readyState = 1; this.listeners = new Map(); lastEs = this; }
  close() { this.readyState = 2; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  // 模拟服务端递一个事件
  fire(type, data) {
    for (const fn of this.listeners.get(type) || []) fn({ data });
  }
}
globalThis.EventSource = FakeEventSource;

// 造一个服务层：pid / roomId 都在手上，凭据放在 sessionStorage 里
function mkNet({ pid = 'p1', roomId = 'r1', secret = 'sec-1', hooks = {} } = {}) {
  const events = [];
  const net = createNet({
    getPid: () => pid,
    getRoomId: () => roomId,
    onStatus: (t) => events.push(t),
    refetchState: () => {},
    onGone: () => events.push('gone'),
    hooks: {
      setIdentity: (id, myPid, sec) => events.push(['setIdentity', id, myPid, sec]),
      clearKeys: () => events.push('clearKeys'),
      clearIdentity: () => events.push('clearIdentity'),
      onCredentialLost: () => events.push('credentialLost'),
      onEnterRoom: () => events.push('enterRoom'),
      onEntered: () => events.push('entered'),
      onRejoin: () => events.push('rejoin'),
      ...hooks,
    },
  });
  return { net, events };
}

describe('GTS-49 · 客户端的凭据', () => {
  beforeEach(() => { calls = []; ss.clear(); ls.clear(); esUrl = ''; lastEs = null; });

  test('凭据放在 sessionStorage 里（每标签页一份）', () => {
    ss.set(SS_SECRET, 'sec-1');
    assert.equal(ss.get(SS_SECRET), 'sec-1');
    assert.match(SS_SECRET, /guess-the-song/, '键名还是 guess-the-song.* 那一套');
  });

  test('房间内的每个请求都带着凭据', async () => {
    ss.set(SS_SECRET, 'sec-1');
    mkFetch();
    const { net } = mkNet();
    await net.api('/api/room/r1/ready', { ready: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers['x-player-secret'], 'sec-1', '请求必须带凭据');
  });

  test('加房页的请求不带凭据（还没进房间）', async () => {
    ss.set(SS_SECRET, 'sec-1');
    mkFetch();
    const { net } = mkNet({ roomId: null });
    await net.api('/api/room/r1/state', null, 'GET');
    assert.equal(calls[0].headers['x-player-secret'], undefined, '进房前不递凭据');
  });

  test('SSE 的地址里带凭据（EventSource 不能带自定义头）', async () => {
    ss.set(SS_SECRET, 'sec-1');
    mkFetch();
    const { net } = mkNet();
    net.connect();
    assert.match(esUrl, /\/api\/room\/r1\/events\?secret=sec-1$/, 'SSE 握手得带凭据');
  });

  test('服务端说 401 ⇒ 清掉记住的东西，并通知页面回建房页', async () => {
    ss.set(SS_SECRET, 'sec-1');
    ss.set(SS_ROOM, 'r1');
    ss.set(SS_PID, 'p1');
    mkFetch(() => ({ status: 401, body: { ok: false, error: '身份失效了，请重新进房间' } }));
    const { net, events } = mkNet();
    const r = await net.api('/api/room/r1/ready', { ready: true });
    assert.equal(r.status, 401);
    assert.ok(events.includes('clearKeys'), '要清掉记住的房间与身份');
    assert.ok(events.includes('credentialLost'), '要通知页面回建房页');
  });

  test('回房时把凭据放进 join 的请求体', async () => {
    ss.set(SS_SECRET, 'sec-1');
    ss.set(SS_ROOM, 'r1');
    ss.set(SS_PID, 'p1');
    mkFetch(() => ({ status: 200, body: { ok: true, roomId: 'r1', pid: 'p1', secret: 'sec-1', state: {} } }));
    const { net } = mkNet({ roomId: null });
    const ok = await net.tryRejoin('r1');
    assert.equal(ok, true);
    const body = JSON.parse(calls[0].body);
    assert.equal(body.secret, 'sec-1', '回房要带上凭据（不然会被当成新座位）');
    assert.equal(body.pid, 'p1');
  });

  test('进房时把服务端给的凭据记下来', async () => {
    mkFetch();
    const { net, events } = mkNet({ roomId: null });
    net.enterRoom('r1', 'p1', {}, 'sec-9');
    const set = events.find((e) => Array.isArray(e) && e[0] === 'setIdentity');
    assert.ok(set, '要记身份');
    assert.equal(set[3], 'sec-9', '连凭据一起记');
  });

  test('服务端递「left」事件 ⇒ 清身份，并告诉页面为什么走（ADR-0035）', async () => {
    ss.set(SS_SECRET, 'sec-1');
    ss.set(SS_ROOM, 'r1');
    ss.set(SS_PID, 'p1');
    mkFetch();
    const { net, events } = mkNet({ hooks: { onLeft: (reason) => events.push(['left', reason]) } });
    net.connect();
    lastEs.fire('left', JSON.stringify({ reason: 'timeout' }));
    assert.ok(events.includes('clearKeys'), '走之前先把记住的房间与身份清掉');
    const left = events.find((e) => Array.isArray(e) && e[0] === 'left');
    assert.ok(left, '要告诉页面为什么走');
    assert.equal(left[1], 'timeout', '把服务端给的理由原样递过去');
  });
});
