/* 房间日志里该让所有人都听到的声音：猜对、准备 / 取消准备、放弃、进出房间。
 *
 * 「上次念到哪一条」是本页自己的游标（第一次进房时的历史日志不算）：
 * 阶段 2d 起它由**实例闭包**持有（每个页面实例各一份），不再落成模块级变量
 * （SPEC 风险①：模块级游标跨文档串状态）。
 * sfx 与「我是谁」由页面传入：猜错的音效由猜的人自己发，别人那边不响。
 */
export function createLog() {
  let logCursor = 0;
  let logCursorReady = false;

  function playLogSfx(s, { sfx, pid }) {
    const list = (s && s.log) || [];
    const last = list.length ? Number(list[list.length - 1].at) || 0 : 0;
    if (!logCursorReady) { logCursorReady = true; logCursor = last; return; }
    if (!last || last <= logCursor) return;
    const fresh = list.filter((it) => (Number(it.at) || 0) > logCursor);
    logCursor = last;
    // 这些是「整个房间都该听到」的：猜对、有人准备、有人取消准备
    for (const it of fresh) {
      if (it.cls === 'ok') sfx.ding();
      else if (it.cls === 'ready') sfx.ready();
      else if (it.cls === 'cancel') sfx.cancel();
      else if (it.cls === 'warn') sfx.giveUp();   // 有人点了「放弃」
      // 有人进来 / 走了：别人那边响一下，自己进出房间不用提醒自己
      else if (it.cls === 'join' && it.by !== pid) sfx.join();
      else if (it.cls === 'leave' && it.by !== pid) sfx.leave();
    }
  }

  return { playLogSfx };
}
