// 音频标签解析：ID3 / MP4 ilst / FLAC metadata block
  // b64（把字节转 base64）在 util.js 里：以前这里没导入它，
  // 一读到封面帧就抛「b64 is not defined」⇒ 整个标签解析失败 ⇒
  // 歌名/歌手全当没有 ⇒ 只剩文件名可猜 ⇒ 猜反了就联网刮一遍，还把猜出来的值写回曲库。
  import { b64 } from './util.js';

  /* ================= 标签解析 ================= */
  export function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  export function u32le(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
  export function u64(b, o) { return Number(new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0)); }
  export function syncSafe(b, o) { return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f); }
  export function decText(bytes, enc) {
    try {
      if (enc === 0) return new TextDecoder('latin1').decode(bytes);
      if (enc === 1) return new TextDecoder('utf-16').decode(bytes);
      if (enc === 2) return new TextDecoder('utf-16be').decode(bytes);
      return new TextDecoder('utf-8').decode(bytes);
    } catch { return ''; }
  }
  export function cleanText(s) { return (s || '').replace(/^\0+/, '').replace(/\0+$/, '').trim(); }
  export function readNullTerm(bytes, off, enc) {
    const wide = (enc === 1 || enc === 2);
    let end = off;
    if (wide) {
      while (end + 1 < bytes.length && !(bytes[end] === 0 && bytes[end + 1] === 0)) end += 2;
      return { text: decText(bytes.slice(off, end), enc), next: end + 2 };
    }
    while (end < bytes.length && bytes[end] !== 0) end++;
    return { text: decText(bytes.slice(off, end), enc), next: end + 1 };
  }

  // ID3v2.2 / 2.3 / 2.4
  export function parseId3(buf) {
    const out = {};
    if (!buf || buf.length < 10) return out;
    if (buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) return out;
    const ver = buf[3];
    const flags = buf[5];
    const size = syncSafe(buf, 6);
    let p = 10;
    if (flags & 0x40) p += (ver === 4 ? syncSafe(buf, 10) : u32(buf, 10)) + 4;
    const end = Math.min(10 + size, buf.length);
    while (p + 6 <= end) {
      let id, hdr, fsize;
      if (ver === 2) {
        id = String.fromCharCode(buf[p], buf[p + 1], buf[p + 2]);
        fsize = (buf[p + 3] << 16) | (buf[p + 4] << 8) | buf[p + 5];
        hdr = 6;
      } else {
        id = String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
        fsize = ver === 4 ? syncSafe(buf, p + 4) : u32(buf, p + 4);
        hdr = 10;
      }
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
      if (fsize <= 0 || p + hdr + fsize > buf.length) {
        // 拉到的文件头不够长，这一帧被截断了
        if (id === 'APIC' || id === 'PIC') { p += hdr + Math.max(0, buf.length - p - hdr); continue; }  // 截断的封面当没有 → 交给线上刮
        fsize = Math.max(0, buf.length - p - hdr);
      }
      const body = buf.slice(p + hdr, p + hdr + fsize);
      if (id === 'TIT2') out.title = out.title || cleanText(decText(body.slice(1), body[0]));
      else if (id === 'TPE1' || id === 'TPE2') out.artist = out.artist || cleanText(decText(body.slice(1), body[0]));
      else if (id === 'TALB') out.album = out.album || cleanText(decText(body.slice(1), body[0]));
      else if (id === 'TYER' || id === 'TDRC' || id === 'TDRL') {
        const m = cleanText(decText(body.slice(1), body[0])).match(/\d{4}/);
        if (m) out.year = out.year || m[0];
      } else if (id === 'APIC' || id === 'PIC') {
        // 封面帧坏了不许连累歌名/歌手：这一帧读不出来就当没有封面，标签照常用
        try {
          const pic = parseApic(body, id === 'PIC');
          if (pic) out.art = out.art || pic;
        } catch { /* 封面读不出来：忽略这一帧 */ }
      }
      p += hdr + fsize;
    }
    return out;
  }
  export function parseApic(body, v22) {
    if (!body.length) return null;
    let p = 0, mime = 'image/jpeg', enc = 0;
    if (v22) {
      const fmt = String.fromCharCode(body[0], body[1], body[2]).toLowerCase();
      mime = 'image/' + (fmt === 'png' ? 'png' : 'jpeg');
      p = 3;
      enc = body[p++];
    } else {
      enc = body[p++];
      const m = readNullTerm(body, p, 0);
      mime = m.text || 'image/jpeg';
      p = m.next + 1;
    }
    const d = readNullTerm(body, p, enc);
    const data = body.slice(d.next);
    if (!data.length) return null;
    return 'data:' + mime + ';base64,' + b64(data);
  }

  // FLAC：metadata block 逐个取 —— VORBIS_COMMENT（标签）和 PICTURE（封面）分开读。
  // 坑：FLAC 的内嵌封面常常几百 KB～几 MB，一次只拉 256KB 会把封面截断，
  // 截断的图片浏览器解不出来 → 看起来「有封面」其实显示不出来，也就不会再走线上刮削。
  export const FLAC_MAX_PICTURE = 4 * 1024 * 1024;   // 内嵌封面超过这个大小就别拉了，交给线上刮
  export function flacDuration(body) {
    if (!body || body.length < 18) return 0;
    const rate = (body[10] << 12) | (body[11] << 4) | (body[12] >> 4);
    const total = (body[13] & 0x0f) * 4294967296 + u32(body, 14);
    return (rate > 0 && total > 0) ? total / rate : 0;
  }
  export function flacComments(body, out) {
    let q = 0;
    const vl = u32le(body, q); q += 4 + vl;
    const count = u32le(body, q); q += 4;
    for (let i = 0; i < count && q + 4 <= body.length; i++) {
      const cl = u32le(body, q); q += 4;
      const s = new TextDecoder('utf-8').decode(body.slice(q, q + cl)); q += cl;
      const eq = s.indexOf('=');
      if (eq < 0) continue;
      const k = s.slice(0, eq).toUpperCase(), v = s.slice(eq + 1);
      if (k === 'TITLE') out.title = out.title || v;
      else if (k === 'ARTIST') out.artist = out.artist || v;
      else if (k === 'ALBUM') out.album = out.album || v;
      else if (k === 'DATE' || k === 'YEAR') { const m = v.match(/\d{4}/); if (m) out.year = out.year || m[0]; }
    }
  }
  export function flacPicture(body) {
    let q = 4;
    const ml = u32(body, q); q += 4;
    const mime = new TextDecoder('utf-8').decode(body.slice(q, q + ml)); q += ml;
    const dl = u32(body, q); q += 4 + dl + 16;
    const datal = u32(body, q); q += 4;
    const data = body.slice(q, q + datal);
    if (!data.length) return null;
    return 'data:' + (mime || 'image/jpeg') + ';base64,' + b64(data);
  }
  // 读 FLAC 的标签和封面：按 metadata block 一个个精确取（封面不会被截断）
  // read(rel, range) → Uint8Array：读文件的回调（由 WebDAV 客户端注入）
  export async function flacMeta(rel, read) {
    const out = {};
    let offset = 4;                       // 'fLaC' 之后
    for (let i = 0; i < 16; i++) {        // 最多看 16 个 block
      let hdr;
      try { hdr = await read(rel, `bytes=${offset}-${offset + 3}`); } catch { break; }
      if (!hdr || hdr.length < 4) break;
      const type = hdr[0] & 0x7f;
      const last = (hdr[0] & 0x80) !== 0;
      const len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
      const start = offset + 4;
      if (type === 0) {                   // STREAMINFO：时长
        try {
          const body = await read(rel, `bytes=${start}-${start + 17}`);
          out.duration = flacDuration(body) || out.duration;
        } catch {}
      } else if (type === 4) {            // VORBIS_COMMENT：标签
        try {
          const body = await read(rel, `bytes=${start}-${start + len - 1}`);
          if (body && body.length >= len) flacComments(body, out);
        } catch {}
      } else if (type === 6) {            // PICTURE：内嵌封面
        if (len <= FLAC_MAX_PICTURE) {
          try {
            const body = await read(rel, `bytes=${start}-${start + len - 1}`);
            // 必须拿满整个 block，否则图片是坏的（浏览器解不出来 → 看着像没封面）
            if (body && body.length >= len) {
              const art = flacPicture(body);
              if (art) out.art = out.art || art;
            }
          } catch {}
        }
      }
      offset = start + len;
      if (last) break;
    }
    return out;
  }

  /* ================= WAV ================= */
  // WAV 时长的上限：24 小时 = 86400 秒。超过它的（坏文件把 data 长度写成天量算出来的）当「读不出来」。
  const MAX_WAV_SEC = 86400;
  // data 块尺寸字段的「填满最大数」区间（0x7fffff00 ~ 0xfffffffe）：这种尺寸只可能是损坏文件
  // 写出来的假值（真文件没有理由正好填到 u32 上限），和 0xffffffff 的流式占位同一性质 → 当「读不出来」。
  const MAX_WAV_DATA_SIZE = 0x7fffff00;
  // WAV（RIFF/WAVE）没有标签页，时长只能从头里算：
  // fmt 块给字节率（byteRate），data 块给数据长度，时长 = dataSize / byteRate。
  // 坑一：块长度是奇数时，后面要补 1 字节对齐，不然下一个块会读歪。
  // 坑二：只读到文件头也没关系 —— data 块的长度字段写的是全曲长度，时长照样准。
  // 缺 fmt / 缺 data / byteRate 是 0 → 返回 0（跟「读不出来」一个意思：时长未知）。
  export function parseWav(buf) {
    if (!buf || buf.length < 12) return 0;
    if (buf[0] !== 0x52 || buf[1] !== 0x49 || buf[2] !== 0x46 || buf[3] !== 0x46) return 0;   // 'RIFF'
    if (buf[8] !== 0x57 || buf[9] !== 0x41 || buf[10] !== 0x56 || buf[11] !== 0x45) return 0;   // 'WAVE'
    let byteRate = 0;
    let dataSize = -1;
    let p = 12;
    while (p + 8 <= buf.length) {
      const id = String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
      const size = u32le(buf, p + 4);
      const body = p + 8;
      if (id === 'fmt ' && size >= 12 && body + 12 <= buf.length) {
        byteRate = u32le(buf, body + 8);      // fmt：format(2) channels(2) rate(4) byteRate(4)
      } else if (id === 'data' && size !== 0xffffffff) {
        dataSize = size;                      // 流式 wav 的 data 长度是占位的 0xFFFFFFFF → 当读不到
      }
      p = body + size + (size % 2 ? 1 : 0);   // 块长是奇数 → 补 1 字节对齐
    }
    if (!byteRate || dataSize < 0) return 0;
    if (dataSize >= MAX_WAV_DATA_SIZE) return 0;   // 尺寸字段本身是假值 → 当「读不出来」
    const sec = dataSize / byteRate;
    // 保护：坏文件可能把 data 块长度写成 0x7fffffff 这种天量，算出来是几万秒的假时长。
    // 超过 24 小时的（= 86400 秒）一律当「读不出来」，回落 0（正常路径不受影响）。
    if (!(sec > 0) || sec > MAX_WAV_SEC) return 0;
    return sec;
  }

  // MP4 / M4A：moov/udta/meta/ilst 标签 + moov/mvhd 时长
  export function parseMp4(buf) {
    const out = {};
    if (!buf || buf.length < 16) return out;
    let moov = scanBoxes(buf, 0, buf.length, ['moov']);
    if (!moov) {
      const idx = findBytes(buf, 'moov');
      if (idx < 4) return out;
      moov = { start: idx + 4, end: Math.min(buf.length, idx - 4 + u32(buf, idx - 4)) };
    }
    const mvhd = scanBoxes(buf, moov.start, moov.end, ['mvhd']);
    if (mvhd) {
      const len = mvhd.end - mvhd.start;
      if (buf[mvhd.start] === 1 && len >= 32) {
        const ts = u32(buf, mvhd.start + 20), dur = u64(buf, mvhd.start + 24);
        if (ts > 0) out.duration = dur / ts;
      } else if (len >= 20) {
        const ts = u32(buf, mvhd.start + 12), dur = u32(buf, mvhd.start + 16);
        if (ts > 0) out.duration = dur / ts;
      }
    }
    const ilst = scanBoxes(buf, moov.start, moov.end, ['udta', 'meta', 'ilst']);
    if (ilst) {
      let p = ilst.start;
      while (p + 8 <= ilst.end) {
        const size = u32(buf, p);
        if (size < 8) break;
        const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
        const data = scanBoxes(buf, p + 8, p + size, ['data']);
        if (data) {
          const kind = u32(buf, data.start) & 0xffffff;
          const payload = buf.slice(data.start + 8, data.end);
          const txt = () => cleanText(new TextDecoder('utf-8').decode(payload));
          if (type === '©nam') out.title = out.title || txt();
          else if (type === '©ART') out.artist = out.artist || txt();
          else if (type === '©alb') out.album = out.album || txt();
          else if (type === '©day') { const m = txt().match(/\d{4}/); if (m) out.year = out.year || m[0]; }
          else if (type === 'covr' && !out.art && payload.length) {
            out.art = 'data:' + (kind === 14 ? 'image/png' : 'image/jpeg') + ';base64,' + b64(payload);
          }
        }
        p += size;
      }
    }
    return out;
  }
  export function scanBoxes(buf, start, end, want) {
    let p = start;
    while (p + 8 <= end) {
      let size = u32(buf, p);
      const type = String.fromCharCode(buf[p + 4], buf[p + 5], buf[p + 6], buf[p + 7]);
      let hdr = 8;
      if (size === 1) {
        if (p + 16 > end) break;
        size = u64(buf, p + 8); hdr = 16;
      } else if (size === 0) size = end - p;
      if (size < hdr) break;
      const boxEnd = Math.min(end, p + size);
      if (type === want[0]) {
        const childStart = p + hdr + (want[0] === 'meta' ? 4 : 0);
        if (want.length === 1) return { start: childStart, end: boxEnd };
        const r = scanBoxes(buf, childStart, boxEnd, want.slice(1));
        if (r) return r;
      }
      p += size;
    }
    return null;
  }
  export function findBytes(buf, str) {
    const pat = [...str].map((c) => c.charCodeAt(0));
    for (let i = 0; i + pat.length <= buf.length; i++) {
      let ok = true;
      for (let j = 0; j < pat.length; j++) if (buf[i + j] !== pat[j]) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  }

