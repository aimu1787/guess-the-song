// GTS-25：服务端把话里的歌名脱敏之后，页面只给写的人自己弹一句提示。
//
// 缝：js/room-page/arena.mjs（猜歌提交）+ js/room-page/wiring.mjs（聊天提交）
//     + js/room-page/toast.mjs 的 MASK_HINT + js/room-page/boot.mjs 挂的 showToast。
// 不开浏览器：DOM 是替身，替的是浏览器环境，不是产品代码。
//
// 判据（跟人问过才定的）：写的话被脱敏了 ⇒ 写的人自己知道一句「你这句话含歌名，已遮住」；
// 没被脱敏 ⇒ 不弹这句（别拿一句多余的提示打扰人）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// arena.mjs 造实例时读一次 window.innerWidth（分数榜默认展开与否）——Node 里没有 window
globalThis.window = { innerWidth: 1200 };

const { createArena } = await import('../js/room-page/arena.mjs');
const { bindEvents } = await import('../js/room-page/wiring.mjs');
const { MASK_HINT } = await import('../js/room-page/toast.mjs');

/* ------------------------------------------------------------------ *
 * 一、猜歌那一条路：arena.submitGuess()
 * ------------------------------------------------------------------ */

function mkArena(apiReply) {
  const els = { guessInput: { value: '', setSelectionRange() {} } };
  const toasts = [];
  const arena = createArena({
    mode: 'solo',
    els,
    hooks: {
      toast: {
        showToast: (text, opt) => toasts.push([text, opt && opt.tone]),
        pushLocalLine() {},
      },
      api: async () => apiReply,
      setStatus: () => {},
      renderChat: () => {},
      getRoomId: () => 'room-1',
      getState: () => null,
    },
  });
  return { arena, els, toasts };
}

describe('猜歌被脱敏时给写的人一句提示', () => {
  test('服务端说这条被遮了 ⇒ 弹一句「你这句话含歌名，已遮住」', async () => {
    const { arena, els, toasts } = mkArena({ ok: true, correct: false, masked: true });
    els.guessInput.value = '这歌是十年';
    await arena.submitGuess();
    // 猜错本来就有「不对，再想想」那条；脱敏的提示排在后面 ⇒ 提示条上显示的是它
    assert.equal(toasts.at(-1)[0], MASK_HINT);
  });

  test('没被遮 ⇒ 不弹那一句', async () => {
    const { arena, els, toasts } = mkArena({ ok: true, correct: false, masked: false });
    els.guessInput.value = '不知道';
    await arena.submitGuess();
    assert.ok(!toasts.some(([t]) => t === MASK_HINT));
  });
});

/* ------------------------------------------------------------------ *
 * 二、聊天那一条路：wiring 的聊天表单提交
 * ------------------------------------------------------------------ */

// 假的 document / window：只接住事件，谁注册了就记下来
function mkDom() {
  const handlers = { document: {}, window: {}, el: {} };
  const doc = { addEventListener(type, fn) { (handlers.document[type] ||= []).push(fn); } };
  const win = {
    innerWidth: 1280,
    addEventListener(type, fn) { (handlers.window[type] ||= []).push(fn); },
  };
  return { doc, win, handlers };
}

function mkWiring(apiReply) {
  const { doc, win, handlers } = mkDom();
  globalThis.document = doc;
  globalThis.window = win;

  // 每个元素都得像个能被 addEventListener 的节点（wiring.mjs 的 on() 直接调它）
  const el = (extra = {}) => ({
    hidden: false,
    addEventListener(type, fn) { (handlers.el[type] ||= []).push(fn); },
    ...extra,
  });
  const els = {
    status: el({ textContent: '' }),
    lobbyErr: el({ textContent: '' }),
    toast: el({ hidden: true }),
    settleVeil: el({ hidden: false }),
    floatPanel: el({ hidden: true }),
    chatGame: el({ scrollTop: 0, scrollHeight: 0 }),
    chatInGame: el({ value: '' }),
    chatFormGame: el(),
    scoreBoard: el({ hidden: true }),
  };

  const toasts = [];
  bindEvents({
    els,
    page: { state: null, leaveRoom() {}, setBackToLobby() {}, refresh() {} },
    hooks: {
      getRoomId: () => 'r1',
      getPid: () => 'p1',
      getState: () => null,
      getPlayer: () => null,
      api: async () => apiReply,
      setStatus: () => {},
      applyState: () => {},
      leaveRoom: () => {},
      submitGuess: () => {},
      onGuessHistoryKey: () => false,
      toggleChorusPause: () => {},
      syncToastBottom: () => {},
      pushLocalLine: () => {},
      renderChat: () => {},
      setSettleStopped: () => {},
      unlockSfx: () => {},
      isScoreOpen: () => false,
      isScoreInRoom: () => true,
      showScoreBoard: () => {},
      showFloatPanel: () => {},
      showToast: (text, tone) => toasts.push([text, tone]),
    },
    view: { homeHref: './solo' },
  });

  return { handlers, els, toasts };
}

async function submitChat(handlers) {
  const ev = { preventDefault() {} };
  for (const fn of handlers.el.submit || []) await fn(ev);
}

let savedDocument, savedWindow;

beforeEach(() => {
  savedDocument = globalThis.document;
  savedWindow = globalThis.window;
});

afterEach(() => {
  globalThis.document = savedDocument;
  globalThis.window = savedWindow;
});

describe('聊天被脱敏时给写的人一句提示', () => {
  test('服务端说这条被遮了 ⇒ 弹一句「你这句话含歌名，已遮住」', async () => {
    const { handlers, els, toasts } = mkWiring({ ok: true, masked: true });
    els.chatInGame.value = '这歌是十年';
    await submitChat(handlers);
    assert.deepEqual(toasts, [[MASK_HINT, 'warn']]);
    assert.equal(els.chatInGame.value, '');   // 发出去了就清空输入框
  });

  test('没被遮 ⇒ 不弹那一句', async () => {
    const { handlers, els, toasts } = mkWiring({ ok: true, masked: false });
    els.chatInGame.value = '随便说点什么';
    await submitChat(handlers);
    assert.deepEqual(toasts, []);
  });

  test('没发出去（服务端拒收）⇒ 也不弹那一句，字还给回输入框', async () => {
    const { handlers, els, toasts } = mkWiring({ ok: false, error: '说点什么吧' });
    els.chatInGame.value = '这歌是十年';
    await submitChat(handlers);
    assert.deepEqual(toasts, []);
    assert.equal(els.chatInGame.value, '这歌是十年');
  });
});
