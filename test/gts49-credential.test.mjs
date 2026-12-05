// GTS-49：每个请求都带凭据（ADR-0030）—— 服务端只认凭据认人，不再信客户端自报的 pid。
//
// 为什么有这条：pid 是服务端发的一串号码，可��它就在每个人的浏览器里（还印在状态快照里）。
// 谁抄到别人的 pid，谁就能替那个人猜歌、替他提交答案、替他换队。
// 凭据是座位发的通行证：只有坐着的那个人拿得到，对不上就是 401。
//
// 缝是房间门面的公开接口（createRoomStore() 的 handle / flush / restore），跟其它房间测试一个口径。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';

// —— 假 WebDAV：只提供房间流程用到的那几个方法 ——
function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration, durationEstimated: false, order: 'artist' }),
  };
}

// —— 假 HTTP 收发：只抓状态码与 JSON 体 ——
function mkRes() {
  const out = { status: 0, body: null, chunks: [] };
  out.writeHead = (code) => { out.status = code; };
  out.write = (text) => { out.chunks.push(text); };
  out.end = (text) => { if (text) out.body = JSON.parse(text); };
  return out;
}

// headers 里给什么就发什么（凭据测试要精确控制带不带凭据）
async function call(store, method, path, body, headers = {}) {
  const res = mkRes();
  // SSE 那支会注册一个心跳定时器与一个「连接断了」的回调：
  //   回调存下来，测试收尾时手动触发 ⇒ 定时器被清掉，进程不会挂在那儿等心跳
  const req = { method, headers, on: (ev, cb) => { if (ev === 'close') res.onClose = cb; } };
  await store.handle(req, res, new URL(`http://test${path}`), body);
  return res;
}

async function roomOf(store, { name = '小明', clientId = 'c-a' } = {}) {
  const created = await call(store, 'POST', '/api/room', {
    name, mode: 'solo', clientId, soloDur: 3, totalSongs: 3,
  });
  assert.equal(created.status, 200, '房应该建得起来');
  return { roomId: created.body.roomId, pid: created.body.pid, secret: created.body.secret, state: created.body.state };
}

