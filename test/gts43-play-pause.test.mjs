// GTS-43：单机页的播放键改成「暂停 / 继续」（ADR-0025）。
//
// 缝是播放器的公开接口：createPlayer() 的 playSegment / pausePlayback / resumePlayback /
// togglePlayback 与那颗键本身（#play）。
// 断言只看三件事：
//   ① 键的样子跟着状态走：▶ 播放 → ❚❚ 暂停 → ▶ 继续（图标、读屏标签、提示文字一起换）；
//   ② 暂停是显式状态：这一段还在，暂停的那几秒不算进这一段的时长，继续时从原处接着放；
//   ③ 房���日志里「都准备好了，但…」那句话的尾巴按模式写：拍卖带「等人数配平了再开始」，
//      单排不带（单排没有队伍，也没有「配平」这回事）。
//
// 替身：<audio>、页面元素、navigator.mediaSession、假 WebDAV —— 不开浏览器，也不需要真实曲库。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.document = {
  body: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
  title: '',
};
globalThis.location = { href: 'https://gts.yep.plus/', origin: 'https://gts.yep.plus', protocol: 'https:' };
const mediaHandlers = new Map();
const mediaSession = {
  metadata: null,
  setActionHandler(name, fn) { if (fn) mediaHandlers.set(name, fn); else mediaHandlers.delete(name); },
};
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaSession }, configurable: true, writable: true,
});
globalThis.MediaMetadata = class {
  constructor(init) { Object.assign(this, init); }
};

const { createPlayer } = await import('../js/player.js');
const { createRoomStore } = await import('../js/room.mjs');

// —— 替身 ——
function el() {
  const attrs = {};
  return {
    textContent: '', value: '', disabled: false,
    attrs,
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, transform: '', opacity: '' },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    setAttribute(k, v) { attrs[k] = String(v); },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener() {},
    removeEventListener() {},
  };
}

