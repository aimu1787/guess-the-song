// GTS-23：安卓手机上点一下聊天框的输入框，聊天框立刻缩回（于是根本没法打字）。
//
// 缝：页面事件接线（js/room-page/wiring.mjs 的 bindEvents）——
//   · 窄屏「点面板外面就收起」；
//   · 窄屏「变窄了 resize 也收起」。
// 替身：window（只有 innerWidth / innerHeight / addEventListener）、document（只有 addEventListener、
// body.classList、activeElement）、els、hooks。替的是浏览器环境，不是产品代码。
//
// 为什么这是安卓特有的：安卓上点输入框会弹软键盘 ⇒ 视口高度变了 ⇒ 浏览器发一次 resize
// （iOS 上不发软键盘那次 resize，只有 visualViewport 变）。所以「手机上 resize 一来就收起」
// 这条规则会把玩家刚点开的聊天框收掉。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

/* —— 浏览器的替身：只留接线真正用到的那几样 —— */
const winListeners = new Map();
globalThis.window = {
  innerWidth: 390,          // 手机竖屏宽度（窄屏）
  innerHeight: 844,
  addEventListener(type, fn) {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  },
};
globalThis.document = {
  body: { classList: { toggle() {}, add() {}, remove() {} } },
  activeElement: null,      // 谁在拿焦点（接线里用来判断「正在这块面板里打字」）
  addEventListener() {},
};

const { bindEvents } = await import('../js/room-page/wiring.mjs');

const fire = (type) => { for (const fn of winListeners.get(type) || []) fn({ type }); };

/**
 * 装一套接线，返回「面板开没开」的探针。
 * @param {object} o
 * @param {boolean} [o.floatOpen] 聊天框一开始开着吗
 * @param {boolean} [o.scoreOpen] 分数榜一开始开着吗
 * @param {boolean} [o.typing]   一开始就当焦点在聊天框的输入框里
 */
function mkWiring({ floatOpen = true, scoreOpen = false, typing = false } = {}) {
  // 每个元素替身都带一个空的 addEventListener：接线只往元素上挂监听，不会真的触发
  const el = (props = {}) => ({ addEventListener() {}, contains: () => false, ...props });
  const chatInput = el({ id: 'chatInGame' });
  const els = {
    floatPanel: el({ hidden: !floatOpen, contains: (n) => n === chatInput }),
    scoreBoard: el({ hidden: !scoreOpen }),
    toast: el({ hidden: true }),
    chatGame: el({ scrollTop: 0, scrollHeight: 0 }),
    btnFloatOpen: el({ hidden: floatOpen }),
    btnFloatToggle: el({ hidden: !floatOpen }),
    btnScoreOpen: el({ hidden: scoreOpen }),
    btnScoreToggle: el({ hidden: !scoreOpen }),
  };
  globalThis.document.activeElement = typing ? chatInput : null;
  const calls = [];
  const hooks = {
    showFloatPanel: (open) => { calls.push(['float', open]); els.floatPanel.hidden = !open; },
    showScoreBoard: (open) => { calls.push(['score', open]); els.scoreBoard.hidden = !open; },
    isScoreOpen: () => scoreOpen,
    syncToastBottom() {}, unlockSfx() {}, renderChat() {}, pushLocalLine() {}, setStatus() {},
    getRoomId: () => 'r1', getPid: () => 'p1', getState: () => null, api: async () => ({}),
  };
  bindEvents({ els, page: { state: null, setBackToLobby() {}, refresh() {} }, hooks, view: {} });
  return { els, calls, hooks, chatInput };
}

describe('GTS-23 · 聊天框在手机上被输入框的键盘收掉', () => {
  test('安卓弹键盘（只是视口高度变了）：聊天框不许缩回', () => {
    const { els, calls } = mkWiring({ floatOpen: true });

    // 点输入框 → 软键盘弹出来 → 视口高度从 844 变成 400（宽度没变）
    globalThis.window.innerHeight = 400;
    fire('resize');

    assert.equal(
      els.floatPanel.hidden, false,
      '聊天框被收掉了：安卓上一点输入框弹键盘就会来一次 resize，宽度其实没变',
    );
    assert.ok(
      !calls.some(([who, open]) => who === 'float' && open === false),
      `不该有人去收聊天框，实际：${JSON.stringify(calls)}`,
    );
  });

  test('安卓弹键盘（页面被放大导致宽度也变了）：聊天框照样不许缩回', () => {
    const { els } = mkWiring({ floatOpen: true });

    // 输入框字号小 ⇒ 安卓聚焦时会把页面放大 ⇒ innerWidth 也会变（390 → 300）
    globalThis.window.innerWidth = 300;
    globalThis.window.innerHeight = 400;
    fire('resize');

    assert.equal(els.floatPanel.hidden, false, '聊天框被收掉了：聚焦输入框引起的宽度变化不算「变窄」');
  });

  test('真的从宽屏变窄了：聊天框照旧要收（这是窄屏规则本来的意思）', () => {
    globalThis.window.innerWidth = 1200;    // 先是宽屏
    globalThis.window.innerHeight = 900;
    const { els, calls } = mkWiring({ floatOpen: true });

    // 窗口被拖窄了 ⇒ 跨过 900 这条线 ⇒ 两块都得收起来（不然压住中间）
    globalThis.window.innerWidth = 800;
    fire('resize');

    assert.equal(els.floatPanel.hidden, true, '宽屏变窄屏时聊天框应该收起来');
    assert.ok(calls.some(([who, open]) => who === 'float' && open === false));
  });

  test('正在聊天框里打字时变窄：这块不收（收了输入框就失焦、丢半句话）', () => {
    globalThis.window.innerWidth = 1200;
    globalThis.window.innerHeight = 900;
    const { els } = mkWiring({ floatOpen: true, typing: true });

    globalThis.window.innerWidth = 800;
    fire('resize');

    assert.equal(els.floatPanel.hidden, false, '正在输入的聊天框被收走了');
  });

  test('窄 → 宽 → 再窄：第二次跨线仍然收（记的是上一次的宽度，不是首次宽度）', () => {
    globalThis.window.innerWidth = 800;     // 先是窄屏
    globalThis.window.innerHeight = 900;
    const { els, calls } = mkWiring({ floatOpen: true });

    globalThis.window.innerWidth = 1200;   // 拉宽
    fire('resize');
    assert.equal(els.floatPanel.hidden, false, '拉宽不该收');

    globalThis.window.innerWidth = 700;    // 再拉窄 ⇒ 又跨过 900
    fire('resize');
    assert.equal(els.floatPanel.hidden, true, '第二次跨线应该收');
    assert.ok(calls.some(([who, open]) => who === 'float' && open === false));
  });
});
