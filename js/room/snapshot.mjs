/* 房间快照：把房间状态压成给客户端看的那一份。
 *
 * 语句整段从 js/room.mjs 搬过来（只去掉了嵌套缩进）：字段名、键序、语义一个字没改。
 * snapshot(room, pid) 属于冻结面，键集合是冻结面（见 js/room/SPEC.md「## 不变量」第 1 条）。
 *
 * 快照要用的三个纯 helper（captainOf / standingsOf / rematchOf）已归位到 js/room/state.mjs，
 * 本模块改成从那里导入，不再自带实现。
 */
import { captainOf, standingsOf, rematchOf, isLastSong, isRevealed } from './state.mjs';

export function snapshot(room, pid = '') {
  const side = (id) => ({
    id,
    name: room.sides[id].name,
    captain: captainOf(room, id),
    members: room.sides[id].members.map((pid) => {
      const p = room.players.get(pid);
      if (!p) return null;
      return {
        id: p.id, name: p.name, online: p.online, ready: room.ready.has(p.id),
        captain: pid === captainOf(room, id),
        isOwner: !!room.ownerId && p.id === room.ownerId   // 建房的人（单排模式列表里给他挂个「房主」）
      };
    }).filter(Boolean)
  });
  // 歌名只在揭底之后才发出去：猜歌的时候前端拿不到答案（不然开控制台就作弊了）
  // 歌名只在揭底的时候下发（猜出来，或者两队都没猜出来）
  // 「揭底」这把尺跟脱敏共用（isRevealed，js/room/state.mjs）：各写一份必然漂移（ADR-0026）
  const reveal = isRevealed(room);
  return {
    id: room.id,
    phase: room.phase,
    mode: room.mode,          // bid（拍卖）| solo（单排）
    // 单排模式没有红蓝队：只有「所有人」这一组
    sides: room.mode === 'solo'
      ? { red: null, blue: null, solo: side('solo') }
      : { red: side('red'), blue: side('blue'), solo: null },
    score: { red: room.score.red, blue: room.score.blue },
    soloDur: room.soloDur,    // 单排模式每首播多少秒
    ownerId: room.ownerId || '',        // 房主的 pid
    isOwner: !!pid && pid === room.ownerId,   // 当前这个请求的人是不是房主
    songKey: room.songKey || '',   // 同一首歌稳定的缓存键（不泄露文件名）
    songIndex: room.songIndex,
    settled: !!room.settled,
    totalSongs: room.totalSongs,
    tempo: room.tempo || 'mid',   // 猜歌时长档位：short | mid | long（ADR-0023）
    practice: !!room.practice,     // 练习模式标记（ADR-0023）：不是档位，是独立标记
    segmentMs: room.segmentMs || 0,  // 每段多长
    round: room.round,
    songId: room.songId,
    song: reveal ? { title: room.songTitle, artist: room.songArtist, album: room.songAlbum || '', year: room.songYear || 0 } : null,
    songDuration: room.songDuration || 0,   // 歌多长（不剧透，只是长度）
    songYear: room.songYear || 0,   // 年代（选起点弹窗里给猜歌方参考，不剧透歌名）
    chorusAt: room.chorusAt || null,   // 副歌起点（秒）—— 谁先算出来就共享给全房间
    bids: { red: room.bids.red, blue: room.bids.blue },
    bidTurn: room.bidTurn,
    bidDeadline: room.bidDeadline,
    lastBidder: room.lastBidder,
    winner: room.winner,
    activeSide: room.activeSide,
    transferred: room.transferred,
    startAt: room.startAt,
    countdownUntil: room.countdownUntil,
    nextSongAt: room.nextSongAt || 0,
    nextSongId: room.nextSongId || '',
    nextSongDuration: room.nextSongDuration || 0,
    // 下一首的段起点（ADR-0011）：服务端定好，随快照下发 ⇒ 客户端在副歌里就能把下一首的片段取回来。
    // 0 = 还没定（下一首的歌长还不知道）
    nextSongStartAt: room.nextSongStartAt || 0,
    nextSongNextStartAt: room.nextSongNextStartAt || 0,
    countdownDone: !!room.countdownDone,
    dur: room.dur,
    claimDeadline: room.claimDeadline,
    claimTurnId: room.claimTurnId || '',
    claimTurnName: room.claimTurnName || '',
    guessDeadline: room.guessDeadline,
    giveUps: [...(room.giveUps || [])],
    guessStartAt: room.guessStartAt || 0,   // 全员一起开播的时刻（服务器时钟）
    segmentIndex: room.segmentIndex || 0,   // 单排模式：现在是第几段（0 起，一首最多 3 段）
    segmentAt: room.segmentAt || 0,         // 这一段从什么时刻开始放（服务器时钟）
    nextSegmentAt: room.nextSegmentAt || 0, // 下一段什么时候换（服务器时钟）
    // 下一段的歌内起点（服务端提前定好，ADR-0001）：null = 没有下一段；0 = 起点待定（歌长还不知道）
    nextStartAt: room.nextStartAt ?? null,
    roundMs: room.roundMs,           // 单排模式一首的竞猜总时长（跟着房间的猜歌时长档位走）
    solved: room.solved,
    failedAll: room.failedAll,
    readyCount: room.ready.size,      playerCount: room.players.size,
    loadedCount: room.loaded.size,     // 在线的人里有几个已经加载好这一首
    iLoaded: !!pid && room.loaded.has(pid),
    iLoadedNext: !!pid && room.nextLoaded.has(pid),
    nextLoadedCount: room.nextLoaded.size,
    awaitingLoad: !!room.awaitingLoad,   // 换下一首的倒计时数完了，正等着大家把音频取完
    settleAt: room.settleAt || 0,        // 单排最后一首：几秒后弹结算
    settled: !!room.settled,             // 结算已经弹出来（页面留在副歌）
    lastRound: isLastSong(room),      // 这是最后一首（没有下一首了）—— 练习模式永远不是
    playerScores: standingsOf(room),        // 个人得分（从高到低；带 timeMs = 总用时）
    soloCorrect: room.soloCorrect.map((x) => ({ id: x.id, name: x.name, points: x.points, ms: x.ms || 0 })),
    roundPlayers: room.soloRoundPlayers || 0,   // 这一首开始时房里的人数（记在案，不再决定分数）
    nowPoints: room.nowPoints || 0,        // 「现在猜对得几分」（单排猜歌阶段；ADR-0014）
    replay: room.replay,     // 最近一次重播：{seq, at, start, len, side, lockUntil}（at 是服务器时钟）
    replaySide: room.replaySide || null,          // 这次重播是谁点的（哪一队）
    replayLockUntil: room.replayLockUntil || 0,   // 这个队什么时候才能再点重播
    rematch: rematchOf(room, pid),          // 结算页的「再来一局 / 离开房间」表态
    rematchDeadline: room.rematchDeadline || 0,   // 表态窗口什么时候到点（0 = 窗口没开；ADR-0035）
    chat: room.chat,
    log: room.log.slice(-30),
    dav: room.davState,       // 曲库连接状况：ok / empty / error / unknown
    serverNow: Date.now()
  };
}
