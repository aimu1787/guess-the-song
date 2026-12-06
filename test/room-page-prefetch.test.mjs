// GTS-5：客户端预取下一段、到点没取到就跳过这一段、猜歌阶段不遮罩（ADR-0002）。
//
// 缝：页面运行时的公开接口 —— createSongRuntime() 的 syncPlayback(快照, 上一份快照)。
// 观察的是「这个页面做了什么」：预取了哪个地址、播了哪几段、状态行写了什么、
// 弹了什么提示。不碰 song.mjs 内部状态，也不开浏览器。
//
// 替身：document（只用到 body.classList）、fetch、播放器、els。
// 替的是浏览器环境，不是产品代码。

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

// song.mjs 会碰 document.body.classList —— 页面运行时在浏览器里才有，这里给个够用的替身。
globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
});

const settle = () => new Promise((r) => setTimeout(r, 30));   // 让那一下预取 fetch 走完

// 跑一局：一段 → 切到下一段，把发生的事都记下来。
//   clipFails：预取那一段取不到（模拟弱网 / 这一段切不出来）
//   nextStartAt：服务端发下来的「下一段起点」；null = 没有下一段（中途进房，没机会预取）
//   serverCanClip：服务端能不能切片（false = 没装 ffmpeg，info 会说 clip: false）
//   wholeProxied：服务端**说**能切，却把整首代理给片段地址（切了但没切出来）
async function run({ clipFails = false, nextStartAt = 155, serverCanClip = true, wholeProxied = false } = {}) {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], wholeKept: [], starts: [], ends: [] };

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    log.fetches.push(u);
    log.starts.push({ url: u, at: Date.now() });
    if (u.includes('&info=1')) {
      // 问切片信息：这一首能切片（clip: true），有多长，副歌在哪儿
      return { ok: true, json: async () => ({ clip: serverCanClip, total: 200, chorusAt: 100 }) };
    }
    // 「预取失败」只让**预取**那一下失败（预取带 `x-gts-prefetch` 头）：装载那一段是另一条路
    //（真实浏览器里装载失败 ⇒ 播放器 reject ⇒ 回落整首，那是「降级二」，不是「预取失败」）。
    const isPrefetch = !!(opts && opts.headers && opts.headers['x-gts-prefetch']);
    if (clipFails && isPrefetch) return { ok: false, status: 502, arrayBuffer: async () => new ArrayBuffer(0) };
    // 降级服务器：任何片段地址都代理整首过来（几 MB ⇒ 按字节数能认出「这不是一段」）
    // content-type 原样透传（曲库里不一定都是 mp3 ⇒ 贴错了浏览器解不出声）
    if (wholeProxied || !serverCanClip) {
      return {
        ok: true,
        headers: { get: (k) => (k === 'content-type' ? 'audio/flac' : null) },
        arrayBuffer: async () => new ArrayBuffer(5 * 1024 * 1024),
      };
    }
    // 装载那一路慢一点（20ms）：用来验证「下一段的预取等当前片段落定才开始」
    if (!isPrefetch) await new Promise((r) => setTimeout(r, 20));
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
    // ADR-0003：预取到的字节交给播放器（播放器会拿它建 blob，换段起播不再等网络）
    rememberClipBytes: (url, bytes) => {
      log.kept.push({ url, bytes });
      return true;
    },
    hasClipBytes: (url) => log.kept.some((k) => k.url === url),
    // 降级服务器：整首的字节交给播放器（播放器从内存里放 ⇒ 整首不用下两遍）
    rememberWholeBytes: (url, bytes, type) => {
      // 真播放器按地址存（Map）⇒ 同一个地址再交一次，还是那一份
      if (!log.wholeKept.some((k) => k.url === url)) log.wholeKept.push({ url, bytes, type });
      return true;
    },
  };

  const rt = createSongRuntime({
    mode: 'solo',
    els: mkEls(),
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => ({}),
      api: async () => {},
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

  const base = { phase: 'guessing', songId: 's1', id: 'r1', dur: 3, songDuration: 200, serverNow: Date.now() };
  const seg1 = { ...base, segmentIndex: 0, segmentAt: 1000, nextSegmentAt: 21000, nextStartAt, startAt: 44 };
  rt.syncPlayback(seg1, null);
  await settle();
  const seg2 = { ...base, segmentIndex: 1, segmentAt: 21000, nextSegmentAt: 41000, nextStartAt: 77, startAt: nextStartAt };
  rt.syncPlayback(seg2, seg1);
  await settle();

  return log;
}

// ADR-0004：开场倒计时里就把第一段提前取好；到点自己切段（不等服务端那一拍）。
//   startAt：服务端定的第一段起点（0 = 还没定下来）
//   songDuration：服务端已经知道的歌长（0 = 还不知道）
//   thenStartAt：再来一份「起点定好了」的快照（服务端拿到歌长之后推的那份）
//   thenGuessing：这题开始了（副歌片段这时才排上队）
async function runStarting({ startAt = 200, songDuration = 200, thenStartAt = null, thenGuessing = false, chorusAt = null } = {}) {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) {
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
    playSegmentAt: (start, len) => { log.plays.push({ start, len }); },
    stopPlayback() {},
    rememberClipBytes: (url, bytes) => { log.kept.push({ url, bytes }); return true; },
    hasClipBytes: (url) => log.kept.some((k) => k.url === url),
  };

  const rt = createSongRuntime({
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
      serverSkew: () => 0,
      startAtMs: () => 0,
      segmentAtMs: () => 0,
    },
  });

  // 开场倒计时里的快照：服务端已经把第一段的起点定好了（ADR-0004）
  const s = {
    phase: 'starting', songId: 's1', id: 'r1',
    startAt, dur: 3, soloDur: 3, songDuration, serverNow: Date.now(),
    segmentIndex: 0, segmentAt: 0, nextSegmentAt: 0, nextStartAt: 77,
    // 服务端已经知道这一首的副歌起点时（换歌那一刻从缓存里读出来），快照里就带着它
    ...(chorusAt == null ? {} : { chorusAt }),
  };
  rt.syncPlayback(s, null);
  await settle();
  // 服务端把起点定好之后的那一份快照（ADR-0006：起点没定之前一个字节都不取）
  if (thenStartAt != null) {
    rt.syncPlayback({ ...s, startAt: thenStartAt }, s);
    await settle();
  }
  // 这题开始了：副歌片段这时才排上队（ADR-0006）
  // nextSegmentAt 故意给 0：不排「到点自己切段」也不排「切段前 3 秒再试」的定时器
  //（它们会让 node --test 等到定时器到期才收工）。
  if (thenGuessing) {
    const now = Date.now();
    rt.syncPlayback({ ...s, phase: 'guessing', segmentAt: now, nextSegmentAt: 0, guessDeadline: now + 100 }, s);
    await settle();
  }
  return log;
}

