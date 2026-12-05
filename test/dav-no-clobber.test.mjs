// GTS-22：曲库主人手动纠过的歌，刮削不许盖回去 —— 三道闸（ADR-0022）。
//
// 缝：js/dav.js 的 songMeta ——
//   ① 曲库里那份 <文件名>.json 读不到（超时 / 断网 / 5xx）时，
//      不能当成「主人没纠过」⇒ 不刮、不写（读不到就别动曲库）。
//   ② 真要写之前，先再看一眼曲库里那份：主人可能刚手动改好（by:'manual'）⇒ 不写。
//   ③ 歌名只是拿文件名猜出来的（次序还可能猜反）⇒ 不写进曲库，
//      否则等于把错的当对的存下来。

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
function audioRes() {
  return { ok: true, status: 206, arrayBuffer: async () => new ArrayBuffer(0), blob: async () => ({ size: 0 }), headers: { get: () => null } };
}

let calls = [];
let sidecarHandler = null;      // (次数) => Response
const realFetch = globalThis.fetch;
const realStorage = globalThis.localStorage;

beforeEach(() => {
  calls = [];
  sidecarHandler = null;
  globalThis.localStorage = new FakeStorage();
  globalThis.localStorage.setItem('guess-the-song.dav', JSON.stringify({ url: 'http://dav.local/music/', user: 'u', pass: 'p' }));
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method });
    if (u === '/dav/session' && method === 'POST') return jsonRes({ sid: 'sid-1', base: 'http://dav.local/music/' });
    if (u.startsWith('/dav/sid-1/') && u.endsWith('.json')) {
      if (sidecarHandler) return sidecarHandler(calls.filter((c) => c.url.endsWith('.json')).length);
      return jsonRes({}, 404);            // 默认：曲库里没有那份 json
    }
    if (u.startsWith('/dav/sid-1/')) return audioRes();
    if (u.startsWith('/scrape')) return jsonRes({ error: '不该走到这里' });
    return jsonRes({}, 404);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.localStorage = realStorage;
});

const { createDavClient } = await import('../js/dav.js');

describe('GTS-22 · 不拿猜的值盖主人改好的值', () => {
  test('侧车读不到（500）⇒ 不刮、不写', async () => {
    sidecarHandler = () => jsonRes({ error: 'boom' }, 500);
    const dav = createDavClient({});
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.ok(!calls.some((c) => c.url.startsWith('/scrape')), '读不到主人那份就不该去线上刮');
    assert.ok(!calls.some((c) => c.method === 'PUT'), '读不到主人那份就不该写曲库');
    assert.match(String(meta.note || ''), /读不到曲库里的/, '页面要说明为什么没刮');
  });

  test('侧车读不到（断网）⇒ 不刮、不写', async () => {
    sidecarHandler = () => { throw new Error('network down'); };
    const dav = createDavClient({});
    const meta = await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.ok(!calls.some((c) => c.url.startsWith('/scrape')), '不该去线上刮');
    assert.ok(!calls.some((c) => c.method === 'PUT'), '不该写曲库');
    assert.match(String(meta.note || ''), /读不到曲库里的/, '页面要说明为什么没刮');
  });

  test('写之前再看一眼：主人刚改好的那份 ⇒ 不写', async () => {
    // 第一次读：不是手动改的（老数据）；第二次读（写之前那次）：主人改好了
    sidecarHandler = (n) => (n === 1
      ? jsonRes({ title: '测试歌', artist: '测试歌手', album: '', year: null, duration: 0, fromFile: false, order: 'artist', by: 'song-auction' })
      : jsonRes({ title: '主人改的歌名', artist: '主人改的歌手', album: '', year: null, duration: 0, fromFile: false, order: 'artist', by: 'manual' }));
    const dav = createDavClient({});
    await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.ok(!calls.some((c) => c.method === 'PUT'), '不能盖掉主人刚改好的值');
  });

  test('歌名只是拿文件名猜的 ⇒ 不写进曲库', async () => {
    // 曲库里没有侧车、文件里没有标签、线上也没刮到 ⇒ 歌名只能靠文件名猜 ⇒ 别把猜的存进去
    const dav = createDavClient({});
    await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    assert.ok(!calls.some((c) => c.method === 'PUT'), '猜出来的歌名不该写进曲库');
  });

  test('曲库那份读不到 ⇒ 用上次看到的值（主人改过的），别退回文件里的旧标签', async () => {
    // 缝：NAS 抖了一下 → 曲库里那份读不到 → 要是退回 mp3 里嵌的旧标签，
    // 主人刚纠好的歌名就又变回改之前的了（用户看到的现象：上一首显示旧的歌名）
    sidecarHandler = () => jsonRes({ error: 'boom' }, 500);
    const dav = createDavClient({});
    const rel = '测试歌手 - 测试歌.mp3';
    dav.setManualRels([rel]);                       // 主人纠过：这一首要走曲库那份
    dav.setCachedMeta(rel, { title: '主人改的歌名', artist: '主人改的歌手', album: '', year: null, duration: 0 });
    const meta = await dav.songMeta(rel, false);
    assert.equal(meta.title, '主人改的歌名', '读不到曲库那份时，要用上次看到的（改好的）值');
    assert.equal(meta.artist, '主人改的歌手');
    assert.match(String(meta.readError || ''), /读不到曲库里的/, '页面要能说出「曲库读不到」');
  });

  test('曲库那份读不到 ⇒ 重试几次再放弃', async () => {
    sidecarHandler = () => jsonRes({ error: 'boom' }, 500);
    const dav = createDavClient({});
    await dav.songMeta('测试歌手 - 测试歌.mp3', false);
    const reads = calls.filter((c) => c.url.endsWith('.json')).length;
    assert.ok(reads >= 2, `读曲库那份要重试（只读了 ${reads} 次）`);
  });
});
