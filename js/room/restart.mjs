/* 重开一局（ADR-0035）：结算页的表态窗口、谁在下一局里、下一局怎么复位
 *
 * 纯 helper：不碰 ctx、不写房间以外的任何东西（顶层零副作用、零模块级可变状态）。
 *
 * 三件事：
 *   · 表态窗口（windowOpen / openWindow）：结算浮层一出现就开始数 30 秒；
 *     到点还没表态的人按「离开房间」算（谁离开、谁被移出，都在这窗口里定下来）。
 *   · 本局玩家（againIds）：表态选了「再来一局」的人 = 下一局的参与者；
 *     没表态的人要么自己走了，要么被移出房间 ⇒ 都不在下一局里。
 *   · 复位（resetForNext）：房间退回「准备大厅」的样子（比分清零、回到第一首）。
 *
 * 「移出房间」这个动作本身在 js/room/flow.mjs（要动座位、断 SSE，走 flow.leave），
 * 这里只回答「谁该被移出」——判定与动作分开，两边各改各的。
 */
import { REMATCH_WINDOW_MS } from '../room-protocol.mjs';
import { addLog } from './state.mjs';

// 表态窗口开着吗（结算页正在收表态）
export function windowOpen(room) {
  return room.rematchDeadline > 0;
}

// 开窗口：结算浮层一出现就开始数表态时间
export function openWindow(room, now) {
  room.rematchDeadline = now + REMATCH_WINDOW_MS;
  room.rematch.clear();    // 上一局残留的表态不算数
  // 副歌里那个「进入下一首」的标记在这儿没用了（最后一句副歌循环着）；
  // 结算阶段的「准备」从头开始（这一局的「准备」是「我要参加下一局」）。
  room.ready.clear();
  addLog(room, `比赛结束，${REMATCH_WINDOW_MS / 1000} 秒内可以选「再来一局」或「离开房间」`);
}

// 本局玩家：下一局里要参加的人（表态选了「再来一局」、还坐在房里的人）
export function againIds(room) {
  const out = [];
  for (const [id, v] of room.rematch) {
    if (v !== 'again') continue;
    if (!room.players.has(id)) continue;   // 已经走了的不算
    out.push(id);
  }
  return out;
}

// 没表态的人：起跑那一刻（或窗口到点）要被移出房间的那些
export function nonVoterIds(room) {
  const again = new Set(againIds(room));
  const out = [];
  for (const id of room.players.keys()) if (!again.has(id)) out.push(id);
  return out;
}

// 复位：把房间退回「准备大厅」的样子（队伍保留、比分清零、回到第一首）
export function resetForNext(room) {
  room.rematch.clear();
  room.rematchDeadline = 0;    // 表态窗口关了
  room.score = { red: 0, blue: 0 };
  room.playerScores.clear();
  room.solvedCount.clear();
  room.playerTimes.clear();   // 总用时也清零（跟比分一起回到新一局）
  room.leftScores.clear();    // 已离场的人留下的分也清零（他是上一局的人，ADR-0032）
  room.songIndex = 0;
  room.round = 1;
  room.phase = 'lobby';
  room.ready.clear();
  room.countdownUntil = 0;
  room.countdownDone = false;
  room.bidDeadline = 0;
  room.bids = { red: null, blue: null };
  room.bidBy = { red: '', blue: '' };
  room.lastBidder = null;
  room.winner = null;
  room.activeSide = null;
  room.transferred = false;
  room.solved = null;
  room.failedAll = false;
  room.songId = null;
  room.songKey = '';
  room.startAt = 0;
  room.nextStartAt = null;   // 下一段还没定（ADR-0001：没有下一段）
  room.segmentStarts = [];
  room.dur = 0;
  room.soloCorrect = [];
  room.settleAt = 0;
  room.settled = false;      // 结算收起来：新的一局从头开始
}
