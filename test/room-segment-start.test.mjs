// GTS-5：下一段的起点由服务端提前定好，随快照下发（ADR-0001）。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot。
// 不碰内部模块（不 import flow.mjs / clock.mjs），也不看房间对象的内部字段：
// 断言只看**快照里发布的东西**和**时间推进后的快照变化**。
//
// 假时钟：本仓没有统一时钟抽象（见 js/room/SPEC.md「对外接口」——
// 门面每轮取一次 Date.now() 传进 clock.tick(room, now)），
// 所以这里临时替掉 Date.now，把 20 秒的换段瞬间拉成一次 tick。
// 替的是测试自己这棵树里的全局 Date.now，产品代码一行没动。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

// —— 假 WebDAV：只提供房间流程用到的那几个方法 ——
function fakeDav({ duration = 200, estimated = false, exactAfter = 0, exactDuration = null } = {}) {
  const reads = new Map();
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
    // duration = 0 表示「这首歌有多长没人知道」（VBR mp3 没头、假曲库就是这种）
    // estimated = true 表示「这个长度是服务端探出来的估计值」（ADR-0010 的 ffprobe）
    // exactAfter = 0：每次都这个值；>0：前 exactAfter 次拿不到精确值
    //   （服务端在等 info 缓存热起来 ⇒ ADR-0046：精确歌长改由服务端自己等，不靠客户端报）
    //   ⇒ 第 exactAfter+1 次开始给精确值（exactDuration ?? duration）
    readTitle: async (_sid, rel) => {
      const n = (reads.get(rel) || 0) + 1;
      reads.set(rel, n);
      const meta = (d, est) => ({ title: '测试歌', artist: '测试歌手', duration: d, durationEstimated: est, order: 'artist' });
      if (exactAfter > 0 && n <= exactAfter) return meta(duration, estimated);
      return meta(exactDuration == null ? duration : exactDuration, false);
    },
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

// ADR-0047：大厅里的「准备」不等开局（开局在后台跑）⇒ 等它跑完再往下走。
async function waitStarted(store, roomId) {
  for (let i = 0; i < 100; i += 1) {
    const room = store.rooms.get(roomId);
    // 开局跑完了：相位离开大厅、后台那趟也收了尾（startingUp 落下 ⇒ 起点也定了）
    if (room.phase !== 'lobby' && !room.startingUp) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('开局没在预期时间内发生');
}

// 造一个单排房间并推进到「猜歌阶段已在跑」：
// 建房 → 第二个人进房 → 大家都准备 → 倒计时数完 → 两人都报「加载好了」→ tick 开赛。
async function soloRoom({ duration = 200, estimated = false, exactAfter = 0, exactDuration = null } = {}) {
  const { store, roomId, pidA, pidB } = await soloRoomStarting({ duration, estimated, exactAfter, exactDuration });
  advance(COUNTDOWN_MS + 10);          // 倒计时数完
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();                   // ⇒ 开赛（猜歌阶段）
  const room = store.rooms.get(roomId);
  const snap = () => store.snapshot(room, pidA);
  return { store, roomId, pidA, pidB, snap };
}

// 造一个单排房间并停在「开场倒计时」阶段（歌已经抽了、但还没开播）：
// 建房 → 第二个人进房 → 都准备好（⇒ 开场倒计时开始，这一首已经抽好）。
async function soloRoomStarting({ duration = 200, estimated = false, exactAfter = 0, exactDuration = null } = {}) {
  const store = createRoomStore(fakeDav({ duration, estimated, exactAfter, exactDuration }), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 1,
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
  await waitStarted(store, roomId);
  return { store, roomId, pidA, pidB };
}

// ADR-0036 改了 ADR-0005 的那条：不 carry 的时候，开播门要等各端换歌后报「这一首加载好了」。
// 造一个两首歌的单排房间，一路推到「换歌倒计时结束、新的一首已经在开场倒计时里」。
// reportNext = false：模拟客户端没能在倒计时里把下一首的字节取到手（网慢 / 取失败）。
async function soloRoomAfterSongChange({ reportNext = true } = {}) {
  const store = createRoomStore(fakeDav({ duration: 200 }), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 2,
  });
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  await waitStarted(store, roomId);
  advance(COUNTDOWN_MS + 10);
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();                       // ⇒ 开赛（猜歌阶段）

  // 两人都答对 ⇒ 进副歌（猜对的人自动算“准备好了”）
  await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
  await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);

  await store.tick();                       // ⇒ 副歌里定下下一首（nextSongId）
  const room = store.rooms.get(roomId);
  const nextSongId = room.nextSongId;
  assert.ok(nextSongId, '下一首该定下来了');

  // 客户端在副歌里报“下一首准备好了”（客户端一直做这件事）
  if (reportNext) {
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidB);
  }

  advance(COUNTDOWN_MS + 10);               // 换歌倒计时数完
  await store.tick();                       // ⇒ 换歌（新的一首进入开场倒计时）
  return { store, roomId, pidA, pidB, snap: () => store.snapshot(room, pidA) };
}

