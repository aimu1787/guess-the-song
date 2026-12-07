// GTS-21：副歌阶段有人新加入 —— 新加入的人不该把房间卡在「进不了下一首」。
//
// 症状（线上报的）：「在副歌阶段有人新加入的时候，新加入的人一直是加载中的状态，导致无法进入下一首」。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot；
//     页面面板的公开接口 —— createArena() 的 renderArena(快照)。
// 断言只看**快照里发布的东西**和**按钮上写的东西**：
//   · 服务端：副歌阶段加入的人，不许让「下一首的倒计时」起不来；
//   · 客户端：副歌阶段的「进入下一首」按钮，不许对没加载完的人写成「加载中…」还禁掉。
//
// 假时钟：同 test/room-early-chorus.test.mjs —— 把 Date.now 替掉，好让「3 秒倒计时」一次 tick 就到。
// 替的是测试自己这棵树里的全局 Date.now，产品代码一行没动。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { AWAIT_LOAD_MS, COUNTDOWN_MS } from '../js/room-protocol.mjs';

// arena.mjs 只用到 window.innerWidth —— 页面在浏览器里才有，这里给个够用的替身。
globalThis.window = { innerWidth: 1280 };

const { createArena } = await import('../js/room-page/arena.mjs');

// —— 假 WebDAV：三首歌，够跑三首 ——
function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3', '二首歌.mp3', '三首歌.mp3'],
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

// 造一个单排房间并推进到「副歌阶段已在跑」：甲乙两人开局 → 都答对 → 进副歌。
async function soloRoomInChorus() {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 3,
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

  // 两人都答对 ⇒ 提前进副歌（副歌阶段服务端会把答对的人自动算作「准备进入下一首」）
  await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
  await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);
  const room = store.rooms.get(roomId);
  assert.equal(room.phase, 'chorus', '该进副歌了');
  return { store, roomId, pidA, pidB, room, snap: (pid = pidA) => store.snapshot(room, pid) };
}

// 造一个「副歌里只有一个人准备好」的房间：甲答对、乙放弃 ⇒ 只有甲是自动准备好的那个。
// 乙在这一首里（他加载过），只是他还没点「进入下一首」。
async function soloRoomInChorusOneReady() {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 3,
  });
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  const pidB = joined.body.pid;

  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  advance(COUNTDOWN_MS + 10);
  await store.tick();
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(store, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await store.tick();

  await call(store, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);  // 甲答对
  await call(store, 'POST', `/api/room/${roomId}/giveup`, {}, pidB);                 // 乙放弃 ⇒ 过半 ⇒ 进副歌
  const room = store.rooms.get(roomId);
  assert.equal(room.phase, 'chorus', '该进副歌了');
  assert.ok(room.ready.has(pidA), '答对的人应该被自动算作准备好了');
  assert.ok(!room.ready.has(pidB), '放弃的人不该被自动算作准备好了');
  return { store, roomId, pidA, pidB, room, snap: (pid = pidA) => store.snapshot(room, pid) };
}

