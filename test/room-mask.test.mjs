// GTS-25：聊天与猜错日志里的歌名，由服务端脱敏（ADR-0026）。
//
// 缝：
//   · 纯函数 maskText()（js/room/mask.mjs）—— 命中口径只有一套，跟猜歌判定同一套归一。
//   · 房间门面的公开接口（createRoomStore 的 handle / snapshot）—— 聊天与猜歌两条出口。
//
// 背景：揭底之前，房里任何人说出的歌名都会广播给所有人、还落进 SQLite ⇒ 等于剧透。
// 客户端手上没有歌名可比对（快照里 song 恒为 null），所以脱敏只能在服务端做。
//
// 假时钟：同 test/room-early-chorus.test.mjs —— 把 Date.now 替掉，好让开场倒计时一次 tick 就到。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { maskText, titleNeedles } from '../js/room/mask.mjs';
import { createRoomStore } from '../js/room.mjs';
import { openStore } from '../js/store.mjs';
import { COUNTDOWN_MS } from '../js/room-protocol.mjs';

// —— 假 WebDAV：只提供房间流程用到的那几个方法 ——
function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试乐队', duration, order: 'artist' }),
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
  const headers = {};
  if (pid) {
    headers['x-player-id'] = pid;
    // 凭据（ADR-0030）：服务端只认凭据认人 ⇒ 从房里那个座位上取一张带上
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

// 造一个单排房间并推进到「猜歌阶段已在跑」（当前歌的歌名 = 测试歌）
async function soloRoom() {
  const store = openStore(':memory:');
  const roomStore = createRoomStore(fakeDav(), store);
  const created = await call(roomStore, 'POST', '/api/room', {
    name: '甲', mode: 'solo', soloDur: 3, totalSongs: 1,
  });
  assert.equal(created.status, 200, '建房应该成功');
  const roomId = created.body.roomId;
  const pidA = created.body.pid;

  const joined = await call(roomStore, 'POST', `/api/room/${roomId}/join`, { name: '乙' }, pidA);
  assert.equal(joined.status, 200, '进房应该成功');
  const pidB = joined.body.pid;

  await call(roomStore, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pidB);
  advance(COUNTDOWN_MS + 10);          // 开场倒计时数完
  await roomStore.tick();
  await call(roomStore, 'POST', `/api/room/${roomId}/loaded`, {}, pidA);
  await call(roomStore, 'POST', `/api/room/${roomId}/loaded`, {}, pidB);
  await roomStore.tick();              // ⇒ 开赛（猜歌阶段）
  const room = roomStore.rooms.get(roomId);
  assert.equal(room.phase, 'guessing', '房间应该在猜歌阶段');
  return {
    roomStore, store, room, roomId, pidA, pidB,
    snap: (pid) => roomStore.snapshot(room, pid),
  };
}

describe('GTS-25 · 纯函数：maskText —— 话里的歌名换成方块', () => {
  test('写出歌名就命中：命中的那一段换成方块，个数跟原文一样', () => {
    const r = maskText('这歌是十年', '十年', '陈奕迅');
    assert.equal(r.hit, true);
    assert.equal(r.text, '这歌是■■');
  });

  test('含而不等也算命中（判定严是为了判分准，脱敏松是为了不漏）', () => {
    assert.equal(maskText('十年后', '十年', '陈奕迅').text, '■■后');
    assert.equal(maskText('我猜是蓝莲花吧', '蓝莲花', '许巍').text, '我猜是■■■吧');
  });

  test('只有歌名才遮：歌手照常显示', () => {
    const r = maskText('这是周杰伦的歌', '十年', '周杰伦');
    assert.equal(r.hit, false);
    assert.equal(r.text, '这是周杰伦的歌');
  });

  test('繁简、全角半角、大小写都算同一个歌名（跟猜歌判定同一套归一）', () => {
    assert.equal(maskText('藍蓮花真美', '蓝莲花', '许巍').text, '■■■真美');
    assert.equal(maskText('这歌是ＢＬＵＥ', 'blue', '许巍').text, '这歌是■■■■');
    assert.equal(maskText('这歌是Blue', 'blue', '许巍').text, '这歌是■■■■');
  });

  test('歌名是「歌手 - 歌名」那种形状：歌名那半截算命中，只写歌手不算', () => {
    assert.equal(maskText('歌名是七里香', '周杰伦 - 七里香', '周杰伦').text, '歌名是■■■');
    const onlyArtist = maskText('这是周杰伦的歌', '周杰伦 - 七里香', '周杰伦');
    assert.equal(onlyArtist.hit, false, '只写歌手不该算命中');
    assert.equal(onlyArtist.text, '这是周杰伦的歌');
  });

  test('短歌名也照遮（没有豁免这条规则）', () => {
    assert.equal(maskText('这歌是十', '十', '陈奕迅').text, '这歌是■');
  });

  test('同一条消息里命中多处都遮', () => {
    assert.equal(maskText('十年还有十年', '十年', '陈奕迅').text, '■■还有■■');
  });

  test('括号里的内容不算歌名（跟猜歌判定同一条规则）', () => {
    assert.deepEqual(titleNeedles('七里香 (Live)', '周杰伦'), ['七里香']);
    assert.equal(maskText('这歌是七里香 (Live)', '七里香 (Live)', '周杰伦').text, '这歌是■■■ (Live)');
  });

  test('歌名是空的就没什么可遮的', () => {
    assert.deepEqual(maskText('随便说点什么', '', '周杰伦'), { text: '随便说点什么', hit: false });
  });
});

describe('GTS-25 · 房间：聊天与猜错日志在揭底之前脱敏', () => {
  before(() => { Date.now = () => fakeNow; });
  after(() => { Date.now = realNow; });

  test('聊天里带歌名：回应带 masked 标记，房里所有人看到同一份脱敏版', async () => {
    const { roomStore, roomId, pidA, pidB, snap } = await soloRoom();

    const sent = await call(roomStore, 'POST', `/api/room/${roomId}/chat`, { text: '这歌是测试歌' }, pidA);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.masked, true, '服务端要说一句「这句被遮了」');
    assert.equal(sent.body.state.chat.at(-1).text, '这歌是■■■', '快照里的聊天是脱敏版');

    const other = snap(pidB).chat.at(-1).text;
    assert.equal(other, '这歌是■■■', '别人看到的也是同一份（不是各发各的）');
  });

  test('聊天里只写歌手：不遮，也不给 masked 标记', async () => {
    const { roomStore, roomId, pidA, snap } = await soloRoom();

    const sent = await call(roomStore, 'POST', `/api/room/${roomId}/chat`, { text: '这是测试乐队的歌' }, pidA);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.masked, false);
    assert.equal(snap(pidA).chat.at(-1).text, '这是测试乐队的歌');
  });

  test('猜错日志里的歌名也遮（那是给全房看的）', async () => {
    const { roomStore, roomId, pidA, snap } = await soloRoom();

    const r = await call(roomStore, 'POST', `/api/room/${roomId}/guess`, { text: '这歌是测试歌' }, pidA);
    assert.equal(r.status, 200);
    assert.equal(r.body.correct, false);
    assert.equal(r.body.masked, true);
    const line = snap(pidA).log.at(-1).text;
    assert.equal(line, '甲 猜「这歌是■■■」，不对');
  });

  test('落盘的那份也是脱敏版（SQLite 里不留剧透）', async () => {
    const { roomStore, store, roomId, pidA } = await soloRoom();

    await call(roomStore, 'POST', `/api/room/${roomId}/chat`, { text: '这歌是测试歌' }, pidA);
    await call(roomStore, 'POST', `/api/room/${roomId}/guess`, { text: '这歌是测试歌' }, pidA);
    roomStore.flush();                       // 攒脏的房间在这儿写盘

    const rec = store.roomsAll().find((r) => r.id === roomId);
    assert.ok(rec, '房间应该已经落盘');
    const saved = JSON.parse(rec.json);
    assert.equal(saved.chat.at(-1).text, '这歌是■■■');
    assert.equal(saved.log.at(-1).text, '甲 猜「这歌是■■■」，不对');
    assert.ok(!rec.json.includes('测试歌'), '落盘的 JSON 里不该出现歌名');
  });

  test('揭底之后不再遮（歌名本来就公开了，再遮是白遮）', async () => {
    const { roomStore, roomId, pidA, pidB, snap } = await soloRoom();

    // 房里两人都答对 ⇒ 进副歌 ⇒ 揭底
    const right = await call(roomStore, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidA);
    assert.equal(right.body.correct, true);
    await call(roomStore, 'POST', `/api/room/${roomId}/guess`, { text: '测试歌' }, pidB);
    assert.equal(snap(pidA).phase, 'chorus', '应该进副歌了（歌名已公开）');

    const sent = await call(roomStore, 'POST', `/api/room/${roomId}/chat`, { text: '这歌是测试歌' }, pidA);
    assert.equal(sent.body.masked, false);
    assert.equal(snap(pidA).chat.at(-1).text, '这歌是测试歌');
  });
});
