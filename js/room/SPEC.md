---
id: guess-the-song-room
type: module-design
status: active
title: 房间状态机（js/room）
parent: guess-the-song-goal
tags: [state-machine, snapshot, idempotency]
---

# 房间状态机（js/room）

本文件拥有 Node 进程内房间状态机（`js/room/**`，含门面 `js/room.mjs`）的契约；它放在 `js/` 目录下，只是为了让协议常量与浏览器侧共用同一份文件 —— 它不在浏览器里跑。
本文档引用的代码位置实测于 `e2a794d` 树（建房即落盘修复 `ec886e5` 之后重锚）。

## 职责与边界

房间的全部规则都在这里：建房、进出、准备、拍卖、选起点、猜歌、分段、副歌、结算、重播、时钟推进、落盘与广播。它不知道 HTTP 的形状（那是 `server/` 的事），也不生成 HTML。

| 文件 | 职责 |
|---|---|
| `types.mjs` | 房间 / 玩家 / 快照的 JSDoc typedef，零运行时 |
| `state.mjs` | 纯函数族（`addLog` / `durationFor` / `clock` / `other` / `canStart` / `clampInt` / `isRevealed` …），不做 I/O |
| `mask.mjs` | 纯函数族（`maskText`）：把话里命中的**歌名**换成方块（ADR-0026），不做 I/O |
| `snapshot.mjs` | `snapshot(room, pid)`：房间状态的**唯一出口** |
| `store.mjs` | `createPersist({store, rooms, makeRoom, snapshot, dav})` → `{roomRecord, broadcast, save, flush, restore, dirty}`；`createSongKeys(store)` → `{songKeyFor}` |
| `songs.mjs` | `createSongs(ctx)`：选歌、校验曲库、抽歌、副歌与歌长缓存、`knownShort` 谓词 |
| `game.mjs` | `createGame(ctx)`：`startGame` / `advanceToNextSong` |
| `flow.mjs` | `createFlow(ctx)`：`join` / `leave` / 单排分段 / 竞拍 / 选起点 / 转副歌 |
| `actions-lobby.mjs` `actions-ready.mjs` `actions-play.mjs` | 三个 action 族，就地装配（`js/room/router.mjs:22-24`） |
| `router.mjs` | `createRouter(ctx)` → `{handle}`：建房 / 查房 / SSE / 分发表 / `json` / 统一落盘 |
| `clock.mjs` | `createClock(ctx)` → `{tick(room, now)}`：单个房间这一轮该做什么 |
| `reap.mjs` | `createReaper(ctx)` → `{reapRoom(room, now)}`：离线太久的**座位**回收、空了的**房间**回收（ADR-0031） |

**`ctx` 是唯一的跨模块注入通道**（`js/room.mjs:99` 起），成员清单固定：`rooms`、`store`、`dav`、`snapshot`、`save`、`broadcast`、`dirty`、`flush`、`restore`、`makeRoom`、`songKeyFor`、`durationFor`、`clock`、`caches`（`{durationCache}` —— ADR-0046：`chorusCache` 没了，副歌起点不再由客户端报）、`songs`、`flow`、`game`。**不许私自往 `ctx` 上加成员**（三个 action 族就是刻意不进 `ctx` 的：它们需要什么就从 `ctx` 里就地装配）。
（注：`js/room.mjs:99` 的注释把成员清单指向架构 SPEC 的旧位置 —— 那已经随 2026-12 文档瘦身删除；**现行权威清单是本节**。）

边界：

- 不 import `server/**`；不碰 DOM / `window` / `fetch`；不直接读写文件或数据库（落盘只经注入的 `store`）。
- 装配顺序固定：`ctx → songs → flow → game → router → clock → reaper`（`js/room.mjs:123-139`）。`clock` 只读 `ctx.flow` / `ctx.game` / `ctx.songs`，`reaper` 只读 `ctx`，都不往 `ctx` 加成员。
- 时钟：门面每轮取一次 `Date.now()` 传进 `clock.tick(room, now)`（`js/room.mjs:142-155`）；`js/room/clock.mjs` 内部判定只用入参 `now`。其它 action 直接调 `Date.now()` —— 这一层**没有**统一时钟抽象，别擅自引入，否则测试的假时钟会失效。
- 纯 helper 从 `js/room/state.mjs` 直接 import，不经 `ctx`。

## 对外接口

门面 `js/room.mjs` 的导出面（名字逐字不变）：

```js
export * from './room-protocol.mjs'                 // js/room.mjs:35 —— 21 个规则常量
export function judgeGuess(guess, title, artist)    // js/room.mjs:48 —— 猜对判定（归一化 + 必须写全）
export function createRoomStore(dav, store = null)  // js/room.mjs:67
```

`createRoomStore` 返回 9 个键（`js/room.mjs:161`）：`{ rooms, handle, tick, snapshot, judgeGuess, restore, flush, getRoom, note }`。

- `handle(req, res)`：`/api/room` 族与 SSE 的入口，由 `server/rooms-http.mjs` 转进来。**建房分支**（`/api/room` 本体，`js/room/router.mjs:63`）非 POST → 405 `{"error":"只能用 POST"}`；房间级路由（`/api/room/<id>/<action>`）**不校验 method**，`GET …/state` 是既有一等用法（冷启动恢复、多个门禁脚本都这么读，别改成 POST）；房间不存在 404；未知 `action` 404；其余进 `ACTION_TABLE`。
- `tick()`：每房间走一轮时钟，再走一轮回收（ADR-0031）；只在真的改了房间状态时落盘（门面里那一次 `ctx.save`，`js/room.mjs:151`）。
- `snapshot(room, pid)`：唯一出口，冻结面见本文件「## 不变量」第 1 条。
- `getRoom(id)`：第 8 键（`rooms` 仍在，别删）。
- `note(roomId, text, cls = 'ok')`：第 9 键（ADR-0022）。**系统往房间里记一行日志**（纠错通知用）：房间里加一条日志并落盘 + 广播，房间不存在 ⇒ 返回 `false`。它不是 action（纠错报告不进房间状态，加 action 会破「`msg.action` 字面值不变」那条不变量 —— ADR-0046 之后那条是 20 个）；它是第 4 个能改房间状态的入口 ⇒ 落盘点也变成四处（见不变量 6）。
- `rooms`：门面内部那个 `Map`，只给测试直接读。

`ACTION_TABLE`（`js/room/router.mjs:26`）是 20 条分发表，键 = `msg.action` 字面值，**逐字不变**（**ADR-0046 是唯一一次改数**：删掉了 `chorus` 与 `duration` 两个动作 —— 副歌起点与歌长都不再由客户端上报）（C 层已批准 `team` → `side` 这一次改名，**action 段 URL 随之同改** —— action 段就是这个字面值本身、不是路由路径；例外说明见架构 SPEC「更名契约」的 7.3「C 层改名映射表 · 对外契约（breaking）」（架构 SPEC 未收录在本仓），本节不另立口径）：

`join` `leave` `side` `rename` `start` `check` `bid` `duration-solo`（大厅族）· `loaded` `replay` `giveup` `claim` `cancel-countdown`（准备族）· `guess` `ready` `songs` `chat` `state` `rematch` `debug`（对局族）

每个 action 的形状是 `async (ctx, room, msg) => { status, body, changed }`。**action 自己不落盘**（不调 `save`），落盘由 `router` 统一做。

## 不变量

1. **快照字段集合冻结、唯一出口**：`snapshot(room, pid)` 是房间状态对外的唯一形状；字段只许加。歌单功能新增 `playlistName`（ADR-0049；空串 = 全部歌曲，选歌单时是展示名）与 `playlistCount`（本局抽歌池的歌数；全部歌曲时等于整个曲库歌数）。字段族、防作弊规则（未揭底时 `song` 恒为 `null`）与冻结清单的维护流程见架构 SPEC「快照冻结面」一节（该节未收录在本仓）。
2. **常量单点**：规则常量在 `js/room-protocol.mjs`，门面用 `export *` 转出；本模块不另造字面量。
3. **一次操作至多 1 次全量快照推送**：`changed` 为真的 action 只落盘（并广播）一次。此前的「claim 之后不广播」正是这条被破的后果 —— 页面卡在 `claiming` 等一个永远不来的快照。
4. **先落盘、后响应**：`router` 的顺序是 `const r = await fn(...)`（`js/room/router.mjs:187`）→ `if (r.changed) ctx.save(room)`（`:190`）→ 写响应 `json(res, r.status, r.body)`（`:191`）。反过来的话，客户端可能拿着「已生效」的响应去读还没落盘的状态。**建房分支同样先落盘、后响应**：`ctx.save(room)`（`js/room/router.mjs:123`）在 `json(res, 200, {…})`（`:124`）之前 —— 建房响应一返回，这个房间就已经在待落盘集合里（见不变量 12）。
5. **`changed` 是 path-precise 的**：它表示「这一条路径原来有没有 `save(room)`」，不是「有没有改到房间对象」。恒 `true` 会把广播与落盘翻倍（历史缺陷 D1），恒 `false` 会丢落盘。
6. **落盘唯一实现、调用点恰好四处**：`ctx.save` 的实现只有 `js/room/store.mjs` 的 `createPersist`（`broadcast(room)` + `dirty.add(room.id)`）。`js/` 里 `ctx.save` 调用点**恰好四处**，逐个列明：
   - **建房分支**（`js/room/router.mjs:123`）：`POST /api/room` 把房间建好、房主入座之后落一次 —— 触发条件不是 `changed`，是「这间房刚出生」（见不变量 12）；
   - **统一落盘点**：`ACTION_TABLE` 分发的 action 返回 `changed` 为真时落一次（`js/room/router.mjs:190`）；
   - **门面 tick**（`js/room.mjs:151`）：`clock.tick(room, now)` 说这一轮确实改了房间、**或回收器回收了什么**时落一次（两边合起来只落一次；房间被回收器删掉了就不落 —— 见不变量 16）。
   - **系统记一行**（`js/room/router.mjs:202`，ADR-0022 新增）：`note(roomId, text, cls)` 在房间里加一条日志（纠错通知）后落一次。
   为什么恰好四处：能改房间状态的入口只有「建房 / action / 时钟 / 系统记一行」四个，`save` 一律收在入口层（这一支做完、结果已知之后再落），`js/room/actions-*.mjs` 与 `js/room/clock.mjs` 内部一处都不许有 —— 四处 = 四个入口，不是巧合。**再新增第五处仍需改契约**（与往 `ctx` 加成员一样，同提交改本节）：这条约束的意图是落盘点少且可枚举，每多一处就多一组「谁先谁后、会不会双写」要论证。机械核对：`grep -rn "ctx\.save(" js --include='*.mjs'` 的命中只许是上面这四行（注释与文档里出现字样不算调用点）。