function fakeAudio() {
  const listeners = new Map();
  const emit = (type) => { for (const fn of [...(listeners.get(type) || [])]) fn({ type }); };
  return {
    src: '', readyState: 1, duration: 30, currentTime: 0, paused: true, seeking: false,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() { setTimeout(() => { this.readyState = 1; emit('loadedmetadata'); }, 0); },
    addEventListener(type, fn) {
      const a = listeners.get(type) || [];
      a.push(fn);
      listeners.set(type, a);
    },
    removeEventListener(type, fn) {
      const a = listeners.get(type) || [];
      const i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    setAttribute() {},
    removeAttribute() {},
    onerror: null,
  };
}

const SONG = { title: '一首歌', artist: '某人', album: '某辑', year: 2020, total: 30, src: '/x.mp3' };

function makePlayer() {
  const els = {};
  for (const k of ['title', 'artist', 'album', 'era', 'durBadge', 'dur', 'start', 'status', 'next', 'prev',
    'play', 'chorus', 'platter', 'tonearm', 'tlEnd', 'tlHead', 'tlHover', 'tlPlayed', 'tlSeg',
    'tlStart', 'tlTip', 'tlTotal', 'tlTrack', 'tlWrap']) els[k] = el();
  els.play.id = 'play';
  // 页面上那颗键的初始样子就写在 HTML 里（▶ 「播放」、data-face="idle" data-glyph="tri"）
  els.play.textContent = '▶';
  els.play.dataset.face = 'idle';
  els.play.dataset.glyph = 'tri';
  els.play.setAttribute('aria-label', '播放');
  els.dur.id = 'dur';
  els.start.id = 'start';
  const audio = fakeAudio();
  const statuses = [];
  const pl = createPlayer({
    els, audio, dav: null, getJamendo: async () => null,
    setStatus: (t) => { statuses.push(String(t)); },
  });
  return { pl, els, audio, statuses };
}

// 一首 30 秒的歌，从 0 秒起播 5 秒。
function startSegment({ pl, els }) {
  pl.state.song = { ...SONG };
  els.dur.value = '5';
  pl.playSegment();
}

describe('GTS-43 · 单机页的播放键是「暂停 / 继续」（ADR-0025）', () => {
  test('键的样子跟着状态走：▶ 播放 → ❚❚ 暂停 → ▶ 继续', (t) => {
    const { pl, els, audio } = makePlayer();
    t.after(() => pl.stopPlayback());   // 收干净（别把轮询定时器留在进程里）

    // 还没放：▶ 「播放」
    assert.equal(els.play.textContent, '▶');
    assert.equal(els.play.getAttribute('aria-label'), '播放');

    startSegment({ pl, els });
    assert.equal(els.play.textContent, '❚❚', '在放的时候该是暂停的样子');
    assert.equal(els.play.getAttribute('aria-label'), '暂停');
    assert.equal(els.play.dataset.tip, '暂停这一段', '提示文字也要跟着换');
    assert.equal(audio.paused, false);

    // 按暂停：▶ 「继续」
    assert.equal(pl.pausePlayback(), true);
    assert.equal(els.play.textContent, '▶');
    assert.equal(els.play.getAttribute('aria-label'), '继续');
    assert.equal(els.play.dataset.tip, '继续放这一段');
    assert.equal(audio.paused, true, '暂停就是不出声');

    // 再按一次：继续放
    assert.equal(pl.resumePlayback(), true);
    assert.equal(els.play.textContent, '❚❚');
    assert.equal(els.play.getAttribute('aria-label'), '暂停');
    assert.equal(audio.paused, false);
  });

  test('暂停的那一分钟不算进这一段的时长：这一段还在，继续时从原处接着放', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const { pl, els, audio } = makePlayer();

    startSegment({ pl, els });
    assert.ok(pl.state.seg, '该有一段在放');

    pl.pausePlayback();
    assert.equal(pl.state.paused, true);
    assert.equal(pl.state.stopTimer, null, '暂停时墙钟兜底该撤掉（不然这一段会被墙钟收掉）');

    // 暂停一分钟：墙钟要是还在跑，这一段早没了
    t.mock.timers.tick(60_000);
    assert.ok(pl.state.seg, '暂停期间这一段不该被收掉');
    assert.equal(els.play.textContent, '▶', '暂停期间键还是「继续」');
    assert.equal(els.play.getAttribute('aria-label'), '继续');

    // 继续：从原处接着放（播放头没被挪走）
    const at = audio.currentTime;
    pl.resumePlayback();
    assert.equal(audio.currentTime, at, '继续不该把播放头挪走');
    assert.ok(pl.state.stopTimer, '继续后墙钟兜底该重新排上');

    // 墙钟按播放头算：这一段还剩 5 秒 ⇒ 5 + 3 秒宽限后自己收掉
    t.mock.timers.tick(7_999);
    assert.ok(pl.state.seg, '还没到点不该收掉');
    t.mock.timers.tick(2);
    assert.equal(pl.state.seg, null, '到点该自己收掉这一段');
    assert.equal(els.play.textContent, '▶');
    assert.equal(els.play.getAttribute('aria-label'), '播放');
    assert.equal(pl.state.paused, false, '收段之后不算「暂停中」');
  });

  test('togglePlayback 是同一套三态：放 → 暂停 → 继续 → 放', (t) => {
    const { pl, els, audio } = makePlayer();
    t.after(() => pl.stopPlayback());
    pl.state.song = { ...SONG };
    els.dur.value = '5';

    pl.togglePlayback();                       // 没在放 ⇒ 放
    assert.equal(audio.paused, false);
    assert.equal(els.play.textContent, '❚❚');

    pl.togglePlayback();                       // 在放 ⇒ 暂停
    assert.equal(audio.paused, true);
    assert.equal(els.play.textContent, '▶');
    assert.equal(els.play.getAttribute('aria-label'), '继续');

    pl.togglePlayback();                       // 暂停着 ⇒ 继续
    assert.equal(audio.paused, false);
    assert.equal(els.play.textContent, '❚❚');

    pl.togglePlayback();                       // 又在放 ⇒ 暂停
    assert.equal(audio.paused, true);
    assert.equal(pl.state.seg.start, 0);
    assert.equal(pl.state.seg.len, 5, '暂停期间这一段还在（起点与时长都没变）');
  });

  // 图标挪位置按「形状」认，不按「状态」认（ADR-0025 的图标是文字字形，位置微调过）：
  // 暂停时图标也是三角 ▶；若样式表按 data-face 写规则，暂停就会拿到双竖条那套挪法
  // ⇒ 三角的位置又跑回没调过的地方（用户报过：刚进页面位置对，播一下再暂停就跑了）。
  test('挪位置按形状认，不按状态认：暂停时仍然是三角', (t) => {
    const { pl, els } = makePlayer();
    t.after(() => pl.stopPlayback());

    assert.equal(els.play.dataset.glyph, 'tri', '没在放 ⇒ 三角');
    startSegment({ pl, els });
    assert.equal(els.play.dataset.glyph, 'bars', '在放 ⇒ 双竖条');
    assert.equal(els.play.dataset.face, 'playing');

    pl.pausePlayback();
    assert.equal(els.play.dataset.glyph, 'tri', '暂停 ⇒ 还是三角（位置得跟没放时一样）');
    assert.equal(els.play.dataset.face, 'paused');
  });

  test('样式表：挪位置的规则按 data-glyph 写，不按 data-face 写', () => {
    const css = readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
    assert.ok(css.includes('.play[data-glyph="tri"] .picon'), '三角要有自己的挪法');
    assert.ok(css.includes('.play[data-glyph="bars"] .picon'), '双竖条要有自己的挪法');
    assert.equal(css.includes('[data-face="paused"] .picon'), false,
      '不能按状态挪位置：暂停时图标也是三角，按状态写会让它跑回没调过的地方');
  });

  test('锁屏上的「暂停」是暂停这一段（还能继续），「停止」才是收掉这一段', (t) => {    const { pl, els, audio } = makePlayer();
    t.after(() => pl.stopPlayback());
    pl.bind();                                 // bind 末尾装系统媒体控制那几个键

    startSegment({ pl, els });
    assert.ok(mediaHandlers.get('pause'), '锁屏上该有「暂停」这个动作');

    mediaHandlers.get('pause')();
    assert.equal(audio.paused, true, '锁屏「暂停」该真的停声');
    assert.ok(pl.state.seg, '锁屏「暂停」不该把这一段收掉');
    assert.equal(els.play.getAttribute('aria-label'), '继续');

    mediaHandlers.get('stop')();
    assert.equal(pl.state.seg, null, '锁屏「停止」才是收掉这一段');
    assert.equal(els.play.getAttribute('aria-label'), '播放');
  });
});