describe('GTS-5 · 下一段的起点由服务端提前定好', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('本段开始时就把下一段的起点定好、随快照下发', async () => {
    const { snap } = await soloRoom();
    const s = snap();

    assert.equal(s.phase, 'guessing', '房间应该在猜歌阶段');
    assert.equal(s.segmentIndex, 0, '这是第一段');

    // 下一段的起点是「歌里的一个实打实的位置」：歌有 200 秒 ⇒ 起点在这首歌里。
    // （具体取哪个位置是服务端的事，这里只断言它是一个真实位置，不是「待定」也不是「没有下一段」）
    assert.ok(s.nextStartAt > 0, `下一段的起点应该是正数，实际 ${s.nextStartAt}`);
    assert.ok(s.nextStartAt < 200, `下一段的起点应该在这首歌里，实际 ${s.nextStartAt}`);
  });

  test('到点切段：直接采用发下来的那个起点，不当场重随机', async () => {
    const { store, snap } = await soloRoom();
    const first = snap();

    // 切段那一刻到了
    advance(first.nextSegmentAt - fakeNow + 1);
    await store.tick();

    const second = snap();
    assert.equal(second.segmentIndex, 1, '应该切到第二段');
    assert.equal(
      second.startAt, first.nextStartAt,
      '第二段必须从第一段就发下来的那个起点开始（客户端就是按它预取的）',
    );
    // 第二段自己也把下一段的起点发下来了
    assert.ok(second.nextStartAt > 0, '第二段也该把下一段的起点发下来');
  });

  test('最后一段之后：没有下一段了', async () => {
    const { store, snap } = await soloRoom();
    advance(snap().nextSegmentAt - fakeNow + 1);
    await store.tick();                 // → 第 2 段
    advance(snap().nextSegmentAt - fakeNow + 1);
    await store.tick();                 // → 第 3 段（最后一段）

    const last = snap();
    assert.equal(last.segmentIndex, 2, '应该是第三段');
    assert.equal(last.nextStartAt, null, '最后一段之后没有下一段');
  });

  test('歌长没人知道：起点待定（不是「没有下一段」），当前这一段从头放', async () => {
    const { snap } = await soloRoom({ duration: 0 });
    const s = snap();

    assert.equal(s.phase, 'guessing');
    assert.equal(s.startAt, 0, '不知道歌长 ⇒ 这一段从头放');
    assert.equal(s.nextStartAt, 0, '不知道歌长 ⇒ 下一段的起点待定（0），不是 null');
  });

  test('服务端自己等到精确歌长：当前段与下一段一起定好（ADR-0046：不用客户端报）', async () => {
    // 服务端一开始啥都不知道（ffprobe 探不到、标签与侧车也没有）⇒ 起点待定
    const { snap } = await soloRoom({ duration: 0, exactAfter: 1, exactDuration: 200 });
    await new Promise((r) => setTimeout(r, 0));   // 等后台那一轮读回来

    const s = snap();
    assert.equal(s.phase, 'guessing');
    assert.ok(s.songDuration > 0, '服务端自己等到了精确歌长');
    assert.ok(s.startAt > 0, '知道了歌长 ⇒ 当前这一段要有个起点');
    assert.ok(s.nextStartAt > 0, '知道了歌长 ⇒ 下一段的起点也要重新算');
  });
});

