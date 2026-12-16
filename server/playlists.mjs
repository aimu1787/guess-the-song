// 歌单面（ADR-0049）：系统歌单（歌手 / 年代）+ 自定义歌单 + 曲库元数据增量扫描。
//
// 顶层零副作用、零模块级可变状态：扫描进度、依赖全部关在 createPlaylistsApi 的闭包里。
// 路由只有一条 `/api/playlists*`（server/router.mjs 里按路径分派），依赖一律形参注入：
// store / getSession / createSession / sendSessionExpired / adminKey（PLAYLIST_ADMIN_KEY）。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { normText } from '../js/util.js';
import { davListEntries, davReadTitle, readBody } from './dav-proxy.mjs';
import { libraryKeyOf } from './corrections.mjs';

// 歌手分隔符（ADR-0049）：/ 、 , ， ; ； & × 以及英文整词 feat./ft./with。
// 只按这些拆，拆不出逗号是名字一部分的情况（「Earth, Wind & Fire」会被拆开）——用户拍板的规则如此。
export function splitArtists(raw) {
  let s = String(raw || '').trim();
  if (!s) return [];
  s = s.replace(/\s+(?:feat\.?|ft\.?|with)\s+/gi, '|');
  const out = [];
  const seen = new Set();
  for (const part of s.split(/\s*(?:\/|、|,|，|;|；|&|×|\|)\s*/)) {
    const name = part.trim();
    if (!name) continue;
    const k = normText(name);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(name);
  }
  return out;
}

// 年份只认四位数；落在 1000–2999 才算有效年份（「0」「202」当没有）
function yearOf(v) {
  const m = String(v ?? '').match(/(\d{4})/);
  if (!m) return 0;
  const y = Number(m[1]);
  return y >= 1000 && y <= 2999 ? y : 0;
}

