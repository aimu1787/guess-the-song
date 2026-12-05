// GTS-31：猜歌提前结束（全员答对 / 过半放弃）进副歌时，客户端不许再切段、不许再预取这一题
// 的下一段；副歌的封面不许被清掉再取一次（ADR-0012）。
//
// 缝：页面运行时的公开接口 ——
//   · createSongRuntime() 的 syncPlayback(快照, 上一份快照)：这一份页面做了什么；
//   · createChorusRuntime() 的 playChorusForRoom(快照)：装副歌那一刻带了什么。
// 不碰 song.mjs / chorus.mjs 内部状态，也不开浏览器。
//
// 替身：document（只用到 body.classList）、localStorage、fetch、播放器、els。
// 替的是浏览器环境，不是产品代码。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// song.mjs / chorus.mjs 会碰 document.body.classList —— 页面运行时在浏览器里才有，这里给个够用的替身。
globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { createSongRuntime } = await import('../js/room-page/song.mjs');
const { createChorusRuntime } = await import('../js/room-page/chorus.mjs');

// 一个够用的 <img> 替身：记下每一次写的地址（封面被取几次，就看这里）
function mkArt() {
  const art = {
    _src: '',
    writes: [],
    getAttribute(k) { return k === 'src' ? art._src : null; },
    setAttribute(k, v) { if (k === 'src') { art._src = v; art.writes.push(v); } },
    removeAttribute(k) { if (k === 'src') { art._src = ''; art.writes.push(''); } },
    get src() { return art._src; },
    set src(v) { art._src = v; art.writes.push(v); },
    classList: { add() {}, remove() {} },
    parentElement: { classList: { add() {}, remove() {} } },
  };
  return art;
}

const mkEls = () => ({
  title: { textContent: '' }, artist: { textContent: '' }, album: { textContent: '' },
  era: { textContent: '' }, durBadge: { textContent: '' },
  start: { value: '' }, dur: { value: '' },
  art: mkArt(),
});

const settle = () => new Promise((r) => setTimeout(r, 30));   // 让那一下预取 fetch 走完

// 页面运行时（song.mjs）的替身环境。
// 返回 { rt, log, state }：state 是「页面手上最新的那份快照」，
// syncPlayback 喂进来的那一份要自己同步进 state —— 真实页面里 applyState 先换 st 再跑同步。
function mkPage() {
  const log = { fetches: [], plays: [], status: [], toasts: [], songs: [], kept: [], covers: [], els: mkEls() };

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    log.fetches.push(u);
    if (u.includes('&info=1')) {
      // 问切片信息：这一首能切片（clip: true），有多长，副歌在哪儿
      return { ok: true, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
    }
    if (!(opts && opts.headers && opts.headers['x-gts-prefetch'])) {
      await new Promise((r) => setTimeout(r, 20));   // 装载那一路慢一点
    }
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };

  const player = {
    clip: null,
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
    setExternalSong: async (song, opts) => {
      log.songs.push({ art: song.art, src: song.src, clip: opts && opts.clip ? opts.clip : null });
      player.clip = opts && opts.clip ? opts.clip : null;
    },
    playSegmentAt: (start, len) => { log.plays.push({ start, len }); },
    stopPlayback() {},
    rememberClipBytes: (url) => { log.kept.push({ url }); return true; },
    hasClipBytes: (url) => log.kept.some((k) => k.url === url),
    rememberWholeBytes: (url) => { log.kept.push({ url }); return true; },
    setPlayGate: () => {},
    // 封面归播放器管（见 js/room-page/SPEC.md「共享播放器与音频」）：页面只报地址
    setCover: (url) => { log.covers.push(url); },
  };

  const state = { cur: null };
  const rt = createSongRuntime({
    mode: 'solo',
    els: log.els,
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => state.cur,
      api: async () => {},
      setStatus: (t) => { log.status.push(String(t)); },
      waitCanPlay: async () => true,
      getChorus: () => null,
      toast: { showToast: (text, opts) => { log.toasts.push({ text, tone: opts && opts.tone }); } },
      // 真实页面里副歌的播放 key 与猜歌段不同（boot.mjs 的 playbackKey）
      playbackKey: (s) => (s.phase === 'chorus'
        ? `${s.songId}|chorus`
        : `${s.songId}|${isFinite(s.segmentIndex) ? s.segmentIndex : 0}|${s.segmentAt || 0}`),
      isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
      guessPhases: ['starting', 'guessing'],
      preloadPhases: ['starting'],
      clearPhases: ['starting'],
      stopPlaybackOnClear: (s) => s.phase === 'starting',
      resetRoomAudioOnClear: () => true,
      serverSkew: () => 0,
      startAtMs: () => 0,
      segmentAtMs: () => 0,
    },
  });
  return { rt, log, state };
}

// 猜歌阶段的那份快照
function guessingSnap(now, over = {}) {
  return {
    phase: 'guessing', songId: 's1', id: 'r1', dur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 0, segmentAt: now, nextSegmentAt: now + 150, nextStartAt: 155, startAt: 44,
    guessDeadline: now + 60000,
    ...over,
  };
}

// 进副歌之后的那份快照（服务端把「下一段」撒手了：nextSegmentAt = 0、nextStartAt = null）
function chorusSnap(now, over = {}) {
  return {
    phase: 'chorus', songId: 's1', id: 'r1', dur: 3, songDuration: 200, serverNow: now,
    segmentIndex: 0, segmentAt: now, nextSegmentAt: 0, nextStartAt: null,
    guessDeadline: now + 60000, chorusAt: 100,
    song: { title: '测试歌', artist: '测试歌手', album: '测试专辑', year: 2000 },
    ...over,
  };
}

