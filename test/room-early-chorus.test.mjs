// GTS-31：猜歌提前结束（全员答对 / 过半放弃 / 时间到）进副歌时，这一题就没有「下一段」了 ——
// 服务端要把「下一段什么时候换」「下一段从哪开始」撒手（ADR-0012）。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot。
// 断言只看**快照里发布的东西**：客户端手上那份「还在切段」的旧快照就是靠这两个字段作废的
// —— 不撤 ⇒ 客户端到点照样切 ⇒ 正在放的副歌被换成预取的下一段（封面和歌名一起丢）。
//
// 假时钟：同 test/room-segment-start.test.mjs —— 把 Date.now 替掉，
// 好让「20 秒后换段」「60 秒后时间到」这些瞬间一次 tick 就到。
// 替的是测试自己这棵树里的全局 Date.now，产品代码一行没动。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

// —— 假 WebDAV：只提供房间流程用到的那几个方法 ——
function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration, order: 'artist' }),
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

// —— 假时钟 ——
const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };

// 造一个单排房间并推进到「猜歌阶段已在跑」。
async function soloRoom({ duration = 200 } = {}) {
  const store = createRoomStore(fakeDav({ duration }), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 1,
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;

  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  advance(COUNTDOWN_MS + 10);          // 开场倒计时数完
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();                   // ⇒ 开赛（猜歌阶段）
  const room = store.rooms.get(roomId);
  return { store, roomId, pidA, pidB, snap: () => store.snapshot(room, pidA) };
}

describe('GTS-31 · 猜歌提前结束 ⇒ 这一题没有「下一段」了（ADR-0012）', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('全员答对进副歌：快照不再说「下一段什么时候换」', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoom();
    const before = snap();

    // 猜歌阶段本来是有下一段的（客户端据此预取、到点自己切）
    assert.equal(before.phase, 'guessing', '房间应该在猜歌阶段');
    assert.ok(before.nextSegmentAt > 0, `下一段本来是有时刻的，实际 ${before.nextSegmentAt}`);
    assert.ok(before.nextStartAt > 0, `下一段的起点本来是定好的，实际 ${before.nextStartAt}`);

    // 两人都答对 ⇒ 提前进副歌
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);

    const after = snap();
    assert.equal(after.phase, 'chorus', '该进副歌了');
    assert.equal(after.nextSegmentAt, 0, '进副歌 ⇒ 下一段作废（客户端到点不许再切段）');
    assert.equal(after.nextStartAt, null, '进副歌 ⇒ 没有下一段了（客户端不许再预取）');
  });

  test('这一题的历史不动：段序号 / 段起点 / 猜歌截止都留着', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoom();
    const before = snap();

    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);

    const after = snap();
    // 只撒手「下一段」那一对字段：这一题已经放过哪一段、放到什么时候，是历史，不许改
    assert.equal(after.segmentIndex, before.segmentIndex, '段序号是这一题的历史');
    assert.equal(after.segmentAt, before.segmentAt, '这一段的起点是历史');
    assert.equal(after.guessDeadline, before.guessDeadline, '猜歌截止时刻是历史');
  });

  test('时间到（60 秒）也一样：同一套撒手', async () => {
    const { store, snap } = await soloRoom();

    // 猜歌截止时刻（“都报加载好了”之后那一轮起算点会往后挪，所以按快照里的时刻走）
    advance(snap().guessDeadline - fakeNow + 1);
    await store.tick();                 // ⇒ 时限到了，公布答案

    const s = snap();
    assert.equal(s.phase, 'chorus', '该进副歌了');
    assert.equal(s.nextSegmentAt, 0, '进副歌 ⇒ 下一段作废');
    assert.equal(s.nextStartAt, null, '进副歌 ⇒ 没有下一段了');
  });

  test('进副歌之后不再换段（tick 不该把段序号往前推）', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoom();
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);
    const at = snap().segmentIndex;

    // 原来那个「下一段」的时刻到了 —— 但这一题已经结束，不许再换段
    advance(21000);
    await store.tick();

    assert.equal(snap().segmentIndex, at, '进副歌之后不许再换段');
    assert.equal(snap().phase, 'chorus', '还是副歌');
  });
});
