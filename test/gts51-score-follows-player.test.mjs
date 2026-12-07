// GTS-51：分跟着人走，离场的人留在榜上（ADR-0032）。
//
// 缝：
//   ① 离场（主动离开 / 掉线太久被回收）：分不丢，榜上留着，标「已离场」；
//   ② 同一个浏览器再进同一个房间：分回来，队也回来；
//   ③ 换个身份进来：那是新人，0 分；
//   ④ 队伍总分不动（他替队挣的分没收走）；
//   ⑤ 开新一局：榜上的一切清零；
//   ⑥ 落盘：已离场的人留下的分进得了房间记录，恢复得回来。
//
// 假时钟：同 test/gts50-reap.test.mjs —— 把 Date.now 替掉，好让「30 分钟后」
// 「倒计时数完」这些瞬间一次 tick 就到。产品代码一行没动。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';
import { openStore } from '../js/store.mjs';

const SEAT_GRACE_MS = 30 * 60 * 1000;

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

// —— 假 HTTP 收发：只抓状态码与 JSON 体 ——
function mkRes() {
  const out = { status: 0, body: null };
  out.writeHead = (code) => { out.status = code; };
  out.end = (text) => { out.body = text ? JSON.parse(text) : null; };
  return out;
}

// 凭据（ADR-0030）：服务端只认凭据认人 ⇒ 从房里那个座位上取一张带上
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

// 那个标签页还开着 ⇒ 它的 SSE 连接还在（房里的 clients 是 pid → SSE 响应）。
// 真实场景里 EventSource 连上就有一条；这里补上，免得回收器把没连的人也当成掉线。
// （连接上的响应得会 write —— 广播就是往它身上写快照。）
function connect(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  const res = mkRes();
  res.write = () => {};
  room.clients.set(pid, res);
}

