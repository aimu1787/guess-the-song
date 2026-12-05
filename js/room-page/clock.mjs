/* 两端时钟的差（服务端时钟 − 本机时钟，毫秒）：整个房间页**只有这一处**算它。
 *
 * 为什么要在「快照到达时」量一次就固定住（ADR-0008）：
 *   旧的口径是「快照里的 serverNow − 现在的本机时间」。serverNow 是**快照生成那一刻**
 *   的服务端时刻，而「现在的本机时间」是**用它的这一刻** ⇒ 两者相减得到的不是两端时钟差，
 *   而是「两端时钟差 − 这份快照有多旧」。
 *   一份 20 秒前的快照算出来的差值就偏 20 秒 ⇒ 用它换算「这一段从什么时候开始」，
 *   起播时刻被推到 20 秒后（实测：第 2、3 段的字节都取到了、播放器也装好了，却一直不出声；
 *   第 3 段晚了 19.8 秒才响 —— `js/player.js` 里 `begin()` 排了个 20 秒后的定时器，
 *   又被下一段的 `seq !== p.segSeq` 作废掉了）。
 *
 * 现在：快照到达时算出来，写在**快照自己身上**（`clockSkew` 字段 —— 服务端不下发这个字段，
 * 是客户端量的）⇒
 *   · 换段时派生出来的那份快照（`{...s}`）也带着同一份 ⇒ 不用再量、也不会随时间漂；
 *   · 同一份快照不管用多少次，算出来的起播时刻都是同一个 ⇒ 各端不会各算各的。
 *
 * 顶层零副作用：模块只导出纯函数，不碰 document / window / localStorage。
 */

const has = (v) => typeof v === 'number' && Number.isFinite(v);

// 快照到达时量一次：服务端时钟 − 本机时钟。
// **量过就不再量**：同一份快照可能被重放（`page.mjs` 的 `refresh()` 重放同一份 ⇒ 再量一次
// 就把「快照有多旧」掺回差值里，正是 ADR-0008 要消掉的东西）。
export function stampClockSkew(snapshot, now = Date.now()) {
  if (!snapshot || !has(snapshot.serverNow)) return snapshot;
  if (has(snapshot.clockSkew)) return snapshot;
  snapshot.clockSkew = snapshot.serverNow - now;
  return snapshot;
}

// 取这份快照带的两端时钟差。量过就用量过的那份；没量过（比如手工造的快照）退回旧公式。
export function clockSkewOf(snapshot, now = Date.now()) {
  if (!snapshot) return 0;
  if (has(snapshot.clockSkew)) return snapshot.clockSkew;
  if (has(snapshot.serverNow)) return snapshot.serverNow - now;
  return 0;
}
