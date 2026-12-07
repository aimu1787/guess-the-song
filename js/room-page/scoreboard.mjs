/* 左下角的分数榜：收起时留一个图标按钮，展开时右上角能再收起。
 *
 * 「在不在房间里」「展开没有」都是页面状态（窄屏还要和聊天面板互斥），一律由入参给，
 * 模块里不留 scoreInRoom / scoreOpen。拍卖页给名字挂队伍色（.sb-name.red / .blue），
 * 用 withSide 显式开关。
 *
 * 每一行前面挂一个在线标记（小圆点，跟大厅成员列表同一套 .tagon），
 * 已经离场的人名字后面挂一个「已离场」标签（ADR-0032）：他不在房间里了，但分还在。
 */
import { escapeHtml } from './dom.mjs';

export function applyScoreBoard({ els, inRoom, open }) {
  const show = inRoom && open;
  els.scoreBoard.hidden = !show;
  els.btnScoreOpen.hidden = !(inRoom && !open);
  els.btnScoreToggle.hidden = !show;
}

// 返回「现在算不算在房间里」：页面拿它更新自己的 scoreInRoom
export function renderScoreBoard(s, { els, pid, roomId, open, withSide = false }) {
  const inRoom = !!roomId && s && s.phase !== 'lobby';
  applyScoreBoard({ els, inRoom, open });
  if (!inRoom) { els.scoreList.innerHTML = ''; return inRoom; }
  const all = (s.playerScores || []).slice().sort((a, b) => a.rank - b.rank);
  els.scoreList.innerHTML = all.length
    ? all.map((x) => `<li class="${x.id === pid ? 'me' : ''}">
        <span class="sb-no">${x.rank}</span>
        <span class="tagon ${x.online ? '' : 'off'}"></span>
        <span class="${withSide ? `sb-name ${x.side || ''}` : 'sb-name'}">${escapeHtml(x.name)}</span>
        ${x.left ? '<span class="sb-tag">已离场</span>' : ''}
        <span class="sb-pt">${x.points}</span>
      </li>`).join('')
    : '<li><span class="sb-name" style="opacity:.6">还没有人得分</span></li>';
  return inRoom;
}

// 返回「现在算不算展开」：页面拿它更新自己的 scoreOpen。
// 窄屏上分数榜和聊天面板只能开一块，所以要能把聊天面板收起来（closeFloat）
export function showScoreBoard(open, { els, inRoom, narrow, floatOpen, closeFloat }) {
  const next = !!open;
  if (next && narrow && floatOpen) closeFloat();
  applyScoreBoard({ els, inRoom, open: next });
  return next;
}
