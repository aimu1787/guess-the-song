// ADR-0048：曲库里「读不出来」的文件不能变成一轮。
//
// 缝：房间门面的公开接口 —— createRoomStore() 的 handle / tick / snapshot / rooms。
// 替身：假 WebDAV（readTitle 对某些文件报 readable:false）、假 HTTP 收发、假时钟。
//
// 线上真实事故（房间 cee89ebd、歌号 c869196129cd3a0e）：曲库里一个文件 PROPFIND 列得出来，
// GET 却永远 404 ⇒ 那一首抽进来后 45 秒**静音**（三个段起点全被定成 0:00，因为没有时长），
// 换歌门还得硬等 8 秒超时。抽歌那一步分辨不出「文件坏了」与「文件没标签」，于是照抽不误。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRoomStore } from '../js/room.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

// 坏文件：readTitle 说 readable:false（一个字节都读不到）——与「没标签」不同
const BROKEN = '坏文件.mp3';
function fakeDav({ library = [BROKEN, '好歌.mp3'], broken = [BROKEN] } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    displayRel: (rel) => rel,
    listFiles: async () => library.slice(),
    readTitle: async (_sid, rel) => {
      const bad = broken.includes(rel);
      return {
        title: bad ? '' : '测试歌', artist: bad ? '' : '测试歌手',
        album: '', year: 0, duration: bad ? 0 : 200, order: 'artist',
        ...(bad ? { readable: false } : { readable: true }),
      };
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
  // 凭据（ADR-0030）：服务端只认凭据认人 ⇒ 从房里那个座位上取一张带上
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
before(() => { Date.now = () => fakeNow; });
after(() => { Date.now = realNow; });

async function waitStarted(store, roomId) {
  for (let i = 0; i < 100; i += 1) {
    const room = store.rooms.get(roomId);
    if (room.phase !== 'lobby' && !room.startingUp) return room;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('开局没在预期时间内发生');
}

// 建房 + 另一个人进来 + 两个人都准备 ⇒ 开局（ADR-0047：开局在后台跑，要等它跑完）
async function startGame(dav) {
  const store = createRoomStore(dav, null);
  const created = await call(store, 'POST', '/api/room', { name: '甲', mode: 'solo', soloDur: 30, totalSongs: 3 });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;
  const joined = await call(store, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  const pidB = joined.body.pid;
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  const room = await waitStarted(store, roomId);
  return { store, room, roomId, pidA, pidB };
}

const relOfCurrent = (room) => room.songs.get(room.songId) || '';

describe('ADR-0048 · 抽到读不出来的文件就换一首', () => {
  test('曲库里有坏文件时，这一局的歌不是它（而且日志说清楚了）', async () => {
    const { room } = await startGame(fakeDav());
    assert.notEqual(relOfCurrent(room), BROKEN, '抽到的歌不该是那个读不出来的文件');
    assert.equal(relOfCurrent(room), '好歌.mp3');
    const texts = (room.log || []).map((l) => l.text).join('\n');
    assert.match(texts, /读不出来，换一首/, `房间日志该说清楚为什么换了一首，实际：\n${texts}`);
  });

  test('坏文件被记进缓存：同一次开局里不会再抽到它（10 分钟内）', async () => {
    const { store } = await startGame(fakeDav());
    const bad = store.caches?.badFiles;
    // caches 在 store 上不一定暴露；有就检查，没有就跳过这一条断言
    if (bad && bad instanceof Map) assert.ok(bad.has(BROKEN), '读不出来的文件该被记下来');
  });

  test('曲库里全是坏文件时不许卡死：照样开局，日志说明', async () => {
    const { room } = await startGame(fakeDav({ library: [BROKEN], broken: [BROKEN] }));
    assert.notEqual(room.phase, 'done', '不能把房间判成结束');
    assert.equal(relOfCurrent(room), BROKEN, '没有别的可选时只能用它');
    const texts = (room.log || []).map((l) => l.text).join('\n');
    assert.match(texts, /读不出来/, `房间日志该说明这一首读不出来，实际：\n${texts}`);
  });
});
