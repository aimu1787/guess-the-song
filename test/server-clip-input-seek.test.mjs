// ADR-0041：切片的**输入侧 seek**（`-ss` 挪到 `-i` 前面）+ 副歌分析搬进 worker 线程。
//
// 缝：server/clip.mjs 的两个纯出口 —— clipFfmpegArgs()（参数）与 analyzePcmInWorker()（后台算）。
// 观察的是「参数长什么样」「算出来的副歌起点跟主线程一不一样」。
// 不需要曲库、不需要房间、不需要网络。
//
// 为什么要有这个测试（线上实测出来的毛病）：
//   线上换歌那一下，第二个人的 /ready 要等 2 秒左右才回来（客户端探针量到
//   /version 的延迟从 2.2 秒线性降到 0 ⇒ 服务端事件循环被堵住了）。
//   根因：切片的 ffmpeg 是「从歌头解到 t」（`-ss` 在 `-i` 后面 ⇒ pipe 不可 seek），
//   一首歌的三段 + 副歌要解 450 秒音频 ⇒ NAS 的 CPU 被吃满 ⇒ Node 抢不到 CPU。
//   修法两条：① 输入侧 seek（-ss 挪到 -i 前面）⇒ 只解一个关键帧间隔；
//            ② PCM 换算 + 能量包络是同步重活 ⇒ 放 worker 里跑，别堵事件循环。

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { clipFfmpegArgs, analyzePcmInWorker, dropAnalyzeWorker } = await import('../server/clip.mjs');
const { analyzePcm } = await import('../server/clip-analyze.mjs');
const { readConfig } = await import('../server/env.mjs');

const FFMPEG = readConfig().ffmpegPath;
const hasFfmpeg = () => {
  try { execFileSync(FFMPEG, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
};

// 合成一段 WAV：60 秒单声道 8000Hz —— 前 20 秒轻、后 40 秒响。
// 响的那一段就是副歌（算法从最响点往回找起点 ⇒ 起点 ≈ 20 秒）。
// clickAt：在这一秒处放一个 20 毫秒的满幅「咔哒」（数字上盖过整段），
// 给「切片起点对不对」用 —— 判据必须是这个咔哒，不能是垫底的方波：
// 垫底方波是均匀的，切片两端被 mp3 编解码抹出来的振铃跟它一个量级
// ⇒「最响的那个样本在哪」取决于 ffmpeg 版本（8.0.1 落在片段末尾的振铃上，
// 8.1 落在开头的振铃上；CI 上就是这么飘的）。
function synthWav(file, { rate = 8000, seconds = 60, loudFrom = 20, clickAt = -1 } = {}) {
  const n = rate * seconds;
  const pcm = Buffer.alloc(n * 2);
  const clickEnd = clickAt + 0.02;   // 20ms：够长，压得住 220Hz 的方波
  for (let i = 0; i < n; i += 1) {
    const t = i / rate;
    const inClick = clickAt >= 0 && t >= clickAt && t < clickEnd;
    const amp = inClick ? 1 : (t >= loudFrom ? 0.8 : 0.1);
    // 220Hz 的方波（够让能量包络认出来）
    const v = Math.sign(Math.sin(2 * Math.PI * 220 * t)) * amp;
    pcm.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  writeFileSync(file, Buffer.concat([header, pcm]));
  return pcm;
}

describe('ADR-0041 · 切片：输入侧 seek + 后台分析', () => {
  // worker 是常驻的（懒起、用很久）⇒ 测试结束要自己收尾，不然进程退不出去
  after(() => { dropAnalyzeWorker('测试结束'); });

  test('-ss 必须排在 -i 前面（输入侧 seek）', () => {
    const args = clipFfmpegArgs('/tmp/x.mp3', 10, 3);
    const ss = args.indexOf('-ss');
    const i = args.indexOf('-i');
    assert.ok(ss >= 0 && i >= 0, `参数里要有 -ss 与 -i：${JSON.stringify(args)}`);
    assert.ok(ss < i, `-ss 必须在 -i 前面（输入侧 seek）：${JSON.stringify(args)}`);
    assert.equal(args[args.indexOf('-ss') + 1], '10');
    assert.equal(args[args.indexOf('-t') + 1], '3');
  });

  test('worker 里算出来的副歌起点跟主线程一样', async () => {
    const pcm = synthWav('/dev/null');     // 只要 PCM 字节
    const inThread = analyzePcm(pcm, 8000);
    const inWorker = await analyzePcmInWorker(pcm, 8000);
    assert.ok(!inWorker.error, `worker 不该报错：${inWorker.error}`);
    assert.equal(inWorker.chorusAt, inThread.chorusAt, '副歌起点必须一致');
    assert.equal(inWorker.total, inThread.total, '歌长必须一致');
    assert.ok(inThread.chorusAt >= 0 && inThread.chorusAt <= 25, `副歌起点该落在 20 秒附近：${inThread.chorusAt}`);
  });

  test('切出来的片段，起点跟歌里那一刻对齐（要 ffmpeg）', { skip: hasFfmpeg() ? false : '这台机器没装 ffmpeg' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gts-clip-test-'));
    try {
      const wav = join(dir, 'src.wav');
      // 在 10 秒处放一个「咔哒」，看切出来的片段里它是不是还在开头。
      synthWav(wav, { clickAt: 10 });
      const { ffmpegClip } = await import('../server/clip.mjs');
      const mp3 = await ffmpegClip(wav, 10, 3);
      const out = join(dir, 'out.mp3');
      writeFileSync(out, mp3);
      const pcm = execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', out, '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1'], { maxBuffer: 1 << 24 });
      let peak = -1; let peakV = 0;
      for (let i = 0; i < pcm.length; i += 2) { const v = Math.abs(pcm.readInt16LE(i)); if (v > peakV) { peakV = v; peak = i / 2; } }
      const at = peak / 8000;
      // 先确认「最响的确实是那个咔哒」（1.0 对垫底的 0.1：差一个数量级，mp3 抹不掉）——
      // 否则起点没对上时片段里根本没有咔哒，峰值会退回到垫底方波的振铃上，
      // 光看 `at <= 0.1` 反而可能假通过。
      assert.ok(peakV > 0.5 * 32767, `片段里没找到那个咔哒（最响只有 ${peakV}，该是满幅附近）`);
      // 片段起点 = 10 秒 ⇒ 咔哒应该落在 0.02 秒左右（源里咔哒占 20ms）
      assert.ok(at >= 0 && at <= 0.1, `咔哒应该在片段开头（0~0.1 秒），实际 ${at.toFixed(3)} 秒`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
