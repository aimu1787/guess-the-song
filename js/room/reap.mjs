/* 回收：离线太久的座位、没人了的房间（ADR-0031）
 *
 * 两件事，各有各的宽限：
 *   · 座位：一张座位多久没有**活连接**，就算「不在了」—— 座位连名字一起收回来（名字还给别人）。
 *     宽限是为了别误伤「刷新一下页面」「手机息屏」「网络抖一下」：那几样都是几秒的事，
 *     30 分钟足够宽裕；超过 30 分钟还没回来，这个人多半已经不在了（ADR-0029 的「离线的人还占着名字」
 *     只在这 30 分钟里成立）。
 *   · 房间：座位都回收了、房间空了以后，先**退回大厅**（变成一个干净的大厅），再留 12 小时才删掉。
 *     留着是为了让「拿着旧链接来的人」还能进这个房间，而不是撞一句「房间不存在」；
 *     12 小时跟落盘那边 purgeOlderThan 的尺度一致。
 *
 * 「有没有人」的判据是**有没有活的 SSE 连接**（room.clients），不是座位上那个 online 标记 ——
 * online 只是进房时先摆着的（ADR-0028 的教训：只 join 不连 SSE 的请求会把座位永远标成在线）。
 */
import { addLog } from './state.mjs';

export function createReaper(ctx) {
  // 一张座位多久没有活连接就算「不在了」
  const SEAT_GRACE_MS = 30 * 60 * 1000;
  // 空房间留多久就删掉
  const ROOM_GRACE_MS = 12 * 3600 * 1000;

  // 房间空了 ⇒ 退回大厅：一局的状态（比分、抽过的歌、拍卖记录……）全不要了，
  // 下一个拿链接进来的人进的是个干净的大厅。
  // 用「造一个新房再把字段搬过来」而不是手抄一遍字段：字段太多，手抄必定漏。
  function backToLobby(room) {
    const keep = {
      id: room.id,
      createdAt: room.createdAt,
      davCfg: room.davCfg,        // 曲库配置留着：这个房间还要用
      davState: room.davState,    // 曲库连不连得上也留着（省得重连一次）
      library: room.library,
      nameOrder: room.nameOrder,
      sid: room.sid,              // 曲库会话留着
      chat: room.chat,
      log: room.log,
      redName: room.sides.red.name,
      blueName: room.sides.blue.name,
    };
    const fresh = ctx.makeRoom({
      mode: room.mode,
      totalSongs: room.totalSongs,
      soloDur: room.soloDur,
      tempo: room.tempo,
      practice: room.practice,
      debug: room.debug,
    });
    ctx.rooms.delete(fresh.id);       // 这个房间只是拿来抄字段的，不进房间表
    Object.assign(room, fresh);       // 一局的状态全换成新的
    Object.assign(room, keep);        // 身份那几样搬回来（房号、曲库、队名、聊天、日志）
    room.sides.red.name = keep.redName;
    room.sides.blue.name = keep.blueName;
    addLog(room, '人都走了，房间退回大厅');
  }

  // 扫一个房间：回收离线太久的座位；座位全没了就退回大厅；空房间留够久就删掉。
  // 返回值：'deleted' = 房间已经被删掉（调用方别再落盘）/ 'changed' = 房间变了（要落盘）/ null = 没变。
  function reapRoom(room, now) {
    let changed = false;
    // ① 座位：没有活连接的，宽限到了就收回来
    for (const p of [...room.players.values()]) {
      if (room.clients.has(p.id)) { p.offlineSince = 0; continue; }
      if (!p.offlineSince) { p.offlineSince = now; continue; }   // 刚开始没连接：记个时间，宽限从这儿起算
      if (now - p.offlineSince < SEAT_GRACE_MS) continue;
      ctx.flow.leave(room, p.id, { reaped: true });               // 座位没了，名字也就还回去了
      changed = true;
    }
    if (room.players.size) { room.emptySince = 0; return changed ? 'changed' : null; }
    // ② 房间空了：第一次空 ⇒ 退回大厅；空够久 ⇒ 整个房间删掉
    if (!room.emptySince) {
      backToLobby(room);
      room.emptySince = now;
      changed = true;
    } else if (now - room.emptySince >= ROOM_GRACE_MS) {
      ctx.flow.dropRoom(room);     // 内存 + 落盘 + 曲库会话，一起放掉
      return 'deleted';            // 房间已经没了，调用方别再对它落盘（会把幽灵房间写回去）
    }
    return changed ? 'changed' : null;
  }

  return { reapRoom, SEAT_GRACE_MS, ROOM_GRACE_MS };
}
