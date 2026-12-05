// GTS-22：主人在纠错列表里改过值以后，正在放的这首歌，屏幕上的歌名 / 歌手要立刻换成新的。
//
// 缝：js/player.js 的 refreshMeta() —— 只重读曲库里那份元数据（不动音频、不换歌），
// 把 els.title / artist / album / era 换成主人改好的值。
// 改好的值就写在曲库的 <文件名>.json 里（by:'manual'，ADR-0022）。
//
// 替身：<audio>、页面元素 —— 不开浏览器，也不需要真实曲库。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = {
  body: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
  title: ''
};
globalThis.location = { href: 'https://gts.yep.plus/', origin: 'https://gts.yep.plus', protocol: 'https:' };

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

function fakeAudio() {
  const listeners = new Map();
  return {
    src: '', paused: true, currentTime: 0, duration: 0,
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
    load() {},
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
}

function makePlayer(dav) {
  const els = {};
  for (const k of ['title', 'artist', 'album', 'era', 'durBadge', 'dur', 'start', 'status', 'next', 'prev',
    'play', 'chorus', 'platter', 'tonearm', 'tlEnd', 'tlHead', 'tlHover', 'tlPlayed', 'tlSeg',
    'tlStart', 'tlTip', 'tlTotal', 'tlTrack', 'tlWrap']) els[k] = el();
  els.art = el();
  const pl = createPlayer({ els, audio: fakeAudio(), dav, getJamendo: async () => null, setStatus: () => {} });
  return { pl, els };
}

describe('GTS-22 · 改过值以后正在放的歌要立刻更新', () => {
  test('歌名 / 歌手 / 专辑 / 年代换成主人改好的值', async () => {
    let asked = null;
    const dav = {
      async songMeta(rel, force) { asked = { rel, force }; return { title: '新歌名', artist: '新歌手', album: '新专辑', year: 2003, duration: 200 }; }
    };
    const { pl, els } = makePlayer(dav);
    pl.state.song = { rel: '周杰伦 - 晴天.mp3', title: '旧歌名', artist: '旧歌手', album: '旧专辑', year: 1999 };
    els.title.textContent = '旧歌名';
    els.artist.textContent = '旧歌手';

    const ok = await pl.refreshMeta();
    assert.equal(ok, true, '应该更新成功');
    assert.deepEqual(asked, { rel: '周杰伦 - 晴天.mp3', force: false }, '读的是这一首，且不强制刮削');
    assert.equal(els.title.textContent, '新歌名');
    assert.equal(els.artist.textContent, '新歌手');
    assert.equal(els.album.textContent, '新专辑 · 2003');
    assert.equal(els.era.textContent, '2000-2010');
    assert.equal(pl.song.title, '新歌名', '播放器里的歌也跟着更新');
  });

  test('没有曲库位置（Jamendo 的歌）⇒ 不动', async () => {
    const dav = { async songMeta() { throw new Error('不该走到这里'); } };
    const { pl } = makePlayer(dav);
    pl.state.song = { title: '某首歌' };
    assert.equal(await pl.refreshMeta(), false);
  });

  test('读不出来 ⇒ 屏幕上还是原来的值', async () => {
    const dav = { async songMeta() { throw new Error('NAS 读不到'); } };
    const { pl, els } = makePlayer(dav);
    pl.state.song = { rel: 'a.mp3', title: '旧歌名', artist: '旧歌手' };
    els.title.textContent = '旧歌名';
    assert.equal(await pl.refreshMeta(), false);
    assert.equal(els.title.textContent, '旧歌名');
  });
});
