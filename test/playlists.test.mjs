// 歌单（ADR-0049）：扫描生成系统歌单、自定义歌单 CRUD / 权限 / 管理口令、建房按歌单快照抽歌池。
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { openStore } from '../js/store.mjs';
import { createRoomStore } from '../js/room.mjs';
import { createRouter } from '../server/router.mjs';
import { createPlaylistsApi, splitArtists, buildSystemPlaylists } from '../server/playlists.mjs';

const FILES = [
  { rel: '周杰伦 - 歌一.mp3', side: { title: '歌一', artist: '周杰伦 & 方文山', year: 2008 } },
  { rel: '周杰伦 - 歌二.mp3', side: { title: '歌二', artist: '周杰伦', year: 1985 } },
  { rel: '王菲 - 歌三.mp3', side: { title: '歌三', artist: '王菲 / 方文山', year: 0 } }
];
const sideByRel = new Map(FILES.map((f) => [f.rel, f.side]));
let davServer = null;
let davBase = '';

before(async () => {
  davServer = createServer((req, res) => {
    const path = decodeURIComponent(req.url.split('?')[0]);
    if (req.method === 'PROPFIND') {
      const root = '/music/';
      const rows = [];
      const add = (rel) => {
        const enc = rel.split('/').map(encodeURIComponent).join('/');
        rows.push(`<D:response><D:href>${root}${enc}</D:href><D:propstat><D:prop><D:resourcetype/><D:getcontentlength>123</D:getcontentlength><D:getlastmodified>Mon, 01 Jan 2024 00:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
      };
      for (const f of FILES) {
        add(f.rel);
        add(f.rel.replace(/\.[^.]+$/, '.json'));
      }
      res.writeHead(207, { 'content-type': 'application/xml; charset=utf-8' });
      res.end(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${rows.join('')}</D:multistatus>`);
      return;
    }
    if (req.method === 'GET' && path.startsWith('/music/') && path.endsWith('.json')) {
      const rel = path.slice('/music/'.length).replace(/\.json$/, '');
      const side = [...sideByRel.entries()].find(([r]) => r.replace(/\.[^.]+$/, '') === rel)?.[1];
      if (!side) { res.writeHead(404).end('not found'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...side, by: 'manual' }));
      return;
    }
    res.writeHead(404).end('not found');
  });
  await new Promise((r) => davServer.listen(0, '127.0.0.1', r));
  davBase = `http://127.0.0.1:${davServer.address().port}`;
});

after(() => { try { davServer?.close(); } catch { /* ignore */ } });

const sessions = new Map();
const getSession = (sid) => sessions.get(String(sid || '')) || null;
const sendSessionExpired = (res) => { res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' }).end('session expired'); return res; };

function mkRes() {
  const out = { status: 0, body: null, text: '' };
  out.writeHead = (code) => { out.status = code; return out; };
  out.end = (text) => { if (text) { out.text = String(text); try { out.body = JSON.parse(out.text); } catch { out.body = null; } } return out; };
  return out;
}
async function call(router, method, path, body, headers = {}) {
  const res = mkRes();
  const req = Readable.from([body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))]);
  req.method = method; req.headers = headers; req.url = path;
  await router.handle(req, res);
  return res;
}

function setup(adminKey = 'open-sesame') {
  sessions.set('sid-1', { base: `${davBase}/music/`, user: 'u', pass: 'p' });
  const store = openStore(':memory:');
  const playlists = createPlaylistsApi({
    store, getSession, createSession: async () => ({ sid: 'sid-1' }), sendSessionExpired, adminKey
  });
  const fakeDav = {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-1' }),
    listFiles: async () => FILES.map((f) => f.rel),
    readTitle: async (rel) => ({ title: sideByRel.get(rel)?.title || '', artist: sideByRel.get(rel)?.artist || '', duration: 200, order: 'artist' })
  };
  const roomStore = createRoomStore(fakeDav, store, {
    resolvePlaylist: (sid, id) => playlists.resolvePlaylist(getSession(sid), id)
  });
  const router = createRouter({
    version: 'test', davEnv: {}, davEnvOn: true,
    createSession: async () => ({ sid: 'sid-1' }), dropSession: () => {}, getSession, sendSessionExpired,
    roomStore, root: new URL('../', import.meta.url).pathname, store,
    playlists, adminKey
  });
  return { store, playlists, roomStore, router };
}

