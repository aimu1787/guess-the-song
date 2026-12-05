// ADR-0008：两端时钟的换算口径（快照到达时量一次）。
// ADR-0009：客户端不等 ?info=1 就取当前片段。
//
// 缝：页面运行时的公开接口 ——
//   ① createSongRuntime() 的 syncPlayback(快照, 上一份快照)（同 test/room-page-prefetch.test.mjs）
//   ② 两端时钟差换算本身（js/room-page/clock.mjs 的纯函数）
// 观察的是「这个页面做了什么 / 算出了什么」：起播时刻离这一段的边界有多远、
// 问切片信息挂住时当前片段还取不取。不碰 song.mjs 内部状态，也不开浏览器。
//
// 替身：document（只用到 body.classList）、fetch、播放器、els。
// 替的是浏览器环境，不是产品代码。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// song.mjs 会碰 document.body.classList —— 页面运行时在浏览器里才有，这里给个够用的替身。
globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');
const { stampClockSkew, clockSkewOf } = await import('../js/room-page/clock.mjs');

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
});

const settle = () => new Promise((r) => setTimeout(r, 30));

// 造一个页面运行时。infoHangs=true 时 ?info=1 永不返回（模拟弱网 / 服务端算歌长算很久）。
function mkRuntime(log, { infoHangs = false } = {}) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) {
      if (infoHangs) return new Promise(() => {});   // 永远不回来
      return { ok: true, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };

  const player = {
    clip: null,
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
    setExternalSong: async (song, opts) => {
      log.songs.push(opts && opts.clip ? { clip: opts.clip } : { whole: true });
      player.clip = opts && opts.clip ? opts.clip : null;
    },
    playSegmentAt: (start, len, note, opts) => { log.plays.push({ start, len, atMs: opts && opts.atMs }); },
    stopPlayback() {},
    rememberClipBytes: (url, bytes) => { log.kept.push({ url, bytes }); return true; },
    hasClipBytes: (url) => log.kept.some((k) => k.url === url),
  };

  return createSongRuntime({
    mode: 'solo',
    els: mkEls(),
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => ({}),
      api: async (path, body) => { log.api.push({ path, body }); },
      setStatus: (t) => { log.status.push(String(t)); },
      waitCanPlay: async () => true,
      getChorus: () => null,
      toast: { showToast: (text, opts) => { log.toasts.push({ text, tone: opts && opts.tone }); } },
      playbackKey: (s) => `${s.songId}|${s.segmentIndex}|${s.segmentAt}`,
      isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
      guessPhases: ['starting', 'guessing'],
      preloadPhases: ['starting'],
      clearPhases: [],
      // 两端时钟差：按 ADR-0008 的口径（快照到达时量一次，写在快照自己身上）
      serverSkew: (s) => clockSkewOf(s),
      startAtMs: (s, skew) => (isFinite(s.guessStartAt) && s.guessStartAt > 0 ? s.guessStartAt - skew : 0),
      segmentAtMs: (s, skew) => (isFinite(s.segmentAt) && s.segmentAt > 0 ? s.segmentAt - skew : 0),
    },
  });
}

