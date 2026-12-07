// 猜歌 / 副歌 / 收尾族的 action（阶段 3 · 第二轮 3c-3）：从 js/room.mjs 的 handle 里逐字搬出。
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
// 纯 helper（addLog / addChat / canStart）直接从 js/room/state.mjs import。
import { addLog, addChat, canStart, isPractice, isRevealed } from './state.mjs';
// 脱敏（ADR-0026）：说出去的话里命中的**歌名**换成方块 —— 纯函数，在写入之前做。
import { maskText } from './mask.mjs';
// 重开一局（ADR-0035）：表态窗口开没开、谁在下一局里、下一局怎么复位
import { againIds, resetForNext, windowOpen } from './restart.mjs';
// judgeGuess 还住在 js/room.mjs（22 名再导出面之一，`export function` 是函数声明 → 提升，
// 循环 import 安全）；搬过来会让本模块超 300 行，所以只 import 不搬。
import { judgeGuess } from '../room.mjs';
import { BID_WINDOW_MS } from '../room-protocol.mjs';
// 分档计分（ADR-0014）：得分由「猜对用时」决定，算法的定义在 js/score-ladder.mjs
// （页面画悬浮提示也用那一份 ⇒ 两边不会各写一套而慢慢漂移）。
import { elapsedOf, pointsFor } from '../score-ladder.mjs';

export function createPlayActions(ctx) {
  // 装配顺序（SPEC）：ctx → songs → flow → game → actions-*，所以这里 ctx.flow / ctx.game 已就位。
  if (!ctx || !ctx.flow || !ctx.game) throw new Error('createPlayActions: ctx 未装配');
  return { guess, ready, songs, chat, state, chorus, rematch, debug };
}

// 脱敏（ADR-0026）：歌名还压着才遮 —— 揭底之后歌名本来就公开了，再遮是白遮。
// 遮不遮用揭底那把尺（isRevealed），跟快照共用一份（各写一份必然漂移）。
function maskIfHidden(room, text) {
  if (isRevealed(room)) return { text: String(text || ''), hit: false };
  return maskText(text, room.songTitle, room.songArtist);
}

