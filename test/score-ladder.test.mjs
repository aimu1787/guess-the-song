// GTS-11：计分按「猜对用时」分档（ADR-0014）。
//
// 缝：三处
//   ① 分档算法本身（js/score-ladder.mjs，纯函数）—— 直接断言它算出来的数；
//   ② 房间门面：单排抢答得了多少分、日志怎么说、快照里的 nowPoints 会不会随时间掉；
//   ③ 落盘：总用时（playerTimes）进得了房间记录，也恢复得回来（同分时排先后靠它）。
//
// 假时钟：同 test/room-early-chorus.test.mjs —— 把 Date.now 替掉，好让「10 秒后」
// 「20 秒后」这些瞬间一次 tick 就到。替的是测试自己这棵树里的全局 Date.now，产品代码一行没动。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';
import { openStore } from '../js/store.mjs';
import { standingsOf } from '../js/room/state.mjs';
import {
  SCORE_STEP_MS, tiersOf, elapsedOf, pointsFor, nowPointsOf, ladderOf, ladderText,
} from '../js/score-ladder.mjs';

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

// 造一个练习房：一个人建房 ⇒ 直接开赛（不进大厅）⇒ 报「加载好了」⇒ 开播。
// 练习房也照建房时选的档位走（ADR-0023），这里送短档 ⇒ 一题 30 秒 ⇒ 分档表是 3/2/1 那一套（票面里的另一个例子）。
async function practiceRoom() {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', practice: true, soloDur: 3, tempo: 'short',
  });
  assert.equal(created.status, 200, '练习房应该建得起来');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  advance(COUNTDOWN_MS + 10);          // 开场倒计时数完
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await store.tick();                   // ⇒ 开播（猜歌阶段）
  return { store, roomId, pidA, snap: () => store.snapshot(store.rooms.get(roomId), pidA) };
}

// —— 假时钟 ——
const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };

// 造一个单排房间并推进到「猜歌阶段已在跑」。
// 默认长档 60 秒（ADR-0023 的三档里最长的一档）—— 这一组用例讲的是 60 秒那套 6/5/4/3/2/1 分档；
// 想看 45 秒那套（5/4/3/2/1）就传 tempo: 'mid'。
async function soloRoom({ totalSongs = 3, tempo = 'long' } = {}) {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs, tempo,
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;

  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  advance(COUNTDOWN_MS + 10);          // 开场倒计时数完
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();                   // ⇒ 开赛（猜歌阶段）
  const room = store.rooms.get(roomId);
  return { store, roomId, pidA, pidB, room, snap: () => store.snapshot(room, pidA) };
}

describe('GTS-11 · 分档算法（js/score-ladder.mjs）', () => {
  test('档数 = 总时长 ÷ 10 秒：60 秒 6 档、45 秒 5 档、30 秒 3 档', () => {
    assert.equal(SCORE_STEP_MS, 10000, '一档就是 10 秒（票面原文）');
    assert.equal(tiersOf(60000), 6);
    assert.equal(tiersOf(45000), 5);
    assert.equal(tiersOf(30000), 3);
  });

  test('60 秒一题：前 10 秒 6 分，每过一档少 1 分，末档 1 分', () => {
    assert.equal(pointsFor(0, 60000), 6);
    assert.equal(pointsFor(9999, 60000), 6);
    assert.equal(pointsFor(10000, 60000), 5);
    assert.equal(pointsFor(19999, 60000), 5);
    assert.equal(pointsFor(20000, 60000), 4);
    assert.equal(pointsFor(30000, 60000), 3);
    assert.equal(pointsFor(40000, 60000), 2);
    assert.equal(pointsFor(50000, 60000), 1);
    assert.equal(pointsFor(59000, 60000), 1);
  });

  test('30 秒一题（票面里的另一个例子）：3 / 2 / 1 分', () => {
    assert.equal(pointsFor(0, 30000), 3);
    assert.equal(pointsFor(9999, 30000), 3);
    assert.equal(pointsFor(10000, 30000), 2);
    assert.equal(pointsFor(20000, 30000), 1);
    assert.equal(pointsFor(30000, 30000), 1);
  });

  test('用时两头都夹住：负数夹到 0，超时夹到一题的总时长', () => {
    // 开播那一刻之前就答了（单排已改成数完就出声，ADR-0037；拍卖与抢救还留着 PLAY_GAP_MS 的 1 秒留白）⇒ 不能算出负的用时、更不能多给一档
    assert.equal(elapsedOf(1000, 2000, 60000), 0);
    // 超时（或者客户端时钟跑偏）报上来的用时 ⇒ 不许超过一题长度
    assert.equal(elapsedOf(70000, 1000, 60000), 60000);
    assert.equal(elapsedOf(11000, 1000, 60000), 10000);
    // 夹完还是落在正确的档上
    assert.equal(pointsFor(elapsedOf(1000, 2000, 60000), 60000), 6);
    assert.equal(pointsFor(elapsedOf(70000, 1000, 60000), 60000), 1);
  });

  test('「现在猜对得几分」：跟用时同一条公式', () => {
    assert.equal(nowPointsOf(1000, 1000, 60000), 6);
    assert.equal(nowPointsOf(10999, 1000, 60000), 6);
    assert.equal(nowPointsOf(11000, 1000, 60000), 5);
    assert.equal(nowPointsOf(21000, 1000, 60000), 4);
  });

  test('分档表：一句话说明分数怎么随用时往下掉', () => {
    assert.equal(ladderOf(60000).length, 6);
    assert.equal(ladderOf(60000)[0].points, 6);
    assert.equal(ladderOf(60000)[5].points, 1);
    assert.equal(
      ladderText(60000),
      '0–10 秒 6 分 · 10–20 秒 5 分 · 20–30 秒 4 分 · 30–40 秒 3 分 · 40–50 秒 2 分 · 50–60 秒 1 分'
    );
  });
});

