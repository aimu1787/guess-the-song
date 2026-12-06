// 副歌分析的 worker 线程（ADR-0041）。
//
// 为什么要有它：「PCM 换算 + 能量包络」是**同步重活**（整首歌几百万个采样逐个换算）。
// 跑在主线程上会把事件循环堵住 —— 实测线上一次整首分析能把事件循环堵两秒，
// 那两秒里所有请求（包括副歌里那句「准备好了」）都在排队。
//
// 主线程只做异步的事：收 DAV 的字节、跑 ffmpeg；这段重活挪到这里 ⇒ 事件循环不被堵。
// 算法本身仍在 server/clip-analyze.mjs（与主线程兜底同一份代码 ⇒ 两边结果逐字一样）。
import { parentPort } from 'node:worker_threads';
import { analyzePcm } from './clip-analyze.mjs';

parentPort.on('message', (msg) => {
  const { id, pcm, rate } = msg || {};
  if (!id || !pcm) return;
  try {
    const r = analyzePcm(Buffer.from(pcm), rate);
    parentPort.postMessage({ id, chorusAt: r.chorusAt, total: r.total, error: r.error || null });
  } catch (e) {
    parentPort.postMessage({ id, chorusAt: null, total: 0, error: String((e && e.message) || e) });
  }
});
