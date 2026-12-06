// ADR-0041：结算里点了「再来一局」之后，房间真的重开了 ⇒ 页面不该再停在大厅。
//
// 缝：页面运行时的公开接口 —— createRoomPage() 的 applyState(快照)。
// 观察的是「这一页显示的是大厅还是比赛页」：els.lobby / els.arena 的显隐。
// 不开浏览器：els 与 hooks 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试（线上实测出来的毛病）：
//   结算里点了「再来一局」，客户端就把自己切回大厅等着（ADR-0035 的口径：
//   「房间还停在 done ⇒ 先回大厅等大家都表完态」）。
//   但服务端那边，「复位」和「开播」是**同一个请求**里做的
//   （js/room/actions-play.mjs 的 ready：dropNonVoters → resetForNext → startGame）
//   ⇒ 客户端**只收到**一份 phase='starting' 的快照，中间没有 phase='lobby'。
//   旧口径只在看到 phase='lobby' 时才把「回大厅」这个标记清掉 ⇒ 标记粘住
//   ⇒ 歌已经在放了，页面还杵在大厅里。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

const { createRoomPage } = await import('../js/room-page/page.mjs');

function mkText() {
  const el = {
    textContent: '',
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
  };
  return el;
}

function mkPage(mode = 'solo') {
  const els = {
    status: mkText(),
    countdown: mkText(),
    lobby: { hidden: true },
    arena: { hidden: true },
    mhead: { hidden: true },
  };
  const page = createRoomPage({
    mode,
    els,
    hooks: {
      getPid: () => 'p1',
      getRoomId: () => 'r1',
      updateCountVeil: () => {},
      renderHeader: () => {},
      renderScoreBoard: () => {},
      renderChat: () => {},
      playLogSfx: () => {},
      renderLobby: () => {},
      renderArena: () => {},
      renderSettle: () => {},
      syncPlayback: () => {},
      maybeReplayTogether: () => {},
      getMyRematchVote: () => '',
      isInRoom: () => true,
      tickExtra: () => {},
    },
  });
  return { page, els };
}

// 单人局的结算：房间还停在副歌（phase='chorus' + settled=true）
const settledChorus = (myVote = 'again') => ({
  phase: 'chorus', settled: true, id: 'r1', songId: 's1',
  rematch: { myVote }, serverNow: Date.now(),
});

describe('ADR-0041 · 再来一局：房间重开了就别再停在大厅', () => {
  test('结算里点了「再来一局」⇒ 先回大厅等着', () => {
    const { page, els } = mkPage();
    page.applyState(settledChorus('again'));
    assert.equal(els.lobby.hidden, false, '点了「再来一局」就该回大厅等别人');
    assert.equal(els.arena.hidden, true);
  });

  test('服务端把「复位」和「开播」挤在一个请求里 ⇒ 只收到 starting 也要离开大厅', () => {
    const { page, els } = mkPage();
    page.applyState(settledChorus('again'));
    assert.equal(els.lobby.hidden, false);
    // 服务端同一个请求里 resetForNext + startGame ⇒ 客户端只收到这一份
    page.applyState({ phase: 'starting', id: 'r1', songId: 's1', rematch: { myVote: 'again' }, serverNow: Date.now() });
    assert.equal(els.lobby.hidden, true, '房间已经重开（phase=starting）⇒ 不该再停在大厅');
    assert.equal(els.arena.hidden, false);
  });

  test('还在结算里的时候，那个「回大厅」的标记要留着（别提前跳回比赛页）', () => {
    const { page, els } = mkPage();
    page.applyState(settledChorus('again'));
    page.applyState(settledChorus('again'));   // 又来一份快照，还是结算
    assert.equal(els.lobby.hidden, false, '还在结算里 ⇒ 继续在大厅等着');
  });

  test('拍卖局：结算停在 done ⇒ 同样按相位走', () => {
    const { page, els } = mkPage('bid');
    page.applyState({ phase: 'done', id: 'r1', rematch: { myVote: 'again' }, serverNow: Date.now() });
    assert.equal(els.lobby.hidden, false, '点了「再来一局」就该回大厅等别人');
    page.applyState({ phase: 'starting', id: 'r1', rematch: { myVote: 'again' }, serverNow: Date.now() });
    assert.equal(els.lobby.hidden, true, '房间已经重开 ⇒ 不该再停在大厅');
  });
});
