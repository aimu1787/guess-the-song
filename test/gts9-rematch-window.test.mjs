// GTS-9：结算页的表态窗口 —— 不等别人表态也能重开一局（ADR-0035）。
//
// 这份测试盯三件事：
//   ① 别人选了「再来一局」⇒ 结算时离线的人被移出房间（GTS-9 报的第一个问题）；
//   ② 别人选了「离开房间」⇒ 房里的人看得见（GTS-9 报的第二个问题：大厅名单不更新）；
//   ③ 30 秒窗口到点 ⇒ 没表态的人自动离开，房间复位回大厅等着。
//
// 顺带盯住「起跑那一刻才移人」：本局玩家都按了准备 ⇒ 没表态的人被移出 ⇒
// 起跑条件按**移出之后**的房间判（人不够就留在大厅等人，别把人踢了又说不出为什么）。
//
// 时间是假出来的（跟 test/gts50-reap.test.mjs 一样）：把全局 Date.now 替掉，
// 推进时间靠 tick() —— 表态窗口到点就是在 tick 里收的。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { REMATCH_WINDOW_MS } from '../js/room-protocol.mjs';

let fakeNow = 1_700_000_000_000;
const realNow = Date.now;
before(() => { Date.now = () => fakeNow; });
after(() => { Date.now = realNow; });

function advance(ms) { fakeNow += ms; }

// —— 假 WebDAV：只提供房间流程用到的那几个方法 ——
function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    dropSession: () => {},
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration, durationEstimated: false, order: 'artist' }),
  };
}

// —— 假落盘 ——
function fakeStore() {
  return {
    saveRoom: () => {},
    roomsAll: () => [],
    deleteRoom: () => {},
    purgeOlderThan: () => {},
  };
}

// —— 假 HTTP 收发：只抓状态码与 JSON 体 ——
function mkRes() {
  const out = { status: 0, body: null };
  out.writeHead = (code) => { out.status = code; };
  out.end = (text) => { out.body = text ? JSON.parse(text) : null; };
  return out;
}

async function call(store, method, path, body, pid = '') {
  const res = mkRes();
  const headers = {};
  if (pid) {
    headers['x-player-id'] = pid;
    const roomId = (/\/api\/room\/([^/]+)/).exec(path)?.[1];
    const seat = roomId && store.rooms.get(roomId)?.players.get(pid);
    if (seat?.secret) headers['x-player-secret'] = seat.secret;
  }
  const req = { method, headers };
  await store.handle(req, res, new URL(`http://test${path}`), body);
  return res;
}

// 建一个房（甲 = 第一个进房的人），返回房号与座位 pid
async function roomOf(store, { name = '小明', clientId = 'c-a' } = {}) {
  const created = await call(store, 'POST', '/api/room', { name, mode: 'solo', clientId, soloDur: 3, totalSongs: 3 });
  assert.equal(created.status, 200, '房应该建得起来');
  return { roomId: created.body.roomId, pid: created.body.pid };
}

// 乙进同一个房间
async function joinB(store, roomId, { name = '小红' } = {}) {
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name, clientId: 'c-b' });
  assert.equal(joined.status, 200, '乙应该进得来');
  return joined.body.pid;
}

// 那个标签页还开着 ⇒ 它的 SSE 连接还在；把写进这条连接的内容记下来（广播就是往它身上写快照）
function connect(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  const res = mkRes();
  const frames = [];
  res.write = (chunk) => { frames.push(chunk); };
  room.clients.set(pid, res);
  return { res, frames };
}

// 那个标签页关了 ⇒ 连接断了，人还坐在房里（结算时离线的那种人）
function offline(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  assert.ok(room.players.get(pid), '这个座位得在房里');
  room.players.get(pid).online = false;
  room.players.get(pid).offlineSince = Date.now();
  room.clients.delete(pid);
}

// 把房间摆到「结算浮层盖着、表态窗口开着」的状态
// （正常流程是最后一首唱完、副歌循环、3 秒后弹结算；这里直接摆，省得跑完整一局）
function enterSettle(store, roomId) {
  const room = store.rooms.get(roomId);
  room.phase = 'done';
  room.settled = true;
  room.rematchDeadline = Date.now() + REMATCH_WINDOW_MS;
  return room;
}

