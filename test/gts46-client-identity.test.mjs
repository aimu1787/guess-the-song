// GTS-46（客户端这半边）：进房要带「玩家身份」，重名的提示原样显示服务端给的那句。
//
// 缝是房间页的公开接口：createSoloGate() 的 joinExisting / createRoom，
// 以及 js/room-page/storage.mjs 的 clientId()。
// 断言只看三件事：
//   ① 每次进房 / 建房都带着玩家身份（客户端身份存在 localStorage，跨标签页共用）；
//   ② 同一个浏览器反复拿到的身份是同一个（刷新页面还是「我」）；
//   ③ 服务端说「这个名字被占了」⇒ 页面原样显示那句话（客户端不自己编文案、也不预检名单）。
//
// 替身：localStorage / 页面元素 / api —— 不开浏览器。

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// —— 假 localStorage（存的是 JSON 字符串，跟 util.js 的 lsGet/lsSet 一个口径）——
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

const { clientId, LS_CLIENT_ID } = await import('../js/room-page/storage.mjs');
const { createSoloGate } = await import('../js/room-page/gate.mjs');

// —— 假页面元素 ——
function els() {
  return {
    create: { hidden: true },
    nameInput: { value: '', focus() {} },
    gateSub: { textContent: '' },
    gateInfo: { hidden: true, textContent: '' },
    davBox: { classList: { add() {}, remove() {} } },
    davUrl: { hidden: false, value: '' },
    davUser: { hidden: false, value: '' },
    davPass: { hidden: false, value: '' },
    songCount: { value: '10' },
    soloDur: { value: '3' },
    btnCreate: { hidden: false, textContent: '', disabled: false },
    btnPractice: { hidden: false, textContent: '', disabled: false },
    createErr: { textContent: '' },
  };
}

// 记下每次 api 调用（路径 + 请求体），并按脚本回话
function mkApi(script) {
  const calls = [];
  const api = async (path, body) => {
    calls.push({ path, body });
    const r = typeof script === 'function' ? script(path, body) : script;
    return r;
  };
  return { api, calls };
}

describe('GTS-46 · 客户端的「玩家身份」', () => {
  beforeEach(() => { store.clear(); });

  test('第一次取就编一个身份，之后一直是同一个', () => {
    const a = clientId();
    assert.ok(a, '得有身份');
    assert.equal(clientId(), a, '同一个浏览器反复拿到的身份是同一个');
    assert.equal(JSON.parse(store.get(LS_CLIENT_ID)), a, '身份存进 localStorage（跨标签页共用）');
  });

  test('进房请求带着身份', async () => {
    const e = els();
    e.nameInput.value = '小明';
    const { api, calls } = mkApi(() => ({ ok: true, roomId: 'r1', pid: 'p1', state: {} }));
    const gate = createSoloGate({ els: e, api, enterRoom() {}, urlRoom: 'r1' });
    await gate.joinExisting();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/api/room/r1/join');
    assert.equal(calls[0].body.name, '小明');
    assert.equal(calls[0].body.clientId, clientId(), '进房必须带玩家身份');
  });

  test('建房请求也带着身份', async () => {
    const e = els();
    e.nameInput.value = '小明';
    const { api, calls } = mkApi(() => ({ ok: true, roomId: 'r1', pid: 'p1', state: {} }));
    const gate = createSoloGate({ els: e, api, enterRoom() {}, isDavConfigured: () => true });
    await gate.createRoom();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.clientId, clientId());
  });

  test('服务端说名字被占了 ⇒ 页面原样显示那句话', async () => {
    const e = els();
    e.nameInput.value = '小明';
    const { api } = mkApi(() => ({ ok: false, status: 409, error: '「小明」这个名字被占了，换一个吧' }));
    const gate = createSoloGate({ els: e, api, enterRoom() {}, urlRoom: 'r1' });
    await gate.joinExisting();
    assert.equal(e.createErr.textContent, '「小明」这个名字被占了，换一个吧', '客户端不自己编文案');
  });

  test('换个名字再点一次就能进（拒完不卡住）', async () => {
    const e = els();
    e.nameInput.value = '小明';
    let n = 0;
    const { api, calls } = mkApi(() => {
      n += 1;
      return n === 1
        ? { ok: false, status: 409, error: '「小明」这个名字被占了，换一个吧' }
        : { ok: true, roomId: 'r1', pid: 'p1', state: {} };
    });
    const gate = createSoloGate({ els: e, api, enterRoom() {}, urlRoom: 'r1' });
    await gate.joinExisting();
    e.nameInput.value = '小红';
    await gate.joinExisting();
    assert.equal(calls.length, 2, '拒了以后还能再试');
    assert.equal(calls[1].body.name, '小红');
  });
});