// ADR-0004：到点自己切段（服务端那条推送还没到）。
async function runLocalSwitch({ switchIn = 100 } = {}) {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) {
      return { ok: true, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
    }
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
  };

  const rt = createSongRuntime({
    mode: 'solo',
    els: mkEls(),
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => ({}),
      api: async () => {},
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

  const now = Date.now();
  const base = { phase: 'guessing', songId: 's1', id: 'r1', dur: 3, songDuration: 200, serverNow: now };
  const seg1 = { ...base, segmentIndex: 0, segmentAt: now, nextSegmentAt: now + switchIn, nextStartAt: 155, startAt: 44 };
  rt.syncPlayback(seg1, null);
  await settle();                       // 下一段的字节取回来了
  const playsBefore = log.plays.length;
  await new Promise((r) => setTimeout(r, switchIn + 150));   // 到点了（服务端那条推送还没来）
  const playsAfterSwitch = log.plays.length;
  // 迟到的旧快照：服务端那份「还停在上一段」的推送（比手上的那段旧）
  rt.syncPlayback(seg1, null);
  await settle();
  return { log, playsBefore, playsAfterSwitch };
}

// ADR-0011：副歌里就把下一首取好。
// ADR-0034：下一首的**副歌片段**在「进入下一首」之后取（快照里 nextSongAt 非 0）。
// 副歌阶段的快照：服务端已经把下一首的段起点定好（nextSongStartAt / nextSongNextStartAt），
// 客户端趁还在副歌里把下一首的片段取回来，换歌那一刻直接出声。
//   ready：nextSongAt 非 0（这一首的人都点了「进入下一首」）还是 0（还没人点）
//   snapshots：喂几份快照（同一首的快照每 400ms 来一份）
//   serverCanClip：服务端能不能切片（false ⇒ 问回来的 plan.clip 是 false ⇒ 这一首切不了）
async function runChorus({ ready = true, snapshots = 1, serverCanClip = true, burst = false } = {}) {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) {
      return { ok: true, json: async () => ({ clip: serverCanClip, total: 200, chorusAt: 100 }) };
    }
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
  };

  const rt = createSongRuntime({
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
      serverSkew: () => 0,
      startAtMs: () => 0,
      segmentAtMs: () => 0,
    },
  });

  const now = Date.now();
  const s = {
    phase: 'chorus', songId: 's1', id: 'r1',
    dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
    startAt: 44, nextStartAt: null,
    // nextSongAt：这一首的人都点了「进入下一首」之后，服务端定下换歌的时刻（ADR-0034 的触发点）
    nextSongId: 's2', nextSongAt: ready ? now + 3000 : 0,
    nextSongStartAt: 155, nextSongNextStartAt: 77, nextSongThirdStartAt: 33, nextSongDuration: 200,
  };
  // 快照每 400ms 来一份（同一首的快照长得一样）
  let prev = null;
  for (let i = 0; i < snapshots; i++) {
    rt.syncPlayback(s, prev);
    prev = s;
    // burst：两份快照挤在一起到（不等上一趟报完）⇒ 用来验「在飞守卫」
    if (!burst) await settle();
  }
  await settle();
  return { log, rt };
}

