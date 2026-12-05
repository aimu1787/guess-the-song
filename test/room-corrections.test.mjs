// GTS-22：纠错面（ADR-0022）—— 报告进 SQLite，值进曲库的侧车。
//
// 缝：三条新路由（server/router.mjs）+ 纠错 API（server/corrections.mjs）+ 收件箱表（js/store.mjs）。
// 断言只钉四件事：
//   1) 房间客人报：得是这间房的人、得在副歌阶段、得是当前这一首（错一条都不收）；
//   2) 单机模式自己报：认曲库会话（没有会话就 410）；
//   3) 报告与「已纠过」的名单存在 SQLite 里，读列表要曲库主人的会话（客人读不到别人的报告）；
//   4) 处理：只改四个字段写回 <文件名>.json（打上 by:'manual'），其余原样保留。
//
// 假曲库：本机起一个 http 服务当 WebDAV（GET/PUT /music/<名字>.json），
//         曲库会话的 base 指向它 ⇒ 「写回侧车」这一步不打真网络。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { openStore } from '../js/store.mjs';
import { createRoomStore } from '../js/room.mjs';
import { createRouter } from '../server/router.mjs';
import { libraryKeyOfUrl } from '../server/corrections.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

// ---------- 假 WebDAV（一个 http 服务） ----------
let davServer = null;
let davBase = '';
const sidecars = new Map();      // 曲库里的 <文件名>.json（路径 → 对象）
const puts = [];                // 写回记录：{path, body}

before(async () => {
  davServer = createServer((req, res) => {
    const path = decodeURIComponent(req.url.split('?')[0]);
    if (req.method === 'GET' && path.endsWith('.json')) {
      const j = sidecars.get(path);
      if (!j) { res.writeHead(404).end('not found'); return; }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(j));
      return;
    }
    if (req.method === 'PUT' && path.endsWith('.json')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        let body = null;
        try { body = JSON.parse(text); } catch { body = null; }
        sidecars.set(path, body);
        puts.push({ path, body });
        res.writeHead(201).end('ok');
      });
      return;
    }
    res.writeHead(404).end('not found');
  });
  await new Promise((r) => davServer.listen(0, '127.0.0.1', r));
  davBase = `http://127.0.0.1:${davServer.address().port}`;
  for (const [sid, path] of Object.entries(sessionDefs)) {
    sessions.set(sid, { base: `${davBase}${path}`, user: 'u', pass: 'p' });
  }
});

after(() => { try { davServer?.close(); } catch { /* ignore */ } });

// ---------- 曲库会话 ----------
// 'room-sid' 与 'solo-sid' 指向同一个曲库（/music/）；'other-sid' 指向另一个（/other/）
// 地址得等假曲库起了才知道（模块顶层时端口还没定）⇒ 这里存函数，调用时才拼
const sessions = new Map();
const sessionDefs = {
  'room-sid': '/music/',
  'solo-sid': '/music/',
  'other-sid': '/other/',
};
const getSession = (sid) => sessions.get(String(sid || '')) || null;
const sendSessionExpired = (res) => {
  res.writeHead(410, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('session expired');
  return res;
};

// ---------- 假 HTTP ----------
function mkRes() {
  const out = { status: 0, body: null, text: '' };
  out.writeHead = (code) => { out.status = code; return out; };
  out.end = (text) => {
    if (text) {
      out.text = String(text);
      try { out.body = JSON.parse(out.text); } catch { out.body = null; }
    }
    return out;
  };
  return out;
}

// 凭据（ADR-0030）：服务端只认凭据认人 ⇒ 从房里那个座位上取一张
function secretOf(roomStore, roomId, pid) {
  return roomStore.rooms.get(roomId)?.players.get(pid)?.secret || '';
}

async function call(router, method, path, body, headers = {}) {
  const res = mkRes();
  const req = Readable.from([body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = headers;
  req.url = path;
  await router.handle(req, res);
  return res;
}

// ---------- 房间那一侧 ----------
function fakeDav() {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'room-sid' }),
    listFiles: async () => ['测试歌手 - 测试歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration: 200, order: 'artist' }),
  };
}

// 假时钟：把 Date.now 替掉，好让开场倒计时一次 tick 就到
const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };

function build() {
  const store = openStore(':memory:');
  const roomStore = createRoomStore(fakeDav(), store);
  const router = createRouter({
    version: 'test',
    davEnv: {},
    davEnvOn: true,
    createSession: async () => ({ sid: 'solo-sid' }),
    dropSession: () => {},
    getSession,
    sendSessionExpired,
    roomStore,
    root: new URL('../', import.meta.url).pathname,
    store,
  });
  return { store, roomStore, router };
}

