// ADR-0044：副歌片段（46 秒 ≈ 750KB）**分块顺序取**，一次只让一小块在飞。
//
// 为什么这条值得锁住：浏览器在**同一条 HTTP/2 连接**上，一个大响应体在飞，
// 会把后面的小请求压在它后面（实测：750KB 在飞 ⇒ 后面那个几字节的 POST 等 1.7s；
// 50KB ⇒ 63ms）。副歌片段一下手，点「进入下一首」的 /ready 就排在它后面（线上 1.97s）。
//
// 缝：页面运行时的公开接口 —— createSongRuntime() 的 syncPlayback(快照, 上一份快照)，
// 以及取字节那一层（js/room-page/clip-fetch.mjs 的 fetchClipBytes）。
// 观察的是「这个页面做了什么」：每个请求什么时候发出去、带什么 Range、什么时候回来。
// 不碰 song.mjs 内部状态，也不开浏览器。
//
// 替身：document、fetch（记时间与 Range）、播放器、els。替的是浏览器环境，不是产品代码。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');
const { fetchClipBytes, CLIP_CHUNK_BYTES } = await import('../js/room-page/clip-fetch.mjs');

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
});

const settle = () => new Promise((r) => setTimeout(r, 20));   // 让那一两下 fetch 走完
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// 等到「不再有新的请求发出去」为止（连着三拍没有新请求就算安静了）。
// 不能只等「有字节到手」—— 那时副歌片段那一趟可能还在半路上。
async function waitQuiet(log, ticks = 200) {
  let last = -1, quiet = 0;
  for (let i = 0; i < ticks; i++) {
    await settle();
    if (log.starts.length === last) {
      quiet++;
      if (quiet >= 3) return;
    } else {
      quiet = 0;
      last = log.starts.length;
    }
  }
}

// Range 头长什么样：`bytes=0-49151`
const rangeOf = (opts) => {
  const h = opts && opts.headers;
  if (!h) return null;
  const v = h.range || h.Range || null;
  return v ? String(v) : null;
};

// 一个只会按 Range 卖字节的假服务端。
//   clipBytes：副歌片段（d=46）那份一共多大；
//   wholeBytes：服务端不认 Range 时回的那一大块（默认 = clipBytes）；
//   ignoreRange：假装服务端不认 Range（回 200 + 整段）。
function makeServer(log, { clipBytes = 200000, wholeBytes = null, ignoreRange = false } = {}) {
  const total = wholeBytes == null ? clipBytes : wholeBytes;
  // 3 秒的那一段（d=3）本来就小，给它一份「像一段」的字节；d=46 给 clipBytes 那么多。
  const sizeFor = (u) => (u.includes('d=3') ? 48000 : clipBytes);
  return async (url, opts) => {
    const u = String(url);
    const range = rangeOf(opts);
    log.fetches.push(u);
    log.starts.push({ url: u, at: Date.now(), range });
    if (u.includes('&info=1')) {
      // 问切片信息：这一首能切片（clip: true），有多长，副歌在哪儿
      return { ok: true, status: 200, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
    }
    const size = sizeFor(u);
    if (ignoreRange || !range) {
      await delay(5);
      log.ends.push({ url: u, at: Date.now(), range });
      return {
        ok: true, status: 200,
        headers: fakeHeaders({ 'content-type': 'audio/mpeg' }),
        arrayBuffer: async () => synthBytes(0, size),
      };
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = Number(m[1]);
    const wantEnd = m[2] === '' ? size - 1 : Number(m[2]);
    const last = Math.min(wantEnd, size - 1);
    await delay(5);
    log.ends.push({ url: u, at: Date.now(), range });
    return {
      ok: true, status: 206,
      headers: fakeHeaders({
        'content-type': 'audio/mpeg',
        'content-range': `bytes ${start}-${last}/${size}`,
      }),
      arrayBuffer: async () => synthBytes(start, last - start + 1),
    };
  };
}

// 假 headers：只认 get('content-range') / get('content-type')（客户端只读这两个）
function fakeHeaders(map) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (k) => (lower.has(String(k).toLowerCase()) ? lower.get(String(k).toLowerCase()) : null) };
}

// 每一字节都带自己的位置 ⇒ 拼错位置一眼看得出来
function synthBytes(start, len) {
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) b[i] = (start + i) % 251;
  return b.buffer;
}

