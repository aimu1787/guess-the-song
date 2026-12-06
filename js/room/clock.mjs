/* 房间时钟：单个房间这一轮该做什么（阶段 3 · 3d，从 js/room.mjs 的 tick 搬出）
 *
 * 粒度：**单个房间**（遍历房间表、决定要不要落盘都留在门面 js/room.mjs）。
 * 时间由调用方注入（now）——单元测试能用假时钟把每个分支逐个驱动到点/未到点；
 * 本模块**不读真实时钟**、不遍历房间表、不写 ctx（ctx 只读 flow/game/songs 三处）。
 *
 * 7 个分支的判定条件与先后顺序**逐字搬自** js/room.mjs 的 tick：
 *   ① bidding 倒计时归零 → ② bidding 超时自动出价 → ③ claiming 超时随机起点
 *   ④ solo+starting → ⑤ solo+guessing 换段 → ⑥ guessing 截止 → ⑦ chorus
 *
 * 落盘不在这里做：分支体只改房间状态，changed 由门面拿去决定要不要落盘。
 * 本模块顶层零副作用、零模块级可变状态。
 */
import {
  addLog, onlineLoadedAll, onlineNextLoadedAll, other, songReadyAll, isLastSong, isPractice, segmentCount, hasPart,
} from './state.mjs';
import {
  AWAIT_LOAD_MS, BID_WINDOW_MS, CLAIM_MS, COUNTDOWN_MS, MAX_ROUNDS,
} from '../room-protocol.mjs';
// 表态窗口与复位（ADR-0035）：窗口开在结算那一刻，到点没表态的人被移出房间
import { openWindow, resetForNext } from './restart.mjs';
// 分档计分（ADR-0014）：「现在猜对得几分」的定义在 js/score-ladder.mjs
import { nowPointsOf } from '../score-ladder.mjs';

