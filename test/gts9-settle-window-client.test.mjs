// GTS-9：结算页的表态窗口（客户端这一半，ADR-0035）。
//
// 缝：页面运行时的那两个公开接口 ——
//   createArena() 的 renderLobby(快照)（大厅里的「准备」键在结算阶段谁能按）
//   createArena() 的 renderSettle(快照)（结算浮层上的两个按钮与说明）
//   createArena() 的 tickExtra({state,left,now})（表态窗口的倒计时）
// 不开浏览器：window / els / hooks 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么这是毛病（不改会怎样）：
//   ① 大厅里的「准备」键以前一律按「房间不在大厅阶段就置灰」处理 ⇒
//      表了态「再来一局」的人回到大厅，按不了「准备」⇒ 下一局永远起不来；
//   ② 结算浮层上没人告诉他还剩几秒 ⇒ 30 秒窗口只能靠「突然被移出房间」才发现。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// arena.mjs 只在创建实例时读 window.innerWidth（分数榜默认展开与否）
globalThis.window = { innerWidth: 1200 };

const { createArena, createSoloView } = await import('../js/room-page/arena.mjs');

function mkText() {
  let value = '';
  return {
    get textContent() { return value; },
    set textContent(v) { value = String(v); },
    className: '',
    title: '',
    disabled: false,
    hidden: false,
    innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  };
}

function mkEls() {
  return {
    lmembers: mkText(),
    btnReady: mkText(),
    readyLine: mkText(),
    songCountView: mkText(),
    davState: mkText(),
    settleVeil: mkText(),
    settleTitle: mkText(),
    settleSides: mkText(),
    settleCols: mkText(),
    btnRematch: mkText(),
    btnQuitGame: mkText(),
    settleNote: mkText(),
    settleCount: mkText(),
    lobbyCount: mkText(),
  };
}

const member = (over = {}) => ({ id: 'pA', name: '甲', online: true, ready: false, ...over });

function mkArena(els, { pid = 'pA', backToLobby = false } = {}) {
  return createArena({
    mode: 'solo',
    els,
    hooks: {
      toast: {},
      getRoomId: () => 'room1234',
      getPid: () => pid,
      isBackToLobby: () => backToLobby,
      soloSideOf: (s) => s.sides.solo,
      view: createSoloView({
        els,
        pid: () => pid,
        clipDurationText: () => '20 秒',
        tempoText: () => '30 秒',
        soloSideOf: (s) => s.sides.solo,
      }),
    },
  });
}

// 结算阶段的快照：房间还在结算浮层下面，有人已经表了态
function settleSnap(over = {}) {
  return {
    phase: 'done',
    settled: true,
    totalSongs: 21,
    tempo: 'mid',
    soloDur: 20,
    playerScores: [],
    sides: { solo: { name: '所有人', members: [member(), member({ id: 'pB', name: '乙' })] } },
    rematch: { myVote: 'again', again: 1, quit: 0, waiting: 1, total: 2 },
    rematchDeadline: 1_700_000_030_000,
    ...over,
  };
}

describe('GTS-9 · ADR-0035：结算页的表态窗口（客户端）', () => {
  test('倒计时：结算页写「多少秒后自动离开房间」，大厅写「多少秒后没表态的人会被移出」', () => {
    const els = mkEls();
    const arena = mkArena(els);
    const s = settleSnap();

    arena.tickExtra({ state: s, left: false, now: 1_700_000_000_000 });
    assert.equal(els.settleCount.textContent, '⭕ 30 秒后自动离开房间');
    assert.equal(els.lobbyCount.textContent, '⭕ 30 秒后没表态的人会被移出房间');

    arena.tickExtra({ state: s, left: false, now: 1_700_000_012_000 });
    assert.equal(els.settleCount.textContent, '⭕ 18 秒后自动离开房间', '倒计时在走');
  });

  test('没有窗口（房间不在结算阶段）：两处都不写倒计时', () => {
    const els = mkEls();
    const arena = mkArena(els);

    arena.tickExtra({ state: settleSnap({ phase: 'lobby', rematchDeadline: 0 }), left: false, now: 1_700_000_000_000 });
    assert.equal(els.settleCount.textContent, '');
    assert.equal(els.lobbyCount.textContent, '');
  });

  test('大厅的「准备」键：表了态的人能按，没表态的人按不了', () => {
    const els = mkEls();
    const arena = mkArena(els, { pid: 'pA' });

    // 我选了「再来一局」⇒ 我在下一局里 ⇒ 能按「准备」
    arena.renderLobby(settleSnap());
    assert.equal(els.btnReady.disabled, false, '本局玩家能按「准备」');
    assert.equal(els.btnReady.textContent, '准备');
    assert.match(els.readyLine.textContent, /本局的人都准备好了就重开/, '要说清楚按下去会怎样');

    // 我没表态 ⇒ 我不在这一局里 ⇒ 按不了（键上写着在等什么）
    const els2 = mkEls();
    const arena2 = mkArena(els2, { pid: 'pC' });
    arena2.renderLobby(settleSnap({ rematch: { myVote: '', again: 1, quit: 0, waiting: 1, total: 2 } }));
    assert.equal(els2.btnReady.disabled, true, '没表态的人按不了「准备」');
    assert.equal(els2.btnReady.textContent, '等其他人表态');
  });

  test('大厅阶段照旧：准备键能按，写「大家都点准备就开始」', () => {
    const els = mkEls();
    const arena = mkArena(els);

    arena.renderLobby(settleSnap({ phase: 'lobby', settled: false, rematch: { myVote: '', again: 0, quit: 0, waiting: 0, total: 2 } }));
    assert.equal(els.btnReady.disabled, false);
    assert.equal(els.btnReady.textContent, '准备');
    assert.match(els.readyLine.textContent, /大家都点「准备」就开始/);
  });

  test('结算浮层：按钮叫「离开房间」，说明写清「再来一局」是参加下一局', () => {
    const els = mkEls();
    const arena = mkArena(els);

    arena.renderSettle(settleSnap());
    assert.equal(els.btnQuitGame.textContent, '离开房间');
    assert.equal(els.btnRematch.textContent, '已选择再来一局 ✓');
    assert.equal(els.btnRematch.disabled, true, '表过态的那颗不许再改');
    assert.match(els.settleNote.textContent, /再来一局.*参加下一局/, '说明要讲清「再来一局」是什么意思');
    assert.match(els.settleNote.textContent, /离开房间.*直接退出/, '说明要讲清「离开房间」是什么意思');
  });
});
