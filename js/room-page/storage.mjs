/* 房间页记住的东西（阶段 2a 建）：键名单点 + sessionStorage 读写。
 * 键名在阶段 7（S7-F）一次性改成 `guess-the-song.*`（接受 breaking：旧标签页读不到旧键 ⇒ 刷新回大厅）；此后又是
 * 一个字节都不能改 —— 它跟已经开着的标签页里存的对不上，刷新就回不去房间了。
 * 房间、身份、队伍放 sessionStorage（每个标签页一份）：刷新同一个页面能自动回去，
 * 但同一浏览器的另一个标签页不会抢走这个身份（localStorage 是全浏览器共享的）。
 * 名字放 localStorage 是两页共用的（solo 里填过一次，拍卖页建房时还在）。 */
export const LS_NAME = 'guess-the-song.player-name';
export const SS_ROOM = 'guess-the-song.room';
export const SS_PID = 'guess-the-song.pid';
export const SS_SIDE = 'guess-the-song.side';
/* 练习模式的新手引导看没看过（ADR-0019）：本机一个标记，看过就不再自动弹。
 * 放 localStorage（不是 sessionStorage）：换标签页、换天回来都不再弹。 */
export const LS_GUIDE_SEEN = 'guess-the-song.practice-guide-seen';

export function ssGet(k) { try { return sessionStorage.getItem(k); } catch { return null; } }

// 传 null / undefined 就是删掉这个键
export function ssSet(k, v) { try { if (v == null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch {} }
