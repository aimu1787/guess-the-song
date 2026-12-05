// GTS-22：主人改完值以后，页面上要立刻是新值（ADR-0022）。
//
// 缝：本机那份元数据缓存（localStorage 'guess-the-song.dav.meta'）里是改之前的
// 旧值，而页面显示的歌名就是从这份缓存来的 ⇒ 只「删掉缓存」不够（下一轮读
// 缓存时旧值还会兜底）⇒ 保存之后要把曲库里那份抄进缓存。
//
// Node 里没有浏览器 ⇒ 自己替身 localStorage 与 fetch。

import { test, beforeEach, afterEach, describe } from 'node:test';
import assert from 'node:assert/strict';

// ---------- 替身：localStorage ----------
class FakeStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
}

// 曲库里那份：主人改好之后的样子（服务器 apply 写的）
const SIDE = {
  title: '新歌名',
  artist: '新歌手',
  album: '原专辑',
  year: 2003,
  duration: 200,
  fromFile: false,
  order: 'artist',
  cover: null,
  at: 2,
  by: 'manual'
};

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    blob: async () => ({ size: 0 }),
    arrayBuffer: async () => new ArrayBuffer(0),
    headers: { get: () => null }
  };
}

let calls = [];
const realFetch = globalThis.fetch;
const realStorage = globalThis.localStorage;

beforeEach(() => {
  calls = [];
  globalThis.localStorage = new FakeStorage();
  globalThis.localStorage.setItem('guess-the-song.dav', JSON.stringify({ url: 'http://dav.local/music/', user: 'u', pass: 'p' }));
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method });
    if (u === '/dav/session' && method === 'POST') return jsonRes({ sid: 'sid-1', base: 'http://dav.local/music/' });
    if (u.startsWith('/dav/sid-1/') && u.endsWith('.json')) return jsonRes(SIDE);
    if (u.startsWith('/dav/sid-1/')) {
      return { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(0), blob: async () => ({ size: 0 }), headers: { get: () => null } };
    }
    if (u.startsWith('/scrape')) return jsonRes({ error: '不该走到这里' });
    return jsonRes({}, 404);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.localStorage = realStorage;
});

const { createDavClient } = await import('../js/dav.js');

const REL = '测试歌手 - 测试歌.mp3';

describe('GTS-22 · 改完值，页面上就是新值', () => {
  test('缓存里是改之前的值 ⇒ 读到的还是旧值（那个现象的来源）', async () => {
    const dav = createDavClient({});
    dav.metaCache[REL] = {
      v: 6, title: '旧歌名', artist: '旧歌手', album: '旧专辑',
      year: 1999, duration: 100, tried: true, metaFile: true
    };
    const meta = await dav.songMeta(REL, false);
    assert.equal(meta.title, '旧歌名', '缓存里是什么，页面就显示什么');
  });

  test('保存后把曲库那份抄进缓存 ⇒ 读到的是新值，旧值不再回来', async () => {
    const dav = createDavClient({});
    dav.metaCache[REL] = {
      v: 6, title: '旧歌名', artist: '旧歌手', album: '旧专辑',
      year: 1999, duration: 100, tried: true, metaFile: true
    };
    // 主人保存：服务器已经把曲库里那份改成新值了，页面这边把那份抄进缓存
    dav.setCachedMeta(REL, SIDE);
    assert.equal(dav.metaCache[REL].title, '新歌名', '缓存里换成了新值');
    assert.equal(dav.metaCache[REL].fromFile, false, '主人填的值不是猜的');
    const meta = await dav.songMeta(REL, false);
    assert.equal(meta.title, '新歌名', '页面上是新值');
    assert.equal(meta.artist, '新歌手');
    assert.equal(meta.year, 2003);
  });

  test('抄进缓存的那份也写进了本机存储（刷新页面也还是新值）', async () => {
    const dav = createDavClient({});
    dav.setCachedMeta(REL, SIDE);
    const saved = JSON.parse(globalThis.localStorage.getItem('guess-the-song.dav.meta') || '{}');
    assert.equal(saved[REL].title, '新歌名');
  });
});