describe('GTS-11 · 房间里按用时给分', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('刚开播就答对 ⇒ 首档 6 分，日志里带用时', async () => {
    const { store, roomId, pidA, snap } = await soloRoom();
    assert.equal(snap().phase, 'guessing', '房间应该在猜歌阶段');

    const r = await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    assert.equal(r.status, 200, '抢答应该成功');
    assert.equal(r.body.points, 6, `刚开播就该是首档 6 分，实际 ${r.body.points}`);
    assert.equal(r.body.ms, 0, '刚开播的用时是 0（开播前 1 秒那点留白被夹住了）');

    const s = snap();
    assert.equal(s.soloCorrect.length, 1);
    assert.equal(s.soloCorrect[0].points, 6, '这一手得了 6 分');
    assert.equal(s.soloCorrect[0].ms, 0, '这一手记下了用时');
    assert.equal(s.playerScores[0].points, 6, '总分也是 6 分');

    const said = (s.log || []).map((x) => x.text).join('\n');
    assert.match(said, /猜对了，\+6 分/, '日志要说加了几分');
    assert.match(said, /用了 0\.0 秒/, '日志要说出用了多久');
  });

  test('过了 10 秒才答对 ⇒ 掉到 5 分', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoom();
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);

    // 挪到「开播后 10 秒整」再答 ⇒ 掉一档
    advance(snap().guessStartAt + 10000 - fakeNow);
    const r = await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);
    assert.equal(r.status, 200, '抢答应该成功');
    assert.equal(r.body.points, 5, `10 秒后答对该是 5 分，实际 ${r.body.points}`);
    assert.equal(r.body.ms, 10000, '用时就是 10 秒');

    const s = snap();
    assert.equal(s.soloCorrect.length, 2);
    assert.equal(s.soloCorrect[1].points, 5);
    assert.equal(s.soloCorrect[1].ms, 10000);
    // 两人的总分与用时都在
    const mine = s.playerScores.find((x) => x.name === '乙');
    assert.equal(mine.points, 5);
    assert.equal(mine.timeMs, 10000, '结算要带着总用时');
  });

  test('「现在猜对得 N 分」随时间掉档（快照里推下去）', async () => {
    const { store, snap } = await soloRoom();
    assert.equal(snap().nowPoints, 6, '刚开播是首档');

    advance(11000); await store.tick();
    assert.equal(snap().nowPoints, 5, '过了 10 秒掉一档');

    advance(10000); await store.tick();
    assert.equal(snap().nowPoints, 4, '再过 10 秒再掉一档');

    // 档位没变就不推新的值（内容不变，推了也只是浪费）
    advance(1000); await store.tick();
    assert.equal(snap().nowPoints, 4, '档位没变 ⇒ 分数不变');
  });

  test('中档 45 秒一题 ⇒ 首档 5 分（分档跟着题长走）', async () => {
    const { store, roomId, pidA, snap } = await soloRoom({ tempo: 'mid' });
    assert.equal(snap().roundMs, 45000, '中档一题 45 秒');
    assert.equal(snap().nowPoints, 5, '45 秒 ⇒ 5 档，首档 5 分');
    const r = await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    assert.equal(r.body.points, 5, `刚开播就该是首档 5 分，实际 ${r.body.points}`);
  });

  test('总用时按「答对那几回的用时之和」记', async () => {
    const { store, roomId, pidA, snap } = await soloRoom();
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    assert.equal(snap().playerScores[0].timeMs, 0, '第一手用了 0 秒');

    // 再来一手（同一局的下一首）—— 这里不重开一局，只验「加上去」这件事
    const room = store.rooms.get(roomId);
    room.playerTimes.set(pidA, 12345);
    assert.equal(snap().playerScores[0].timeMs, 12345, '总用时是累加的');
  });

  test('同分时按总用时排先后（结算排序的第二关键字）', () => {
    const room = {
      players: new Map([
        ['a', { name: '甲', side: 'solo' }],
        ['b', { name: '乙', side: 'solo' }],
      ]),
      playerScores: new Map([['a', 6], ['b', 6]]),
      solvedCount: new Map([['a', 1], ['b', 1]]),
      playerTimes: new Map([['a', 3000], ['b', 9000]]),
      leftScores: new Map(),   // 已离场的人留下的分（ADR-0032）——真房间一定有，手造的也得摆上
    };
    const list = standingsOf(room);
    assert.equal(list[0].id, 'a', '同分同首数 ⇒ 总用时短的排前面');
    assert.equal(list[0].rank, 1);
    assert.equal(list[1].timeMs, 9000);
  });
});