7. **`leave` 的次序**：`rooms.delete` → `dirty.delete` → `store.deleteRoom` → `save`（`js/room/flow.mjs:131-136` 的 `dropRoom()`）。次序变了会留下幽灵房间或重复落盘。
8. **`msg.action` 字面值的个数不变**（见上节；C 层已批准 `team` → `side` 改名）—— **ADR-0046 是唯一一次改数**：删掉了 `chorus`（副歌起点不再由客户端上报）与 `duration`（歌长不再由客户端上报，服务端自己等精确值）⇒ **22 → 20**。这条不变量本身没变，变的是数；除此之外加 action 仍要同时改 `ACTION_TABLE` 与对应 action 族。
9. **时钟分支逐字保留**：`js/room/clock.mjs` 里各阶段的条件与先后顺序不许「统一」（提前结算、晚切阶段都会改玩家可见的计时）。
10. **`ctx` 不开放**：模块需要协作就加参数，不往 `ctx` 挂临时字段；`ctx` 成员清单变了要同提交改本节。
11. **本模块不承载传输层**：HTTP 状态码与响应体由 action 返回 `{status, body}` 决定，`server/` 只搬运；反过来 `server/` 也不许直接改房间对象。
12. **建房即落盘**：`POST /api/room` 成功返回后，该房间必须已经进入待落盘集合（`ctx.save` 已经调过）；否则 `flush()` 永远写不到它，一重启就丢。房主是唯一成员时尤其容易漏 —— 建完房可能再也不会有 `changed` 为真的动作来触发统一落盘点。判据（冷启动实测口径）：建房 → 正常停服（SIGTERM）→ 同一 `DB_PATH` 重启 → 该房间的 `state` 仍是 200，而不是「房间不存在」。先落盘后响应见不变量 4。**目前没有机械护栏**：这条冷启动口径还没写成回归断言，动建房分支的人得自己按上面的判据冷启动验一遍。
13. **猜歌时长是房间的属性、房建时定死**（ADR-0023）：房间带一个时长档位名（`room.tempo`，`short` | `mid` | `long`），题长（`room.roundMs`）与段长（`room.segmentMs`）由服务端查表得出（`js/room-protocol.mjs` 的 `SOLO_TEMPOS`），**客户端只送档位名、不送数字**（两端各留一份口径就会漂）。档位在 `makeRoom()` 里定好就**不再变** —— 进房后没有「换档位」这个动作。**练习模式不是档位**，是一个独立标记（`room.practice`）：认出「这是练习房」只有一个地方 —— `js/room/state.mjs` 的 `isPractice(room)`；别处别自己判 `room.tempo === 'practice'`（那个值已经退休了）。**练习房也是一局**：它照建房时选的那一档来（练习与普通房在时长上没差别，差别在玩法），只是没有首数上限、不计分不结算。旧落盘记录里的 `'normal'` / `'practice'` 由 `restoreTempo()` 翻译成新的档位 + 标记（老房保留原来的 60 秒）。
14. **纠错不进房间状态**（ADR-0022）：客人报的「这首歌的歌手不对」这类内容**不落在房间对象里** —— 它进 SQLite 的 `song_corrections` 表（收件箱），房间里只留一行日志（`note()`）。理由：报告里有歌名，而猜歌阶段不揭底（不变量 1）⇒ 报告进快照就是剧透；而且房间一关报告就没了，主人得在房间里当场处理。加 action 破不变量 8，加字段破不变量 1 ⇒ 只能走独立路由（`server/SPEC.md`「纠错面」）。
15. **认人只认凭据**（ADR-0030）：服务端**只凭凭据认人**，不再信客户端自报的 `pid` —— `pid` 谁都能抄，抄了就能替别人猜歌、提交答案、改他的队。凭据 = 座位发的一张通行证（`js/room/state.mjs` 的 `newSecret()`，16 字节随机数的十六进制），**随座位一起落盘**（服务重启后仍然有效）。**每个房间内的请求都要带它**（HTTP 头 `x-player-secret`；SSE 握手走 `?secret=`，因为 EventSource 不能带自定义头）；**带凭据但对不上 ⇒ 401**；**没带凭据、动作又不是 `join` / `state` ⇒ 401**。三个例外：`join` 是入口（凭据由它发放）、`state` 进房前要读房间信息（**不带凭据放行看公开视图；带了就必须对**）、建房 `POST /api/room`。**接管座位时换发凭据**（客户端没带凭据地进来、命中了某个座位 ⇒ 那张座位换一张新凭据，旧持有者立刻作废 ⇒ 治好「旧标签页僵尸」那个已知限制）。音频 / 封面端点不归这条管（那是 GTS-24 的整站准入）。
16. **离线太久的座位要收回来**（ADR-0031）：房间里**没有人**的座位不能永远占着名字 —— 一张座位**30 分钟没有活连接**（判据是 `room.clients` 里有没有它的 SSE 连接，**不是**座位上那个 `online` 标记）⇒ **座位连名字一起被收回**（名字还给别人用）。断线的时刻记在座位上（`offlineSince`，由 SSE 的 close 回调写下 ⇒ 宽限从断线那一刻起算；回收器只在「从没连上过」的座位上兜底记时间）。房间里的座位全被收回 ⇒ 房间**退回大厅**（比分与抽过的歌清零、队名与曲库配置留着）；空房间**再留 12 小时**才整个删掉（内存 + 落盘 + 曲库会话）。删房后**不能再对它落盘**（会把幽灵房间写回去）⇒ 回收器用返回值区分「变了」与「没了」。这两件事在**时钟那一趟**里做（`js/room.mjs` 的 `tick()`，每 400ms 一趟）⇒ 落盘点仍是四处（不变量 6）。**被收回的座位，它的凭据跟着作废** ⇒ 那个人的下一个请求 401（ADR-0030 那条路）。
17. **分跟着人走，不跟着座位走**（ADR-0032）：分记在 pid 上，但**座位没了分不能跟着没** —— 离场（主动离开或超时回收，都一样）时把那个人的分挪进 `room.leftScores`（键 = **玩家身份** `clientId`，值 = 名字/队伍/分/猜对次数/总用时），从 pid 键的三张表里删掉；**队伍总分 `room.score` 不动**（那是他替队挣的分）。他**再进同一个房间** ⇒ 新座位把分拿回来，**队也回他离开时的那支队**（分不许在两支队之间漂，否则就是竞拍套利）。离场的人**留在榜上**（`standingsOf()` 的行多两个字段：`online` 还在房里的看座位上的标记、`left` 离场的人为 true；离场的人**没有座位 id** ⇒ 客户端不会把哪一行当成「我」）。开新一局 / 再来一局时 `leftScores` 一起清（他是上一局的人）。
18. **人说的话进房间之前先脱敏**（ADR-0026）：**聊天消息**与**猜错日志**里命中的**歌名**，由**服务端**在写进房间之前换成方块（**方块个数 = 原文那一段的字数**）。口径：按**猜歌判定**同一套归一（大小写、简繁、全半角、标点空白都不算差异）之后，**含有**歌名就算命中 —— 比判定宽松是故意的（判定严是为了**判分**准，脱敏松是为了**不漏**）；文件名是「歌手 - 歌名」那种形状时，**歌名那半截算命中、整串也算命中**，**只写歌手不算**；**只遮歌名，歌手不遮**。**遮不遮用揭底那把尺**：歌名还压着（快照里 `song` 恒为 `null`）的那些相位就遮，揭底之后不遮 —— 这把尺只有一把，`isRevealed(room)`（`js/room/state.mjs`），**快照与脱敏都用它**（各写一份必然漂移：快照放宽了、脱敏没跟上，就等于漏）。**所有人看同一份脱敏结果**（写的人自己也看到脱敏版），写的人另外收到**一句提示** —— action **回应**里带 `masked` 标记（它**不是快照字段**，不破不变量 1）。**落盘记录里的 `chat` / `log` 也是脱敏版** ⇒ **人说的话**在 SQLite 里也不留剧透（曲库的文件名本来就在那儿，文件名里带不带歌名是曲库自己的事）。**没有开关**（防剧透是硬需求）。**宁可多盖不可漏盖**：脱敏之后那句话里不许还看得见歌名 —— 位置映射不可信时整句盖掉（位置映射要处理组合字符、emoji 这类归一后会变形的字；宁可多盖几个字，不许漏半个歌名）。判定那条路不变：判定拿**原文**比（`judgeGuess`），脱敏只作用于**给别人看的文字**。

19. **歌单在建房那一刻快照进房间**（ADR-0049）：`POST /api/room` 可带 `playlistId`；建房分支解析歌单（通过注入的 `resolvePlaylist(sess, id)`，不在本模块 import 服务端歌单模块）→ 缺歌单/不存在 ⇒ 400 `歌单不存在`；取歌单成员与本次 `checkLibrary` 的曲库文件交集，交集为空 ⇒ 400 `这个歌单里没有能播的歌` ⇒ 不建房间。成功则 `room.library` = 这份交集，`room.playlistId` / `room.playlistName` 写进房间并落盘；**整局（含「再来一局」）只用这份 `room.library`**，抽完在池内重洗，`pickSong` 的兜底重列曲库只允许发生在没有歌单的房间里（有歌单的空池直接报错，不回落整库）。`verifyLibrary(room)` 仍然真列一次曲库写 `room.davState`，但**不许覆盖已有歌单的 `room.library`**（快照固定；只有 `dav.status==='ok'` 才可开局这一条不变，歌单模式把 `dav.status` 的 ok 判据保持为「曲库列得出且快照池仍有歌，或曲库本身可用」——实现以 SPEC 为准：歌单池在创建时已非空，之后不因曲库变动悄悄换池子）。快照新增字段 `playlistName`（字符串，空串表示全部歌曲）与 `playlistCount`（数字，本局抽歌池的歌数；全部歌曲时等于整个曲库歌数），不含 `playlistId`/rels。

## 落盘记录键集合

落盘记录（`js/room/store.mjs` 的 `roomRecord()` 写进 sqlite `rooms.json` 的那个对象）的键集合是冻结面——少一个字段就是静默丢数据；本节是唯一权威源（别处不抄第二份字面量），改清单 = 改本节。

