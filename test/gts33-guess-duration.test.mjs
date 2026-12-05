// GTS-33：猜歌时长可调（ADR-0023）。
//
// 缝：两处
//   ① 服务端房间门面（createRoomStore() 的 handle / snapshot）：建房时送**档位名**，
//      服务端查表给题长与段长；客户端送的数字（roundMs / segmentMs）不被采纳；
//      旧房间记录（落盘里的 'normal' / 'practice'）恢复时翻译成新的档位 + 练习标记。
//   ② 客户端的两句文案（js/room-page/boot.mjs 的 clipDurationText / tempoText）
//      与 solo.html 的下拉标记。
// 不开浏览器：DOM 替身只有读 HTML 标记那部分需要。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRoomStore } from '../js/room.mjs';
import { restoreTempo, isPractice, segmentCount } from '../js/room/state.mjs';
import { SOLO_TEMPOS, SOLO_DEFAULT_TEMPO } from '../js/room-protocol.mjs';
import { clipDurationText, tempoText } from '../js/room-page/boot.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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

// 建房 → 拿建房响应里的快照
async function buildRoom(body = {}) {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', { name: '甲', mode: 'solo', soloDur: 3, ...body });
  assert.equal(created.status, 200, '建房应该成功');
  return { store, roomId: created.body.roomId, s: created.body.state };
}

describe('GTS-33 · 猜歌时长的三档（服务端查表）', () => {
  test('三档：短 30/10、中 45/15、长 60/20', () => {
    assert.deepEqual(SOLO_TEMPOS.short, { roundMs: 30000, segmentMs: 10000 });
    assert.deepEqual(SOLO_TEMPOS.mid, { roundMs: 45000, segmentMs: 15000 });
    assert.deepEqual(SOLO_TEMPOS.long, { roundMs: 60000, segmentMs: 20000 });
  });

  test('一题恒 3 段：段数是「题长 ÷ 段长」推出来的，不是写死的', () => {
    for (const key of Object.keys(SOLO_TEMPOS)) {
      const beat = SOLO_TEMPOS[key];
      assert.equal(segmentCount({ roundMs: beat.roundMs, segmentMs: beat.segmentMs }), 3,
        `${key} 档应当是 3 段`);
    }
  });

  test('建房送档位名 ⇒ 快照里是那一档的题长与段长', async () => {
    for (const key of Object.keys(SOLO_TEMPOS)) {
      const { s } = await buildRoom({ tempo: key });
      assert.equal(s.tempo, key, '快照带上档位名');
      assert.equal(s.roundMs, SOLO_TEMPOS[key].roundMs, `${key} 档的题长`);
      assert.equal(s.segmentMs, SOLO_TEMPOS[key].segmentMs, `${key} 档的段长`);
    }
  });

  test('新建房默认中档（45 秒 / 每段 15 秒）', async () => {
    const { s } = await buildRoom();
    assert.equal(SOLO_DEFAULT_TEMPO, 'mid', '默认档是中');
    assert.equal(s.tempo, 'mid');
    assert.equal(s.roundMs, 45000);
    assert.equal(s.segmentMs, 15000);
  });

  test('客户端送的时长数字不被采纳（只认档位名）', async () => {
    const { s } = await buildRoom({ tempo: 'mid', roundMs: 999000, segmentMs: 999000 });
    assert.equal(s.roundMs, 45000, 'roundMs 由服务端的表给');
    assert.equal(s.segmentMs, 15000, 'segmentMs 由服务端的表给');
  });

  test('不认识的档位名落回默认（中档），不炸', async () => {
    const { s } = await buildRoom({ tempo: 'turbo' });
    assert.equal(s.tempo, 'mid');
    assert.equal(s.roundMs, 45000);
  });

  test('练习房照建房时选的那一档走（它只是玩法不同，不是不计时长）', async () => {
    const { s } = await buildRoom({ practice: true, tempo: 'long' });
    assert.equal(s.practice, true, '快照带上练习模式标记');
    assert.equal(s.tempo, 'long', '选了长档就是长档');
    assert.equal(s.roundMs, 60000);
    assert.equal(s.segmentMs, 20000);
  });

  test('练习房不送档位就是默认中档（45 秒 / 每段 15 秒）', async () => {
    const { s } = await buildRoom({ practice: true });
    assert.equal(s.tempo, SOLO_DEFAULT_TEMPO);
    assert.equal(s.roundMs, 45000);
    assert.equal(s.segmentMs, 15000);
  });
});

describe('GTS-33 · 旧房间按老节奏恢复', () => {
  test("'normal' ⇒ 长档 60 秒（老房保留原来的节奏，不拿新默认改它）", () => {
    const t = restoreTempo('normal', false);
    assert.equal(t.tempo, 'long');
    assert.equal(t.practice, false);
  });

  test("'practice' ⇒ 短档 + 练习标记（老的练习房还是 30 秒）", () => {
    const t = restoreTempo('practice', false);
    assert.equal(t.tempo, 'short');
    assert.equal(t.practice, true);
  });

  test('新档位名原样恢复，非法值落回默认', () => {
    assert.deepEqual(restoreTempo('mid', false), { tempo: 'mid', practice: false });
    assert.deepEqual(restoreTempo('turbo', false), { tempo: SOLO_DEFAULT_TEMPO, practice: false });
  });

  test('isPractice 只看标记，不看档位名', () => {
    assert.equal(isPractice({ practice: true, tempo: 'short' }), true);
    assert.equal(isPractice({ practice: false, tempo: 'short' }), false);
    assert.equal(isPractice({}), false);
  });
});

describe('GTS-33 · 客户端的文案与控件', () => {
  test('片段时长：短/中/长 = 每段 1 / 3 / 5 秒', () => {
    assert.equal(clipDurationText(1), '短（每段 1 秒）');
    assert.equal(clipDurationText(3), '中（每段 3 秒）');
    assert.equal(clipDurationText(5), '长（每段 5 秒）');
  });

  test('猜歌时长：档位名 + 快照里的题长', () => {
    assert.equal(tempoText({ tempo: 'short', roundMs: 30000 }), '短（30 秒）');
    assert.equal(tempoText({ tempo: 'mid', roundMs: 45000 }), '中（45 秒）');
    assert.equal(tempoText({ tempo: 'long', roundMs: 60000 }), '长（60 秒）');
  });

  test('快照里没有题长时退回服务端那张表（页面不写死秒数）', () => {
    assert.equal(tempoText({ tempo: 'mid' }), '中（45 秒）');
    assert.equal(tempoText({}), '中（45 秒）');
  });

  test('solo.html 上有「猜歌时长」下拉与「片段时长」三个选项', () => {
    const html = fs.readFileSync(path.join(ROOT, 'solo.html'), 'utf8');
    assert.match(html, /id="soloTempo"/, '建房卡片上有猜歌时长下拉');
    assert.match(html, /猜歌时长/, '下拉旁边写着「猜歌时长」');
    assert.match(html, /id="soloDur"/, '有片段时长下拉');
    assert.match(html, /片段时长/, '下拉旁边写着「片段时长」');
    assert.match(html, /短（每段 1 秒）/, '片段时长改成「每段 x 秒」的说法');
    assert.match(html, /中（每段 3 秒）/);
    assert.match(html, /长（每段 5 秒）/);
    assert.doesNotMatch(html, /播放难度/, '老叫法不许留在页面上');
  });
});