describe('GTS-11 · 练习模式里不计分（ADR-0014 × ADR-0015）', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('练习房（30 秒一题）不产生分数，也不记总用时', async () => {
    const { store, roomId, pidA, snap } = await practiceRoom();
    assert.equal(snap().phase, 'guessing', '练习房应该在猜歌阶段');
    assert.equal(snap().roundMs, 30000, '练习房一题 30 秒');

    const r = await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    assert.equal(r.status, 200, '抢答应该成功');
    assert.equal(r.body.points, 0, '练习模式不计分');

    const s = snap();
    assert.equal(s.playerScores[0].points, 0, '总分也是 0');
    assert.equal(s.playerScores[0].timeMs, 0, '不记总用时');
    const said = (s.log || []).map((x) => x.text).join('\n');
    assert.match(said, /猜对了/, '日志要说猜对了');
    assert.doesNotMatch(said, /\+\d+ 分/, '练习模式的日志不写「+N 分」');
  });

  test('练习房没有「现在猜对得几分」（恒为 0，也不推新快照）', async () => {
    const { store, snap } = await practiceRoom();
    assert.equal(snap().nowPoints, 0, '不计分 ⇒ 没有「现在猜对得几分」');

    advance(11000); await store.tick();
    assert.equal(snap().nowPoints, 0, '还是 0（档位那套在练习房里不成立）');
  });
});

describe('GTS-11 · 总用时落盘', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('总用时进得了房间记录，恢复得回来', async () => {
    const db = openStore(':memory:');
    const store = createRoomStore(fakeDav(), db);
    const created = await call(store, 'POST', '/api/room', {
      name: '甲', mode: 'solo', soloDur: 3, totalSongs: 3,
    });
    const roomId = created.body.roomId;
    const pidA = created.body.pid;
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
    const pidB = joined.body.pid;
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
    advance(COUNTDOWN_MS + 10);
    await store.tick();
    await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
    await store.tick();
    await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);

    store.flush();
    const recs = db.roomsAll();
    const rec = recs.find((r) => r.id === roomId);
    assert.ok(rec, '房间应该落盘了');
    const json = JSON.parse(rec.json);
    assert.ok(Array.isArray(json.playerTimes), '房间记录里要有 playerTimes（落盘键集合的一部分）');
    assert.equal(json.playerTimes.length, 1, '答过一次 ⇒ 一条记录');
    assert.equal(json.playerTimes[0][0], pidA);
    assert.equal(json.playerTimes[0][1], 0, '这一手用了 0 秒');

    // 重启恢复：总用时得跟着回来（不然同分的人恢复后顺序变了）
    const store2 = createRoomStore(fakeDav(), db);
    const n = await store2.restore();
    assert.ok(n >= 1, '房间应该恢复得回来');
    const room2 = store2.rooms.get(roomId);
    assert.ok(room2, '恢复出来的房间在房间里');
    assert.equal(room2.playerTimes.get(pidA), 0, '总用时恢复回来了');
  });
});
