// 片段字节的取法：一次只让一小块在飞（ADR-0044）。
//
// 为什么要分块（这是 ADR-0044 的全部理由，别把它写散到别处去）：
// 浏览器在**同一条 HTTP/2 连接**上，一个大响应体在飞，会把后面的小请求压在它后面 ——
// 实测（线上，真实 Chrome）：750KB 在飞 ⇒ 后面那个几字节的 POST 等 1.7s；50KB ⇒ 63ms；
// 延迟 ≈ 当时还在传的字节数 ÷ 带宽。`priority` 改不了，消费方式（arrayBuffer / 流式 /
// 读一半停住）也改不了 —— 是浏览器自己在连接上排队。
// 副歌片段是 46 秒 ≈ 750KB（`js/chorus-core.js` 的 `CLIP_BPS = 128000`）—— 它一下手，
// 这一拍里所有小请求就排在它后面。点「进入下一首」的 `/ready` 正好在这一拍（实测 1.97s）。
//
// 怎么修：客户端用 Range 分块取，**顺序**取，一次只有一块在飞。
//   · 顺序是硬要求：并行取 ⇒ 在飞的字节更多 ⇒ 堵得更狠（实测 8 路并行 ⇒ 1.7s）。
//   · 服务端本来就支持 Range（`server/clip.mjs` 的 `sendAudio` 回 206 + `content-range`）⇒ 协议不用改。
//
// 只给**副歌片段**用（46 秒那 750KB）；3 秒的一段（≈48KB）本来就小，不分块。

// 一块多大：48KB。
//   · 3 秒的一段本身就是 ≈48KB（3 × 16000 字节/秒）⇒ 同一把尺子；
//   · 实测这一档让「同时在飞的小请求」等 65~85ms（≈ 没有大响应在飞时的基线 63ms）；
//     94KB ⇒ 96~181ms；188KB ⇒ 440ms（都还能忍，但没必要）。
export const CLIP_CHUNK_BYTES = 48 * 1024;

// 一块最多试几次：网络抖一下不该把已经下好的那十几块全丢掉。
// 只重试**网络错**（fetch 自己抛的）；HTTP 状态码错（404 / 502）不重试 —— 那是服务器的答案，重试也是它。
const CHUNK_TRIES = 2;

// 整段取一次（不分块）。老路子：一次请求要完整段。
// 状态码错照旧抛，错误上带 `status`（404 有特别含义：服务端**不认这个歌号**，ADR-0041）。
async function fetchWhole(url, headers) {
  const res = await fetch(url, headers ? { headers } : {});
  if (!res || !res.ok) {
    const e = new Error(`clip ${res && res.status}`);
    e.status = res ? res.status : 0;
    throw e;
  }
  const bytes = await res.arrayBuffer();     // 读掉：浏览器才把它留在 HTTP 缓存里
  const type = (res.headers && res.headers.get && res.headers.get('content-type')) || 'audio/mpeg';
  return { bytes, type };
}

// 取一个字节区间。
// 返回 { status, bytes, type, total, last }：
//   · status = 206 ⇒ 服务端认了 Range，这一块是区间的一部分；total 是整段长度；
//   · status = 200 ⇒ 服务端**不认** Range（把整段都给了）⇒ 这份 bytes 就是全部。
async function fetchRange(url, headers, start, end) {
  const res = await fetch(url, { headers: { ...(headers || {}), range: `bytes=${start}-${end}` } });
  if (!res || !res.ok) {
    const e = new Error(`clip ${res && res.status}`);
    e.status = res ? res.status : 0;
    throw e;
  }
  const bytes = await res.arrayBuffer();
  const type = (res.headers && res.headers.get && res.headers.get('content-type')) || 'audio/mpeg';
  const cr = (res.headers && res.headers.get && res.headers.get('content-range')) || '';
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(cr);
  return {
    status: res.status,
    bytes,
    type,
    total: m && m[3] !== '*' ? Number(m[3]) : null,
    last: m ? Number(m[2]) : null,
  };
}