- 键集合：

  `id` `mode` `phase` `startingUp` `updatedAt` `createdAt` `ownerId` `debug` `totalSongs` `soloDur` `tempo` `practice` `sides` `players` `score` `playerScores` `playerTimes` `solvedCount` `leftScores` `songIndex` `usedSongs` `songs` `library` `playlistId` `playlistName` `davState` `davCfg` `nameOrder` `chat` `log`

  `tempo` 是猜歌时长档位（`short` | `mid` | `long`）—— 题长与段长**不落盘**：它们由档位推出来，重启时 `makeRoom({tempo})` 会重新算（落两份就多一份可能对不上的真相）。旧记录里的 `'normal'` / `'practice'` 由 `restoreTempo()` 翻译（`'normal'` ⇒ 长档 60 秒、保持老房间的节奏；`'practice'` ⇒ 短档 + 练习标记）。

  `playlistId` / `playlistName`：建房时选的歌单（系统或自定义歌单 id 与展示名；选「全部歌曲」时为空字符串）。`playlistCount` 是快照派生字段（恒等于 `room.library.length`），用于大厅展示歌单的歌数；「全部歌曲」时 `room.library` 是整个曲库，因此也显示曲库歌数。`room.library` 这时是**歌单快照与曲库的交集**（整局抽歌池），`playlistId` 只用于展示/核对与恢复，**不再回头去读歌单**；`playlistName` 进快照（`all songs` 时为空，页面显示「全部歌曲」）。

  `practice`：练习模式标记（true / false，ADR-0023）—— 练习房是「一个人、直接开赛、不计分不结算、没有首数上限」，跟时长档位是两回事；它必须落盘，否则重启后老练习房会变成普通房。

  `playerTimes`：pid → **总用时**（这个玩家整局里答对那几回的**猜对用时**之和，毫秒）。跟 `playerScores` 一起存 —— 同分时排先后靠它（ADR-0014）；不存的话服务重启后同分的人先后会变。

  `players`：房里的人，每个一条 —— `id`（座位号）/ `name`（玩家名）/ `side`（队伍）/ `clientId`（**玩家身份**：这个浏览器的号码，ADR-0028）/ `secret`（**凭据**：座位发的通行证，ADR-0030；服务端只认它认人）。`clientId` 必须存：服务重启后座位还得认得「是哪个浏览器的人」，否则那个座位下次进来会被当成陌生人另开一个。`secret` 也必须存：不然服务一重启，所有在座的人手里那张通行证全部作废（他们得重新进房）。旧记录里没有这两个字段 ⇒ 空字符串（没有 `clientId` 的座位下次进房时会被 pid 认领一次；没有 `secret` 的座位下次进房时会换发一张新的）。

  `leftScores`：**已离场的人留下的分**（ADR-0032）—— 键 = **玩家身份** `clientId`，值 = `{ name, side, points, correct, timeMs }`。离场的人**分不丢**：座位没了，分挪到这里；他再进同一个房间就把分拿回去（不存的话，服务重启后他再进来就变成 0 分了）。旧记录里没这个键 ⇒ 空。

  `chat` / `log`：房间里**人说的话**都在这两把钥匙里（聊天消息、事件与猜错日志）。它们存的是**脱敏版** —— 命中歌名的那一段在写进去之前就换成了方块（ADR-0026，不变量 18）⇒ 房间的 SQLite 记录里不留剧透。


## 阶段与时钟

阶段集合：`lobby → bidding → claiming → guessing → chorus → done`（猜歌权转移时回到 `guessing` 并换队）。单排没有 `bidding` / `claiming`：`lobby → starting → guessing → chorus → …`，`starting` 只属单排（`js/room/game.mjs:50`），拍卖开局倒计时期间阶段仍是 `bidding`（`js/room/game.mjs:56-59`）。