describe('ADR-0004 · 开播前就把第一段的起点定好', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('开场倒计时里：第一段的起点与时长已经定好（客户端能提前取）', async () => {
    const { store, roomId, pidA } = await soloRoomStarting();
    const room = store.rooms.get(roomId);
    const s = store.snapshot(room, pidA);

    assert.equal(s.phase, 'starting', '还在开场倒计时里');
    // 起点定好了：客户端能算出「要取哪一段」（歌内起点 + 本段时长）
    assert.ok(s.startAt > 0, `第一段的起点应该已经定好，实际 ${s.startAt}`);
    assert.equal(s.dur, 3, '本段时长也要定好（不然客户端算出来的窗口是「0 秒起、1 秒长」的占位片段）');
    // 下一段的起点也一起定好：倒计时里两段都能取
    assert.ok(s.nextStartAt > 0, '下一段的起点也应该在倒计时里就定好');
  });

  test('歌长没人知道：起点待定（0）；服务端自己等到精确值 ⇒ 起点当场定好（ADR-0046）', async () => {
    // 前两次读都拿不到精确值（服务端在等 info 缓存热起来）⇒ 刚开始那会儿确实啥也不知道
    const { store, roomId, pidA } = await soloRoomStarting({ duration: 0, exactAfter: 2, exactDuration: 200 });
    const room = store.rooms.get(roomId);
    const before = store.snapshot(room, pidA);

    assert.equal(before.phase, 'starting');
    assert.equal(before.startAt, 0, '歌长不知道 ⇒ 第一段的起点待定');
    assert.equal(before.nextStartAt, 0, '歌长不知道 ⇒ 下一段的起点待定（0，不是 null）');

    // 服务端自己等到了精确歌长（客户端不再上报，ADR-0046）⇒ 起点当场定好（还在倒计时里）
    await new Promise((r) => setTimeout(r, 2200));
    const after = store.snapshot(room, pidA);
    assert.equal(after.phase, 'starting', '还在倒计时里（没开播）');
    assert.ok(after.startAt > 0, '知道了歌长 ⇒ 第一段的起点当场定好');
    assert.ok(after.nextStartAt > 0, '知道了歌长 ⇒ 下一段的起点也定好');
  });

  test('已经定好的起点不会被后来的精确值改掉（估的 → 精确的：只改数字，不换段）', async () => {
    // 服务端先拿到一个**估的**歌长（163 秒）⇒ 起点按它定了
    const { store, roomId, pidA } = await soloRoomStarting({ duration: 163, estimated: true, exactAfter: 1, exactDuration: 200 });
    const room = store.rooms.get(roomId);
    const first = store.snapshot(room, pidA);
    assert.ok(first.startAt > 0, '估的歌长也够定起点（ADR-0010）');

    // 后台等到了精确值（200 秒）⇒ 只把数字改对，已经定好的起点不动
    await new Promise((r) => setTimeout(r, 0));
    const after = store.snapshot(room, pidA);
    assert.equal(after.startAt, first.startAt, '起点定了就别改（改了客户端预取的那份就白下了）');
    assert.equal(after.songDuration, 200, '数字要改对');
  });
});

