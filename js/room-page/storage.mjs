/* 房间页记住的东西（阶段 2a 建）：键名单点 + sessionStorage 读写。
 * 键名在阶段 7（S7-F）一次性改成 `guess-the-song.*`（接受 breaking：旧标签页读不到旧键 ⇒ 刷新回大厅）；此后又是
 * 一个字节都不能改 —— 它跟已经开着的标签页里存的对不上，刷新就回不去房间了。
 * 房间、身份、队伍放 sessionStorage（每个标签页一份）：刷新同一个页面能自动回去，
 * 但同一浏览器的另一个标签页不会抢走这个身份（localStorage 是全浏览器共享的）。
 * 名字放 localStorage 是两页共用的（solo 里填过一次，拍卖页建房时还在）。
 *
 * 玩家身份另算：它认的是「这个浏览器」，不是「这个标签页」（ADR-0028）——
 * 所以它放 localStorage，同一个浏览器的两个标签页是同一个人，不该占两个座位。 */
import { lsGet, lsSet } from '../util.js';

export const LS_NAME = 'guess-the-song.player-name';
export const SS_ROOM = 'guess-the-song.room';
export const SS_PID = 'guess-the-song.pid';
export const SS_SIDE = 'guess-the-song.side';
/* 玩家身份：这个浏览器的号码（ADR-0028）。服务端凭它认「座位还是你的」。
 * 放 localStorage 而不是 sessionStorage：座位跟身份走，同一个浏览器的两个标签页是同一个人。 */
export const LS_CLIENT_ID = 'guess-the-song.client-id';
/* 凭据：座位发的通行证（ADR-0030）。服务端只认它认人，不再信客户端自报的 pid。
 * 放 sessionStorage（每标签页一份）：座位被人接管时服务端换发一张，旧的立刻作废 ⇒
 * 旧标签页手里的这张就废了（这正是「凭据跟标签页走」的意义）。 */
export const SS_SECRET = 'guess-the-song.secret';
/* 练习模式的新手引导看没看过（ADR-0019）：本机一个标记，看过就不再自动弹。
 * 放 localStorage（不是 sessionStorage）：换标签页、换天回来都不再弹。 */
export const LS_GUIDE_SEEN = 'guess-the-song.practice-guide-seen';

export function ssGet(k) { try { return sessionStorage.getItem(k); } catch { return null; } }

// 传 null / undefined 就是删掉这个键
export function ssSet(k, v) { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch {} }

/* 取这个浏览器的玩家身份：没有就现编一个，存起来以后一直用同一个。
 * 编不出来（localStorage 被禁）就每次临时给一个 —— 那样只是「这个页面算一个人」，
 * 总比进不了房强。 */
export function clientId() {
  let id = lsGet(LS_CLIENT_ID);
  if (!id) {
    const rnd = globalThis.crypto?.randomUUID?.() || (Math.random().toString(36).slice(2) + Date.now().toString(36));
    id = 'c' + rnd;
    lsSet(LS_CLIENT_ID, id);
  }
  return id;
}
