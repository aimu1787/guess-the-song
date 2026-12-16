// 准备 / 加载 / 重播 / 放弃族的 action（阶段 3 · 第二轮 3c-3）：从 js/room.mjs 的 handle 里逐字搬出。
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
// 纯 helper（addLog / roundWaiters）直接从 js/room/state.mjs import。
import { addLog, roundWaiters, other, clearParts, hasPart, markPart } from './state.mjs';
import { PLAY_GAP_MS, REPLAY_LEAD_MS, REPLAY_LOCK_MS, CLAIM_MS } from '../room-protocol.mjs';

export function createReadyActions(ctx) {
  // 装配顺序（SPEC）：ctx → songs → flow → game → actions-*，所以这里 ctx.flow 已就位。
  if (!ctx || !ctx.flow) throw new Error('createReadyActions: ctx 未装配');
  return { loaded, replay, giveup, claim, cancelCountdown };
}

// 客户端说「这一块加载好了」—— 一块一块地报（ADR-0039）。
// body: { song?, part? }；part ∈ seg1 / seg2 / seg3 / chorus（没带 part 的老客户端当成 seg1）。
// **四块都记**：房间存的是「每个人哪些块到手了」⇒ 随时说得清每个人走到哪一步（快照里的
// `parts` / `nextParts`）。但**只有第 1 段喂门**：门等的是「第 1 段在手里」
// （换歌那一刻要播的就是它，开播那一刻也是它）；其余几段 20 秒后才用得上。
async function loaded(ctx, room, msg) {
  const { player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  // 3c-4：changed = 这一支原来有没有落盘（原来最多 save+broadcast 三次，现在 router 落盘一次）
  let changed = false;
  // 这一块是第几块（ADR-0039）：缺省 = 第 1 段（老口径）
  const part = (typeof body?.part === 'string' && body.part) ? body.part : 'seg1';
  // 带上 song 时是按「哪一首」记的：正是下一首就记进 nextLoadedParts（副歌里预取完就该报）
  const sid = body?.song || '';
  const isNext = !!(sid && room.nextSongId && sid === room.nextSongId);
  const isCur = !sid || !room.songId || sid === room.songId;
  if (isNext) {
    // 下一首：四块都记（门只看 seg1 —— 换歌那一刻要播的是它的第 1 段）。
    // **只有第 1 段触发落盘与广播**（ADR-0040）：其余三块记在房间里，等下一次广播自然带上
    //（客户端根本不显示这份进度 ⇒ 揭底那一轮每人 4 次落盘 + 4 次广播全是白花钱）。
    const isNew = markPart(room, 'next', player.id, part);
    return { status: 200, body: { ok: true }, changed: isNew && part === 'seg1' };
  }
  if (!isCur) {
    // 歌号对不上（换歌那一拍的旧歌号，BL-20）：照旧收下但不记账。
    return { status: 200, body: { ok: true }, changed: false };
  }
  {
    // 这一轮**该等的人**：开播那一刻在房里、在线的人（ADR-0018）。
    // 中途加入的人不在其中 —— 他不欠这一轮的账：他到了也不许把整轮倒计时推回起点。
    const waiters = roundWaiters(room);
    const wasAll = waiters.length > 0 && waiters.every((p) => hasPart(room, 'cur', p.id, 'seg1'));
    // **只有第 1 段触发落盘与广播**（ADR-0040）：其余块静默记账（房间里记着，等下次广播带上）
    if (markPart(room, 'cur', player.id, part) && part === 'seg1') changed = true;
    // 慢网兜底：等超时已经把这一轮开起来了，音频才刚到位 —— 把起算点挪到现在，
    // 不然这一段时间本轮倒计时已经在空跑了。
    // 判据不是「开了多久」（以前写死 30 秒，音频要一分多钟才下来时就不补了，
    // 玩家看到的是遮罩一收、计时器只剩半分钟），而是「这一轮谁都还没动过」：
    // 没人猜对、没人放弃，就还能整轮重来一次。
    // **而且是「这一轮该等的人」都到齐了**（不是「房里在线的都到齐了」）：
    // 兜底开赛时房间在等的是开播那一刻在线的那批人；中途加入的人到了不算数
    // —— 否则新玩家一进门就把这一轮推回 60 秒，所有人陪他重来一遍（ADR-0018）。
    const untouched = room.soloCorrect.length === 0 && room.giveUps.size === 0;
    const nowAll = waiters.length > 0 && waiters.every((p) => hasPart(room, 'cur', p.id, 'seg1'));
    if (!wasAll && nowAll && room.mode === 'solo' && room.phase === 'guessing'
        && untouched && room.guessStartAt && Date.now() < (room.guessDeadline || 0)) {
      const at = Date.now() + PLAY_GAP_MS;
      room.guessStartAt = at;
      room.guessDeadline = at + room.roundMs;
      room.segmentAt = at;
      room.nextSegmentAt = at + room.segmentMs;
      room.segmentIndex = 0;
      room.segmentStarts = [room.startAt];
      addLog(room, '这首总算加载好了，这一轮从这一刻起算');
      changed = true;
    }
  }
  return { status: 200, body: { ok: true }, changed };
}

// 猜歌过程中喊一声「再听一遍」：服务端定一个大家一起开始播的时刻，
// 两边（甚至三个人）都在同一刻从头播这一段，唱片机动画和进度条也对得上。
async function replay(ctx, room, msg) {
  const { pid, player } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.phase !== 'guessing') return { status: 400, body: { error: '现在没有可以重播的片段' }, changed: false };
  // 拍卖模式：只有正在猜的那一队能喊；单排模式：谁都能喊
  if (room.mode !== 'solo' && room.activeSide !== player.side) {
    return { status: 400, body: { error: '这一轮不是你们队猜歌' }, changed: false };
  }
  // 拍卖模式：同一个队刚点过重播，要等这一段放完再过 2 秒才能再点（同队的人一起等）
  const lockUntil = room.replayLockUntil || 0;
  if (room.mode !== 'solo' && room.replaySide === player.side && Date.now() < lockUntil) {
    const wait = Math.ceil((lockUntil - Date.now()) / 1000);
    return { status: 400, body: { error: `这一段还在放，${wait} 秒后才能再重播` }, changed: false };
  }
  room.replaySeq += 1;
  room.replayAt = Date.now() + REPLAY_LEAD_MS;   // 留一点提前量给各端缓冲
  room.replayStart = room.startAt || 0;
  room.replayLen = room.dur || 1;
  room.replaySide = player.side;
  room.replayLockUntil = room.replayAt + room.replayLen * 1000 + REPLAY_LOCK_MS;
  room.replay = {
    seq: room.replaySeq, at: room.replayAt, start: room.replayStart, len: room.replayLen,
    side: room.replaySide, lockUntil: room.replayLockUntil
  };
  addLog(room, `${player.name} 让大家一起再听一遍这一段`);
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 「放弃」是开关：点一下算放弃，再点一下收回。
async function giveup(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.phase !== 'guessing') return { status: 400, body: { error: '现在不用点放弃' }, changed: false };
  if (room.mode !== 'solo' && room.activeSide !== player.side) {
    return { status: 400, body: { error: '这一轮不是你们队猜歌，放弃留给对方点' }, changed: false };
  }
  // 不带 body.give 就当开关：点一下算放弃，再点一下收回
  const want = typeof body?.give === 'boolean' ? body.give : !room.giveUps.has(pid);
  if (!want) {
    room.giveUps.delete(pid);
    addLog(room, `${player.name} 收回了放弃`, 'cancel');   // 收回来响一声「退回去」
    return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
  }
  room.giveUps.add(pid);
  addLog(room, `${player.name} 放弃了`, 'warn', player.id);
  const online = [...room.players.values()].filter((p) => p.online);
  if (room.mode === 'solo') {
    // 单排：票数只看「还没猜出来的人」——分母是还没猜出的人数，过半就直接进副歌（不用等到时限）
    // （已经猜对的人再点放弃不算数：他们本来就没有答案可交了）
    const pending = online.filter((p) => !room.soloCorrect.some((x) => x.id === p.id));
    const gave = pending.filter((p) => room.giveUps.has(p.id)).length;
    if (pending.length > 0 && gave > pending.length / 2) {
      room.failedAll = room.soloCorrect.length === 0;
      ctx.flow.toChorus(room);
      addLog(room, room.soloCorrect.length ? '时间到，公布答案' : '过半的人放弃了，公布答案');
    }
  } else if (room.activeSide) {
    // 组队：本队（有猜歌权那队）放弃的人超过本队人数的一半，猜歌权交对方
    // （组队里一有人猜对就换轮了，所以「本队在线人数」就是「还没猜出的人数」）
    const side = room.activeSide;
    const mine = online.filter((p) => p.side === side);
    const gave = mine.filter((p) => room.giveUps.has(p.id)).length;
    if (mine.length > 0 && gave > mine.length / 2) {
      const next = other(side);
      if (room.transferred) {
        // 这一首两队都放弃了（猜歌权已经交过来一次）：不猜了，直接公布答案放副歌
        room.giveUps.clear();
        room.failedAll = room.soloCorrect.length === 0;
        ctx.flow.toChorus(room);
        addLog(room, '两队都放弃了，公布答案');
      } else {
        room.giveUps.clear();
        room.transferred = true;
        room.activeSide = next;
        room.phase = 'claiming';
        room.claimDeadline = Date.now() + CLAIM_MS;
        ctx.flow.setClaimTurn(room, next);
        addLog(room, `${room.sides[side].name} 放弃了，猜歌权交给${room.sides[next].name}，${room.claimTurnName || '队员'}来选起始时间`);
      }
    }
  }
  // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 猜歌权交出去之后，队内按进队顺序依次来：只有轮到的那个人能定起点。
async function claim(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.phase !== 'claiming') return { status: 400, body: { error: '现在不用选起点' }, changed: false };
  if (room.activeSide !== player.side) return { status: 400, body: { error: '这一轮不是你们队猜歌' }, changed: false };
  // 队内按进队顺序依次来：只有轮到的那个人能定起点（别人看不到弹窗）
  if (room.claimTurnId && room.claimTurnId !== pid) {
    return { status: 400, body: { error: `现在轮到${room.claimTurnName || '队友'}定起点` }, changed: false };
  }
  room.claimSeq[player.side] = (room.claimSeq[player.side] || 0) + 1;
  // beginGuessing 内部原来自己会落盘；4a 起它返回 { changed }（true = 那一支原来落过盘），
  // 由它上报 changed、由 router 统一落盘（口径同 actions-play.mjs 的 `changed: !!left.changed`）。
  const r = ctx.flow.beginGuessing(room, body?.start);
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: !!r.changed };
}

