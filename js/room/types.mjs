/* 房间状态机的类型定义：纯注释，零运行时（顶层零副作用）。
 * 字段形状抄自 js/room.mjs：Room / Side ← makeRoom()，Player ← join()，
 * ctx ← createRoomStore() 闭包里的跨模块共享可变状态。
 * Room 字段多，逐字段 @property 会超行数预算，所以标量字段按名单列在下面。
 */
/**
 * 队伍：红队 / 蓝队 / 单排的「所有人」。
 * @typedef {Object} Side
 * @property {'red'|'blue'|'solo'} id
 * @property {string} name            队名（红队 / 蓝队 / 所有人）
 * @property {string[]} members       队员 pid（队长永远是 members[0]）
 */
/**
 * 房里的一个人。
 * @typedef {Object} Player
 * @property {string} id              pid
 * @property {string} name            玩家名（进房时截到 20 字；名字定死在座位上，ADR-0029）
 * @property {string} clientId        玩家身份：这个浏览器的号码（ADR-0028；老房间可能是空串）
 * @property {string} secret          凭据：座位发的通行证（ADR-0030；老房间可能是空串）
 * @property {'red'|'blue'|'solo'} side
 * @property {boolean} online
 * @property {number} joinedAt        进房时刻（服务器时钟，毫秒）
 * @property {number} offlineSince    从什么时候起没有活连接了（0 = 现在还连着）；超时就被回收（ADR-0031）
 */
/**
 * 一个房间的全部状态（makeRoom() 建出来的那个对象）。
 * @typedef {Object} Room
 * @property {string} id              房号
 * @property {number} createdAt
 * @property {{red: Side, blue: Side, solo: Side}} sides
 * @property {Map<string, Player>} players
 * @property {{red: number, blue: number}} score
 * @property {Array<{id: string, name: string, points: number, ms: number}>} soloCorrect  ms = 这一手的猜对用时（毫秒）
 * @property {{red: number|null, blue: number|null}} bids
 * @property {{red: string, blue: string}} bidBy
 * @property {{red: number, blue: number}} claimSeq
 * @property {{side: string, playerId: string, name: string, points: number}|null} solved
 * @property {{seq: number, at: number, start: number, len: number}|null} replay
 * @property {Map<string, Object>} clients  pid → SSE 响应
 * @property {Array<Object>} chat
 * @property {Array<Object>} log
 * @property {Array<string>} library
 * @property {{status: string, count: number, error: string, at: number}} davState
 * @property {Object|null} davCfg
 * 其余字段（标量 / Map / Set）：ownerId / mode / totalSongs / soloDur / phase / startLock /
 *   emptySince（房间从什么时候起空着的；0 = 还有人）/
 *   playerScores / playerTimes / solvedCount / nowPoints / rematch / songIndex / songId / songKey / songs / songTitle /
 *   leftScores（已离场的人留下的分：键 = 玩家身份，ADR-0032）/
 *   songArtist / songDuration / chorusAt / chorusBySong / usedSongs / round / bidTurn /
 *   bidDeadline / countdownUntil / nextSongAt / nextSongId / nextSongDuration / nextLoadedParts /
 *   awaitingLoad / settleAt / settled / lastBidder / winner / activeSide / transferred / startAt /
 *   dur / claimDeadline / claimTurnId / claimTurnName / guessDeadline / startDeadline /
 *   replaySeq / replayAt / replayStart / replayLen / failedAll / giveUps / ready / loadedParts / sid / nameOrder / debug
 */
/**
 * 跨模块共享的可变状态（冻结面第 5 条：只能经 ctx 注入，禁止模块级可变状态）。
 * @typedef {Object} Ctx
 * @property {Map<string, Room>} rooms          所有房间
 * @property {Object|null} store                落盘用的 store（null = 不落盘）
 * @property {Map<string, number>} durationCache 曲库文件时长缓存
 * @property {Map<string, number>} badFiles     最近读不出来的文件（rel → 首次读失败的毫秒时刻；过期见 js/room/songs.mjs 的 BAD_FILE_TTL_MS）
 * @property {Object} dav                       WebDAV 客户端（含 displayRel：把非 UTF-8 的 rel 解成能看的名字）
 */
/** @typedef {Ctx} ctx */

export {};
