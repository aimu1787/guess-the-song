// GTS-22：猜出来的歌名不许一直当真（ADR-0022）。
//
// 缝（真曲库上踩出来的）：客户端读不出文件里的标签时（当时 js/tags.js 少导入 b64，
// 带封面帧的文件标签全读不出来），就只剩文件名可猜 —— 而曲库的文件名是「歌名 - 歌手」，
// 本机按「歌手 - 歌名」拆就拆反了。猜反的值又被写进曲库的侧车，
// 下次再读侧车就当成「已经刮过了」，错的歌名就一直错下去。
//
// 三道缝：
//   ① 本机缓存里的歌名是猜的（fromFile）⇒ 不信缓存 ⇒ 重读文件里的标签。
//   ② 曲库里那份侧车是猜的（fromFile）⇒ 它的歌名 / 歌手 / 专辑 / 年份都不可信 ⇒ 不用它。
//   ③ 「连接并扫描」时，侧车是猜的 ⇒ 不算「已经刮过」⇒ 走正常那条路重算一遍。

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

// ---------- 造一个带标签的 mp3 文件头 ----------
function frame(id, body) {
  const head = Buffer.alloc(10);
  head.write(id, 0, 'latin1');
  head.writeUInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}
function textFrame(id, text) {
  return frame(id, Buffer.concat([Buffer.from([0x03]), Buffer.from(text, 'utf8')]));
}
function id3Tag(frames) {
  const body = Buffer.concat(frames);
  const size = body.length;
  return Buffer.concat([
    Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]),
    Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]),
    body
  ]);
}
const HEAD_QIAOQIAN = id3Tag([
  textFrame('TIT2', '搁浅'),
  textFrame('TPE1', '周杰伦'),
  textFrame('TALB', '七里香')
]);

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
function headRes(buf) {
  return {
    ok: true, status: 206,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    blob: async () => ({ size: buf.length }),
    headers: { get: () => null }
  };
}

const REL = '搁浅 - 周杰伦.mp3';
let calls = [];
let sidecar = null;             // 曲库里那份侧车（null = 没有）
let scraped = null;             // /scrape 刮到的结果
const realFetch = globalThis.fetch;
const realStorage = globalThis.localStorage;

beforeEach(() => {
  calls = [];
  sidecar = null;
  scraped = { title: '搁浅', artist: '周杰伦', album: '七里香', year: 2004, art: 'http://img/1.jpg' };
  globalThis.localStorage = new FakeStorage();
  globalThis.localStorage.setItem('guess-the-song.dav', JSON.stringify({ url: 'http://dav.local/music/', user: 'u', pass: 'p' }));
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push({ url: u, method, body: opts.body ? String(opts.body) : '' });
    if (u === '/dav/session' && method === 'POST') return jsonRes({ sid: 'sid-1', base: 'http://dav.local/music/' });
    if (u.startsWith('/scrape')) return jsonRes({ ok: true, source: 'itunes', items: scraped ? [scraped] : [] });
    if (u.startsWith('/dav/sid-1/') && u.endsWith('.json')) {
      if (method === 'PUT') return jsonRes({ ok: true });
      if (!sidecar) return jsonRes({}, 404);
      return jsonRes(sidecar);
    }
    if (u.startsWith('/dav/sid-1/')) return headRes(HEAD_QIAOQIAN);
    return jsonRes({}, 404);
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.localStorage = realStorage;
});

const { createDavClient } = await import('../js/dav.js');

describe('GTS-22 · 猜出来的歌名不许一直当真', () => {
  test('本机缓存里是猜的歌名 ⇒ 重读文件里的标签', async () => {
    // 缓存里存着上一轮猜反的歌名（fromFile ⇒ 那只是猜的）
    globalThis.localStorage.setItem('guess-the-song.dav.meta', JSON.stringify({
      [REL]: { v: 6, title: '周杰伦', artist: '搁浅', album: '', year: null, duration: 0, fromFile: true, tried: true, metaFile: true }
    }));
    const dav = createDavClient({});
    const meta = await dav.songMeta(REL, false);
    assert.equal(meta.title, '搁浅', '歌名要用文件里的标签，不能用猜的');
    assert.equal(meta.artist, '周杰伦', '歌手也一样');
  });

  test('曲库里那份是猜的 ⇒ 歌名 / 歌手 / 专辑 / 年份都不用它', async () => {
    sidecar = { title: '周杰伦', artist: '搁浅', album: '我的以太倾斜了', year: 2022, duration: 0, fromFile: true, order: 'title', by: 'guess-the-song' };
    const dav = createDavClient({});
    const meta = await dav.songMeta(REL, false);
    assert.equal(meta.title, '搁浅', '歌名不能用侧车里猜反的');
    assert.equal(meta.artist, '周杰伦', '歌手也不能');
    assert.notEqual(meta.album, '我的以太倾斜了', '专辑不能是猜出来的那份');
    assert.notEqual(meta.year, 2022, '年份不能是猜出来的那份');
  });

  test('侧车里是猜的 ⇒ 写回去的是真值（歌名别再写反）', async () => {
    sidecar = { title: '周杰伦', artist: '搁浅', album: '我的以太倾斜了', year: 2022, duration: 0, fromFile: true, order: 'title', by: 'guess-the-song' };
    const dav = createDavClient({});
    await dav.songMeta(REL, false);
    const put = calls.find((c) => c.method === 'PUT' && c.url.endsWith('.json'));
    assert.ok(put, '应该把算对的值写回曲库');
    const body = JSON.parse(put.body);
    assert.equal(body.title, '搁浅');
    assert.equal(body.artist, '周杰伦');
    assert.notEqual(body.fromFile, true, '歌名不是猜的了，就别再标成猜的');
  });

  test('「连接并扫描」时侧车里是猜的 ⇒ 不算「已经刮过」⇒ 重算一遍', async () => {
    sidecar = { title: '周杰伦', artist: '搁浅', album: '我的以太倾斜了', year: 2022, duration: 0, fromFile: true, order: 'title', by: 'guess-the-song' };
    const dav = createDavClient({});
    dav.library = [REL];
    await dav.scrapeLibrary(false);
    const cached = dav.metaCache[REL] || {};
    assert.equal(cached.title, '搁浅', '扫完一遍，缓存里要是真歌名，不是侧车里猜反的');
  });

  test('主人手动纠过的那份 ⇒ 用主人填的值（哪怕它带着 fromFile）', async () => {
    // 主人纠好的那份：歌名/歌手/专辑/年份都是他填的（不是从文件名猜的）⇒ 都要认
    sidecar = { title: '多余的解释', artist: '许嵩', album: '自定义', year: 2006, duration: 0, fromFile: true, order: 'artist', by: 'manual' };
    const dav = createDavClient({});
    const meta = await dav.songMeta('多余的解释 - 许嵩.mp3', false);
    assert.equal(meta.title, '多余的解释');
    assert.equal(meta.artist, '许嵩', '主人填的歌手不能被清空');
    assert.equal(meta.album, '自定义');
    assert.equal(meta.year, 2006);
    assert.ok(!calls.some((c) => c.method === 'PUT'), '主人改好的那份不能被写回去');
  });
});