// 页面运行时（替身：fetch、播放器、els；api 的调用记进 log）
function makeRt(log, serverOpts = {}) {
  globalThis.fetch = makeServer(log, serverOpts);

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
    rememberWholeBytes: (url, bytes) => { log.wholes.push({ url, bytes }); return true; },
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

const mkLog = () => ({
  fetches: [], starts: [], ends: [], plays: [], status: [], toasts: [],
  songs: [], kept: [], wholes: [], api: [],
});

describe('ADR-0044 · 分块取片段字节（clip-fetch）', () => {
  test('分块顺序取：每块 ≤ 48KB，一次只发一块，拼出来的字节位置对得上', async () => {
    const log = mkLog();
    globalThis.fetch = makeServer(log, { clipBytes: 200000 });
    const got = await fetchClipBytes('/api/room/r1/audio?song=s1&t=99&d=46', { 'x-gts-prefetch': '1' }, {
      chunked: true, maxBytes: 768000,
    });

    const ranges = log.starts.map((x) => x.range);
    assert.ok(ranges.every(Boolean), `每一块都得带 Range 头，实际：${JSON.stringify(ranges)}`);
    assert.ok(ranges.length >= 2, `200KB 该分几块取，实际 ${ranges.length} 块`);

    // 块的大小：除最后一块外都是 48KB
    const parsed = ranges.map((r) => /^bytes=(\d+)-(\d+)$/.exec(r).slice(1).map(Number));
    for (let i = 0; i < parsed.length - 1; i++) {
      const size = parsed[i][1] - parsed[i][0] + 1;
      assert.equal(size, CLIP_CHUNK_BYTES, `第 ${i + 1} 块该是 ${CLIP_CHUNK_BYTES} 字节，实际 ${size}`);
    }
    // 位置连着、盖满整段
    assert.equal(parsed[0][0], 0, '第一块该从 0 开始');
    for (let i = 1; i < parsed.length; i++) {
      assert.equal(parsed[i][0], parsed[i - 1][1] + 1, `第 ${i + 1} 块该接着第 ${i} 块`);
    }
    assert.equal(parsed[parsed.length - 1][1], 199999, '最后一块该盖到整段末尾');

    // 顺序取：下一块**在上一块回来之后**才发出去（并行取 ⇒ 在飞的字节更多 ⇒ 更堵）
    for (let i = 1; i < log.starts.length; i++) {
      assert.ok(
        log.starts[i].at >= log.ends[i - 1].at,
        `第 ${i + 1} 块该等第 ${i} 块回来再发（并行会更堵）：${JSON.stringify(log.starts)} / ${JSON.stringify(log.ends)}`,
      );
    }

    // 拼出来的字节：长度对、每个位置的值对
    assert.equal(got.bytes.byteLength, 200000);
    const view = new Uint8Array(got.bytes);
    for (const i of [0, 1, 49151, 49152, 98303, 199999]) {
      assert.equal(view[i], i % 251, `第 ${i} 个字节该是 ${i % 251}，实际 ${view[i]}`);
    }
    assert.equal(got.chunked, true);
  });

  test('服务端不认 Range（回 200 整段）⇒ 那一趟就是全部，不分块', async () => {
    const log = mkLog();
    globalThis.fetch = makeServer(log, { clipBytes: 200000, ignoreRange: true });
    const got = await fetchClipBytes('/api/room/r1/audio?song=s1&t=99&d=46', null, {
      chunked: true, maxBytes: 768000,
    });
    assert.equal(log.starts.length, 1, `服务端不认 Range 时不该再发第二趟，实际 ${log.starts.length} 趟`);
    assert.equal(got.bytes.byteLength, 200000);
  });

  test('服务端把整首代理过来（整段比「一段」该有的还大）⇒ 退回整段取一次', async () => {
    const log = mkLog();
    globalThis.fetch = makeServer(log, { clipBytes: 1000000, wholeBytes: 1000000 });
    const got = await fetchClipBytes('/api/room/r1/audio?song=s1&t=99&d=46', null, {
      chunked: true, maxBytes: 768000,
    });
    assert.equal(log.starts.length, 2, `认出是整首就该退回整段取一次，实际 ${log.starts.length} 趟`);
    assert.equal(log.starts[1].range, null, '退回的那一趟不该再带 Range 头');
    assert.equal(got.bytes.byteLength, 1000000);
  });

  test('404 还是 404（错误上带状态码，ADR-0041 的语义没变）', async () => {
    globalThis.fetch = async () => ({ ok: false, status: 404, headers: fakeHeaders({}) });
    await assert.rejects(
      () => fetchClipBytes('/api/room/r1/audio?song=nope&t=99&d=46', null, { chunked: true }),
      (e) => e && e.status === 404,
    );
  });
});

describe('ADR-0044 · 副歌片段走分块那条路（页面运行时）', () => {
  // 猜歌阶段：这一首的流水线跑起来（第 1 段 → 第 2 段 → 第 3 段 → 副歌片段）。
  async function runGuessPhase(serverOpts = {}) {
    const log = mkLog();
    const rt = makeRt(log, serverOpts);
    const now = Date.now();
    const guess = {
      phase: 'guessing', songId: 's1', id: 'r1',
      dur: 3, soloDur: 3, songDuration: 200, serverNow: now,
      segmentIndex: 0, segmentAt: now - 1000, nextSegmentAt: now + 20000,
      startAt: 44, nextStartAt: 77,
    };
    rt.syncPlayback(guess, null);
    await waitQuiet(log);
    return log;
  }

  test('副歌片段（46 秒那一大块）分块取，顺序、每块 ≤ 48KB', async () => {
    const log = await runGuessPhase({ clipBytes: 200000 });

    const chorusReqs = log.starts.filter((x) => x.url.includes('d=46'));
    assert.ok(chorusReqs.length >= 2, `副歌片段该分块取，实际 ${chorusReqs.length} 趟`);
    assert.ok(chorusReqs.every((x) => x.range), `副歌片段每一块都得带 Range 头，实际：${JSON.stringify(chorusReqs.map((x) => x.range))}`);
    // 顺序
    for (let i = 1; i < chorusReqs.length; i++) {
      const prevEnd = log.ends.find((e) => e.url === chorusReqs[i - 1].url && e.range === chorusReqs[i - 1].range);
      assert.ok(prevEnd && chorusReqs[i].at >= prevEnd.at, '副歌片段的块该顺序取（并行会更堵）');
    }
    // 字节到手里了（拼好的那一份）
    const kept = log.kept.find((k) => k.url.includes('d=46'));
    assert.ok(kept, `副歌片段的字节该留在手里，实际：${JSON.stringify(log.kept.map((k) => k.url))}`);
    assert.equal(kept.bytes.byteLength, 200000);
  });

  test('3 秒的那一段还是一次取完（不分块）', async () => {
    const log = await runGuessPhase({ clipBytes: 200000 });
    const segReqs = log.starts.filter((x) => x.url.includes('d=3'));
    assert.ok(segReqs.length >= 1, '3 秒的那一段该取过');
    assert.ok(
      segReqs.every((x) => !x.range),
      `3 秒的那一段（约 48KB）不分块，实际：${JSON.stringify(segReqs.map((x) => x.range))}`,
    );
  });

  test('服务端把整首代理过来 ⇒ 那一段取不到：不把整首当片段留下，也不下整首（ADR-0046：没有整首可退）', async () => {
    const log = await runGuessPhase({ clipBytes: 1000000, wholeBytes: 1000000 });
    const keptClip = log.kept.find((k) => k.url.includes('d=46'));
    assert.equal(keptClip, undefined, '整首不该被当成片段留在手里（那会喂错位置）');
    // 没有整首可退 ⇒ 不把整首交给播放器（ADR-0046：整首那条路已经删了）
    assert.equal(log.wholes.length, 0, '不该把整首交给播放器（ADR-0046：没有整首可退）');
    // 也不必把那一大块整个下下来：认出来太大就当场放弃（只下了第一块 48KB）
    const chorusReqs = log.starts.filter((x) => x.url.includes('d=46'));
    assert.equal(chorusReqs.length, 1, `认出来太大就该停（只发第一块），实际发了 ${chorusReqs.length} 块`);
    assert.equal(chorusReqs[0].range, 'bytes=0-49151', '只该发第一块 48KB');
  });
});
