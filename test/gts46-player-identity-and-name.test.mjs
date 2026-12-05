// GTS-46：进房重名 + 刷新变两个人。
//
// 两张 ADR：
//   · ADR-0028 座位跟浏览器身份走 —— 一个浏览器（玩家身份）在一个房间里只有一个座位
//   · ADR-0029 名字唯一 —— 撞名就拒，服务端说了算
//
// 缝是房间门面的公开接口（createRoomStore() 的 handle / snapshot / flush / restore），
// 断言只看接口上发布的东西 —— 跟其它房间测试一个口径。
// 「玩家身份」在测试里就是客户端送上来的一串 clientId（真客户端放 localStorage，见 js/room-page/storage.mjs）。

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
  const out = { status: 0, body: null };
  out.writeHead = (code) => { out.status = code; };
  out.end = (text) => { out.body = text ? JSON.parse(text) : null; };
  return out;
}

async function call(store, method, path, body, pid = '') {
  const res = mkRes();
  // 凭据（ADR-0030）：服务端只认凭据认人 ⇒ 从房里那个座位上取一张带上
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

// 把某个座位标成「离线」（模拟那个标签页关了）
function offline(store, roomId, pid) {
  const p = store.rooms.get(roomId).players.get(pid);
  assert.ok(p, '这个座位得在房里');
  p.online = false;
  store.rooms.get(roomId).clients.delete(pid);
}

// 那个标签页还开着 ⇒ 它的 SSE 连接还在（房里的 clients 是 pid → SSE 响应）。
// 「在线」的判据是**有没有连接**（ADR-0028），不是座位上那个 online 标记。
function connect(store, roomId, pid) {
  const room = store.rooms.get(roomId);
  const res = mkRes();
  room.clients.set(pid, res);
  return res;
}

describe('GTS-46 · ADR-0028：座位跟浏览器身份走', () => {
  test('刷新页面回来还是我一个人（座位不翻倍）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store);
    // 刷新：客户端带着 pid（sessionStorage）与玩家身份（localStorage）回来
    const again = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a' });
    assert.equal(again.status, 200);
    assert.equal(again.body.pid, pid, '还是原来那个座位');
    assert.equal(again.body.state.playerCount, 1, '房里还是一个人，不能因为刷新多出一个同名的人');
  });

  test('同一个浏览器的第二个标签页：座位还连着 ⇒ 拒（409）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store);
    connect(store, roomId, pid);         // 第一个标签页还开着（连着 SSE）
    // 第二个标签页：sessionStorage 里没有 pid，只有同一个浏览器身份
    const second = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(second.status, 409, '一个浏览器只能占一个座位');
    assert.match(second.body.error || '', /已经在房间里/, '要说清楚为什么进不来');
    const room = store.rooms.get(roomId);
    assert.equal(room.players.size, 1, '不能多出一个座位');
  });

  test('只进房没连上（脚本 / 连上之前就断了）：座位不算「有人」⇒ 能被接管', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store);
    const room = store.rooms.get(roomId);
    assert.equal(room.clients.size, 0, '这个座位没有活的连接');
    // 没有活的连接 ⇒ 不能算「这个浏览器已经在房间里了」⇒ 否则持座的人再也进不来（死锁在 409 上）
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(back.status, 200, '没有连接的座位该能被接管');
    assert.equal(back.body.pid, pid, '接管的是原来那个座位');
  });

  test('座位离线了：这个浏览器回来 ⇒ 接管那个座位（不新开一个）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store);
    offline(store, roomId, pid);           // 那个标签页关了
    const back = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-a' });
    assert.equal(back.status, 200, '自己的座位自己当然能回来');
    assert.equal(back.body.pid, pid, '接管的是原来那个座位');
    assert.equal(back.body.state.playerCount, 1, '还是一个座位');
  });

  test('回房不改名（名字是座位的属性）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    const again = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a', name: '临时改个名' });
    assert.equal(again.status, 200);
    const members = again.body.state.sides.solo.members;
    assert.equal(members.length, 1);
    assert.equal(members[0].name, '小明', '回房不许顺手改名（要改走「离开房间 → 改名 → 重新进」）');
  });

  test('冒名进不来：拿别人的 pid 也坐不到那个座位上', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid, state } = await roomOf(store, { name: '小明' });
    const ownerBefore = state.ownerId;
    // 乙拿着甲的 pid 来（还带自己的身份）—— 老代码会坐上甲的座位、把甲改个名
    const impostor = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, name: '乙', clientId: 'c-b' });
    assert.equal(impostor.status, 200);
    assert.notEqual(impostor.body.pid, pid, '不能复用别人的座位');
    const room = store.rooms.get(roomId);
    assert.equal(room.players.size, 2);
    assert.equal(room.players.get(pid).name, '小明', '甲的名字没被改');
    assert.equal(room.ownerId, ownerBefore, '房主也没被抢走');
  });

  test('光有 pid 没有身份也坐不到别人的座位上', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    const impostor = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, name: '乙' });
    assert.equal(impostor.status, 200);
    assert.notEqual(impostor.body.pid, pid, '没身份就不许坐别人的座位');
    assert.equal(store.rooms.get(roomId).players.get(pid).name, '小明');
  });

  test('练习房：自己回来放行（老代码把房主自己挡在门外）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { practice: true });
    const again = await call(store, 'POST', `/api/room/${roomId}/join`, { pid, clientId: 'c-a' });
    assert.equal(again.status, 200, '房主刷新页面回来不该被自己的练习房挡了');
  });
});

