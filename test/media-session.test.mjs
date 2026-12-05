// GTS-29：房间页的系统媒体控制（锁屏 / 控制中心 / 耳机按键）—— ADR-0021。
//
// 缝：三处
//   ① js/room-page/media-session.mjs —— 房间页那套动作的语义（纯逻辑）；
//   ② js/room-page/ready-action.mjs —— 「进入下一首」按钮与锁屏「下一首」键的同一份口径；
//   ③ js/player.js 的 setMediaActions —— 注入口（递了用递的，没递是单机页原来那套）。
//
// 观察的是三件事：
//   ① 只有副歌阶段有反应：别的相位按了不响（音频照放、不弹提示）；
//   ② 暂停 / 继续改的是页面上那颗「暂停副歌」按钮的同一个显式状态；
//   ③ 下一首 = 房间里那颗「进入下一首」，只做「准备」这一个方向。
//
// 替身：不碰 DOM、不碰浏览器、不开真实曲库 ⇒ 直接在 node 里跑。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createMediaSession } from '../js/room-page/media-session.mjs';
import { readyInfo } from '../js/room-page/ready-action.mjs';

/* ---------- 替身：浏览器环境（播放器要碰 document / location / navigator.mediaSession）---------- */

globalThis.document = {
  body: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } },
  title: '',
};
globalThis.location = { href: 'https://gts.yep.plus/solo', origin: 'https://gts.yep.plus', protocol: 'https:' };
const handlers = new Map();     // mediaSession.setActionHandler 装上去的那些
const mediaSession = {
  metadata: null,
  playbackState: '',
  setActionHandler(name, fn) { handlers.set(name, fn); },
};
Object.defineProperty(globalThis, 'navigator', {
  value: { mediaSession }, configurable: true, writable: true,
});
globalThis.MediaMetadata = class {
  constructor(init) { Object.assign(this, init); }
};

const { createPlayer } = await import('../js/player.js');

/* ---------- 替身：一份快照 ---------- */

// 房里的人：单排页在 sides.solo，拍卖页在 sides.red / sides.blue
function mkState(phase, opts = {}) {
  const members = opts.members || [];
  return {
    phase,
    iLoaded: opts.iLoaded !== false,
    sides: {
      solo: { name: '所有人', members },
      red: { name: '红队', members: opts.red || [] },
      blue: { name: '蓝队', members: opts.blue || [] },
    },
  };
}

const soloHooks = { soloSideOf: (s) => (s && s.sides && s.sides.solo) || { members: [] } };

/* ---------- 替身：房间页那套媒体控制的运行环境 ---------- */

// 副歌运行时那半个（isPaused / pause / resume）—— 记下被叫了几次
function mkChorus() {
  const log = { pause: 0, resume: 0 };
  return {
    log,
    paused: false,
    isPaused() { return this.paused; },
    pause() { log.pause++; this.paused = true; },
    resume() { log.resume++; this.paused = false; },
  };
}

// 一整套媒体控制：返回 { media, log }，log.actions 是每次装上去的动作表
function mkMedia(state, opts = {}) {
  const log = { installs: [], actions: null, api: [] };
  const chorus = opts.chorus || mkChorus();
  const media = createMediaSession({
    getState: () => state,
    getPid: () => opts.pid || 'p1',
    getRoomId: () => opts.roomId || 'r1',
    api: (path, body) => { log.api.push({ path, body }); return Promise.resolve({ ok: true }); },
    chorus,
    hooks: opts.hooks || {},
    setActions: (t) => { log.actions = t; log.installs.push(t); },
  });
  return { media, log, chorus };
}

