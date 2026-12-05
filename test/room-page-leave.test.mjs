// GTS-2：离开房间**一律先弹确认框**；离开请求在途时，重复的离开直接忽略。
//
// 缝：页面运行时的公开接口 —— createRoomPage() 的 leaveRoom()（顶栏那颗按钮与 Ctrl+Q 共用这一条）。
// 观察的是三件事：确认框弹了没、弹的什么、往服务端发了几个 leave。
// 不开浏览器：confirm / fetch / location 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   ① 票子说的是「Ctrl+Q 退出房间时也要弹确认」，但原来的代码里 Ctrl+Q 走的是
//      leaveRoom(false) —— 那个 false 就是「不弹确认」。没有这条测试，改回去谁也看不出来。
//   ② 「手快」那一下：确认框刚点掉、请求还在路上，又按了一次 Ctrl+Q
//      ⇒ 服务端会收到两个 leave，页面也会走两趟。「离开中」标志挡的就是这个。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const { createRoomPage } = await import('../js/room-page/page.mjs');

function mkText() {
  return { textContent: '', classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false } };
}

// 一个页面：只带「离开房间」要用的那几件，其余 hook 都是空壳（这个测试不走 applyState）
function mkPage() {
  const els = { status: mkText(), btnLeave: { disabled: false } };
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
  return { page, els };
}

// 一个能自己决定什么时候回话的 fetch：第一趟默认卡住，直到 release() 被调
function mkFetch({ ok = true } = {}) {
  const calls = [];
  const pending = [];
  globalThis.fetch = (path, opts) => {
    calls.push({ path, opts });
    return new Promise((resolve) => {
      pending.push(() => resolve({
        ok,
        status: ok ? 200 : 500,
        json: async () => ({ ok, error: ok ? '' : '离开失败' }),
      }));
    });
  };
  return {
    calls,
    release: () => { while (pending.length) pending.shift()(); },
  };
}

let savedFetch, savedConfirm, savedLocation;

beforeEach(() => {
  savedFetch = globalThis.fetch;
  savedConfirm = globalThis.confirm;
  savedLocation = globalThis.location;
  globalThis.location = { href: '' };
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  globalThis.confirm = savedConfirm;
  globalThis.location = savedLocation;
});

describe('GTS-2：离开房间先问一句', () => {
  test('点「取消」：不发 leave 请求', async () => {
    const { page } = mkPage();
    const asks = [];
    globalThis.confirm = (msg) => { asks.push(msg); return false; };
    const f = mkFetch();

    await page.leaveRoom();

    assert.equal(asks.length, 1);
    assert.equal(asks[0], '确定离开这个房间吗？');
    assert.equal(f.calls.length, 0);        // 没点确认就一步都不走
  });

  test('点「确认」：只发一次 leave', async () => {
    const { page } = mkPage();
    const asks = [];
    globalThis.confirm = (msg) => { asks.push(msg); return true; };
    const f = mkFetch();

    const p = page.leaveRoom();
    f.release();
    await p;

    assert.equal(asks.length, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].path, '/api/room/r1/leave');
  });

  test('连着按两次：第二次被「离开中」挡掉', async () => {
    const { page } = mkPage();
    let asks = 0;
    globalThis.confirm = () => { asks += 1; return true; };
    const f = mkFetch();

    const p1 = page.leaveRoom();            // 确认框点掉了，请求还在路上
    const p2 = page.leaveRoom();            // 手快，又按了一次
    f.release();
    await Promise.all([p1, p2]);

    assert.equal(asks, 1);                   // 第二次连确认框都没弹
    assert.equal(f.calls.length, 1);         // 服务端只收到一个 leave
  });

  test('离开失败：标志放开，还能再走一趟', async () => {
    const { page } = mkPage();
    globalThis.confirm = () => true;
    const f = mkFetch({ ok: false });

    const p = page.leaveRoom();
    f.release();
    await p;

    assert.equal(f.calls.length, 1);

    const p2 = page.leaveRoom();             // 失败之后还能再试（标志已经放开）
    f.release();
    await p2;

    assert.equal(f.calls.length, 2);
  });
});