- **时钟粒度**：`serve.mjs` 每 400ms 调一次 `tick()`（`setInterval(...).unref()`）；门面每轮只取一次 `Date.now()` 传进 `clock.tick(room, now)`。
- **各阶段时限**：拍卖每队 10 秒（`BID_WINDOW_MS`）、选起点 30 秒、猜歌 60 秒；单排一题多长、每段多长**跟着房间的猜歌时长档位走**（`SOLO_TEMPOS`：短档 30 秒 / 10 秒，中档 45 秒 / 15 秒，长档 60 秒 / 20 秒；练习房照建房时选的那一档来；**段数不写死** —— 由「题长 ÷ 段长」推出来，`js/room/state.mjs` 的 `segmentCount(room)`）。
- **开赛倒计时** `COUNTDOWN_MS = 3000`：开赛前（`room.countdownUntil`）与换下一首前（`room.nextSongAt`）各一次，两处都能被 `cancel-countdown` 撤回 —— 开赛前那次退回 `lobby` 并把这首歌的痕迹与 `loaded` 清掉、**只删自己那一个 `ready`**（别人的「已准备 ✓」是他们自己点出来的），换下一首那次只清 `nextSongAt` 和自己的 `ready`。`startGame()` 不清 `ready`，`beginSoloGuessing()` 才清。
- **单排开播时刻**：`beginSoloGuessing()` 定 `segmentAt = guessStartAt`、`nextSegmentAt = segmentAt + 本房的段长`；`guessStartAt = max(现在, countdownUntil)`（音频在倒计时里已装好，**不再多留缓冲**，否则顶栏计时会少几秒；ADR-0037：倒计时数完就出声，那 1 秒的「听感留白」去掉了），`guessDeadline = guessStartAt + 本房的题长`（`room.roundMs`）。**第一段的歌内起点用倒计时里已经定好的那个**（见下面「第一段的起点在开场倒计时里就定好」；没定才当场抽）。只有 `resegmentSolo()` 当场换段时留 `SOLO_SWITCH_LEAD_MS = 600`。`tick()` 到点调 `nextSoloSegment()` 广播新 `segmentAt`。**客户端要按新起点重新取那一段**（片段 URL 带歌内起点，换段就是换地址）—— 旧文档写的「客户端不重新加载音频，按服务器时刻直接 seek」在切片模式下不成立（ADR-0046：没有整首模式了）。**下一段的起点由服务端提前定好**：本段开始时就用 `randomStartSec(room.songDuration)` 算出下一段的歌内起点，随快照字段 `nextStartAt` 下发；`nextSoloSegment()` 到点**直接采用已算好的 `nextStartAt`**，不再当场随机（理由见 `docs/adr/0001-server-decides-next-segment-start.md`）。**三段的起点一起定**（ADR-0039）：本段开始时一次算出**本段 / 下一段 / 第三段**三个歌内起点（`startAt` / `nextStartAt` / `thirdStartAt`）随快照下发 ⇒ 客户端能把三段都提前取回来；`nextSoloSegment()` 到点**位移**（本段 ← 下一段、下一段 ← 第三段、第三段 ← 没有），不再当场随机 ⇒ 提前取回来的三段字节都对得上。
- **已经放过的段起点（`segmentStarts`）**：快照字段，0 起，最多 3 项（`room.segmentStarts`）。单排 `prepareSoloSegments` / `beginSoloGuessing` 记下第 1 段起点，每次 `nextSoloSegment` 把新一段的起点写进 `segmentStarts[segmentIndex]`，`resegmentSolo` 覆盖当前段那一格；换歌、回大厅、取消倒计时、`loaded` 重排起算点时清空或重置为当前段。它是单排重播 ①②③ 的**唯一数据源**：客户端点第 N 颗就按 `segmentStarts[N-1]` 的原起点重放（只放给自己听），刷新 / 中途进房后也拿得到；不落盘（与 `segmentAt` / `nextStartAt` 同理）。
- **下一段的起点（`nextStartAt`）**：快照字段。`null` = 没有下一段（已是最后一段）；`0` = 下一段存在但起点待定（歌长还不知道 —— `randomStartSec(0)` 返回 0）；其它 = 下一段的歌内起点（秒）。服务端在**本段开始时**算好并下发（见「单排开播时刻」），到点只推进、不重随机；`resegmentSolo()`（歌长读出来时当场换段）连当前段与下一段的起点一起重算，快照一变客户端就要丢弃按旧起点预取的字节、重新预取。客户端据此**预取**下一段（`js/room-page/SPEC.md`「片段模式（客户端义务）」G7 / G8）。不落盘（与 `segmentAt` / `nextSegmentAt` 同理）。
- **进副歌 = 这一题没有下一段了**（ADR-0012）：`toChorus()` 改相位的同时把「下一段」撒手 —— `room.nextSegmentAt = 0`、`room.nextStartAt = null`（快照里 `nextSegmentAt = 0` / `nextStartAt = null`，与「没有下一段」那两种形状对上）。**这一题的历史不动**（`segmentIndex` / `segmentAt` / `guessDeadline` 都留着 —— 结算与回放还要用）。客户端手上那份「还在切段」的旧快照就靠这两个字段作废：**不撒手 ⇒ 客户端到点照样切段 ⇒ 正在放的副歌被换成预取的那一段**（歌名变「？？？」、封面被清），点「进入下一首」还会因为播放 key 对不上而重装一次副歌（片段与封面各多取一次）。所以撒手这一对字段是进副歌这件事的一部分，不是可选项。
- **第一段的起点在开场倒计时里就定好**（ADR-0004）：单排 `pickSong()` 之后（`js/room/game.mjs`）与**服务端自己等到精确歌长时**（`js/room/songs.mjs` 的 `planCurrentSongLength`；ADR-0046：客户端不再报歌长）调 `prepareSoloSegments(room)` —— 歌长已知就抽好第一段的歌内起点（`room.startAt`）、本段时长（`room.dur = room.soloDur`）与下一段的起点（`room.nextStartAt`），随快照下发。**客户端因此能在倒计时里就把第一段的字节取回来** —— 开播那一刻不再现取（现取要等服务端现切，弱网下就是「60 秒开播卡 3 秒」）。歌长还不知道时：`startAt = 0`（待定）、`nextStartAt = 0`（待定，**不是**「没有下一段」）；`beginSoloGuessing()` 用已经定好的 `room.startAt`（没定才当场抽），并把 `nextStartAt` 从「待定」升级成真起点。**已经定好的起点不被后来的精确歌长改掉** —— 客户端可能已经按它预取过，改了那份预取就白下了（`resegmentSolo()` 只在正式猜歌中才换段）。**歌长从哪来**：服务端自己拿（info 缓存 → ffprobe 探测，见「抽歌、文件名次序与歌曲标识」里的「服务端自己拿歌长」）⇒ 抽到歌之后第一次 `prepareSoloSegments(room)` 就已经定好起点 ⇒ **倒计时里的第一份快照就带 `startAt > 0`**；只有歌长完全拿不到时（探测超时、标签与侧车都没有）才是 `startAt = 0`（待定），服务端从 0:00 开播，**并在后台继续等精确值**（ADR-0046：客户端不上报了）⇒ 等到之后由服务端自己 `resegmentSolo()` 换段（ADR-0007 的第 ① 条不变）。
- **出声的时刻**（ADR-0037）：客户端按 `guessStartAt - skew` 等那一刻出声（`skew` = 两端时钟差，客户端在**快照到达时**量一次就固定住 —— 见 `docs/adr/0008-fix-the-clock-skew-once.md`；拿一份旧快照现算会把起播时刻推到 20 秒之后）。**单排换歌不再留那 1 秒**：`beginSoloGuessing()` 把 `guessStartAt` 定在「倒计时数完、服务端确认各端音频到位」的那一刻（`max(现在, countdownUntil)`）⇒ 倒计时数完就出声（实测换歌到出声 1.26 秒 → 约 0.26 秒，那 1 秒就是 `PLAY_GAP_MS`）。`PLAY_GAP_MS = 1000` 只剩两处还在用：拍卖的 `beginGuessing()`（选完起点到出声之间，客户端要现取刚选定的那一段）与 ADR-0018 的抢救（迟到的那个端把整轮挪到「现在 + 1 秒」）。顶栏剩余秒数夹到本轮时长以内（不出现 01:01）。
- **开题加载门**：单排 `tick()` 的 `starting` 分支 = `(countdownOver && onlineLoadedAll(room)) || now >= room.startDeadline`；`SOLO_START_WAIT_MS = 60000` 只是「有人压根不报加载」的兜底。歌长读不出来（VBR mp3 无头、假曲库）不再白等：先从 0:00 放，**服务端自己等**到精确值再由 `resegmentSolo()` 换随机片段（ADR-0046：客户端不再报歌长）。页面的「加载好」由 `waitCanPlay(ms = 45000)`（`audio.readyState >= 2`）决定，报完才 `reportLoaded`；「还有几个人没报加载」（`loadingLeft`）是给页面看的同一个口径；歌长只由服务端给（快照里的 `songDuration`）；页面上的时长徽章只读它（ADR-0046：`syncDurBadge()` 不再补报，`durationOfCached` 也删了）。
- **「下一首准备好了」≠「这一首加载好了」**（单排）：`advanceToNextSong()` 里那句「上一首的副歌阶段已经报过加载好了，就不用再报一遍」只对**拍卖模式**成立（那时候客户端真的把下一首的音频取到手了）。**单排模式不带走**：那时客户端只拿到了这一首的**信息**（歌长、副歌起点），真正要播的第一段要等服务端把起点定好才取得到（ADR-0004）。把「准备好了」当「加载好了」⇒ 开播那一刻有人手里还没有那一段 ⇒ 只有他一个人迟到，而这一局的规矩是「所有人同一刻听同一段」。单排的开播门等的是各端报上来的「加载好」（客户端真把第一段取到手才报；流水线里那一块到手就报，不必等到倒计时）。ADR-0005。
- **起算点按「真的能出声」重算**：`case 'loaded'` 里若这一轮还没人答对 / 放弃、**这一轮该等的人**刚凑齐、`Date.now() < guessDeadline`，就把 `guessStartAt / guessDeadline / segmentAt / nextSegmentAt` 整轮挪到「现在 + `PLAY_GAP_MS`」（日志「这首总算加载好了，这一轮从这一刻起算」）。这一挪只动墙钟时刻：**歌内起点不动** —— 当前段与下一段听的是同一首歌里的同一处，不因起算点挪动而重随机。**「这一轮该等的人」= 开播那一刻在房里、在线的人**（`beginSoloGuessing()` 记进 `room.roundWaitIds`，不落盘；ADR-0018）—— **中途加入的人不在其中**：他不欠这一轮的账，他到了也不许把整轮倒计时推回起点（那会让所有人陪他从 60 秒重来）。**不是「房里在线的都到齐了」** —— 判据写成 `onlineLoadedAll` 的话，新玩家一进门就等于把「齐了」打回 false、他一报加载就等于「凑齐」⇒ 每一轮都会被后来的人重置一次（ADR-0018）。判据用 `roundWaiters(room)`（`js/room/state.mjs`：集合里且还在线的那些人）。
- **换下一首要等取完（只等第 1 段）**（ADR-0039）：`tick()` 的副歌分支在 `now >= room.nextSongAt` 之后先看 `onlineNextLoadedAll(room)`（**这道门只认第 1 段**：换歌那一刻要播的就是它；第 2 段 20 秒后、第 3 段 40 秒后、副歌片段 45 秒后才用得上 ⇒ 等它们等于白等），没齐就置 `room.awaitingLoad = true` 且**不换歌**（**页面不弹遮罩** —— ADR-0038：等不等是服务端的事，页面不拿遮罩压着人）；只等 `AWAIT_LOAD_MS = 8000`，等不到就先换过去（日志「等太久了，先换下一首，到了再接着加载」），下一首在 `starting` 那道门再等大家加载。任何情况下都不许永远卡在这儿。`advanceToNextSong()` 与 `cancel-countdown` 都清 `nextLoadedParts` / `awaitingLoad`。
- **最后一首**：`isLastSong(room)`（`room.totalSongs > 0 && songIndex + 1 >= totalSongs`）为真时副歌不再等 `songReadyAll`，走 `settleAt = now + COUNTDOWN_MS` → `settled = true`，**阶段一直留在 `chorus`**（页面读 `settled` 把结算浮层盖上去）；副歌前面的歌循环、最后一首只放一遍（`repeat` 谓词对 `lastRound` 为假，`ensureChorusLoop` 对 `lastRound` 直接返回），`#readyBtn` 在 `lastRound` 隐藏。最后一首不预取：`prepareNextSong()` 只在还有下一首时调，`onlineNextLoadedAll()` 那道门一起跳过（否则白下一整首歌、还多建一个 blob）。**练习模式没有首数上限**（`totalSongs = 0`）⇒ `isLastSong()` 恒为假 ⇒ 永远不结算、永远有下一首（这条不许用 `totalSongs = 0` 去表达「没有下一首」—— 那会让 `prepareNextSong()` 永远不被调，客户端预取断裂）。
- **下一首的段起点（`nextSongStartAt` / `nextSongNextStartAt` / `nextSongThirdStartAt`）**（ADR-0011 / ADR-0039）：快照字段，**下一首**（还没换上来的那一首）的三段歌内起点（**一起定、一起下发** —— 客户端要把三段都提前取回来，第二个第三个起点晚到那两段就取不回来）；`0` = 还没定（下一首有多长还不知道）。**下一首有多长知道了就定**（**一个来源**：服务端自己在后台读那一首的元数据，**读到估的就等**（ADR-0036：每 2 秒一轮、最多 30 轮 = 1 分钟 —— 等 info 缓存热起来以后再读一次就是精确值；下一首是**开局时**定的，从开局到换歌之间有整首歌的时间，够它热）。ADR-0046：客户端不再报歌长 ⇒ 这一条是唯一的路）⇒ 客户端趁还在副歌里就能把下一首的片段取回来，换歌那一刻直接出声。**起点只定一次**（定过就别改：客户端可能已经按它把字节取回来了，改了那份字节就白下了）。用 `randomStartSec(total)` 算（与服务端定本曲下一段的起点同一把尺子）；**估计值（ffprobe 探出来的）不用来定起点**（ADR-0010：可能偏小 9%）。不落盘（与 `startAt` / `nextStartAt` 同理）。
- **换歌时沿用备好的起点**（ADR-0011）：`pickSong()` 把备好的起点抓住并带出来（`{ rel, sid, prepared }`），`prepareSoloSegments(room, prepared)` 用它定这一段的起点与时长（客户端就是按这个地址预取的，改了就白下了）；**换歌时段号归零**（`room.segmentIndex = 0`）—— 上一首播到第 3 段时段号是 2，不归零的话新的一首会被当成「已经到最后一段」⇒ 下一段的起点算不出来（`null`）⇒ 客户端在倒计时里取不到下一段，副歌片段因此插到下一段前面、下一段只能等换段那一刻现取（换段有音乐空档）。
- **下一首提前定下**：当前这一首抽好之后（`pickSong()` 之后）就调 `prepareNextSong(room)`，不等副歌那 3 秒倒计时开始 —— 客户端要趁副歌的几十秒把下一首的片段取回来，就得先知道下一首的歌号与起点。
- **副歌只等「这一首里的人」**（ADR-0017）：副歌换下一首这道门 = `songReadyAll(room)`（`js/room/state.mjs`）—— **这一首里的人**（报过这一首加载的人：还在 `room.loadedParts` 里记着第 1 段、且还在线的那些）都点了「进入下一首」（答对的人由 `toChorus()` 自动算作点了）才算齐。**中途加入的人不在这一首里**（他没报过这一首的加载 —— 副歌阶段客户端不再预取当前这一首，只预取下一首）⇒ **他不欠这一首的账**：既不该被按钮锁成「加载中…」，也卡不住别人。掉线的人同样不算数（不算「这一首里的人」）。**换歌的 3 秒倒计时一旦开数就走到底** —— 中途加入的人、掉线又回来的人都拦不住它；撤回靠「取消准备」显式把 `room.nextSongAt = 0`（不靠这道门重新变假）。这道门只在**开数之前**把关（`nextSongAt` 还是 0 时），数完之后的「等下一首取下来」（`awaitingLoad`）另有其人（见上面「换下一首要等取完」）。
- **下一首在倒计时开始时定下**：`songReadyAll(room)` 成立、`nextSongAt = now + 3000` 那一刻，`tick()` 顺手 `prepareNextSong(room)`（`room.nextSongId / nextSongRel` 进快照），`pickSong()` 换歌时复用这套 id / 文件，不再临时抽。
- **开赛条件（拍卖）**：所有人都准备 + 两队都有人 + 人数最多相差 1 + 曲库连得上，才自动开始 3 秒倒计时；准备随时可点（再点取消），大厅不显示「两队都要有人才能开始」这类提示，**不能开始的原因写在按钮下面**（只写进隐藏状态行看起来像按钮没反应）。建房的人默认已准备（`case 'create'` 里 `room.ready.add(p.id)`，`readyCount` 从 1 开始）；大厅 `/ready` 认 `{ready: true|false}`，**状态没变就什么都不做**（不播准备音、不重开倒计时）；`tick()` 只在 `phase === 'lobby' && !room.countdownUntil` 时 `startGame()`。
- **单排至少两个人**（`MIN_PLAYERS = 2`）：`canStart()` 的 solo 分支在在线人数不足 2 时返回「房间里只有你一个人，等别人进来才能开始」，`case 'ready'` 把这条当 `waiting` 回给页面，房间停在 `lobby`。**练习模式例外**：它一个人就能开赛（`canStart()` 里 `isPractice(room)` 跳过这道门）。**那条日志的尾巴按模式写**（GTS-43）：写进房间日志的是「都准备好了，但<原因>」—— 拍卖模式再跟一句「，等人数配平了再开始」（那才是拍卖的说法：两队要配平）；**单排模式不带那句**（单排没有队伍，也没有「配平」这回事）。

## 动作语义

`ACTION_TABLE` 的 20 个字面值是契约（见「对外接口」；ADR-0046 之前是 22 个）；每条只写规则与错误码。

