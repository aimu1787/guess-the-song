// GTS-50：回收离线太久的座位、没人了的房间（ADR-0031）。
//
// 三个数字：
//   · 座位没人连着 30 分钟 ⇒ 座位连名字一起回收（名字还给别人用）
//   · 座位都回收了、房间空了 ⇒ 房间退回大厅（干净的大厅，等下一个拿链接来的人）
//   · 空房间再留 12 小时 ⇒ 整个房间删掉（内存 + 落盘 + 曲库会话）
//
// 时间是假出来的（同 test/room-corrections.test.mjs 的做法）：把全局 Date.now 替掉，
// 产品代码一行没动；推进时间靠 tick() —— 回收就在 tick 里跑。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';

const SEAT_GRACE_MS = 30 * 60 * 1000;
const ROOM_GRACE_MS = 12 * 3600 * 1000;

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

// —— 假落盘：记下删过哪些房间 ——
function fakeStore() {
  const deleted = [];
  return {
    deleted,
    saveRoom: () => {},
    roomsAll: () => [],
    deleteRoom: (id) => { deleted.push(id); },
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

// 建一个房（甲 = 这个浏览器的身份 c-a），返回房号与甲的座位 pid
async function roomOf(store, { name = '小明', clientId = 'c-a', practice = false } = {}) {
  const created = await call(store, 'POST', '/api/room', {
    name, mode: 'solo', clientId, soloDur: 3, totalSongs: 3, ...(practice ? { practice: true } : {}),
  });
  assert.equal(created.status, 200, '房应该建得起来');
  return { roomId: created.body.roomId, pid: created.body.pid, state: created.body.state };
}

// 那个标签页还开着 ⇒ 它的 SSE 连接还在（房里的 clients 是 pid → SSE 响应）
// 连接上的响应得会 write —— 广播（store.mjs 的 broadcast）就是往它身上写快照，
// 不会写就等于连接断了，回收器会把人当掉线的收走。
function connect(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  const res = mkRes();
  res.write = () => {};
  room.clients.set(pid, res);
  return res;
}

// 那个标签页关了 ⇒ 连接断了（座位上的 online 也跟着落下来）。
// 断线的时刻记在座位上（offlineSince）—— 真实场景是 SSE 的 close 回调记的，
// 这里直接摆上去，省得测试依赖一个假的 socket。
function offline(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  assert.ok(room.players.get(pid), '这个座位得在房里');
  room.players.get(pid).online = false;
  room.players.get(pid).offlineSince = Date.now();
  room.clients.delete(pid);
}

describe('GTS-50 · ADR-0031：离线太久的座位要收回来', () => {
  test('离线不到 30 分钟：座位还在、名字还占着', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS - 60_000);
    await store.tick();
    const room = store.rooms.get(roomId);
    assert.ok(room, '房间还在');
    assert.ok(room.players.get(pid), '还没到 30 分钟，座位不能被收走');
  });

  test('离线超过 30 分钟：座位被回收，名字还给别人了', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    const room = store.rooms.get(roomId);
    assert.ok(room, '房间还在（只是座位没了）');
    assert.equal(room.players.size, 0, '离线太久的座位该被收走');
    assert.equal(room.sides.solo.members.length, 0, '座位名单也要跟着清');
    // 名字还回去了 ⇒ 新人能用同一个名字进来
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-b' });
    assert.equal(joined.status, 200, '名字空出来了，别人就能用');
  });

  test('还连着的座位不会被回收', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    advance(ROOM_GRACE_MS);          // 12 小时过去了
    await store.tick();
    const room = store.rooms.get(roomId);
    assert.ok(room?.players.get(pid), '还连着的人不会被收走');
  });

  test('刷新一下页面不会被误伤（断开又连上，宽限重新算）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);      // 刷新 ⇒ 连接断了一下
    advance(20 * 60 * 1000);
    connect(store, roomId, pid);      // 刷新完了，连接回来了
    advance(20 * 60 * 1000);
    await store.tick();
    const room = store.rooms.get(roomId);
    assert.ok(room?.players.get(pid), '刷新页面不该把人收走');
  });

  test('掉线的人 30 分钟内回来：还是同一个座位、名字不变', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(10 * 60 * 1000);
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a', secret: store.rooms.get(roomId).players.get(pid).secret });
    assert.equal(back.status, 200, '自己的座位自己当然能回来');
    assert.equal(back.body.pid, pid, '还是原来那个座位');
    assert.equal(store.rooms.get(roomId).players.get(pid).name, '小明', '名字还是自己的');
  });

  test('座位被回收以后，那张座位的凭据就作废了', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    const secret = store.rooms.get(roomId).players.get(pid).secret;
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a', secret });
    assert.equal(back.status, 401, '座位没了，凭据就不能再用了');
    assert.match(back.body.error || '', /身份失效/, '要说清楚为什么进不来');
  });

  test('房里还有别人：只回收掉线那个座位，房间不动', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小红', clientId: 'c-b' });
    assert.equal(joined.status, 200);
    const pid2 = joined.body.pid;
    connect(store, roomId, pid2);
    offline(store, roomId, pid);       // 小明掉线了，小红还在
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    const room = store.rooms.get(roomId);
    assert.ok(room, '还有人呢，房间不能没');
    assert.equal(room.players.size, 1, '只剩小红一个');
    assert.ok(room.players.get(pid2), '在线的人没事');
  });
});

describe('GTS-50 · ADR-0031：没人了的房间', () => {
  test('座位都回收了：房间退回大厅（干净的大厅）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    const room = store.rooms.get(roomId);
    assert.ok(room, '房间还没到 12 小时，不该被删');
    assert.equal(room.phase, 'lobby', '退回大厅');
    assert.equal(room.players.size, 0, '一个座位都没有了');
    assert.deepEqual(room.score, { red: 0, blue: 0 }, '比分清零');
  });

  test('空房间退回大厅后：第一个进来的人当房主（不然没人能开这一局）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    assert.equal(store.rooms.get(roomId).ownerId, '', '人都走了，房里没有房主');
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小红', clientId: 'c-b' });
    assert.equal(joined.status, 200, '拿着旧链接来的人进得来');
    assert.equal(store.rooms.get(roomId).ownerId, joined.body.pid, '第一个进来的人就是新房主');
    assert.equal(joined.body.state.isOwner, true, '快照里也要看得出他是房主');
  });

  test('空房间还没到 12 小时：还在', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    advance(ROOM_GRACE_MS - 60_000);
    await store.tick();
    assert.ok(store.rooms.get(roomId), '还没到 12 小时');
  });

  test('空房间满 12 小时：整个房间删掉（内存 + 落盘）', async () => {
    const fake = fakeStore();
    const store = createRoomStore(fakeDav(), fake);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    connect(store, roomId, pid);
    offline(store, roomId, pid);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();
    assert.ok(store.rooms.get(roomId), '先退回大厅');
    advance(ROOM_GRACE_MS);
    await store.tick();
    assert.equal(store.rooms.get(roomId), undefined, '空房间满 12 小时就该删掉');
    assert.ok(fake.deleted.includes(roomId), '落盘里的记录也要删掉');
  });
});
