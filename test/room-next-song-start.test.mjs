// ADR-0036：服务端这一侧的两件事
//   ① 副歌起点能**按歌号**报（body.song = 下一首的歌号）⇒ 不污染当前这一首的 chorusAt；
//   ② 下一首的**段起点**服务端自己能定下来：估的歌长不算数，但要**等**到精确值
//      （info 缓存热起来以后再读一次就是精确值）—— 不等的话客户端在倒计时里取不到下一首的第一段。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot。
// 替身：假 WebDAV（readTitle 的返回值随调用次数变）、假 HTTP 收发、假时钟。
//
// 假 DAV 的 readTitle：前两次返回「估的」时长（durationEstimated = true，模拟服务端自己探的），
// 第三次起返回精确值（模拟 info 缓存热了）。这个顺序对应实际：开局时抽歌读一次、
// 接着给下一首读一次（还是估的）⇒ 再等一轮就热了。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

function fakeDav({ duration = 200, exactAfter = 2 } = {}) {
  let reads = 0;
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3', '第二首.mp3'],
    readTitle: async () => {
      reads += 1;
      const estimated = reads <= exactAfter;
      return { title: '测试歌', artist: '测试歌手', duration, order: 'artist', durationEstimated: estimated };
    },
    reads: () => reads,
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

// 假时钟
const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// 造一个单排房间并推进到「猜歌阶段已在跑」（⇒ 下一首已经定下来了）。
async function soloRoom({ duration = 200, exactAfter = 2 } = {}) {
  const dav = fakeDav({ duration, exactAfter });
  const store = createRoomStore(dav, null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 2,
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;

  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  advance(COUNTDOWN_MS + 10);
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();
  const room = store.rooms.get(roomId);
  return { store, room, roomId, pidA, pidB, dav, snap: () => store.snapshot(room, pidA) };
}

describe('ADR-0036 · 下一首的排期与服务端的段起点', () => {
  test('副歌起点带歌号报（下一首）：不污染当前这一首的 chorusAt', async () => {
    const { store, room, roomId, pidA, snap } = await soloRoom();
    const before = snap().chorusAt;
    const nextSid = room.nextSongId;
    assert.ok(nextSid, '下一首应该已经定下来了');

    const res = await call(store, 'POST', `/api/room/${roomId}/chorus`, { at: 245, song: nextSid }, pidA);
    assert.equal(res.status, 200, '报下一首的副歌起点应该成功');

    assert.equal(room.chorusAt, before, '报下一首不该动当前这一首的 chorusAt');
    assert.equal(room.chorusBySong.get(nextSid), 245, '下一首的副歌起点该按歌号存下');
  });

  test('副歌起点不带歌号报（这一首）：照旧写进这一首的 chorusAt', async () => {
    const { store, room, roomId, pidA } = await soloRoom();

    const res = await call(store, 'POST', `/api/room/${roomId}/chorus`, { at: 245 }, pidA);
    assert.equal(res.status, 200, '报这一首的副歌起点应该成功');

    assert.equal(room.chorusAt, 245, '这一首的副歌起点该写进 room.chorusAt');
  });

  test('估的歌长不算数，但要等：等到了精确值就把下一首的段起点定下来', async () => {
    const { store, room, roomId, pidA, snap } = await soloRoom({ exactAfter: 2 });

    // 开局时那一读还是估的 ⇒ 服务端**没有**急着定起点（估的值可能落在歌的外面）
    assert.equal(snap().nextSongStartAt, 0, '估的歌长不该用来定起点');

    // 等它等到精确值（poll 是 2 秒一轮）
    let waited = 0;
    while (room.nextSongStartAt <= 0 && waited < 8000) {
      await sleepReal(100);
      waited += 100;
    }
    assert.ok(room.nextSongStartAt > 0, `等到了精确歌长就该定下起点（等了 ${waited}ms）`);
    assert.equal(room.nextSongDuration, 200, '下一首的歌长该是精确值');
    assert.ok(snap().nextSongStartAt > 0, '快照里也要看得见这个起点（客户端靠它取下一首的第一段）');
  });
});