// 一块的网络错重试一次（状态码错不重试，见 CHUNK_TRIES 那条注释）。
async function fetchRangeWithRetry(url, headers, start, end) {
  let last = null;
  for (let i = 0; i < CHUNK_TRIES; i++) {
    try {
      return await fetchRange(url, headers, start, end);
    } catch (e) {
      if (e && e.status) throw e;             // 服务器的答案，不重试
      last = e;
    }
  }
  throw last;
}

// 取一段音频的字节。
//   · `chunked` 为假：老路子，一次要完整段（3 秒的一段走这条）。
//   · `chunked` 为真：分块顺序取（副歌片段走这条，ADR-0044）。
//     `maxBytes` 是「这一段最多该有多大」的上限：服务端把**整首**代理过来时，
//     整段长度会大于它 ⇒ 那不是一段。
//       · `abortIfTooBig` 为真（ADR-0046：没有整首可退 ⇒ 没必要把整首下下来）：
//         **当场放弃**（第一块 48KB 已经够看出它多大）⇒ 那一大块一个字节都不再下。
//       · 为假（ADR-0044 的老做法）：整段取一次，交给调用方按字节数认出「整首」。
// 返回 { bytes, type, chunked, chunks }。
export async function fetchClipBytes(url, headers, opts = {}) {
  const chunked = !!opts.chunked;
  const chunkBytes = Math.max(1024, Math.round(Number(opts.chunkBytes) || CLIP_CHUNK_BYTES));
  const maxBytes = Number(opts.maxBytes) || 0;
  const abortIfTooBig = !!opts.abortIfTooBig;

  if (!chunked) {
    const got = await fetchWhole(url, headers);
    return { bytes: got.bytes, type: got.type, chunked: false, chunks: 1 };
  }

  // 第一块：既是第一块，也是「这段一共多大」的问句。
  const first = await fetchRangeWithRetry(url, headers, 0, chunkBytes - 1);

  // 服务端不认 Range（回 200）⇒ 它把整段都给了 ⇒ 这一趟就够了。
  if (first.status !== 206) {
    return { bytes: first.bytes, type: first.type, chunked: false, chunks: 1 };
  }
  // 206 却没有 content-range ⇒ 不知道还差多少 ⇒ 老老实实整段取一遍。
  if (first.total == null) {
    const whole = await fetchWhole(url, headers);
    return { bytes: whole.bytes, type: whole.type, chunked: false, chunks: 1 };
  }
  const total = first.total;
  // 整段比「一段」该有的上限还大 ⇒ 这不是一段，是整首（服务端把整首代理过来了）。
  // 那种情况下别分块下（整首好几 MB）。
  if (maxBytes && total > maxBytes) {
    // ADR-0046：没有整首可退 ⇒ 这一段就是取不到 ⇒ 当场放弃（那一大块一个字节都不再下）。
    if (abortIfTooBig) {
      const e = new Error(`clip 太大（不是一段）：${total} > ${maxBytes}`);
      e.status = 0;
      throw e;
    }
    const whole = await fetchWhole(url, headers);
    return { bytes: whole.bytes, type: whole.type, chunked: false, chunks: 1 };
  }

  // 一块一块往下取（顺序！见文件头那行「顺序是硬要求」）。
  const parts = [first.bytes];
  let got = first.bytes.byteLength;
  let next = first.last != null ? first.last + 1 : first.bytes.byteLength;
  while (next < total) {
    const end = Math.min(next + chunkBytes - 1, total - 1);
    const part = await fetchRangeWithRetry(url, headers, next, end);
    // 中途服务端改主意不认 Range 了 ⇒ 这一份是整段 ⇒ 它就是最终答案（前面那几块作废）。
    if (part.status !== 206) {
      return { bytes: part.bytes, type: part.type, chunked: false, chunks: parts.length + 1 };
    }
    parts.push(part.bytes);
    got += part.bytes.byteLength;
    next = part.last != null ? part.last + 1 : next + part.bytes.byteLength;
  }
  if (got !== total) throw new Error(`clip short ${got}/${total}`);

  // 拼成一份（顺序装进去 ⇒ 位置对得上）。
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(new Uint8Array(p), off);
    off += p.byteLength;
  }
  return { bytes: out.buffer, type: first.type, chunked: true, chunks: parts.length };
}