// 抢答：单排模式大家一起猜（先答对的分高），拍卖模式只有有猜歌权的那一队能答。
async function guess(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.phase !== 'guessing') return { status: 400, body: { error: '现在不接受抢答' }, changed: false };
  // 点过「放弃」的人不能再猜（页面已经把输入框和「猜」锁了，这里再挡一道）
  if (room.giveUps.has(pid)) return { status: 400, body: { error: '你这一首已经放弃了，先点「放弃」收回再猜' }, changed: false };
  // 单排模式：大家一起猜，先答对的分高（3/2/1 分），三个人答对就收工
  if (room.mode === 'solo') {
    if (room.soloCorrect.some((x) => x.id === pid)) {
      return { status: 400, body: { error: '你已经答对过啦' }, changed: false };
    }
    const text0 = String(body?.text || '').trim().slice(0, 60);
    if (!text0) return { status: 400, body: { error: '先写点什么' }, changed: false };
    // 歌名可能带着「歌手 - 歌名」的文件名形状，两种都比一遍；歌手写进猜测里也算对
    const ok0 = judgeGuess(text0, room.songTitle, room.songArtist)
      || judgeGuess(text0, room.songTitle.replace(/^.*\s-\s/, ''), room.songArtist);
    if (!ok0) {
      // 猜错也只留一行：房间日志里用危险色说清楚「谁猜了什么、不对」
      // 带上是谁猜的（`by`）：别人那边要弹一条危险色的提示条，自己那边就不用再弹给自己
      // 「xxx」是**脱敏后**的（ADR-0026）：判定拿原文比，脱敏只作用于给别人看的文字
      const masked = maskIfHidden(room, text0);
      addLog(room, `${player.name} 猜「${masked.text}」，不对`, 'err', player.id);
      return { status: 200, body: { ok: true, correct: false, state: ctx.snapshot(room, pid), masked: masked.hit }, changed: true };
    }
    // 计分按「猜对用时」分档（ADR-0014 · GTS-11）：用时 = 判定答对这一刻 − 这一题的开播时刻。
    // 同一题里谁先答对谁用时短 ⇒ 分数高；晚答的人照样有分（末档 1 分），不比不比。
    // 用时一律在服务端算：两端时钟有差，客户端自己算出来的数跟别人看到的不一样。
    // 档数跟着这一题的时长走（room.roundMs = 房间的猜歌时长档位给的题长，ADR-0023）：
    // 长档 60 秒 ⇒ 6/5/4/3/2/1，中档 45 秒 ⇒ 5/4/3/2/1，短档 30 秒 ⇒ 3/2/1。
    const now = Date.now();
    const roundMs = room.roundMs;
    const ms = elapsedOf(now, room.guessStartAt, roundMs);
    // 练习模式不计分（ADR-0015）：一个人练，计分没有意义
    const points = isPractice(room) ? 0 : pointsFor(ms, roundMs);
    room.soloCorrect.push({ id: pid, name: player.name, points, ms });
    room.playerScores.set(pid, (room.playerScores.get(pid) || 0) + points);
    room.solvedCount.set(pid, (room.solvedCount.get(pid) || 0) + 1);
    // 总用时：答对那几回的用时之和（结算页同分时按它排先后）
    if (!isPractice(room)) room.playerTimes.set(pid, (room.playerTimes.get(pid) || 0) + ms);
    // 单排模式：答对的人不公布歌名（歌名等到副歌环节揭底），只说谁加了分、用了多久
    addLog(room, isPractice(room)
      ? `${player.name} 猜对了`
      : `${player.name} 猜对了，+${points} 分（用了 ${(ms / 1000).toFixed(1)} 秒）`, 'ok');
    // 房里在线、而且还没点「放弃」的人都答对才结束这一首（点了放弃的人本来就不打算答了，
    // 不该让整局一直等到时限）
    const online = [...room.players.values()].filter((p) => p.online);
    const gave = online.filter((p) => room.giveUps.has(p.id)
      && !room.soloCorrect.some((x) => x.id === p.id)).length;
    const need = Math.max(1, online.length - gave);
    if (room.soloCorrect.length >= need) {
      room.solved = { side: 'solo', playerId: pid, name: player.name, points };
      ctx.flow.toChorus(room);
      addLog(room, gave > 0
        ? `剩下 ${need} 个人都答对了，公布答案`
        : `房里 ${online.length} 个人都答对了，公布答案`);
    }
    return { status: 200, body: { ok: true, correct: true, points, ms, state: ctx.snapshot(room, pid) }, changed: true };
  }
  if (room.activeSide !== player.side) return { status: 400, body: { error: '这一轮不是你们队猜歌，对方先来' }, changed: false };
  const text = String(body?.text || '').trim().slice(0, 60);
  if (!text) return { status: 400, body: { error: '先写点什么' }, changed: false };
  const correct = judgeGuess(text, room.songTitle, room.songArtist)
    || judgeGuess(text, room.songTitle.replace(/^.*\s-\s/, ''), room.songArtist);
  if (correct) {
    const points = 6 - room.dur;
    room.score[player.side] += points;
    room.playerScores.set(pid, (room.playerScores.get(pid) || 0) + points);
    room.solvedCount.set(pid, (room.solvedCount.get(pid) || 0) + 1);
    room.solved = { side: player.side, playerId: pid, name: player.name, points };
    ctx.flow.toChorus(room);
    addLog(room, `${player.name} 猜对了《${room.songTitle}》，${room.sides[player.side].name} +${points} 分`, 'ok');
    return { status: 200, body: { ok: true, correct: true, points, state: ctx.snapshot(room, pid) }, changed: true };
  }
  // 猜错那行里的猜测文字是**脱敏后**的（ADR-0026）
  const masked = maskIfHidden(room, text);
  addLog(room, `${player.name} 猜「${masked.text}」，不对`, 'err', player.id);
  return { status: 200, body: { ok: true, correct: false, state: ctx.snapshot(room, pid), masked: masked.hit }, changed: true };
}

