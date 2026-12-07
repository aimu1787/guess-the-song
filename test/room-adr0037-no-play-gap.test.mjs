// ADR-0037：换歌的倒计时数完就出声 —— 去掉那 1 秒的「听感留白」。
//
// 用户原话（2026-12-06）：「倒计时结束，**立即** 播放第2首的第1段」
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot。
// 不碰内部模块（不 import flow.mjs / clock.mjs），也不看房间对象的内部字段：
// 断言只看**快照里发布的东西**（guessStartAt / guessDeadline）。
//
// 假时钟：本仓没有统一时钟抽象（见 js/room/SPEC.md「对外接口」），
// 所以这里临时替掉 Date.now。替的是测试自己这棵树里的全局 Date.now，产品代码一行没动。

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

// —— 假时钟 ——
const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };

// 建房 → 第二个人进房 → 都准备好 ⇒ 开场倒计时开始（这一首已经抽好）
async function soloRoomStarting({ songs = 1 } = {}) {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: songs,
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  return { store, roomId, pidA, pidB };
}

// 两人都报「加载好了」⇒ 开赛（猜歌阶段）
async function startGuessing(store, roomId, pidA, pidB) {
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();
}

describe('ADR-0037 · 倒计时数完就出声（不留那 1 秒）', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('开赛：起算点就是开赛那一刻，不往后留 1 秒', async () => {
    const { store, roomId, pidA, pidB } = await soloRoomStarting();
    advance(COUNTDOWN_MS + 10);          // 开场倒计时数完
    await store.tick();
    await startGuessing(store, roomId, pidA, pidB);

    const s = store.snapshot(store.rooms.get(roomId), pidA);
    assert.equal(s.phase, 'guessing', '房间应该在猜歌阶段');
    // 以前是 now + PLAY_GAP_MS（= +1000）：起算点落在未来 1 秒 ⇒ 开播前白等一秒
    assert.equal(s.guessStartAt, fakeNow, '起算点不许比「现在」还晚（以前留了 1 秒）');
    assert.equal(s.guessDeadline - s.guessStartAt, s.roundMs, '一题的时长照旧');
  });

  test('换歌：下一首的倒计时数完就出声（不再留 1 秒）', async () => {
    const { store, roomId, pidA, pidB } = await soloRoomStarting({ songs: 2 });
    advance(COUNTDOWN_MS + 10);
    await store.tick();
    await startGuessing(store, roomId, pidA, pidB);

    // 两人都答对 ⇒ 进副歌 ⇒ 服务端定下下一首
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);
    await store.tick();
    const room = store.rooms.get(roomId);
    const nextSongId = room.nextSongId;
    assert.ok(nextSongId, '下一首该定下来了');

    // 客户端在倒计时里报「下一首加载好了」（客户端一直做这件事）
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidB);

    const countdownEnd = fakeNow + COUNTDOWN_MS;
    advance(COUNTDOWN_MS + 10);           // 换歌倒计时数完
    await store.tick();                   // ⇒ 换歌（新的一首进入开场倒计时）
    await store.tick();                   // ⇒ 新的一首开赛

    const s = store.snapshot(room, pidA);
    assert.equal(s.phase, 'guessing', '新的一首应该在猜歌阶段');
    assert.ok(s.guessStartAt <= fakeNow, '起算点不许落在未来（以前留了 1 秒）');
    assert.ok(s.guessStartAt >= countdownEnd - 1000,
      `起算点不该早于换歌倒计时结束（${countdownEnd}），实际 ${s.guessStartAt}`);
  });
});
