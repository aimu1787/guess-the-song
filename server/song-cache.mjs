// 整曲缓存（ADR-0045）：从曲库取来的**整首**音频存在本地盘，切片段与算副歌都从这里来。
//
// 为什么要有这一层：老口径是「切一段就把整首从曲库下载一次」（`davRead(sess, rel, '', 20000)`），
// 一首歌切三段 + 一段副歌 = 下载四次；而且每次切片都得把整首写成临时文件给 ffmpeg 输入侧 seek。
// 缓存一份整曲之后：下载一次、落盘一次，之后每一段都从本地文件切 ⇒ 下载次数从 4 变 1，
// 而且 ffmpeg 直接读本地缓存文件（不用再复制一份到临时目录）。
//
// 目录形状：<CACHE_DIR>/<库目录>/<曲库里的目录>/<歌名>
//   库目录 = 主机_端口_路径（如 `192.168.1.10_5005_music`）：**不含账号密码**。
//   为什么按库分目录：同一个相对路径在两个曲库里是两首不同的歌（ADR-0022 的教训：认人靠相对路径不靠地址；
//   但缓存还得靠地址认人 —— 认错一次就是放错歌）。
//   曲库里的目录结构照搬：同名的歌在不同目录里也不会撞。
//   这一首的 info（总长 + 副歌起点）跟整曲并排，名字多一个 .info.json 后缀（`<歌名>.mp3.info.json`）。
//
// 过期：按**最后使用时间**（文件 mtime；atime 不可靠）算，超过 300 天没再用就清。
// 总量：超过上限（默认 5 GB）就从最久没用的开始清。
// 顶层零副作用：不读 .env、不建目录、不打印、不 spawn；所有副作用都发生在显式调用时。
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { davRead } from './dav-proxy.mjs';

// .part 半成品能活多久（毫秒）：超过就当死掉的删掉（与 server/clip.mjs 同一口径）。
const PART_TTL_MS = 60 * 60 * 1000;
// 两次清理之间至少隔多久（毫秒）：扫一遍要遍历整个缓存目录，别太勤。
const SWEEP_MIN_INTERVAL_MS = 10 * 60 * 1000;
// 整首从曲库取回来等响应头最多等多久（毫秒）：与 server/clip.mjs 切片段那个 20000 同一个口径。
// 注意它只掐「等响应头」（server/dav-proxy.mjs 的 fetchUpstream），身子可以慢慢下。
const WHOLE_READ_TIMEOUT_MS = 20000;
// 库目录名里各段之间用这个连接；段内出现同字符时写成两个（免得两个不同的地址拼出同一个名字）。
const SEP = '_';

// 整首从曲库取回来（返回字节）：整曲缓存与副歌分析都从这儿拿源。
// 传空 range = 不要 Range 头 ⇒ 上游把整首发过来。
export async function readWholeSong(sess, rel) {
  return Buffer.from(await davRead(sess, rel, '', WHOLE_READ_TIMEOUT_MS));
}

// 写文件先写 .part 再 rename（同目录 ⇒ 原子）：不许让读的人看到半个文件。
// 整曲、info、片段三样都要它 ⇒ 只写一份（server/clip.mjs 从这里拿）。
export function writeAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const part = `${file}.part`;
  writeFileSync(part, data);
  renameSync(part, file);
}

// 一段路径里的分隔符转义成两个：`_` ⇒ `__`。这样拼名字时不会歧义
//（`/mu/sic/` 与 `/mu_sic/` 得拼出两个不同的名字，不能都叫 `mu_sic`）。
function escapeSeg(s) {
  return String(s).split(SEP).join(SEP + SEP);
}

// 库目录名：主机_端口_路径（可读、能一眼认出是哪个库）。账号密码不进来 —— 目录名会被人看见。
// 例：`http://192.168.1.10:5005/music/` ⇒ `192.168.1.10_5005_music`。
// 解析不出来（会话还没建好 / 测试里传了个字符串）⇒ `unknown`：宁可撞名，也不能把密码写进目录名。
export function libraryDirName(base) {
  let u;
  try { u = new URL(String(base || '')); } catch { return 'unknown'; }
  const host = escapeSeg(u.hostname || 'unknown');
  const port = u.port ? SEP + escapeSeg(u.port) : '';
  const path = String(u.pathname || '').split('/').filter(Boolean).map(escapeSeg).join(SEP);
  return `${host}${port}${path ? SEP + path : ''}`;
}

// 曲库里的一段路径 → 缓存里的几段路径。逐段清洗：去掉控制字符（不能进文件名），
// 丢掉空段与 `.`；遇 `..` 直接拒绝（路径穿越）。其余**原样保留** —— 缓存里的文件名要跟曲库里的同名。
function relSegments(rel) {
  const segs = String(rel || '').split('/').filter((s) => s !== '' && s !== '.');
  if (!segs.length) throw new Error('曲库路径是空的，不写缓存');
  return segs.map((s) => {
    if (s === '..') throw new Error('曲库路径里有「..」，不写缓存');
    return s.replace(/[\u0000-\u001f\u007f]/g, '_');
  });
}

