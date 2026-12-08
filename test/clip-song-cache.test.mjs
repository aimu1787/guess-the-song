// ADR-0045：切片与副歌分析都从**整曲缓存**里取整首（一首歌只下载一次）。
//
// 缝：server/clip.mjs 的 clipKey() / cachedTotalFor() / serveClip()。
// 观察的是三件事：
//   ① 片段缓存的键带曲库身份（同一个相对路径在两个曲库里是两首歌，不许串）；
//   ② 歌长（精确值）从整曲缓存里的 .info.json 读；
//   ③ 切片段不再为每一段下载一次整首（端到端：这台机器没装 ffmpeg 时跳过）。
import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const clipDir = mkdtempSync(join(tmpdir(), 'gts-clip-cache-'));
const songCacheDir = mkdtempSync(join(tmpdir(), 'gts-song-cache-dir-'));
process.env.CLIP_DIR = clipDir;
process.env.CACHE_DIR = songCacheDir;

const { clipKey, cachedTotalFor, serveClip, dropAnalyzeWorker, INFO_V } = await import('../server/clip.mjs');
const { CHORUS_V } = await import('../js/chorus-core.js');
const { readConfig } = await import('../server/env.mjs');
const { libraryDirName } = await import('../server/song-cache.mjs');

const FFMPEG = readConfig().ffmpegPath;
const hasFfmpeg = () => {
  try { execFileSync(FFMPEG, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
};

function fakeRes() {
  const out = { status: 0, headers: {}, body: Buffer.alloc(0) };
  const res = new PassThrough();
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => { out.body = Buffer.concat(chunks); });
  res.writeHead = (status, headers) => { out.status = status; out.headers = headers; return res; };
  res._out = out;
  return res;
}

// 合成一段 WAV：60 秒单声道 8000Hz（前 20 秒轻、后 40 秒响）。
function synthWav() {
  const rate = 8000;
  const seconds = 60;
  const n = rate * seconds;
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    const amp = t >= 20 ? 0.8 : 0.1;
    const v = Math.sign(Math.sin(2 * Math.PI * 220 * t)) * amp;
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

describe('ADR-0045 · 整曲缓存：片段与副歌都从缓存里取整首', () => {
  after(() => { dropAnalyzeWorker('测试结束'); });

  test('片段缓存的键带曲库身份：两个曲库里同名的歌不共用片段', () => {
    const a = clipKey({ base: 'http://nas-a/music/' }, '曲库/甲.mp3', 10, 3);
    const b = clipKey({ base: 'http://nas-b/music/' }, '曲库/甲.mp3', 10, 3);
    assert.notEqual(a, b, '不同曲库 ⇒ 不同片段（认错就是放错歌）');
    // 同一个曲库、同一个参数 ⇒ 同一个键（换会话不重切）。
    assert.equal(a, clipKey({ base: 'http://nas-a/music/' }, '曲库/甲.mp3', 10, 3));
    // 同一首歌切不同的段 ⇒ 不同的键。
    assert.notEqual(a, clipKey({ base: 'http://nas-a/music/' }, '曲库/甲.mp3', 20, 3));
  });

  test('歌长（精确值）从整曲缓存里的 .info.json 读：没有就是 0（去探测）', () => {
    const sess = { base: 'http://nas-a/music/', user: 'u', pass: 'p' };
    assert.equal(cachedTotalFor(sess, '曲库/甲.mp3'), 0, '没有 info ⇒ 不知道');
    const infoFile = join(songCacheDir, libraryDirName(sess.base), '曲库', '甲.mp3.info.json');
    mkdirSync(join(songCacheDir, libraryDirName(sess.base), '曲库'), { recursive: true });
    writeFileSync(infoFile, JSON.stringify({ v: `${INFO_V}.${CHORUS_V}`, total: 273, chorusAt: 69 }));
    assert.equal(cachedTotalFor(sess, '曲库/甲.mp3'), 273);
    // 版本对不上（改口径了）⇒ 旧 info 作废。
    writeFileSync(infoFile, JSON.stringify({ v: '0.0', total: 273, chorusAt: 69 }));
    assert.equal(cachedTotalFor(sess, '曲库/甲.mp3'), 0);
  });

  test('切两段只下载一次整首：整曲落进缓存目录，第二段直接切本地那份', { skip: hasFfmpeg() ? false : '这台机器没装 ffmpeg' }, async () => {
    const wav = synthWav();
    let nasRequests = 0;
    const server = http.createServer((req, res) => {
      nasRequests += 1;
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(wav.length) });
      res.end(wav);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const sess = { base, user: 'u', pass: 'p' };
    try {
      const first = fakeRes();
      await serveClip({ method: 'GET', headers: {} }, first, { rel: '曲库/甲.wav', t: 10, d: 3, sess });
      await new Promise((r) => first.on('finish', r).on('close', r));
      assert.equal(first._out.status, 200, `第一段要切出来：${first._out.status}`);
      assert.ok(first._out.body.length >= 2048, '片段得有音频帧');
      assert.equal(nasRequests, 1, '整首下载了一次');
      // 整曲进了缓存目录（跟曲库里的目录结构照搬）。
      const songFile = join(songCacheDir, libraryDirName(base), '曲库', '甲.wav');
      assert.ok(existsSync(songFile), `整曲应该落在缓存目录里：${songFile}`);

      // 再切一段（不同的 t）⇒ 不该再下载整首。
      const second = fakeRes();
      await serveClip({ method: 'GET', headers: {} }, second, { rel: '曲库/甲.wav', t: 20, d: 3, sess });
      await new Promise((r) => second.on('finish', r).on('close', r));
      assert.equal(second._out.status, 200);
      assert.equal(nasRequests, 1, '第二段用的是缓存里那份整曲，不重新下载');
    } finally {
      try { server.close(); } catch { /* 已经关了 */ }
    }
  });
});
