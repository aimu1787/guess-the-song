// GTS-10：年代徽章不许闪「年代未知」。
//
// 缝：页面运行时的公开接口 ——
//   createSongRuntime() 的 syncPlayback(快照, 上一份快照)（猜歌段那一段）
//   createChorusRuntime() 的 playChorusForRoom(快照)（副歌那一段）
// 观察的是「年代徽章那一格写了什么」与「装进播放器的歌曲信息里有没有年代」。
// 不开浏览器：els / hooks / fetch / 播放器都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么这是毛病：猜歌阶段 `body.guess` 把曲名 / 歌手 / 专辑的文字改成透明并盖上灰条
//（`css/app.css`），**只有年代那一格露着** ⇒ 这一格一写错就是一眼看得见的闪。
// 线上实测（2026-12-03）：每换一段，年代先被抹成「年代未知」，100 多毫秒后才补回来
// —— 补它的是 250ms 一拍的 syncEraBadge ⇒ 中间那一下就在人眼前闪。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// song.mjs / chorus.mjs 会碰 document.body.classList —— 页面运行时在浏览器里才有，这里给个够用的替身。
globalThis.document = { body: { classList: { add() {}, remove() {}, toggle() {} } } };

const { createSongRuntime } = await import('../js/room-page/song.mjs');
const { createChorusRuntime } = await import('../js/room-page/chorus.mjs');

// 记录每一次往 textContent 写的值：只看最后一眼，看不出「中间闪过什么」。
function mkText() {
  const writes = [];
  let value = '';
  const el = {
    get textContent() { return value; },
    set textContent(v) { value = String(v); writes.push(String(v)); },
  };
  el.writes = writes;
  return el;
}

const mkEls = () => ({
  title: mkText(), artist: mkText(), album: mkText(), era: mkText(), durBadge: mkText(),
  start: { value: '' }, dur: { value: '' },
});

// 跑一局猜歌：服务端说这一首的年代是 songYear，观察年代那一格与装进播放器的歌曲信息。
async function runGuessSegment({ songYear = 2005 } = {}) {
  const els = mkEls();
  const installed = [];

  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('&info=1')) return { ok: true, json: async () => ({ clip: true, total: 200, chorusAt: 100 }) };
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(16) };
  };

  const player = {
    clip: null,
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}?t=${t}&d=${d}`,
    setExternalSong: async (song, opts) => { installed.push({ song, clip: !!(opts && opts.clip) }); player.song = song; },
    playSegmentAt: () => {},
    stopPlayback() {},
    rememberClipBytes: () => true,
    hasClipBytes: () => false,
    rememberWholeBytes: () => true,
  };

  const rt = createSongRuntime({
    mode: 'solo',
    els,
    hooks: {
      getPlayer: () => player,
      getRoomId: () => 'r1',
      getState: () => ({}),
      api: async () => {},
      setStatus: () => {},
      waitCanPlay: async () => true,
      getChorus: () => null,
      toast: { showToast: () => {} },
      playbackKey: (s) => `${s.songId}|${s.segmentIndex}`,
      isSameSong: (key, s) => !!key && key.split('|')[0] === s.songId,
      guessPhases: ['starting', 'guessing'],
      preloadPhases: ['starting'],
      clearPhases: [],
      serverSkew: () => 0,
      startAtMs: () => 0,
      segmentAtMs: () => 0,
    },
  });

  rt.syncPlayback({
    phase: 'guessing', songId: 's1', id: 'r1', dur: 3, songDuration: 200, songYear,
    serverNow: Date.now(), segmentIndex: 0, segmentAt: 0,
    nextSegmentAt: 21000, nextStartAt: 21000, startAt: 0,
  }, null);
  await new Promise((r) => setTimeout(r, 80));   // 让这一段取回来装上

  return { els, installed };
}

// 放副歌：服务端已经揭底（s.song），观察装进播放器的歌曲信息。
async function runChorus({ songYear = 2005, song = { title: '歌名', artist: '歌手', album: '专辑', year: 2005 } } = {}) {
  const installed = [];
  const player = {
    clip: null,
    song: { total: 200 },
    clipSrcFor: (base, t, d) => `${base}?t=${t}&d=${d}`,
    setExternalSong: async (sg, opts) => { installed.push({ song: sg, clip: !!(opts && opts.clip) }); player.song = sg; },
    playSegmentAt: () => {},
    setPlayGate: () => {},
  };

  const rt = createChorusRuntime({
    mode: 'solo',
    els: {},
    hooks: {
      getPlayer: () => player,
      getState: () => ({}),
      getAudio: () => null,
      isChorusPaused: () => false,
      setChorusPaused: () => {},
      isSettleStopped: () => false,
      setSettleStopped: () => {},
      setStatus: () => {},
    },
    // ?info=1 已经问过：这一首能切，副歌在 100 秒处
    song: { clipPlanFor: () => ({ clip: true, total: 200, chorusAt: 100 }) },
  });

  await rt.playChorusForRoom({
    phase: 'chorus', songId: 's1', id: 'r1', songDuration: 200, songYear, song,
    chorusAt: 100, serverNow: Date.now(),
  });

  return { installed };
}

describe('GTS-10 · 年代徽章不闪「年代未知」', () => {
  test('猜歌段：年代那一格从头到尾不闪「年代未知」', async () => {
    const { els } = await runGuessSegment({ songYear: 2005 });
    assert.ok(!els.era.writes.includes('年代未知'),
      `年代那一格写过「年代未知」：${JSON.stringify(els.era.writes)}`);
    assert.equal(els.era.textContent, '2000-2010');
  });

  test('猜歌段：装进播放器的这一段带着年代（换段重装时不会把它抹掉）', async () => {
    const { installed } = await runGuessSegment({ songYear: 2005 });
    assert.ok(installed.length > 0, '这一段压根没装进播放器（测试没跑到那一段）');
    for (const one of installed) {
      assert.equal(one.song.year, 2005, '装进播放器的这一段没带年代');
    }
  });

  test('副歌那一段：装进播放器的歌曲信息带着年代与专辑', async () => {
    const { installed } = await runChorus({ songYear: 2005 });
    assert.ok(installed.length > 0, '副歌那一段压根没装进播放器');
    const song = installed[0].song;
    assert.equal(song.year, 2005, '副歌这一段没带年代');
    assert.equal(song.album, '专辑', '副歌这一段没带专辑');
  });
});
