// GTS-22：主人手动纠过的歌，刮削不许盖回去（ADR-0022）。
//
// 缝：js/dav.js 的 songMeta —— 曲库里那份 <文件名>.json 带 by:'manual' 时，
// 四个值（歌名 / 演唱者 / 年份 / 时长）以主人改的为准，并且：
//   · 不去线上刮（不请求 /scrape）；
//   · 不把旧值写回曲库（不 PUT 那份 json）；
//   · 就算「重新刮削」（force）也不动它。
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

// ---------- 替身：fetch ----------
// 曲库里那份侧车（主人手动改好的）
const MANUAL_SIDECAR = {
  title: '手工歌名',
  artist: '手工歌手',
  album: '原专辑',
  year: 2003,
  duration: 200,
  fromFile: false,
  order: 'artist',
  cover: null,
  at: 1,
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
    if (u.startsWith('/dav/sid-1/') && u.endsWith('.json')) return jsonRes(MANUAL_SIDECAR);
    if (u.startsWith('/dav/sid-1/')) {
      // 音频文件：没有内嵌标签（读到的字节是空的）
      return { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(0), blob: async () => ({ size: 0 }), headers: { get: () => null } };
    }
    if (u.startsWith('/scrape')) return jsonRes({ error: '不该走到这里：手动纠过的歌不该去刮' });
    return jsonRes({}, 404);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.localStorage = realStorage;
});

const { createDavClient } = await import('../js/dav.js');

describe('GTS-22 · 手动纠过的歌不被刮削盖掉', () => {
  test('侧车里 by=manual ⇒ 用主人改的值，不刮、不写回', async () => {
    const dav = createDavClient({});
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', false);

    assert.equal(meta.title, '手工歌名', '歌名用主人改的');
    assert.equal(meta.artist, '手工歌手', '演唱者用主人改的');
    assert.equal(meta.year, 2003, '年份用主人改的');
    assert.equal(meta.duration, 200, '时长用主人改的');
    assert.equal(meta.album, '原专辑', '专辑没被纠，就用原来的');

    assert.ok(!calls.some((c) => c.url.startsWith('/scrape')), '手动纠过的歌不该去线上刮');
    assert.ok(!calls.some((c) => c.method === 'PUT'), '也不该把旧值写回曲库');
  });

  test('「重新刮削」（force）也不动它', async () => {
    const dav = createDavClient({});
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', true);
    assert.equal(meta.title, '手工歌名');
    assert.ok(!calls.some((c) => c.url.startsWith('/scrape')), '强制刮也不该去刮它');
    assert.ok(!calls.some((c) => c.method === 'PUT'), '也不该写回曲库');
  });

  test('主人纠过的歌进名单后，连缓存都不走', async () => {
    const dav = createDavClient({});
    await dav.setManualRels(['测试歌手 - 测试歌.mp3']);
    assert.ok(dav.manualRels.has('测试歌手 - 测试歌.mp3'));
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.equal(meta.title, '手工歌名');
  });

  test('主人纠过后，本机缓存里改之前的值会被丢掉', async () => {
    const dav = createDavClient({});
    // 这首歌在纠错之前就已经在本机缓存里了（缓存里是改之前的值）
    dav.metaCache['测试歌手 - 测试歌.mp3'] = {
      v: 6, title: '旧歌名', artist: '旧歌手', album: '旧专辑',
      year: 1999, duration: 100, tried: true, metaFile: true
    };
    await dav.setManualRels(['测试歌手 - 测试歌.mp3']);
    // 缓存里改之前的值被丢掉了 ⇒ 重新读曲库里主人改好的那份
    assert.equal(dav.metaCache['测试歌手 - 测试歌.mp3'], undefined);
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.equal(meta.title, '手工歌名', '该用主人改的');
    assert.equal(meta.artist, '手工歌手');
    assert.ok(!calls.some((c) => c.url.startsWith('/scrape')), '不该去线上刮');
  });

  test('本机缓存里的旧值不会盖掉曲库里主人改好的那份', async () => {
    const dav = createDavClient({});
    // 缓存里是改之前的值，而且写着「曲库里还没写过 json」⇒ 以前会拿旧值补写回去
    dav.metaCache['测试歌手 - 测试歌.mp3'] = {
      v: 6, title: '旧歌名', artist: '旧歌手', album: '旧专辑',
      year: 1999, duration: 100, tried: true, metaFile: false
    };
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.equal(meta.title, '手工歌名', '该用主人改的，不能拿旧值盖回去');
    assert.ok(!calls.some((c) => c.method === 'PUT'), '不能把旧值写回曲库');
    assert.ok(!calls.some((c) => c.url.startsWith('/scrape')), '不该去线上刮');
  });
});