// 造一个整曲缓存。参数：dir（缓存根目录）、ttlMs（多久算过期）、maxBytes（总量上限）、
// version（info 的版本位：口径变了就换，旧 info 自动作废）、read（从曲库取整首的函数）。
// 所有状态关在这个闭包里（模块作用域不建 Map —— server/SPEC.md 的边界那条）。
export function createSongCache({ dir, ttlMs, maxBytes, version, read }) {
  const inflight = new Map();   // 缓存文件路径 → Promise：同一首歌同时只下一次
  let lastSweepAt = 0;

  // 库目录名（同一个库 ⇒ 同一个目录；不同库 ⇒ 不同目录）。
  function libraryDir(sess) {
    return libraryDirName(sess && sess.base ? sess.base : '');
  }

  // 这一首在缓存里的位置：<dir>/<库目录>/<曲库里的目录>/<歌名>。
  function songPath(sess, rel) {
    return join(dir, libraryDir(sess), ...relSegments(rel));
  }

  // 这一首的 info 在缓存里的位置：跟整曲并排，名字多一个 .info.json 后缀。
  function infoPath(sess, rel) {
    return `${songPath(sess, rel)}.info.json`;
  }

  // 最后使用时间 = 文件 mtime（atime 不可靠，Linux 上多半不更新）。用到就 touch 一下。
  function touch(file) {
    const now = new Date();
    try { utimesSync(file, now, now); } catch { /* 文件已经不在了 */ }
  }

  // 读这一首的 info：没有 / 版本对不上 / 坏了 ⇒ null（当作没算过，重新算）。
  // 版本位在文件里（不是文件名里）：文件名是歌名（人认得出来），版本放内容里，改口径就换版本 ⇒ 旧 info 自动作废。
  function readInfo(sess, rel) {
    let file;
    try { file = infoPath(sess, rel); } catch { return null; }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw.v !== version) return null;
      touch(file);
      return { clip: true, total: raw.total ?? null, chorusAt: raw.chorusAt ?? null };
    } catch { return null; }
  }

  // 写这一首的 info：带上版本位（口径变了 ⇒ 版本变了 ⇒ 旧 info 自动作废）。
  function writeInfo(sess, rel, payload) {
    const file = infoPath(sess, rel);
    writeAtomic(file, JSON.stringify({ v: version, total: payload.total ?? null, chorusAt: payload.chorusAt ?? null }));
    return file;
  }

  // 拿到这一首的整曲：命中 ⇒ touch 一下（算「刚用过」）返回 { path }；
  // 没有 ⇒ 下载一次落盘（同一首歌同时只下一次）⇒ { path }；
  // 落盘失败（磁盘满 / 目录不可写）⇒ 返回 { bytes }，调用方走老路（写临时文件再切）。
  async function ensureSong(sess, rel, readFn = read) {
    let file;
    try { file = songPath(sess, rel); } catch (e) { console.warn('[cache] 这一首不写缓存：', String(e?.message || e)); return null; }
    if (existsSync(file)) { touch(file); return { path: file }; }
    let job = inflight.get(file);
    if (!job) {
      job = (async () => {
        const bytes = Buffer.from(await readFn(sess, rel));
        try { writeAtomic(file, bytes); } catch (e) {
          console.warn('[cache] 整曲存不进缓存：', file, String(e?.message || e));
          return { bytes };
        }
        return { path: file };
      })();
      inflight.set(file, job);
      job.catch(() => {}).then(() => { if (inflight.get(file) === job) inflight.delete(file); });
    }
    const r = await job;
    if (r && r.path) maybeSweep();
    return r;
  }

  // 扫一遍缓存目录：过期的删掉；总量超上限的从最久没用的开始删。返回删掉的文件数与剩下的字节数。
  function sweep() {
    const now = Date.now();
    const files = [];
    walk(dir, files);
    let total = 0;
    let removed = 0;
    for (const f of files) {
      total += f.size;
      // .part 半成品：写一半挂掉的，超过 1 小时就删（与 CLIP_DIR 同一口径）。
      if (f.name.endsWith('.part')) {
        if (now - f.mtimeMs > PART_TTL_MS) {
          try { rmSync(f.path, { force: true }); total -= f.size; removed += 1; } catch { /* 已经不在了 */ }
        }
        continue;
      }
      // 过期：最后使用时间超过 ttlMs。
      if (now - f.mtimeMs > ttlMs) {
        try { rmSync(f.path, { force: true }); total -= f.size; removed += 1; } catch { /* 已经不在了 */ }
      }
    }
    // 总量超上限：从最久没用的开始删（.info.json 与整曲各算各的，谁最久没用删谁）。
    if (total > maxBytes) {
      const alive = files
        .filter((f) => existsSync(f.path) && !f.name.endsWith('.part'))
        .sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of alive) {
        if (total <= maxBytes) break;
        try { rmSync(f.path, { force: true }); total -= f.size; removed += 1; } catch { /* 已经不在了 */ }
      }
    }
    lastSweepAt = now;
    return { removed, total };
  }

  // 限流版清理：十分钟内不重复扫（扫一遍要遍历整个缓存目录）。
  function maybeSweep() {
    if (Date.now() - lastSweepAt < SWEEP_MIN_INTERVAL_MS) return null;
    return sweep();
  }

  return { dir, libraryDir, songPath, infoPath, readInfo, writeInfo, ensureSong, sweep, maybeSweep, touch };
}

// 递归列出目录下的文件（{path,name,size,mtimeMs}）。目录不存在 ⇒ 空列表。
function walk(dir, out) {
  let names;
  try { names = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of names) {
    const p = join(dir, d.name);
    if (d.isDirectory()) { walk(p, out); continue; }
    try {
      const st = statSync(p);
      out.push({ path: p, name: d.name, size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* 刚被删了 */ }
  }
  return out;
}