async function scanReady(router) {
  for (let i = 0; i < 60; i++) {
    const r = await call(router, 'GET', '/api/playlists', undefined, { 'x-dav-sid': 'sid-1' });
    assert.equal(r.status, 200);
    if (r.body.scan && r.body.scan.state === 'ready') return r.body;
    await new Promise((res) => setTimeout(res, 30));
  }
  throw new Error('scan did not finish');
}

describe('歌单 · 纯函数与存储', () => {
  test('多歌手按分隔符拆开，每位歌手各一本歌单，同一首歌都进；年代按十年档，没有年份的不进', () => {
    assert.deepEqual(splitArtists('周杰伦 & 方文山'), ['周杰伦', '方文山']);
    assert.deepEqual(splitArtists('A feat. B / C'), ['A', 'B', 'C']);
    assert.deepEqual(splitArtists('A;B；C'), ['A', 'B', 'C']);
    const rows = [
      { rel: 'a.mp3', artist: '周杰伦 & 方文山', year: 2008 },
      { rel: 'b.mp3', artist: '周杰伦', year: 1985 },
      { rel: 'c.mp3', artist: '王菲 / 方文山', year: 0 }
    ];
    const list = buildSystemPlaylists(rows);
    const byName = Object.fromEntries(list.map((p) => [p.name, p.rels]));
    assert.deepEqual(byName['周杰伦 的歌'], ['a.mp3', 'b.mp3']);
    assert.deepEqual(byName['方文山 的歌'], ['a.mp3', 'c.mp3']);
    assert.deepEqual(byName['王菲 的歌'], ['c.mp3']);
    assert.deepEqual(byName['1980 年代的歌'], ['b.mp3']);
    assert.deepEqual(byName['2000 年代的歌'], ['a.mp3']);
  });

  test('歌单表 CRUD 与会话隔离', () => {
    const store = openStore(':memory:');
    store.playlistCreate({ libraryKey: '/m/', id: 'p1', name: '我的', nameNorm: '我的', creatorId: 'c1' });
    assert.equal(store.playlistAll('/m/').length, 1);
    assert.equal(store.playlistAll('/other/').length, 0);
    store.playlistAdd('/m/', 'p1', ['a.mp3', 'b.mp3']);
    store.playlistAdd('/m/', 'p1', ['a.mp3']);
    assert.deepEqual(store.playlistSongs('/m/', 'p1').map((x) => x.rel), ['a.mp3', 'b.mp3']);
    store.playlistRemove('/m/', 'p1', ['a.mp3']);
    assert.deepEqual(store.playlistSongs('/m/', 'p1').map((x) => x.rel), ['b.mp3']);
    store.playlistDelete('/m/', 'p1');
    assert.equal(store.playlistAll('/m/').length, 0);
    assert.equal(store.playlistSongs('/m/', 'p1').length, 0);
  });
});