describe('GTS-29 · 系统媒体控制：只有副歌阶段有反应', () => {
  test('副歌阶段按「暂停」：改的是副歌那半个显式状态', () => {
    const { media, chorus } = mkMedia(mkState('chorus'));
    media.install();

    media.tableFor(mkState('chorus')).pause();

    assert.equal(chorus.log.pause, 1, '暂停该落到副歌运行时那半个状态上');
    assert.equal(chorus.log.resume, 0, '不该顺手调继续');
  });

  test('已经暂停着再按一次「暂停」：不重复动', () => {
    const { media, chorus } = mkMedia(mkState('chorus'));
    media.install();
    chorus.paused = true;

    media.tableFor(mkState('chorus')).pause();

    assert.equal(chorus.log.pause, 0, '已经停着了就别再停一次');
  });

  test('暂停着按「继续」：从暂停处接着放（同一个状态反方向）', () => {
    const { media, chorus } = mkMedia(mkState('chorus'));
    media.install();
    chorus.paused = true;

    media.tableFor(mkState('chorus')).play();

    assert.equal(chorus.log.resume, 1, '继续该走副歌运行时那半个状态');
    assert.equal(chorus.log.pause, 0, '不该反过来调暂停');
  });

  test('正放着按「继续」：什么都不做（不是开关）', () => {
    const { media, chorus } = mkMedia(mkState('chorus'));
    media.install();

    media.tableFor(mkState('chorus')).play();

    assert.equal(chorus.log.resume, 0, '正放着就别再放一遍');
    assert.equal(chorus.log.pause, 0, '也不该调暂停');
  });

  test('「停止」＝暂停（同一个状态，还能恢复）', () => {
    const { media, chorus } = mkMedia(mkState('chorus'));
    media.install();

    media.tableFor(mkState('chorus')).stop();

    assert.equal(chorus.log.pause, 1, '停止就是暂停');
  });

  test('别的相位（猜歌 / 结算 / 大厅）按了不响：音频照放、不弹提示', () => {
    for (const phase of ['guessing', 'done', 'lobby', 'starting']) {
      const { media, chorus } = mkMedia(mkState(phase));
      media.install();

      const t = media.tableFor(mkState(phase));
      t.pause();
      t.play();
      t.stop();

      assert.equal(chorus.log.pause, 0, `${phase} 阶段按暂停不该有反应`);
      assert.equal(chorus.log.resume, 0, `${phase} 阶段按继续不该有反应`);
    }
  });

  test('别的相位：「上一首」不提供、「下一首」那个键藏掉', () => {
    const { media } = mkMedia(mkState('guessing'));
    media.install();

    const t = media.tableFor(mkState('guessing'));
    assert.equal(t.previoustrack, null, '房间里没有「上一首」');
    assert.equal(t.nexttrack, null, '非副歌阶段那个键不该出现');
  });

  test('副歌阶段：「下一首」那个键在、「上一首」还是没有', () => {
    const { media } = mkMedia(mkState('chorus'));
    media.install();

    const t = media.tableFor(mkState('chorus'));
    assert.equal(typeof t.nexttrack, 'function', '副歌阶段该有「下一首」');
    assert.equal(t.previoustrack, null, '房间里没有「上一首」');
  });

  test('相位变了要重装动作表（否则「下一首」那个键不会自己消失）', () => {
    const state = mkState('guessing');
    const { media, log } = mkMedia(state);
    media.install(state);
    assert.equal(log.installs.length, 1, '装一次');

    assert.equal(media.sync(mkState('guessing')), false, '相位没变不重装');
    assert.equal(log.installs.length, 1, '相位没变不重装');

    assert.equal(media.sync(mkState('chorus')), true, '相位变了要重装');
    assert.equal(log.installs.length, 2, '重装一次');
    assert.equal(typeof log.actions.nexttrack, 'function', '副歌阶段该有「下一首」');
  });
});

describe('GTS-29 · 锁屏「下一首」＝房间里那颗「进入下一首」', () => {
  test('副歌阶段按「下一首」：只发「准备」这一个方向', async () => {
    const { media, log } = mkMedia(mkState('chorus'));
    media.install();

    media.tableFor(mkState('chorus')).nexttrack();

    assert.equal(log.api.length, 1, '该发一次请求');
    assert.equal(log.api[0].path, '/api/room/r1/ready');
    assert.deepEqual(log.api[0].body, { ready: true }, '只准备、不取消');
  });

  test('这一首还没加载完（iLoaded === false）：照样发准备', () => {
    // ADR-0017：页面上那颗按钮早就不被加载状态锁住了（中途加入的人没参与这一首，
    // 不该被卡、也不卡别人；服务端只等「这一首里的人」）⇒ 锁屏上的键跟按钮同一份口径，
    // 不然这里又变成「按了等于没按」。
    const { media, log } = mkMedia(mkState('chorus', { iLoaded: false }));
    media.install();

    media.tableFor(mkState('chorus', { iLoaded: false })).nexttrack();

    assert.equal(log.api.length, 1, '按钮能点，它就发');
    assert.equal(log.api[0].path, '/api/room/r1/ready');
    assert.deepEqual(log.api[0].body, { ready: true });
  });

  test('已经准备好了：当没按（不做成开关）', () => {
    const st = mkState('chorus', { members: [{ id: 'p1', ready: true }] });
    const { media, log } = mkMedia(st, { hooks: soloHooks });
    media.install(st);

    media.tableFor(st).nexttrack();

    assert.equal(log.api.length, 0, '已经准备好了就别再准备一次');
  });

  test('别的人准备好了、我没有：照样能准备（只认我那一条）', () => {
    const st = mkState('chorus', { members: [{ id: 'p2', ready: true }] });
    const { media, log } = mkMedia(st, { hooks: soloHooks });
    media.install(st);

    media.tableFor(st).nexttrack();

    assert.equal(log.api.length, 1, '我还没准备，该发请求');
  });

  test('拍卖页：两支队伍里谁准备了都算（房里的人 = 两队合起来）', () => {
    const st = mkState('chorus', { red: [{ id: 'p1', ready: true }] });
    const { media, log } = mkMedia(st);          // 没递 soloSideOf ⇒ 按两支队伍算
    media.install(st);

    media.tableFor(st).nexttrack();

    assert.equal(log.api.length, 0, '我在红队且已准备 ⇒ 当没按');
  });

  test('非副歌阶段：那个键压根没装（按不到）', () => {
    const { media, log } = mkMedia(mkState('guessing'));
    media.install();

    assert.equal(media.tableFor(mkState('guessing')).nexttrack, null, '那个键没装');
    assert.equal(log.api.length, 0, '不该发请求');
  });
});

