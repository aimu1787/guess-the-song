// ADR-0039：两条链**互不排队** —— 下一首的第 1 段不能排在当前这一首的副歌片段后面。
//
// 为什么这条值得锁住：换歌那道门（服务端 `js/room/state.mjs` 的 `onlineNextLoadedAll`）
// **只认下一首的第 1 段** ⇒ 下一首的第 1 段什么时候到手，就决定了换歌什么时候能开始。
//
// 以前客户端只有**一条全局串行链**（ADR-0011 那句「下一首排在这一首的下一段之后」）：
// 下一首的第 1 段被排在当前这一首的**副歌片段**（46 秒 ≈ 745KB）后面
// ⇒ 弱网下就变成「等副歌加载完才换歌」。ADR-0039 改成「每首歌一条链」，
// `js/room-page/SPEC.md` 的 G13 / G19 也是这么写的。
//
// 缝：页面运行时的公开接口 —— createSongRuntime() 的 syncPlayback(快照, 上一份快照)。
// 观察的是「这个页面做了什么」：每个请求什么时候**发出去**、什么时候**回来**、报了什么。
// 不碰 song.mjs 内部状态，也不开浏览器。
//
// 替身：document、fetch（记时间）、播放器、els。替的是浏览器环境，不是产品代码。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
});

const settle = () => new Promise((r) => setTimeout(r, 20));   // 让那一两下 fetch 走完

// 造一个页面运行时（替身：fetch、播放器、els；api 的调用记进 log）
//   chorusDelayMs：当前这一首的副歌片段要多久才下完（真实场景是 46 秒 ≈ 745KB 的一大块）
// log.starts / log.ends：每个请求发出与回来的时刻；log.api：报给服务端的每一次（含时刻）
function makeRt(log, { chorusDelayMs = 600 } = {}) {
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    log.fetches.push(u);
    log.starts.push({ url: u, at: Date.now() });
    if (u.includes('&info=1')) {
      // 问切片信息：这一首能切片（clip: true），有多长，副歌在哪儿
      return { ok: true, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
    }
    const isPrefetch = !!(opts && opts.headers && opts.headers['x-gts-prefetch']);
    // 当前这一首的副歌片段：慢一点（真实场景里就是那一大块 46 秒 ≈ 745KB）
    if (u.includes('song=s1') && u.includes('d=46')) {
      await new Promise((r) => setTimeout(r, chorusDelayMs));
    } else if (!isPrefetch) {
      await new Promise((r) => setTimeout(r, 20));   // 装载那一路慢一点（跟别的测试一个口径）
    }
    log.ends.push({ url: u, at: Date.now() });
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };

  const player = {
    clip: { t: 0, d: 3 },
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
    setExternalSong: async (song, opts) => {
      log.songs.push(opts && opts.clip ? { clip: opts.clip } : { whole: true });
      player.clip = opts && opts.clip ? opts.clip : null;
    },
    playSegmentAt: (start, len) => { log.plays.push({ start, len }); },
    stopPlayback() {},
    rememberClipBytes: (url, bytes) => { log.kept.push({ url, bytes }); return true; },
    hasClipBytes: (url) => log.kept.some((k) => k.url === url),
    rememberWholeBytes: () => true,
  };

  return createSongRuntime({
    mode: 'solo',
    els: mkEls(),
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => ({}),
      api: async (path, body) => { log.api.push({ path, body, at: Date.now() }); },
      setStatus: (t) => { log.status.push(String(t)); },
      waitCanPlay: async () => true,
      getChorus: () => null,
      toast: { showToast: (text, opts) => { log.toasts.push({ text, tone: opts && opts.tone }); } },
      playbackKey: (s) => `${s.songId}|${s.segmentIndex}|${s.segmentAt}`,
      isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
      guessPhases: ['starting', 'guessing'],
      preloadPhases: ['starting'],
      clearPhases: [],
      serverSkew: () => 0,
      startAtMs: () => 0,
      segmentAtMs: () => 0,
    },
  });
}