// 「准备」：大厅里点一下算准备（大家都准备好了就开局），副歌里点一下算「进入下一首」。
async function ready(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  // 结算阶段（表态窗口开着）：「准备」的意思是「我要参加下一局」（ADR-0035）。
  // 本局玩家都准备好了 ⇒ 把没表态的人移出房间 ⇒ 复位 ⇒ 按移出之后的房间判能不能起跑。
  if (windowOpen(room)) {
    // 先移人，再算「本局玩家」名单（ADR-0035）：名单里混着已经掉线走掉的人，
    // 这一轮就永远等不齐 —— 移出必须发生在名单算出来之前。
    ctx.flow.dropOffline(room, { keep: pid });
    const ids = againIds(room);
    if (!ids.includes(pid)) {
      return { status: 400, body: { ok: false, error: '这一局你不在里面' }, changed: false };
    }
    const want = typeof body?.ready === 'boolean' ? body.ready : !room.ready.has(pid);
    const changed = want !== room.ready.has(pid);
    if (want) room.ready.add(pid);
    else room.ready.delete(pid);
    if (changed) {
      addLog(room, `${player.name} ${want ? '准备好了' : '取消了准备'}`, want ? 'ready' : 'cancel', pid, true);
    }
    if (!ids.every((id) => room.ready.has(id))) {
      return { status: 200, body: { ok: true, waiting: '等本局的人都准备好', state: ctx.snapshot(room, pid) }, changed: true };
    }
    // 先移人，再判条件：没表态的人不在下一局里（哪怕他还在线、还占着名字）
    ctx.flow.dropNonVoters(room);
    resetForNext(room);
    addLog(room, '新一局开始，大家再准备一次');
    const balance = canStart(room);
    if (!balance.ok) {
      // 起不来就留在大厅等人（ADR-0035）：人不够就明说缺什么，别把人踢了又不说
      const tail = room.mode === 'solo' ? '' : '，等人数配平了再开始';
      addLog(room, `都准备好了，但${balance.why}${tail}`);
      return { status: 200, body: { ok: true, waiting: balance.why, state: ctx.snapshot(room, pid) }, changed: true };
    }
    // 【ADR-0045】跟大厅那一支一样：开局放后台跑，这发 /ready 立刻返回
    // （再验曲库 + 抽歌读歌名/歌长 ⇒ 两次网络往返，塞在同步路径里要将近一秒）。
    ctx.game.startGame(room, {}).then((r) => {
      if (r && r.ok) addLog(room, '大家都准备好了，比赛开始');
      else if (r && r.error) addLog(room, r.error, 'err');
      ctx.save(room);
    }).catch((e) => {
      addLog(room, `开不了局：${e?.message || e}`, 'err');
      ctx.save(room);
    });
    return { status: 200, body: { ok: true, starting: true, state: ctx.snapshot(room, pid) }, changed: true };
  }
  if (room.phase === 'lobby') {
    // 大厅里：点一下算准备，再点一下取消；大家都准备好了就开始比赛。
    // 带 `ready: true/false` 就按它办（脚本/测试要幂等，别被 toggle 反着来）
    const want = typeof body?.ready === 'boolean' ? body.ready : !room.ready.has(pid);
    // 开局正在后台跑（ADR-0045）⇒ 这不到一秒里不许取消准备：
    // 曲库在验、歌在抽，取消也拦不住 ⇒ 直接说清楚，别让人以为取消了。
    if (!want && room.startLock) {
      return { status: 400, body: { ok: false, error: '正在开局，等一下就好' }, changed: false };
    }
    const changed = want !== room.ready.has(pid);
    if (want) room.ready.add(pid);
    else room.ready.delete(pid);
    // 准备 / 取消准备的声音要整个房间都听得到，所以记一条「只出声」的房间日志
    // （状态本来就是这样就不再播一遍声音、也不重开倒计时）
    if (changed) {
      addLog(room, `${player.name} ${room.ready.has(pid) ? '准备好了' : '取消了准备'}`,
             room.ready.has(pid) ? 'ready' : 'cancel', pid, true);
    }
    const all = [...room.players.values()].filter((p) => p.online).every((p) => room.ready.has(p.id));
    if (all) {
      // 人齐了还不够：两队都要有人、人数相差不超过 1，才开始倒计时
      const balance = canStart(room);
      if (!balance.ok) {
        // 「等人数配平了再开始」是拍卖模式的话（那边有两队要配平）；
        // 单排模式只有一条线，没有队伍要配平 ⇒ 不带这个尾巴（GTS-43）
        const tail = room.mode === 'solo' ? '' : '，等人数配平了再开始';
        addLog(room, `都准备好了，但${balance.why}${tail}`);
        // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
        return { status: 200, body: { ok: true, waiting: balance.why, state: ctx.snapshot(room, pid) }, changed: true };
      }
      // 已经在数了就别再数一遍（重复的「准备」不该把倒计时重开、把歌换掉）
      if (room.countdownUntil) {
        return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: false };
      }
      // 【ADR-0045】开局要两次网络（再验一遍曲库 + 抽歌读歌名/歌长）⇒ 塞在这发 /ready 的
      // 同步路径里，点「准备」的人得干等（线上实测 715ms：扫 264 首曲库 ~200ms + 读歌 ~450ms）。
      // ⇒ 这发立刻返回，开局放后台跑：后台跑完自己落盘广播（相位变了 ⇒ 页面靠 SSE 切过去），
      // 开不了局也落盘（错误写进房间日志 + davState）。倒计时还是开局之后才开数，
      // 所以从点下「准备」到开播的总时长不变 —— 变的只是「点完不用干等」。
      ctx.game.startGame(room, {}).then((r) => {
        if (r && r.ok) addLog(room, '大家都准备好了，比赛开始');
        else if (r && r.error) addLog(room, r.error, 'err');
        ctx.save(room);
      }).catch((e) => {
        addLog(room, `开不了局：${e?.message || e}`, 'err');
        ctx.save(room);
      });
      return { status: 200, body: { ok: true, starting: true, state: ctx.snapshot(room, pid) }, changed: true };
    }
    // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
    return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
  }
  // 副歌里：点一下算「进入下一首」，再点一下收回（倒计时已经开数就一并作废）。
  // 带 body.ready=true / false 就是明确要「准备」还是「取消」，不带就按点击当开关。
  if (room.phase === 'chorus') {
    const want = typeof body?.ready === 'boolean' ? body.ready : !room.ready.has(pid);
    if (!want) {
      room.ready.delete(pid);
      if (room.nextSongAt) room.nextSongAt = 0;
      addLog(room, `${player.name} 取消了准备，先等一下`, 'cancel');
      return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
    }
  }
  room.ready.add(pid);
  addLog(room, `${player.name} 准备好了`, 'ready', pid, true);
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 一局几首歌只在建房时定，进了房间（连房主）都不能改。
async function songs(ctx, room, msg) {
  const { player } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  if (room.mode === 'solo') {
    // 单排模式：歌曲数和播放时长只在建房时定，进了房间（包括房主）都不能改
    return { status: 400, body: { error: '一局几首歌只能在建房时设定' }, changed: false };
  }
  // 拍卖模式也一样：歌曲数只在建房时定，房间建好了就不能再改
  return { status: 400, body: { error: '一局几首歌只能在建房时设定' }, changed: false };
}