describe('GTS-22 · 纠错面', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('曲库键只取路径部分：同一个曲库两种写法（nas / IP）算同一个', () => {
    assert.equal(libraryKeyOfUrl('http://nas.local/music/'), '/music/');
    assert.equal(libraryKeyOfUrl('http://192.168.1.10/music/'), '/music/');
    assert.equal(libraryKeyOfUrl('http://nas.local/music'), '/music/');
    assert.notEqual(libraryKeyOfUrl('http://nas.local/music/'), libraryKeyOfUrl('http://nas.local/other/'));
  });

  test('一项都没勾 ⇒ 不收（400「至少选一项」）', async () => {
    const { router } = build();
    const res = await call(router, 'POST', '/api/corrections', { roomId: 'r1', pid: 'p1', fields: {} });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, '至少选一项');
  });

  test('房间客人报：不是这间房的人 / 不在副歌阶段 / 不是这一首 ⇒ 都不收', async () => {
    const { router, roomStore } = build();
    const created = await call(router, 'POST', '/api/room', { name: '甲', mode: 'solo', soloDur: 3, totalSongs: 3 });
    const roomId = created.body.roomId;
    const pidA = created.body.pid;

    // 大厅阶段：还没有副歌 ⇒ 不收
    const lobby = await call(router, 'POST', '/api/corrections', {
      roomId, pid: pidA, songKey: roomStore.rooms.get(roomId).songKey, fields: { title: '错了' },
    }, { 'x-player-secret': secretOf(roomStore, roomId, pidA) });
    assert.equal(lobby.status, 409);
    assert.equal(lobby.body.error, '只有副歌阶段才能报错');

    // 不在这个房间里的人 ⇒ 不收
    const stranger = await call(router, 'POST', '/api/corrections', {
      roomId, pid: '没进过房的人', songKey: roomStore.rooms.get(roomId).songKey, fields: { title: '错了' },
    });
    assert.equal(stranger.status, 403);
    assert.equal(stranger.body.error, '你不在这个房间里');

    // 房间不存在
    const gone = await call(router, 'POST', '/api/corrections', {
      roomId: '没有这个房间', pid: pidA, fields: { title: '错了' },
    });
    assert.equal(gone.status, 404);
    assert.equal(gone.body.error, '房间不存在（可能服务重启了）');
  });

  test('房间客人报：副歌阶段、就是这一首 ⇒ 收进表里，房间里多一行日志（不带歌名）', async () => {
    const { router, roomStore, store } = build();
    const created = await call(router, 'POST', '/api/room', { name: '甲', mode: 'solo', soloDur: 3, totalSongs: 3 });
    const roomId = created.body.roomId;
    const pidA = created.body.pid;
    const joined = await call(router, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, { 'x-player-id': pidA });
    const pidB = joined.body.pid;
    const secA = secretOf(roomStore, roomId, pidA);
    const secB = joined.body.secret;

    await call(router, 'POST', `/api/room/${roomId}/ready`, { ready: true }, { 'x-player-secret': secB });
    advance(COUNTDOWN_MS + 10);
    await roomStore.tick();
    await call(router, 'POST', `/api/room/${roomId}/loaded`, {}, { 'x-player-secret': secA });
    await call(router, 'POST', `/api/room/${roomId}/loaded`, {}, { 'x-player-secret': secB });
    await roomStore.tick();
    await call(router, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, { 'x-player-secret': secA });
    await call(router, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, { 'x-player-secret': secB });
    const room = roomStore.rooms.get(roomId);
    assert.equal(room.phase, 'chorus', '该进副歌了');

    const before = room.log.length;
    const res = await call(router, 'POST', '/api/corrections', {
      roomId, pid: pidA, songKey: room.songKey, fields: { artist: '歌手是另一个人' },
    }, { 'x-player-secret': secA });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);

    // 表里有一行
    const rows = store.correctionsAll();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'online');
    assert.equal(rows[0].notes.artist, '歌手是另一个人');
    assert.equal(rows[0].status, 'pending');
    // 曲库键取的是路径部分（/music/）
    assert.equal(rows[0].libraryKey, '/music/');

    // 房间里多一行日志：带报的人与项数，不带歌名
    const line = room.log[room.log.length - 1];
    assert.match(line.text, /报了一条纠错（1 项）/);
    assert.ok(!line.text.includes('测试歌'), '日志里不该带歌名（那还是剧透）');

    // 不是这一首了 ⇒ 不收
    const stale = await call(router, 'POST', '/api/corrections', {
      roomId, pid: pidA, songKey: '别的歌的键', fields: { artist: '错了' },
    }, { 'x-player-secret': secA });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, '这一首已经换掉了');
  });

  test('单机模式自己报：要曲库会话，没会话 ⇒ 410', async () => {
    const { router, store } = build();
    const noSess = await call(router, 'POST', '/api/corrections', { rel: '一首歌.mp3', fields: { title: '错了' } });
    assert.equal(noSess.status, 410);

    const noRel = await call(router, 'POST', '/api/corrections', { fields: { title: '错了' } }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(noRel.status, 400);
    assert.equal(noRel.body.error, '没说要纠哪首歌');

    const badPath = await call(router, 'POST', '/api/corrections', { rel: '../别的/一首歌.mp3', fields: { title: '错了' } }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(badPath.status, 400);
    assert.equal(badPath.body.error, '路径不对');

    const ok = await call(router, 'POST', '/api/corrections', {
      rel: '一首歌.mp3', title: '测试歌', artist: '测试歌手', fields: { year: '年份是 2003' },
    }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(ok.status, 200);
    const rows = store.correctionsAll();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'solo');
    assert.equal(rows[0].rel, '一首歌.mp3');
  });

  test('列表要曲库主人的会话；别的曲库看不到这一份', async () => {
    const { router, store } = build();
    await call(router, 'POST', '/api/corrections', { rel: '一首歌.mp3', fields: { title: '错了' } }, { 'x-dav-sid': 'solo-sid' });

    const noSess = await call(router, 'GET', '/api/corrections');
    assert.equal(noSess.status, 410);

    const mine = await call(router, 'GET', '/api/corrections', undefined, { 'x-dav-sid': 'solo-sid' });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.rows.length, 1);

    const other = await call(router, 'GET', '/api/corrections', undefined, { 'x-dav-sid': 'other-sid' });
    assert.equal(other.status, 200);
    assert.equal(other.body.rows.length, 0, '别的曲库不该看到这一份报告');
  });

  test('处理：只改三个字段写回侧车（by:manual），其余原样保留；这行标成已处理', async () => {
    const { router, store } = build();
    sidecars.set('/music/一首歌.json', {
      title: '测试歌', artist: '测试歌手', album: '测试专辑', year: 2001, duration: 200,
      fromFile: false, order: 'artist', cover: '一首歌.jpg', at: 1, by: 'guess-the-song',
    });
    await call(router, 'POST', '/api/corrections', { rel: '一首歌.mp3', fields: { title: '错了' } }, { 'x-dav-sid': 'solo-sid' });

    // 不在列表里
    const unknown = await call(router, 'POST', '/api/corrections/apply', {
      rel: '没报过.mp3', title: 'x', artist: 'y', year: 2000,
    }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, '这条纠错不在列表里');

    // 年份填错
    const badYear = await call(router, 'POST', '/api/corrections/apply', {
      rel: '一首歌.mp3', title: '正确的歌名', artist: '正确的歌手', year: '两千零一年',
    }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(badYear.status, 400);
    assert.equal(badYear.body.error, '年份填四位（没填就留空）');

    const ok = await call(router, 'POST', '/api/corrections/apply', {
      rel: '一首歌.mp3', title: '正确的歌名', artist: '正确的歌手', year: 2003,
    }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(ok.status, 200);

    // 侧车被重写了：三个字段是新的，其余原样（时长不在纠错范围里，原样留着）
    const written = sidecars.get('/music/一首歌.json');
    assert.equal(written.title, '正确的歌名');
    assert.equal(written.artist, '正确的歌手');
    assert.equal(written.year, 2003);
    assert.equal(written.duration, 200, '时长不该被动（纠错不管时长）');
    assert.equal(written.album, '测试专辑', '专辑不该被动');
    assert.equal(written.cover, '一首歌.jpg', '封面不该被动');
    assert.equal(written.by, 'manual', '要打上 by:manual（别再被刮削盖掉）');
    assert.equal(written.fromFile, false, '主人填的值是真的，不能标成「拿文件名猜的」');

    // 表里：这行标成已处理 ⇒ 「重新刮削」要跳过它
    const row = store.correctionGet('/music/', '一首歌.mp3');
    assert.equal(row.status, 'applied');
    assert.ok(row.appliedAt > 0);
    assert.deepEqual([...store.correctionsAppliedRels('/music/')], ['一首歌.mp3']);
  });

  test('忽略：只把这条报告作废，不改侧车、不算「纠过」（这歌照样能被重新刮削）', async () => {
    const { router, store } = build();
    sidecars.set('/music/一首歌.json', {
      title: '测试歌', artist: '测试歌手', album: '测试专辑', year: 2001, duration: 200,
      fromFile: false, order: 'artist', cover: '一首歌.jpg', at: 1, by: 'guess-the-song',
    });
    await call(router, 'POST', '/api/corrections', { rel: '一首歌.mp3', fields: { title: '错了' } }, { 'x-dav-sid': 'solo-sid' });
    const putsBefore = puts.length;

    // 不在列表里
    const unknown = await call(router, 'POST', '/api/corrections/ignore', { rel: '没报过.mp3' }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, '这条纠错不在列表里');

    // 没曲库会话（不是主人）
    const noSess = await call(router, 'POST', '/api/corrections/ignore', { rel: '一首歌.mp3' });
    assert.equal(noSess.status, 410);

    const ok = await call(router, 'POST', '/api/corrections/ignore', { rel: '一首歌.mp3' }, { 'x-dav-sid': 'solo-sid' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.row.status, 'ignored');

    // 侧车一个字节都没动（忽略不是改值）
    assert.equal(puts.length, putsBefore, '忽略不改曲库里的值');
    assert.equal(sidecars.get('/music/一首歌.json').by, 'guess-the-song');

    // 没改过值 ⇒ 不算「纠过」⇒ 重新刮削照样能刮它
    const row = store.correctionGet('/music/', '一首歌.mp3');
    assert.equal(row.status, 'ignored');
    assert.equal(row.appliedAt, 0);
    assert.deepEqual([...store.correctionsAppliedRels('/music/')], []);
  });
});
