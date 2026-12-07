// ADR-0039：服务端这一侧的两件事
//   ① 三段起点**一起定、一起下发**：客户端要把三段都提前取回来 ⇒ 三个起点一次发下去，
//      免得第二段、第三段的起点晚到（那两段就取不回来）。
//   ② 「加载好」带 part（seg1 / seg2 / seg3 / chorus）⇒ 开赛与换歌的门**只认第 1 段**：
//      其余的块收下、不记账（否则第 2 段先到手就能开赛，那一刻第 1 段可能还没装进播放器 ⇒ 静音）。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot。
// 替身：假 WebDAV（歌长一开始就是精确值）、假 HTTP 收发、假时钟。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3', '第二首.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration, order: 'artist' }),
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

// 假时钟：替的是测试自己这棵树里的全局 Date.now，产品代码一行没动。
const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };
before(() => { Date.now = () => fakeNow; });
after(() => { Date.now = realNow; });

// ADR-0045：大厅里的「准备」不等开局（开局在后台跑）⇒ 等它跑完再往下走。
async function waitStarted(store, roomId) {
  for (let i = 0; i < 100; i += 1) {
    const room = store.rooms.get(roomId);
    // 开局跑完了：相位离开大厅、后台那趟也收了尾（startingUp 落下 ⇒ 起点也定了）
    if (room.phase !== 'lobby' && !room.startingUp) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('开局没在预期时间内发生');
}

// 造一个单排房间（两首歌），推进到「猜歌阶段已在跑」。
async function soloRoomGuessing({ duration = 200 } = {}) {
  const dav = fakeDav({ duration });
  const store = createRoomStore(dav, null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 30, totalSongs: 2,
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;

  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  await waitStarted(store, roomId);
  advance(COUNTDOWN_MS + 10);
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, { part: 'seg1' }, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, { part: 'seg1' }, pidB);
  await store.tick();
  const room = store.rooms.get(roomId);
  return { store, room, roomId, pidA, pidB, snap: () => store.snapshot(room, pidA) };
}

// 造一个单排房间，推进到「开局那 3 秒数完了、在等大家把这一首取到本机」。
async function soloRoomStarting({ duration = 200 } = {}) {
  const dav = fakeDav({ duration });
  const store = createRoomStore(dav, null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 30, totalSongs: 2,
  });
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  const pidB = joined.body.pid;
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  await waitStarted(store, roomId);
  advance(COUNTDOWN_MS + 10);
  await store.tick();
  const room = store.rooms.get(roomId);
  return { store, room, roomId, pidA, pidB, snap: () => store.snapshot(room, pidA) };
}

