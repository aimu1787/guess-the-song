// GTS-9 报的两个毛病的回归测试（ADR-0035 的实现落点里说的「顺带修的两个毛病」）。
//
// ① 结算时离线的人没被移出房间：
//    旧口径有两处漏 ——
//      · 「只有第一个人表态才清一次离线的人」⇒ 后面表态的人不触发；离线的人自己
//        表过态的话，`againIds` 里带着他，那个条件永远不成立；
//      · 「在线」的判据用的是座位上的 online 标记 ⇒ 只进房没连事件流的座位
//        会被当成在线，一直占着「本局玩家」的名额，这一轮永远等不齐。
//    新口径（ADR-0031 的活连接口径）：谁表态都清一次离线的人；在线 = 有活的 SSE 连接。
//
// ② 别人离开后大厅里的名单不更新：
//    走掉的人不再算「表态过」—— 他占着「本局玩家」的名份，大厅里的
//    「已表态 N/M」也会把他算进 N 里，两边对不上。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { REMATCH_WINDOW_MS } from '../js/room-protocol.mjs';

let fakeNow = 1_700_000_000_000;
const realNow = Date.now;
before(() => { Date.now = () => fakeNow; });
after(() => { Date.now = realNow; });

function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    dropSession: () => {},
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration, durationEstimated: false, order: 'artist' }),
  };
}

function fakeStore() {
  return {
    saveRoom: () => {},
    roomsAll: () => [],
    deleteRoom: () => {},
    purgeOlderThan: () => {},
  };
}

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

async function roomOf(store, { name = '小明', clientId = 'c-a' } = {}) {
  const created = await call(store, 'POST', '/api/room', { name, mode: 'solo', clientId, soloDur: 3, totalSongs: 3 });
  assert.equal(created.status, 200, '房应该建得起来');
  return { roomId: created.body.roomId, pid: created.body.pid };
}

async function joinB(store, roomId, { name = '小红' } = {}) {
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name, clientId: 'c-b' });
  assert.equal(joined.status, 200, '乙应该进得来');
  return joined.body.pid;
}

// 那个标签页还开着 ⇒ SSE 连接还在
function connect(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  const res = mkRes();
  const frames = [];
  res.write = (chunk) => { frames.push(chunk); };
  room.clients.set(pid, res);
  return { res, frames };
}

// 那个标签页关了 ⇒ 连接断了，人还坐在房里
function offline(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  assert.ok(room.players.get(pid), '这个座位得在房里');
  room.players.get(pid).online = false;
  room.players.get(pid).offlineSince = Date.now();
  room.clients.delete(pid);
}

function enterSettle(store, roomId) {
  const room = store.rooms.get(roomId);
  room.phase = 'done';
  room.settled = true;
  room.rematchDeadline = Date.now() + REMATCH_WINDOW_MS;
  return room;
}

function lastSnapshot(frames) {
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const m = /data: (\{.*\})/.exec(frames[i] || '');
    if (m) { try { return JSON.parse(m[1]); } catch { /* 忽略半条消息 */ } }
  }
  return null;
}