describe('GTS-46 · ADR-0029：名字唯一', () => {
  test('别人用同一个名字 ⇒ 409，服务端给一句人话', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store, { name: '小明' });
    const other = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-b' });
    assert.equal(other.status, 409, '重名进不来');
    assert.equal(other.body.error, '「小明」这个名字被占了，换一个吧');
    assert.equal(store.rooms.get(roomId).players.size, 1);
  });

  test('名字前后的空格不算（trim）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store, { name: '小明' });
    const other = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '  小明  ', clientId: 'c-b' });
    assert.equal(other.status, 409);
  });

  test('全角字母折成半角、大小写不看：ABC 与 ａｂｃ 算同一个名字', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store, { name: 'ABC' });
    const other = await call(store, 'POST', `/api/room/${roomId}/join`, { name: 'ａｂｃ', clientId: 'c-b' });
    assert.equal(other.status, 409, '全角半角 + 大小写一样 ⇒ 算重名');
  });

  test('离线的人还占着名字（人走了座位才没）', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    offline(store, roomId, pid);
    const other = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-b' });
    assert.equal(other.status, 409, '掉线的人还占着名字');
  });

  test('空名兜底「匿名」，匿名也参与撞名', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId } = await roomOf(store, { name: '小明' });
    const first = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '', clientId: 'c-b' });
    assert.equal(first.status, 200);
    const second = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '', clientId: 'c-c' });
    assert.equal(second.status, 409, '两个匿名也算重名');
    assert.equal(second.body.error, '「匿名」这个名字被占了，换一个吧');
  });

  test('离开房间之后名字就还给别人了', async () => {
    const store = createRoomStore(fakeDav(), null);
    const { roomId, pid } = await roomOf(store, { name: '小明' });
    // 房里还得留一个人，否则人走光房间会被销毁（那是另一条规矩）
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小红', clientId: 'c-b' });
    assert.equal(joined.status, 200);
    const left = await call(store, 'POST', `/api/room/${roomId}/leave`, {}, pid);
    assert.equal(left.status, 200);
    const other = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '小明', clientId: 'c-c' });
    assert.equal(other.status, 200, '座位空了，名字就空出来了');
  });
});

describe('GTS-46 · 玩家身份要落盘', () => {
  test('落盘记录里带着 clientId', async () => {
    const saved = [];
    const fakeStore = {
      saveRoom: (rec) => { saved.push(rec); },
      roomsAll: () => [],
      purgeOlderThan: () => {},
    };
    const store = createRoomStore(fakeDav(), fakeStore);
    await roomOf(store, { name: '小明', clientId: 'c-a' });
    await store.flush();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].players.length, 1);
    assert.equal(saved[0].players[0].clientId, 'c-a', '玩家身份得跟着座位一起落盘');
  });

  test('重启后座位还认得「是哪个浏览器的人」', async () => {
    const rec = {
      id: 'room-x', mode: 'solo', players: [{ id: 'p1', name: '小明', side: 'solo', clientId: 'c-a' }],
      sides: { red: { name: '红队', members: [] }, blue: { name: '蓝队', members: [] } },
    };
    const fakeStore = {
      saveRoom: () => {},
      roomsAll: () => [{ id: 'room-x', json: JSON.stringify(rec) }],
      purgeOlderThan: () => {},
    };
    const store = createRoomStore(fakeDav(), fakeStore);
    const n = await store.restore();
    assert.equal(n, 1, '房间该被恢复出来');
    const room = store.rooms.get('room-x');
    assert.equal(room.players.get('p1').clientId, 'c-a', '恢复出来的座位还带着玩家身份');
  });
});