describe('ADR-0008 · 两端时钟的换算口径', () => {
  test('快照到达时量一次时差，之后不再随快照变旧而漂', () => {
    const arrival = 1_000_000;             // 快照到达本机的时刻
    const snap = { serverNow: arrival + 37 };   // 服务端时钟比本机快 37ms

    stampClockSkew(snap, arrival);
    assert.equal(clockSkewOf(snap), 37, '量出来就该是两端时钟差（37ms）');

    // 一分钟后再用这份快照：口径不变。
    // 旧公式（serverNow − 现在的本机时间）这时会算出 37 − 60000 ⇒ 差 60 秒。
    assert.equal(clockSkewOf(snap, arrival + 60000), 37, '时差不许随快照变旧而漂');
  });

  test('用旧口径会把「这一段的开始」推到 20 秒之后（就是「段装好了却不出声」的根因）', () => {
    const arrival = 1_000_000;
    const snap = { serverNow: arrival + 37, segmentAt: arrival + 20000 };
    stampClockSkew(snap, arrival);

    // 20 秒后切段：换算这一段在**本机**上的开始时刻
    const localStart = snap.segmentAt - clockSkewOf(snap, arrival + 20000);
    assert.equal(localStart, arrival + 20000 - 37, '起播时刻就该是这一段的边界（差一点是时差）');

    // 旧口径会算成 arrival + 20000 + 19963 ⇒ 播放器排了个 20 秒后的定时器
    // ⇒ 那一段「字节在手边、播放器也装好了」却一直不出声（实测晚 19.8 秒）。
    const oldWay = snap.segmentAt - (snap.serverNow - (arrival + 20000));
    assert.ok(oldWay - localStart > 19000, '旧口径确实会把起播时刻推到 20 秒之后');
  });

  test('没量过的快照（手工造的）仍按旧公式算，不至于没数', () => {
    const snap = { serverNow: 5_000 };
    assert.equal(clockSkewOf(snap, 4_000), 1000, '没量过就退回「serverNow − 本机时间」');
    assert.equal(clockSkewOf(null), 0, '没有快照就当没有时差');
  });

  test('同一份快照重放时不再量一次（重放会把「快照有多旧」掺回差值里）', () => {
    const arrival = 1_000_000;
    const snap = { serverNow: arrival + 37 };
    stampClockSkew(snap, arrival);
    // 重放（`page.mjs` 的 `refresh()` 重放同一份快照）：量过的就沿用
    stampClockSkew(snap, arrival + 60_000);
    assert.equal(clockSkewOf(snap), 37, '量过一次就不再量');
  });
});

describe('ADR-0009 · 客户端不等 ?info=1', () => {
  test('问切片信息挂住时，当前片段照样取回来（不等那个网络往返）', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };
    const rt = mkRuntime(log, { infoHangs: true });

    // 开场倒计时里：服务端已经把第一段的起点定好了（ADR-0004）
    const now = Date.now();
    const s = {
      phase: 'starting', songId: 's1', id: 'r1',
      startAt: 200, dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
      segmentIndex: 0, segmentAt: 0, nextSegmentAt: 0, nextStartAt: 77,
    };
    stampClockSkew(s, now);
    rt.syncPlayback(s, null);
    await settle();

    // ?info=1 确实问了（歌长、副歌起点还是要的），但它没回来
    assert.ok(
      log.fetches.some((u) => u.includes('info=1')),
      '该问一次切片信息',
    );
    // 关键：当前片段不等它 —— 起点已经定好了，这一段就是马上要播的那一段
    assert.ok(
      log.fetches.some((u) => u.includes('t=200&d=3')),
      `当前片段不该等 ?info=1，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.kept.some((k) => k.url.includes('t=200&d=3')),
      '当前片段的字节该留在手里（开播那一刻直接喂播放器）',
    );
  });

  test('切段时算出来的起播时刻就在这一段的边界附近，不会推到 20 秒之后', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };
    const rt = mkRuntime(log);

    const now = Date.now();
    // 一份 20 秒前的快照（切段时派生出来的那份就是它扩出来的）
    const snap = {
      phase: 'guessing', songId: 's1', id: 'r1', dur: 3, songDuration: 200,
      serverNow: now - 20000 + 37,
      segmentIndex: 0, segmentAt: now - 20000, nextSegmentAt: now + 100, nextStartAt: 155, startAt: 44,
    };
    stampClockSkew(snap, now - 20000);
    rt.syncPlayback(snap, null);
    await settle();

    // 到点了，自己切到下一段（服务端那条推送还没来）
    await new Promise((r) => setTimeout(r, 250));

    assert.equal(log.plays.length, 2, '到点了就该切到下一段');
    const atMs = log.plays[1].atMs;
    assert.ok(
      isFinite(atMs),
      `起播时刻该算得出来，实际：${JSON.stringify(log.plays[1])}`,
    );
    // 旧口径会把这一刻推到 ~20 秒之后（播放器排个 20 秒后的定时器 ⇒ 一直不出声）
    assert.ok(
      atMs < now + 1000,
      `起播时刻不该被推到 20 秒之后，实际 atMs=${atMs}（now=${now}）`,
    );
  });
});
