// ADR-0045：大厅里的「准备」不等开局
//   ① 大家都准备好了 ⇒ 这发 /ready **立刻返回**，开局（再验曲库 + 抽歌读歌名/歌长）放后台跑。
//      为什么：开局要两次网络往返（生产实测 715ms：扫 264 首曲库 ~200ms + 读歌 ~450ms），
//      塞在同步路径里 ⇒ 点「准备」的人干等将近一秒，手感像卡了。
//   ② 开局那不到一秒里**不许取消准备**（服务端拒）：歌已经在抽了，取消拦不住。
//   ③ 后台开局失败（连不上曲库 / 曲库是空的）⇒ 房间留在大厅，错误写进房间日志（页面看得见）。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / snapshot。
// 替身：假 WebDAV（故意慢，好看见「这发 /ready 是不是真的先回来了」）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 慢 DAV：列曲库和读歌名都慢（模拟真 NAS 那两次往返）
function slowDav({ listMs = 150, titleMs = 150, duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => {
      await sleep(listMs);
      return ['一首歌.mp3', '第二首.mp3'];
    },
    readTitle: async () => {
      await sleep(titleMs);
      return { title: '测试歌', artist: '测试歌手', duration, order: 'artist' };
    },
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
  const req = { method, headers };
  await store.handle(req, res, new URL(`http://test${path}`), body);
  return res;
}

// 两个人在大厅里，都点了「准备」；第二次点会触发开局。
async function lobbyReadyToStart(dav) {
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

  // 甲先准备（不触发开局）
  const first = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidA);
  assert.equal(first.status, 200);

  // 乙准备 ⇒ 触发开局：这发要立刻回来
  const t0 = process.hrtime.bigint();
  const trigger = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { store, roomId, pidA, pidB, trigger, ms };
}

describe('ADR-0045：大厅「准备」不等开局', () => {
  test('触发开局的那发 /ready 立刻返回（不等曲库与抽歌）', async () => {
    const dav = slowDav({ listMs: 200, titleMs: 200 });
    const { trigger, ms } = await lobbyReadyToStart(dav);
    assert.equal(trigger.status, 200, '应该成功');
    assert.equal(trigger.body.ok, true);
    assert.equal(trigger.body.starting, true, '响应里要说明「正在开局」');
    assert.ok(ms < 150, `这发 /ready 不该等开局（实测 ${ms.toFixed(0)}ms）`);
  });

  test('开局那不到一秒里不许取消准备', async () => {
    const dav = slowDav({ listMs: 200, titleMs: 200 });
    const { store, roomId, pidA, pidB } = await lobbyReadyToStart(dav);
    // 后台开局还在跑（DAV 还没回）⇒ 取消准备要被拒
    const cancel = await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: false }, pidA);
    assert.equal(cancel.status, 400, '取消准备应该被拒');
    assert.match(cancel.body.error || '', /正在开局/);
    // 甲的准备状态没被取消掉
    assert.ok(store.rooms.get(roomId).ready.has(pidA), '准备不该被取消');
    void pidB;
  });

  test('后台开局跑完：相位进「准备中」、倒计时在数、日志留痕', async () => {
    const dav = slowDav({ listMs: 60, titleMs: 60 });
    const { store, roomId, pidA } = await lobbyReadyToStart(dav);
    await sleep(400);   // 等后台那趟跑完
    const room = store.rooms.get(roomId);
    assert.equal(room.phase, 'starting', '应该进了「准备中」');
    assert.ok(room.countdownUntil > 0, '倒计时应该在数');
    assert.equal(room.startingUp, false, '开局窗口应该关上了');
    const snap = store.snapshot(room, pidA);
    assert.equal(snap.startingUp, false);
    assert.ok(snap.log.some((l) => /比赛开始/.test(l.text)), '日志里要有开赛的记录');
  });

  test('后台开局失败：房间留在大厅，错误写进房间日志', async () => {
    // 建房时曲库还好好的；开局时再验一遍就挂了（NAS 掉了）⇒ 开不了局
    let calls = 0;
    const dav = {
      hasDefault: () => true,
      createSession: async () => ({ sid: 'sid-test' }),
      listFiles: async () => {
        calls += 1;
        await sleep(20);
        if (calls === 1) return ['一首歌.mp3', '第二首.mp3'];
        throw new Error('NAS 不在了');
      },
      readTitle: async () => ({ title: 'x', artist: 'y', duration: 200, order: 'artist' }),
    };
    const { store, roomId, pidA } = await lobbyReadyToStart(dav);
    await sleep(300);
    const room = store.rooms.get(roomId);
    assert.equal(room.phase, 'lobby', '开不了局就该留在大厅');
    const snap = store.snapshot(room, pidA);
    assert.ok(snap.log.some((l) => /连不上|曲库/.test(l.text)), '错误要写进房间日志');
  });
});