describe('ADR-0010 · 服务端自己拿歌长', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('估出来的歌长也够用：开场倒计时里第一段的起点就定好了（客户端能提前取）', async () => {
    // 服务端 ffprobe 探出来的长度：163 秒（真实 180 秒，VBR 没头 ⇒ 偏小）
    const { store, roomId, pidA } = await soloRoomStarting({ duration: 163, estimated: true, exactAfter: 1, exactDuration: 180 });
    const room = store.rooms.get(roomId);
    const s = store.snapshot(room, pidA);

    assert.equal(s.phase, 'starting', '还在开场倒计时里');
    assert.ok(s.startAt > 0, `第一段的起点应该已经定好，实际 ${s.startAt}`);
    assert.ok(s.startAt < 163, `起点应该在这首歌里，实际 ${s.startAt}`);
    assert.ok(s.nextStartAt > 0, '下一段的起点也应该在倒计时里就定好');
  });

  test('估出来的歌长被纠正时：不换段（正在猜的这一段不换），只把数字改对', async () => {
    const { store, roomId, pidA, snap } = await soloRoom({ duration: 163, estimated: true, exactAfter: 1, exactDuration: 180 });
    const before = snap();
    assert.equal(before.phase, 'guessing');
    assert.ok(before.startAt > 0, '这一段已经定好起点了');

    // 服务端自己等到了精确长度（180 秒，比估的多 17 秒）⇒ 只改数字
    await new Promise((r) => setTimeout(r, 0));

    const after = snap();
    assert.equal(after.startAt, before.startAt, '估的长度被纠正时不许换段（换了音乐会跳到歌的别处）');
    assert.equal(after.nextStartAt, before.nextStartAt, '下一段的起点也不许动（客户端已经按它预取了）');
    assert.equal(after.songDuration, 180, '数字要改对');
  });
});

// ADR-0011：把房间推到「副歌」阶段（这一题结束了，下一首已经定下来了）。
// segments = 这一题放了几段（1 = 一段就时间到；3 = 放满三段 ⇒ 段号是 2）。
async function soloRoomInChorus({ segments = 1, duration = 200 } = {}) {
  const store = createRoomStore(fakeDav({ duration }), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 2,
  });
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  await waitStarted(store, roomId);
  advance(COUNTDOWN_MS + 10);
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();                       // ⇒ 开赛（猜歌阶段）

  const room = store.rooms.get(roomId);
  const snap = () => store.snapshot(room, pidA);
  // 切到第 segments 段（每段 20 秒；开播前有 1 秒的 PLAY_GAP，所以要过 21 秒才到切段点）
  for (let i = 1; i < segments; i++) { advance(21001); await store.tick(); }
  advance(62000); await store.tick();       // ⇒ 时限到（60 秒）⇒ 进副歌
  assert.equal(snap().phase, 'chorus', '该进副歌了');
  return { store, roomId, pidA, pidB, room, snap };
}

// 副歌里那 3 秒「进入下一首」走完 ⇒ 换歌（新的一首进入开场倒计时）。
async function switchToNextSong({ store, roomId, pidA, pidB, room, snap }) {
  const nextSongId = room.nextSongId;
  assert.ok(nextSongId, '下一首该定下来了');
  // 客户端在副歌里把下一首取到手了 ⇒ 各报一声
  await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidB);
  // 大家都点「进入下一首」⇒ 3 秒倒计时开始
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  await store.tick();
  advance(COUNTDOWN_MS + 10);
  await store.tick();                       // ⇒ 换歌
  return { nextSongId, snap };
}

