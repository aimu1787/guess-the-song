// 大厅 / 拍卖族的 action（阶段 3 · 第二轮 3c-3）：从 js/room.mjs 的 handle 里逐字搬出。
//
// 动作签名（SPEC「阶段 3 · 3c」落盘契约第 4 条）：async (ctx, room, msg) => { status, body, changed }
//   · ctx = 跨模块注入通道（成员清单见 SPEC.md「阶段 3 · ctx 成员清单」）
//   · msg = { action, pid, player, body }，body = HTTP 请求体
//   · status / body = 原 json(res, code, obj) 的 code / obj，逐字不变
//   · changed = 真语义：这一支原来有没有落过盘（true = 原来落过盘）
//
// 3c-4：action 体内不再出现落盘调用（落盘契约第 4 条）——changed 由 action 上报，
// 由 js/room/router.mjs 统一落盘一次（偏差 ⑥：一次 action 最多推一次；偏差 ⑦：先落盘后响应）。
// 收敛的是「调用点数量」，不是写盘内容：原来会写盘的每一支，收敛后仍然写盘一次。
// 本模块顶层零副作用、零模块级可变状态：有状态的东西（落盘 / 广播 / 快照 / 域函数）一律经 ctx 拿；
// 纯 helper（captainOf / addLog / clampInt）直接从 js/room/state.mjs import。
import { captainOf, addLog, clampInt, other, randomStartSec } from './state.mjs';
import { BID_WINDOW_MS } from '../room-protocol.mjs';

export function createLobbyActions(ctx) {
  // 装配顺序（SPEC）：ctx → songs → flow → game → actions-*，所以这里 ctx.flow / ctx.game / ctx.songs 都已就位。
  if (!ctx || !ctx.flow || !ctx.game || !ctx.songs) throw new Error('createLobbyActions: ctx 未装配');
  return { join, leave, side, rename, start, check, bid, duration, durationSolo };
}

// 加入房间：名字 / 队伍 / 玩家身份 / pid / 凭据 都由客户端带上来。
// 四道关都在服务端（ADR-0028 / ADR-0029 / ADR-0030）：
//   ① 带凭据来的 ⇒ 凭据对得上就是那个座位（对不上 ⇒ 401）
//   ② 这个浏览器在这个房间里已经有座位了（在线 ⇒ 是另一个标签页；离线 ⇒ 接管这个座位）
//   ③ 练习房只容一个人（ADR-0015）
//   ④ 名字不能重
// 客户端不预检房间名单（它压根不知道房里都有谁）⇒ 拒的时候服务端给什么文案，页面就显示什么。
async function join(ctx, room, msg) {
  const { body } = msg;
  const r = ctx.flow.join(room, {
    name: body?.name,
    side: body?.side,
    pid: body?.pid,
    clientId: body?.clientId,
    secret: body?.secret,   // 回房时带上来（凭据在 body 里：进房前客户端还没「在房里」）
  });
  if (!r.ok) return { status: r.status || 400, body: { ok: false, error: r.error }, changed: false };
  const p = r.player;
  // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
  return { status: 200, body: { ok: true, roomId: room.id, pid: p.id, secret: p.secret, state: ctx.snapshot(room, p.id) }, changed: true };
}

// 离开房间（人走光了房间就没了，域函数内部自己会落盘）。
async function leave(ctx, room, msg) {
  const { pid } = msg;
  ctx.flow.leave(room, pid);
  // 3c-4：原来这里无条件落盘（flow.leave 自己也会落盘一次）→ 收敛后 router 落盘一次
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 换队：单排模式没有队伍；换完队的人还在原来的位置上（只是 side 变了）。
async function side(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.mode === 'solo') return { status: 400, body: { error: '单排模式没有队伍' }, changed: false };
  const side = body?.side === 'blue' ? 'blue' : 'red';
  if (player.side === side) return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: false };
  room.sides[player.side].members = room.sides[player.side].members.filter((x) => x !== pid);
  player.side = side;
  room.sides[side].members.push(pid);
  addLog(room, `${player.name} 换到了${room.sides[side].name}`);
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 改队名：只有队长能改。
async function rename(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.mode === 'solo') return { status: 400, body: { error: '单排模式没有队名' }, changed: false };
  if (captainOf(room, player.side) !== pid) return { status: 403, body: { error: '只有队长能改队名' }, changed: false };
  const name = String(body?.name || '').trim().slice(0, 12);
  if (!name) return { status: 400, body: { error: '队名不能为空' }, changed: false };
  room.sides[player.side].name = name;
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 开赛（房间里点「开始」）：startGame 内部自己会落盘，这里不重复 save（落盘次数与迁移前一致）。
async function start(ctx, room, msg) {
  const { pid, body } = msg;
  const r = await ctx.game.startGame(room, { totalSongs: body?.totalSongs });
  // 3c-4：changed 由领域函数上报（开不了赛的那几支原来不落盘）
  return { status: r.ok ? 200 : 400, body: r.ok ? { ok: true, state: ctx.snapshot(room, pid) } : { error: r.error }, changed: !!r.changed };
}

