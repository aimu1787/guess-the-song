// ADR-0022：主人纠错改的是曲库里那份 .json 侧车。
// 侧车是「会变的元数据」⇒ 浏览器不能把它进 HTTP 缓存（不然主人改完了，页面还拿着改之前的那份）。
// 音频/封面是只读的 ⇒ 照旧缓存一天（媒体流要靠它省 NAS 的流量）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { proxyDav } from '../server/dav-proxy.mjs';

let server;
let base;

before(async () => {
  // 假装是 NAS：它自己也会发一天缓存（真实 NAS 就是这么发的）
  server = http.createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'private, max-age=86400',
      'content-length': '2',
    });
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
});

after(() => { try { server.close(); } catch {} });

function fakeRes() {
  const out = { status: 0, headers: {} };
  const res = new PassThrough();
  res.writeHead = (status, headers) => { out.status = status; out.headers = headers; return res; };
  res._out = out;
  return res;
}

async function get(rel) {
  const res = fakeRes();
  await proxyDav({ method: 'GET', headers: {} }, res, { base, user: 'u', pass: 'p' }, rel, new URL('http://x/' + rel));
  await new Promise((r) => res.on('finish', r).on('close', r));
  return res._out;
}

test('侧车（.json）不进浏览器缓存：主人改完，页面不能还显示改之前的歌名', async () => {
  const out = await get('一首歌.json');
  assert.equal(out.status, 200);
  assert.equal(out.headers['cache-control'], 'no-store');
});

test('音频还是缓存一天（媒体流一次、算副歌起点再一次，第二次本地命中）', async () => {
  const out = await get('一首歌.mp3');
  assert.equal(out.status, 200);
  assert.equal(out.headers['cache-control'], 'private, max-age=86400');
});