describe('ADR-0039 · 三段起点一起定 + 「加载好」带 part', () => {
  test('三段起点一起定、一起下发（当前这一首与下一首都有第三段起点）', async () => {
    const { store, room, snap } = await soloRoomGuessing();
    // 下一首的后台读歌长是异步的 ⇒ 等它把起点定好
    for (let i = 0; i < 50 && room.nextSongThirdStartAt <= 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const s = snap();
    assert.ok(s.startAt > 0, '当前这一首的第一段起点该下发');
    assert.ok(s.nextStartAt > 0, '当前这一首的第二段起点该下发');
    assert.ok(s.thirdStartAt > 0, `当前这一首的第三段起点该下发（实际 ${s.thirdStartAt}）`);
    assert.ok(s.nextSongStartAt > 0, '下一首的第一段起点该下发');
    assert.ok(s.nextSongNextStartAt > 0, '下一首的第二段起点该下发');
    assert.ok(s.nextSongThirdStartAt > 0, `下一首的第三段起点该下发（实际 ${s.nextSongThirdStartAt}）`);
  });

  test('开赛的门只认第 1 段：第 2 段 / 副歌先到了也不开赛', async () => {
    const { store, room, roomId, pidA, pidB, snap } = await soloRoomStarting();
    assert.equal(snap().phase, 'starting', '该还在等大家把这一首取到本机');
    const sid = room.songId;

    // 第 2 段与副歌的「加载好」：收下，但不记账
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'seg2' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'chorus' }, pidB);
    await store.tick();
    assert.equal(snap().phase, 'starting', '第 2 段 / 副歌的「加载好」不该喂开赛的门');

    // 第 1 段到了 ⇒ 开赛
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'seg1' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'seg1' }, pidB);
    await store.tick();
    assert.equal(snap().phase, 'guessing', '第 1 段的「加载好」该喂开赛的门');
  });

  test('换歌的门也只认下一首的第 1 段', async () => {
    const { store, room, roomId, pidA, pidB, snap } = await soloRoomGuessing();

    // 这一题时间到 ⇒ 进副歌
    advance(room.guessDeadline - fakeNow + 10);
    await store.tick();
    assert.equal(snap().phase, 'chorus', '时间到就该进副歌');

    // 两人都点「进入下一首」⇒ 开始数换歌的倒计时
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
    await store.tick();
    assert.ok(snap().nextSongAt > 0, '都准备好了就该开始数换歌的倒计时');

    // 倒计时数完
    advance(COUNTDOWN_MS + 10);
    await store.tick();
    const nextSid = room.nextSongId;
    assert.ok(nextSid, '下一首应该已经定下来了');

    // 只报下一首的第 2 段 ⇒ 不换歌
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSid, part: 'seg2' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSid, part: 'seg2' }, pidB);
    await store.tick();
    assert.equal(snap().phase, 'chorus', '下一首的第 2 段不该喂换歌的门');

    // 报第 1 段 ⇒ 换歌
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSid, part: 'seg1' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSid, part: 'seg1' }, pidB);
    await store.tick();
    assert.notEqual(snap().phase, 'chorus', '下一首的第 1 段该喂换歌的门');
  });

  // ADR-0039（订正）：四块**都记**——房间存的是「每个人哪些块到手了」，
  // 门只认第 1 段。两件事不冲突：记的是进度，喂门的是第 1 段。
  test('四块都记：快照里说得清每个人哪些块到手了', async () => {
    const { store, room, roomId, pidA, pidB, snap } = await soloRoomGuessing();
    const sid = room.songId;
    // 帮手已经报过两人的 seg1 ⇒ 再报第 2 段与副歌
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'seg2' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'chorus' }, pidB);

    const s = snap();
    assert.deepEqual(s.parts[pidA], ['seg1', 'seg2'], `甲该有第 1、2 段，实际：${JSON.stringify(s.parts)}`);
    assert.deepEqual(s.parts[pidB], ['seg1', 'chorus'], `乙该有第 1 段与副歌，实际：${JSON.stringify(s.parts)}`);
    // 门还是只看 seg1：loadedCount 数的是有第 1 段的人
    assert.equal(s.loadedCount, 2, `两个都有第 1 段，实际：${s.loadedCount}`);
  });

  // ADR-0040：四块都记，但**只有第 1 段触发落盘与广播**。
  //   揭底那一轮每人 4 次落盘 + 4 次广播，而客户端根本不显示这份进度 ⇒ 白花钱。
  test('只有第 1 段触发落盘与广播（其余三块静默记账）', async () => {
    const { store, room, roomId, pidA, pidB, snap } = await soloRoomStarting();
    const sid = room.songId;

    // 挂一个假 SSE 连接，数推了几份快照
    const pushes = [];
    room.clients.set('watcher', { write: (t) => { if (String(t).startsWith('data:')) pushes.push(String(t)); } });

    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'seg2' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'chorus' }, pidB);
    assert.equal(pushes.length, 0, `第 2 段 / 副歌的「加载好」不该触发广播，实际推了 ${pushes.length} 次`);
    // 但**记账了**（房间里记着，等下一次广播自然带上）
    assert.deepEqual(snap().parts[pidA], ['seg2'], `甲该记上第 2 段，实际：${JSON.stringify(snap().parts)}`);
    assert.deepEqual(snap().parts[pidB], ['chorus'], `乙该记上副歌，实际：${JSON.stringify(snap().parts)}`);

    // 第 1 段到了 ⇒ 落盘 + 广播
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: sid, part: 'seg1' }, pidA);
    assert.equal(pushes.length, 1, `第 1 段的「加载好」该触发一次广播，实际推了 ${pushes.length} 次`);
  });

  test('换歌之后：下一首的四块带过去（这一首的进度接得上）', async () => {
    const { store, room, roomId, pidA, pidB, snap } = await soloRoomGuessing();

    // 这一题时间到 ⇒ 进副歌
    advance(room.guessDeadline - fakeNow + 10);
    await store.tick();
    assert.equal(snap().phase, 'chorus', '时间到就该进副歌');

    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
    await store.tick();
    const nextSid = room.nextSongId;
    assert.ok(nextSid, '下一首应该已经定下来了');

    // 下一首的块都到手（客户端的流水线）：甲四块、乙第一块
    for (const part of ['seg1', 'seg2', 'seg3', 'chorus']) {
      await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSid, part }, pidA);
    }
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSid, part: 'seg1' }, pidB);
    assert.deepEqual(snap().nextParts[pidA], ['seg1', 'seg2', 'seg3', 'chorus'], `下一首的四块该都记上，实际：${JSON.stringify(snap().nextParts)}`);

    // 倒计时数完 ⇒ 换歌（下一首的 seg1 已经在了 ⇒ 不用等）
    advance(COUNTDOWN_MS + 10);
    await store.tick();
    assert.notEqual(snap().phase, 'chorus', '下一首的第 1 段已经在了，该换歌');
    // 换过去以后，那批进度就是**这一首**的进度（carry）
    assert.deepEqual(snap().parts[pidA], ['seg1', 'seg2', 'seg3', 'chorus'], `带过去以后该看得见，实际：${JSON.stringify(snap().parts)}`);
  });
});