describe('歌单 API 与建房快照', () => {
  test('扫描生成系统歌单，搜索只认歌名或歌手归一化子串', async () => {
    const { router } = setup();
    const data = await scanReady(router);
    const names = data.playlists.filter((p) => p.kind === 'system').map((p) => p.name);
    assert.ok(names.includes('周杰伦 的歌'));
    assert.ok(names.includes('1980 年代的歌'));
    assert.equal(data.libraryKey, '/music/');

    const s = await call(router, 'GET', `/api/playlists/songs?q=${encodeURIComponent('歌二')}`, undefined, { 'x-dav-sid': 'sid-1' });
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.songs.map((x) => x.rel), ['周杰伦 - 歌二.mp3']);
    const s2 = await call(router, 'GET', `/api/playlists/songs?q=${encodeURIComponent('王菲')}`, undefined, { 'x-dav-sid': 'sid-1' });
    assert.ok(s2.body.songs.some((x) => x.rel === '王菲 - 歌三.mp3'));
  });

  test('自定义歌单：创建、重名拒绝、只有创建者可改删、系统歌单只读、管理口令强制删除', async () => {
    const { router } = setup('open-sesame');
    await scanReady(router);
    const h = { 'x-dav-sid': 'sid-1' };
    const created = await call(router, 'POST', '/api/playlists', { name: '上班路上', clientId: 'c1' }, h);
    assert.equal(created.status, 200);
    const pl = created.body.playlist;
    assert.equal(pl.name, '上班路上');

    const dup = await call(router, 'POST', '/api/playlists', { name: '上班路上', clientId: 'c2' }, h);
    assert.equal(dup.status, 409);

    const sysList = (await call(router, 'GET', '/api/playlists', undefined, h)).body.playlists.find((p) => p.kind === 'system');
    const sysDup = await call(router, 'POST', '/api/playlists', { name: sysList.name, clientId: 'c2' }, h);
    assert.equal(sysDup.status, 409);

    const add = await call(router, 'POST', `/api/playlists/${pl.id}/add`, { rels: [FILES[0].rel], clientId: 'c1' }, h);
    assert.equal(add.status, 200);
    const detail = await call(router, 'GET', `/api/playlists/${pl.id}`, undefined, h);
    assert.equal(detail.body.playlist.songs.length, 1);
    assert.equal(detail.body.playlist.songs[0].title, '歌一');

    // 别人（不是创建者）不能改名 / 移出 / 删除
    assert.equal((await call(router, 'POST', `/api/playlists/${pl.id}/rename`, { name: '改', clientId: 'c2' }, h)).status, 403);
    assert.equal((await call(router, 'POST', `/api/playlists/${pl.id}/remove`, { rels: [FILES[0].rel], clientId: 'c2' }, h)).status, 403);
    assert.equal((await call(router, 'POST', `/api/playlists/${pl.id}/delete`, { clientId: 'c2' }, h)).status, 403);

    // 系统歌单不可改删
    assert.equal((await call(router, 'POST', `/api/playlists/${encodeURIComponent(sysList.id)}/rename`, { name: 'x', clientId: 'c1' }, h)).status, 403);
    assert.equal((await call(router, 'POST', `/api/playlists/${encodeURIComponent(sysList.id)}/delete`, { clientId: 'c1' }, h)).status, 403);

    // 管理口令：错的不行，对的能强制删别人的歌单
    assert.equal((await call(router, 'POST', `/api/playlists/${pl.id}/force-delete`, { adminKey: 'wrong' }, h)).status, 403);
    assert.equal((await call(router, 'POST', `/api/playlists/${pl.id}/force-delete`, { adminKey: 'open-sesame' }, h)).status, 200);
    assert.equal((await call(router, 'GET', `/api/playlists/${pl.id}`, undefined, h)).status, 404);
  });

  test('建房：歌单成员快照成抽歌池并带 playlistName；不存在或交集为空拒绝且不回落整库', async () => {
    const { router, roomStore } = setup();
    await scanReady(router);
    const h = { 'x-dav-sid': 'sid-1' };
    const created = await call(router, 'POST', '/api/playlists', { name: '两首', clientId: 'c1' }, h);
    const pl = created.body.playlist;
    await call(router, 'POST', `/api/playlists/${pl.id}/add`, { rels: [FILES[0].rel, FILES[1].rel], clientId: 'c1' }, h);
    // 曲库里不存在的 rel 不参与曲库交集
    await call(router, 'POST', `/api/playlists/${pl.id}/add`, { rels: ['不在曲库.mp3'], clientId: 'c1' }, h);

    const r = await call(router, 'POST', '/api/room', { name: '甲', mode: 'solo', soloDur: 3, totalSongs: 1, playlistId: pl.id });
    assert.equal(r.status, 200);
    assert.equal(r.body.state.playlistName, '两首');
    assert.equal(r.body.state.playlistCount, 2);
    const room = roomStore.rooms.get(r.body.roomId);
    assert.deepEqual(room.library.slice().sort(), [FILES[0].rel, FILES[1].rel].sort());

    // 全部歌曲：也带歌单名（空串）与整个曲库的歌数
    const all = await call(router, 'POST', '/api/room', { name: '全', mode: 'solo', soloDur: 3, totalSongs: 1 });
    assert.equal(all.status, 200);
    assert.equal(all.body.state.playlistName, '');
    assert.equal(all.body.state.playlistCount, FILES.length);

    const missing = await call(router, 'POST', '/api/room', { name: '乙', mode: 'solo', soloDur: 3, totalSongs: 1, playlistId: 'pl_nope' });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, '歌单不存在');

    const empty = await call(router, 'POST', '/api/playlists', { name: '空', clientId: 'c1' }, h);
    const emptyRoom = await call(router, 'POST', '/api/room', { name: '丙', mode: 'solo', soloDur: 3, totalSongs: 1, playlistId: empty.body.playlist.id });
    assert.equal(emptyRoom.status, 400);
    assert.equal(emptyRoom.body.error, '这个歌单里没有能播的歌');
  });
});