describe('ADR-0011 · 副歌里就把下一首取好', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('服务端自己读到下一首的歌长 ⇒ 下一首的段起点定好、随快照下发', async () => {
    const { room, snap } = await soloRoomInChorus();
    assert.ok(room.nextSongId, '下一首该定下来了');
    // 后台读歌长是异步的 ⇒ 等它读回来
    await new Promise((r) => setTimeout(r, 0));

    const s = snap();
    assert.ok(s.nextSongStartAt > 0, `下一首的段起点该定好，实际 ${s.nextSongStartAt}`);
    assert.ok(s.nextSongStartAt < 200, '起点应该在这首歌里');
    assert.ok(s.nextSongNextStartAt > 0, '下一首的第二段起点也该定好');
  });

  test('客户端不再报下一首的歌长（ADR-0046）：下一首的段起点只有服务端自己读这一条路', async () => {
    // 服务端自己读不到歌长（duration = 0）⇒ 只能等 info 缓存热起来
    const { room, snap } = await soloRoomInChorus({ duration: 0 });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(snap().nextSongStartAt, 0, '还没读到精确歌长 ⇒ 下一首的起点待定');
  });

  test('换歌时沿用备好的起点（客户端在副歌里预取的那一份还有效）', async () => {
    const ctx = await soloRoomInChorus();
    await new Promise((r) => setTimeout(r, 0));
    const prepared = ctx.snap().nextSongStartAt;
    assert.ok(prepared > 0, '下一首的起点该先定好');

    const { snap } = await switchToNextSong(ctx);
    const after = snap();
    assert.equal(after.phase, 'starting', '新的一首该在开场倒计时里');
    assert.equal(
      after.startAt, prepared,
      '新的一首必须从副歌里就定好的那个起点开始（客户端就是按它预取字节的）',
    );
    assert.equal(after.dur, 3, '本段时长也要定好（客户端靠它算取哪一段）');
  });

  test('换歌时段号归零：新的一首在倒计时里就有下一段（客户端能提前取）', async () => {
    // 上一首放满三段（段号 = 2）⇒ 不归零的话，新的一首会被当成「已经到最后一段」
    const ctx = await soloRoomInChorus({ segments: 3 });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(ctx.snap().segmentIndex, 2, '上一首放满了三段');

    const { snap } = await switchToNextSong(ctx);
    const after = snap();
    assert.equal(after.phase, 'starting');
    assert.equal(after.segmentIndex, 0, '新的一首从第一段开始（段号归零）');
    assert.ok(after.nextStartAt > 0, '新的一首在倒计时里就该有下一段的起点（客户端能提前取）');
  });
});

describe('ADR-0036 · “下一首加载好了”＝下一首第一段的字节在手里', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  // ADR-0005 当年不许拿「下一首准备好了」顶替「这一首加载好了」：
  // 那时候客户端在副歌里只拿到了下一首的**信息**，字节还在路上 ⇒ 有人手里没这一段 ⇒ 只有他一个人迟到。
  // ADR-0036 之后不一样了：客户端在倒计时里报「下一首加载好了」时，那一段的**字节已经在手里**
  // ⇒ 换过去它就是「这一首加载好了」⇒ 那批报告直接带过去 ⇒ 开播不用再等各端重新报一遍
  // （早先等这一遍 ⇒ 整整晚一个来回 ≈ 0.6 秒 ⇒ 整首歌都晚开）。
  test('单排换歌：各端在倒计时里报过「下一首加载好了」⇒ 换过去就能开播', async () => {
    const { store, snap } = await soloRoomAfterSongChange();

    // 换歌了：新的一首在开场倒计时里（此刻没人报过“这一首加载好了”）
    assert.equal(snap().phase, 'starting', '新的一首该在开场倒计时里');

    // 再 tick 一次：这次该开播 —— 倒计时里报过的那批报告跟着过来了
    await store.tick();
    assert.equal(
      snap().phase, 'guessing',
      '下一首第一段的字节在手里 ⇒ 换过去就是这一首加载好了 ⇒ 不用再等一轮报告',
    );
  });

  test('没人报「下一首加载好了」⇒ 不换歌（还在副歌里等字节）', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoomAfterSongChange({ reportNext: false });

    // 服务端换歌前等的是「下一首的字节在不在每个人手里」⇒ 没人报 ⇒ 不换歌
    assert.equal(snap().phase, 'chorus', '没人报“下一首加载好了”⇒ 不该换歌（还在副歌里等）');

    // 各端把下一首取到手、报了 ⇒ 这才换歌
    const nextSongId = store.rooms.get(roomId).nextSongId;
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidA);
    await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextSongId }, pidB);
    await store.tick();
    assert.equal(snap().phase, 'starting', '都报了就该换歌');
    await store.tick();
    assert.equal(snap().phase, 'guessing', '换过去就能开播（那批报告跟着过来了）');
  });
});