// 造一个单排房间并推进到「猜歌阶段已在跑」。
// 小明 = c-a（房主），小红 = c-b —— 身份就是浏览器级那个随机号（ADR-0028）。
async function soloRoom({ db = null, start = true } = {}) {
  const store = createRoomStore(fakeDav(), db);
  const created = await call(store, 'POST', '/api/room', {
    name: '小明', mode: 'solo', clientId: 'c-a', soloDur: 3, totalSongs: 3, tempo: 'long',
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小红', clientId: 'c-b' });
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;
  connect(store, roomId, pidA);
  connect(store, roomId, pidB);
  if (start) {
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
    advance(COUNTDOWN_MS + 10);        // 开场倒计时数完
    await store.tick();
    await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
    await store.tick();                 // ⇒ 开赛（猜歌阶段）
  }
  const room = store.rooms.get(roomId);
  return { store, roomId, pidA, pidB, room, snap: () => store.snapshot(room, pidB) };
}

// 让小明答对一首歌（真猜，不是硬塞分数）：长档 60 秒 ⇒ 刚开播就是 6 分
async function score(store, roomId, pid) {
  const r = await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pid);
  assert.equal(r.status, 200, '抢答应该成功');
  assert.equal(r.body.points, 6, `刚开播答对该是 6 分，实际 ${r.body.points}`);
  return r.body.points;
}

describe('GTS-51 · ADR-0032：离场的人留在榜上，分不丢', () => {
  test('离开房间：榜上还有他，标「已离场」，分没丢', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoom();
    await score(store, roomId, pidA);

    const left = await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);
    assert.equal(left.status, 200, '离开应该成功');

    const s = snap();
    const row = s.playerScores.find((x) => x.name === '小明');
    assert.ok(row, '离开的人还在榜上（不在房里 ≠ 不在这一局里）');
    assert.equal(row.points, 6, '分没丢');
    assert.equal(row.left, true, '标「已离场」');
    assert.equal(row.online, false, '人不在房间里了 ⇒ 在线标记是灰的');
    assert.equal(row.id, '', '离场的人没有座位 id（客户端不会把哪一行当成「我」）');
    // 榜面各人的分加起来还是那么多分：没人偷偷扣掉
    assert.equal(s.playerScores.reduce((a, x) => a + x.points, 0), 6);
  });

  test('队伍总分不动（他替队挣的分没收走）', async () => {
    // 拍卖模式才有队伍分：白盒一点，直接把队伍分摆上去，看离场会不会碰它
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', { name: '小明', mode: 'bid', side: 'red', clientId: 'c-a' });
    assert.equal(created.status, 200, '建房应该成功');
    const roomId = created.body.roomId;
    const pidA = created.body.pid;
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小红', side: 'blue', clientId: 'c-b' });
    const pidB = joined.body.pid;

    const room = store.rooms.get(roomId);
    room.playerScores.set(pidA, 6);
    room.score.red = 6;                  // 他替红队挣的 6 分
    await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);

    assert.equal(room.score.red, 6, '队伍总分不动：那是替队挣的分，没收走');
    const row = store.snapshot(room, pidB).playerScores.find((x) => x.name === '小明');
    assert.equal(row.points, 6, '榜上他的 6 分还在');
    assert.equal(row.left, true);
  });

  test('同一个浏览器再进同一个房间：分回来了', async () => {
    const { store, roomId, pidA, snap } = await soloRoom();
    await score(store, roomId, pidA);
    await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);

    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(back.status, 200, '再进房间应该进得去');
    const row = back.body.state.playerScores.find((x) => x.id === back.body.pid);
    assert.ok(row, '榜上他有新座位这一行');
    assert.equal(row.points, 6, '分回来了，不是从 0 开始');
    assert.equal(row.left, false, '他现在在房里，不再是「已离场」');
    // 榜上只剩一行他（离场那行已经还回来了）
    assert.equal(back.body.state.playerScores.filter((x) => x.name === '小明').length, 1);
  });

  test('换个身份进来：那是个新人，从 0 开始', async () => {
    const { store, roomId, pidA } = await soloRoom();
    await score(store, roomId, pidA);
    await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);

    const other = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '路人', clientId: 'c-x' });
    assert.equal(other.status, 200);
    const row = other.body.state.playerScores.find((x) => x.id === other.body.pid);
    assert.equal(row.points, 0, '另一个浏览器进来的是新人，不继承别人的分');
    // 小明那一行还在榜上，标着已离场
    const mine = other.body.state.playerScores.find((x) => x.name === '小明');
    assert.equal(mine?.points, 6, '原来那个人的分还在榜上');
    assert.equal(mine?.left, true);
  });

  test('队也回到他离开时的那支队（分不在两支队之间漂）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', { name: '小明', mode: 'bid', side: 'red', clientId: 'c-a' });
    const roomId = created.body.roomId;
    const pidA = created.body.pid;
    await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小红', side: 'blue', clientId: 'c-b' });
    const room = store.rooms.get(roomId);
    room.playerScores.set(pidA, 6);
    await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);

    // 他回来时说自己要去蓝队 ⇒ 服务端不认：分在红队挣的，队回红队
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', side: 'blue', clientId: 'c-a' });
    assert.equal(back.status, 200);
    const seat = store.rooms.get(roomId).players.get(back.body.pid);
    assert.equal(seat.side, 'red', '队回到他离开时的那支队');
    assert.equal(store.rooms.get(roomId).playerScores.get(back.body.pid), 6, '分也回来了');
  });

  test('掉线太久被回收：一样标「已离场」，分也保留', async () => {
    const { store, roomId, pidA, room, snap } = await soloRoom();
    await score(store, roomId, pidA);

    // 小明的标签页关了 ⇒ 连接断了（真实场景是 SSE 的 close 回调记的）
    room.players.get(pidA).online = false;
    room.players.get(pidA).offlineSince = Date.now();
    room.clients.delete(pidA);
    advance(SEAT_GRACE_MS + 1000);
    await store.tick();

    const row = snap().playerScores.find((x) => x.name === '小明');
    assert.ok(row, '被回收的人还在榜上');
    assert.equal(row.points, 6, '分也保留（两种离场不区分）');
    assert.equal(row.left, true);

    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(back.status, 200);
    assert.equal(back.body.state.playerScores.find((x) => x.id === back.body.pid)?.points, 6, '再进来分回来了');
  });

  test('开新一局：榜上的一切清零', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoom({ start: false });
    // 白盒一点：小明挣了 6 分，然后离开
    const room = store.rooms.get(roomId);
    room.playerScores.set(pidA, 6);
    room.solvedCount.set(pidA, 1);
    room.playerTimes.set(pidA, 12000);
    await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);
    assert.ok(snap().playerScores.find((x) => x.left), '离场的人在榜上');

    // 他又回来了 ⇒ 房里两个人 ⇒ 可以开新一局
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(back.status, 200);
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
    const started = await call(store, 'POST', `/api/room/${roomId}/start`, {}, pidB);
    assert.equal(started.status, 200, '应该能开局');

    const s = snap();
    assert.equal(s.playerScores.filter((x) => x.left).length, 0, '开新一局 ⇒ 离场的人留下的分也清零');
    assert.equal(s.playerScores.every((x) => x.points === 0), true, '个人分也清零');
  });

  test('落盘：已离场的人留下的分进得了房间记录，恢复得回来', async () => {
    const db = openStore(':memory:');
    const { store, roomId, pidA } = await soloRoom({ db, start: false });
    const room = store.rooms.get(roomId);
    room.playerScores.set(pidA, 6);
    room.solvedCount.set(pidA, 1);
    room.playerTimes.set(pidA, 12000);
    await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pidA);

    store.flush();
    const rec = db.roomsAll().find((r) => r.id === roomId);
    assert.ok(rec, '房间应该落盘了');
    const json = JSON.parse(rec.json);
    assert.ok(Array.isArray(json.leftScores), '房间记录里要有 leftScores（落盘键集合的一部分）');
    assert.equal(json.leftScores.length, 1, '离场的人留了一条');
    assert.equal(json.leftScores[0][0], 'c-a', '键是玩家身份');
    assert.equal(json.leftScores[0][1].points, 6, '分也在');

    // 重启恢复：他再进来还是那 6 分
    const store2 = createRoomStore(fakeDav(), db);
    const n = await store2.restore();
    assert.ok(n >= 1, '房间应该恢复得回来');
    const room2 = store2.rooms.get(roomId);
    assert.ok(room2, '恢复出来的房间在房间里');
    assert.equal(room2.leftScores.get('c-a')?.points, 6, '离场的人留下的分恢复回来了');
    const back = await call(store2, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(back.status, 200);
    assert.equal(back.body.state.playerScores.find((x) => x.id === back.body.pid)?.points, 6, '再进来分还是那些');
  });
});
