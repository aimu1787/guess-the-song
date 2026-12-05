// ADR-0003：预取到手的片段字节直接喂给播放器（blob）—— 换段起播不再等网络。
//
// 缝：播放器的公开接口 —— createPlayer() 的 rememberClipBytes() 与 setExternalSong(song, {clip})。
// 观察的是「这一段是用手边的字节播的，还是让浏览器自己去取同一个地址」：
// audio.src 指向 blob: 就说明走的是手边的字节（不必再回源，也就不必再等一遍 metadata/canplay）。
//
// 替身：<audio> 与页面元素 —— 都不开浏览器，也不需要真实曲库。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = {
  body: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
  title: '',
};

const { createPlayer } = await import('../js/player.js');

function el() {
  return {
    textContent: '', value: '', disabled: false,
    style: { setProperty() {}, removeProperty() {}, transform: '', opacity: '' },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    getAttribute() { return null; },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
  };
}

// 替身 <audio>：只认 src / readyState / 事件。load() 之后异步补一个 loadedmetadata。
function fakeAudio() {
  const listeners = new Map();
  const emit = (type) => { for (const fn of [...(listeners.get(type) || [])]) fn({ type }); };
  return {
    src: '', readyState: 0, duration: 3, currentTime: 0, paused: true, seeking: false,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() { setTimeout(() => { this.readyState = 1; emit('loadedmetadata'); }, 0); },
    addEventListener(type, fn) {
      const a = listeners.get(type) || [];
      a.push(fn);
      listeners.set(type, a);
    },
    removeEventListener(type, fn) {
      const a = listeners.get(type) || [];
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    setAttribute() {},
    removeAttribute() {},
    onerror: null,
  };
}

function makePlayer() {
  const els = {};
  for (const k of ['title', 'artist', 'album', 'era', 'durBadge', 'dur', 'start', 'status', 'next', 'prev',
    'play', 'chorus', 'platter', 'tonearm', 'tlEnd', 'tlHead', 'tlHover', 'tlPlayed', 'tlSeg',
    'tlStart', 'tlTip', 'tlTotal', 'tlTrack', 'tlWrap', 'art']) els[k] = el();
  const audio = fakeAudio();
  const pl = createPlayer({ els, audio, dav: null, getJamendo: async () => null, setStatus: () => {} });
  return { pl, audio };
}

const CLIP_URL = '/api/room/r1/audio?song=s1&t=155&d=3';

describe('ADR-0003 · 预取到手的片段字节直接喂播放器', () => {
  test('字节在手边：这一段用 blob 装进播放器，不必再让浏览器回源', async () => {
    const { pl, audio } = makePlayer();

    assert.equal(pl.rememberClipBytes(CLIP_URL, new Uint8Array(4096).buffer), true, '字节该被记住');

    await pl.setExternalSong({ title: '一首歌', artist: '某人', src: CLIP_URL }, { clip: { t: 155, d: 3 } });

    assert.ok(
      audio.src.startsWith('blob:'),
      `该用手边的字节（blob:），实际 audio.src=${audio.src}`,
    );
    assert.equal(pl.clip.t, 155, '片段模式不变');
    assert.equal(pl.clip.d, 3);
  });

  test('字节不在手边：照旧直指片段 URL（P1 的默认做法不变）', async () => {
    const { pl, audio } = makePlayer();

    await pl.setExternalSong({ title: '一首歌', artist: '某人', src: CLIP_URL }, { clip: { t: 155, d: 3 } });

    assert.equal(audio.src, CLIP_URL, '没有字节就还是片段 URL');
  });

  test('记住字节不挑歌：两份地址各记各的，换段不会串', async () => {
    const { pl, audio } = makePlayer();
    const other = '/api/room/r1/audio?song=s1&t=77&d=3';
    pl.rememberClipBytes(CLIP_URL, new Uint8Array(16).buffer);

    await pl.setExternalSong({ title: '一首歌', artist: '某人', src: other }, { clip: { t: 77, d: 3 } });

    assert.equal(audio.src, other, '没记住的那一段照旧走片段 URL');
  });
});