// 聊天。（原 case 里局部变量叫 msg，跟本函数的 msg 形参同名会 TDZ，这里改名 sent，语义不变。）
async function chat(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  // 消息进房间之前先脱敏（ADR-0026）：命中歌名的那一段换成方块 ——
  // 写进 room.chat 的、广播给每个人的、写进 SQLite 的，是同一份脱敏版
  const masked = maskIfHidden(room, body?.text);
  const sent = addChat(room, pid, masked.text);
  if (!sent) return { status: 400, body: { error: '说点什么吧' }, changed: false };
  // masked 标记只出现在**回应**里（不是快照字段，键集合照旧冻结）：页面据此给写的人弹一句提示
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid), masked: masked.hit }, changed: true };
}

// 纯查询：拉一次房间状态。
async function state(ctx, room, msg) {
  const { pid } = msg;
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: false };
}

// 谁先算出来副歌起点，就共享给全房间，省得每个人都下一遍整首。
// 带歌号（body.song）= 报的是**下一首**（ADR-0036）：换歌倒计时里客户端就把下一首的副歌起点
// 报上来（那时候下一首已经定了，但这一首还在副歌里播）⇒ 报错了会污染这一首的 chorusAt。
// ⇒ 带歌号且那一首不是「当前这一首」时，只按歌号存（缓存 + 落盘），不动 room.chorusAt。
async function chorus(ctx, room, msg) {
  const { pid, player, body } = msg;
  // 不在房里的人不许改房间的副歌起点（别的 action 都先查这一条）
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  const at = Number(body?.at);
  if (!isFinite(at) || at < 0) return { status: 400, body: { error: '副歌起点不合法' }, changed: false };
  const sid = typeof body?.song === 'string' && body.song ? body.song : '';
  const isCurrent = !sid || sid === room.songId;
  const floor = Math.floor(at);
  if (isCurrent) room.chorusAt = floor;
  // 服务器记住这首歌的副歌起点：同一首歌再出现（换一局、下一轮）直接复用
  const rel = sid ? room.songs.get(sid) : room.songs.get(room.songId);
  if (rel) {
    ctx.caches.chorusCache.set(rel, floor);
    if (ctx.store) { try { ctx.store.setChorus(rel, floor); } catch { /* 下次再存 */ } }
    if (sid) room.chorusBySong.set(sid, floor);
  }
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 结算页：每人表态「再来一局」（= 参加下一局）还是「离开房间」（自己走人）。
// 表态窗口 30 秒：到点还没表态的人按「离开房间」算（ADR-0035，窗口由时钟收）。
async function rematch(ctx, room, msg) {
  const { pid, player, body } = msg;
  if (!player) return { status: 400, body: { error: '你不在这个房间里' }, changed: false };
  const choice = body?.choice === 'quit' ? 'quit' : 'again';
  if (choice === 'quit') {
    // 选「离开房间」就是直接走人，不用等别人表态
    room.rematch.delete(pid);
    ctx.flow.leave(room, pid, { logText: `${player.name} 离开了房间` });
    // 一定要广播：他走了，房里的人得看见 —— 不广播的话，已经回大厅的人还看着旧名单
    // （原来这里只在「房间被删掉」时才广播 ⇒ 大厅里的名单不更新，GTS-9）
    return { status: 200, body: { ok: true, left: true, state: null }, changed: true };
  }
  room.rematch.set(pid, choice);
  addLog(room, `${player.name} 选择了再来一局`);
  // 谁表态都把结算时离线的人请出去（他没法表态，也没法参加下一局）。
  // 不是「只有第一个人表态才清一次」：人是陆续掉线的，等第二个人表态时才掉线的那个
  // 也得清掉 —— 不然他一直占着「本局玩家」的名额，这一局永远等不齐（ADR-0035）。
  ctx.flow.dropOffline(room, { keep: pid });
  // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}

// 自测钩子：只在开了 debug 的房间里能用。
async function debug(ctx, room, msg) {
  const { pid, body } = msg;
  if (!room.debug) return { status: 403, body: { error: '这个房间没开调试' }, changed: false };
  const op = body?.op;
  if (op === 'expire') {
    if (room.phase === 'guessing') room.guessDeadline = Date.now() - 1;
    else if (room.phase === 'bidding') room.bidDeadline = Date.now() - 1;
    else if (room.phase === 'claiming') room.claimDeadline = Date.now() - 1;
    else return { status: 400, body: { error: '现在没有倒计时可以提前' }, changed: false };
  } else if (op === 'truth') {
    // 自测用：当前这局的歌名（调试房间才有）
    return { status: 200, body: { ok: true, title: room.songTitle || '', artist: room.songArtist || '' }, changed: false };
  } else if (op === 'nextSong') {
    room.songIndex += 1;
    room.phase = 'bidding';
    room.bids = { red: null, blue: null };
    room.round = 1;
    room.bidTurn = room.songIndex % 2 === 0 ? 'red' : 'blue';
    room.bidDeadline = Date.now() + BID_WINDOW_MS;
  } else {
    return { status: 400, body: { error: '不认识的调试操作' }, changed: false };
  }
  // 3c-4：原来这里会落盘 → 收敛后由 router 统一落盘
  return { status: 200, body: { ok: true, state: ctx.snapshot(room, pid) }, changed: true };
}
