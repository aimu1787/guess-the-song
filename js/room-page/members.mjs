/* members.mjs —— 房里的人：谁在线、谁准备好了。
 *
 * 抽出来是因为同一份口径现在有两处要用：页面上那颗「进入下一首」按钮，
 * 和系统媒体控制（锁屏 / 控制中心）上的「下一首」键（ADR-0021）——
 * 两边看的必须是同一份，否则会出现「按钮能点、锁屏按了没反应」这种对不上的情况。
 *
 * 单排页的「所有人」是一支队伍，拍卖页是两支队伍合起来：差别走 hooks.soloSideOf
 *（递了就用它，没递就按两支队伍算）—— 共享模块里不许写 if (mode === 'bid')。
 *
 * 顶层零副作用：纯函数，不碰 document / window。
 */

/* 房里的人（**全部成员**，含掉线的）：单排页是那个「所有人」队伍，拍卖页是两支队伍合起来 */
export function roomMembers(s, hooks = {}) {
  if (hooks.soloSideOf) return (hooks.soloSideOf(s) || {}).members || [];
  const t = (s && s.sides) || {};
  return [...((t.red && t.red.members) || []), ...((t.blue && t.blue.members) || [])];
}

/* 在线的人（人数类口径用这个）：掉线的（online === false）不算人数（ADR-0033）。
 * 已离场的人本来就不在成员表里 —— leave 把他从 room.players 与队成员里摘掉了，
 * ADR-0032 只把分留在 leftScores 里 —— 所以滤掉掉线的就够了。 */
export function onlineOnly(list) {
  return (list || []).filter((m) => m.online !== false);
}

/* 房里在线的人：单排页是那个「所有人」队伍，拍卖页是两支队伍合起来 */
export function onlineMembers(s, hooks = {}) {
  return onlineOnly(roomMembers(s, hooks));
}

/* 我准备好了没（只看自己那一条；pid 对不上就是没准备好） */
export function isMeReady(s, pid, hooks = {}) {
  if (!pid) return false;
  return roomMembers(s, hooks).some((m) => m.id === pid && m.ready);
}