describe('GTS-31 · 猜歌提前结束：客户端不再切段', () => {
  test('进副歌之后到点：不许再切段（切了就把正在放的副歌冲掉）', async () => {
    const { rt, log, state } = mkPage();
    const now = Date.now();

    const seg1 = guessingSnap(now);
    state.cur = seg1;
    rt.syncPlayback(seg1, null);
    await settle();
    assert.equal(log.plays.length, 1, '第一段先放着');

    // 猜歌提前结束（全员答对 / 过半放弃）⇒ 服务端把「下一段」撒手了，推来副歌这份快照
    const chorus = chorusSnap(now);
    state.cur = chorus;
    rt.syncPlayback(chorus, seg1);
    await settle();

    // 原来那个「下一段」的时刻到了
    await new Promise((r) => setTimeout(r, 300));

    assert.equal(log.plays.length, 1, '进副歌之后到点不许再切段');
    assert.ok(
      !log.songs.some((x) => x.clip && x.clip.t === 155),
      `不许再装预取的那一段，实际装过：${JSON.stringify(log.songs)}`,
    );
  });

  test('就算那份旧快照还没被新的覆盖：到点自查也不切', async () => {
    const { rt, log, state } = mkPage();
    const now = Date.now();

    const seg1 = guessingSnap(now);
    state.cur = seg1;
    rt.syncPlayback(seg1, null);
    await settle();
    assert.equal(log.plays.length, 1, '第一段先放着');

    // 相位已经变了（页面手上的状态已是副歌），但那个定时器的回调早排进了队列 ——
    // clearTimeout 拦不住已经排好的回调 ⇒ 到点时自己再查一次相位。
    state.cur = { ...seg1, phase: 'chorus' };

    await new Promise((r) => setTimeout(r, 300));

    assert.equal(log.plays.length, 1, '到点自查：已经不在猜歌阶段了 ⇒ 不切');
  });

  test('提前进副歌：这一题不再取新字节，副歌片段反而早取好了', async () => {
    const { rt, log, state } = mkPage();
    const now = Date.now();

    const seg1 = guessingSnap(now);
    state.cur = seg1;
    rt.syncPlayback(seg1, null);
    await settle();

    // 副歌片段在猜歌阶段就取好了（ADR-0010：下一段取完就取）⇒ 提前进副歌不用现取
    assert.ok(
      log.fetches.some((u) => u.includes('t=99&d=46')),
      `副歌片段应该在猜歌阶段就取好，实际取过：${JSON.stringify(log.fetches)}`,
    );

    // 提前进副歌（全员答对 / 过半放弃）
    const before = log.fetches.length;
    const chorus = chorusSnap(now);
    state.cur = chorus;
    rt.syncPlayback(chorus, seg1);
    await new Promise((r) => setTimeout(r, 300));

    // 进副歌之后不再为这一题取任何字节（「下一段」已被服务端撒手）
    assert.equal(
      log.fetches.length, before,
      `进副歌之后不该再取字节，实际新取了：${JSON.stringify(log.fetches.slice(before))}`,
    );
  });
});

describe('GTS-31 · 副歌的封面：只取一次', () => {
  test('揭底那一刻写的封面地址 = 副歌装歌那一刻带的地址', async () => {
    // —— 揭底那一刻（song.mjs 的同步）——
    const { rt, log, state } = mkPage();
    const now = Date.now();
    const chorus = chorusSnap(now);
    state.cur = chorus;
    rt.syncPlayback(chorus, null);
    await settle();

    const revealed = log.covers.length ? log.covers[log.covers.length - 1] : '';
    assert.equal(revealed, '/api/room/r1/cover?song=s1', `揭底报的封面地址不对：${revealed}`);
    assert.equal(log.covers.length, 1, `揭底只报一次封面地址，实际 ${log.covers.length} 次`);

    // —— 副歌装歌那一刻（chorus.mjs 的 playChorusForRoom）——
    const clog = { songs: [], plays: [], status: [], els: mkEls() };
    const player = {
      clip: null,
      song: { total: 200 },
      clipSrcFor: (base, t, d) => `${base}${base.includes('?') ? '&' : '?'}t=${t}&d=${d}`,
      setExternalSong: async (song, opts) => {
        clog.songs.push({ art: song.art, src: song.src, clip: opts && opts.clip ? opts.clip : null });
        player.clip = opts && opts.clip ? opts.clip : null;
      },
      playSegmentAt: (start, len) => { clog.plays.push({ start, len }); },
      stopPlayback() {},
      setPlayGate: () => {},
    };
    const crt = createChorusRuntime({
      mode: 'solo',
      els: clog.els,
      hooks: {
        getPlayer: () => player,
        getState: () => chorus,
        getAudio: () => null,
        setStatus: (t) => { clog.status.push(String(t)); },
        api: async () => {},
        isChorusPaused: () => false,
        setChorusPaused: () => {},
        isSettleStopped: () => false,
        setSettleStopped: () => {},
        chorusFrom: (at) => Math.floor(at),
        settledIsChorus: (s) => s.phase === 'chorus',
      },
      song: {
        clipPlanFor: () => ({ clip: true, total: 200, chorusAt: 100 }),
        clipUnknownFor: () => false,
      },
    });
    await crt.playChorusForRoom(chorus);

    assert.equal(clog.songs.length, 1, `副歌该装一次歌，实际 ${clog.songs.length} 次`);
    const art = clog.songs[0].art;
    assert.equal(
      art, revealed,
      `副歌装歌带的封面地址必须与揭底那处逐字相同（地址一变就又取一次封面）：${art} ≠ ${revealed}`,
    );
  });
});
