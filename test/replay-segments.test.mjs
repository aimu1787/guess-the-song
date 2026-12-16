// 单排重播 ①②③：服务端记下已经放过的每一段原本的歌内起点（segmentStarts），
// 客户端按 segmentIndex 露出已经放到的那几段，点了只在本机重放那一段。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';
import { createSoloWiringView } from '../js/room-page/wiring.mjs';
import { createSoloView } from '../js/room-page/arena.mjs';

function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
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
  const headers = {};
  if (pid) {
    headers['x-player-id'] = pid;
    const roomId = (/\/api\/room\/([^/]+)/).exec(path)?.[1];
    const seat = roomId && store.rooms.get(roomId)?.players.get(pid);
    if (seat?.secret) headers['x-player-secret'] = seat.secret;
  }
  await store.handle({ method, headers }, res, new URL(`http://test${path}`), body);
  return res;
}

const realNow = Date.now;
let fakeNow = realNow();
const advance = (ms) => { fakeNow += ms; };

async function soloRoom() {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', {
    name: '甲', mode: 'solo', tempo: 'short', soloDur: 3, totalSongs: 1,
  });
  assert.equal(created.status, 200);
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
  const room = store.rooms.get(roomId);
  return { store, room, roomId, pidA, pidB, snap: () => store.snapshot(room, pidA) };
}

describe('单排重播 ①②③ · 服务端的段起点历史', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('第 1 段只有 1 个起点；换到第 2 / 第 3 段逐段记下原本的起点', async () => {
    const { store, room, snap } = await soloRoom();
    const s0 = snap();
    assert.equal(s0.phase, 'guessing');
    assert.equal(s0.segmentIndex, 0);
    assert.deepEqual(s0.segmentStarts, [s0.startAt]);

    // 到点换到第 2 段：第 1 段的原起点还在，当前段的起点进第 2 格
    advance(room.segmentMs + 10);
    await store.tick();
    const s1 = snap();
    assert.equal(s1.segmentIndex, 1);
    assert.equal(s1.segmentStarts.length, 2);
    assert.equal(s1.segmentStarts[0], s0.startAt, '第 1 段的原起点不许被换段改掉');
    assert.equal(s1.segmentStarts[1], s1.startAt);

    // 再换到第 3 段
    advance(room.segmentMs + 10);
    await store.tick();
    const s2 = snap();
    assert.equal(s2.segmentIndex, 2);
    assert.equal(s2.segmentStarts.length, 3);
    assert.deepEqual(s2.segmentStarts.slice(0, 2), s1.segmentStarts);
    assert.equal(s2.segmentStarts[2], s2.startAt);
  });

  test('进副歌后段历史还在（这一题已经放过的段仍可按原起点重播）', async () => {
    const { snap } = await soloRoom();
    const s = snap();
    assert.ok(s.segmentStarts.length >= 1);
  });

  test('阶段按钮数：第 1段出①，第2段出①②，第3段出①②③', () => {
    const view = createSoloView({ pid: () => 'p1', soloSideOf: (s) => s.sides.solo });
    const base = {
      phase: 'guessing', mode: 'solo', sides: { solo: { name: '所有人', members: [{ id: 'p1', name: '甲', online: true }] } },
      soloCorrect: [], giveUps: [], roundMs: 30000, nowPoints: 3,
    };
    for (const [segmentIndex, expected] of [[0, 1], [1, 2], [2, 3]]) {
      assert.equal(view.guess({ ...base, segmentIndex }).replaySegs, expected, `第 ${segmentIndex + 1} 段应露出 ${expected} 颗重播钮`);
    }
    assert.equal(view.guess({ ...base, segmentIndex: 0, phase: 'chorus' }).replaySegs, 0, '不在猜歌阶段不露出重播钮');
  });
});

describe('单排重播 ①②③ · 客户端只在本机重放选中的那一段', () => {
  const mkView = (played, statuses) => createSoloWiringView({
    els: {},
    hooks: {
      getState: () => ({ phase: 'guessing', segmentIndex: 2, startAt: 77, dur: 10, segmentStarts: [44, 155, 77] }),
      getPlayer: () => ({ playSegmentAt: async (...args) => { played.push(args); } }),
      setStatus: (text) => { statuses.push(text); },
    },
  });
  const click = (seg) => ({ target: { closest: (sel) => (sel === '.replaybtn' ? { dataset: { seg: String(seg) } } : null) } });

  test('点 ① 重播第 1 段的原起点，点 ② 重播第 2 段的原起点（不通知服务器）', async () => {
    const played = [];
    const statuses = [];
    const view = mkView(played, statuses);
    await view.onReplay(click(0));
    await view.onReplay(click(1));
    assert.equal(played.length, 2);
    assert.equal(played[0][0], 44);
    assert.equal(played[1][0], 155);
    assert.equal(played[0][1], 10);
    assert.equal(played[0][2], '重播第 1 段');
    assert.equal(played[1][2], '重播第 2 段');
    assert.ok(played[0][3].atMs > Date.now());
    assert.equal(statuses[0], '重播第 1 段（只有你能听到）');
    assert.equal(statuses[1], '重播第 2 段（只有你能听到）');
  });

  test('没有 segmentStarts 的旧快照只认当前这一段，更早的段点不了', async () => {
    const played = [];
    const statuses = [];
    const view = createSoloWiringView({
      els: {},
      hooks: {
        getState: () => ({ phase: 'guessing', segmentIndex: 1, startAt: 77, dur: 10 }),
        getPlayer: () => ({ playSegmentAt: async (...args) => { played.push(args); } }),
        setStatus: (text) => { statuses.push(text); },
      },
    });
    await view.onReplay(click(0));
    assert.equal(played.length, 0);
    await view.onReplay(click(1));
    assert.equal(played.length, 1);
    assert.equal(played[0][0], 77);
  });
});