- **`join`**：**凭据优先、玩家身份其次**（ADR-0030 / ADR-0028）—— 客户端进房时带两样东西：**凭据**（座位发的通行证，存在 sessionStorage，每标签页一份）与 `clientId`（浏览器级随机号，存在 localStorage，跨标签页共用）。
  - **带了凭据**：服务端按凭据找座位 —— **找得到 ⇒ 就是这个座位**（置在线、**不改名、不换队、凭据不换发**；同一浏览器刷新页面、关掉又打开，都走这条路）；**找不到 ⇒ 401「身份失效了，请重新进房间」**（手里那张通行证过期了：比如这个座位被别人接管过、凭据已被换发；或者这个座位已经被回收掉了 —— 不变量 16）。
  - **没带凭据**：按 `clientId` 找座位。找到座位时：**座位还连着（还有活的 SSE 连接）、又不是同一个 pid 回来 ⇒ 409「这个浏览器已经在房间里了」**（同一个浏览器的第二个标签页）；**座位没连接了 ⇒ 接管那个座位**（**接管时换发一张新凭据**，旧持有者立刻作废 ⇒ 旧标签页变僵尸这件事到此为止）；**同一个 pid 回来（刷新页面）⇒ 放行**。**「有没有人」看连接，不看座位上那个 online 标记**（ADR-0028）—— 进房时先按连接对一次账（`js/room/flow.mjs` 的 join：标记是「在线」却没有活的连接 ⇒ 当它是离线）⇒ 只进房没连上（脚本、或连上之前就断了）的座位不会被永远卡成「有人」，持座的人也回得来。**回房不改名、不换队**（名字是座位的属性；要改走「离开房间 → 改名 → 重新进」）。找不到座位才新开一个：**这个人之前在这个房间离场过（`leftScores` 里有他）⇒ 把分拿回来，队也回他离开时的那支队**（不变量 17，服务端覆盖客户端选的队）；再先过**练习房只容一个人**（ADR-0015，房里已经有人时 400「这是练习房，已经有人在练了」；自己回来走上面那条「认座位」的路，不受这条限制 —— 老代码把房主自己挡在门外），再过**名字唯一**（ADR-0029：重名 ⇒ 409「「X」这个名字被占了，换一个吧」；比较口径 trim → NFKC → 忽略大小写，单点实现是 `js/room/state.mjs` 的 `nameKey()`；**离线的人也算占名**）。
  - **响应必须带 `roomId` 与 `secret`**（漏了 `roomId` 客户端会去开 `/api/room/undefined/events` → 404 → 立刻断开且看不出原因；漏了 `secret` 客户端下一条请求就 401）。**座位在不在**看 SSE 连接：连接建起来时置在线、连接断了才置离线（`js/room/router.mjs` 的 `events` 分支）；**进房时那个标记只是先摆着**（建房时人还没连上，练习模式要靠它开赛）⇒ 拿它做判断前先按连接对一次账。
- **`leave`**：清 `ready` / `loaded` / `claimTurnId`；**房主走了把 `room.ownerId` 交给还在房间里的第一个人**（日志「X 成了新房主」）；一个人不剩就 `rooms.delete(room.id)` 并丢掉这个房间的 WebDAV 会话。**这个人的分挪进 `room.leftScores`**（分跟着人走，队伍总分不动；不变量 17）。页面侧**先弹确认框**（用户点「取消」就不走这一步），确认后清 `sessionStorage` 里的房间号与身份并回建房页。**超时回收走的不是这条路**（不变量 16）：回收器调 `leave(room, pid, {reaped: true})` ⇒ 日志写「X 掉线太久，座位收回了」，而且**不删房间**（空房间先退回大厅、留 12 小时）；分同样挪进 `leftScores`（两种离场不区分）。**「移出房间」也走这条路**（ADR-0035）：`leave(room, pid, { logText, reason })` —— `logText` 写自己那句日志、`reason` 决定给那条 SSE 递什么 `event: left`（`'moved'` 被移出 / `'timeout'` 30 秒没选）。
- **`side`**：进队 / 换队。**第一个进队的人是队长**；队长可改本队队名，队长离开后后面的人依次接任。点队伍按钮**只高亮、不 join**（以前点队伍就进房、再点「加入房间」又 join 一次 → 同名两个身份），真正进房是 `join`。
- **`rename`**：改队名，改完双方都看到新名字；**输入框正在编辑时不能被状态推送覆盖**（否则改名永远发不出去）。
- **`start`**：`startGame()` 有进门同步落锁（`js/room/game.mjs:17` 闸门 / `:18` 落锁 / `:64` finally 解锁），第二个并发 `start` 拿到「正在开局，等一下就好」。
- **`check`**：`verifyLibrary(room)` 真去列一次曲库，结果记 `room.davState`（`status` = ok / empty / error、`count`、`error`）并随快照下发（`state.dav`，**不含任何凭据**）；「开始猜歌」只在 `dav.status === 'ok'` 时可用，点下去服务端**再验一次**（**在开局之前**验，ADR-0047）—— 不通过就不开局，**错误写进房间日志**（不再进那发 `/ready` 的响应），**不会开出播不出歌的局**。建房（`POST /api/room`）时先建会话并扫一次曲库，连不上 / 0 首 / 没给地址一律报错、房间不建（`makeRoom` 在检查通过之后才调用）。**建房请求体多一个 `tempo`**（`short` | `mid` | `long`；认不出来的当中档；练习房另送 `practice: true`）—— 房建好时档位就定死（不变量 13）。**练习房建完直接开赛**（`startGame()`），不进大厅、不用点「准备」；开不了局就回 400。
- **`bid`**：见「拍卖与选起点」；开场倒计时没走完（`countdownDone` 为假）拒绝（页面按钮是灰的、下面写「开场倒计时结束才能出价，等一下。」），猜歌权已转出也拒绝。
- **`duration-solo`**：建房时设定每首秒数（`clampInt(…, 1, 30, 3)`），大厅与加入页渲染成「难度 X（每首 N 秒）」（难度 易 5 / 中 3 / 难 1，`DIFFICULTY` + `difficultyText()`）。**（原来的 `duration` 没有了，ADR-0046：歌长不再由客户端上报 —— 服务端自己等精确值，见「服务端自己拿歌长」）**
- **`songs`**：一局几首（默认拍卖 10、单排 10），**只在建房时设定**；进房后 `case 'songs'` / `case 'duration-solo'` 在单排模式一律 400（「…只能在建房时设定」），大厅只有一行只读「一局 N 首 · 每首 N 秒」。
- **`loaded`**：**带 `body.part`**（`seg1` / `seg2` / `seg3` / `chorus`，缺省当 `seg1`）—— **四块都记账**（ADR-0039）：房间存的是**每个人哪些块到手了**（`room.loadedParts` / `room.nextLoadedParts`，形如 `{ pid: Set<part> }`），快照里多两个字段 **`parts`**（当前这一首）与 **`nextParts`**（下一首），值是 `{ pid: ['seg1', 'seg2'] }`（按流水线顺序排）⇒ 随时说得清每个人走到哪一步。**但只有 `seg1` 喂门**（开赛门与换歌门等的都是「第 1 段在手里」—— 换歌那一刻要播的就是它；第 2 段 20 秒后、第 3 段 40 秒后、副歌片段 45 秒后才用得上 ⇒ 等它们等于白等）。按 `body.song` 分流 —— 等于 `nextSongId` 记 `nextLoadedParts`，否则（空或等于当前 `songId`）记 `loadedParts`。**`next` 的意思收紧成「下一首第一段的字节在手里」**（ADR-0036：客户端取到段字节后才报；ADR-0046：没有「整首在手边」那一态）—— **不再拿「拿到了下一首的信息」当「加载好」**：服务端换下一首那道门等的就是下一首的 `seg1` ⇒ 提前报 = 到点就换歌 ⇒ 那一刻有人手里还没有那一段 ⇒ 那一个人迟到 ⇒ 破「所有人同一刻听同一段」。`pickSong()` 清空 `loadedParts`，快照下发 `loadedCount` / `iLoaded` / `iLoadedNext` / `nextLoadedCount`（这四个数都只数 `seg1`）。`advanceToNextSong()` 把 `nextLoadedParts` **整份**带过去（`carried`，放在 `pickSong()` 之后，因为那里会清空 `loadedParts`）—— 已经取到本机的人不用再报一遍，**每首歌一次，不是每一局一次**。**去重键是 `块:歌号`**（`seg1:` / `seg2:` / `seg3:` / `chorus:`；`reportedLoadedFor` 两个页面各一份）：**不带「用途」这一维**（ADR-0040）—— 客户端只说「哪一首歌的哪一块到手了」，「这一首还是下一首」由**服务端按房间当下的状态**自己分（上面那条「按 `body.song` 分流」就是它）。以前键里带用途，换歌那一刻客户端会把「当前这一首」那条链重跑一遍 ⇒ 同一首歌的同一块报了两遍（实测多出三声 `/loaded`）。**只有 `seg1` 触发落盘与广播**（ADR-0040），其余三块**静默记账**（房间里记着，等下一次广播自然带上）—— 揭底那一轮每人 4 次落盘 + 4 次广播，而客户端根本不显示这份进度 ⇒ 白花钱。**换歌倒计时里不再多报一声**（ADR-0039：流水线里 `seg1` 那一声就是它 —— 服务端数完倒计时看的就是它；多报一声是同一件事说两遍）。
- **`replay`**：`room.replay = {seq, at, start, len, side, lockUntil}` 广播给所有人，**两个队一起播**（对方的 `maybeReplayTogether(s)` 按 `at` 那一刻开播，唱片动画与进度条跟着走）；客户端还没加载好这一首时记成 `pendingReplay`，`setExternalSong` 完成后再补播，别静悄悄漏掉。单排的重播（猜歌条上的 ①②③，见 `js/room-page/SPEC.md`）**不请求服务器**：某一段开始放过后露出对应的那颗钮，点了就本机 `player.playSegmentAt(segmentStarts[段号], dur, '重播第 N 段', …)`，只放给自己听。
- **`giveup`**：只在 `guessing` 阶段受理；`body.give` 不给就按点击当开关（再点一下收回）。分母 = **还没猜出答案的人数**（单排 `pending = online.filter(p => !soloCorrect.some(x => x.id === p.id))`；拍卖 = `activeSide` 的在线队员），`gave > pending.length / 2` 生效。**页面上那个 (n/m) 必须按同一套口径算**（**只算在线的人**，ADR-0033）—— 页面拿「座位数」当分母就会写成「放弃（0/3）」而服务端按 2 个人算。**单排**过半放弃 → 直接 `chorus`（日志「过半的人放弃了，公布答案」）。**拍卖**：已交过一次权（`room.transferred`）就直接 `chorus`（日志「两队都放弃了，公布答案」），否则 `transferred = true`、`activeSide = other(...)`、进 `claiming` 并 `setClaimTurn()`（与 1 分钟超时交权同一套）；对方队点「放弃」直接 400「这一轮不是你们队猜歌」。`giveUps` 在 `beginGuessing()` / `beginSoloGuessing()` 开头清空，快照下发 `giveUps`，页面自己算 (n/m)，tooltip 分母「过半 = floor(m/2)+1」。**点了放弃的人这一首里不能再猜**（页面锁输入框与「猜」，服务端 `case 'guess'` 也挡一道），收回就放开。单排结束判据 = `need = max(1, 在线人数 - 已点放弃且还没猜对的人数)`。
- **`claim`**：只有 `room.claimTurnId` 那个人能提交（客户端判 `s.claimTurnId === pid`，服务端也拦）。`setClaimTurn(room, side)` 按**进队顺序**挑人（第一次是队长，之后依次往下），`room.claimSeq[side]` 每定完一次 +1；快照带 `claimTurnId` / `claimTurnName`，顶栏显示「XXX 正在定起点」。一分钟内没确认 → 服务端**随机挑一个起点直接开播**（范围 `[3, 总时长-30]`，时长未知时退回 0）。
- **`cancel-countdown`**：见「阶段与时钟」；单排分支把 `nextSongAt` 清零、撤掉自己的 `ready`，回到「还差人（或还差加载）」。
- **`guess`**：单排所有人可猜、拍卖只有正在猜的那一队可猜；判定见「猜歌判定」。日志只写「某某 猜对了，+N 分（用了 x.x 秒）」（`cls: 'ok'`，不写歌名 —— 日志里写歌名等于中途剧透）与「某某 猜「xxx」，不对」（`cls: 'err'`，带 `by`）。猜错的记录由服务端写（以前是 `addChat` 一条「猜《xxx》」，会与本机提示重复）。**「xxx」是脱敏后的**（ADR-0026，不变量 18）—— 猜错那句里的歌名同样换成方块；判定拿**原文**比，脱敏只作用于给别人看的文字。回应里带 `masked` 标记（被脱敏了）⇒ 页面给**猜的人**弹一句提示。
- **`ready`**：大厅开关（状态没变什么都不做）；**副歌里是「进入下一首」的开关**：按「点一下准备、再点一下取消」处理，取消时同时把 `room.nextSongAt = 0` 作废已开数的 3 秒，并记「X 取消了准备，先等一下」。**取消是撤回换歌倒计时的唯一办法**（倒计时开数后不会自己停，ADR-0017）。两种模式共用。
- **大厅里点「准备」触发开局时，这一发立刻返回，开局在后台跑**（ADR-0047）：回应是 `{ok:true, starting:true}`，点的人不干等那 0.7 秒（线上实测 715ms ⇒ <150ms）；曲库检查与抽歌照旧在**开局之前**跑完（不通过就不开局），只是不占着这发响应。**开局窗口里（`room.startLock`，快照上体现为 `startingUp`）不许取消准备** —— 收回准备被挡成 400「正在开局，等一下就好」；**开局失败 ⇒ 错误写进房间日志**（房里的人都看得到），房间留在大厅。`startingUp` 进快照（字段只许加，不变量 1）。
- **`chat`**：聊天只记人和房间的事；唱机播报不进聊天（客户端 `PLAYBACK_NOISE` 过滤），出价也写进聊天（「出价 N 秒」）。**消息进房间之前先脱敏**（ADR-0026，不变量 18）：命中歌名的那一段换成方块，写进 `room.chat` 的是脱敏版；回应里带 `masked` 标记 ⇒ 页面给**写的人**弹一句「你这句话含歌名，已遮住」。
- **`rematch`**：见「结算与重开」。
- **`state`** / **`debug`**：查快照 / 调试房（只有 `debug` 房在猜歌阶段下发歌名）。
- `toChorus(room)`：六处进副歌都走它，进来先把「这一首猜对的人」放进 `room.ready`（单排 `soloCorrect`、拍卖 `solved.playerId`），并**合成一条** `cls: 'ready'`、`quiet` 的日志「甲、乙 猜对了，自动准备好」（只出声、不写聊天框；两个人一起也只响一声）。于是答对的人不用再点「进入下一首」，房间数完 3 秒自己换歌。**它同时把「下一段」撒手**（`nextSegmentAt = 0` / `nextStartAt = null`，见「阶段与时钟」那条与 ADR-0012）—— 进副歌之后这一题不再有下一段。

