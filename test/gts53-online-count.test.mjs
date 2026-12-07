// GTS-53：人数只算在线的人（ADR-0033）。
//
// 「放弃」的分母与「进入下一首」的 n/m，掉线的人（online === false）都不算：
//   · 服务端那道「过半」的判据本来就只数在线的人（js/room/actions-ready.mjs）
//     —— 页面写「放弃（1/3）」、服务端按 2 个人算，两边对不上；
//   · 已离场的人（ADR-0032）本来就不在成员表里（leave 把他从 room.players 与
//     队成员里摘掉了，只留分），所以要滤的只有「掉线的」这一种。
// 不开浏览器：那两块面板都是纯函数（createSoloView / createBidView 的 guess / chorus）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = { innerWidth: 1280 };

const { createArena, createSoloView, createBidView } = await import('../js/room-page/arena.mjs');
const { onlineOnly, onlineMembers } = await import('../js/room-page/members.mjs');

// 假元素：大厅那一段只读 textContent / classList / innerHTML
function mkEl() {
  return {
    textContent: '', hidden: false, disabled: false, title: '', value: '', className: '', innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    focus() {}, setAttribute() {}, removeAttribute() {}, appendChild() {}, style: {}, dataset: {},
  };
}

// 一个成员（快照里 sides[*].members 的形状）
function m(over = {}) {
  return { id: 'pA', name: '甲', ready: false, online: true, ...over };
}

// 单排快照：一支「所有人」队伍
function soloSnap(members, over = {}) {
  return { phase: 'guessing', soloCorrect: [], giveUps: [], sides: { solo: { name: '所有人', members } }, ...over };
}

// 拍卖快照：两支队伍
function bidSnap(members, over = {}) {
  return {
    phase: 'guessing', activeSide: 'red', giveUps: [],
    sides: {
      red: { name: '红队', members: members.red || [] },
      blue: { name: '蓝队', members: members.blue || [] },
    },
    ...over,
  };
}

function soloView(pid = 'pA') {
  return createSoloView({
    els: {},
    pid: () => pid,
    clipDurationText: () => '20 秒',
    tempoText: () => '30 秒',
    soloSideOf: (s) => s.sides.solo,
  });
}

function bidView(mySide = 'red', pid = 'pA') {
  return createBidView({
    els: {},
    pid: () => pid,
    mySide: () => mySide,
    randomStart: () => 0,
    syncClaimButtons: () => {},
  });
}

describe('GTS-53 · ADR-0033：人数只算在线的人', () => {
  test('members.mjs：onlineOnly 滤掉掉线的人，onlineMembers 是两页各自的「房里在线的人」', () => {
    const list = [m({ id: 'pA', online: true }), m({ id: 'pB', online: false })];
    assert.deepEqual(onlineOnly(list).map((x) => x.id), ['pA'], '掉线的不算');
    assert.deepEqual(onlineOnly(undefined), [], '没有列表就是没人');
    const s = { sides: { red: { members: [m({ id: 'pA' })] }, blue: { members: [m({ id: 'pB', online: false })] } } };
    assert.deepEqual(onlineMembers(s).map((x) => x.id), ['pA'], '拍卖页：两队合起来只留在线的');
    const solo = { sides: { solo: { members: list } } };
    assert.deepEqual(onlineMembers(solo, { soloSideOf: (x) => x.sides.solo }).map((x) => x.id), ['pA'], '单排页：只留在线的');
  });

  test('单排「放弃」：掉线的人不进分母，过半的门槛也按在线的人数算', () => {
    const view = soloView();
    const g = view.guess(soloSnap([m({ id: 'pA', name: '甲' }), m({ id: 'pB', name: '乙', online: false })]));
    assert.equal(g.totalN, 1, '掉线的乙不算进分母');
    assert.equal(g.gaveN, 0);
    assert.match(g.giveTitle, /过半（1 个）/, '门槛按在线的人数算：1 个人过了半就是 1');
  });

  test('单排「放弃」：掉线的人投的放弃票也不算（服务端也只数在线的人）', () => {
    const view = soloView();
    const g = view.guess(soloSnap(
      [m({ id: 'pA', name: '甲' }), m({ id: 'pB', name: '乙', online: false })],
      { giveUps: ['pB'] },
    ));
    assert.equal(g.totalN, 1, '分母只算在线的');
    assert.equal(g.gaveN, 0, '掉线的人的放弃票不算');
  });

  test('单排「放弃」：猜对的人不占分母（老口径没变）', () => {
    const view = soloView();
    const g = view.guess(soloSnap([m({ id: 'pA' }), m({ id: 'pB' })], { soloCorrect: [{ id: 'pA', points: 5, ms: 1200 }] }));
    assert.equal(g.totalN, 1, '已经猜对的人不占分母');
  });

  test('单排副歌「n/m 人已进入」：m 只算在线的人，n 只算在线且点了的人', () => {
    const view = soloView();
    const c = view.chorus(soloSnap([
      m({ id: 'pA', name: '甲', ready: true }),
      m({ id: 'pB', name: '乙', ready: false }),
      m({ id: 'pC', name: '丙', ready: true, online: false }),
    ], { phase: 'chorus' }));
    assert.equal(c.text, '1/2 人已进入', '掉线的丙不进分母，也不进分子');
  });

  test('拍卖「放弃」：分母是本队在线的人数（对方队掉线不影响）', () => {
    const view = bidView('red');
    const g = view.guess(bidSnap({
      red: [m({ id: 'pA' }), m({ id: 'pB', online: false })],
      blue: [m({ id: 'pC', online: false })],
    }));
    assert.equal(g.totalN, 1, '本队只有甲在线');
    assert.match(g.giveTitle, /过半的人（1 个）/, '门槛按本队在线的人数算');
  });

  test('拍卖副歌「n/m 人已准备」：两队合起来只算在线的人', () => {
    const view = bidView();
    const c = view.chorus(bidSnap({
      red: [m({ id: 'pA', ready: true }), m({ id: 'pB', ready: true, online: false })],
      blue: [m({ id: 'pC', ready: false })],
    }, { phase: 'chorus' }));
    assert.equal(c.text, '1/2 人已准备', '掉线的乙不进分母，也不进分子');
  });

  test('大厅「已准备 n/m 人」：分子分母都只算在线的人', () => {
    const els = {};
    for (const k of ['lmembers', 'btnReady', 'readyLine', 'songCountView', 'davState']) els[k] = mkEl();
    const arena = createArena({
      mode: 'solo',
      els,
      hooks: {
        toast: { show() {}, error() {} },
        getPid: () => 'pA',
        getRoomId: () => 'r1',
        getState: () => null,
        getPlayer: () => ({ id: 'pA', name: '甲' }),
        isBackToLobby: () => false,
        soloSideOf: (s) => s.sides.solo,
        view: createSoloView({ els: {}, pid: () => 'pA', clipDurationText: () => '20 秒', tempoText: () => '30 秒', soloSideOf: (s) => s.sides.solo }),
      },
    });
    arena.renderLobby(soloSnap([
      m({ id: 'pA', name: '甲', ready: true }),
      m({ id: 'pB', name: '乙', ready: true, online: false }),
      m({ id: 'pC', name: '丙', ready: false }),
    ], { phase: 'lobby', dav: { status: 'unknown', count: 0, error: '' } }));
    assert.match(els.readyLine.textContent, /已准备 1\/2 人/, '掉线的乙不进分子，也不进分母');
  });
});