// 从 SSE 写出去的内容里取最后一份快照
function lastSnapshot(frames) {
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const m = /data: (\{.*\})/.exec(frames[i] || '');
    if (m) { try { return JSON.parse(m[1]); } catch { /* 忽略半条消息 */ } }
  }
  return null;
}

describe('GTS-9 · ADR-0035：结算页的表态窗口', () => {
  test('别人选了「再来一局」⇒ 结算时离线的人被移出房间', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    offline(store, roomId, b);        // 乙在结算那一刻掉线了
    enterSettle(store, roomId);

    const r = await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    assert.equal(r.status, 200);

    const room = store.rooms.get(roomId);
    assert.ok(room.players.get(a), '甲还在房里');
    assert.ok(!room.players.get(b), '离线的人被移出房间了（他没法表态，也没法参加下一局）');
    assert.ok(!room.sides.solo.members.includes(b), '座位名单也要跟着清');
    assert.match(room.log.map((x) => x.text || x).join('\n'), /不在线，被移出房间/, '日志要说清楚为什么');
  });

  test('别人选了「离开房间」⇒ 房里的人立刻看见新名单', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    const connB = connect(store, roomId, b);
    enterSettle(store, roomId);
    const before = connB.frames.length;

    const r = await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'quit' }, a);
    assert.equal(r.status, 200);
    assert.equal(r.body.left, true, '甲是自己走的');

    assert.ok(connB.frames.length > before, '乙那条连接上要收到新快照（不然大厅里还看着旧名单）');
    const snap = lastSnapshot(connB.frames);
    assert.ok(snap, '快照得能解析');
    const names = snap.sides.solo.members.map((m) => m.name);
    assert.deepEqual(names, ['小红'], '名单里只剩乙了');
    assert.ok(!store.rooms.get(roomId).players.get(a), '甲确实被移出房间了');
  });

  test('30 秒窗口到点 ⇒ 没表态的人自动离开，房间复位回大厅', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    advance(REMATCH_WINDOW_MS + 1000);
    await store.tick();

    const room = store.rooms.get(roomId);
    assert.ok(room.players.get(a), '表了态的人还在房里');
    assert.ok(!room.players.get(b), '没表态的人自动离开了');
    assert.equal(room.phase, 'lobby', '房间复位回大厅，等人再准备');
    assert.equal(room.rematchDeadline, 0, '窗口关了');
    assert.match(room.log.map((x) => x.text || x).join('\n'), /秒没选，自动离开了房间/, '日志要说清楚为什么');
  });

  test('本局玩家都按了准备 ⇒ 没表态的人被移出，房间起跑', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, b);

    // 甲先按：乙还没按 ⇒ 等本局的人
    const waiting = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, a);
    assert.equal(waiting.status, 200);
    assert.ok(waiting.body.waiting, '本局的人没都准备好，要等着');
    assert.equal(store.rooms.get(roomId).phase, 'done', '还没起跑，房间还在结算阶段');

    // 乙也按 ⇒ 本局的人都准备好了 ⇒ 移人 + 复位 + 起跑
    const go = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, b);
    assert.equal(go.status, 200);
    const room = store.rooms.get(roomId);
    assert.equal(room.rematchDeadline, 0, '窗口关了');
    assert.notEqual(room.phase, 'done', '已经起跑了（不再是结算阶段）');
    assert.equal(room.songIndex, 0, '新的一局从第一首开始');
  });

  test('只有一个人参加下一局 ⇒ 起不来，留在大厅等人（不硬开）', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    // 乙没表态 ⇒ 甲按准备时，乙被移出房间；剩一个人 ⇒ 单排起不来
    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, a);
    assert.equal(r.status, 200);
    assert.ok(r.body.waiting, '人不够，要说清楚在等什么');
    const room = store.rooms.get(roomId);
    assert.equal(room.phase, 'lobby', '留在大厅等人');
    assert.ok(!room.players.get(b), '没表态的人已经被移出');
    assert.ok(room.players.get(a), '参加下一局的人还在');
  });

  test('没表态的人不能替别人按准备（他不在下一局里）', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, b);
    assert.equal(r.status, 400, '没表态的人不参加这一局');
    assert.match(r.body.error || '', /不在里面/, '要说清楚为什么');
  });
});