## 猜歌判定

`judgeGuess(guess, title, artist)`（`js/room.mjs:45`）配合 `js/util.js` 的 `normGuess()` / `normText()`。规则是契约，不是实现细节：

1. **括号里的内容不算**：`stripBrackets()` 去掉 `（）()【】[]「」『』《》〈〉〔〕［］｛｝` 里的东西（没闭合的括号也算，「七里香（Live」照样能猜中）。
2. **「 - 」及之后不参与比较**：`stripTitleDash()`（半角 `-`、全角 `－`、破折号 `—` / `–` 都算；前面没内容就整串留着），在去括号之后调；猜测与标题两边都过一遍 —— 「十年 - 陈奕迅」算对，只写「 - 」后面的歌手不算。
3. **大小写不算**；**简繁不算**（`toSimplified()`，ICU 转出的 2853 对繁→简表）；比较前先做 **NFKC**（全角字母 / 数字 / 括号折成半角，「ＬＯＶＥ」对「love」）。
4. **歌名必须写全**（GTS-40 / ADR-0016）：归一之后猜的内容要与歌名**逐字相同** —— 少一个字不算（《蓝莲花》写「蓝莲」不算对），多一个字也不算（猜得比歌名还长、只是里面恰好含着歌名的一律不算：《十年》被「二十年后」判对就是它造成的）。旧规则是「短猜长覆盖六成就算」（`ceil(t.length * 0.6)` ⇒ 3 字歌名只要 2 字就够线），GTS-40 把它整个取消了。
5. **写了歌手名也算**：把**猜测里**的歌手名和它后面的「的」去掉再比一次（「周杰伦的七里香」→「七里香」）。**「的」只从猜测这一侧去** —— 那是歌手名后面的连接词；歌名自己带的「的」（《我的歌声里》）是歌名的字，省掉不算对（写「我歌声里」不算）。
6. 整句被当成括号内容的情况（「七里香」全是括号）先比一次原文归一。

纯函数用例（直接 import `judgeGuess`，用例在 `test/room-judge-guess.test.mjs`）：`蓝莲 ≠ 蓝莲花`（GTS-40 回归）、`七里 ≠ 七里香`、`我歌声里 ≠ 我的歌声里`、`二十年后 ≠ 十年`、`十年后 ≠ 十年`、`七里香的后花园 ≠ 七里香`；反过来 `蓝莲花 = 蓝莲花`、`周杰伦的七里香 = 七里香`、`七里香（Live） = 七里香`、`藍蓮花 = 蓝莲花`。

## 抽歌、文件名次序与歌曲标识

- **文件名次序谁说了算**：`serve.mjs` 的 `davReadTitle()` 先用内嵌标签 / 曲库里 `<文件名>.json` 拿到歌名，再拿它跟文件名破折号两边比 —— 对得上右边就是「歌手 - 歌名」、对得上左边就是「歌名 - 歌手」（`out.order`）；其次用 json 里记的 `order`；页面建房时传的 `nameOrder`（localStorage，没设置过永远是 `artist`）只当最后兜底。`pickSong()` 按 `meta.order` 拆文件名（比较用 `titleMatch()`，只做归一化后的相等判断）。**不要拿页面的次序去否定曲库里的数据** —— 早先那份实现一见两者不一致就把 json 的歌名歌手清空，结果「歌名 - 歌手」的曲库在在线模式里全反过来。
- **拆名与补缺**：`splitName(stem, order)`（`'artist'` = 左边是歌手，`'title'` = 左边是歌名）；歌手缺了就用文件名补，补上来的正好等于歌名（次序猜反了）就换另一种拆法（`swap`）。「歌手 == 歌名」的废话歌手清空。
- **`pickSong()`**：抽歌、清 `loaded`、写 `room.songs` / `usedSongs`；随机**不放回**，整池抽完才重洗。`MIN_SONG_SEC`（= `CHORUS_LEN` + 1）过滤太短的歌（可播长度「整首时长 − 副歌起点」仍要够一个完整副歌窗口）；时长未知时放行，抽歌异常不得阻断开局。
- **读不出来的歌不进房间**（ADR-0048）：`PROPFIND` 列出来只证明「这个路径在目录里」，不证明「GET 得出来」。`dav.readTitle()` 因此多报一个 `readable`（`davRead` 成功为真；一个字节都读不到为假）：`readable === false` ⇒ 这一首**换一首**，记进 `ctx.caches.badFiles`（`rel → 首次读失败的时刻`，**10 分钟**过期 —— 判据是「这次读不到」，NAS 同步完就该恢复），写房间日志「曲库里这首读不出来，换一首：<歌名>」。`chooseSongRel()` 的随机与兜底两条路都要跳过黑名单，否则会「抽到 → 退回 → 又抽到同一个」空转；`pickSong()` 的重抽最多 `MAX_PICK_TRIES` 次，全坏时写日志「读不出来的歌太多，这一首先放着（可能不会有声音）」并照常开局（**静音的一轮也比开不了局强**）。下一首同理：`planNextSongSegments()` 读到 `readable === false` ⇒ 记黑名单 + `repickNextSong()`（最多 `MAX_NEXT_REPICKS` = 3 次）。线上事故：曲库里一个非 UTF-8 文件名的文件被双重编码成 404，抽进房间后那一轮静音、换歌门硬等 8 秒超时（`docs/adr/0048-*.md`）。
- **不透明 songId**：房间里只下发 `songKey`（稳定缓存键，不泄露文件名），`songId → rel` 的映射只在服务端；猜歌阶段服务端也不下发歌名（只有 `debug` 房带）。
- **副歌起点只有一个来源**（ADR-0046）：服务端算出来的 `?info=1` 的 `chorusAt`（缓存在 clip 目录里）⇒ **房间里不再有 `chorusAt` 这个字段**（客户端也不上报 ⇒ `/chorus` 动作没了 ⇒ 进程内 `chorusCache` 与 SQLite `chorus_cache` 都没人写；表留着不删，仓库没有迁移机制）。客户端问不到起点时**从歌内 0 秒起放一段**（`?t=0&d=45`），并在状态行说明。
- **`songKey` 跨重启稳定**：`songKeyFor()` 生成新 key 时顺手 `setKey()`，同一文件跨重启、跨房间都是同一个 key，浏览器里按 `songKey` 存的副歌缓存才不会作废。
- **歌长缓存**：进程内 `durationCache` + `roomDurationFor` 按歌记住「是哪一首」，不能按房间只量一次（那样第二首起就不报了，服务端只能从 0:00 开始放）。`case 'duration'` 收到时若这一首已在从头放（`room.startAt === 0` 且阶段是 `guessing`），用 `resegmentSolo()` 原地换随机片段。副歌起点 `playChorusForRoom()` 会夹到真实歌长以内（`atSec > totalSec - 1` 就压回来），否则播放器直接拒播、副歌不响。
- **服务端自己拿歌长**（ADR-0010）：抽到歌的那一刻服务端就知道这一首有多长 ⇒ 第一份「开场倒计时」快照就带 `startAt > 0` ⇒ **客户端在倒计时里就能取第一段**（不用等 `?info=1` 那一圈）。来源有优先级：① **info 缓存**（整首解码算出来的总长，**精确**）→ ② **ffprobe 远程探测**（只读文件头，实测 0.19 秒；**VBR 没 Xing 头的 mp3 会偏小**，实测 163 秒 vs 真歌 180 秒 ⇒ **只当估计值**，房间里有 `room.songDurationEstimated` 标记）→ ③ **都没有**（`0`，当「不知道」）⇒ **服务端自己在后台等**（`js/room/songs.mjs` 的 `planCurrentSongLength` / `planNextSongSegments`：每 2 秒一轮、最多 30 轮 = 1 分钟，等 info 缓存热起来再读一次就是精确值）。**ADR-0046：客户端不再上报歌长**（`/duration` 动作没了）⇒ 精确值只有服务端这一条路。**只有精确值进 `durationCache`**（估计值进缓存会把误差固化下来），也**只有精确值参与「太短」过滤**（`MIN_SONG_SEC`）。估计值被精确值纠正时**只改数字、不换段**（除非这一首还没开始猜 —— 那时换段没人听得见）。**精确值优先于服务端的估计值**（别让估计盖掉它）。**下一首也照这个办法拿**（ADR-0011）：`prepareNextSong()` 在后台读那一首的元数据（fire-and-forget，不挡任何流程），读回来是**精确**长度才用它定下一首的三段起点（`nextSongStartAt` / `nextSongNextStartAt` / `nextSongThirdStartAt`，ADR-0039），并置 `room.nextSongMetaDirty` ⇒ **借时钟那一拍落盘 + 推快照**（落盘点恰好四处，不许新增：不变量 6）。读回来之前要确认房间的下一首没换（`room.nextSongRel` 没变）。
- **封面只探一次**：`/api/room/<id>/cover` 每次都要按候选文件名串行问曲库（`<文件名>.jpg`、`cover.jpg`、`folder.jpg`、`front.jpg`、`album.jpg`），所以「这首歌封面是哪个文件」按 `rel` 记进 `room.covers`（每首只探一次），响应带 `private, max-age=86400`。`room.covers` 不进快照、不落盘。