// 撤回准备：开局前那 3 秒撤回大厅、副歌里那 3 秒留在副歌、组队倒计时里退出倒计时。
async function cancelCountdown(ctx, room, msg) {
  const { pid, player } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  // 单排模式：开局前那 3 秒——撤回大厅。准备状态只撤自己的（别人的准备是他们自己点出来的，
  // 不该被我一键清掉），歌和「加载好」的标记跟着这一首一起丢掉
  // （报完歌长阶段就变成 guessing 了，但倒计时还在走，所以两个阶段都算）
  const soloHeading =
    room.mode === 'solo'
    && !!room.countdownUntil
    && Date.now() < room.countdownUntil
    && (room.phase === 'starting' || room.phase === 'guessing')
    && !(room.soloCorrect || []).length;
  if (soloHeading) {
    room.phase = 'lobby';
    room.countdownUntil = 0;
    room.countdownDone = false;
    room.guessStartAt = 0;
    room.guessDeadline = 0;
    room.segmentAt = 0;
    room.nextSegmentAt = 0;
    room.segmentIndex = 0;
    room.segmentStarts = [];
    room.nextStartAt = null;   // 下一段还没定（ADR-0001：没有下一段）
    room.ready.delete(pid);
    clearParts(room, 'cur');
    room.songId = null;
    room.songTitle = '';
    room.songArtist = '';
    room.songDuration = 0;
    room.startAt = 0;
    room.dur = 0;
    addLog(room, `${player.name} 取消了准备，先等一下`, 'cancel');
    return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
  }
  // 单排模式：换下一首前那 3 秒——留在副歌，准备状态撤掉
  if (room.phase === 'chorus' && (room.nextSongAt || room.awaitingLoad)) {
    room.nextSongAt = 0;
    room.awaitingLoad = false;
    room.ready.delete(pid);
    addLog(room, `${player.name} 取消了准备，先等一下`, 'cancel');
    return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
  }
  // 倒计时还没结束的话：退出倒计时、回到大厅；
  // 只取消「自己」的准备状态，别人的准备还留着
  if (room.phase === 'bidding' && room.countdownUntil && Date.now() < room.countdownUntil) {
    room.phase = 'lobby';
    room.countdownUntil = 0;
    room.countdownDone = false;
    room.bidDeadline = 0;
    room.bids = { red: null, blue: null };
    room.lastBidder = null;
    room.winner = null;
    room.activeSide = null;
    room.round = 1;
    room.startAt = 0;
    room.nextStartAt = null;   // 下一段还没定（ADR-0001：没有下一段）
    room.segmentStarts = [];
    room.dur = 0;
    room.songId = null;
    room.ready.delete(pid);
    const who = player && player.name ? player.name : '有人';
    addLog(room, `${who} 取消了准备`);
  }
  // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}
