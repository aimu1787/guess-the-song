// GTS-1：顶栏倒计时按**服务端时钟**走；相位一换就立刻把那一格清掉。
//
// 缝：页面运行时的公开接口 —— createRoomPage() 的 applyState(快照) 与 startTick()。
// 观察的是「顶栏那一格写了什么」：文本 + urgent 类名。
// 不开浏览器：els 与 hooks 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试（两条都是实测出来的毛病）：
//   ① 倒计时的 deadline 是**服务端时钟**给的（serverNow 那一套），
//      拿本机时间直接减 ⇒ 差一个两端时差。线上实测（2026-12-03）：
//      客户端时钟慢 3 秒，切副歌那一刻顶栏还写着 00:03 ⇒ 看着就像
//      「倒计时没归 0 就跳到副歌页面了」。
//   ② 相位换了（猜歌提前结束进副歌：过半的人放弃 / 全员答对）要**当场**清空那一格；
//      等 250ms 那一拍来清的话，中间四分之一秒里顶栏还挂着旧数字。
//
// 注意判据怎么写才抓得住这个 bug：倒计时还有一段「本轮总长」的封顶
//（`min(round, 剩余)`，剩得多的那一头被封顶盖住）⇒ 慢时钟在**前半程**看不出来，
// 只有到了本轮末尾（剩余 < 两端时差）才露馅：那一刻服务端已经到点收摊，
// 客户端却还写着 00:03。所以这里的快照都取「本轮只剩一点点」的那一头。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { createRoomPage } = await import('../js/room-page/page.mjs');

// 记录每一次往 textContent 写的值：只看最后一眼，看不出「中间闪过什么」。
function mkText() {
  const writes = [];
  let value = '';
  const set = new Set();
  const el = {
    get textContent() { return value; },
    set textContent(v) { value = String(v); writes.push(String(v)); },
    classList: {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !set.has(c) : !!force;
        if (on) set.add(c); else set.delete(c);
        return on;
      },
    },
  };
  el.writes = writes;
  return el;
}

function mkPage() {
  const els = {
    status: mkText(),
    countdown: mkText(),
    lobby: { hidden: true },
    arena: { hidden: true },
    mhead: { hidden: true },
  };
  const ticks = [];
  const page = createRoomPage({
    mode: 'solo',
    els,
    hooks: {
      getPid: () => 'p1',
      getRoomId: () => 'r1',
      updateCountVeil: () => {},
      renderHeader: () => {},
      renderScoreBoard: () => {},
      renderChat: () => {},
      playLogSfx: () => {},
      renderLobby: () => {},
      renderArena: () => {},
      renderSettle: () => {},
      syncPlayback: () => {},
      maybeReplayTogether: () => {},
      getMyRematchVote: () => '',
      isInRoom: () => true,
      tickExtra: (t) => ticks.push(t),
    },
  });
  return { page, els, ticks };
}

// 一份猜歌中的快照（服务端时钟）。
//   skewMs：服务端时钟比本机快多少（30000 = 客户端时钟慢了 30 秒）
//   leftInMs：按**服务端时钟**算，本轮还剩多久
function guessing({ skewMs = 0, leftInMs = 300000, startedAgoMs = 30000 } = {}) {
  const clientNow = Date.now();
  const serverNow = clientNow + skewMs;
  return {
    phase: 'guessing', songId: 's1', id: 'r1',
    serverNow,
    guessStartAt: serverNow - startedAgoMs,
    guessDeadline: serverNow + leftInMs,
  };
}

// 顶栏那一格写的 "mm:ss" 是多少秒
function shownSeconds(text) {
  const m = /^(\d+):(\d+)$/.exec(String(text || ''));
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

async function waitFor(fn, ms = 3000) {
  const t0 = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - t0 > ms) throw new Error('等太久了（没等到）');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('GTS-1 · 顶栏倒计时按服务端时钟走 / 相位一换就清空', () => {
  test('客户端时钟慢 30 秒：倒计时仍按服务端时钟走（剩 300 秒，不是 330 秒）', async () => {
    const { page, els } = mkPage();
    page.applyState(guessing({ skewMs: 30000, leftInMs: 300000 }));
    page.startTick();
    try {
      await waitFor(() => els.countdown.textContent !== '');
      // 容忍 1 秒：那一拍是 250ms 一拍，写进去的秒数按 ceil 取整
      assert.ok(Math.abs(shownSeconds(els.countdown.textContent) - 300) <= 1,
        `顶栏写的是 ${els.countdown.textContent}（按服务端时钟应该剩 300 秒）`);
    } finally {
      page.stopTick();
    }
  });

  test('客户端时钟快 30 秒：倒计时同样按服务端时钟走（剩 300 秒，不是 270 秒）', async () => {
    const { page, els } = mkPage();
    page.applyState(guessing({ skewMs: -30000, leftInMs: 300000 }));
    page.startTick();
    try {
      await waitFor(() => els.countdown.textContent !== '');
      assert.ok(Math.abs(shownSeconds(els.countdown.textContent) - 300) <= 1,
        `顶栏写的是 ${els.countdown.textContent}（按服务端时钟应该剩 300 秒）`);
    } finally {
      page.stopTick();
    }
  });

  test('相位离开猜歌（进副歌）：顶栏那一格当场清掉，不等 250ms 那一拍', async () => {
    const { page, els } = mkPage();
    // 只剩 8 秒 ⇒ 那一格会亮成 urgent（剩 10 秒以内）
    page.applyState(guessing({ leftInMs: 8000, startedAgoMs: 52000 }));
    page.startTick();
    try {
      await waitFor(() => els.countdown.textContent !== '');
      assert.equal(els.countdown.classList.contains('urgent'), true);
      // 相位换成副歌（猜歌提前结束：过半的人放弃 / 全员答对）
      page.applyState({ ...guessing({ leftInMs: 8000, startedAgoMs: 52000 }), phase: 'chorus', guessDeadline: 0 });
      assert.equal(els.countdown.textContent, '');
      assert.equal(els.countdown.classList.contains('urgent'), false);
    } finally {
      page.stopTick();
    }
  });

  test('tickExtra 拿到的「现在」是服务端时刻（页面里只有一处换算，P9）', async () => {
    const { page, ticks } = mkPage();
    const snap = guessing({ skewMs: 30000 });
    page.applyState(snap);
    page.startTick();
    try {
      await waitFor(() => ticks.length > 0);
      const now = ticks[0].now;
      // 服务端口径：now ≈ serverNow（快照刚到，差几毫秒）
      assert.ok(Math.abs(now - snap.serverNow) < 1000, `now=${now} serverNow=${snap.serverNow}`);
      // 拿本机时间的话会差 30 秒
      assert.ok(Math.abs(now - Date.now()) > 20000, 'now 还是本机时间（没换算成服务端时刻）');
    } finally {
      page.stopTick();
    }
  });
});