describe('GTS-5 · 客户端预取下一段 / 到点没取到就跳过', () => {
  test('预取成功：段开始时就把下一段的地址取到本机，到点这一段照常放', async () => {
    const log = await run();

    // 预取的就是「下一段那个地址」，而且和播放用的是同一个取整口径
    assert.ok(
      log.fetches.some((u) => u.includes('t=155&d=3')),
      `应该预取下一段（t=155&d=3），实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 到点：这一段照常放，放的正是发下来的那个起点
    assert.equal(log.plays.length, 2, '两段都该放出来');
    assert.equal(log.plays[1].start, 155, '第二段该从服务端发下来的起点开始');
    // 没出问题就不打扰玩家
    assert.equal(log.toasts.length, 0, '没取不到就不该弹提示');
  });

  test('预取失败：到点跳过这一段（不播），本机弹一条提示', async () => {
    const log = await run({ clipFails: true });

    assert.equal(log.plays.length, 1, '跳过的这一段不播');
    assert.ok(
      log.status.some((t) => t.includes('跳过')),
      `状态行该说明这一段被跳过了，实际：${JSON.stringify(log.status)}`,
    );
    assert.equal(log.toasts.length, 1, '本机该弹一条提示');
    assert.equal(log.toasts[0].tone, 'warn');
    // 预取失败不牵连整首歌：没有回落到整首
    assert.ok(
      log.songs.every((s) => !s.whole),
      `预取失败不许回落整首，实际装过：${JSON.stringify(log.songs)}`,
    );
  });

  test('中途进房 / 刷新：从没机会预取的那一段照常加载，不算跳过', async () => {
    const log = await run({ nextStartAt: null });

    assert.equal(log.plays.length, 2, '两段都该照常放出来');
    assert.equal(log.toasts.length, 0, '没跳过就不该弹提示');
    assert.ok(
      !log.status.some((t) => t.includes('跳过')),
      '中途进房的那一段不算跳过',
    );
  });

  test('下一段的预取等当前片段落定才开始（下载顺序：当前片段 → 下一段）', async () => {
    const log = await run();
    const curStart = log.starts.find((x) => x.url.includes('t=44'));
    const curEnd = log.ends.find((x) => x.url.includes('t=44'));
    const nextStart = log.starts.find((x) => x.url.includes('t=155'));
    assert.ok(curStart && curEnd && nextStart, `当前片段与下一段都该被取，实际：${JSON.stringify(log.fetches)}`);
    assert.ok(
      nextStart.at >= curEnd.at,
      `下一段的预取要等当前片段取完才开始（当前片段 ${curStart.at}→${curEnd.at}，下一段 ${nextStart.at} 开始）`,
    );
  });

  test('降级服务器（没装 ffmpeg）：整首代理过来了 ⇒ 改放整首，整首只下一次', async () => {
    const log = await run({ serverCanClip: false });

    // 装的是整首，不是「从起点开始的那一段」
    assert.ok(
      log.songs.length > 0 && log.songs.every((s) => s.whole),
      `切不了就该改放整首，实际装过：${JSON.stringify(log.songs)}`,
    );
    // 整首只下一次：片段地址只被取过一次（拿回来的是整首），预取不再另取
    const clipFetches = log.fetches.filter((u) => u.includes('t='));
    assert.equal(clipFetches.length, 1, `整首只该下一次，实际：${JSON.stringify(log.fetches)}`);
    // 那份整首交给播放器（它从内存里放 ⇒ 不用再下一遍）
    assert.equal(log.wholeKept.length, 1, `整首的字节该交给播放器一次，实际 ${log.wholeKept.length} 次`);
    // 整首的字节不许留在「片段」那堆里（留着会喂错位置）
    assert.equal(log.kept.length, 0, '整首不许当成片段留在手里');
  });

  test('服务端说能切、却把整首代理过来了 ⇒ 认出来改放整首，整首不用下两遍', async () => {
    const log = await run({ wholeProxied: true });

    // 认出来了：装的是整首，不是「从起点开始的那一段」
    assert.ok(
      log.songs.length > 0 && log.songs.every((s) => s.whole),
      `认出整首就该改放整首，实际装过：${JSON.stringify(log.songs)}`,
    );
    // 整首的字节不许留在手里（留着会喂错位置）
    assert.equal(log.kept.length, 0, '整首不许当成片段留在手里');
    // 但整首的字节要交给播放器（它从内存里放整首 ⇒ 整首不用下两遍）
    assert.equal(log.wholeKept.length, 1, `整首的字节该交给播放器一次，实际 ${log.wholeKept.length} 次`);
    assert.ok(
      log.wholeKept[0].url && !log.wholeKept[0].url.includes('t='),
      `交过去的该是整首地址（不带 t/d），实际：${log.wholeKept[0].url}`,
    );
    // content-type 也要原样交过去（贴成 audio/mpeg ⇒ 非 mp3 的曲库浏览器解不出声）
    assert.equal(log.wholeKept[0].type, 'audio/flac', '整首的 content-type 要原样交给播放器');
  });

  test('ADR-0003：预取到的字节留在播放器手里（换段时不必再回源）', async () => {
    const log = await run();

    // 下一段那一份字节确实交到播放器手上了，地址和播放用的片段地址是同一个
    const kept = log.kept.find((k) => k.url.includes('t=155&d=3'));
    assert.ok(kept, `下一段的字节该留在手里，实际留下的：${JSON.stringify(log.kept.map((k) => k.url))}`);
    assert.ok(kept.bytes && kept.bytes.byteLength > 0, '留的是这一段的字节');

    // 这一段的地址只被取过一次：预取那次。播放不再另发一个请求
    const segFetches = log.fetches.filter((u) => u.includes('t=155&d=3'));
    assert.equal(segFetches.length, 1, '这一段的地址只该被取一次');
  });

  test('ADR-0010：副歌片段在下一段取完之后就取（不等这题快结束）', async () => {
    const log = await run();

    // 副歌片段这一题里就该取好（她这一题结束才用，但取的是这一题的份）
    assert.ok(
      log.fetches.some((u) => u.includes('t=99&d=46')),
      `副歌片段该取，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.kept.some((k) => k.url.includes('t=99&d=46')),
      '副歌片段的字节该留在手里（副歌一开播就能直接喂播放器）',
    );
    // 顺序：下一段取完才轮到副歌（ADR-0005 / ADR-0010 的串行）
    const nextEnd = log.ends.find((x) => x.url.includes('t=155'));
    const chorusStart = log.starts.find((x) => x.url.includes('t=99&d=46'));
    assert.ok(nextEnd && chorusStart, `下一段与副歌片段都该被取，实际：${JSON.stringify(log.fetches)}`);
    assert.ok(
      chorusStart.at >= nextEnd.at,
      `副歌片段要排在下一段之后（下一段 ${nextEnd.at} 取完，副歌 ${chorusStart.at} 开始）`,
    );
  });

  test('ADR-0010：倒计时里就开始取（排在当前片段与下一段之后）', async () => {
    const log = await runStarting({ startAt: 200 });

    // 倒计时里就排上队了（不用等这题快结束、更不用等下一首的倒计时）
    assert.ok(
      log.fetches.some((u) => u.includes('t=99&d=46')),
      `倒计时里就该把副歌片段排上队，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 顺序仍是「当前片段 → 下一段 → 副歌片段」（她是最重的一个 ⇒ 排最后）
    const order = log.fetches.filter((u) => u.includes('t=')).map((u) => {
      if (u.includes('t=200&d=3')) return '当前';
      if (u.includes('t=77&d=3')) return '下一段';
      if (u.includes('t=99&d=46')) return '副歌';
      return u;
    });
    assert.deepEqual(
      order, ['当前', '下一段', '副歌'],
      `下载的顺序该是 当前 → 下一段 → 副歌，实际：${JSON.stringify(order)}`,
    );
  });
});

describe('ADR-0011 · 副歌里就把下一首取好', () => {
  test('副歌阶段：下一首的第一段与第二段都被提前取回来（换歌那一刻直接出声）', async () => {
    const { log } = await runChorus();

    // 下一首的第一段（服务端定的起点 155、本段 3 秒）
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=155&d=3')),
      `下一首的第一段该在副歌里取回来，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 下一首的第二段也提前取好（20 秒后就要换段）
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=77&d=3')),
      `下一首的第二段该也提前取回来，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 字节留在手里：换歌那一刻不用再回源
    assert.ok(
      log.kept.some((k) => k.url.includes('song=s2') && k.url.includes('t=155&d=3')),
      `下一首第一段的字节该留在手里，实际留下的：${JSON.stringify(log.kept.map((k) => k.url))}`,
    );
  });

  test('副歌阶段：顺手把下一首的信息问出来、歌长报给服务端（服务端据此定起点）', async () => {
    const { log } = await runChorus();

    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('info=1')),
      `该问下一首的信息（拿它的歌长），实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.api.some((c) => c.path.includes('/duration') && c.body && c.body.song === 's2'),
      `该把下一首的歌长报给服务端（它靠这个定下一首的段起点），实际：${JSON.stringify(log.api)}`,
    );
  });

  test('下一首的段起点还没定：链条停在第一步（段字节不取，副歌片段也照顺序等着）', async () => {
    const { log } = await runChorus();
    // 这一份快照里起点是有的；再补一份「起点还没定」的快照
    const rt = createSongRuntime({
      mode: 'solo',
      els: mkEls(),
      hooks: {
        getPlayer: () => ({
          clip: { t: 0, d: 3 }, song: { total: 200 },
          clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
          setExternalSong: async () => {}, playSegmentAt: () => {}, stopPlayback() {},
          rememberClipBytes: (url, bytes) => { log.kept.push({ url, bytes }); return true; },
          hasClipBytes: () => false,
        }),
        getRoomId: () => 'r1', getState: () => ({}),
        api: async (path, body) => { log.api.push({ path, body }); },
        setStatus: () => {}, waitCanPlay: async () => true, getChorus: () => null,
        toast: { showToast: () => {} },
        playbackKey: (s) => `${s.songId}|${s.segmentIndex}|${s.segmentAt}`,
        isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
        guessPhases: ['starting', 'guessing'], preloadPhases: ['starting'], clearPhases: [],
        serverSkew: () => 0, startAtMs: () => 0, segmentAtMs: () => 0,
      },
    });
    const now = Date.now();
    rt.syncPlayback({
      phase: 'chorus', songId: 's1', id: 'r1', dur: 3, soloDur: 3, songDuration: 200,
      serverNow: now, segmentIndex: 2, segmentAt: now - 40000, nextSegmentAt: 0,
      startAt: 44, nextStartAt: null,
      nextSongId: 's3', nextSongAt: now + 3000,
      nextSongStartAt: 0, nextSongNextStartAt: 0, nextSongDuration: 0,
    }, null);
    await settle();

    // 段字节：起点没定 ⇒ 不取（ADR-0001：起点是服务端的唯一定义者）
    assert.ok(
      !log.fetches.some((u) => u.includes('song=s3') && u.includes('d=3')),
      `下一首的段起点还没定，不该取它的段字节，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 副歌片段**也不取**：链条是串行的（ADR-0039：第 1 段 → 第 2 段 → 第 3 段 → 副歌）
    // ⇒ 第 1 段还没定，后面的都还没轮到。
    assert.ok(
      !log.fetches.some((u) => u.includes('song=s3') && u.includes('d=46')),
      `第 1 段还没定，链条不该往后走，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 歌长照报 ⇒ 服务端据此定起点 ⇒ 下一份快照就能开跑
    assert.ok(
      log.api.some((c) => c.path.includes('/duration') && c.body && c.body.song === 's3'),
      `歌长照报（它就是让服务端定起点的那个数），实际：${JSON.stringify(log.api)}`,
    );
  });
});

// 一个猜歌相位的运行时：只看「这一页做了什么」。
//   clip：问回来的 plan.clip（false = 服务端切不了这一首）
//   loadFails：这一首装不上（播放器 reject）—— 用来验「预载失败也不许短路」
function mkGuessRt(log, { clip = true, loadFails = false } = {}) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) return { ok: true, json: async () => ({ clip, total: 200, chorusAt: 100 }) };
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };
  const player = {
    clip: { t: 0, d: 3 },
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
    setExternalSong: async () => { if (loadFails) throw new Error('这一段切不出来'); },
    playSegmentAt: () => {},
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
      api: async () => {},
      setStatus: () => {},
      waitCanPlay: async () => true,
      getChorus: () => null,
      toast: { showToast: () => {} },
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

// 猜歌相位的快照：当前片段 44 秒起、下一段 77 秒起、副歌片段 99 秒起（46 秒）
function guessSnap() {
  const now = Date.now();
  return {
    phase: 'guessing', songId: 's1', id: 'r1',
    dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 0, segmentAt: now, nextSegmentAt: now + 20000,
    startAt: 44, nextStartAt: 77,
  };
}

// ADR-0039：下一首的资源**流水线**（揭底就跑，不等那 3 秒倒计时）。
// ADR-0034（下一首的副歌片段在「进入下一首」之后取）已被 ADR-0039 取代：
//   下一首的四块资源按同一条顺序取（每取完一块报一声「加载好」），
//   揭底就开始 ⇒ 不用等「进入下一首」的倒计时，也不用等换歌那一刻。
describe('ADR-0039 · 下一首的资源流水线（揭底就跑）', () => {
  test('还没人点「进入下一首」：下一首的资源照取（揭底就跑 —— 不等那 3 秒）', async () => {
    const { log } = await runChorus({ ready: false });

    // 下一首的三段
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=155&d=3')),
      `下一首的第一段该在揭底后取，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=77&d=3')),
      `下一首的第二段该也取，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=33&d=3')),
      `下一首的第三段该也取，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 副歌片段：也照取（ADR-0039 取代 ADR-0034：不再等「进入下一首」的倒计时）
    assert.ok(
      log.fetches.some((u) => u.includes('song=s2') && u.includes('t=99&d=46')),
      `下一首的副歌片段该在揭底后取，实际取过：${JSON.stringify(log.fetches)}`,
    );
  });

  test('顺序：第 1 段 → 第 2 段 → 第 3 段 → 副歌；每取完一块报一声「加载好」（带 part）', async () => {
    // 用「还没人点『进入下一首』」的那一份：没有倒计时里那一声确认 ⇒ 报出来的就是流水线本身
    const { log } = await runChorus({ ready: false });

    const at = (frag) => log.fetches.findIndex((u) => u.includes(frag));
    const first = at('song=s2&t=155&d=3');
    const second = at('song=s2&t=77&d=3');
    const third = at('song=s2&t=33&d=3');
    const chorus = at('song=s2&t=99&d=46');

    assert.ok(first >= 0 && second >= 0 && third >= 0 && chorus >= 0, `四块都该被取，实际取过：${JSON.stringify(log.fetches)}`);
    assert.ok(
      first < second && second < third && third < chorus,
      `顺序该是「下一首第一段 → 第二段 → 第三段 → 副歌」，实际：${JSON.stringify(log.fetches)}`,
    );
    // 「加载好」带 part，一块一声（服务端换歌的门只认第 1 段）
    const parts = log.api.filter((c) => c.path.includes('/loaded') && c.body && c.body.song === 's2').map((c) => c.body.part);
    assert.deepEqual(parts, ['seg1', 'seg2', 'seg3', 'chorus'], `每块该报一声「加载好」，实际：${JSON.stringify(parts)}`);
  });

  test('同一首只发一次（快照每 400ms 来一份，也不重发）', async () => {
    const { log } = await runChorus({ snapshots: 3 });

    const n = log.fetches.filter((u) => u.includes('song=s2') && u.includes('t=99&d=46')).length;
    assert.equal(n, 1, `下一首的副歌片段只该发一次，实际发了 ${n} 次：${JSON.stringify(log.fetches)}`);
    const parts = log.api.filter((c) => c.path.includes('/loaded') && c.body && c.body.song === 's2').map((c) => c.body.part);
    assert.deepEqual(parts.filter((p) => p !== 'seg1'), ['seg2', 'seg3', 'chorus'], `流水线该报 seg2 / seg3 / chorus，实际：${JSON.stringify(parts)}`);
    // 第 1 段只有流水线那一声（换歌倒计时里**不再**多报一声 —— ADR-0039）
    assert.equal(parts.filter((p) => p === 'seg1').length, 1, `第 1 段只该有流水线那一声，实际：${JSON.stringify(parts)}`);
  });

  test('预载失败也不许短路：下一段与副歌片段照排', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };
    const rt = mkGuessRt(log, { loadFails: true });
    rt.syncPlayback(guessSnap(), null);
    await settle();
    rt.roomAudio.reset();     // 别让「过一会儿再试一次」的定时器把测试拖住

    assert.ok(
      log.fetches.some((u) => u.includes('t=77&d=3')),
      `预载失败也不许把下一段的预取一起带走，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.fetches.some((u) => u.includes('t=99&d=46')),
      `预载失败也不许把副歌片段的预取一起带走，实际取过：${JSON.stringify(log.fetches)}`,
    );
  });

  test('「没取到」不许当成「取到了」（取不到的那块不报「加载好」）', async () => {
    const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], api: [] };
    const rt = mkGuessRt(log, { clip: false });   // 服务端切不了这一首
    rt.syncPlayback(guessSnap(), null);
    await settle();

    // 切不了 ⇒ 这一块取不到 ⇒ 不许报「加载好」（服务端换歌的门就靠这个信号）
    const loaded = log.api.filter((c) => c.path.includes('/loaded'));
    assert.deepEqual(loaded, [], `切不了的这一首不该报「加载好」，实际：${JSON.stringify(loaded)}`);
  });
});