// 检查曲库连不连得上（大厅里的「检查曲库」按钮 / 开赛前自检）：
// verifyLibrary 内部自己会落盘，这里不重复 save。
async function check(ctx, room, msg) {
  const { pid } = msg;
  const r = await ctx.songs.verifyLibrary(room);
  return { status: 200, body: { ok: r.ok, dav: room.davState, state: ctx.snapshot(room, pid) }, changed: !!r.changed };
}

// 拍卖出价：一队一个窗口，窗口里队里每个人都能出价（取队里最短的那个）。
async function bid(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.phase !== 'bidding') return { status: 400, body: { error: '现在不是拍卖阶段' }, changed: false };
  if (Date.now() < room.countdownUntil) return { status: 400, body: { error: '还在倒计时，等一下再出价' }, changed: false };
  // 一队一个 10 秒的窗口，窗口里队里每个人都能出价（取队里最短的那个）
  if (room.bidTurn !== player.side) return { status: 400, body: { error: `现在不是你们队出价（等对方的 ${BID_WINDOW_MS / 1000} 秒走完）` }, changed: false };
  const mine = clampInt(body?.seconds, 1, 5, 3);
  // 对方已经出过价时，只能出更短的（秒数越少 = 分越高）
  const foe = other(player.side);
  if (room.bids[foe] != null && mine >= room.bids[foe]) {
    return { status: 400, body: { error: `只能出比对方更低的价（对方 ${room.bids[foe]} 秒，你要出 ${room.bids[foe] - 1} 秒或更短）` }, changed: false };
  }
  // 4a：placeBid 统一返 { taken, changed } —— 这里只取 taken（控制流谓词），changed 由 action 自己上报
  const { taken } = ctx.flow.placeBid(room, player.side, mine, { name: player.name, pid });
  // 队里已经有人出得更短（谁都能出，取最短的那个）：说清楚，别让点了没反应
  if (!taken) {
    return { status: 400, body: { error: `你们队已经有人出 ${room.bids[player.side]} 秒了，只能出更短的` }, changed: false };
  }
  if (mine === 1) {
    ctx.flow.award(room, player.side);   // 叫到 1 秒就是底价，立刻拿到猜歌权
  } else {
    // 出完价就把窗口让给对方：对方 10 秒内不出更低的价，这个价就成交
    room.bidTurn = other(player.side);
    room.bidDeadline = Date.now() + BID_WINDOW_MS;
    addLog(room, `轮到${room.sides[room.bidTurn].name}出价（${BID_WINDOW_MS / 1000} 秒）`);
    // 3c-4：原来这里还会落盘（placeBid 落盘 + 这里落盘 = 推两次），
    // 现在由 router 统一落盘一次（偏差 ⑥：SSE 推送收敛为 1 次）
  }
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 客户端解出这首歌有多长，报给服务端（超时随机起点要用）。
async function duration(ctx, room, msg) {
  const { player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  const d = Math.max(0, Math.round(Number(body?.duration) || 0));
  // 倒计时里预取下一首时顺手量到的长度：记在下一首头上，换歌时直接用
  if (body?.song && room.nextSongId && body.song === room.nextSongId) {
    // 3c-4：changed = 这一支原来有没有落盘（原来 save + broadcast = 推两次，现在 router 落盘一次）
    if (d > 0) {
      // **歌长没变也要往下走**（ADR-0036）：服务端后台读那一首的元数据时可能已经把
      // `nextSongDuration` 设成了同一个数（`songs.mjs` 的 planNextSongSegments），
      // 而那次读只拿到**估的**时长 ⇒ 起点没定（估的不敢用来定起点，ADR-0010）。
      // 早先那版在这里 `d !== room.nextSongDuration` 就整段跳过 ⇒ 客户端这次精确歌长白报 ⇒
      // 起点一直是 0 ⇒ 客户端在倒计时里取不到下一首的第一段 ⇒ 换歌那一刻才现取 ⇒ 整首歌晚开。
      const changedDur = d !== room.nextSongDuration;
      if (changedDur) room.nextSongDuration = d;
      // 下一首有多长知道了 ⇒ **它的段起点现在就能定**（ADR-0011）：
      // 服务端是唯一定义起点的人（ADR-0001），客户端在副歌里就能按这个起点把下一首的片段取回来，
      // 换歌那一刻直接出声（不用现取：现取在弱网下要 1~3 秒，开播那一刻是空的）。
      // 三段都定：第一段（换歌就播）、第二段（开播 20 秒后换段）、第三段（再换一段）
      //（ADR-0039：客户端要把三段都提前取回来 ⇒ 三个起点一次发下去）
      // **已经定过就不改**：客户端可能已经按那个起点把字节取回来了 ⇒ 改了那份字节就白下了。
      let changedStart = false;
      if (!(room.nextSongStartAt > 0)) {
        room.nextSongStartAt = randomStartSec(d);
        room.nextSongNextStartAt = randomStartSec(d);
        room.nextSongThirdStartAt = randomStartSec(d);
        changedStart = true;
      }
      return { status: 200, body: { ok: true, duration: d }, changed: changedDur || changedStart };
    }
    return { status: 200, body: { ok: true, duration: d }, changed: false };
  }
  // **歌号对不上就不写**：报上来的是别的歌（换歌那一刻的旧上报、或下一首的长度）⇒
  // 写进 `room.songDuration` 就把这一首的长度污染了，随机起点会选到错的一段。
  // 不带歌号的旧上报（老页面）仍按原样收 —— 只有「带了歌号」才核对。
  if (body?.song && body.song !== room.songId) {
    return { status: 200, body: { ok: true, duration: room.songDuration || 0 }, changed: false };
  }
  if (d > 0 && d !== room.songDuration) {
    const wasUnknown = !room.songDuration;
    const wrongBy = wasUnknown ? 0 : Math.abs(d - room.songDuration);
    // 之前那个长度是「估的」吗（ADR-0010：服务端 ffprobe 探出来的歌长是估计值，差几秒是常事）
    const wasEstimated = !!room.songDurationEstimated;
    room.songDuration = d;
    room.songDurationEstimated = false;   // 客户端报上来的是精确值（整首解码出来的）
    // 单排模式、开播前（倒计时里）：歌长一到就把这一首的段起点定好（ADR-0004）——
    // 客户端趁倒计时把第一段取回来，开播那一刻就不用现取（现取在弱网下要 2~3 秒）。
    if (room.mode === 'solo' && room.phase === 'starting') {
      ctx.flow.prepareSoloSegments(room);
      return { status: 200, body: { ok: true, duration: room.songDuration || 0 }, changed: true };
    }
    // 单排模式：刚才因为不知道多长只能从头放，现在知道了就换一个随机片段；
    // 标签里的时长跟真实时长差得多（差 2 秒以上）也当作「刚知道」，重新选一段。
    // **估出来的歌长不算**：那个长度本来就是探出来的，差几秒是常事 ——
    // 换段会把正在猜的这一段换掉（音乐跳到歌的别处）⇒ 只把数字改对，起点留着。
    if ((wasUnknown || wrongBy > 2) && !wasEstimated && room.mode === 'solo' && room.phase === 'guessing') ctx.flow.resegmentSolo(room);
    return { status: 200, body: { ok: true, duration: room.songDuration || 0 }, changed: true };
  }
  return { status: 200, body: { ok: true, duration: room.songDuration || 0 }, changed: false };
}

// 单排模式：每首放几秒 —— 只在建房时定，进了房间谁也不能改。
async function durationSolo(ctx, room, msg) {
  const { player } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.mode !== 'solo') return { status: 400, body: { error: '只有单排模式有每首播放时长' }, changed: false };
  return { status: 400, body: { error: '每首播放时长只能在建房时设定' }, changed: false };
}