describe('GTS-49 · ADR-0030：凭据才是通行证', () => {
  test('建房就发一张凭据', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { secret } = await roomOf(store);
    assert.ok(secret, '建房响应里得有凭据');
    assert.ok(secret.length >= 16, '凭据得够长（不是序号）');
  });

  test('只带凭据就能发动作（pid 不再作数）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, secret } = await roomOf(store);
    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, { 'x-player-secret': secret });
    assert.equal(r.status, 200, '凭据对就该放行');
    const room = store.rooms.get(roomId);
    const seat = [...room.players.values()][0];
    assert.ok(room.ready.has(seat.id), '动作落在那张座位上（凭据认出来的那张）');
  });

  test('光有 pid 没有凭据 ⇒ 401（pid 谁都能抄）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store);
    const room = store.rooms.get(roomId);
    const before = room.ready.size;   // 建房的人自带「已准备」（router 建好房就加上了）
    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, { 'x-player-id': pid });
    assert.equal(r.status, 401, 'pid 不再是通行证');
    assert.equal(r.body.error, '身份失效了，请重新进房间');
    assert.equal(room.ready.size, before, '动作没落上去');
  });

  test('凭据对不上 ⇒ 401', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store);
    const r = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, { 'x-player-secret': '瞎写的' });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, '身份失效了，请重新进房间');
  });

  test('别的房间的凭据在这儿用 ⇒ 401', async () => {
    const store = createRoomStore(fakeDav(), null);
    const a = await roomOf(store, { name: '甲', clientId: 'c-a' });
    const b = await roomOf(store, { name: '乙', clientId: 'c-b' });
    const r = await call(store, 'POST', `/api/room/${a.roomId}/ready`, { ready: true }, { 'x-player-secret': b.secret });
    assert.equal(r.status, 401, '凭据只认自己那间房的那个座位');
  });

  test('SSE 握手：凭据对 ⇒ 200；不对 ⇒ 401', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, secret } = await roomOf(store);
    const ok = await call(store, 'GET', `/api/room/${roomId}/events?secret=${secret}`, null, {});
    assert.equal(ok.status, 200, '凭据对就该接上');
    assert.ok(ok.chunks.some((c) => c.includes('data:')), '第一帧得是快照');
    const bad = await call(store, 'GET', `/api/room/${roomId}/events?secret=瞎写的`, null, {});
    assert.equal(bad.status, 401, '凭据不对就接不上');
    if (ok.onClose) ok.onClose();   // 断开这条连接（清掉心跳定时器）
  });

  test('接管座位 ⇒ 换一张新凭据，旧的那张立刻作废', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid, secret } = await roomOf(store);
    // 那个标签页关了（座位离线），同一个浏览器重新进 ⇒ 接管
    const seat = store.rooms.get(roomId).players.get(pid);
    seat.online = false;
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a' });
    assert.equal(back.status, 200);
    assert.equal(back.body.pid, pid, '还是那个座位');
    assert.notEqual(back.body.secret, secret, '接管要换一张凭据');
    // 旧凭据（被接管前那个标签页手里的）⇒ 作废
    const old = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, { 'x-player-secret': secret });
    assert.equal(old.status, 401, '旧标签页手里的凭据该废了（这就是那个僵尸标签页的解药）');
    // 新凭据有效
    const fresh = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, { 'x-player-secret': back.body.secret });
    assert.equal(fresh.status, 200);
  });

  test('带凭据回房：座位不变、凭据不变、不改名', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid, secret } = await roomOf(store, { name: '小明' });
    const again = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a', name: '改个名', secret });
    assert.equal(again.status, 200);
    assert.equal(again.body.pid, pid, '还是那个座位');
    assert.equal(again.body.secret, secret, '刷新页面不该换凭据');
    assert.equal(store.rooms.get(roomId).players.get(pid).name, '小明', '回房不改名');
  });

  test('带凭据回房，凭据是废的 ⇒ 401', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store);
    const r = await call(store, 'POST', `/api/room/${roomId}/join`, { pid: 'p1', clientId: 'c-a', secret: '废的' });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, '身份失效了，请重新进房间');
  });

  test('凭据要落盘，服务重启后还有效', async () => {
    const saved = [];
    const fakeStore = {
      saveRoom: (rec) => { saved.push(rec); },
      roomsAll: () => [],
      purgeOlderThan: () => {},
    };
    const store = createRoomStore(fakeDav(), fakeStore);
    const { secret } = await roomOf(store);
    await store.flush();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].players[0].secret, secret, '凭据得跟着座位落盘');
  });

  test('重启之后凭据照样能用', async () => {
    const rec = {
      id: 'room-x', mode: 'solo', players: [{ id: 'p1', name: '小明', side: 'solo', clientId: 'c-a', secret: 's-keep' }],
      sides: { red: { name: '红队', members: [] }, blue: { name: '蓝队', members: [] } },
    };
    const fakeStore = {
      saveRoom: () => {},
      roomsAll: () => [{ id: 'room-x', json: JSON.stringify(rec) }],
      purgeOlderThan: () => {},
    };
    const store = createRoomStore(fakeDav(), fakeStore);
    await store.restore();
    const r = await call(store, 'POST', '/api/room/room-x/ready', { ready: true }, { 'x-player-secret': 's-keep' });
    assert.equal(r.status, 200, '重启后凭据还有效');
  });

  test('进房前不带凭据也能看一眼房间（state）；带错了就 401', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store);
    const open = await call(store, 'GET', `/api/room/${roomId}/state`, null, {});
    assert.equal(open.status, 200, '建房页要看一眼房间里有几个人');
    const bad = await call(store, 'GET', `/api/room/${roomId}/state`, null, { 'x-player-secret': '瞎写的' });
    assert.equal(bad.status, 401, '带了凭据就必须对');
  });
});