describe('ADR-0004 · 开播前就把第一段取好 / 到点自己切', () => {
  test('开场倒计时里就把第一段提前取好（不再取「t=0&d=1」的占位片段）', async () => {
    const log = await runStarting({ startAt: 200 });

    // 第一段（服务端定的起点 200、本段 3 秒）在倒计时里就取回来了
    assert.ok(
      log.fetches.some((u) => u.includes('t=200&d=3')),
      `第一段该在倒计时里提前取，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      log.kept.some((k) => k.url.includes('t=200&d=3')),
      '第一段的字节该留在手里（开播那一刻直接喂播放器）',
    );
    // 不再取「0 秒起、1 秒长」的占位片段：服务端要为此白切一段，还跟真正要用的抢机器
    assert.ok(
      !log.fetches.some((u) => u.includes('t=0&d=1')),
      `不该再取占位片段，实际取过：${JSON.stringify(log.fetches)}`,
    );
  });

  test('到点自己切段：不等服务端那一拍（服务端每 400ms 才看一次房间）', async () => {
    const { log, playsBefore } = await runLocalSwitch({ switchIn: 100 });

    assert.equal(playsBefore, 1, '第一段先放着');
    assert.equal(log.plays.length, 2, '到点了就该自己切到下一段（服务端那条推送还没来）');
    assert.equal(log.plays[1].start, 155, '切过去的那一段就是服务端定好的那个起点');
  });
});

describe('ADR-0005 + ADR-0006 · 下载的顺序：当前片段 → 预取片段 → 副歌片段', () => {
  test('副歌片段排在最后：不挤慢马上要用的当前片段和下一段', async () => {
    const log = await runStarting({ startAt: 200, thenGuessing: true });

    const at = (frag) => log.fetches.findIndex((u) => u.includes(frag));
    const cur = at('t=200&d=3');       // 当前片段（60 秒后就要响）
    const next = at('t=77&d=3');       // 下一段（20 秒后要用）
    const chorus = at('t=99&d=46');    // 副歌片段（这题结束后才用得上，最重的一个）

    assert.ok(cur >= 0, `当前片段该被取，实际取过：${JSON.stringify(log.fetches)}`);
    assert.ok(next >= 0, `下一段该被取，实际取过：${JSON.stringify(log.fetches)}`);
    assert.ok(chorus >= 0, `副歌片段该被取，实际取过：${JSON.stringify(log.fetches)}`);
    assert.ok(
      cur < next && next < chorus,
      `下载顺序该是「当前片段 → 预取片段 → 副歌片段」，实际：${JSON.stringify(log.fetches)}`,
    );
  });

  test('取副歌片段不挡着当前片段：当前片段先到手，副歌后取', async () => {
    const log = await runStarting({ startAt: 200, thenGuessing: true });

    // 当前片段的字节先到手（它在手边 ⇒ 开播那一刻直接喂播放器）
    const curAt = log.fetches.findIndex((u) => u.includes('t=200&d=3'));
    const chorusAt = log.fetches.findIndex((u) => u.includes('t=99&d=46'));
    assert.ok(curAt < chorusAt, '当前片段要先取，副歌片段后取');
    assert.ok(
      log.kept.some((k) => k.url.includes('t=200&d=3')),
      '当前片段的字节该留在手里（副歌那 745KB 不该把它挤掉）',
    );
  });
});

describe('ADR-0006 · 迟到的旧快照 / 起点没定不取字节', () => {
  test('迟到的旧快照不许把客户端倒回上一段', async () => {
    const { log, playsBefore, playsAfterSwitch } = await runLocalSwitch({ switchIn: 100 });

    assert.equal(playsBefore, 1, '第一段先放着');
    assert.equal(playsAfterSwitch, 2, '到点了就该自己切到下一段（服务端那条推送还没来）');
    // 服务端那份「还停在上一段」的快照到了（切段推送最晚晚 400ms）：
    // 客户端已经切到下一段了，不许再倒回去 —— 倒回去这一段就晚几百毫秒才出声，
    // 中间还把上一段重播了一遍（实测 40 秒那段晚了 338ms）
    assert.equal(log.plays.length, 2, '迟到的旧快照不许倒回上一段');
  });

  test('起点还没定下来时不取任何字节（不抢真正要用的那一段的机器）', async () => {
    // 服务端还不知道歌长（songDuration=0）、起点也还没定（startAt=0）
    const log = await runStarting({ startAt: 0, songDuration: 0 });

    assert.ok(
      !log.fetches.some((u) => u.includes('t=0&d=3')),
      `不该取「0 秒起」的占位片段，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      !log.fetches.some((u) => u.includes('t=0&d=1')),
      `也不该取 1 秒长的占位片段，实际取过：${JSON.stringify(log.fetches)}`,
    );
    // 但要问一次切片信息（拿歌长）并报上去 —— 服务端靠它定起点
    assert.ok(
      log.fetches.some((u) => u.includes('info=1')),
      '该问一次切片信息（拿歌长）',
    );
    assert.ok(
      log.api.some((c) => c.path.includes('/duration')),
      '该把歌长报给服务端（它靠这个定起点）',
    );
  });

  test('服务端把起点定好之后，那一段才取回来', async () => {
    const log = await runStarting({ startAt: 0, songDuration: 0, thenStartAt: 200 });

    assert.ok(
      log.fetches.some((u) => u.includes('t=200&d=3')),
      `起点定好之后就该取那一段，实际取过：${JSON.stringify(log.fetches)}`,
    );
    assert.ok(
      !log.fetches.some((u) => u.includes('t=0&d=3')),
      '那个占位窗口始终不该被取过',
    );
  });
});

