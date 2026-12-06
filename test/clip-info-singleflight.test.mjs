// 服务端 info 的「同一首只算一次」（`server/SPEC.md` 的「缓存」一节）：
// 几个玩家同时问同一首、或服务端后台预热撞上客户端那一发 ⇒ 只下载一次整首、只解码一次。
// 这条不碰浏览器、不碰真实曲库：read / compute 都从缝里塞替身（`server/clip.mjs` 的 infoFor）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 切片缓存目录指到临时目录：测试别把东西写进仓库的 data/。
const cacheDir = mkdtempSync(join(tmpdir(), 'gts-clip-info-'));
process.env.CLIP_DIR = cacheDir;
// 整曲缓存目录（ADR-0045：info 与整曲都落这儿）同样指到临时目录。
const songCacheDir = mkdtempSync(join(tmpdir(), 'gts-song-cache-'));
process.env.CACHE_DIR = songCacheDir;

const { infoJob } = await import('../server/clip.mjs');

test('同一首歌同时只算一次：三个玩家一起问，只下载一次、只解码一次', async () => {
  let reads = 0;
  let computes = 0;
  const read = async () => {
    reads += 1;
    await new Promise((r) => setTimeout(r, 20));   // 假装整首要下载一会儿
    return Buffer.from('fake-audio');
  };
  const compute = async () => {
    computes += 1;
    return { total: 273, chorusAt: 69 };
  };
  const [a, b, c] = await Promise.all([
    infoJob('曲库/甲.mp3', 'sid-1', read, compute),
    infoJob('曲库/甲.mp3', 'sid-1', read, compute),
    infoJob('曲库/甲.mp3', 'sid-1', read, compute),
  ]);
  assert.equal(reads, 1, '整首只下载一次');
  assert.equal(computes, 1, '整首只解码一次');
  assert.deepEqual(a, { clip: true, total: 273, chorusAt: 69 });
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
});

test('算过一次之后就走缓存：不再下载、不再解码', async () => {
  let reads = 0;
  let computes = 0;
  const read = async () => { reads += 1; return Buffer.from('fake-audio'); };
  const compute = async () => { computes += 1; return { total: 273, chorusAt: 69 }; };
  const first = await infoJob('曲库/乙.mp3', 'sid-1', read, compute);
  const again = await infoJob('曲库/乙.mp3', 'sid-1', read, compute);
  assert.deepEqual(again, first);
  assert.equal(reads, 1, '命中缓存就不再下载');
  assert.equal(computes, 1, '命中缓存就不再解码');
});

test('不同的歌各算各的：单飞是按歌来的，不是全局一次', async () => {
  let computes = 0;
  const read = async () => Buffer.from('fake-audio');
  const compute = async () => { computes += 1; return { total: 100 + computes, chorusAt: 10 }; };
  const a = await infoJob('曲库/丙.mp3', 'sid-1', read, compute);
  const b = await infoJob('曲库/丁.mp3', 'sid-1', read, compute);
  assert.equal(computes, 2);
  assert.notEqual(a.total, b.total);
});

test.after(() => {
  rmSync(cacheDir, { recursive: true, force: true });
  rmSync(songCacheDir, { recursive: true, force: true });
});
