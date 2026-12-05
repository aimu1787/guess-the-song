// 唱机中心的封面归播放器管（`player.setCover()`）。
//
// 缝：播放器的公开接口 —— createPlayer() 的 setCover(url) 与 setExternalSong(song)。
// 观察的是三件事：
//   ① 同一张封面只请求一次（地址没变就不再设 src）；
//   ② 图还在路上时中心保持「哑光黑」（img 没有 .shown、父元素还有 .no-cover），
//      图真的到了才翻成有封面的样子 —— 早一步翻样式就是「看着有封面、其实中心空着」；
//   ③ 锁屏（mediaSession）不为同源封面再发一次请求（转 blob 只留给跨域封面）。
//
// 替身：<audio>、页面元素、navigator.mediaSession、fetch —— 不开浏览器，也不需要真实曲库。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = {
  body: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
  title: '',
};
// 同源判断要用 location：房间页的封面是相对地址（同源）⇒ 锁屏不该为它再发一次请求。
globalThis.location = { href: 'https://gts.yep.plus/solo', origin: 'https://gts.yep.plus', protocol: 'https:' };
const mediaSession = { metadata: null };
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaSession }, configurable: true, writable: true,
});
globalThis.MediaMetadata = class {
  constructor(init) { Object.assign(this, init); }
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

// 唱机中心那张 <img>：记下每一次被写的地址、当前挂着的类、以及「图到了 / 取不到」两个时刻。
function mkImg() {
  const img = {
    _src: '',
    writes: [],
    classes: new Set(['no-cover']),
    labelClasses: new Set(['no-cover']),
    onload: null,
    onerror: null,
    getAttribute(k) { return k === 'src' ? img._src : null; },
    setAttribute(k, v) { if (k === 'src') { img._src = v; img.writes.push(v); } },
    removeAttribute(k) { if (k === 'src') { img._src = ''; img.writes.push(''); } },
    get src() { return img._src; },
    set src(v) { img._src = v; img.writes.push(v); },
    classList: {
      add: (c) => img.classes.add(c),
      remove: (c) => img.classes.delete(c),
      contains: (c) => img.classes.has(c),
    },
    parentElement: {
      classList: {
        add: (c) => img.labelClasses.add(c),
        remove: (c) => img.labelClasses.delete(c),
        contains: (c) => img.labelClasses.has(c),
      },
    },
  };
  return img;
}

// 替身 <audio>：只认 src / readyState / 事件。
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
    'tlStart', 'tlTip', 'tlTotal', 'tlTrack', 'tlWrap']) els[k] = el();
  els.art = mkImg();
  const audio = fakeAudio();
  const pl = createPlayer({ els, audio, dav: null, getJamendo: async () => null, setStatus: () => {} });
  return { pl, els, audio };
}

const COVER = '/api/room/r1/cover?song=s1';

describe('唱机中心的封面 · 播放器独占', () => {
  test('同一张封面只请求一次：地址没变就不再设 src', () => {
    const { pl, els } = makePlayer();

    pl.setCover(COVER);
    pl.setCover(COVER);            // 揭底与副歌装歌各叫一次（地址相同）
    pl.setCover(COVER);

    const sets = els.art.writes.filter((w) => w === COVER);
    assert.equal(sets.length, 1, `同一张封面只该请求一次，实际设了 ${sets.length} 次：${JSON.stringify(els.art.writes)}`);
  });

  test('图还在路上：中心保持哑光黑；图到了才翻成有封面', () => {
    const { pl, els } = makePlayer();

    pl.setCover(COVER);

    assert.equal(els.art.classes.has('shown'), false, '图没到就不该显示');
    assert.equal(els.art.classes.has('no-cover'), true, '图没到就该是「没封面」的样子');
    assert.equal(els.art.labelClasses.has('no-cover'), true, '父元素（唱机中心）也该是哑光黑');

    // 图到了
    els.art.onload();

    assert.equal(els.art.classes.has('shown'), true, '图到了就显示');
    assert.equal(els.art.classes.has('no-cover'), false, '图到了就不再是「没封面」');
    assert.equal(els.art.labelClasses.has('no-cover'), false, '父元素也撤掉哑光黑');
  });

  test('封面取不到：还是哑光黑（不留一个空着的中心）', () => {
    const { pl, els } = makePlayer();

    pl.setCover(COVER);
    els.art.onerror();

    assert.equal(els.art.classes.has('shown'), false, '取不到就不显示');
    assert.equal(els.art.labelClasses.has('no-cover'), true, '中心还是哑光黑');
  });

  test('换歌：封面撤掉；下一首再给同一个地址 ⇒ 又会请求（src 确实被撤了）', () => {
    const { pl, els } = makePlayer();

    pl.setCover(COVER);
    pl.setCover('');               // 换歌：封面撤
    assert.equal(els.art.getAttribute('src'), '', '撤掉之后 src 不该留着');
    assert.equal(els.art.labelClasses.has('no-cover'), true, '撤掉之后中心是哑光黑');

    pl.setCover(COVER);
    const sets = els.art.writes.filter((w) => w === COVER);
    assert.equal(sets.length, 2, `换歌后重新给封面要再取一次，实际设了 ${sets.length} 次`);
  });

  test('锁屏不为同源的封面再发一次请求', async () => {
    const { pl } = makePlayer();
    const fetched = [];
    globalThis.fetch = async (url) => { fetched.push(String(url)); return { ok: true, blob: async () => new Blob([new Uint8Array(4)]) }; };

    await pl.setExternalSong({
      title: '一首歌', artist: '某人', src: '/api/room/r1/audio?song=s1', art: COVER,
    });

    assert.deepEqual(fetched, [], `同源封面不该再被 fetch 一遍：${JSON.stringify(fetched)}`);
    assert.equal(
      mediaSession.metadata.artwork[0].src,
      'https://gts.yep.plus/api/room/r1/cover?song=s1',
      '锁屏封面就用那个同源地址',
    );
  });

  test('跨域封面：锁屏还是要转 blob（iOS 只认这个）', async () => {
    const { pl } = makePlayer();
    const fetched = [];
    globalThis.fetch = async (url) => {
      fetched.push(String(url));
      return { ok: true, blob: async () => new Blob([new Uint8Array(4)], { type: 'image/jpeg' }) };
    };

    await pl.setExternalSong({
      title: '一首歌', artist: '某人', src: '/api/room/r1/audio?song=s1',
      art: 'https://cdn.example.com/cover.jpg',
    });
    await new Promise((r) => setTimeout(r, 10));   // 等 blob 那趟落地

    assert.deepEqual(fetched, ['https://cdn.example.com/cover.jpg'], `跨域封面只该取一次：${JSON.stringify(fetched)}`);
    assert.ok(
      String(mediaSession.metadata.artwork[0].src).startsWith('blob:'),
      `跨域封面的锁屏地址该是 blob，实际 ${mediaSession.metadata.artwork[0].src}`,
    );
  });
});
