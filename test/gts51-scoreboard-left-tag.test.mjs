// GTS-51：计分板上「离场的人」长什么样（ADR-0032）。
//
// 缝：js/room-page/scoreboard.mjs 的 renderScoreBoard —— 它把快照里的 playerScores 画成
// 左下角那个分数榜。观察的是每行前面那个在线标记（小圆点 .tagon）和名字后面那个
// 「已离场」标签（.sb-tag）在不在、颜色对不对。
// 不开浏览器：innerHTML 是个字符串，替身只收字符串。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { renderScoreBoard } = await import('../js/room-page/scoreboard.mjs');

function mkEls() {
  return {
    scoreBoard: { hidden: false },
    btnScoreOpen: { hidden: false },
    btnScoreToggle: { hidden: false },
    scoreList: { innerHTML: '' },
  };
}

// 一份快照里的一行（服务端 standingsOf 给的形状）
function row(over = {}) {
  return { id: '', name: '小明', side: 'solo', points: 6, correct: 1, timeMs: 12000, rank: 1, online: true, left: false, ...over };
}

describe('GTS-51 · ADR-0032：计分板上的在线标记与「已离场」标签', () => {
  test('在房间里的人：前面挂亮的在线点，没有「已离场」标签', () => {
    const els = mkEls();
    renderScoreBoard({ phase: 'chorus', playerScores: [row({ id: 'p1', name: '小明' })] }, { els, pid: 'p1', roomId: 'r1', open: true });
    const html = els.scoreList.innerHTML;
    assert.match(html, /class="tagon "/, '在房间里 ⇒ 亮的在线点（没有 off）');
    assert.doesNotMatch(html, /已离场/, '在房间里的人不该挂「已离场」');
    assert.match(html, /小明/, '名字还在');
  });

  test('离场的人：前面挂灰点，名字后面挂「已离场」标签，分还在', () => {
    const els = mkEls();
    renderScoreBoard({ phase: 'chorus', playerScores: [row({ id: '', name: '小明', online: false, left: true })] }, { els, pid: 'p1', roomId: 'r1', open: true });
    const html = els.scoreList.innerHTML;
    assert.match(html, /class="tagon off"/, '离场了 ⇒ 灰点');
    assert.match(html, /<span class="sb-tag">已离场<\/span>/, '名字后面挂「已离场」标签');
    assert.match(html, /<span class="sb-pt">6<\/span>/, '分没丢');
  });

  test('掉线（还在房间里、只是没连上）：灰点，但不标「已离场」', () => {
    const els = mkEls();
    renderScoreBoard({ phase: 'chorus', playerScores: [row({ id: 'p2', name: '小红', online: false, left: false })] }, { els, pid: 'p1', roomId: 'r1', open: true });
    const html = els.scoreList.innerHTML;
    assert.match(html, /class="tagon off"/, '没连上 ⇒ 灰点');
    assert.doesNotMatch(html, /已离场/, '还在房间里的人只是掉线，不算离场');
  });

  test('拍卖页：离场的人挂在他原来那支队的颜色上', () => {
    const els = mkEls();
    renderScoreBoard(
      { phase: 'chorus', playerScores: [row({ id: '', name: '小明', side: 'red', online: false, left: true })] },
      { els, pid: 'p1', roomId: 'r1', open: true, withSide: true },
    );
    assert.match(els.scoreList.innerHTML, /class="sb-name red"/, '还是红的');
  });

  test('还没进房间：榜子收起来，列表清空', () => {
    const els = mkEls();
    const inRoom = renderScoreBoard({ phase: 'lobby', playerScores: [] }, { els, pid: '', roomId: '', open: true });
    assert.equal(inRoom, false);
    assert.equal(els.scoreList.innerHTML, '');
    assert.equal(els.scoreBoard.hidden, true);
  });
});
