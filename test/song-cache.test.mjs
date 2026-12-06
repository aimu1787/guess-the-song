// ADR-0045：整曲缓存（server/song-cache.mjs）。
// 这一层只管「整首音频放哪、什么时候清」：目录形状、按曲库分目录、最后使用时间、总量上限、同一首只下一次。
// 不碰浏览器、不碰真实曲库：整首从哪儿来由 read 塞替身。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSongCache, libraryDirName } from '../server/song-cache.mjs';

const DAY = 24 * 60 * 60 * 1000;

function tmpDir(tag) {
  return mkdtempSync(join(tmpdir(), `gts-song-cache-${tag}-`));
}

// 一个只认「假曲库」的会话（base 决定缓存落在哪个库目录里）。
function sess(base) {
  return { base: base || 'http://192.168.1.10:5005/music/', user: 'u', pass: 'p' };
}

test('库目录名 = 主机_端口_路径：认得出是哪个库，又不把账号密码写进目录名', () => {
  assert.equal(libraryDirName('http://192.168.1.10:5005/music/'), '192.168.1.10_5005_music');
  assert.equal(libraryDirName('http://dav.local/music/'), 'dav.local_music');
  // 地址里带了账号密码（会话的 base 可能就是这样的）⇒ 目录名里不许出现。
  const name = libraryDirName('http://user:secret@dav.local/music/');
  assert.ok(!name.includes('secret'), `目录名里不该有密码：${name}`);
  assert.ok(!name.includes('user'), `目录名里不该有账号：${name}`);
});

test('目录形状：<CACHE_DIR>/<库目录>/<曲库里的目录>/<歌名>，info 跟整曲并排', async () => {
  const dir = tmpDir('shape');
  try {
    const cache = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6', read: async () => Buffer.from('audio') });
    const s = sess();
    const r = await cache.ensureSong(s, '曲库/甲.mp3');
    assert.equal(r.path, join(dir, '192.168.1.10_5005_music', '曲库', '甲.mp3'));
    assert.ok(existsSync(r.path), '整曲落盘了');
    // info 的名字就是歌名 + .info.json（人一眼认得出是哪首）。
    assert.equal(cache.infoPath(s, '曲库/甲.mp3'), join(dir, '192.168.1.10_5005_music', '曲库', '甲.mp3.info.json'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('同一首歌同时只下一次：几个请求撞在一起也只下载一次', async () => {
  const dir = tmpDir('single');
  try {
    let reads = 0;
    const cache = createSongCache({
      dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6',
      read: async () => { reads += 1; await new Promise((r) => setTimeout(r, 20)); return Buffer.from('audio'); },
    });
    const [a, b] = await Promise.all([
      cache.ensureSong(sess(), '曲库/甲.mp3'),
      cache.ensureSong(sess(), '曲库/甲.mp3'),
    ]);
    assert.equal(reads, 1, '整首只下载一次');
    assert.equal(a.path, b.path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('命中缓存就不再下载：用过就把「最后使用时间」往前挪', async () => {
  const dir = tmpDir('touch');
  try {
    let reads = 0;
    const cache = createSongCache({
      dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6',
      read: async () => { reads += 1; return Buffer.from('audio'); },
    });
    const s = sess();
    const first = await cache.ensureSong(s, '曲库/甲.mp3');
    const old = new Date(Date.now() - 10 * DAY);
    utimesSync(first.path, old, old);
    const again = await cache.ensureSong(s, '曲库/甲.mp3');
    assert.equal(reads, 1, '命中缓存就不再下载');
    assert.ok(statSync(again.path).mtimeMs > Date.now() - DAY, '用过就把最后使用时间挪到现在');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('info 落盘后能读回来；版本对不上就当作没算过', async () => {
  const dir = tmpDir('info');
  try {
    const cache = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6', read: async () => Buffer.from('audio') });
    const s = sess();
    cache.writeInfo(s, '曲库/甲.mp3', { total: 273, chorusAt: 69 });
    const info = cache.readInfo(s, '曲库/甲.mp3');
    assert.deepEqual(info, { clip: true, total: 273, chorusAt: 69 });
    // 改口径（版本位变了）⇒ 旧 info 自动作废，不能继续喂错的副歌起点。
    const other = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.7', read: async () => Buffer.from('audio') });
    assert.equal(other.readInfo(s, '曲库/甲.mp3'), null, '版本对不上 ⇒ 旧 info 作废');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('过期按最后使用时间算：超过期限的清掉', async () => {
  const dir = tmpDir('ttl');
  try {
    const cache = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6', read: async () => Buffer.from('audio') });
    const s = sess();
    const r = await cache.ensureSong(s, '曲库/甲.mp3');
    const old = new Date(Date.now() - 301 * DAY);
    utimesSync(r.path, old, old);
    const out = cache.sweep();
    assert.ok(out.removed >= 1, '过期文件被清掉了');
    assert.ok(!existsSync(r.path), '过期整曲没了');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('总量超上限：从最久没用的开始清', async () => {
  const dir = tmpDir('size');
  try {
    const cache = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 250, version: '1.6', read: async () => Buffer.from('x'.repeat(100)) });
    const s = sess();
    const a = await cache.ensureSong(s, '曲库/甲.mp3');
    const b = await cache.ensureSong(s, '曲库/乙.mp3');
    const c = await cache.ensureSong(s, '曲库/丙.mp3');
    // 甲最久没用（手动把 mtime 拨回去），乙次之，丙最新。
    const t1 = new Date(Date.now() - 3 * DAY);
    const t2 = new Date(Date.now() - 2 * DAY);
    utimesSync(a.path, t1, t1);
    utimesSync(b.path, t2, t2);
    cache.sweep();
    assert.ok(!existsSync(a.path), '最久没用的先走');
    assert.ok(existsSync(b.path) && existsSync(c.path), '还在限额内的留下');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('同一个相对路径在两个曲库里是两首歌：各存各的，不串', async () => {
  const dir = tmpDir('two-libs');
  try {
    const cache = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6', read: async () => Buffer.from('audio') });
    const a = await cache.ensureSong(sess('http://nas-a/music/'), '曲库/甲.mp3');
    const b = await cache.ensureSong(sess('http://nas-b/music/'), '曲库/甲.mp3');
    assert.notEqual(a.path, b.path, '两个库的同 rel 不该是同一个文件');
    assert.ok(a.path.includes('nas-a') && b.path.includes('nas-b'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('曲库路径里有「..」不写缓存：不能往缓存目录外面写', async () => {
  const dir = tmpDir('escape');
  try {
    const cache = createSongCache({ dir, ttlMs: 300 * DAY, maxBytes: 1 << 30, version: '1.6', read: async () => Buffer.from('audio') });
    const r = await cache.ensureSong(sess(), '../逃逸.mp3');
    assert.equal(r, null, '路径穿越直接拒绝');
    assert.ok(!existsSync(join(dir, '..', '逃逸.mp3')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