## 单排分段与计分

- **一题里的段**：一题分几段**由「题长 ÷ 段长」推出来**（`segmentCount(room)`，不写死）：长档 60/20 = 3 段、中档 45/15 = 3 段、短档 30/10 = 3 段。每段有自己的歌内起点（服务端定、全房一致），最后一段之后直接进副歌揭底。客户端在段开始前**预取**下一段；到点没取到就**跳过这一段**（只影响「听」，不影响猜与计分）—— 详见 `js/room-page/SPEC.md` G7 / G8 与 `docs/adr/0002-guessing-phase-has-no-loading-veil.md`。
- **切段的推送会晚一拍**：房间状态机的心跳是 400ms（`serve.mjs` 的 `tick()`）⇒ 切段这件事**最多晚 400ms** 才被 `nextSoloSegment()` 说出去、才进快照。这是既有事实（不是 bug），客户端据此**按快照里写好的时刻自己切**（`js/room-page/SPEC.md` G12），并且必须能接住迟到的旧快照 —— 快照的段序号比手上那段更小就丢掉（ADR-0006）。
- **得分按「猜对用时」分档**（ADR-0014）：**猜对用时** = 判定答对这一刻 − 这一题的开播时刻（`room.guessStartAt`），两头夹住（`clamp(…, 0, room.roundMs)`）；一档 10 秒（`SCORE_STEP_MS`），档数 = `ceil(这一题的总时长 / 10s)`，`points = max(1, 档数 − floor(用时 / 10s))` ⇒ 长档一题 60 秒：0–10 秒 6 分 / 10–20 秒 5 / 20–30 秒 4 / 30–40 秒 3 / 40–50 秒 2 / 50–60 秒 1；中档一题 45 秒 ⇒ 5/4/3/2/1；短档一题 30 秒 ⇒ 3/2/1。**用时与得分都在服务端算**（两端时钟差不参与，客户端报的时间戳不采信）。同一个人答对过不能再得分。分档规则写在 `js/score-ladder.mjs`（服务端与页面共用同一份定义，不另写第二份字面量）。**中途加入的人按房间的开播时刻算** —— 全房一个起点，房间只推一个 `nowPoints`。`soloRoundPlayers`（快照字段 `roundPlayers`）仍照旧记在案，但**不再决定分数**（它现在只说明「这一题开始时几个人在线」）。**练习模式不计分**（`points = 0`，日志也不写「+N 分」）—— 一个人练，计分没有意义（ADR-0015）。
- **「现在猜对得 N 分」由服务端下发**：快照字段 `nowPoints` = 此刻答对能拿到的分。**只在档位变了的时候才推一份新的快照**：`js/room/clock.mjs` 在分支链**之后**比一次 `room.nowPoints`（变了才 `changed = true`）⇒ 一题最多 5 份（0/10/20/30/40 秒各一份）。这一段**不动各阶段分支的条件与先后顺序**（不变量 9），只是多比一个字段。页面不重算（两份公式会漂）。
- **答对那一手记下用时**：`room.soloCorrect[]` 的每一项带 `ms`（这一手用了多久，毫秒），随快照下发。**页面的提示条不再写用时了**（只写「你已经答对啦 · +n 分」）—— 用时还在快照里，分数榜的总用时与分档计分都用它。**总用时**（这个玩家整局的用时之和）存在 `room.playerTimes`（pid → 毫秒），随快照的 `playerScores[].timeMs` 下发。
- **结束这一首**：`need = max(1, 在线人数 - 已点「放弃」的人数)`（已在 `soloCorrect` 里的人不再计入放弃数），`soloCorrect.length >= need` 就进 `chorus`；或这一题的时间用完（`guessDeadline`）。**练习模式只有一个人** ⇒ 答对就进副歌（`need = 1`）；没答对就由时限推到副歌。
- **「你已经答对啦 · +n 分」** 的 n 取 `snapshot.soloCorrect` 里自己那一条的 `points`（这一手的分），不能拿 `playerScores[].points` 的累计总分（第二首同样拿 2 分时总分已经是 4）；**用时不写进这句提示**（`ms` 仍随快照下发，给分数榜与分档用）。
- **提示条不弹给自己**：`addLog(room, text, cls, by)` 多一个 `by`；页面 `maybeToast()` 里 `last.log.cls === 'warn' && last.log.by === pid` 直接 return；`ok`（有人猜对）仍然弹给所有人。

## 拍卖与选起点

- **先手按歌轮换**：`room.bidTurn = room.songIndex % 2 === 0 ? 'red' : 'blue'`（第一首红队先、第二首蓝队先，依次类推）。
- **一个窗口只出一手**：轮到你队时队里谁都能出价（1s～5s），**队伍的成绩取队里最短的那个**（`placeBid()`：新的比已有的更短才覆盖）；出完价窗口立刻交给对方（`bidTurn = other(side)`、`bidDeadline = now + BID_WINDOW_MS`）并**再广播一次** —— `placeBid()` 自己那次 `save()` 推出去的还是「轮到你」，不补这一次对方页面按钮会全灰着。
- **只能越出越低**：`mine >= room.bids[foe]` → 400「只能出比对方更低的价」；客户端把比对方高的按钮置灰（`minSec = lastBid.sec`）。
- **成交**：`mine === 1` 立刻 `award()`；否则对方 10 秒内不出更低的价，`tick()` 到期把猜歌权判给上一手（`room.lastBidder`，日志「X 队的 N 秒成交」）；连一手都没有的极端情况服务端代出 3 秒（`placeBid(..., { auto: true })`），保证这一轮一定有结果。
- **计分**：竞价 5 秒～1 秒对应 1～5 分（`points = 6 - dur`）。第一轮两方都没猜对 → 第二轮两方播放时长都 +1 秒（最多 5 秒），最多三轮；三轮都没猜出来直接播副歌。
- **猜歌**：播放本方竞价的时长；**只有本方可以输入歌名**，对方只能听；**1 分钟内没人猜出来，猜歌权转移给对方**（对方自己选起始时间、播放对方竞价时长）。猜歌窗口文案是「本轮猜对得 X 分」（`6 - dur`）。倒计时（拍卖每队 10 秒 / 选起点 30 秒 / 猜歌 1 分钟）最后 10 秒变红。
- **弹窗显示的时间 = 真正播放的起点**：`claimSec` 只在**换歌**时重置（`syncPlayback` 里按 `prev.songId !== s.songId` 判断），不能每收到一次状态推送就清零 —— 否则弹窗上还显示 00:03，提交给服务端的却是 0，播放从 0 秒开始。
- **随机起点**落在开头 3 秒之后、结尾 30 秒之前（歌太短放不下就退回 0）；随机起点需要歌长 —— **服务端自己拿**（ADR-0046：不再靠页面报 `POST /api/room/<id>/duration`）。
- **副歌循环的判据**：`playSegmentAt` 的 `repeat` 谓词在每遍放完时问一次「还在副歌阶段吗」——**判据只看 `st.phase === 'chorus'`，不要再拿进副歌那一刻的快照去比 `songId`**（时序一变就会判成「不该循环」，一遍放完就停），状态行写「副歌 · 正在播放：…」。`js/player.js` 的 `finish()` 把这次的判据记在 `p.lastStop`（`{start, len, note, again}`）方便排查。页面 250ms 的 `startTick` 里还有 `ensureChorusLoop(s)` 看门狗：还在副歌、没有在数「下一首」、音频却被按停了，就隔 1.5 秒再播一次；暂停期间看门狗不再重播 —— 判据只认 `pauseHolds()`（光看 `chorusPaused` 不算判据）、**换歌即作废**、新一首开播时才**懒清**、恢复路径唯一 `toggleChorusPause()`；这套口径的唯一正文在 `js/room-page/SPEC.md` 的「不变量 11」，本节只引用、不复述（实测于 `3d40d12` 树）。
- **播放同步用的 key 必须区分阶段**（`${songId}|chorus`）—— 猜歌 → 副歌时歌 id、起点、时长都没变，用同一个 key 会永远进不了副歌分支，副歌压根没播过。
- **揭底要在那一份快照里就做完**：`applyState()` 里「换到副歌、开始播副歌」的分支**不能提前 `return`**，否则同一份快照里的「把歌名亮出来」永远跑不到，要等下一次状态推送（可能一直不来）。

## 结算与重开