// 从曲库元数据行算出系统歌单（纯函数，便于测试）：
//   · 歌手歌单「xxx 的歌」：多歌手拆开，每位一本，同一首歌都进；
//   · 年代歌单「1980 年代的歌」：按十年档，年份不明的不进年代歌单。
export function buildSystemPlaylists(metaRows) {
  const artists = new Map();   // norm -> { id, name, kind:'system', rels:[] }
  const decades = new Map();   // start -> { id, name, kind:'system', rels:[] }
  for (const row of metaRows || []) {
    const rel = row.rel;
    if (!rel) continue;
    for (const name of splitArtists(row.artist)) {
      const k = normText(name);
      if (!k) continue;
      let g = artists.get(k);
      if (!g) {
        g = { id: `sys:artist:${k}`, name: `${name} 的歌`, kind: 'system', rels: [] };
        artists.set(k, g);
      }
      if (!g.rels.includes(rel)) g.rels.push(rel);
    }
    const y = yearOf(row.year);
    if (y) {
      const start = Math.floor(y / 10) * 10;
      let g = decades.get(start);
      if (!g) {
        g = { id: `sys:decade:${start}`, name: `${start} 年代的歌`, kind: 'system', rels: [] };
        decades.set(start, g);
      }
      if (!g.rels.includes(rel)) g.rels.push(rel);
    }
  }
  const out = [];
  for (const g of [...artists.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'))) {
    out.push({ id: g.id, name: g.name, kind: 'system', count: g.rels.length, rels: g.rels });
  }
  for (const g of [...decades.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    out.push({ id: g.id, name: g.name, kind: 'system', count: g.rels.length, rels: g.rels });
  }
  return out;
}

function playlistNameError(name) {
  const t = String(name || '').trim();
  if (!t) return '歌单名不能空';
  if (!normText(t)) return '歌单名不能全是符号';
  if (t.length > 40) return '歌单名太长了（最多 40 个字）';
  return '';
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

export function createPlaylistsApi({ store, getSession, createSession, sendSessionExpired, adminKey = '' }) {
  // 每个曲库的扫描进度（只在内存里；扫完的元数据落 SQLite playlist_meta）
  const scans = new Map();   // libraryKey -> { state, done, total, error, lastAt, run }

  function sessionOf(req, res) {
    const sid = String(req.headers['x-dav-sid'] || '');
    const sess = sid ? getSession(sid) : null;
    if (!sess) { sendSessionExpired(res); return null; }
    return sess;
  }

  // 增量扫描：列出曲库当前文件（带文件+侧车的指纹），只重读指纹变了的歌；
  // 曲库里已经没有的文件从元数据缓存里删掉。并发 4，别把 NAS 打满。
  function startScan(sess, key) {
    const cur = scans.get(key) || { state: 'idle', done: 0, total: 0, error: '', lastAt: 0, run: null };
    if (cur.run) return cur;
    cur.state = 'scanning'; cur.error = ''; cur.done = 0; cur.total = 0;
    const run = (async () => {
      try {
        const entries = await davListEntries(sess);
        cur.total = entries.length;
        const old = new Map(store.playlistMetaAll(key).map((r) => [r.rel, r]));
        const present = new Set(entries.map((e) => e.rel));
        for (const rel of old.keys()) {
          if (!present.has(rel)) store.playlistMetaDelete(key, rel);
        }
        // 指纹不明（空串/只有竖线）也算「变了」：宁可多读一次，不拿旧标签糊弄
        const need = entries.filter((e) => {
          const r = old.get(e.rel);
          if (!r) return true;
          if (!e.fingerprint || e.fingerprint === '|' || e.fingerprint === '||') return true;
          return r.fingerprint !== e.fingerprint;
        });
        let idx = 0;
        const worker = async () => {
          for (;;) {
            const i = idx++;
            if (i >= need.length) return;
            const e = need[i];
            try {
              const meta = (await davReadTitle(sess, e.rel, 'artist')) || {};
              const title = String(meta.title || '').slice(0, 200);
              const artist = String(meta.artist || '').slice(0, 200);
              const year = yearOf(meta.year);
              store.playlistMetaUpsert(key, {
                rel: e.rel, title, artist, year,
                fingerprint: e.fingerprint || '', updatedAt: Date.now()
              });
            } catch {
              // 单首读失败：保留旧记录（如果有），下次扫描再试
              const prev = old.get(e.rel);
              if (!prev) {
                store.playlistMetaUpsert(key, {
                  rel: e.rel, title: '', artist: '', year: 0,
                  fingerprint: e.fingerprint || '', updatedAt: Date.now()
                });
              }
            }
            cur.done += 1;
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, Math.max(1, need.length)) }, () => worker()));
        cur.state = 'ready';
      } catch (err) {
        cur.state = 'error';
        cur.error = String(err?.message || err || '扫描曲库失败');
      }
      cur.lastAt = Date.now();
      cur.run = null;
    })();
    cur.run = run;
    scans.set(key, cur);
    return cur;
  }

  function scanInfo(key) {
    const s = scans.get(key);
    return {
      state: s ? s.state : 'idle',
      scanning: !!(s && s.run),
      done: s ? s.done : 0,
      total: s ? s.total : 0,
      error: s ? s.error : ''
    };
  }

  // 曲库元数据（rel → 行）与系统歌单
  function metaMapOf(key) {
    return new Map(store.playlistMetaAll(key).map((r) => [r.rel, r]));
  }

  function systemOf(key, metaMap) {
    const rows = metaMap ? [...metaMap.values()] : store.playlistMetaAll(key);
    return buildSystemPlaylists(rows);
  }

  function customOf(key) {
    return store.playlistAll(key).map((r) => ({
      id: r.id, name: r.name, kind: 'custom', creatorId: r.creatorId,
      count: store.playlistSongs(key, r.id).length
    }));
  }

  // 给房间建房用：解析歌单详情（不检查创建者；系统歌单任何人可用）
  function resolvePlaylist(sess, id) {
    if (!sess || !id) return null;
    const key = libraryKeyOf(sess);
    if (String(id).startsWith('sys:')) {
      const sys = systemOf(key).find((p) => p.id === id);
      if (!sys) return null;
      return { id: sys.id, name: sys.name, kind: 'system', rels: sys.rels.slice() };
    }
    const row = store.playlistGet(key, String(id));
    if (!row) return null;
    return { id: row.id, name: row.name, kind: 'custom', rels: store.playlistSongs(key, row.id).map((x) => x.rel) };
  }

  // 名字归一后不能与系统歌单或别的自定义歌单重名
  function nameTaken(key, name, exceptId = '') {
    const n = normText(name);
    if (systemOf(key).some((p) => normText(p.name) === n)) return true;
    return store.playlistAll(key).some((r) => r.id !== exceptId && r.nameNorm === n);
  }

  // 歌单详情：自定义/系统统一成 { id, name, kind, creatorId?, songs:[{rel,title,artist,year,missing}] }
  function detailOf(key, id) {
    const metaMap = metaMapOf(key);
    const resolved = resolvePlaylistByKey(key, id, metaMap);
    if (!resolved) return null;
    const row = resolved.row;
    const songs = resolved.rels.map((rel) => {
      const m = metaMap.get(rel);
      return {
        rel,
        title: m ? (m.title || '') : '',
        artist: m ? (m.artist || '') : '',
        year: m ? (m.year || 0) : 0,
        missing: !m
      };
    });
    return {
      id: resolved.id, name: resolved.name, kind: resolved.kind,
      ...(row ? { creatorId: row.creatorId } : {}),
      songs
    };
  }

  function resolvePlaylistByKey(key, id, metaMap = metaMapOf(key)) {
    if (String(id).startsWith('sys:')) {
      const sys = systemOf(key, metaMap).find((p) => p.id === id);
      return sys ? { id: sys.id, name: sys.name, kind: 'system', rels: sys.rels } : null;
    }
    const row = store.playlistGet(key, String(id));
    if (!row) return null;
    return { id: row.id, name: row.name, kind: 'custom', row, rels: store.playlistSongs(key, row.id).map((x) => x.rel) };
  }

  // 建房时房间建好之后把歌单从「所有成员」收窄到曲库里现存的歌 —— 缺失的歌跳过、一个不剩就 400
  function filterToLibrary(detail, files) {
    const set = new Set(files || []);
    return (detail?.rels || []).filter((rel) => set.has(rel));
  }

  async function readJsonBody(req) {
    try { return JSON.parse((await readBody(req)).toString('utf-8') || '{}') || {}; }
    catch { return null; }
  }

  function creatorCheck(row, body, res) {
    if (row.kind === 'system') {
      sendJson(res, 403, { ok: false, error: '系统歌单不能改' });
      return false;
    }
    const cid = String(body?.clientId || '');
    if (!cid || cid !== row.row.creatorId) {
      sendJson(res, 403, { ok: false, error: '只有创建者能改这个歌单' });
      return false;
    }
    return true;
  }

  async function handle(req, res, url) {
    const path = url.pathname.replace(/\/+$/, '') || '/api/playlists';
    const parts = path.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return s; } });
    // parts: ['api','playlists', ...rest]
    const rest = parts.slice(2);

    // 1) 建房页换一个 DAV 会话（环境变量曲库时不用页面给密码）
    if (rest[0] === 'connect' && !rest[1]) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只能用 POST' }), true;
      const body = (await readJsonBody(req)) || {};
      try {
        const s = await createSession(body.dav || undefined, { env: true });
        const sess = getSession(s.sid);
        sendJson(res, 200, { ok: true, sid: s.sid, libraryKey: libraryKeyOf(sess) });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: `连不上 WebDAV 曲库：${e?.message || e}` });
      }
      return true;
    }

    const sess = sessionOf(req, res);
    if (!sess) return true;
    const key = libraryKeyOf(sess);

    // 2) 曲库歌搜索（管理弹窗里加歌）
    if (rest[0] === 'songs' && !rest[1]) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只能用 GET' }), true;
      const q = normText(url.searchParams.get('q') || '');
      const all = store.playlistMetaAll(key);
      const hit = q
        ? all.filter((r) => normText(r.title).includes(q) || normText(r.artist).includes(q))
        : all;
      const songs = hit.slice(0, 200).map((r) => ({ rel: r.rel, title: r.title, artist: r.artist, year: r.year }));
      sendJson(res, 200, { ok: true, songs, scan: scanInfo(key) });
      return true;
    }

    // 3) 歌单列表（顺带触发/续跑增量扫描）
    if (!rest[0]) {
      if (req.method === 'GET') {
        let cur = scans.get(key);
        if (!cur) {
          cur = startScan(sess, key);
        } else if (!cur.run && Date.now() - (cur.lastAt || 0) > 60000) {
          cur = startScan(sess, key);
        }
        const metaMap = metaMapOf(key);
        const sys = systemOf(key, metaMap);
        // 下拉里的展示顺序：自定义 → 年代 → 歌手（ADR-0049）
        const sysOut = sys.map((p) => ({ id: p.id, name: p.name, kind: 'system', count: p.count }));
        const decades = sysOut.filter((p) => String(p.id).startsWith('sys:decade:'));
        const artists = sysOut.filter((p) => !String(p.id).startsWith('sys:decade:'));
        const playlists = [
          ...customOf(key),
          ...decades,
          ...artists
        ];
        sendJson(res, 200, { ok: true, adminEnabled: !!adminKey, libraryKey: key, playlists, scan: scanInfo(key) });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body) return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }), true;
        const name = String(body.name || '').trim();
        const err = playlistNameError(name);
        if (err) return sendJson(res, 400, { ok: false, error: err }), true;
        const cid = String(body.clientId || '').trim();
        if (!cid) return sendJson(res, 400, { ok: false, error: '缺少玩家身份' }), true;
        if (nameTaken(key, name)) return sendJson(res, 409, { ok: false, error: `已经有叫「${name}」的歌单了` }), true;
        const id = 'pl_' + randomBytes(8).toString('hex');
        try {
          store.playlistCreate({ libraryKey: key, id, name, nameNorm: normText(name), creatorId: cid });
        } catch {
          return sendJson(res, 409, { ok: false, error: `已经有叫「${name}」的歌单了` }), true;
        }
        sendJson(res, 200, { ok: true, playlist: { id, name, kind: 'custom', creatorId: cid, count: 0 } });
        return true;
      }
      return sendJson(res, 405, { ok: false, error: '只能用 GET / POST' }), true;
    }

    // 4) 手动重扫
    if (rest[0] === 'scan' && !rest[1]) {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只能用 POST' }), true;
      const cur = scans.get(key);
      if (cur?.run) { sendJson(res, 200, { ok: true, scan: scanInfo(key) }); return true; }
      startScan(sess, key);
      sendJson(res, 200, { ok: true, scan: scanInfo(key) });
      return true;
    }

    // 5) /api/playlists/:id[/op]
    const id = rest[0];
    const op = rest[1] || '';
    if (rest.length > 2) { sendJson(res, 404, { ok: false, error: '没有这个接口' }); return true; }

    if (!op) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只能用 GET' }), true;
      const d = detailOf(key, id);
      if (!d) return sendJson(res, 404, { ok: false, error: '歌单不存在' }), true;
      sendJson(res, 200, { ok: true, playlist: d, scan: scanInfo(key) });
      return true;
    }

    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只能用 POST' }), true;
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: '请求体不是 JSON' }), true;

    if (op === 'force-delete') {
      if (String(id).startsWith('sys:')) return sendJson(res, 403, { ok: false, error: '系统歌单不能删' }), true;
      if (!adminKey) return sendJson(res, 403, { ok: false, error: '服务器没配管理口令（PLAYLIST_ADMIN_KEY）' }), true;
      const given = String(body.adminKey || '');
      const a = Buffer.from(given), b = Buffer.from(String(adminKey));
      const ok = a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
      if (!ok) return sendJson(res, 403, { ok: false, error: '管理口令不对' }), true;
      if (!store.playlistGet(key, String(id))) return sendJson(res, 404, { ok: false, error: '歌单不存在' }), true;
      store.playlistDelete(key, String(id));
      sendJson(res, 200, { ok: true });
      return true;
    }

    const row = resolvePlaylistByKey(key, id);
    if (!row) return sendJson(res, 404, { ok: false, error: '歌单不存在' }), true;

    if (op === 'rename') {
      if (!creatorCheck(row, body, res)) return true;
      const name = String(body.name || '').trim();
      const err = playlistNameError(name);
      if (err) return sendJson(res, 400, { ok: false, error: err }), true;
      if (nameTaken(key, name, row.id)) return sendJson(res, 409, { ok: false, error: `已经有叫「${name}」的歌单了` }), true;
      try { store.playlistRename(key, row.id, name, normText(name)); }
      catch { return sendJson(res, 409, { ok: false, error: `已经有叫「${name}」的歌单了` }), true; }
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (op === 'add') {
      if (!creatorCheck(row, body, res)) return true;
      const meta = metaMapOf(key);
      const rels = (Array.isArray(body.rels) ? body.rels : [])
        .map((r) => String(r || ''))
        .filter((r) => r && !r.startsWith('/') && !r.split('/').includes('..') && meta.has(r));
      if (rels.length) store.playlistAdd(key, row.id, rels);
      store.playlistRename(key, row.id, row.name, normText(row.name));
      sendJson(res, 200, { ok: true, count: store.playlistSongs(key, row.id).length });
      return true;
    }

    if (op === 'remove') {
      if (!creatorCheck(row, body, res)) return true;
      const rels = (Array.isArray(body.rels) ? body.rels : []).map((r) => String(r || '')).filter(Boolean);
      if (rels.length) store.playlistRemove(key, row.id, rels);
      store.playlistRename(key, row.id, row.name, normText(row.name));
      sendJson(res, 200, { ok: true, count: store.playlistSongs(key, row.id).length });
      return true;
    }

    if (op === 'delete') {
      if (!creatorCheck(row, body, res)) return true;
      store.playlistDelete(key, row.id);
      sendJson(res, 200, { ok: true });
      return true;
    }

    sendJson(res, 404, { ok: false, error: '没有这个操作' });
    return true;
  }

  return { handle, resolvePlaylist, filterToLibrary, _buildSystemPlaylists: buildSystemPlaylists };
}
