// GTS-14：练习模式（ADR-0015）+ GTS-33：猜歌时长可调（ADR-0023）。
//
// 练习模式是单排模式的一个**独立标记**（ADR-0023）：一个人、不计分不结算、没有首数上限。
// 但它仍是一局：题长与段长跟普通房一样，由建房时选的「猜歌时长」档位与「片段时长」决定。
// 缝是房间门面的公开接口（createRoomStore() 的 handle / tick / snapshot），
// 断言只看快照里发布的东西 —— 跟其它房间测试一个口径。
//
// 假时钟：本仓没有统一时钟抽象（门面每轮取一次 Date.now() 传进 clock.tick(room, now)），
// 这里临时替掉 Date.now，把 10 秒的换段瞬间拉成一次 tick。产品代码一行没动。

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

// 造一个练习房：一个人建房 ⇒ 直接开赛（不进大厅）⇒ 报「加载好了」⇒ 开播。
// tempo 不送就是默认中档（45 秒）—— 练习房也照建房时选的档位走（ADR-0023）。
async function practiceRoom({ duration = 200, tempo } = {}) {
  const store = createRoomStore(fakeDav({ duration }), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', practice: true, soloDur: 3, ...(tempo ? { tempo } : {}),
  });
  assert.equal(created.status, 200, '练习房应该建得起来');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const room = store.rooms.get(roomId);
  const snap = () => store.snapshot(room, pidA);

  advance(COUNTDOWN_MS + 10);
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await store.tick();                    // ⇒ 开播（猜歌阶段）
  return { store, roomId, pidA, snap };
}

describe('GTS-14 · 练习模式（ADR-0015）', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('一个人建房就直接开赛：不进大厅、不用点「准备」', async () => {
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', {
      name: '甲', mode: 'solo', practice: true, soloDur: 3,
    });
    assert.equal(created.status, 200);
    const s = created.body.state;
    assert.equal(s.phase, 'starting', '建房响应里就该是开场倒计时，不是大厅');
    assert.equal(s.tempo, 'mid', '练习房不另定档位：没选就是默认中档（45 秒）');
    assert.equal(s.practice, true, '快照要带上练习模式标记');
    assert.equal(s.playerCount, 1, '房里只有我一个人');
  });

  test('猜歌时长档位：练习房照建房时选的那一档来（服务端查表，不接受客户端送数字）', async () => {
    const { snap } = await practiceRoom({ tempo: 'short' });
    const s = snap();
    assert.equal(s.phase, 'guessing');
    assert.equal(s.tempo, 'short', '选了短档就是短档');
    assert.equal(s.roundMs, 30000, '一题 30 秒');
    assert.equal(s.segmentMs, 10000, '每段 10 秒');
    assert.equal(s.guessDeadline - s.guessStartAt, 30000, '倒计时按 30 秒算');
    assert.equal(s.nextSegmentAt - s.guessStartAt, 10000, '下一段在开播后 10 秒');
  });

  test('练习房也能选长档 60 秒 / 每段 20 秒', async () => {
    const { snap } = await practiceRoom({ tempo: 'long' });
    const s = snap();
    assert.equal(s.tempo, 'long');
    assert.equal(s.roundMs, 60000);
    assert.equal(s.segmentMs, 20000);
  });

  test('段数由「题长 ÷ 段长」推出来：30/10 = 3 段', async () => {
    const { store, snap } = await practiceRoom({ tempo: 'short' });
    // 开播后 10 秒 ⇒ 换第二段（下一段的时刻是快照里发下来的 nextSegmentAt）
    advance(snap().nextSegmentAt - fakeNow + 1);
    await store.tick();
    assert.equal(snap().segmentIndex, 1, '10 秒后该换第二段');
    // 再 10 秒 ⇒ 第三段
    advance(snap().nextSegmentAt - fakeNow + 1);
    await store.tick();
    assert.equal(snap().segmentIndex, 2, '20 秒后该换第三段');
    // 第三段之后不再换（3 段用完了）—— 题还没到 30 秒，但不该有第四段
    advance(snap().nextSegmentAt - fakeNow + 1);
    await store.tick();
    assert.equal(snap().segmentIndex, 2, '最多三段，不该有第四段');
  });

  test('答对不计分（也不弹结算）', async () => {
    const { store, roomId, pidA, snap } = await practiceRoom();
    const guess = await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    assert.equal(guess.status, 200);
    assert.equal(guess.body.correct, true, '歌名答对了');
    assert.equal(guess.body.points, 0, '练习模式不加分');
    const s = snap();
    assert.equal(s.phase, 'chorus', '答对就进副歌看答案');
    assert.equal(s.settled, false, '练习模式不结算');
  });

  test('别人拿链接进练习房 ⇒ 拒绝', async () => {
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', {
      name: '甲', mode: 'solo', practice: true, soloDur: 3,
    });
    const roomId = created.body.roomId;
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' });
    assert.equal(joined.status, 400, '不该让人进来');
    assert.match(joined.body.error || '', /练习房/, '要说清楚为什么进不来');
  });

  test('没有首数上限：换到下一首也不会进「结束」', async () => {
    const { store, roomId, pidA, snap } = await practiceRoom();
    assert.equal(snap().lastRound, false, '练习房永远不是最后一首');
    // 答对 ⇒ 进副歌（答对的人自动准备好了）
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    await store.tick();                       // ⇒ 副歌里把下一首定下来
    const room = store.rooms.get(roomId);
    assert.ok(room.nextSongId, '下一首该定下来了');
    // 客户端在副歌里报「下一首准备好了」
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: room.nextSongId }, pidA);
    advance(COUNTDOWN_MS + 10);
    await store.tick();                       // ⇒ 换歌
    const s = snap();
    assert.equal(s.phase, 'starting', '新的一首进开场倒计时');
    assert.equal(s.songIndex, 1, '这是第二首');
    assert.equal(s.lastRound, false, '还是没有首数上限');
  });

  test('普通单排房：默认中档 45 秒 / 每段 15 秒、还要两个人', async () => {
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', {
      name: '甲', mode: 'solo', soloDur: 3, totalSongs: 3,
    });
    const roomId = created.body.roomId;
    const pidA = created.body.pid;
    const s0 = created.body.state;
    assert.equal(s0.tempo, 'mid', '新建的普通房默认中档');
    assert.equal(s0.roundMs, 45000);
    assert.equal(s0.segmentMs, 15000);
    assert.equal(s0.practice, false, '普通房不是练习房');
    assert.equal(s0.phase, 'lobby', '普通房照旧进大厅');
    // 一个人点「准备」开不了赛（还是那个老规矩）
    const ready = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
    assert.equal(ready.status, 200);
    const room = store.rooms.get(roomId);
    assert.equal(room.phase, 'lobby', '一个人开不了赛');
  });

  test('长档 60 秒 / 每段 20 秒：建房时选档就照那个来', async () => {
    const store = createRoomStore(fakeDav(), null);
    const created = await call(store, 'POST', '/api/room', {
      name: '甲', mode: 'solo', tempo: 'long', soloDur: 3, totalSongs: 3,
    });
    const s0 = created.body.state;
    assert.equal(s0.tempo, 'long');
    assert.equal(s0.roundMs, 60000);
    assert.equal(s0.segmentMs, 20000);
  });
});
