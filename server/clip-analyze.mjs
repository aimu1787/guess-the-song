// 副歌分析：把整首解码出来的 PCM 换算成采样，再算出副歌起点（**纯计算，无副作用**）。
//
// 单独一个文件，是为了让「主线程算」与「worker 里算」用的是同一份代码
// （worker 那个文件 import 它；主线程兜底也 import 它）⇒ 两边算出来的数逐字一样。
//
// 副歌算法仍然只从 js/chorus-core.js 来（服务端与浏览器同一函数同一组常量，
// server/SPEC.md 的「端点」一节）—— 不许在这里抄第二份。
import { CHORUS_LEN, chorusFromPcm } from '../js/chorus-core.js';

// pcm：整首解码出来的 s16le 字节（Buffer）；rate：采样率。
// 返回 { chorusAt, total, error? }：chorusAt 是副歌起点（秒，整数；算不出来是 null），
// total 是歌总长（秒）。error 只在「算法抛了」时出现（老实现也是当「这首没有副歌」处理）。
export function analyzePcm(pcm, rate) {
  const n = Math.floor(pcm.length / 2);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i += 1) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  const total = Math.round(n / rate);
  if (total < CHORUS_LEN) return { chorusAt: null, total };   // 太短：没有副歌可说
  try {
    return { chorusAt: chorusFromPcm(samples, rate), total };
  } catch (e) {
    return { chorusAt: null, total, error: String((e && e.message) || e) };
  }
}