describe('GTS-29 · 「进入下一首」按钮与锁屏那个键的同一份口径', () => {
  test('这一首没加载完：按钮不被锁住、照样能准备（ADR-0017）', () => {
    const info = readyInfo(mkState('chorus', { iLoaded: false }), 'p1', soloHooks);
    assert.equal(info.ready, false);
    assert.equal(info.buttonText, '进入下一首');
    assert.equal(info.canPrepare, true);
  });

  test('没准备：按钮写「进入下一首」、能准备', () => {
    const info = readyInfo(mkState('chorus'), 'p1', soloHooks);
    assert.equal(info.ready, false);
    assert.equal(info.buttonText, '进入下一首');
    assert.equal(info.canPrepare, true);
  });

  test('准备好了：按钮写「取消准备」（页面是开关），但「准备」这个方向不成立', () => {
    const st = mkState('chorus', { members: [{ id: 'p1', ready: true }] });
    const info = readyInfo(st, 'p1', soloHooks);
    assert.equal(info.ready, true);
    assert.equal(info.buttonText, '取消准备');
    assert.equal(info.canPrepare, false, '已经准备好了，不该再准备一次');
  });
});

/* ---------- 播放器那个注入口（js/player.js） ---------- */

describe('GTS-29 · 播放器那个注入口', () => {
  function el() {
    return {
      textContent: '', value: '', disabled: false,
      style: { setProperty() {}, removeProperty() {}, transform: '', opacity: '' },
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      getAttribute() { return null; },
      setAttribute() {},
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
    };
  }

  function fakeAudio() {
    const listeners = new Map();
    const emit = (type) => { for (const fn of [...(listeners.get(type) || [])]) fn({ type }); };
    return {
      src: '', readyState: 0, duration: 3, currentTime: 0, paused: true, seeking: false,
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

  function mkPlayer() {
    const els = {};
    for (const k of ['title', 'artist', 'album', 'era', 'durBadge', 'dur', 'start', 'status', 'next', 'prev',
      'play', 'chorus', 'platter', 'tonearm', 'tlEnd', 'tlHead', 'tlHover', 'tlPlayed', 'tlSeg',
      'tlStart', 'tlTip', 'tlTotal', 'tlTrack', 'tlWrap']) els[k] = el();
    const audio = fakeAudio();
    const pl = createPlayer({ els, audio, dav: null, getJamendo: async () => null, setStatus: () => {} });
    return { pl, els, audio };
  }

  test('没递动作：单机页原来那套照旧（播放 / 暂停 / 停止 / 上一首 / 下一首）', () => {
    handlers.clear();
    const { pl } = mkPlayer();
    pl.bind();

    for (const name of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack']) {
      assert.equal(typeof handlers.get(name), 'function', `${name} 该有单机页那套`);
    }
  });

  test('递了动作：用递的那套；哪一项是 null 那个键就不装', () => {
    handlers.clear();
    const { pl } = mkPlayer();
    const mine = { play: () => {}, pause: () => {}, stop: () => {}, previoustrack: null, nexttrack: () => {} };

    pl.setMediaActions(mine);

    assert.equal(handlers.get('play'), mine.play, 'play 该用递进来的');
    assert.equal(handlers.get('pause'), mine.pause);
    assert.equal(handlers.get('stop'), mine.stop);
    assert.equal(handlers.get('nexttrack'), mine.nexttrack);
    assert.equal(handlers.get('previoustrack'), null, 'null ⇒ 那个键不装（UA 就不显示它）');
  });

  test('递了 null ⇒ 回到单机页那套（单机页一行没改）', () => {
    handlers.clear();
    const { pl } = mkPlayer();
    pl.setMediaActions({ play: () => {}, pause: () => {}, stop: () => {}, previoustrack: null, nexttrack: () => {} });

    pl.setMediaActions(null);

    for (const name of ['play', 'pause', 'stop', 'previoustrack', 'nexttrack']) {
      assert.equal(typeof handlers.get(name), 'function', `${name} 该回到单机页那套`);
    }
  });

  test('bind 之前递也行（页面装配时先递、bind 后再装一遍同样的）', () => {
    handlers.clear();
    const { pl } = mkPlayer();
    const mine = { play: () => {}, pause: () => {}, stop: () => {}, previoustrack: null, nexttrack: () => {} };

    pl.setMediaActions(mine);
    pl.bind();

    assert.equal(handlers.get('play'), mine.play, 'bind 之后该还是递进来的那套');
    assert.equal(handlers.get('previoustrack'), null);
  });
});