- **单排结算**：规定的首数放完 → 列出每个人的总分与名次（分数 → **总用时** → 猜对首数 → 昵称），标出本局最高分，**自己那一行整行高亮**（`li.me`）。每行带「总用时 x.x 秒」（`playerScores[].timeMs`）。**练习模式不结算**（ADR-0015）：它没有首数上限 ⇒ 永远不到「放完」那一刻 ⇒ 不弹结算浮层；想结束就用顶栏的「离开」。
- **结算浮层一出现就开表态窗口**（ADR-0035）：`openWindow(room, now)` 把 `room.rematchDeadline` 设成 `now + REMATCH_WINDOW_MS`（30 秒），清 `room.rematch` 与 `room.ready`，日志写「比赛结束，30 秒内可以选「再来一局」或「离开房间」」。单排在最后一首的副歌里弹结算时开窗（`js/room/clock.mjs`），拍卖在歌放完进 `done` 相位时开窗（`js/room/game.mjs` 的 `advanceToNextSong`）。**窗口开着** = `room.rematchDeadline > 0`（`js/room/restart.mjs` 的 `windowOpen`）。
- **「再来一局」＝参加下一局**（不是「等大家一起重开」）：`case 'rematch'` 带 `choice:'again'` → 记进 `room.rematch`（值 `'again'`）⇒ 他就是**本局玩家**（`againIds(room)`：值为 `'again'`、还坐在房里的人）。点了立刻回大厅等着（`backToLobby` 由 `rematch.myVote === 'again'` 恢复，刷新也还在大厅）；**回大厅后还要再点一次「准备」才起跑** —— 结算阶段那一次「准备」的意思是「我要参加下一局」，服务端在 `js/room/actions-play.mjs` 的 `ready` 分支里单独判（只有本局玩家能按）。
- **「离开房间」立即离开**：`case 'rematch'` 带 `choice:'quit'` → 服务端**立刻** `leave(room, pid)` 并回 `{ ok: true, left: true }`，页面清 `sessionStorage` 直接回建房页（**不等别人表态**）。这一步**一定要广播**（`changed: true`）—— 不广播的话，已经回大厅的人还看着旧名单（GTS-9）。
- **结算时离线的人**：别人选了「再来一局」时就把他们请出去（`dropOffline(room)`）—— 他没法表态，也没法参加下一局，留着只会占着名字、让大厅的名单看着还有人。**两条口径**：① **谁表态都清一次**（不是「只有第一个人表态才清」）—— 人是陆续掉线的，等第二个人表态时才掉线的那个也得清掉；② **「离线」按有没有活的 SSE 连接算**（ADR-0028 / ADR-0031 的口径，`room.clients` 里有没有他），不看座位上那个 `online` 标记 —— 那个标记只是进房时先摆着的，只 join 没连上事件流的座位会被永远当成「在线」，害得该收的人收不掉。正在操作的那个人别动（`dropOffline(room, { keep: pid })`）。
- **名单在移人之后才算**（ADR-0018 同一条）：`ready` 分支里**先** `dropOffline(room)` **再**取 `againIds(room)` —— 名单里混着已经掉线走掉的人，这一轮就永远等不齐（掉线的人不会按准备）。
- **走掉的人不再算「表态过」**：`leave` 时清掉他的表态记录（`room.rematch.delete(pid)`）—— 他占着「本局玩家」的名额不放，大厅里的「已表态 N/M」也会把他算进 N 里（分母是房间里的人数），两边对不上。
- **窗口到点**：没表态的人按「离开房间」算 —— `js/room/clock.mjs` 的 `tick()` 看到 `now >= room.rematchDeadline` ⇒ `dropNonVoters(room, { timeout: true })`（离线的人算「不在线，被移出房间」，在线的人算「30 秒没选，自动离开了房间」）⇒ 房间还在就 `resetForNext(room)` 复位回大厅（日志「新一局开始，大家再准备一次」）。
- **起跑那一刻才移人**：本局玩家都按了「准备」⇒ `dropNonVoters(room)`（没表态的人被移出）⇒ `resetForNext(room)` ⇒ **按移出之后的房间**判 `canStart(room)`：单排至少两人、拍卖两队都有人且人数差 ≤1；**不足就留在大厅等人**（别把人踢了又说不出为什么）⇒ 条件够了才 `startGame()`。
- **「移出房间」怎么告诉客户端**：服务端在断那条 SSE **之前**先递一个 `event: left`（`data: {"reason":"moved"|"timeout"}`），客户端据此回建房页并写一句为什么（「这一局重新开始了，你被移出了房间」/「30 秒没选，已自动离开房间」）；顶栏那颗「离开房间」是**自己**走的，不走这条路。
- **两个按钮先停掉副歌**：`#btnRematch` / `#btnQuitGame` 的处理函数第一件事 `settleStopped = true; player.stopPlayback();`，然后才 `await api('/rematch', …)`；`ensureChorusLoop()` 见到 `settleStopped` 直接返回（`playChorusForRoom()` 开头会把它清掉，下一局照常）。
- **结算卡片不写说明行**：底下那句「「再来一局」＝参加下一局（回大厅再点一次「准备」）；「离开房间」＝直接退出这个房间。」也去掉了（GTS-9 追加：用户嫌它啰嗦）—— 卡片上只留分数、名次与两颗按钮（「离开房间」按钮上带着倒计时）；也不再带「你这一局 X 分、第 Y 名」与「还差 N 个人表态」。
- **倒计时写在按钮上**：结算浮层的「离开房间」按钮写成「离开房间（N 秒）」（客户端每 250ms 算一次，认 `snapshot.rematchDeadline` 与服务端时钟）；**不再单起一行字**（GTS-9 追加：用户要求并到按钮上）。大厅里也不写倒计时。

## 冷启动恢复语义

- **`restore()` 读回来的房间阶段一律改回 `lobby`**，玩家全部置离线、`ready` / `loaded` 清空、deadline 全清 —— 那些时间点早就过去了，把 `guessing` 硬塞回去只会立刻超时或卡死。用 `rec.davCfg || 环境变量里的曲库` 重新 `createSession()` 拿新 `sid` 并重列一次曲库，最后 `addLog('服务重启过，这一局从这里接着来：大家都点准备继续')`。
- **攒脏合并**：`save(room)` 只做「广播 + `dirty.add(room.id)`」，每 500ms 一个 `flush()` 把脏房间整份 `roomRecord(room)` 写进 `rooms`。**别在每次 `save()` 里同步写盘** —— 调用点恰好四处（见不变量 6），但门面 tick 每 400ms 就可能撞上其中一处，同步写会退化成每几百毫秒一次事务。
- **不存**：`clients`（SSE 响应对象）、`sid`（WebDAV 会话句柄）、`ready` / `loaded` / `roundWaitIds`（都是「这一轮」的临时状态）。
- **房间没人了就 `store.deleteRoom()`**；`purgeOlderThan()` 默认清 12 小时没动静的。
- **读回失败只打日志、不阻断开服**（三个读路径之一失败不影响其它两个）。

## 已知限制


- **落盘的观测口径**：落盘（不变量 4、12）目前没有机械断言 —— `test/` 里的测试走房间门面的公开接口，不碰 SQLite（假 DAV + 空 store），「改了状态但没落盘」只有按不变量 12 的判据手工冷启动验一遍（建房 → 正常停服 → 同一 `DB_PATH` 重启 → 房间还在）。新加 action 时要在 `test/` 补一条断言，否则「改了状态但没落盘」不会有人喊。
- **重置 / 冷启动的边界**：`restore()` 只把 `rooms` 表读回内存，`chorus_cache` / `song_keys` 是另一条读路径（`js/room.mjs:76-80`）；三者之一读失败时只打日志、不阻断开服。
- `startGame` 的重入护栏是 `room.startLock` 的进门同步落锁（`js/room/game.mjs:17` 闸门 / `:18` 落锁 / `:64` `finally` 解锁，锁字段 `js/room/state.mjs:181`，均实测于 `2295f6f` 树；不进快照、不落盘）：第二个并发 `start` 拿到明确错误 `正在开局，等一下就好`，而不是被静默合并。这条竞态的历史与取证：BL-10（已结项，修复提交 `7dc1153`）。
- 代码注释里仍写着 `SPEC:NNN` 之类的行号锚点（例如 `js/room/flow.mjs:142`），指向的是**已删除**的旧版架构 SPEC；现行契约以本文件与其引用的位置为准。
- **换歌瞬间对外发布的快照自相矛盾 ⇒ 客户端照旧歌号报 `/loaded` 被静默丢弃，下一首卡在「正在加载中」直到 60 秒兜底（BL-20 · 2026-12-02 tester 棒取证 · 既有缺陷 · 2026-12-02 用户拍板本轮只记为已知限制，不改产品代码）**：
  - 机制：`js/room/game.mjs:87` 先把 `room.songIndex` 加 1、`:99` 再把 `room.phase` 置成 `'starting'`（`:100` 定 `room.startDeadline`），新歌号却要到 `js/room/songs.mjs:133` 的 `room.songId = sid` 才写进去 —— 中间隔着 `js/room/game.mjs:106` 的 `await ctx.songs.pickSong(room)`，其中 `js/room/songs.mjs:120` 要 await 一次 DAV 读歌名/歌长。**这段 await 里对外发布的快照是自相矛盾的**：phase 已是新歌的 `starting`、`songIndex` 已是新歌的下标、`songId` 还是上一首的歌号。探针 `.thinkrail/context/_work/r3/probe-songswitch-race.mjs` 10ms 采样实测该窗口 ≈ 24ms（无负载时），组负载下 DAV 读更慢、窗口更宽。
  - 后果：客户端在这个窗口里读到旧歌号并 POST `/loaded`，`js/room/actions-ready.mjs:36` 的 `sid === room.songId` 核对不过 ⇒ **既不记 `nextLoaded` 也不记 `loaded`**（静默丢弃，不报错、不重试）⇒ `onlineLoadedAll` 永远不成立 ⇒ `js/room/clock.mjs:68` 只能等 `room.startDeadline` 这个兜底时刻 —— `js/room-protocol.mjs:20` 的 `SOLO_START_WAIT_MS = 60000` ⇒ 下一首晚 60 秒开播。探针实测：按旧歌号报 `/loaded` 后 25 秒不进猜歌阶段，phase 一直是 `starting`。
  - 三向归因：**builder 实现缺陷（主因）** —— 换歌时 `phase` / `songIndex` / `songId` 三者不是原子更新，对外发布了不自洽的快照；修法方向：先把新歌号定下来再发布 `phase='starting'`（或在新相位对外可见前把三个字段一次改完）。**reviewer 规格缺陷（次因）** —— 本节「## 阶段与时钟」与「## 不变量」都没写「`starting` 相位下 `songId` / `songIndex` 必须已经指向新歌」，实现方无从判定算不算错。**环境基础设施（非主因）** —— 窗口宽度取决于 DAV 读耗时，整组负载只放大复现概率，不是根因。
  - 复现率：单独跑这一条流程连续 3 次全绿；整组负载下会红。
  - 状态：**2026-12-02 用户拍板 —— 本轮只登记为已知限制，不改产品代码；本节也不补「对外快照自洽」的新不变量**（补了等于把契约与现状对不上、等于宣称这是必须现在修的缺陷，而本轮不修 ⇒ 契约与实现必须保持一致）。修复与该不变量的补写留待下一轮专门处理。
- **短歌名会误伤**（ADR-0026）：脱敏的口径是「含有歌名就算」，一两个字的歌名会出现在日常句子里 ⇒ 普通聊天也可能被盖掉几个字。**短歌名不豁免** —— 豁免规则就是漏洞（一字歌名一个字就剧透了）；代价就是这条。盖了几个字看得出来（方块个数 = 原文那一段的字数）。
- **队名与玩家名仍能剧透**（ADR-0026）：**改队名**（`rename`）与玩家名**不进脱敏** —— 名字满地都是（队伍列表、猜对日志、提示条），遮名字动静太大。⇒ 「谁拿歌名当队名」这条路还开着。这次是有意留下的口子，不是漏掉的。