// ADR-0036（歌长揭底后就报）+ ADR-0040（副歌起点不报）：
// 下一首的「排期」里**只剩歌长** —— 服务端靠它定下一首的段起点。
describe('ADR-0036 + ADR-0040 · 下一首的排期：歌长揭底后报，副歌起点不报', () => {
  test('下一首的歌长：同一首只报一次（快照每 400ms 来一份也不重发）', async () => {
    const { log } = await runChorus({ snapshots: 3 });

    const dur = log.api.filter((c) => c.path.endsWith('/duration'));
    assert.equal(dur.length, 1, `下一首的歌长只该报一次，实际报 ${dur.length} 次：${JSON.stringify(log.api)}`);
    // 报的是**下一首**：带歌号（服务端按歌号存，不污染当前这一首）
    assert.equal(dur[0].body.song, 's2');
  });

  test('两份快照挤在一起到（上一趟还没报完）：歌长也只报一次', async () => {
    // 不等上一趟报完就来第二份快照 ⇒ 没有「报成功才记去重」这道拦 ⇒
    // 得靠「在飞守卫」挡住（快照 400ms 一份，而报是要等一个网络往返的）
    const { log } = await runChorus({ snapshots: 2, burst: true });

    const dur = log.api.filter((c) => c.path.endsWith('/duration'));
    assert.equal(dur.length, 1, `下一首的歌长只该报一次，实际报 ${dur.length} 次：${JSON.stringify(log.api)}`);
  });

  test('切片模式：下一首的副歌起点不报（服务端自己算得出 —— ADR-0040）', async () => {
    // ?info=1 回的 chorusAt 就是服务端自己分析出来的（server/clip.mjs，缓存在 clip 目录里）
    // ⇒ 客户端再报一遍，是把同一个数在房间里传一趟（实测还晚了 8 秒）。
    const { log } = await runChorus({ snapshots: 3 });

    assert.equal(
      log.api.filter((c) => c.path.endsWith('/chorus')).length,
      0,
      `切片模式下不该报副歌起点，实际：${JSON.stringify(log.api)}`,
    );
  });

  test('切片模式：这一首的副歌起点也不报（服务端已经知道）', async () => {
    // 服务端把每一首的副歌起点算好存在 clip 缓存里 ⇒ 换歌那一刻直接取用（js/room/songs.mjs）
    const log = await runStarting({ chorusAt: 100 });

    assert.equal(
      log.api.filter((c) => c.path.endsWith('/chorus')).length,
      0,
      `服务端已知就不该再报，实际报：${JSON.stringify(log.api)}`,
    );
  });

  test('下一首的「加载好」：流水线报四块（带 part），换歌倒计时里不再多报', async () => {
    const { log, rt } = await runChorus();

    const loaded = log.api.filter((c) => c.path.endsWith('/loaded') && c.body && c.body.song === 's2');
    const parts = loaded.map((c) => c.body.part);
    // 流水线：第 1 段 → 第 2 段 → 第 3 段 → 副歌，各一声
    assert.deepEqual(
      parts,
      ['seg1', 'seg2', 'seg3', 'chorus'],
      `流水线该报 seg1 / seg2 / seg3 / chorus，实际：${JSON.stringify(parts)}`,
    );
    // 换歌倒计时里**不再**多报一声「准备好了」（ADR-0039：倒计时里那一声被砍掉了）——
    // 服务端数完倒计时看的就是流水线那一声（下一首的第 1 段在手了）。

    // 换过去之后：客户端会把「当前这一首」那条链重跑一遍（ADR-0039）
    // ⇒ 同一首歌的同一块**只报一次**：去重键是「块:歌号」，不带「用途」这一维
    //   （ADR-0040：服务端按房间当下的状态自己分「这一首/下一首」，
    //     客户端再说一遍「这是下一首的」反而会让服务端认错角色）
    await rt.reportLoaded('s2', 'seg1');
    await rt.reportLoaded('s2', 'seg2');
    await rt.reportLoaded('s2', 'seg3');
    await rt.reportLoaded('s2', 'chorus');
    assert.equal(
      log.api.filter((c) => c.path.endsWith('/loaded')).length,
      loaded.length,
      `同一首歌同一块不该再报，实际：${JSON.stringify(log.api)}`,
    );
  });
});
