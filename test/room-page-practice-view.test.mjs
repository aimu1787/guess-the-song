// GTS-14：练习房在页面上长什么样（ADR-0015）。
//
// 缝：页面运行时的公开接口 ——
//   createArena() 的 renderHeader(快照)（顶栏那一格写什么）
//   createArena() 的 renderScoreBoard(快照)（分数榜出不出现）
// 不开浏览器：window / els / hooks 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么这是毛病（写死的后果）：
//   ① 顶栏那一格写「0/21」—— 练习房没有首数上限，那个 21 根本没有意义（还把
//      「0」写出来，像坏了一样）。它得写「第 N 首」。
//   ② 分数榜弹出来 —— 一个人练没有分数，榜上是空的；右下角那颗分数按钮也不该在。
//   ③ 题长写死 —— 顶栏倒计时的封顶是「guessDeadline − guessStartAt」算出来的，
//      服务端给 30 秒就是 30 秒。客户端不许自己写死 60。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

// arena.mjs 只在创建实例时读 window.innerWidth（分数榜默认展开与否）
globalThis.window = { innerWidth: 1200 };

const { createArena } = await import('../js/room-page/arena.mjs');

const mkText = () => {
  let value = '';
  return {
    get textContent() { return value; },
    set textContent(v) { value = String(v); },
    className: '',
  };
};

const mkEls = () => ({
  songProgress: mkText(),
  phase: mkText(),
  scoreBoard: { hidden: false },
  btnScoreOpen: { hidden: false },
  btnScoreToggle: { hidden: false },
  scoreList: { innerHTML: '' },
});

const mkArena = (els) => createArena({
  mode: 'solo',
  els,
  hooks: {
    toast: {},                       // 提示条必须有（createArena 显式要求）
    getRoomId: () => 'room1234',      // 在房间里
    getPid: () => 'p1',
  },
});

describe('GTS-14 · 练习房在页面上长什么样（ADR-0015）', () => {
  test('顶栏：练习房写「第 N 首」，普通房写「第 N/M 首」', () => {
    const els = mkEls();
    const arena = mkArena(els);

    arena.renderHeader({ practice: true, tempo: 'short', totalSongs: 0, songIndex: 1, phase: 'guessing' });
    assert.equal(els.songProgress.textContent, '第 2 首', '练习房没有首数上限，只写第几首');

    arena.renderHeader({ practice: false, tempo: 'mid', totalSongs: 21, songIndex: 1, phase: 'guessing' });
    assert.equal(els.songProgress.textContent, '2/21', '普通房照旧写第几首 / 共几首');
  });

  test('分数榜：练习房不出现（面板与右下角那颗都不出现）', () => {
    const els = mkEls();
    const arena = mkArena(els);

    arena.renderScoreBoard({ practice: true, tempo: 'short', phase: 'guessing', playerScores: [{ id: 'p1', name: '我', points: 0, rank: 1 }] });
    assert.equal(els.scoreBoard.hidden, true, '练习房不该弹分数榜');
    assert.equal(els.btnScoreOpen.hidden, true, '右下角那颗分数按钮也不该在');
    assert.equal(els.btnScoreToggle.hidden, true, '分数榜上的收起按钮也不该在');
  });

  test('分数榜：普通房照旧出现（别把普通房也一起藏了）', () => {
    const els = mkEls();
    const arena = mkArena(els);

    arena.renderScoreBoard({ practice: false, tempo: 'mid', phase: 'guessing', playerScores: [{ id: 'p1', name: '我', points: 3, rank: 1 }] });
    assert.equal(els.scoreBoard.hidden, false, '普通房的分数榜照旧');
    assert.equal(els.btnScoreToggle.hidden, false, '展开时那颗收起按钮在');
  });
});