export function createClock(ctx) {
  // 同名解构：分支体逐字搬自 js/room.mjs 的 tick，调用点只多一个 now 实参（3d 注入面）。
  const {
    beginSoloGuessing, nextSoloSegment, placeBid, setClaimTurn, award, beginGuessing, toChorus, dropNonVoters,
  } = ctx.flow;
  const { advanceToNextSong } = ctx.game;
  const { prepareNextSong } = ctx.songs;

  // 单个房间走一轮时钟；返回 changed = 这一轮有没有改到房间状态（要不要落盘）。
  async function tick(room, now) {
    let changed = false;
    // 后台任务改的房间状态要在这儿认一下（ADR-0011：后台读下一首的歌长 ⇒ 定好它的段起点）。
    // 认了 ⇒ 门面落盘 + 推快照 ⇒ 客户端在下一份快照里看到 nextSongStartAt ⇒ 去取下一首的片段。
    // （落盘点不许新增 ⇒ 借时钟这一拍，不另开一处。）
    if (room.nextSongMetaDirty) {
      room.nextSongMetaDirty = false;
      changed = true;
    }
    // 后台等到了**这一首**的精确歌长（ADR-0044）：数字改对了、起点也定好了 ⇒ 认一下 ⇒ 落盘 + 推快照。
    // （落盘点不许新增 ⇒ 同样借时钟这一拍。）
    if (room.songMetaDirty) {
      room.songMetaDirty = false;
      changed = true;
    }
    // 表态窗口到点（ADR-0035）：没表态的人自动离开房间，房间复位回大厅等人重新准备。
    // 放在分支链前面：复位把相位改回 lobby，后面的分支就都不会命中了。
    if (room.rematchDeadline && now >= room.rematchDeadline) {
      room.rematchDeadline = 0;
      dropNonVoters(room, { timeout: true });
      if (room.players.size > 0) {
        resetForNext(room);
        addLog(room, '新一局开始，大家再准备一次');
      }
      changed = true;
    }
    if (room.phase === 'bidding' && !room.countdownDone && room.countdownUntil && now >= room.countdownUntil) {
      // 开场倒计时结束，比赛正式开始：这时候才清掉大厅里的「准备」标记
      room.countdownDone = true;
      room.ready.clear();
      room.bidDeadline = now + BID_WINDOW_MS;   // 倒计时那几秒不算进第一队的出价窗口
      changed = true;
    }
    if (room.phase === 'bidding' && now >= room.bidDeadline) {
      // 该队 10 秒里没出（更低的）价：上一手的价格就成交；
      // 一个人都没出过价的话按 3 秒自动成交，别让比赛卡住。
      const turn = room.bidTurn;
      let win = null;
      if (room.lastBidder && room.bids[room.lastBidder] != null) win = room.lastBidder;
      if (!win) { placeBid(room, turn, 3, { auto: true }); win = turn; }
      addLog(room, `${room.sides[win].name} 的 ${room.bids[win]} 秒成交`);
      award(room, win, now);
      changed = true;
    } else if (room.phase === 'claiming' && now >= room.claimDeadline) {
      // 超时没选起点：随机挑一个起点，直接开始播
      const total = room.songDuration || 0;
      const lo = 3;
      const hi = total ? Math.max(lo, total - 30) : 0;
      const sec = hi > lo ? lo + Math.floor(Math.random() * (hi - lo + 1)) : (hi === lo ? lo : 0);
      addLog(room, `选起点超时，随机从 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} 开始播放`);
      beginGuessing(room, sec, now);
      changed = true;
    } else if (room.mode === 'solo' && room.phase === 'starting') {
      // 单排模式：等客户端把歌长报上来再随机取起点；超时了就从头开始。
      // 但**开局那 3 秒倒计时必须先数完** —— 数到一半就切到 guessing 的话，
      // 页面上的倒计时还在数、音频/封面的请求却已经打上了「猜歌阶段」的标签，
      // 看起来就像猜歌开始之后又在取歌、取封面、报时长。
      const countdownOver = now >= (room.countdownUntil || 0);
      // 还得等在线的人都把这一首取到本机：没取完就开播，前台只能边下边听，
      // 60 秒的计时也白白跑掉了 —— 页面上这时显示「正在加载中」遮罩
      // 歌长还不知道（VBR 的 mp3 没有头、假的测试曲库）也不能干等：在线的人都把音频取到本机就开赛，
      // 先从 0:00 放，等有人把歌长报上来再 resegmentSolo 换一段（以前是等 60 秒超时）
      if ((countdownOver && onlineLoadedAll(room)) || now >= room.startDeadline) {
        beginSoloGuessing(room, now);
        changed = true;
      }
    } else if (room.mode === 'solo' && room.phase === 'guessing' && now >= room.nextSegmentAt
               && (room.segmentIndex || 0) + 1 < segmentCount(room) && now < room.guessDeadline) {
      // 单排模式：一段到点就换一个新的随机片段接着放（段数由「题长 ÷ 段长」定：每一档都是 3 段）
      nextSoloSegment(room, now);
      changed = true;
    } else if (room.phase === 'guessing' && now >= room.guessDeadline) {
      if (room.mode === 'solo') {
        // 单排模式：时限到了就收工，公布答案播副歌
        room.failedAll = room.soloCorrect.length === 0;
        toChorus(room);
        addLog(room, room.soloCorrect.length ? '时间到，公布答案' : '没人答对，公布答案');
        changed = true;
      } else if (!room.transferred) {
        room.transferred = true;
        room.activeSide = other(room.activeSide);
        room.phase = 'claiming';
        room.claimDeadline = now + CLAIM_MS;
        setClaimTurn(room, room.activeSide);
        addLog(room, `${room.sides[room.activeSide].name} 接管猜歌，${room.claimTurnName || '队员'}来选起始时间`);
      } else if (room.round < MAX_ROUNDS) {
        room.round += 1;
        room.transferred = false;
        room.activeSide = room.round % 2 === 1 ? room.winner : other(room.winner);
        room.phase = 'claiming';
        room.claimDeadline = now + CLAIM_MS;
        setClaimTurn(room, room.activeSide);
        addLog(room, `第 ${room.round} 轮：两队播放时长各 +1 秒（最多 5 秒），${room.claimTurnName || '队员'}来选起始时间`);
      } else {
        room.failedAll = true;
        toChorus(room);
        addLog(room, '两队都猜歌失败');
      }
      changed = true;
    } else if (room.phase === 'chorus' && room.players.size > 0) {
      // 单排模式的最后一首：没有下一首可点了 —— 副歌继续循环，3 秒后自己弹结算。
      // 阶段一直留在 chorus，页面就不会跳走（结算只是盖在上面的一层）。
      if (room.mode === 'solo' && isLastSong(room)) {
        if (!room.settled) {
          if (!room.settleAt) {
            room.settleAt = now + COUNTDOWN_MS;
            addLog(room, '最后一首猜完了，3 秒后看结算');
            changed = true;
          } else if (now >= room.settleAt) {
            room.settleAt = 0;
            room.settled = true;
            // 结算浮层盖上来了 ⇒ 开表态窗口：30 秒内选「再来一局」或「离开房间」（ADR-0035）
            openWindow(room, now);
            changed = true;
          }
        }
      } else {
        // 最后一首没有「下一首」：拍卖模式也别去预取一首永远不会播的歌
        // （以前这里照样 prepareNextSong，客户端白下一整首、还多建一个 blob）
        const lastSong = isLastSong(room);
        // 副歌里：这一首的人都点了「进入下一首」、也把下一首加载好了，就往下走。
        // 只等「这一首里的人」——中途加入的人没报过这一首的加载，他不欠这一首的账（ADR-0017）。
        if (!room.nextSongAt) {
          if (songReadyAll(room)) {
            // 倒计时一开场就把下一首定下来推出去：客户端在这 3 秒里先下载，别等数完再开始
            if (!lastSong) prepareNextSong(room);
            // 换歌前也数 3 秒（数的时候还停在副歌，所以点「取消准备」能撤回来）
            room.nextSongAt = now + COUNTDOWN_MS;
            addLog(room, '即将进入下一首');
            changed = true;
          }
        } else if (now < room.nextSongAt) {
          // 还在数，等着
        } else if (!lastSong && !onlineNextLoadedAll(room) && now - (room.awaitingLoadSince || now) < AWAIT_LOAD_MS) {
          // 数完了但还有人的下一首没取到本机：先停在副歌，页面上立刻显示「正在加载中」。
          // 绝不能这时候就换歌 —— 换了客户端只能重新按 Range 下一遍，那一首就成了两次回源。
          // 只等 AWAIT_LOAD_MS：有人一直报不上来就放行，别把大家永远卡在这一页。
          if (!room.awaitingLoad) {
            room.awaitingLoad = true;
            room.awaitingLoadSince = now;
            const who = [...room.players.values()]
              .filter((p) => p.online && !hasPart(room, 'next', p.id, 'seg1'))
              .map((p) => p.name)
              .join('、');
            addLog(room, `等 ${who || '大家'} 把下一首取下来再换歌`);
            changed = true;
          }
        } else {
          if (room.awaitingLoad && !onlineNextLoadedAll(room)) {
            addLog(room, '等太久了，先换下一首，到了再接着加载');
          }
          room.nextSongAt = 0;
          room.awaitingLoad = false;
          room.awaitingLoadSince = 0;
          await advanceToNextSong(room, now);
          changed = true;
        }
      }
    }
    // 「现在猜对得 N 分」随用时往下掉（ADR-0014）：每过一档（10 秒）少 1 分。
    // 快照不是每 400ms 都推（只在状态真变时推）⇒ 不比较的话，这个数最多会陈旧 20 秒
    //（换段那一刻才推）。所以：**档位变了才推一份** —— 一题最多推 5 份（0/10/20/30/40 秒各一份）。
    // 放在分支链之后：换段那一拍同时改了段号和分数，两件事合一份快照推出去。
    if (room.mode === 'solo' && room.phase === 'guessing' && !isPractice(room)) {
      // 题长跟着房间的猜歌时长档位走（ADR-0023）：长档 60 秒 ⇒ 6 档，中档 45 秒 ⇒ 5 档，短档 30 秒 ⇒ 3 档
      const p = nowPointsOf(now, room.guessStartAt, room.roundMs);
      if (p !== room.nowPoints) {
        room.nowPoints = p;
        changed = true;
      }
    }
    return changed;
  }

  return { tick };
}