// —— 服务端：那句「都准备好了，但……」的尾巴按模式写 ——
function fakeDav({ duration = 200 } = {}) {
  return {
    hasDefault: () => true,
    createSession: async () => ({ sid: 'sid-test' }),
    listFiles: async () => ['一首歌.mp3'],
    readTitle: async () => ({ title: '测试歌', artist: '测试歌手', duration, durationEstimated: false, order: 'artist' }),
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
  const req = { method, headers };
  await store.handle(req, res, new URL(`http://test${path}`), body);
  return res;
}

async function readyLog(mode) {
  const store = createRoomStore(fakeDav(), null);
  const created = await call(store, 'POST', '/api/room', { name: '甲', mode });
  assert.equal(created.status, 200, `${mode} 房应该建得起来`);
  const { roomId, pid } = created.body;
  // 建房的人默认就是「已准备」（js/room/router.mjs 的建房那一支），
  // 所以这里明确传 ready:true（幂等），让「大家都准备好了」那一支真的走一遍。
  await call(store, 'POST', `/api/room/${roomId}/ready`, { ready: true }, pid);
  const room = store.rooms.get(roomId);
  const texts = room.log.map((x) => x.text);
  return texts;
}

describe('GTS-43 · 「都准备好了，但……」的尾巴按模式写', () => {
  test('单排模式：只有前半句（单排没有队伍，也没有「配平」这回事）', async () => {
    const texts = await readyLog('solo');
    const line = texts.find((t) => t.includes('都准备好了，但'));
    assert.ok(line, `该有一条「都准备好了，但…」的日志，实际：${JSON.stringify(texts)}`);
    assert.equal(line.includes('等人数配平了再开始'), false, `单排不该带那句尾巴：${line}`);
    assert.equal(line.includes('都准备好了，但'), true);
  });

  test('拍卖模式：尾巴还在（那边是两队要配平）', async () => {
    const texts = await readyLog('bid');
    const line = texts.find((t) => t.includes('都准备好了，但'));
    assert.ok(line, `该有一条「都准备好了，但…」的日志，实际：${JSON.stringify(texts)}`);
    assert.equal(line.includes('等人数配平了再开始'), true, `拍卖该带那句尾巴：${line}`);
  });
});