describe('GTS-21 · 副歌阶段新加入的人不该把房间卡住', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('副歌阶段加入的人：房间照样定下下一首、倒计时照样走起来', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoomInChorus();

    // 丙在副歌阶段进来
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '丙' }, pidA);
    assert.equal(joined.status, 200, '进房应该成功');
    const pidC = joined.body.pid;

    await store.tick();                  // 一拍：房间该动起来

    const s = snap();
    assert.ok(s.nextSongId, `下一首应该定下来了，实际 nextSongId=${JSON.stringify(s.nextSongId)}`);
    assert.ok(s.nextSongAt > 0, `换下一首的倒计时应该起得来，实际 nextSongAt=${s.nextSongAt}`);
  });

  test('副歌阶段加入的人：下一首的字节他自己报上来（他也会预取）', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoomInChorus();
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '丙' }, pidA);
    const pidC = joined.body.pid;
    await store.tick();

    const nextId = snap().nextSongId;
    assert.ok(nextId, '下一首应该定下来了');

    // 三个人都把下一首取下来了
    for (const pid of [pidA, pidB, pidC]) {
      await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextId }, pid);
    }
    advance(COUNTDOWN_MS + 10);          // 换歌倒计时数完
    await store.tick();

    const s = snap();
    assert.equal(s.phase, 'starting', `该换到下一首了，实际 ${s.phase}`);
    assert.equal(s.songIndex, 1, '应该是第二首');
  });

  test('中途加入的人自己从不点「进入下一首」：房间照样换歌（他不欠这一首的账）', async () => {
    const { store, roomId, pidA, pidB, snap } = await soloRoomInChorus();
    const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '丙' }, pidA);
    const pidC = joined.body.pid;
    await store.tick();
    const nextId = snap().nextSongId;

    // 只有甲乙报下一首的字节；丙一个字都没说（他也没法说 —— 他没参与这一首）
    for (const pid of [pidA, pidB]) {
      await call(store, 'POST', `/api/room/${roomId}/loaded`, { song: nextId }, pid);
    }
    advance(COUNTDOWN_MS + 10);
    await store.tick();

    // 丙的下一首一直没取到 ⇒ 房间先停在副歌里等（这是「等下一首取下来」的旧规矩）
    assert.equal(snap().phase, 'chorus', '还在等丙的下一首，不该换歌');
    assert.equal(snap().awaitingLoad, true, '该显示「正在加载中」');

    // 但最多等 AWAIT_LOAD_MS：等不到也放行，丙不可能把房间永远卡住
    advance(AWAIT_LOAD_MS + 10);
    await store.tick();

    const s = snap();
    assert.equal(s.phase, 'starting', `该换到下一首了，实际 ${s.phase}`);
    assert.equal(s.songIndex, 1, '应该是第二首');
    // 丙没点过「进入下一首」，房间也不该替他点
    assert.ok(!store.rooms.get(roomId).ready.has(pidC), '丙没点过，房间不该替他点');
  });

  test('这一首里的人还没都点「进入下一首」：房间该等，不急着换歌', async () => {
    const { store, roomId, snap } = await soloRoomInChorusOneReady();

    await store.tick();                 // 一拍

    const s = snap();
    assert.equal(s.nextSongAt, 0, `乙还在这一首里、没点「进入下一首」，不该换歌（nextSongAt=${s.nextSongAt}）`);
  });

  test('「取消准备」仍能撤回正在数的 3 秒', async () => {
    const { store, roomId, pidB, snap } = await soloRoomInChorus();
    await store.tick();
    assert.ok(snap().nextSongAt > 0, '换歌倒计时应该已经起跑');

    await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: false }, pidB);
    await store.tick();

    assert.equal(snap().nextSongAt, 0, '取消准备后倒计时该被撤回');
  });
});

// —— 客户端那一层：副歌面板的「进入下一首」按钮 ——

function mkEl() {
  return {
    textContent: '', hidden: false, disabled: false, title: '', value: '', className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    focus() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, style: {},
  };
}

// 副歌阶段的快照：丙是中途进来的，**这一首他没加载过**（iLoaded = false）。
function chorusSnapshot() {
  return {
    phase: 'chorus',
    songId: 's1', songIndex: 0, totalSongs: 3, lastRound: false,
    readyCount: 2, playerCount: 3, loadedCount: 2,
    iLoaded: false, nextSongId: 's2', nextSongAt: 0, awaitingLoad: false,
    sides: { solo: { name: '所有人', members: [
      { id: 'pA', name: '甲', ready: true, online: true },
      { id: 'pB', name: '乙', ready: true, online: true },
      { id: 'pC', name: '丙', ready: false, online: true },
    ] } },
  };
}

describe('GTS-21 · 副歌阶段新加入的人：面板上那个按钮不该卡在「加载中…」', () => {
  test('中途进来的人（这一首没加载过）：「进入下一首」按钮可点，文字也不是「加载中…」', () => {
    const els = {};
    for (const k of ['bottombar', 'panelGuess', 'panelChorus', 'panelDone', 'guessInput',
      'btnGuess', 'btnReplay', 'btnGiveUp', 'guessTitle', 'readyBtn', 'readyState',
      'doneTitle', 'doneScore']) els[k] = mkEl();

    const arena = createArena({
      mode: 'solo',
      els,
      hooks: {
        toast: { show() {}, error() {} },
        getPid: () => 'pC',
        getRoomId: () => 'r1',
        getState: () => chorusSnapshot(),
        getPlayer: () => ({ id: 'pC', name: '丙' }),
        isBackToLobby: () => false,
        soloSideOf: (s) => s.sides.solo,
        view: {
          chorus: (s) => ({ text: `${s.readyCount}/${s.playerCount} 人已进入` }),
        },
      },
    });

    arena.renderArena(chorusSnapshot());

    assert.equal(els.readyBtn.disabled, false, '「进入下一首」不该是禁用的（副歌阶段他要能点）');
    assert.notEqual(els.readyBtn.textContent, '加载中…', '按钮不该停在「加载中…」');
  });
});
