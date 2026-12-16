/* 开局 / 换歌 / 推进（阶段 3 · 3c-2 从 js/room.mjs 的 game 侧整段搬出）
 *
 * 见 SPEC.md「阶段 3 · 3c · 3c-2」行。
 * 选歌族经 ctx.songs 取（不许跨模块 import 形成环）；
 * 纯 helper 从 js/room/state.mjs import；本模块顶层零副作用、零模块级可变状态。
 */
import { addLog, canStart, clampInt, isLastSong, clearParts } from './state.mjs';
import { openWindow } from './restart.mjs';
import { BID_WINDOW_MS, COUNTDOWN_MS, SOLO_START_WAIT_MS } from '../room-protocol.mjs';

export function createGame(ctx) {
  // 3c-4：返回 changed —— true = 这一支原来会落盘，false = 不会。
  async function startGame(room, opts = {}) {
    // 幂等锁：开赛中间要 await（查曲库、抽歌），这个窗口里再来一次「开始」
    // （连点两下、拍卖模式两条准备消息几乎同时到）会把同一局推进两遍：
    // 歌换两次、round 多加一次、日志里两条开赛记录。
    // 进门就同步落锁（第一个 await 之前），重入的直接返回；出错时 finally 里解锁。
    if (room.startLock) return { ok: false, error: '正在开局，等一下就好', changed: false };
    room.startLock = true;
    // 「正在开局」这个窗口里不许取消准备（ADR-0047）：曲库在验、歌在抽，这时候取消拦不住。
    // 这个标记进快照 ⇒ 页面把那颗「准备」按钮按下去（灰掉），也省得点了挨一句「正在开局」。
    room.startingUp = true;
    try {
      const check = canStart(room);
      if (!check.ok) return { ok: false, error: check.why, changed: false };
      // 开赛前先确认曲库连得上（以前只看“曲库空不空”，NAS 挂了会静默变成空）
      const lib = await ctx.songs.verifyLibrary(room);
      if (!lib.ok) return { ok: false, error: lib.error, changed: lib.changed };
      // 一局几首：房主可以改（1..100）。练习模式没有首数上限（totalSongs = 0）⇒ 不许改
      if (opts.totalSongs && room.totalSongs > 0) room.totalSongs = clampInt(opts.totalSongs, 1, 100, room.totalSongs);
      room.songIndex = 0;
      room.round = 1;
      room.score = { red: 0, blue: 0 };
      room.playerScores.clear();
      room.settleAt = 0;
      room.settled = false;
      room.solvedCount.clear();
      room.playerTimes.clear();   // 总用时也清零（ADR-0014）
      room.leftScores.clear();    // 已离场的人留下的分也清零（他是上一局的人，ADR-0032）
      room.rematch.clear();
      room.rematchDeadline = 0;   // 表态窗口关了（新的一局从头开始，ADR-0035）
      room.bids = { red: null, blue: null };
      room.bidBy = { red: '', blue: '' };
      room.lastBidder = null;
      room.winner = null;
      room.activeSide = null;
      room.transferred = false;
      room.solved = null;
      room.failedAll = false;
      room.countdownDone = false;
      room.bidTurn = 'red';
      if (room.mode === 'solo') {
        // 单排模式没有拍卖、没有选起点：直接开始放歌，等客户端报上歌长后随机取一段开播
        // 大厅里的「准备」先留着：这 3 秒里随时可能有人点「取消准备」退回大厅，
        // 撤掉全部准备的话别人也得重新点一遍。真正开播时（beginSoloGuessing）再清。
        // 开局前倒数 3 秒（只有这一次；后面「进入下一首」准备了就直接换歌）
        room.countdownUntil = Date.now() + COUNTDOWN_MS;
        room.phase = 'starting';
        room.startDeadline = Date.now() + SOLO_START_WAIT_MS;
        await ctx.songs.pickSong(room);
        // 歌长常常在 pickSong 时就知道（标签里带时长）⇒ 趁这一刻把这一首的段起点定好，
        // 客户端在倒计时里就能把第一段取回来（ADR-0004：开播那一刻不现取）。
        ctx.flow.prepareSoloSegments(room);
        // 这一首开始之后就把**再下一首**定下来（ADR-0011）：
        // 客户端在副歌里就能问它的信息、报它的歌长 ⇒ 服务端把它的段起点也定好 ⇒
        // 换过去那一刻不用现取（客户端手里已经有那一段的字节了）。
        if (!isLastSong(room)) ctx.songs.prepareNextSong(room);
        addLog(room, room.totalSongs > 0
          ? `比赛开始，一共 ${room.totalSongs} 首歌`
          : '练习开始，随便练（没有首数上限）');
        return { ok: true, changed: true };
      }
      // 全员准备好后先倒数 3 秒，再真正开拍（倒计时归零才轮到出价）
      room.phase = 'bidding';
      room.countdownUntil = Date.now() + COUNTDOWN_MS;
      room.bidDeadline = room.countdownUntil + BID_WINDOW_MS;
      await ctx.songs.pickSong(room);
      addLog(room, `比赛开始，一共 ${room.totalSongs} 首歌`);
      return { ok: true, changed: true };
    } finally {
      room.startLock = false;   // 出错也要解锁：不然这个房间再也开不了赛
      room.startingUp = false;  // 开局这段路走完了（或走砸了）⇒ 窗口关上
    }
  }

  // 副歌结束：清掉准备/加载标记，接着放下一首（歌用完了就进结算）
  async function advanceToNextSong(room, now) {
    // 副歌里已经把这个「下一首」取到本机的人：换过去以后就是「这一首加载好」，
    // 不用再让他们报一遍（客户端按歌去重，同一个歌号不会报第二次）。
    // 带过去的是**哪几块**（ADR-0039：四块都记）⇒ 换过去以后这一首的「谁走到哪一步」也接得上。
    const preparedRel = room.nextSongRel;
    const carried = preparedRel ? new Map(room.nextLoadedParts) : new Map();
    room.ready.clear();
    clearParts(room, 'cur');
    clearParts(room, 'next');
    room.awaitingLoad = false;
    room.awaitingLoadSince = 0;
    room.nextSongAt = 0;
    room.settleAt = 0;
    room.settled = false;
    if (isLastSong(room)) {
      room.phase = 'done';
      openWindow(room, now);   // 开表态窗口：30 秒内选「再来一局」或「离开房间」（ADR-0035）
      return;
    }
    room.songIndex += 1;
    room.round = 1;
    room.bids = { red: null, blue: null };
    room.bidBy = { red: '', blue: '' };
    room.lastBidder = null;
    room.winner = null;
    room.transferred = false;
    room.solved = null;
    room.failedAll = false;
    room.startAt = 0;
    room.nextStartAt = null;   // 新的一局：下一段还没定（ADR-0001）
    room.dur = 0;
    // 新的一局：段号归零。上一首若播到了第 3 段，段号会带着过来 ⇒
    // 「还有没有下一段」判错（`nextSegmentStart()` 拿 segmentIndex 比这一题的段数）
    // ⇒ 这一首的下一段起点算不出来（null）⇒ 客户端在倒计时里取不到下一段，
    // 副歌片段插到下一段前面，换段那一刻还得现取（音乐有空档）。
    room.segmentIndex = 0;
    room.segmentStarts = [];
    if (room.mode === 'solo') {
      room.phase = 'starting';
      room.startDeadline = now + SOLO_START_WAIT_MS;
    } else {
      room.phase = 'bidding';
      room.bidTurn = room.songIndex % 2 === 0 ? 'red' : 'blue';
      room.bidDeadline = now + BID_WINDOW_MS;
    }
    const picked = await ctx.songs.pickSong(room);
    // 单排模式：歌长常常在 pickSong 时就知道（标签里带时长）⇒ 趁这一刻把这一首的段起点定好，
    // 客户端在倒计时里就能把第一段取回来（ADR-0004：开播那一刻不现取）。
    // 副歌里就备好了起点（ADR-0011）⇒ 沿用它：客户端在副歌里就是按它把字节取回来的，
    // 换了起点那份字节就白下了。
    if (room.mode === 'solo') ctx.flow.prepareSoloSegments(room, picked && picked.prepared);
    // 这一首开始之后就把**再下一首**定下来（ADR-0011）：客户端在副歌里就能问它的信息、
    // 报它的歌长 ⇒ 服务端把它的段起点也定好 ⇒ 换过去那一刻不用现取。
    if (!isLastSong(room)) ctx.songs.prepareNextSong(room);
    // pickSong() 里会清空 loaded，所以放在它后面。只有在「抽到的还是准备好的那一首」时才算数：
    // 准备好的那首太短被换掉了的话，别人根本没取过新的这首，这份「已加载」不能挂到它头上。
    if (picked && preparedRel && picked.rel === preparedRel) {
      // 「下一首加载好了」＝**下一首第一段的字节已经在手里**（ADR-0036）。
      // ⇒ 换过去以后就是「这一首加载好了」，两种模式都一样带过去：
      //   · 拍卖模式：客户端在上一首的副歌阶段把下一首的音频取到手了（那一段）。
      //   · 单排模式：客户端在换歌倒计时里报上了歌长 ⇒ 服务端定了段起点 ⇒ 客户端取到了第一段
      //     ⇒ 报「下一首加载好了」（ADR-0036 把这个说法的含义定死了）。
      // 早先单排不带过去，是因为那时这句「准备好了」只意味着「拿到了这一首的**信息**」，
      // 真正要播的第一段要等服务端把起点定好才取得到（ADR-0004）⇒ 开播那一刻有人手里还没有那一段
      // ⇒ 他一个人迟到，而这一局的规矩是「所有人同一刻听同一段」（goal-and-requirements.md）。
      // 现在这个前提没了：换歌那一刻服务端等的就是「下一首加载好了」
      // （`onlineNextLoadedAll`）⇒ 带过去的人手里**确实有**那一段 ⇒ 不会有人迟到。
      // 而且不带过去的话，开播门（`onlineLoadedAll`）还得等各端在换歌之后重新报一遍
      // 「这一首加载好了」⇒ 整整晚一个来回（实测约 0.6 秒）⇒ 整首歌都迟开。
      for (const [id, parts] of carried) room.loadedParts.set(id, new Set(parts));
    }
  }

  return { startGame, advanceToNextSong };
}