describe('GTS-9 · 结算时离线的人要移出房间', () => {
  test('离线的人自己也表过态 ⇒ 别人表态时照样把他移出（旧口径会漏）', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    // 乙先表态（他这时还在线）
    const first = await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, b);
    assert.equal(first.status, 200);
    // 然后乙掉线了 —— 旧口径下 `againIds` 里带着他，「只有第一个人表态才清」的条件永远不成立
    offline(store, roomId, b);

    const second = await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    assert.equal(second.status, 200);

    const room = store.rooms.get(roomId);
    assert.ok(!room.players.get(b), '离线的人被移出房间了');
    assert.ok(!room.sides.solo.members.includes(b), '座位名单也要跟着清');
    assert.ok(!room.rematch.has(b), '他不再算「表态过」（否则一直占着本局玩家的名额）');
  });

  test('「在线」按活连接算：只进房没连事件流的座位也要移出', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);      // 乙进来了，但他的事件流一直没连上
    connect(store, roomId, a);
    enterSettle(store, roomId);
    // 座位上的 online 标记还是「在线」（进房时先摆着的）⇒ 旧口径会以为他人还在
    assert.equal(store.rooms.get(roomId).players.get(b).online, true);

    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);

    const room = store.rooms.get(roomId);
    assert.ok(!room.players.get(b), '没连上事件流的人被移出房间了');
    assert.match(room.log.map((x) => x.text || x).join('\n'), /不在线，被移出房间/);
  });

  test('本局玩家中途掉线 ⇒ 不会把这一轮卡死（不用等他准备）', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, b);
    offline(store, roomId, b);        // 乙表完态就掉线了

    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, a);
    assert.equal(r.status, 200);
    assert.ok(!/等本局的人都准备好/.test(r.body.waiting || ''), '不能干等掉线的那个人');
    const room = store.rooms.get(roomId);
    assert.ok(!room.players.get(b), '掉线的人被移出房间了');
    assert.equal(room.phase, 'lobby', '人不够就留在大厅等人（不硬开）');
    assert.match(r.body.waiting || '', /等别人进来|只有你一个人/, '要说清楚在等什么');
  });
});

describe('GTS-9 · 走掉的人不再算表态（大厅里的名单与人数要对得上）', () => {
  test('别人离开房间 ⇒ 大厅里的人看见新名单，人数也重新算', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    const connA = connect(store, roomId, a);
    connect(store, roomId, b);
    enterSettle(store, roomId);

    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, b);

    // 乙从顶栏「离开房间」走了
    const gone = await call(store, 'POST', `/api/room/${roomId}/leave`, {}, b);
    assert.equal(gone.status, 200);

    const snap = lastSnapshot(connA.frames);
    assert.ok(snap, '甲那条连接上要收到新快照');
    assert.deepEqual(snap.sides.solo.members.map((m) => m.name), ['小明'], '名单里只剩甲了');
    assert.equal(snap.rematch.again, 1, '走掉的人不再算「表态过」');
    assert.equal(snap.rematch.total, 1, '分母是房间里的人数');
    assert.equal(snap.rematch.waiting, 0, '没有待表态的人了');
  });

  test('结算页选「离开房间」⇒ 房里的人立刻看见新名单', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    connect(store, roomId, a);
    const connB = connect(store, roomId, b);
    enterSettle(store, roomId);

    const r = await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'quit' }, a);
    assert.equal(r.status, 200);
    assert.equal(r.body.left, true, '甲是自己走的');

    const snap = lastSnapshot(connB.frames);
    assert.ok(snap, '乙那条连接上要收到新快照（不然大厅里还看着旧名单）');
    assert.deepEqual(snap.sides.solo.members.map((m) => m.name), ['小红'], '名单里只剩乙了');
    assert.ok(!store.rooms.get(roomId).players.get(a), '甲确实被移出房间了');
  });

  test('被移出的人得收到「你被移出房间了」那一帧（不然他不知道自己被移了）', async () => {
    const store = createRoomStore(fakeDav(), fakeStore());
    const { roomId, pid: a } = await roomOf(store);
    const b = await joinB(store, roomId);
    const connA = connect(store, roomId, a);
    const connB = connect(store, roomId, b);
    enterSettle(store, roomId);

    // 甲表态参加下一局，乙没表态（还在线）
    await call(store, 'POST', `/api/room/${roomId}/rematch`, { choice: 'again' }, a);
    // 本局玩家都准备好了 ⇒ 起跑那一刻把没表态的人移出房间
    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, a);
    assert.equal(r.status, 200);

    const leftFrame = connB.frames.find((f) => /event: left/.test(f || ''));
    assert.ok(leftFrame, '被移出的人那条连接上要递一帧「left」');
    assert.match(leftFrame, /"reason":"moved"/, '理由写清楚：被别人请出去了');
    assert.ok(!store.rooms.get(roomId).players.get(b), '乙确实被移出房间了');

    const snap = lastSnapshot(connA.frames);
    assert.deepEqual(snap.sides.solo.members.map((m) => m.name), ['小明'], '甲那边看到的名单里只剩自己了');
  });
});