// 一轮：当前这一首在猜歌阶段（它的副歌片段正在慢慢下）→ 揭底（下一首的流水线开跑）。
async function runTwoChains({ chorusDelayMs = 600 } = {}) {
  const log = { fetches: [], starts: [], ends: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };
  const rt = makeRt(log, { chorusDelayMs });

  const now = Date.now();
  // ① 猜歌阶段：当前这一首（s1）的流水线开跑 —— 第 2 段 → 副歌片段（46 秒那一大块）
  const guess = {
    phase: 'guessing', songId: 's1', id: 'r1',
    dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 0, segmentAt: now - 1000, nextSegmentAt: now + 20000,
    startAt: 44, nextStartAt: 77,
  };
  rt.syncPlayback(guess, null);
  await settle();

  // 等当前这一首的副歌片段**开始下载**（它还在飞的时候揭底 ⇒ 下一首的第 1 段要不要等它？）
  const isS1Chorus = (u) => u.includes('song=s1') && u.includes('d=46');
  for (let i = 0; i < 100 && !log.starts.some((x) => isS1Chorus(x.url)); i++) await settle();
  assert.ok(log.starts.some((x) => isS1Chorus(x.url)), '当前这一首的副歌片段该开始下载');

  // ② 揭底（副歌阶段）：下一首（s2）的流水线开跑（ADR-0039：揭底就跑，不等倒计时）
  const chorus = {
    phase: 'chorus', songId: 's1', id: 'r1',
    dur: 3, soloDur: 3, songDuration: 200, serverNow: Date.now(),
    segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
    startAt: 44, nextStartAt: null,
    nextSongId: 's2', nextSongAt: Date.now() + 3000,
    nextSongStartAt: 155, nextSongNextStartAt: 77, nextSongThirdStartAt: 33, nextSongDuration: 200,
  };
  rt.syncPlayback(chorus, guess);

  // 等两件事都发生：下一首的第 1 段报「加载好」了，且当前这一首的副歌片段下完了
  const s2Seg1Reported = () => log.api.some(
    (c) => c.path.endsWith('/loaded') && c.body && c.body.song === 's2' && c.body.part === 'seg1',
  );
  for (let i = 0; i < 150 && !(s2Seg1Reported() && log.ends.some((x) => isS1Chorus(x.url))); i++) await settle();

  return log;
}

describe('ADR-0039 · 两条链互不排队（每首歌一条链）', () => {
  test('下一首的第 1 段不等当前这一首的副歌片段（换歌那道门不被那一大块拖住）', async () => {
    const log = await runTwoChains();

    const isS1Chorus = (u) => u.includes('song=s1') && u.includes('d=46');
    const s1ChorusStart = log.starts.find((x) => isS1Chorus(x.url));
    const s1ChorusEnd = log.ends.find((x) => isS1Chorus(x.url));
    const s2Seg1Start = log.starts.find((x) => x.url.includes('song=s2') && x.url.includes('t=155'));
    assert.ok(
      s1ChorusStart && s1ChorusEnd && s2Seg1Start,
      `当前这一首的副歌片段与下一首的第 1 段都该取过，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 下一首的第 1 段**在当前这一首的副歌片段下完之前就出发了**
    // （全局链的话它会被排在副歌片段后面 ⇒ 门就晚 600ms 才被喂到 ⇒ 「等副歌加载完才换歌」）
    assert.ok(
      s2Seg1Start.at < s1ChorusEnd.at,
      `下一首的第 1 段不该排在当前这一首的副歌片段后面：它 ${s2Seg1Start.at} 才出发，副歌片段 ${s1ChorusEnd.at} 才下完`,
    );

    // 门被喂到的时刻也一样：/loaded（下一首的第 1 段）在副歌片段下完之前就报上去了
    const loaded = log.api.find(
      (c) => c.path.endsWith('/loaded') && c.body && c.body.song === 's2' && c.body.part === 'seg1',
    );
    assert.ok(loaded, `下一首的第 1 段该报「加载好」，实际报过：${JSON.stringify(log.api)}`);
    assert.ok(
      loaded.at < s1ChorusEnd.at,
      `「下一首的第 1 段加载好了」该在副歌片段下完之前报上去：它 ${loaded.at} 才报，副歌片段 ${s1ChorusEnd.at} 才下完`,
    );
  });

  test('同一首歌的两块照旧按顺序取（拆了链不等于不排队了）', async () => {
    const log = await runTwoChains();

    // 当前这一首：第 2 段 → 副歌片段（顺序不能反：副歌片段最重，插前面会把别的挤慢）
    const seg2 = log.starts.find((x) => x.url.includes('song=s1') && x.url.includes('t=77'));
    const chorus = log.starts.find((x) => x.url.includes('song=s1') && x.url.includes('d=46'));
    assert.ok(seg2 && chorus, `两样都该取过，实际取过：${JSON.stringify(log.fetches)}`);
    assert.ok(
      seg2.at <= chorus.at,
      `同一首歌里第 2 段该先于副歌片段出发：第 2 段 ${seg2.at}，副歌片段 ${chorus.at}`,
    );

    // 下一首：第 1 段 → 第 2 段 → 第 3 段 → 副歌片段（ADR-0039 的顺序契约）
    const s2 = log.starts.filter((x) => x.url.includes('song=s2'));
    const order = s2.map((x) => x.url).filter((u) => !u.includes('info=1'));
    assert.deepEqual(
      order,
      [
        '/api/room/r1/audio?song=s2&t=155&d=3',
        '/api/room/r1/audio?song=s2&t=77&d=3',
        '/api/room/r1/audio?song=s2&t=33&d=3',
        '/api/room/r1/audio?song=s2&t=99&d=46',
      ],
      `下一首的四块该按「第 1 段 → 第 2 段 → 第 3 段 → 副歌」取，实际：${JSON.stringify(order)}`,
    );
  });
});
