// ADR-0041：服务端**不认**这个歌号（404）⇒ 客户端别把它当成「这一段切不出来」。
//
// 缝：页面运行时的公开接口 —— createSongRuntime() 的 syncPlayback(快照)。
// 观察的是「这个页面做了什么」：请求了哪些地址、给播放器装了什么。
// 不碰 song.mjs 内部状态，也不开浏览器。
//
// 为什么要有这个测试（线上实测出来的毛病）：
//   404 的意思不是「这一段切不出来」，而是「服务端不认这个歌号」
//   （那个号被退回曲库了，或者房间已经不在 ⇒ server/rooms-http.mjs 找不到就 404）。
//   旧口径把两者混在一起：404 ⇒ 回落整首 ⇒ 整首用的是**同一个号** ⇒ 又 404
//   ⇒ 控制台里多一条整首请求，房间页那条「正在加载」也永远等不到东西。
//   正确的口径：404 = 这一首没法放 ⇒ 不回落、也不重试（同一个号再问一次还是 404）。
//
// ADR-0046 之后**没有整首可退**了：服务端硬依赖 ffmpeg，房间页的音频一律是「歌里的某一段」。
// 所以 502（这一段切不出来）的口径也一起变了：不回落整首 ⇒ 这一轮不出声（重试三次都不成就不出声）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// song.mjs 会碰 document.body.classList —— 页面运行时在浏览器里才有，这里给个够用的替身。
globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
});

const settle = () => new Promise((r) => setTimeout(r, 40));

// 跑一次「这一首要开播」的装载。
//   clipStatus：片段地址回什么（404 = 服务端不认这个号；502 = 这一段切不出来）
async function run({ clipStatus = 404 } = {}) {
  const log = { fetches: [], songs: [] };

  globalThis.fetch = async (url) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) {
      return { ok: true, json: async () => ({ total: 200, chorusAt: 100 }) };
    }
    return { ok: false, status: clipStatus, arrayBuffer: async () => new ArrayBuffer(0) };
  };

  const player = {
    clip: { t: 0, d: 3 },
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
    setExternalSong: async (song, opts) => {
      log.songs.push(opts && opts.clip ? { clip: opts.clip } : { whole: true });
      player.clip = opts && opts.clip ? opts.clip : null;
    },
    playSegmentAt: () => {},
    stopPlayback() {},
    rememberClipBytes: () => true,
    hasClipBytes: () => false,
  };

  const rt = createSongRuntime({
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

  const now = Date.now();
  const snap = {
    phase: 'starting', songId: 's1', id: 'r1', dur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 0, segmentAt: now, nextSegmentAt: now + 20000, nextStartAt: 155, startAt: 44,
  };
  rt.syncPlayback(snap, null);
  await settle();
  await settle();
  rt.roomAudio.reset();     // 别让「过一会儿再试一次」的定时器把测试拖住
  return log;
}

// 片段地址 = 带 t= 的那些；整首地址 = 只带 song= 的那些。
const clipReqs = (log) => log.fetches.filter((u) => u.includes('t='));
const wholeReqs = (log) => log.fetches.filter((u) => u.includes('audio?song=') && !u.includes('info=1') && !u.includes('t='));

describe('ADR-0041 · 404 = 服务端不认这个歌号', () => {
  test('404：不许回落整首（整首是同一个号，必然也 404）', async () => {
    const log = await run({ clipStatus: 404 });
    assert.deepEqual(wholeReqs(log), [], `不该有整首请求，实际：${JSON.stringify(log.fetches)}`);
    assert.deepEqual(log.songs, [], `不该给播放器装整首，实际：${JSON.stringify(log.songs)}`);
  });

  test('404：不许重试（同一个号再问一次还是 404）', async () => {
    const log = await run({ clipStatus: 404 });
    assert.equal(clipReqs(log).length, 1, `片段请求只该发一次，实际：${JSON.stringify(clipReqs(log))}`);
  });

  test('502（这一段切不出来）：没有整首可退 ⇒ 这一轮不出声（ADR-0046）', async () => {
    const log = await run({ clipStatus: 502 });
    assert.deepEqual(wholeReqs(log), [], `不该有整首请求，实际：${JSON.stringify(log.fetches)}`);
    assert.deepEqual(log.songs, [], `切不出来就不给播放器装东西，实际：${JSON.stringify(log.songs)}`);
  });
});

// ADR-0048：502 = 这首文件自己切不出来（DAV 上读不到 / 没有音频帧）⇒ 同一首的其余段别再问。
// 现象：曲库里一个死文件被抽进房间时，流水线要按 PIPE_MAX_TRIES（3 次 × 2 秒）把每一段都重试一遍，
// 白白占掉 20 秒网络与服务端的 ffmpeg 名额，还把换歌门拖到 AWAIT_LOAD_MS（8 秒）超时 —— 干等，等到还是静音。
describe('ADR-0048 · 502 = 这一首切不出来 ⇒ 别的段不再发请求', () => {
  test('502 之后，同一首的第 2、3 段与副歌片段不再请求', async () => {
    const log = { fetches: [], songs: [] };
    globalThis.fetch = async (url) => {
      const u = String(url);
      log.fetches.push(u);
      if (u.includes('&info=1')) return { ok: true, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
      return { ok: false, status: 502, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const player = {
      clip: { t: 0, d: 3 }, song: { total: 200 },
      clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
      setExternalSong: async () => {},
      playSegmentAt: () => {}, stopPlayback() {},
      rememberClipBytes: () => true, hasClipBytes: () => false, rememberWholeBytes: () => true,
    };
    const rt = createSongRuntime({
      mode: 'solo', els: mkEls(),
      hooks: {
        getPlayer: () => player, getRoomId: () => 'r1', getState: () => ({}),
        api: async () => {}, setStatus: () => {}, waitCanPlay: async () => true,
        getChorus: () => null, toast: { showToast: () => {} },
        playbackKey: (s) => `${s.songId}|${s.segmentIndex}|${s.segmentAt}`,
        isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
        guessPhases: ['starting', 'guessing'], preloadPhases: ['starting'], clearPhases: [],
        serverSkew: () => 0, startAtMs: () => 0, segmentAtMs: () => 0,
      },
    });
    const now = Date.now();
    const s1 = {
      phase: 'starting', songId: 's1', id: 'r1', dur: 3, songDuration: 200, serverNow: now,
      segmentIndex: 0, segmentAt: now, nextSegmentAt: now, nextStartAt: 155, startAt: 44,
    };
    rt.syncPlayback(s1, null);
    await settle();
    // 换到猜歌相位 ⇒ 流水线继续跑第 2、3 段与副歌片段
    const s2 = { ...s1, phase: 'guessing' };
    rt.syncPlayback(s2, s1);
    await settle();
    await settle();
    rt.roomAudio.reset();
    assert.equal(clipReqs(log).length, 1, `同一首只该发一次片段请求，实际：${JSON.stringify(clipReqs(log))}`);
  });
});
