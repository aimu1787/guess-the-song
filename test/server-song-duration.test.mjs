// ADR-0010：服务端自己拿歌长（抽到歌的那一刻就知道这一首多长）。
//
// 缝：server/duration.mjs 的两个导出 —— songDurationFor()（选来源）与 probeRemoteDuration()（真去探）。
// 不碰 WebDAV、不碰 ffmpeg：ffprobe 用一个临时脚本替身（它只认「打印一个秒数」这件事）。
//
// 替的是外部工具，不是产品代码。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { songDurationFor, probeRemoteDuration } = await import('../server/duration.mjs');

// —— ffprobe 替身：一个只管打印秒数的小脚本 ——
//   body：脚本正文；它会打印一行（真的 ffprobe 打印的是 format=duration 的值）。
function fakeFfprobe(body) {
  const dir = mkdtempSync(join(tmpdir(), 'gts-ffprobe-'));
  const file = join(dir, 'ffprobe-fake');
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, 'utf8');
  chmodSync(file, 0o755);
  return { file, dir };
}

const sess = { base: 'http://dav.local/music/', user: 'u', pass: 'p' };

describe('ADR-0010 · 服务端自己拿歌长', () => {
  test('info 缓存里有 ⇒ 用它，而且它是**精确值**（不去探测）', async () => {
    let probed = 0;
    const r = await songDurationFor('/nonexistent/ffprobe', sess, 'a.mp3', {
      cachedTotalFor: () => 200,
      probeRemoteDuration: async () => { probed += 1; return 163; },
    });
    assert.deepEqual(r, { sec: 200, estimated: false }, '缓存命中 ⇒ 精确值');
    assert.equal(probed, 0, '缓存命中就不该再去探测（省一次往返）');
  });

  test('缓存里没有 ⇒ ffprobe 探一下：这个长度是**估计值**（要标出来）', async () => {
    const r = await songDurationFor('/nonexistent/ffprobe', sess, 'a.mp3', {
      cachedTotalFor: () => 0,
      probeRemoteDuration: async () => 163,
    });
    assert.deepEqual(r, { sec: 163, estimated: true }, '探测出来的长度要标成估计值');
  });

  test('两个来源都没有 ⇒ 「不知道」（0）：退回客户端报歌长的老路', async () => {
    const r = await songDurationFor('/nonexistent/ffprobe', sess, 'a.mp3', {
      cachedTotalFor: () => 0,
      probeRemoteDuration: async () => 0,
    });
    assert.deepEqual(r, { sec: 0, estimated: false });
  });

  test('探测：认得出 ffprobe 打印的秒数', async () => {
    const { file, dir } = fakeFfprobe('console.log("163.5");');
    try {
      const sec = await probeRemoteDuration(file, sess, 'a.mp3');
      assert.equal(sec, 164, '163.5 秒应取整到 164 秒');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('探测：ffprobe 报错 / 打印的东西不是数字 ⇒ 当作「不知道」（0）', async () => {
    const { file, dir } = fakeFfprobe('process.stderr.write("boom\\n"); process.exit(1);');
    try {
      assert.equal(await probeRemoteDuration(file, sess, 'a.mp3'), 0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const { file: f2, dir: d2 } = fakeFfprobe('console.log("N/A");');
    try {
      assert.equal(await probeRemoteDuration(f2, sess, 'a.mp3'), 0);
    } finally { rmSync(d2, { recursive: true, force: true }); }
  });

  test('探测：ffprobe 卡住 ⇒ 超时当「不知道」（不能把开局拖住）', async () => {
    const { file, dir } = fakeFfprobe('setInterval(() => {}, 1000);');
    try {
      const t0 = Date.now();
      const sec = await probeRemoteDuration(file, sess, 'a.mp3', { timeoutMs: 300 });
      const spent = Date.now() - t0;
      assert.equal(sec, 0, '探不出来就当「不知道」');
      assert.ok(spent < 2000, `超时应该很快收工，实际等了 ${spent}ms`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('探测：没装 ffprobe ⇒ 当作「不知道」（不抛）', async () => {
    assert.equal(await probeRemoteDuration('/nonexistent/ffprobe-xyz', sess, 'a.mp3'), 0);
  });
});
