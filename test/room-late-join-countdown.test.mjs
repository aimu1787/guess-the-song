// GTS-41：猜歌途中新玩家加入，不该把本轮倒计时重置回 60 秒（ADR-0018）。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot。
// 不碰内部模块，断言只看**快照里发布的东西**（guessDeadline / guessStartAt / segmentAt / segmentIndex）。
//
// 假时钟：同 test/room-segment-start.test.mjs —— 替掉 Date.now，把「几十秒」压成一次 tick。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS, SOLO_START_WAIT_MS } from '../js/room-protocol.mjs';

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

// 造一个单排房间，停在「开场倒计时」阶段（歌已经抽了、但还没开播）。
// 显式选长档 60 秒：这个用例里写死了「跑了 35 秒 ⇒ 还剩 25 秒」，题长变了它就没意义了（ADR-0023）。
async function soloRoomStarting() {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 1, tempo: 'long',
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;

  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;

  // 第二个人点「准备」⇒ 人齐 ⇒ 开赛倒计时（这一首已经抽好，歌长也知道了）
  const ready = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  assert.equal(ready.status, 200, '准备应该成功');
  // ADR-0047：开局在后台跑 ⇒ 等它跑完再往下走
  for (let i = 0; i < 100; i += 1) {
    const room0 = store.rooms.get(roomId);
    if (room0.phase !== 'lobby' && !room0.startingUp) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const room = store.rooms.get(roomId);
  const snap = () => store.snapshot(room, pidA);
  return { store, roomId, pidA, pidB, room, snap };
}

// 造一个单排房间并推进到「猜歌阶段已在跑」：
// 建房 → 第二个人进房 → 大家都准备 → 倒计时数完 → 两人都报「加载好了」→ tick 开赛。
async function soloRoomGuessing() {
  const ctx = await soloRoomStarting();
  const { store, roomId, pidA, pidB } = ctx;
  advance(COUNTDOWN_MS + 10);          // 倒计时数完
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();                  // ⇒ 开赛（猜歌阶段）
  assert.equal(ctx.snap().phase, 'guessing', '房间应该在猜歌阶段');
  return ctx;
}

describe('GTS-41 · 中途加入的人不重置本轮倒计时', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('猜歌途中来新玩家：他报「加载好了」也不许把这一轮推回起点', async () => {
    const { store, roomId, snap } = await soloRoomGuessing();
    const before = snap();

    // 这一轮已经跑了 35 秒（顶栏倒计时该剩 25 秒）
    advance(35_000);
    const left = before.guessDeadline - fakeNow;
    assert.ok(left > 20_000 && left < 30_000, `这一轮该剩 25 秒左右，实际 ${left}`);

    // 丙中途进来（新玩家：没有 pid ⇒ 服务端给他发一个新的）
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '丙' });
    assert.equal(joined.status, 200, '中途进房应该成功');
    const pidC = joined.body.pid;

    // 丙把这一首的音频取到手了，报一声「加载好了」
    const loaded = await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidC);
    assert.equal(loaded.status, 200);

    const after = snap();
    assert.equal(
      after.guessDeadline, before.guessDeadline,
      '中途加入的人不该把本轮倒计时重置（deadline 不许动）',
    );
    assert.equal(after.guessStartAt, before.guessStartAt, '起算点不许动');
    assert.equal(after.segmentAt, before.segmentAt, '这一段不许从头重放');
    assert.equal(after.segmentIndex, before.segmentIndex, '段号不许归零');

    // 玩家看到的那个数：还是那 25 秒（不是重置后的 60 秒）
    const leftNow = after.guessDeadline - fakeNow;
    assert.ok(
      leftNow > 20_000 && leftNow < 30_000,
      `倒计时该接着走（剩 25 秒左右），实际 ${leftNow}`,
    );
    assert.ok(
      !(leftNow > 55_000),
      `倒计时不许被重置成 60 秒，实际 ${leftNow}`,
    );
  });

  test('这一轮本来就有人没加载好（兜底开赛）：那个人到了，整轮照样重新起算', async () => {
    // 这是「慢网兜底」本来的用意：等超时已经把这一轮开起来了，音频才刚到位 ⇒ 整轮重来一次，
    // 不然玩家对着「正在加载中」的这段时间，本轮倒计时已经在空跑了。
    const { store, roomId, pidA, pidB, snap } = await soloRoomStarting();

    // 甲的音频先到；乙的还在路上
    await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
    advance(COUNTDOWN_MS + 10);
    await store.tick();
    assert.equal(snap().phase, 'starting', '还有人没加载好 ⇒ 还不许开播');

    // 等超时了（SOLO_START_WAIT_MS）⇒ 兜底开赛（乙的音频还没到）
    advance(SOLO_START_WAIT_MS + 10);
    await store.tick();
    const before = snap();
    assert.equal(before.phase, 'guessing', '等超时 ⇒ 这一轮照样开起来');

    // 乙的音频终于到了 ⇒ 整轮重新起算（大家陪他重新听一遍，这一轮给他满额时间）
    advance(3_000);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
    const after = snap();

    assert.ok(after.guessStartAt > before.guessStartAt, '整轮该重新起算（起算点往后挪）');
    assert.equal(
      after.guessDeadline - after.guessStartAt, before.guessDeadline - before.guessStartAt,
      '重新起算不许改这一题的长度',
    );
    assert.ok(
      after.log.some((l) => l.text.includes('这首总算加载好了')),
      '该留下「这一轮从这一刻起算」的日志',
    );
  });
});
