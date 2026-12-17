---
id: guess-the-song-room-page
type: module-design
status: active
title: 浏览器共享房间页运行时（js/room-page）
parent: guess-the-song-goal
tags: [browser, esm, room-page]
---

# 浏览器共享房间页运行时（js/room-page）

本文件拥有浏览器侧共享房间页运行时（`js/room-page/**`）的契约；页面 `window` 键集合冻结清单的**唯一权威行**在本文件内（见「## 不变量」节）。
本文档引用的代码位置实测于 `f60a43c` 树。

## 职责与边界

`solo.html` / `bid.html` 是两个房间页，行为几乎一样（大厅 → 倒计时 → 猜歌 → 副歌 → 结算），差别只有：选队、竞拍、选起点、两队比分、重播时序、报时长口径、单排的 skew。`js/room-page/**` 就是这**一份**运行时：服务层、状态分发、定时器、渲染、事件接线全在这里，两页各自只剩「把 `createPlayer` 递进来」的一行。

模块分工（都是 `export function createXxx(...)` 工厂，没有类、没有模块级可变状态）：

| 文件 | 职责 |
|---|---|
| `page.mjs` | `createRoomPage({mode, els, hooks})`：持快照 `st`/`prev`、状态分发、`startTick`；**两页差异的唯一定义处** |
| `net.mjs` | `createNet({getPid, getRoomId, onStatus, refetchState, onGone})`：`/api/room` 的 POST、`EventSource` 订阅 `/api/room/<id>/events?pid=`、断线重连与退房检测 |
| `gate.mjs` | `createSoloGate` / `createBidGate`：建房 / 加入 / 重连 / 开局前的门 |
| `song.mjs` | `createSongRuntime`：这一首 / 下一首的预载、加载上报、时长上报、换歌 |
| `chorus.mjs` | `createChorusRuntime`：副歌预取、按时刻起播、循环看门狗、暂停与音量 |
| `media-session.mjs` | `createMediaSession`：房间页的系统媒体控制（锁屏 / 控制中心 / 耳机按键）—— **只有副歌阶段有反应**（ADR-0021） |
| `arena.mjs` | `createArena` + `createSoloView` / `createBidView`：大厅与猜歌区渲染 |
| `guide.mjs` | `createGuide({els, seen, markSeen})`：**练习模式的首次引导**（ADR-0019，分步引导 + 顶栏「?」说明卡；只在单排页装配，页面自己绑自己那几颗按钮） |
| `wiring.mjs` | `bindEvents({els, page, hooks, view})`：DOM 事件 → `page.api(...)` |
| `els.mjs` | `BASE_SELECTORS` / `SOLO_SELECTORS` / `BID_SELECTORS` + `collectSoloEls()` / `collectBidEls()` |
| `boot.mjs` | `bootSolo` / `bootBid`：装配顺序、页面级单例、启动链、`window.__solo` / `__bid` |
| 小件 | `dom.mjs`（选择器与转义）、`guess-history.mjs`（**猜歌输入历史的唯一算点**：↑ / ↓ 翻这一首这一轮提交过的猜测）、`toast.mjs`、`countdown.mjs`、`log.mjs`、`chat.mjs`、`scoreboard.mjs`、`audio-ready.mjs`、`clock.mjs`（**两端时钟差的唯一算点**：快照到达时量一次，见 P9）、`extra.mjs`（bid-only 逻辑）、`storage.mjs`（`sessionStorage` / `localStorage` 键名单点）、`members.mjs`（**房里的人**：在线成员 + 谁准备好了，单排页的「所有人」是一支队伍、拍卖页是两支合起来，差别走 hooks）、`ready-action.mjs`（**「进入下一首」这一个动作的判据**：我准备好了没） |

边界：

- **只经 HTTP/SSE 与服务端说话**：不 import `server/**`、不 import `js/room/**`、不出现 Node 内置模块。
- **不拥有播放器与音频**：`js/player.js`、`js/room-audio.js`、`js/sfx.js` 是 `js/` 根下的共享 ESM 模块（页面与 `boot.mjs` / `song.mjs` 直接 `import`），不归本模块所有：播放器由页面经 `createPlayer` 递进来，音效与曲库音频只经 `js/sfx.js`（`js/room-page/boot.mjs:26`）与 `js/room-audio.js`（`js/room-page/song.mjs:28`）的导出使用，本模块不接管它们的生命周期。本模块经 `/dav/*` 走 HTTP，**不 import `js/dav.js`**。
- **不拥有协议常量**：`js/room-protocol.mjs` 是服务端与页面共用的那一份（见 `js/room/SPEC.md`「## 不变量」第 2 条）。
- **不拥有键位表与按钮提示**：`js/hotkeys.mjs`（键位表）与 `js/tips.mjs`（文案表 + 提示运行时）是 `js/` 根下的共享 ESM 模块，不归本模块所有：本模块可以 `import` 它们（键盘处理器查键位表、渲染时 `setTip` 改说明），但不接管它们的生命周期 —— 键位表是纯数据，提示运行时住在自己的闭包里（ADR-0020，见「按钮提示与键位表」那节）。
- **不决定快照内容**：只消费服务端快照。页面算出来的东西（本机能否出声、音频取到没取到）留在页面侧，不上报成房间状态。

## 对外接口

页面只调两个入口（`solo.html:252` / `bid.html:292`）：

```js
export function bootSolo({ createPlayer } = {})                     // js/room-page/boot.mjs:130
export function bootBid({ createPlayer, attachClaimInput } = {})   // js/room-page/boot.mjs:394
```

`bootXxx` 之外，模块之间的接口形状固定为：

- `createRoomPage({mode, els, hooks})`（`js/room-page/page.mjs:16`）→ `{ state, prev, backToLobby, setBackToLobby, es, api, connect, checkRoomGone, enterRoom, leaveRoom, tryRejoin, close, setStatus, applyState, refresh, startTick, stopTick }`。`state` 是最近一次快照（只读），`api(path, body, method)` 是唯一的写通路。
- `createNet(...)`（`js/room-page/net.mjs:12`）→ `{ api, connect, checkRoomGone, enterRoom, leaveRoom, tryRejoin, close, es }`。
- 三个运行时工厂：`createSongRuntime({mode, els, hooks})`（`js/room-page/song.mjs:45`）、`createChorusRuntime({mode, els, hooks, song})`（`js/room-page/chorus.mjs:25`）、`createArena({mode, els, hooks, song, chorus})`（`js/room-page/arena.mjs:39`）。它们只读快照、只调 `hooks`，不自己发请求。
- `bindEvents({els, page, hooks, view})`（`js/room-page/wiring.mjs:39`）无返回值，副作用是把 DOM 事件接到 `page.api(...)`。
- `els` 由 `collectSoloEls()` / `collectBidEls()`（`js/room-page/els.mjs:136` / `:140`）一次性收集；选择器表在同文件的 `SOLO_SELECTORS` / `BID_SELECTORS`，新增 DOM 必须先加进表。
- **hooks 是唯一的注入面**：`page.mjs` 用到的外部能力全从 `hooks` 来 —— 渲染回调 `renderHeader` / `renderLobby` / `renderScoreBoard` / `renderChat` / `renderArena` / `renderSettle` / `syncPlayback` / `updateCountVeil`，身份与房号 `getPid` / `getRoomId`，本机时序 `deadlineOf` / `isBackToLobby` / `onPhaseExtra` / `tickExtra`，bid-only 的 `soloSideOf` / `maybeReplayTogether` / `myVote` / `bidOnly`，以及纠错的 `openCorrection`（ADR-0022）。新增 hook 等于改契约，必须同时改本节。

**装配顺序**（两页一致；`js/room-page/boot.mjs:128` 与 `:390` 的头注释是权威描述）：

```
共用小件（toast / countdown / log / sfx，都是 createXxx() 实例）
→ createRoomPage
→ createSongRuntime → createChorusRuntime → createArena
→ bindEvents(...) → createRoomPlayer(...)（内部 player.bind()，boot.mjs:122）
→ page.startTick()
→ dav.load() → page.tryRejoin(urlRoom) → gate.openGate()      // boot.mjs:380-385 / :712-717
```

顺序有语义：`player` 必须在 `bindEvents` 之后才赋值，`davEnvReady` 链必须最后跑（先确认曲库配置、再试重连、最后才画建房页）。**页面内联脚本只做接线**，长度受 `MAX_INLINE_SCRIPT` 管（`index.html` 不在该阈值覆盖范围内）。

## 不变量

1. **快照只读**：`page.state` 只在 `applyState` 里被整体替换；任何模块都不得改它的字段。写操作一律 `page.api(path, body)`。**唯一的例外**：`applyState` 到达时给这份快照加一个客户端量的字段 `clockSkew`（两端时钟的差，ADR-0008）—— 它不进服务端、不落盘、不上报，只是「服务端时刻 → 本机时刻」的换算基准（换段时派生出来的那份快照带着它）。
2. **模式差异集中**：`mode` 只许出现在 `createRoomPage` 的分发点与 hooks 的默认值里（`js/room-page/page.mjs:16`、`:23`、`:26`）；其它模块出现 `if (mode === 'bid')` 即违约。bid-only 分支住在 `extra.mjs` 与 `createBidGate` / `createBidView` 里，靠 hooks 接进共享层。
3. **页面级单例只经 hooks 取**：`player` 在 `boot.mjs` 末尾才赋值（`js/room-page/boot.mjs:364` / `:696`），其它模块一律 `hooks.getPlayer()`；`roomId` / `pid` / `myRematchVote` 同理。
4. **模块级游标一律实例化**：提示条的收起定时器、倒计时的数字游标、日志游标、聊天已读位置都住在各自 `createXxx()` 的闭包里（`js/room-page/toast.mjs:15`、`countdown.mjs:14`、`log.mjs:8`）；模块顶层零副作用（不碰 `document` / `window` / `localStorage` / `Date.now()`）。这条是「跨房间串状态」的根因修复，回退即复发。
5. **`window.__solo` / `__bid` 键集合**（冻结清单）：两页的 `Object.keys(...)` 与冻结清单必须**集合相等**（多键少键都算违约）+ 两条不对称（`__solo` 有 `showToast`、`__bid` 没有）。**8 键现值（S7-C 改名后实测，键名 `team` → `side`，个数不变）**：`__solo` = `api/room/pid/state/player/page/es/showToast`；`__bid` = `api/room/pid/side/state/player/page/es`（`js/room-page/boot.mjs:368-376` / `:700-708`）。
6. **键集合只许加不许减**：两个清单刻意不对称（`__solo` 有 `showToast`、`__bid` 有 `side`），不许「统一」成一份；也禁止在本文件之外再抄一份键名字面量 —— 冻结清单的权威源只有本文件这一处，抄第二份就会出现两个真相。
7. **相对路径**：所有 API 与资源地址只用相对路径，`base` 由页面给、不写死 origin（同一份代码要能在任意 host 与反代前缀下跑）。
8. **bid-only 时序不许被「统一」掉**：重播的 `pendingReplay` 轮询（次数与间隔固定）、重播锁、claiming 倒计时、三段 deadline 的分支形状（`bidding → bidDeadline`、`claiming → claimDeadline`、`guessing → guessDeadline`；单排只认 `guessing`）都是刻意不对称的。形状变了要改本节并说明理由，不许直接把断言删掉。
9. **不承载 Node 语义**：不 import `server/**`、`js/room/**`、任何 `node:*`；这里的代码在浏览器里直接跑，没有构建、没有转译。
10. **播放定时器不许跨段共享**：「到点再播」的定时器句柄属于**段落**，不属于播放器。谁还欠一个「到点开播」的唯一真相是 `pendingStarts`（`js/player.js:919`），清空只走 `clearPendingStarts()`（`:920`，停播 / 每段 `playSegment` 入口 / 段收尾各一处调用点）；`p.nextStartTimer`（`:112`）只是「最新一份」的可观测镜像，**不许把它当共享槽位读写**；每段自己那份句柄只住在闭包里（`:903` 声明、`:904-909` 注销、`:968` 登记）。`seq` 是第二道保险：`playSegment` 入口签发（`:864`）、定时器回调里校验（`:965`），**必须留着**。新增任何要 arm 定时器的路径，既要在 `pendingStarts` 里登记、也要走同一个 `seq` 判据。**可执行判据**：`grep -rn 'p\.startTimer' js` 输出为空（0 行）；`grep -n 'pendingStarts' js/player.js` 能看到「声明 / 清空 / 登记」三类语句；任何会在未来某刻开播的 `setTimeout` 必须先 `pendingStarts.add`。（行号实测于 `3a54c30` 树）
11. **副歌暂停是显式状态、按歌生效**：暂停不是 `audio.paused` 的镜像，而是页面自己的状态 —— 标志本体 `chorusPaused` 在 `js/room-page/boot.mjs:301` / `:609`（经 `hooks.isChorusPaused` / `setChorusPaused` 读写，`js/room-page/chorus.mjs:38-39` 只是包装），「按在哪一首上」记在 `pausedSongId`（`js/room-page/chorus.mjs:47`）。判据只有一个 `pauseHolds(songId)`（`:58`）：标志为假 → 不成立；`pausedSongId` 与当前歌号不等 → **换歌即作废**；剩下还要求仍在副歌（结算画面属于副歌时同算）。所有会出声的路径先过它：`playChorusForRoom()` 开头（`:129`）、`playSegmentAt` 之前（`:172`）、看门狗 `ensureChorusLoop()`（`:185` 定义、`:188` 查原始标志），外加播放器侧闸门 `setPlayGate(() => !pauseHolds())`（`:86` 装、`js/player.js:917` 判）—— 闸门关着时这一段**留着但不出声**，用户按「继续」就从原处接着走。**恢复路径唯一**：`toggleChorusPause()` 在 `isPaused()` 为真时 `clearPaused()` + `audio.play()`（`:228`），别处不许清标志。换歌后的清理是**懒清**：新一首的 `playChorusForRoom()` 见 `isPaused()` 仍真、而 `pauseHolds()` 已因换歌为假 → `clearPaused()`（`:131`）后照常开播。**「换歌即作废」是刻意的口径**（不取「暂停跨歌保持」）：按钮文案是「暂停副歌」、宾语就是这一首的副歌，跨歌保持会让下一首副歌无声开播而状态行还写「正在播放」，也会让用户在没主动停过的歌上看到「继续」。同一首内换段（`js/room-page/song.mjs:173` 的 `resumeSegment`）不查暂停、猜歌阶段闸门也是开的 ⇒ **暂停只按住副歌那一段**。只作用本机，不上报服务端。「换歌复位」与「同首换段不受影响」两条断言待补（BL-48）。（行号实测于 `3a54c30` 树）
12. **相位变了就别按旧计划走**（ADR-0012）：猜歌阶段武装的定时器（到点切段、切段前重试）只属于猜歌阶段 —— 快照的相位不再是 `guessing` 时立刻撤掉（`clearLocalSegmentSwitch()` / `clearSegmentRetry()`）。**副歌片段那一趟不撤**：那是同一首歌的副歌，提前进副歌时正好用得上（ADR-0010 的取法是「下一段取完就取」，它早就在路上了）。撤不掉的那一下（回调已经排进队列）由**到点自查**兜住：回调里先读页面手上的快照，**确知**相位已经不是猜歌（或歌号已经变了）就不切 —— 「确知」是刻意的：页面手上的状态还没更新（快照在路上）时照旧切，那时候相位确实还是猜歌。**相位变了之后不许再动这一题的播放**：播放 key 是按相位分的（猜歌段 `songId|seg|segAt` vs 副歌 `songId|chorus`），切过去一次就把副歌那一轮冲掉 ⇒ 正在放的副歌被打断（歌名变「？？？」、封面被清），「进入下一首」时又因为 key 对不上而重装一次（片段与封面各多取一次）。**封面地址只有一个造法**（`js/room-page/cover-url.mjs` 的 `coverUrl()`）：揭底那处与副歌装歌那处必须逐字相同 —— 封面归播放器管（`player.setCover()`，见「共享播放器与音频」那条），地址没变它就不再请求，地址差一个字就等于把同一首歌的封面再取一次。
13. **猜歌时长只送名字，时长一个都不许写死在客户端**（ADR-0023）：客户端建房时只送**档位名**（`tempo`：`short` | `mid` | `long`；练习房送 `practice: true`），**不送题长 / 段长**：时长是服务端的表（`js/room-protocol.mjs` 的 `SOLO_TEMPOS`），两端各留一份口径就会漂（服务端一改，客户端还在按 60 秒算）。下拉里的秒数**也从那张表填出来**（`boot.mjs` 的 `fillTempoOptions`），不在 HTML 里抄一份。**练习模式不是档位**，是一个独立标记（`room.practice`）—— `mode` 那一维只管队伍。**客户端里的时长数字只许从快照来**（顶栏倒计时封顶 = `guessDeadline − guessStartAt`，`js/room-page/page.mjs`；展示文案里的秒数取 `roundMs`）—— 这一条本来就不变量（见「建房、加入与第一页」），换档位只是把题长从 60 秒换成 45 / 30 秒，**客户端一行都不用改**。

14. **猜歌输入历史只在本机、只在这一首这一轮**：猜歌输入框里的 ↑ / ↓ 翻出**这次猜歌**提交过的猜测（`js/room-page/guess-history.mjs`：纯状态机，不碰 DOM，所以能不起浏览器就测）。**只在本机内存里** —— 不上报服务端、不进快照（服务端压根不存猜测）、刷新页面即清（`sessionStorage` 只存房间 / 身份 / 队伍 / 凭据，见「建房、加入与第一页」）。**只记服务端收下的那条**（`arena.mjs` 的 `submitGuess()` 里 `r.ok` 之后才 `record()`）—— 被拒的那条还留在输入框里，用不着找回。**作用域 = `歌号|轮号`**：`dom.mjs` 的 `focusGuessInput()` 在清掉输入框的那一次把作用域键返回出来，`arena.mjs` 拿它 `reset()` ⇒ 换歌或换轮就清，同一首同一轮里的 3 **段**之间保留。**键的分工**：↑ 往回退（更旧），↓ **只在翻历史时接管**（平时留给原生 —— macOS 上 ↓ 是「光标到行尾」，编辑长歌名全靠它）；带修饰键的 ↑↓ 与中文输入法组字中的 ↑↓ 一律不接管；一条历史都没有时 ↑ 也不接管。**翻走时改过的字留在那一格**（翻出来就地改错别字是主要用法），开始翻之前输入框里那行字（草稿）能翻回来。判据见 `test/room-page-guess-history.test.mjs`。
15. **练习模式的引导不挡页面**（ADR-0019）：引导是**浮在页面上的一小块**（`.guidecard`，`position:fixed`），**不压暗整页、不做全屏遮罩** —— 用户照着就能点，页面照常能用（练习房开局那几秒本来就有倒计时遮罩挡着鼠标，再叠一层更闷）。**被指的按钮用描边标出来**（`.guide-hl`），不把它挪走、不替它画。**引导的时长数字只从快照来**（`roundMs` / `segmentMs` / `soloDur`）—— 与不变量 13 同一条纪律，客户端不写死「30 秒 / 10 秒 / 3 秒」。**引导只在练习房出现**（`s.practice`），普通单排房连顶栏那颗「?」都没有；引导**只在单排页装配**（`boot.mjs` 的 `bootSolo`），共享模块里一个 `mode` 判断都不加。**「看过没」放 localStorage**（`storage.mjs` 的 `LS_GUIDE_SEEN`）：本机一个标记，没走完就关掉也算看过。

16. **键位只有一份**（ADR-0020）：键与动作的对应关系只写在 `js/hotkeys.mjs` 的键位表里（分「单机页」「房间页」两组，单排与拍卖的键位一样、合一组）：键盘处理器查它（`isHotkey(e, 'room.giveUp')`），按钮提示查它（徽章上写什么看它）⇒ **提示上写的键一定按得动**。新增键位 = 改表 + 改处理器；**不许在提示文案里另写一份键位**，也不许在 README 里当唯一出处。**改键位的行为要逐字保留**（分支顺序、修饰键手感、`e.repeat` 的处理）—— 这条最容易在重构时改坏。**`Alt` 系键位是唯一的例外**：焦点在输入框里也照样响应（`room.toggleChat` / `room.toggleScore`）—— 这两条是「收放面板」，面板里就有输入框；照别的键那样「输入框里不管」，想收面板的时候正好在打字就收不了。代价（Windows 上 Alt+字母本来能打出字母，这里被吃掉）与三个前提写在「页面 DOM · 聊天框与分数榜的收起规则」那节。

17. **房间页的系统媒体控制只在副歌阶段有反应**（ADR-0021）：房间页跟单机页共用 `js/player.js`，也就共用播放器那一套 `mediaSession` 动作（暂停 → `stopPlayback()`、下一首 → `nextSong()`）；那套搬进房间页全错位（暂停会把正在响的副歌收掉、下一首会去碰房间里没有的 `els.next`）⇒ **房间页往播放器里递一套自己的**（`player.setMediaActions(table)`，不递就是单机页那套 —— 单机页那套的「暂停」后来由 ADR-0025 改成真暂停）。递的那套语义：
    - **只有副歌阶段（`phase === 'chorus'`）有反应**：别的相位（猜歌 / 结算 / 大厅）按了**不响** —— 音频照放、不弹提示、不改任何状态。
    - **暂停 / 继续 = 页面上那颗「暂停副歌」按钮的同一个显式状态**（`chorusPaused` + `pausedSongId`，见「不变量 11」）：两边走同一个 `resumeChorus()` / `pauseChorus()`，恢复只有这一条路（不变量 11 说恢复路径唯一，这里再加一条：**恢复也只有这一条路**）。从暂停处接着放，只作用本机，不上报服务端。
    - **停止 = 暂停**（同一个状态，还能恢复）；**上一首不提供**（房间里没有「上一首」）。
    - **下一首 = 房间里那颗「进入下一首」，只做「准备」这一个方向**（发 `{"ready": true}`）：已经准备好了 ⇒ 当没按；**这一首还没加载完（`iLoaded === false`）也照样发**（ADR-0017：那颗按钮早就不被加载状态锁住了 —— 中途加入的人没参与这一首，不该被卡、也不卡别人；服务端只等「这一首里的人」；锁屏上的键跟按钮同一份口径，不许这边能点那边发不出去）。**不做成开关** —— 锁屏上误按「收回准备」很难察觉（没有页面上那种文字提示），而误按「准备」是幂等的、没有副作用。判据与页面上那颗按钮**共用一份**（`js/room-page/ready-action.mjs` 的 `readyInfo()`），不许两处各判各的。
    - **「播放 / 暂停 / 停止」任何相位都注册**（不注册的话浏览器会接管那个键的默认动作，可能把正在响的音频停掉）；**「下一首」那个键只在副歌阶段装**（别的相位它不该出现 ⇒ 相位变了要重装动作表）。
    - 锁屏上按「继续」若被浏览器的自动播放策略拦下（各家对「算不算用户手势」的处理不一样），**状态行说明一句**，别让人以为已经放上了。

18. **主题只有两份 token，实物色不跟主题走**（ADR-0024）：浅色 = 白天（暖阳金黄）、深色 = 夜晚（暖黑 + 琥珀），**两套各自成立**，不是同一个界面调个亮度。CSS 里写两份 `:root`（浅）+ `:root[data-theme="dark"]`（深），**两边的 token 名字必须一一对应**（少一枚 ⇒ 深色下会露出默认色 ⇒ `test/theme.test.mjs` 扫两份表的名字）；**不用 `@media (prefers-color-scheme)`** —— 那样深色的值得写两遍。**黑胶、唱臂、默认封面是实物，不跟主题走**（改了两套就成了两个产品）。切换只有三态（跟随系统 / 始终浅色 / 始终深色），记在本机 `localStorage['gts.theme']`，首帧由 `<head>` 里那段内联脚本定下来（写在样式解析之前，不闪）。**切主题只许改颜色**：版式（间距、字号、圆角、网格）一个字不动；**不加主题之外的设置项**，也**不加主题快捷键**。

## 报错（纠错，ADR-0022）

客人发现「这首歌的歌名 / 歌手 / 年份不对」时能报一笔；曲库主人（单机模式）看到这些报告并改正。报告本身**不进房间状态**（`js/room/SPEC.md` 不变量 14），走独立路由 `POST /api/corrections`（契约在 `server/SPEC.md`「纠错面」）。

- **两颗图标钮在歌名容器右上角**：房间页（`solo.html` / `bid.html`）的 `.mid-info` 右上角并排两颗无边框图标小按钮 —— **「暂停副歌」**（从副歌面板搬过来的，位置换了、快捷键 Ctrl+Shift+空格 不变、暂停语义见不变量 11）与**「报错」**。容器要 `position:relative`（`.mid-info` 补上），否则绝对定位会跑到别处。
- **报错钮只在副歌阶段出现**：`arena.mjs` 的 `renderArena()` 里 `els.btnCorrection.hidden = s.phase !== 'chorus'`（与 `panelChorus` 同一口径）—— 猜歌阶段不揭底（不变量 1），那时候没有歌名可报。
- **弹窗**：顶部显示当前**歌名 · 歌手 · 年份**当上下文（同一格式，缺的那段不显示，空的也不留间隔号）；下面是三个**纵向**复选框（歌名不对 / 演唱者不对 / 年份不对），**勾上哪一项，那一项下面才出现一个输入框**写具体说明（可空）。一项都没勾就提交 ⇒ 窗内提示「至少选一项」，不发请求。提交成功 ⇒ 关窗 + 提示条「报上去了，等曲库主人处理」；服务端只在**副歌阶段 + 还是这一首**时收（校验细节在 `server/SPEC.md`）。房间里会多一行日志「某某 报了一条纠错（N 项）」（**不带歌名** —— 那还是剧透）。**时长不算一项**：时长是播放器的口径（这一段播多久），不是歌曲的元数据。
- **弹窗组件是共享的**（`js/corrections.mjs` 的 `createCorrectionDialog`）：房间页与单机页用同一个（`createCorrectionList` 是单机页那一侧的列表 + 处理表单）。模块顶层零副作用，DOM 在工厂里造。
- **单机页那一侧**：歌名容器（`.songinfo`）右上角一颗「报错」钮（没曲库位置时不可点 —— 报错得知道是哪首歌）；WebDAV 面板里一颗「查看纠错列表」按钮（没连曲库时置灰）⇒ 表格（歌名 / 演唱者 / 哪几项不对 / 说明 / 来源 / 处理）⇒ 「处理」弹出歌曲信息表单（值从 `<文件名>.json` 读；每个输入框**下面**小字显示该项的纠错说明）⇒ **三颗钮**：**「忽略」**（排在行首，跟右边分开 —— 作废这条报告，**不改值**、这歌照样能被重新刮削）、**「取消」**（先不管它，它还在列表里）、**「保存」**（改值写回侧车）⇒ 保存后只改三个字段（歌名 / 演唱者 / 年份）、其余原样写回侧车（`by:'manual'`），这行从待处理列表消失。**保存之后**：这歌进「主人纠过」名单（以后不再被重新刮削）、**曲库里那份侧车抄进本机缓存**（本机缓存里改之前的旧值被换掉 —— 页面显示的歌名就是从这份缓存来的，不换的话看着像「没改成功」；只删缓存不够，下一轮读缓存时旧值还会兜底）、**正在放的就是这歌时屏幕上的歌名 / 歌手立刻换成新的**（只重读信息，不动音频）。
- **处理窗的初值不能冲掉用户填的**：初值（歌名 / 演唱者 / 年份）是从曲库**异步**读来的（NAS 上一次读几百毫秒）⇒ 用户很可能已经动手改了 ⇒ 初值**只填用户还没动过的格子**（每个输入框记一个 `touched` 标记），保存时再等初值到齐（`await ready`）—— 用户敲的字不会被冲，没填的格子也不会空着存回去。
- **侧车不进浏览器缓存**（`server/dav-proxy.mjs` 的 DAV 代理 + `js/dav.js` 的 `fetchMeta`）：侧车是**会变的元数据**，缓存一天就等于一天都看不到新值 ⇒ 代理对 `.json` 发 `no-store`、客户端发 `cache: 'no-store'`；音频 / 封面照旧缓存一天（媒体流要靠它省 NAS 流量）。

## 歌单（ADR-0049）

在线建房页与单机页共用服务端歌单面（契约在 `server/SPEC.md`「歌单面」）：系统歌单只读（歌手「xxx 的歌」、十年档「1980 年代的歌」），自定义歌单由人建、可搜索曲库加歌；只有创建者（浏览器级 `guess-the-song.client-id`）能改名/移出歌曲/删除，其他人只读；创建者丢设备时在管理弹窗输入服务端管理口令强制删除。共享 UI 工厂放 `js/playlists.mjs`（模块顶层零副作用）：**歌单选择下拉 + 管理弹窗**，页面只负责接线与拿曲库会话。扫描元数据没完成时显示「正在整理歌单…」，下拉暂用已有歌单；完成后刷新。

- **建房页（`solo.html` / `bid.html`）**：卡片里加「歌单」下拉（`#playlistSelect`，默认「全部歌曲」，系统/自定义分组显示，记住上次选择存 localStorage `guess-the-song.playlist`（`{key: libraryKey, id: playlistId}`），失效或换了曲库就回退全部歌曲）与「管理歌单」钮（`#btnPlaylistManage`）。进入建房页时用 `POST /api/playlists/connect`（有环境 DAV 走环境；没配环境时等页面 DAV 表单有地址/账号再连，连不上就禁用歌单控件并提示）拿会话，随后 `GET /api/playlists` 并轮询到扫描完成。`POST /api/room` 的 body 多一个 `playlistId`（选了歌单才带，非空字符串；不带/空串 = 全部歌曲）；服务端返回 400「这个歌单里没有能播的歌」/「歌单不存在」时原样显示在错误行。大厅里 `#songCountView` 总是追加 ` · 歌单「名」（N 首）`：`state.playlistName` 非空用歌单名，空（全部歌曲）显示「全部歌曲」，N 取 `state.playlistCount`（本局抽歌池歌数；全部歌曲 = 曲库歌数），建房后不可改。歌单切换发生在建房之前，不影响房间内状态。
- **单机页（`index.html`）**：在 WebDAV 曲库面板旁加同样的「歌单」下拉与「管理歌单」钮（共用 `js/playlists.mjs` 的弹窗；用页面自己的 DAV 会话 `x-dav-sid`）。**Jamendo 音源下整个歌单控件隐藏**（Jamendo 不支持歌单），切回 WebDAV 再显示并刷新。选中的歌单限制**普通随机播放**与**猜歌模式**：候选池 = 歌单成员 ∩ 当前曲库；每轮在池内洗牌，抽完再洗牌；成员为空/全失效时显示错误并停止换歌，不悄悄退回全库。歌单只在切歌时生效，不影响正在播放的这一首（当前这首不在歌单里也不打断）。记住上次选择（同一个 localStorage 键），歌单被删/库变了就回退「全部歌曲」。
- **管理弹窗**：列出系统/自定义歌单；系统歌单只读（没有改名/删除/加歌按钮）；自定义歌单显示创建者标记；创建者能改名、删除、搜索曲库（按歌名或歌手的归一化子串，最多 200 条）并添加/移出歌曲；非创建者只读。失效成员标「已不在曲库」且可移出。创建者丢设备时（服务端配了 `PLAYLIST_ADMIN_KEY` 时）非创建者看到的弹窗里有危险色的「强制删除」图标入口，要求输入服务端管理口令；「我创建的」歌单只显示普通删除（不用管理口令）；删除歌单与移出歌曲都要先弹确认；歌单相关的文字按钮都用图标（文字放 `aria-label`/提示），下拉与左侧列表分组顺序一致，为自定义 → 年代 → 歌手；「我创建的」歌单在详情标题旁也有危险色删除图标（同样要确认、不需管理口令），只提交给服务端校验，不在页面/日志回显。
- **库键与刷新**：不同曲库（不同 DAV 地址）的歌单互不可见；页面记录 `libraryKey`，连接换库就重新拉取并校验上次选择是否还属于这个库。

## 单机页（`index.html`）行为契约

`index.html` 不加载本模块、不连房；它由内联 module 脚本直接 import `js/player.js` / `js/dav.js` / `js/scrape.js` / `js/sfx.js` 等共享件。它的可见行为是产品需求的一部分，谁改这些共享件都要对照本节。曲库连接仍然用页面里填的地址与账号（`POST /dav/session` 走 `createSession(cfg, { env: false })`，没填地址直接报错），但**地址和用户名可以从服务器环境变量预填**（`GET /dav/config`；**密码永远不预填、密码不出服务端**；本机填过的优先，只填空着的格子）。

- **两个音源，默认 WebDAV**：页面手动切换（设置面板跟着当前音源走；还没配过时提示去设置里填地址与账号）。Jamendo 返回整曲音频与封面（需 Client ID，注册 `devportal.jamendo.com`）；WebDAV 递归扫描成曲库、随机抽文件播，可读内嵌标签，缺标签时按「歌手 + 歌名」到 iTunes 搜一次并写回曲库。**配好之后先整库刮削一遍**（并发 4，唱片上直接显示「正在获取歌曲信息… i/N」，不盖黑色遮罩、唱片照常可见，刮完之前页面不开放操作），刮过的库记在本机（`guess-the-song.dav.scraped` = 曲库地址 + 首数），下次打开直接进歌。**重新扫描判断「刮过没有」只看曲库里有没有 `<文件名>.json`**（与本机缓存无关）——有就直接跳过，一个联网请求都不发。
- **唱机式展示**：黑胶盘面，封面作为唱片中心标签 —— **唱片外径固定，黑胶环留 15%，封面直径占 70%**；**中心不打孔**；**整张唱片没有高光**：中心的径向高光（`.label::after`）与黑胶带那道 118° 斜向亮面（`.sheen`）**全局去掉**（分不分有没有封面一样 —— 有封面时也只是平铺一张图）；**没有封面时中心只留哑光黑**（`.label.no-cover` 底色 `#100e0c`）。播放时盘面旋转、唱针随**歌曲进度**从外圈向内推进，停止时停转。
- **系统媒体控制**：把当前歌声的封面 / 歌名 / 歌手挂到 `navigator.mediaSession`（锁屏封面与进度跟随、锁屏上一首 / 下一首 / 播放暂停可用）；**锁屏上的「暂停」＝页面上那颗按钮的暂停**（可恢复、从原处接着放），「停止」才是收掉这一段（ADR-0025）；**猜歌模式下换成默认唱片封面、标题「未知歌曲」**，不剧透；跨域封面先转 blob 再挂（iOS 才显示），**同源封面不转** —— 转 blob 只是把同一张图再取一遍。
- **年代与时长徽章**：年代以 `2000-2010` 区间形式由发行年份推出；年代标签右边紧跟时长标签（`1:35`，整首长度），读不到时长写「时长未知」。`syncDurBadge(s)` 取 `s.songDuration || player.song.total`，250ms 跟一次；换歌时只在服务端还不知道歌长时才抹成「—」。
- **四个开关与指示条同步**：显示 / 隐藏歌曲信息、随机起始时间、猜歌模式、普通播放随机，任意组合切换后**没在播时时间轴上的播放指示条必须落在当前播放区间开头**（`segStartSec()` 给区间起点，`syncHeadToSeg()` 在各开关处理器末尾调用）；正在播时以音频真实位置为准。
- **播放模式按钮**：右上角一排无边框图标按钮 `.modebtns`，顺序固定 **👁 显示/隐藏信息 → 🎲 随机起始时间 → ❓ 猜歌模式 → 🔀 普通播放随机**；前两个是猜歌模式的子选项、按钮小一号（`.iconbtn.sm`）、普通播放随机开启时藏起来（`body.shuffle .iconbtn.sm{display:none}`）、不在猜歌模式时半透明（`body:not(.guessmode) .iconbtn.sm{opacity:.4}`）；**说明文字一律放按钮提示**（自建的提示框，见「按钮提示与键位表」那节；不用原生 `title`）。
- **猜歌模式**（默认关）：打开后默认藏起歌曲信息（适合一整晚放给一桌人猜）；**与「普通播放随机」互斥**；状态存 localStorage `guess-the-song.guess-auto`。
  - **显示 / 隐藏歌曲信息**默认开：曲名 / 歌手 / 专辑被**静态**灰块挡住（不做骨架屏闪烁），唱片中心封面也藏（只留音符图标）；**年代保留可见**（是提示、不是剧透）；**藏起来时信息区固定占一行高度**，不随歌名长短跳动；**开着猜歌模式时每次换歌都自动重新藏起来**（`loadSong()` 里 `if (guessModeOn) setHideInfo(true)`）；状态存 `guess-the-song.guess`。生效的隐藏状态 = `guessModeOn && hideInfoOn`（`applyGuessVisibility()` 统一算）。
  - **随机起始时间**默认关：每次换歌起点落在 `[3 秒, 总长 − 30 秒]` 的随机时间（歌太短放不下退回 0）；状态存 `guess-the-song.random-start`。
- **起点输入（单框）**：点一下进入编辑，显示 4 位数字（第一次 `0000`，否则上次的 `0123`）并**全选**，敲数字即覆盖；前两位分钟、后两位秒（`0123` = 1 分 23 秒）；**回车或点框外确认**，不足 4 位前面补 0（填 `23` → `00:23`）；确认后显示 `01:23`，再点一下继续编辑；**上限是这首歌的总时长**，超了自动夹回。
- **时长输入**：单个秒数框，上限「总时长 − 起点」；回车或失焦确认，超上限自动夹回；确认后时间轴高亮跟着变（可播放区间 = 起点 + 时长）。
- **播放副歌**（播放键后面的按钮）：点一下跳到这首歌副歌起点、时长设 45 秒并开播；算不了（跨域音源 / 解码失败 / 太短）退回全曲 70% 并在状态行说明；结果按歌曲缓存（`guess-the-song.chorus.<hash(rel)>`，带 `CHORUS_V` 与 `total`，长度变了就重算）。**取歌时就静默算好**（`loadSong()` 拿到歌立刻 `prefetchChorus()`，失败不打扰，`chorusJobs` 保证同一首只算一次），点按钮时命中缓存直接开播（命中时不再置「正在找副歌…」、也不再下载 / 解码）。**改过的时长要还原**：点副歌把时长写成 45 秒，换歌时还原成这一首第一次点副歌之前的值（`p.chorusPrevDur` + `restorePreChorusDuration()`，`loadSong()` / `setExternalSong()` 两条换歌路径都调），还原后再按新歌长度夹一遍；同一首歌里反复点不覆盖「原来的值」。
- **歌曲时间轴**：刻度是**整首歌总时长**（不是本次播放时长）；本次播放区间高亮、播放头随进度移动、下方标出起点 / 终点 / 全曲。
- **时间轴 ↔ 起点框双向联动**：时间轴上点一下或按住拖动 → 起点跟着变、输入框同步（悬停有时间气泡）；拖动时指示条（白条）跟着指针走、唱针挪到对应圈，**拖动过程中不被播放进度回调拉回旧位置**（松手才真跳）；输入框改数字 → 高亮区间与白条一起跟到新起点；正在播时动时间轴或改起点 → 播放位置一起挪，本次时长不够自动缩短。实现口径：`timeupdate` 每秒约 4 次，拖动中（`tlDragging`）不清 `tlHeadOverride`；抬手发起 seek 时记 `tlSeekTarget`，seek 到位（`seeked` 或 `currentTime` 接近目标）前指示条一直停在目标位置，之后才交还给音频时钟。
- **限时播放**：点播放从指定秒开始，时长走满自动停止。**播放键是三态的**（ADR-0025）：没在放 `▶`（播放）/ 在放 `❚❚`（暂停）/ 暂停着 `▶`（继续）—— 图标、`aria-label` 与提示文案由同一张表驱动（`js/player.js` 的 `PLAY_FACE`）。**暂停是显式状态、暂停的那几秒不算进这一段的时长**：暂停时播放头停在原处，再点一次从原处接着放；这一段还剩多少秒按**播放头**算，不是按墙钟。**不再单保留「停掉这一段」**：想从头再听，把时间轴的播放头拖回段首（或改「起始时间」）再点播放。
- **普通播放随机**（默认关）：整曲连着放 —— 起点固定 0、时长 = 整首，「起始时间」与「播放时长」两个框变灰锁住（布局不变；`setBusy()` 里也要写成 `on || shuffleOn`，否则刮削结束会把锁解开）、时间轴整曲高亮；一首放完自动抽下一首接着播；「播放副歌」禁用；正在播时点「下一首」直接接着播；**仍可拖时间轴定位**（拖动只移动指示条，抬手才 `audio.currentTime = 秒数`）；**随机播放时自动展示歌曲信息**（关掉随机后回到原来的隐藏偏好）；状态存 `guess-the-song.shuffle`；与猜歌模式互斥。
- **上一首 / 下一首**：播放键左边「⏮ 上一首」（回到刚才那首，历史记在 `playHistory`，没有上一首时置灰），右边「⏭ 下一首」；「♪ 播放副歌」在最右。随机不放回，整池抽完才重洗。
- **快捷键**：`空格` = 播放 / 暂停 / 继续（跟那颗按钮同一个三态，ADR-0025），`Ctrl + ←` = 上一首，`Ctrl + →` = 下一首，`V` = 显示 / 隐藏歌曲信息；焦点在输入框里时不生效；鼠标点完按钮会 `blur()`（键盘触发的点击 `detail=0` 不受影响），所以随手按空格就是播放 / 暂停。**键位查 `js/hotkeys.mjs` 那张表**（ADR-0020）—— 按钮提示上的键位徽章与这里认的键同源。
- **浏览器标签页标题**：平时「曲名 · 歌手」；隐藏信息时换回「歌er特熟」，不剧透。**favicon** 用内联 SVG data URI，不额外加图片文件。
- **越界容错**：起点超过总时长自动夹回；时长上限是「总时长 − 起点」。**自动停止后播放头停在结束位置（未复位到起点）—— 现行行为。**
- **手机可用**：窄屏（≤760px）单列（唱片在上、信息在下），横屏（高 ≤520px）唱片压到 46vh 以内；控件够大（播放键 60px），不出横向滚动；触摸设备去掉 hover 位移；输入框字号 ≥16px（iOS 聚焦不放大页面）。

## 共享播放器与音频（`js/player.js` / `js/room-audio.js`）

本模块不拥有这两个文件（见「职责与边界」），但页面与它们的行为契约写在这里；改它们要同时核对两个房间页与单机页。

- **开播前先把位置钉死**：`playSegment()` 设完 `audio.currentTime = at` 后，若 `audio.seeking` 为真就等 `seeked`（1.5 秒兜底），`readyState < 1` 时先等 `loadedmetadata`（4 秒兜底）；墙钟兜底定时器从真正开播时才算。否则浏览器可能先从旧位置开播（听起来像「每次点播放都往后漂一秒」）。
- **停止判定按音频自身时钟**：轮询 `currentTime` 是否到达「起点 + 时长」，不用墙钟（seek 与缓冲会让墙钟提前走完）；墙钟只留一个 `+3s` 的兜底定时器，且**每次出声前按播放头重算剩余**（`armWallClock()`：`(这一段还剩多少秒) × 1000 + 3000`）—— 暂停时播放头不动 ⇒ 暂停的那几秒天然不算进这一段的时长（ADR-0025）。
- **循环片段的文案**：`doPlay()` 里 `const looping = !!(p.seg && p.seg.repeat)`，循环时状态行写「放完自动重来」、否则「到时自动停止」。
- **副歌检测算法**：整首 `fetch` → `AudioContext.decodeAudioData` 解码（WebDAV 同源可拿字节；Jamendo 这类跨域拉不到就走兜底）→ 每 0.25 秒一格 RMS 包络 + 2 秒滑动平均 → 找全曲最响点 → 用全曲能量 90 分位当「副歌响度」→ **从最响点往回走**（能量 ≥ 副歌响度 × 75% 视为还在副歌里，最多往回 30 秒，遇到明显安静处即起点）→ 再往前留 1.5 秒 → 得到副歌**起头**那一段（不是硬切在最响处）；起点夹住保证能播满 45 秒。解码失败 / 太短退回全曲 70% 并说明。
- **同一份字节只有一个 blob**：`blobUrls`（`fetchSrc → blob URL`）+ `blobFor()`；`releaseBlob(keep)` 只撤销别的，**`keep` 既认键也认地址**（只认地址会把刚预取好的也撤销掉 → `GET blob:… net::ERR_FILE_NOT_FOUND` +「音频加载失败」）。`setExternalSong()` 换歌前先 `stopPlayback()` 再 `audio.removeAttribute('src')` + `audio.load()`，把播放器从上一首的 blob 上摘下来，之后才允许撤销。
- **片段字节只回源一次**：同一个片段地址（`?t=&d=`）的字节在 `blobUrls` 里只有一份；预取过的那份直接复用（`hasClipBytes()` / `rememberClipBytes()`），不再发第二次请求。**ADR-0046：这里没有「整首」那一份字节** —— 房间页的音频一律是「歌里的某一段」，整首一个字节都不下。
- **年代 / 歌手 / 专辑那几个徽章是「装歌时」写的**：播放器 `setExternalSong(song, …)` 装歌的那一刻就把 `els.era` / `els.artist` 写上（`js/player.js`）⇒ **装进去的那个 `song` 对象必须带着年代 / 歌手 / 专辑**，缺了就是当场写错。片段路径原本只带 `year: 0` ⇒ 换段重装播放器那一刻年代被抹成「年代未知」，要等 250ms 那一拍的 `syncEraBadge` 才补回来（线上实测闪 100~190ms）。猜歌阶段房间页把曲名 / 歌手 / 专辑用灰条挡住（`body.guess`），**只有年代露着**（年代是提示、不是剧透）⇒ 那一闪是看得见的。快照里服务端已知的年代（`songYear`）要跟着片段进播放器；副歌那一段同样要带年代与专辑（揭底后灰条撤掉，副歌片段装上时信息露着）。
- **倒计时里一次装好**（`preloadRoomSong()`）：装音频**取片段**（`?t=&d=`；「有副歌缓存就边下边听」在慢网下只缓冲开头，开播跳到随机起点又要重新发 `/audio`，几十秒没声音而 60 秒计时已经跑掉一半）→ `POST /loaded`（ADR-0036：字节真到手才算「加载好」），全在倒计时（单排 `starting` / 拍卖 `starting` 与 `bidding`）里做完，猜歌阶段不再有网络请求。**ADR-0046：不再 `POST /duration`**（歌长由服务端自己等出来，客户端不上报），**也不再 `prefetchChorus()`**（副歌起点只认 `?info=1` 的 `chorusAt`，客户端不拉整首去算）。**封面例外：倒计时与猜歌阶段完全不取**（`setExternalSong({ art: '' })`，唱机显示通用盘标），只有 `reveal`（`chorus` / `done` / `debug`）以后才向播放器要这一首的封面（`player.setCover(coverUrl(s.id, s.songId))` ⇒ `/api/room/<id>/cover?song=…`）。
- **倒计时没数完不许切 `guessing`**：`tick()` 里 `countdownOver = now >= (room.countdownUntil || 0)`，两个条件都满足才 `beginSoloGuessing()`；早切会让这些请求在开发者工具里挂上「猜歌阶段」标签。
- **客户端不上报歌长**（ADR-0046）：`/duration` 这个动作没有了 —— 歌长由服务端自己拿（info 缓存 → ffprobe → 后台等精确值，见 `server/SPEC.md`「服务端自己拿歌长」）。页面的时长徽章只读快照里的 `songDuration`。
- **封面归播放器管（`player.setCover(url)`）**：`.label img` 默认 `visibility:hidden`（只有 `setCover()` 真的把那张图换上去、并加上了 `.shown` 才画出来），父元素 `.label` 的 `no-cover` 管哑光黑底 —— **这两件都由播放器管，页面不直接写 `els.art`**（揭底那处改成 `player.setCover(coverUrl(...))`，换歌那处改成 `player.setCover('')`）。**图还在路上时中心保持哑光黑**（`setCover()` 先撤 `.shown`、挂上 `.no-cover`，`onload` 到了才翻过来）—— 早一步翻样式，看到的就是「看着有封面、其实中心空着」。**取不到封面也保持哑光黑**（`onerror`），不留半个空封面。
- **同一张封面只请求一次**：`setCover()` 认地址（`p.coverUrl`），地址没变就什么都不做；`playChorusForRoom()` 发现这一首已经在播放器里（`player.song.fetchSrc === src`）就不再 `setExternalSong()` 重装一遍。**副歌装歌时带的封面地址必须与揭底那处逐字相同**（`js/room-page/cover-url.mjs` 的 `coverUrl()` 是唯一造地址的地方）—— 装副歌那一刻就把封面带上（以前是 `art: ''` ⇒ 封面被清掉、揭底那一刻再挂上 ⇒ 同一首歌的封面被取两次，「点进入下一首后封面又转一圈」就是这么来的）。**锁屏（mediaSession）不为同源封面再发一次请求**：同源的直接挂那个地址，跨域的才转 blob（转出来的 blob 地址记在 `p.artObjectUrl` 上，换歌时撤销）。
- **时长上限要等长度读出来**：`syncDuration()` 在 `p.song.total` 还是 0（音频在缓冲）时不把时长压成 1 秒；状态行在 `audio.play()` 之前就写好，缓冲期间也看得到「正在播放 … → …」。
- **系统媒体控制的动作可以由页面递进来**（`player.setMediaActions(table)`）：**不递就是单机页那套**（播放 / 暂停 / 停止 / 上一首 / 下一首；其中「暂停」按 ADR-0025 走真暂停 —— 从原处接着放，「停止」才是收掉这一段）；递了用递的，**表里哪一项是 `null` 那个键就不装**（`setActionHandler(name, null)` ⇒ UA 就不显示它）。房间页递的那套语义见「不变量 17」。`bind()` 之前递也行（`setMediaActions` 自己就装，装完 `bind()` 再装一遍同样的）。
- **副歌暂停/继续**：`toggleChorusPause()` = `audio.pause()` / `audio.play()` + **显式状态**（`pausedSongId` 记「按在哪一首上」，标志本体经 hooks 读写；判据、闸门与换歌去留见「不变量 11」）。**按显式状态判、不看 `audio.paused`**（循环换段那一瞬音频正好是暂停的，拿它反推会把「继续」显示错）；暂停期间不再循环（`repeat` 谓词带 `!isPaused()`），`js/player.js` 的 `finish()` 也不把这一段收掉（`audio.paused && !seg.full && currentTime < start + len - 0.02` 直接 return，继续后照旧循环）。**换歌即作废**：下一首的副歌照常开播、按钮复位成「暂停」。只作用本机。
- **副歌音量压 20%**：`syncChorusVolume(s)` 在 250ms 的 `startTick` 里把 `audio.volume` 设成 `0.5`（`chorus` 或结算后）/ 其它阶段 `1`。
- **起始时间输入共用一套逻辑**：`attachStartInput` 同时给单机页起始时间与拍卖页选起点用。
- **播放用 `HTMLAudioElement`**：`currentTime` 定位起点、计时器到点 `pause()`；不依赖 Web Audio；**音频源不加 `crossorigin="anonymous"`**（Jamendo 与 NAS 都未确认发 ACAO，加上会让加载直接失败）。

以下几条是切片层（`?info=1` + `&t=&d=`）的接口不变量，两个房间页共用：

- **片段模式下 `audio.duration` 只代表「这一段」**：`<audio>` 指的是片段 URL（`?t=&d=`；字节已经在手边时指的是这个片段的 Blob URL，见「播放器接口」P1 的例外），`audio.duration` 是**片段**的长，不是整首；**整首多长看 `song.total`**（服务端 `?info=1` 给的 `total`）。播放器不许把 `audio.duration` 写进 `song.playable` / `song.total`（`js/player.js` `setExternalSong()` 的片段分支）。
- **副歌段的播放区间 = `[chorusAt, chorusAt + CHORUS_LEN)`**（`CHORUS_LEN` = 45 秒，见 `js/chorus-core.js`）：片段的 `t` 可以更早（`pre-roll` 只是**片段窗口的前置余量，不属于播放区间**），但 `from` 一律取 `chorusAt`（副歌本体起点），不是片段窗口起点 `win.t`。
- **`songPos = audio.currentTime + mediaBase` 是唯一的「现在唱到第几秒」换算点**：别处不许把 `audio.currentTime` 直接当歌内位置（片段模式下那是**段内**位置，差一个 `mediaBase`）。歌内秒数 → 段内秒数用播放器的 `mediaTime()`（片段模式下它自己减 `mediaBase`，**调用方不许再减一次**，也不许再加一次）。
- **`<audio>` 上有 `data-clip-base` 即片段模式**：属性**存在** = 片段模式（值 = 这一段自己的歌内起点）。**ADR-0046 之后没有整首模式了** ⇒ 这个属性永远存在（别的模块仍按它判模式）。
- **片段模式下 `probe()` 不许等网络**：这一首有多长**立刻**返回（`?info=1` 的 `total`，或快照里的 `songDuration`）；切片信息在后台问（`?info=1`），问到了**只留在页面自己手里**（ADR-0046：不再报时长、也不报副歌起点 —— 那两条上报链都没了），不新开路由，也不把开播卡在一次网络往返上。
- **副歌起点只认 `?info=1`**（ADR-0046：客户端**不得**为算副歌起点去拉整首 —— 那是「同一首歌整首请求数 = 0」的红线）：服务端算出来的 `chorusAt` 就是答案（缓存在 clip 目录里）；客户端**不把它报回房间**（ADR-0040 的上报链已删，`/chorus` 这个动作没有了）；切片信息**还在飞**（还没问回来）时也不猜，先不给起点；**问过、没问到**是另一态，走下面那条。
- **`?info=1` 问过、没问到（unknown）是本局的第三态**：切片信息有三种形状 —— **问到了**（`{total,chorusAt}`）、**问过、没问到**（unknown，`{failed:true,why}`）、**还没问**。**ADR-0046：没有第三种「服务端说切不了」** —— 服务端硬依赖 ffmpeg（缺它起不来），所以「这一首能不能切」根本不是一件事，响应体里也没有 `clip` 字段了。`?info=1` 失败或超时之后这一首**本局按 unknown 处理**（`js/room-page/song.mjs` 的 `clipUnknown` 表，`clipUnknownFor` 读它）：**不重问**（同一首 `?info=1` 至多一次；**本局**不重问、**下一局 / 换房再问** —— 裁决与理由见 `server/SPEC.md` 的 BL-63 条：前台重问等于让服务端重跑整首分析（`ANALYZE_TIMEOUT_MS = 180000`），那是干等；换房时 `h.getRoomId()` 变了 ⇒ `syncClipRoom()` 把 `clipPlans` / `clipUnknown` 两张表清空 ⇒ 换房后的歌一定会重新问）；**不猜**切片信息（仍按**片段**装 ⇒「整首请求数 = 0」的红线不破；切不出来就是**这一轮不出声**，没有整首可退）；**副歌不等 20 秒**（`waitChorusAt` 已删，ADR-0046：没有人会再报 `chorusAt`）—— unknown 那一态**或**「问到了但副歌起点是空的」那一态（`chorusAt` 为 `null`，即 `?info=1` **分析失败**那一首，服务端回 200 `{total:null,chorusAt:null}`），这两种情形下副歌都**从歌内 0 秒起播**：`js/room-page/chorus.mjs` 的 `playChorusForRoom()` 取 `?t=0&d=45` 现放一段（**不重装整首**）；这一首一共 2 个片段（猜歌段 + 这个 0 秒段）⇒ 没破 G2 的秒数上限（猜歌段数 × 单段秒数 + 副歌秒数）；**起点听服务端的**（`probe()`：先用快照里的 `songDuration` —— 服务端已经知道的那一个，秒 —— 拿不到才退 0）：**这个值到不了随机起点** —— 随机起点是**服务端**算的（`js/room/flow.mjs` 的 `randomStartSec(room.songDuration)`），页面侧从不调 `randomStartSec`；它真正的用处是 `load()` 把同一个值填进播放器的 `total`（`knownTotal`），让越界守卫在 unknown 态判得住起点。**`6a69842` 的提交信息里「切片信息 unknown 时让起点不再恒 0」那句作废**（提交信息改不了，只能在这里声明它作废）—— 它描述的机制不存在：`probe()` 退 0 的那个 0 到不了随机起点。
- **不新增 `window.__solo` / `window.__bid` 键**：键清单是冻结的（见「不变量 5 / 6」）；片段模式的状态从 `<audio>` 的 `data-clip-base` 与播放器的 `clip` / `mediaBase` 读，不新开调试口子。

## 页面 DOM、布局与可达性

- **三个页面按顺序走**（创建房间 → 大厅 → 游戏，不是弹窗），切换靠 `hidden` 属性；`.lobby[hidden]` / `.mcols[hidden]` / `.mhead[hidden]` / `.gate[hidden]` / `.createbtn[hidden]` 都要显式写 `display:none` —— **`display:grid` / `display:flex` / `display:block` 会盖掉 `hidden` 属性**。**这条是通则**：凡是页面拿 `hidden` 属性切换的元素，作者样式表都得给它配一条 `[hidden]{display:none}` 守卫 —— 浏览器默认那句 `[hidden]{display:none}` 会被任何一条更具体的 `display` 规则盖掉（GTS-42：`.createbtn{display:block}` 盖掉了「练习模式」那颗 ⇒ `hidden` 明明是 true，屏幕上那颗还在）。**守卫得比 base 规则更具体**（`.createbtn[hidden]` 两段 vs `.createbtn` 一段）⇒ 写在 base 规则前后都一样。`test/room-page-hidden-guard.test.mjs` 把「谁被 `hidden` 切换」从 JS 里读出来，跟样式表自动对一遍 ⇒ 以后新增元素忘了写守卫，红的是那个测试（不开浏览器：假 DOM 看不见 `display`，只有真浏览器算出来的 computed style 才算数 —— 那是 GTS-42 的浏览器回路干的事，不进仓库）。创建房间页必须是 `.mwrap` 的第一个子元素（放外面会被 `body` 的 flex 排到右边）。
- **大厅卡片里的东西从上到下**：玩家名单（单排页写「玩家们」，拍卖页是红蓝两队）→ 一局几首歌 + 歌单名/歌数（`#songCountView`）→ 「准备」那颗钮（`.lobby-actions`，上边一条分隔线）→ **「已准备 N/M 人…」那行字（`#readyLine`）** → 错误行（`#lobbyErr`）。**那行（几首歌 + 歌单）是 `<p>`**：样式里**不写 margin**（`<p>` 自带的那份段落间距就是我们要的，写 `margin:0` 等于把它压扁了）。**那行「已准备 N/M 人」是个 `<span>`，住在 `.lobby-actions` 里面、紧跟在「准备」钮**右边**（宽度按内容来，间距由那个格子的 gap 管；拍卖页的「换到另一队」排在它后面）—— **那行字不做成条**：它就是准备钮底下的一句话（GTS-9 追加）。**建房卡片里**：副标题（`#gateSub`）→ **那行房间设定（`#gateInfo`，紧跟在副标题下面）** → 名字框 → …；房间不存在时 `#gateInfo` **一个字都不写**（提示在下面那块错误行里，写两遍是噪音）。
- **游戏页只展示唱机与竞拍**（左右队伍栏去掉）；**唱机在面板正上方居中，宽窄屏一个排法**，`.stage` 大小写死为 `width:clamp(150px, min(300px, 100vh - 592px), 300px); max-width:72vw`（1200×900 这类窗口下面板正好一屏放下）。**单机页（`index.html`）保持原样不动**：`.deck` 是 `min(960px,100%)` 两列 grid（`minmax(260px,1fr) minmax(300px,1.05fr)`），`.stage` 仍是 `width:100%; aspect-ratio:1/1` —— 用户明确说过单机页的唱片位置不需要改。
- **聊天与活动记录**在右下角悬浮半透明面板（`.floatpanel`）里，右上角「收起 / 展开」，收起后变成「聊天」小圆钮（FAB）；窄屏默认收起；面板浮在上面，**中间内容不给它让宽度**（`#arena` 与顶栏同宽）。全房间共用一个发言输入框。
- **左下角分数榜**：样式与聊天框同源，`bottom:calc(48px + env(safe-area-inset-bottom))` 让开下面那颗按钮；收起与展开是同一颗圆按钮、同一个位置（与右下角开关左右对称），按 `playerScores` 名次排、自己那行高亮，大厅里隐藏。**每一行前面挂一个在线标记**（小圆点 `.tagon`，跟大厅成员列表同一套口径：绿 = 在线、灰 = 离线）；**已经离场的人**（他不在房间里了，但分还在这一局里，ADR-0032）名字后面挂一个「已离场」标签（`.sb-tag`），他那一行**没有座位 id** ⇒ 不会被当成「我」高亮。结算页每队的个人排名**按「这一行属于哪支队」分**（不按现在在房里的成员名单分）—— 否则离场的人在他的队里就看不见了。
- **顶栏三栏、阶段标签无边框**：`grid-template-columns:1fr auto 1fr`，左右栏宽度不同也不把中间标签带偏；`.phase` 只留文字色（拍卖金、猜歌绿、副歌粉）；状态类必须带 `ph-` 前缀（否则 `lobby` 撞上大厅卡片的 `.lobby`）；`.countdown:empty{display:none}` 让空倒计时不占位。顶栏 = 我方 vs 对方（队名 + 比分），没有房间号与复制链接，手机上保持一行。
- **顶栏倒计时按服务端时钟走，相位一换就清空**：`#countdown` 里那个数是「服务端那一轮还剩多久」—— deadline 是服务端给的（`guessDeadline` / `bidDeadline` / `claimDeadline`，见不变量 8），减的必须是**服务端时刻**（`clockSkewOf(s)` 换算，见 P9），拿本机时间直接减就差一个两端时差（线上实测 2026-12-03：客户端时钟慢 3 秒 ⇒ 服务端已经到点收摊，顶栏还写着 00:03，看着就像「倒计时没归 0 就跳到副歌页面了」）。**倒计时有「本轮总长」的封顶**（`min(本轮总长, 剩余)`）⇒ 两端时差在**前半程被封顶盖住**、看不出错，只有本轮末尾（剩余 < 时差）才露馅 —— 判据要挑那一头取样（见 `test/room-page-countdown.test.mjs`）。**相位换了（猜歌提前结束进副歌：过半的人放弃 / 全员答对）那一格当场清空**（`applyState` 里 `deadlineOf(s)` 为 0 就清），不等 250ms 那一拍 —— 中间那四分之一秒挂着旧数字，又是一次「没归 0 就跳走了」。`.countdown:empty{display:none}` 让清空后不占位。
- **人数只算在线的人**（ADR-0033）：页面上凡是「多少人」的口径 —— **放弃的分母**（单排 = 在线 ∧ 还没猜出答案的人；拍卖 = 本队在线的人）、**进入下一首的 n/m**（m = 在线的人数，n = 在线且点了的人数）、**大厅的「已准备 n/m 人」**（分子分母同口径）—— **都只算在线的人**（`members.mjs` 的 `onlineOnly()` / `onlineMembers()` 守着这条口径，不许在别处另写一遍 `filter(m => m.online !== false)`）。**与服务端同一套**（服务端那两道判据本来就只数在线的人：`js/room/actions-ready.mjs`）—— 页面写「放弃（0/3）」、服务端按 2 个人算，就是这个毛病。**已离场的人不在任何人数里**（他不在成员名单里，ADR-0032），但榜上仍有他那一行。快照里的 `playerCount` 是**座位数**（含掉线的），**不许拿它当人数分母**。
- **猜歌条布局**：`.guessform` 是一整个 grid，`grid-template-columns:auto minmax(0,1fr) auto auto`，四格位置**显式写 `grid-column/grid-row`** —— 重播在第 1 列、输入框第 2 列、「猜」第 3 列、「放弃」第 4 列，`.guess-note`（「现在猜对得 N 分」）落在第 2 列第 2 行居中；靠自动排列的话重播按钮 `[hidden]` 时输入框会顶到第 1 列、小字就不在输入框下面了。**单排重播是 ①②③ 三颗图标钮**：`#btnReplay` 是容器（`.replaybtns`），里面的 `#btnReplay1/2/3`（`data-seg=0/1/2`）分别重放第 1 / 2 / 3 段原本的起点（`snapshot.segmentStarts`），图标是重播箭头中间叠一个数字（`.replaynum`）；第 N 段开始放过之后才露出第 N 颗（`replaySegs = segmentIndex + 1`，当前段也算），每颗都只在本机播、不通知服务器。拍卖页仍是单颗 `#btnReplay`（全房同步）。`.guess-note` 的 `line-height: 2.8`；进入 `guessing` 时 `focusGuessInput(s)` 聚焦（离开时 blur，`lastGuessKey` 记「这一轮已聚焦过」，不每 250ms 抢焦点）；按钮取 `$('#guessForm .guessbtn')`（`#guessForm button` 会先选到重播）。
- **猜歌条的分数与分档表**（ADR-0014）：`.guess-note`（`#guessTitle`）里的「现在猜对得 N 分」的 N **由服务端算**（快照字段 `nowPoints`），页面不重算（两份公式会漂；而且手上的快照可能十几秒前的那份，自己算算出来的档位常常是错的）。N 后面跟一个 ⓘ：**分档表只靠悬停展开**（原生 `title` 属性：「0–10 秒 6 分 · 10–20 秒 5 分 · …」），**点它不展开**（点开会把猜歌条那一行占掉，而大多数时候没人要看；悬浮提示不占地方）。分档表的内容由 `js/score-ladder.mjs` 的 `ladderText()` 生成 —— 与服务端算分用的是同一份定义。**练习模式没有分档表**（不计分 ⇒ `nowPoints` 恒为 0 ⇒ 猜歌条写「猜对了就能听答案」，ADR-0015）。
- **窄屏底部条**：`@media (max-width:760px)` 里 `.bottombar{ padding:8px 0 calc(8px + env(safe-area-inset-bottom)) }`、`.bottombar > .panel{ width:100%; border-radius:14px 14px 0 0; border-left/right/bottom:0 }` —— 面板与底部条同宽同起点；宽屏不受影响、面板仍居中。**提示条位置** `syncToastBottom()` 按底部条当前高度设 `bottom = barH + 18px`，用 `ResizeObserver` 监听 `.bottombar` + `window resize`（只在弹出那一刻量一次不够：副歌底部条十几像素、猜歌页一百多，中间只隔 3 秒）。
- **唱机的居中基准是「唱片圆」不是 `.platter` 盒子**：`.platter` 与 `.label` 同心，`left/top` 都取 `(100% − 78%) / 2 = 11%`，盘心 = 封面心 = `.stage` 的心；唱臂一并 +11%（`left:58% → 69%`）。
- **唱臂是整块 SVG**：`#tonearm` 里一块 `viewBox="0 0 120 190"` 的 SVG（轴心 `arm-hub*`、S 形管 `path.arm-tube`、末端 `g.arm-head` 圆头胶囊），靠 CSS 变量旋转（`transform: rotate(var(--arm-angle, 6.7deg)); transform-origin:55% 24.2%`）。角度由 `js/player.js` 的三个常量决定：`ARM_REST = 6.7`、`ARM_START = 10.1`、`ARM_END = 20.9`，`setArm(progress)` 线性插值、`setArmRest()` 换歌时调用。**这几个数是量出来的不是拍的**：用 CDP 逐档设 `--arm-angle`、读 `.arm-head` 远端相对盘心的半径，对准「外圈 → 封面外沿」（每次改 `.label` inset 都要重量；15% 这档是 `rest 115.9 / start 107.4 / end 79.9`，盘半径 113.1、封面半径 79.2）。
- **封面与唱片的刷新 / 切歌**：`.label img` 默认 `visibility:hidden` + `.shown`（`.shown` 由 `player.setCover()` 在图到了之后才加上）；`index.html` 的 `<body>` 开头有一小段内联脚本，在首帧之前按 localStorage 把 `guess` 类贴到 `body` 上（猜歌模式刷新也不露封面）；换歌时 `resetPlatter()` 重启 `.platter` 的旋转动画（`animation:none` → 强制回流 → 清空），唱片角度回 0°。
- **滚动条做细**：页面与聊天窗口统一 `::-webkit-scrollbar` 8px / 聊天 6px + `scrollbar-width:thin`。**滑块是暗的**（`rgba(120,105,90,.55)`）—— 原来是半透明白（`rgba(255,255,255,.14)`），它贴在视口右缘，远看像一条白边。**CSS 字体简写别用 `font:…inherit`**（非法写法整条被丢弃）→ `font-family/font-weight/font-size/line-height` 分开写。
- **宽屏（≥901px）房间页「一屏」**：整页不滚（`body.online{ height:100vh; overflow:hidden; }`），内容区 `.mwrap` 自己滚（`height:100%; overflow-y:auto; padding-bottom:132px;`）—— 一次解决两件事：视口右缘不再有滚动条（那条白边），以及内容底部被固定底栏压掉一截（900px 高的窗口压掉 62px；132px 的下边距 = 底栏 116px + 16px 余量，滚到底时内容离底栏还有 40px）。**窄屏不变**（还是整页滚，手机上习惯了）。浮层（结算 / 聊天 / 分数榜 / 引导）都是 `position:fixed`，不受影响。
- **响应式**：`body` 用 `align-items:flex-start` + `.deck{margin:auto}`，内容比屏幕高时从顶部开始滚；断点 760px（单列）、380px（小屏字号）、`max-height:520px` 横屏压小唱片；`env(safe-area-inset-*)` 避让刘海；`touch-action:manipulation` 去点击延迟；`@media (hover:none)` 去 hover 位移。
- **确认后锁定**：选起点提交后，**播放起始时间与播放时长不允许修改，进度条的播放指示条不允许拖动**。
- **聊天框与分数榜的收起规则**：`< 900px` 进房间两块都从收起开始（`enterRoom()` 里显式收，不靠初始值）；展开后点面板外面就关掉，**宽度真的从宽屏掉进窄屏（跨过 900px）时 `resize` 也收**；宽屏常驻侧栏、点了不收；两块在同一屏上只能开一块。拍卖页 `applyState` 必须调用 `renderScoreBoard(s)`（曾经漏掉，分数榜一直是空的）。
  - **「变窄」只看宽度跨没跨过 900px**（`resize` 里记着上一次的宽度，只认「宽 → 窄」这一跳）：安卓上点输入框会弹软键盘 ⇒ 浏览器发一次 `resize`（视口**高度**变了，宽度一般没变；iOS 弹键盘根本不发 `resize`，所以只有安卓复现），输入框字号要是小了安卓聚焦还会把整页放大（窄屏里宽度也跟着变）—— 这些 `resize` 都不是变窄，**照着收就会把玩家刚点开的聊天框收回去**（输入框失焦 ⇒ 软键盘关 ⇒ 面板缩回，一点就打不了字，GTS-23）。
  - **正在打字的块不收**：收面板会把里面的输入框从布局里拿走 ⇒ 失焦、丢半句话、软键盘跟着关（`focusInside()` 判定）。
  - **两块面板也能用键盘开合**（GTS-15）：`Alt+T` 开 / 收聊天框，`Alt+S` 开 / 收分数榜（键位查 `js/hotkeys.mjs` 的表，ADR-0020）。**认物理键位**（`e.code`）—— macOS 上 Option+T 打出来是「≈」、Option+S 是「ß」，按字符认不出来。**焦点在输入框里也照样响应**（这两条键唯一的不同，详见不变量 16）。三个前提：**还没进房不响应**（面板不在，别管）、**结算浮层盖着不响应**（先让玩家表态，面板的事往后放）、**分数榜不存在（大厅里没有、练习模式不计分）时 Alt+S 不响应**（没有的东西开不了；Alt+T 不受影响）。按住不放只认第一次（`e.repeat`）。**展开聊天框就把焦点放进聊天输入框**：`Alt+T` 打开时是这样，**点那颗圆钮（「聊天」）打开时也是这样**（可以直接打字、回车就发）—— 主动点开就是想说话，顺手聚焦省一次点击。收起时不碰焦点（正在打的字不该被拽走）。点右下角那条提示展开的不聚焦（那是「看一眼」，弹软键盘会挡住刚展开的聊天记录）。
- **手机上的输入框字号 ≥16px**（聊天框与猜歌框）：小于 16px 时安卓聚焦会放大整页 —— 页面一变宽就发 `resize`，宽窄规则再被误触发一次。
- **倒计时遮罩只数倒计时**（ADR-0038）：`#countVeil` 只在**三处**出现 —— 开赛前那 3 秒（`countdownUntil`）、换下一首前那 3 秒（`nextSongAt`），以及**正在开局**那不到一秒（`startingUp`，ADR-0047）。前两处数字 `Math.min(3, Math.max(1, Math.ceil(left / 1000)))`（最多数到 3，服务端那条晚到不会先闪 4），文案分别是「大家都准备好了，比赛开始」与「即将进入下一首」，两处都带「取消准备」当出口（`cancel: true`）。**第三处是「正在开局…」**：点「准备」之后服务端把开局放后台跑（曲库在验、歌在抽），这层遮罩告诉人「在开局了」而不是页面卡了；**它没有数字**（`.countnum:empty` 不占位，标题才居中）、**不带「取消准备」**（那窗口里收回准备已被服务端拒了）。**它不是加载遮罩**：加载遮罩等的是**音频**（可能很久、还要挡猜歌条），这一层等的是**自己刚点的那个「准备」**（≤1 秒），数完 3 秒的开场倒计时紧接着就来。**「正在加载中…」那一支整个删掉了**：以前有五处判据（`prePlay` / `prePlaySoft` / `s.awaitingLoad` / `nextWaited && !isNextReady(s)` / 猜歌阶段的 `audioNotReady`），现在一个都不留 —— **任何时候都不弹加载遮罩**（猜歌阶段是 ADR-0002 定的，这一轮把它扩到所有阶段）。加载没到位时改用状态行写一句（如「音频还在加载…（照常猜）」），不挡猜歌条、不挡鼠标。服务端该等人齐还是等人齐（ADR-0017 / ADR-0018）—— 那是服务端的事；页面不拿遮罩把「还在等别人」演成「卡住了」，也不拿它挡着拍卖的「出价」按钮。
- **结算排名标记**：结算排名的每一行带着玩家 id；`snapshot.rematch.votes[id] === 'again'` 时在名字后面挂一个「✓ 再来一局」小标记，随快照实时变化。
- **结算浮层与表态窗口**（ADR-0035）：结算浮层 `#settleVeil` 里有两颗按钮 —— 「再来一局」（参加下一局）与「离开房间」（自己退出这个房间）—— **倒计时写在「离开房间」按钮上**（「离开房间（N 秒）」，认快照的 `rematchDeadline`，每 250ms 算一次，认服务端时钟），**不另起一行字**（GTS-9 追加：用户要求并到按钮上）。回到大厅后**还要再点一次「准备」才起跑**（结算阶段那一次「准备」的意思是「我要参加下一局」）⇒ 大厅里的准备键**在结算阶段对本局玩家可按**（`rematch.myVote === 'again'`），没表态的人按不了（键上写着「等其他人表态」）；**回大厅以后就是普通大厅那套话**：键还是「准备」，那行字还是「已准备 N/M 人，大家都点「准备」就开始」，**不另写**「你选了「再来一局」…」那一套（GTS-9 追加），大厅里也不写倒计时。**服务端说「你被移出房间了」时**（SSE 的 `event: left`，`reason` = `moved` / `timeout`）⇒ 清身份、回建房页、给一句原因说明（「这一局重新开始了，你被移出了房间」/「30 秒没选，已自动离开房间」）。**这跟「身份失效」不是一回事**（`credentialLost()` 得先让着 `leftHandled`，别把「被移出」说成「身份失效」）。**服务层（`js/room-page/net.mjs`）认得这个事件，但房间页（`js/room-page/page.mjs`）装配服务层时必须把页面自己的 `onLeft` 递下去** —— 漏了这一条，被移出的人只丢了身份，还杵在结算页上不知道发生了什么（GTS-9）。 **页面跟着相位走**（ADR-0043）：服务端把「复位」和「开播」做在**同一个请求**里（`js/room/actions-play.mjs` 的 `ready`）⇒ 客户端**只收到**一份 `phase='starting'` 的快照，中间那份 `lobby` **从来没有被推送过** ⇒ 「回大厅」这个标记不能靠「看到大厅」来清 ⇒ 只要房间已经不在结算里了（相位是 `lobby` / `starting` / `bidding` / `claiming` / `guessing`），那个标记就清掉（`js/room-page/page.mjs` 的 `FRESH_ROUND_PHASES`）；结算里的相位（`chorus` / `done`）不清 —— 还在等别人表态，页面继续停在大厅。
- **引导卡片压在开局遮罩上面**：`.guidecard` 的 z-index 70 > `#countVeil` 的 60 —— 练习房开局那几秒遮罩挡着页面（`background:rgba(12,10,9,.82)`，还挡鼠标），引导却必须看得见、点得动（遮罩只挡自己那一层，不挡 z-index 更高的卡片）。
- **主题钮在三个页面各有一颗**（ADR-0024）：单机页（`index.html`）在 `.topbar` 右侧那排 `.iconbtn` 里（`#btnTheme`）；房间页（`solo.html` / `bid.html`）在顶栏 `.mhead` 右侧（`#btnTheme`），**建房那层另有一颗**（`#btnThemeGate`，`.gate-card` 右上角绝对定位）—— 房间还没建时顶栏是 `hidden`，只放顶栏那颗的话建房页（用户第一屏）就没法切主题。两颗都带 `data-theme-toggle` 属性，`js/theme.mjs` 用 `document.querySelectorAll('[data-theme-toggle]')` 一次性收进来（以后再加钮不用改 JS）。**主题钮平时跟复制钮一模一样**（中性灰的字、不留底色，悬停才亮一下）—— 一排灰钮里它不再自己跳出来（GTS-9 追加）。**主题钮不写原生 `title`**（会跟自建提示叠成两层，见不变量 16 那节），提示走 `js/tips.mjs` 的文案表 + `aria-label`。
- **引导的 DOM（ADR-0019）**：`#guideCard`（分步引导的卡片）、`#guideDot`（目标还没出现时卡片收成的颗小点）、`#guideHelp`（顶栏「?」打开的完整说明卡）三块，都在 `solo.html` 里；`hidden` 属性对它们**无效**（`.guidecard` / `.guidedot` / `.guidehelp` 都带 `display:flex` 一类）⇒ 每条都要显式写 `[hidden]{display:none}`（同本节第一条的规矩）。顶栏那颗「?」（`#btnGuideHelp`，class `.iconbtn`）也一样：`.iconbtn` 写了 `display:inline-flex` ⇒ 必须有 `.iconbtn[hidden]{display:none}`，否则它在**非练习房**里也露着（`.iconbtn` 是公用类，别只给 `.guideq` 打补丁）。卡片**贴着被指的按钮放**（下方放不下就放上方，越界夹回屏幕内），纯文字那一步落在顶栏下方居中（`.guidecard.center`）。描边用 `outline`（`.guide-hl`）而不是 `border` —— 加 `border` 会把按钮撑大、挤动旁边的布局。

- **页脚一行（ADR-0027）**：三个页面底部各有一行页脚（`.pagefoot`），右端是版本号（`#appVer` / `#roomVer`，class `.verchip`）—— 点开是全部版本的更新记录（弹层外壳借 `.corr` 那一套，内容用 `.rel-*`）；版本号右边是一颗 **GitHub 图标钮**（`#verGh`，class `.vergh`，图标是官方 mark，地址在 `js/changelog.mjs` 的 `REPO_URL`）。**版本号由 `js/release-ui.mjs` 按 `js/version.mjs` 填，HTML 里留的是空的 `v—`**（`test/gts45-release.test.mjs` 会查这件事）。单机页的页脚在 `.deck` 里（`grid-column:1/-1` 占满一整行），房间页的在 `.mwrap` 内容流末尾 —— **不在固定层里**：`.bottombar` / `.floatpanel` / `.scoreboard` 都是 `position:fixed`，页脚放在它们外面才能跟着内容滚（宽屏下 `.mwrap` 自己滚，页脚在滚到底才看见）。**房间页不弹更新提示**（正在做的事不打断），只在版本号右上角挂一颗小 ✨（`#roomVerBadge`，class `.verbadge`，绝对定位在 `.verwrap` 里、**贴着版本号的字**而不是按钮的边缘，靠 `hidden` 属性切换 ⇒ 必须配 `.verbadge[hidden]{display:none}`；**纯装饰 —— 不点它、也不给它挂提示**，要看更新记录就点版本号那颗钮）；单机页换过版本之后的第一次进页面自动弹一次。**「看过了哪个版本」记在 `localStorage['gts.seen-version']`**（三页共用一个键，跟主题一个道理）。

## 按钮提示与键位表（`js/tips.mjs` / `js/hotkeys.mjs`；ADR-0020）

- **按钮提示**：鼠标停在按钮上（或用键盘聚焦它）**0.3 秒**后弹一条小字 —— **一句话说明** + 一个**可选的键位徽章**。默认弹在按钮**上方**（上方空间不够就翻到下方），左右居中、贴屏幕边时靠内对齐；**窄屏（≤760px）与触屏（`hover:none`）不显示**（这是「电脑端」的功能，那点地方留给按钮本身）；**禁用**的按钮不弹（浏览器本来就不派发 hover）。
- **说明只有一份**：`js/tips.mjs` 的 `TIPS` 表按 **DOM id** 查（三个页面的按钮 id 不重名，一张表管全部；单排的 `btnReplay` 容器与 `btnReplay1/2/3` 在表里也各有文案）；运行时才知道的说明走 `setTip(el, text)`（准备按钮、放弃按钮、出价按钮、重播按钮、副歌暂停 / 继续）—— **传空串就回落成静态文案**，所以永远不会「没话说」。
- **键位只有一份**：`js/hotkeys.mjs` 的键位表（见不变量 16）。处理器查它、提示查它 ⇒ 提示不会写出「按了没反应」的键。
- **按钮上不再有原生 `title`**：三个页面的按钮（`<button>` 与 `<summary>`）一律不写 `title` —— 原生提示会跟自建提示叠成两层（自建的那层还慢半拍才出来）。**一处例外**：**`#guessTitle` 那张分档表**（`<p class=guess-note>`）按 ADR-0014 继续靠原生 `title` 悬停展开、点它不展开。**`#start` / `#dur` 两个输入框也不再写原生 `title`**（GTS-43）：它们的说明（一整句操作步骤）进 `TIPS` 表，由 `js/player.js` 的 `syncDuration()` 用 `setTip()` 运行时改 —— 原生 title 那一层在窄屏上会撑出屏幕。房间页那两个框是禁用的只读展示（禁用元素不弹提示）。
- **量提示框的宽度前先把位置归零**：`.tipbox` 是 `position:fixed` + `width:auto`（按内容收缩）⇒ 它能有多宽取决于**当前 `left`**（视口宽 − left）。量宽度时盒子还带着上一条提示留下的 `left` ⇒ 屏幕右侧那颗按钮的提示被挤成几行（GTS-43）。所以 `place()` 里先把 `left` 归零再量。
- **读屏读的是说明，不是徽章**：提示框是纯视觉的（`aria-hidden="true"`）；每颗按钮挂一份视觉隐藏的说明文字（`.tipdesc`，**不能 `display:none`** —— 那样就不在无障碍树里了）并用 `aria-describedby` 指过去；键位徽章不读。图标按钮的 `aria-label` 是 accessible name，**不要**再用 `aria-describedby` 重复它。
- **每颗按钮都得有 id、都在文案表里**：`solo.html` 与 `bid.html` 的 HTML 是两份手抄的副本（同一颗按钮两份标记），改 id 要改两遍；漏一颗就是那颗按钮永远不吭声，而这种漏在页面上看不出来（页面照样能用）⇒ 测试扫一遍三个页面的标记（`test/gts39-tips.test.mjs`）。
- **提示框用 `hidden` 属性藏，CSS 就要配 `[hidden]` 守卫**：`.tipbox` 写了 `display:flex`（说明与徽章并排）⇒ 会盖掉浏览器默认的 `[hidden]{display:none}` ⇒ 不写 `.tipbox[hidden]{display:none}` 的话，藏了属性它还杵在屏幕上（鼠标移开不消失）。这条跟 `.guidecard` / `.iconbtn` 那些是同一条纪律：**凡是带 `display` 的类，都得自己写一条 `[hidden]{display:none}`**。

## 提示条、音效与聊天噪声过滤

- **提示条只弹别人的**：`maybeToast()` 里自己发的消息（`last.chat.playerId === pid`）进聊天框但不弹横条；有人发话在右下角横向弹一条，点一下打开聊天窗，6 秒自动消失。猜对的绿条是**服务端日志的唯一来源**（房里的每个人读到 `cls === 'ok'` 都弹），猜错的红条弹给房里别人（日志带 `by`，猜的人自己跳过、由 `submitGuess()` 弹「「xxx」不对，再想想」，两边不重复）。**放弃弹琥珀警告条**（`cls === 'warn'`，`.toast.warn` `#f5cf92` + `rgba(214,166,90,.6)` 边框），收回放弃只记普通日志、不弹。**猜歌结果只写在聊天框和小横条里，没有整页遮罩。**
- **话里带歌名时，给写的人一句提示**（ADR-0026）：服务端在**聊天**与**猜歌**两条路上都会把人说的话**脱敏**（命中歌名的那一段换成方块，方块个数跟原文一样），并在**回应**里带一个 `masked` 标记 —— 页面据此给**写的人自己**弹一句「你这句话含歌名，已遮住」。**这句提示只有写的人看得到**（标记只在他自己的回应里）；聊天框里**所有人看到的都是同一份脱敏版**（包括写的人自己）。
- **操作反馈不写进聊天**：唱机播报（「正在播放 … 自动停止」「已播完」「已停止」「重播这一段」「已截断到可播区间」「正在取歌」「播放被浏览器拦截」「还在加载」「加载中」）由客户端 `PLAYBACK_NOISE` 正则过滤，聊天里只留「猜《歌名》」「出价 N 秒」这类人和房间的事。
- **音效（`js/sfx.js`）**：`createSfx()` 全部用 WebAudio 现合成（`tone({freq, at, dur, type, vol, sweep})`），`AudioContext` 懒建 + 首个 `pointerdown` / `keydown` / `touchstart` 时 `unlock()`，`master.gain = 3.0`，后面串一道 `DynamicsCompressor`（threshold −3dB、ratio 20）防爆音。事件：猜对 `ding()`（1046/1318/2093，**全房都响**，靠 `applyState()` 的 `playLogSfx(s)` 看新日志；第一次进房的历史日志用 `logCursorReady` 跳过）；猜错 `error()`（只有猜的人自己响）；准备 / 取消 `ready()` / `cancel()`；进出房 `join()` / `leave()`（跳过自己那条）；放弃 `giveUp()`（全房）；倒计时 3 / 2 / 1 各一声 `tick()`（880Hz，`countBeeped` 去重），**数到 0** 再响 `go()`（659.3 + 987.8 + 1318.5，`countZeroDone` 保证一轮一次）。服务端在 `case 'ready'` / `cancel-countdown` 写 `ready` / `cancel` 日志时带 `quiet` 的那条**不写进聊天框**（`renderChat()` 跳过 `it.quiet`），只用来触发音效；本机不再自己响，避免与广播重复。
- **副歌里的「暂停 / 继续」按钮**：`#panelChorus` 里 `#readyBtn` 旁边 `#btnChorusPause`（非副歌阶段 `hidden`），文案在「暂停」「继续」间切，250ms tick 里 `syncChorusPauseBtn()` 同步。快捷键 `Ctrl+Shift+空格` 在 `phase === 'chorus'` 时切暂停，其余阶段仍是「重播这一段」。
- **副歌里的「进入下一首」按钮永远可点**（ADR-0017）：`#readyBtn` **不再被「我这一首还没加载完」锁住**（不再有 `iLoaded === false` ⇒ 禁用 + 文字改成「加载中…」那一套）—— 中途加入的人本来就没参与这一首（副歌阶段客户端只预取**下一首**，不再预取当前这一首），他不该被写成「加载中…」，更不该因此点不了按钮。**服务端也只等「这一首里的人」**（报过这一首加载的人，见 `js/room/SPEC.md`「副歌只等『这一首里的人』」）⇒ 他点了不算、不点也不卡别人。副歌面板上**不再显示「K/M 人加载完」**（那一截是这一首的账，副歌里已经没意义了），只留「N/M 人已进入」。
- **空格 = 当前那颗「准备 / 进入下一首 / 取消准备」**：`document` 级 `keydown`，`e.code === 'Space'` 且不带修饰键、不是长按重复；`e.target` 是 `INPUT` / `TEXTAREA` / `SELECT` / `contentEditable` 时直接返回；按「倒计时遮罩 `#btnCancelReady` → 副歌 `#readyBtn` → 大厅 `#btnReady`」找第一颗**真的可见**（`!hidden && !disabled && getClientRects().length > 0`）的按钮，`preventDefault()` 后 `click()`。（键位查 `js/hotkeys.mjs` 的表，ADR-0020。）
- **`Ctrl+Shift+空格` 的重播**：两个猜歌页都在 `document` 上挂 `keydown`，`ctrlKey && shiftKey && (code === 'Space' || key === ' ')` 时 `preventDefault()` 并触发重播（按钮不可见 / 禁用时什么都不做）—— 单排点的是当前已露出的最后一颗 ①②③（重播最新那一段，只在本机播），拍卖点 `els.btnReplay` 照样走 `/replay`。结算页 `回车` / `空格` = 「再来一局」、`Ctrl+Q` = 「离开房间」；`Ctrl+Q` 在结算页之外（大厅、副歌）也是顶栏那颗「离开房间」—— **三个入口是同一个动作**（ADR-0035：旧文案「退出比赛」已改掉）。（这些键位查 `js/hotkeys.mjs` 的表，ADR-0020。）
- **`Alt+T` / `Alt+S` 收放面板**（GTS-15）：展开 / 收起聊天框、展开 / 收起分数榜 —— 行为与三个前提写在「页面 DOM · 聊天框与分数榜的收起规则」那节；与上面那些键唯一的不同是**焦点在输入框里也照样响应**（不变量 16）。
- **离开房间要先问一句**：三个入口（顶栏那颗「离开房间」、`Ctrl+Q`、结算页的「离开房间」）都弹浏览器原生的 `confirm`（不自建弹层），**问的是同一句「确定离开这个房间吗？」**（结算页那颗旧文案「确定退出比赛吗？」已改掉，ADR-0035）。**确认框排在「置灰按钮 + 停副歌播放」之前**：用户点「取消」时副歌还在播、按钮还能再点。`Ctrl+Q` 按住不放只认第一次（`e.repeat` 挡掉）；离开请求在途时，重复的离开直接忽略（「离开中」标志；请求失败时放开，还能再试一次）。
- **猜歌输入**：回车提交、提交后清空，结果写进聊天框一行 + 右下角同色横条（`pushLocalLine` + `showToast`）。提交被脱敏时另弹一句提示（见上面那条）。
- **「这一段没取到」只弹右下角横条**：本机在切段时没取到下一段的音频，就**跳过这一段**（不播这一段；这一题照常计时、照常能猜、答对照常计分），并用 `showToast(text, { els, tone })` 在右下角弹一条（`tone` 用 `warn`，6 秒自动消失，位置由 `syncToastBottom()` 贴住底部条；文案「这一段没取到，跳过了」，状态行同时写「第 N 段没取到，跳过了（照常猜）」）—— 不弹整页遮罩、不挡猜歌条。

## 建房、加入与第一页

- **进页先输名字**：第一页（创建房间页）填玩家名，存本机 localStorage（键名集中在 `js/room-page/storage.mjs`）；再次进入仍停在第一页，但默认填好上次的名字。**名字不能重**：服务端说了算（ADR-0029），撞名时页面原样显示服务端给的那句「「X」这个名字被占了，换一个吧」—— 客户端**不预检**房间里都有谁（它压根不知道），也不自己编文案。
- **刷新页面自动回房间**：已经在这个房间里的人刷新后自动回到原房间 —— 服务端按**玩家身份**（`clientId`，浏览器级随机号，存在 localStorage）认人，不再问名字、不重复入队，**也不改名**（名字是座位的属性）。同一个浏览器的**第二个标签页**进同一个房间 ⇒ 服务端 409「这个浏览器已经在房间里了」（ADR-0028）；页面把这句话显示在错误行上，人换个浏览器或让那个标签页关掉再来。
- **每个房间内的请求都带凭据**（ADR-0030）：进房时服务端发一张**凭据**（座位通行证），客户端存在 **sessionStorage**（每标签页一份，`storage.mjs` 的 `SS_SECRET`）—— 与「玩家身份」（localStorage、跨标签页共用）**不是一回事**：身份认「这个座位是谁」，凭据认「这条请求是不是本人发的」。之后**每一个房间内的请求都带上它**（HTTP 头 `x-player-secret`；SSE 握手走 `?secret=`，因为 EventSource 不能带自定义头）。**凭据存 sessionStorage 而不是 localStorage**：凭据要跟标签页走 —— 同一个浏览器的第二个标签页拿不到它（它压根进不来，被 409 挡在门外），也不会出现「两个标签页抢同一张通行证」。
  - **凭据作废 ⇒ 回建房页**：服务端说 401（凭据对不上）时，客户端清掉记住的房间与身份，回建房页并显示「**身份失效了，请重新进房间**」（页面上带 `?expired=1` 回来，第一页的错误行写着这句话）。**不给自动重新认领的后门** —— 失效了就重新进，不要偷偷把自己变回原来那个人。**座位被回收也是这条路**（ADR-0031）：断线超过 30 分钟，那张座位连名字一起被收回 ⇒ 手里那张凭据作废 ⇒ 401 ⇒ 回建房页重新进房（名字也重新取）。
  - **加房页那些「进房前」的请求不带凭据**（进房前还没拿到凭据；手里那张旧的不该把建房页也锁死）。
  - **接管房间时凭据换发**：旧标签页被接管后，它手里那张凭据立刻作废（它再发动作就是 401 ⇒ 回建房页）；这是「僵尸标签页」被治好的地方。
- **从房间链接进来**（`/solo?room=xxx` / `/bid?room=xxx`；`.html` 那种写法也仍然能开）：主按钮文案是「**加入房间**」而不是「建房并开始」；名字框上面只有一行「一局 N 首 · 猜歌时长 … · 片段时长 …」（`#gateInfo`，**排在副标题下面**），歌曲数输入框整块不显示 —— 这些设定只有建房的人能定。
- **建房卡片上的三个设定**（单排页，ADR-0023）：**一局几首歌**（数字）、**猜歌时长**（下拉：短 30 秒 / 中 45 秒 / 长 60 秒，默认中）、**片段时长**（下拉：短 1 秒 / 中 3 秒 / 长 5 秒，默认中）。后两个下拉在**加入页**与**大厅**里也各有一行只读说明（「一局 N 首 · 猜歌时长 长（60 秒）· 片段时长 中（每段 3 秒）」）—— 进别人的房之前得知道这局多长、每段多长。
- **地址一律不带 `.html`**（ADR-0013）：页面自己生成的跳转都是**相对**的无扩展名地址（`./solo` / `./bid`），单机页是 `/`；服务端认两种形态（`/solo` 与 `/solo.html` 逐字同体，见 `server/SPEC.md` 的「无扩展名试 `.html`」）⇒ 老的分享链接、书签照旧能开。**文件本身没改名**（磁盘上还是 `index.html` / `solo.html` / `bid.html`）—— 变的只是地址栏里长什么样。
- **「练习模式」按钮**（ADR-0015，单排页）：建房页上两颗按钮一排 —— 左边「**练习模式**」（小字「一个人 · 不限歌曲数」，时长不再写死在这行小字里：练习房用建房时选的那一档），右边「建房并开始」。点了它**直接建房并开赛**：一个人、不用点「准备」、不进大厅、没有首数上限、不计分不结算。**从房间链接进来时这颗按钮藏起来**（那颗房不是你的，练不了）—— 藏它靠 `.createbtn[hidden]{display:none}` 守卫：`hidden` 属性会被 `.createbtn{display:block}` 盖掉，光设属性没用（GTS-42）；「一局几首歌」在练习房里不算数（练习房没有首数上限），「**猜歌时长**」「**片段时长**」两个下拉**对练习房照常生效**（练习房也是一局）。练习房只能有一个人：别人拿链接进来会被服务端拒掉（「这是练习房，已经有人在练了」），对方留在建房页。
- **练习模式的首次引导**（ADR-0019，单排页）：第一次进练习房（**本机**没看过）时自动弹一个**分步引导** —— 点「下一步」一步步高亮真按钮：规则（纯文字）→ 猜歌框 → 重播 → 放弃 → 进入下一首 → 离开。**引导跟着相位走**：进房那一刻猜歌框与副歌面板都还没露出来 ⇒ 第一步是纯文字的规则步，后面几步**等目标真的出现**（第一题开始 / 副歌）才走到那步，没出现时卡片收成一颗小点（不挡页面），**相位往前走了一步就自动跟一步**（比如指着「放弃」时进了副歌 ⇒ 跟到「进入下一首」去；“离开”那颗不算 —— 它一直都在）。那颗小点**可以点开**：点开把卡片叫回来（不描边），「跳过 / 上一步 / 下一步」照常用。顶栏多一颗**「?」**（`#btnGuideHelp`）打开一张**完整说明卡**，卡上能「从头走一遍」重放分步引导。**规则里的时长一个都不写死**：题长 / 段长 / 段数 / 每段放多久全部从快照取（`roundMs` / `segmentMs` / `soloDur`）。**「看过没」记在 localStorage**（`storage.mjs` 的 `LS_GUIDE_SEEN`）：没走完就关掉也算看过，下次不再自动弹（想看用「?」）。普通单排房没有这套东西（连「?」都没有）。
- **选队按钮上写人数**：两个队伍按钮直接显示各队现有人数（如「加入红队（2）」）。
- **默认选谁**：建房时默认选中红队；从房间链接进来时默认选中人数少的那一队（一样多就红队，`autoPickSide`）。
- **先选队、再点按钮才进房**：点「加入红队 / 加入蓝队」只把那个按钮高亮，不 join（同一个 `joinBusy` 挡住重复提交）；只有点「加入房间」才真的进房 —— 早先是点队伍就直接进房，再点「加入」会二次 join。
- **画第一页之前先过曲库配置**：`davEnvReady` 链跑完（确认曲库地址 / 凭据、试一次重连）才画建房页，配置不全会先弹配置对话框。

## 已知限制


- `js/room-page/boot.mjs` 是唯一没有行数阈值覆盖的浏览器模块：`MAX_INLINE_SCRIPT` 管页面内联段，`MAX_ROOM_MODULE` / `MAX_ROOM_FACADE` 管 `js/room*`，而 `boot.mjs` 只受人工纪律约束。是否拆分或加阈值未排期（BL-04）；行数现值以 `wc -l` 为准，本文件不写数字。
- 装配顺序靠头注释与人工纪律维持，没有机械断言顺序本身；动它要连带核对本节与「对外接口 · 装配顺序」。
- G9「换段到出声 ≤ 300ms」只在单元测试（`test/player-clip-blob.test.mjs`、`test/room-page-prefetch.test.mjs`）与本机探针（冷缓存 693ms / 缓存命中 20~160ms / 字节直接喂 5ms）上验过；真实设备 + 真实网络的端到端没验（页面级回归按本节人工核对）。**2026-12-03**：这条曾因两端时钟差的口径算错而在真实设备上失效（线上实测晚 19.8 秒）—— 修了之后要**重新部署**才见效，线上那版（`88d18cd`）里这段代码仍是错的。
- **2026-12-03 的两处修复线上还没部署**：线上（`gts.yep.plus`）跑的是 `648c687`，比本地 HEAD（`3ba0169`）旧两版 ⇒ ① 顶栏倒计时拿**本机时间**减服务端的 deadline（时钟慢 3 秒 ⇒ 切副歌那一刻还写着 00:03）；② 片段与副歌装进播放器的 `song` 对象不带年代 ⇒ 每换一段年代徽章闪一下「年代未知」。本地已修（判据见「页面 DOM」那条与「共享播放器与音频」那条，测试 `test/room-page-countdown.test.mjs` / `test/room-page-era-badge.test.mjs`），**要重新部署才见效**。
- G14「服务端定好起点 → 客户端上报『加载好』≤ 800ms」这条判据**只有代码路径，没有实测**：单元测试验的是「问切片信息挂住时当前片段照样取回来」，没有测端到端的 800ms；真实设备 + 真实网络没验（按本节人工核对）。
- G12「到点自己切」靠客户端自己的计时器：页面被系统挂起（手机切后台、切标签页）时这一下会晚，醒来后以服务端为准。当前实现里客户端切过去之后，服务端那条推送若说的是**同一段或更新的段**就当核对通过（不重复切）；说的是**更旧的段**就是迟到的回声，丢掉（ADR-0006）；说的不是同一段就按服务端改（可能要重新取字节）。
- **GTS-31 的残留竞态（几十毫秒）**：客户端手上那份旧快照与相位变更那份推送之间有几十毫秒的窗口 —— 快照还在路上时到点，照样切。ADR-0012 的两道口子（撤定时器、到点自查）都拦不住「快照还没到」这件事本身。窗口宽度 = 服务端广播到本机收到推送这一程；实测里很难撞上，但不为零。
- P9 的「两端时钟差」**含快照那一程的网络延迟**（服务端发 → 本机收到）⇒ 弱网下它偏大（几十到几百毫秒）：换算出来的起播时刻会比真实边界晚一点（耳朵听不出，但别拿它当精确判据）。它只偏一次、不随快照变旧而累积（旧口径会累积，那才是 19.8 秒那个坑）。
- **短歌名会误伤**（规则见 `js/room/SPEC.md`「已知限制」）：脱敏的口径是「含有歌名就算」⇒ 一两个字的歌名会出现在日常句子里，页面上的普通聊天也可能被盖掉几个字（方块个数跟原文一样，看得出盖了几个）。短歌名**不豁免** —— 豁免规则就是漏洞。
- **写的人自己看得到原文（只有他自己）**：猜错那一下，页面状态行与提示条回显的是**他自己输入的那句话**（`「xxx」不对，再想想`），没脱敏；脱敏的是**共享出去的那份**（聊天框、房间日志、落盘）。这是有意的：他自己刚敲的字，回显成方块只会让人莫名其妙；这行字不进快照、不进落盘、不发给任何人。ADR-0026。
- **（已作废，ADR-0046）降级服务器（没装 ffmpeg）整首代理这条路只有单测验过**（假响应：5MB 的 ArrayBuffer + `content-type: audio/flac`），真机没跑过：响应头透传、按字节数认出整首、整首只下一次，都没在真服务器上端到端验过。**这条路已经没有了** —— 没有 ffmpeg 服务起不来；客户端也不再按字节数认整首。
- **（已作废，ADR-0046）「按字节数认整首」的判据有个已知的粗**：上限随单段时长放大（`soloDur` 可以到 30 秒 ⇒ 上限到 `CLIP_MAX_BYTES` = 768KB）⇒ 一首比这还短的歌，在降级服务器上仍可能被当成「一段」。**服务端不再把整首代理给片段地址**（没有 ffmpeg 就起不来）⇒ 这条判据现在只用来挡「畸形响应」：不像一段就当这一段取不到（不出声），不许当成片段放出去。
- G10「副歌片段在下一段取完之后就取」换来的是「这一题的副歌提前落袋（745KB）、副歌一开播就能出声」；代价是这一题的网络上多这一份（顺序没变，仍排在当前片段与下一段之后；而且**排在后面就发起**，不抢马上要用的两段）。取失败退避 10 秒再试；退避期间副歌开播就现取（不拦着）。**下一首的片段也在副歌阶段取**（ADR-0011：服务端提前定好下一首的段起点 ⇒ 客户端提前取下一首的第一段与第二段 ⇒ 换歌那一刻直接出声），代价是**下一首的字节可能白下**（下一首没换成、服务端又换了起点）。
- 拍卖模式（`bid.html`）的**第一段**还是现取：它的起点要等「认领」那一步才定下来，倒计时里没有可取的那一段（单排的 `starting` 倒计时里起点已经定好，见 G11）。所以拍卖模式换歌后的第一段仍会有一次现取（BL-84，未排期）。

## 片段模式（客户端义务）

（切片音频的客户端侧契约，2026-11-30 锁定、2026-12-01 收口订正。**这一组契约跨两份文件**：本文件覆盖客户端侧子集（「问题与验收判据」/「播放器接口」/「非目标（客户端侧：第 1–3 条）」），服务端侧子集（「端点」/「缓存」/「ffmpeg 是硬依赖」/「非目标（服务端侧：第 4–9 条）」/「与任务书 / 参考实现的实测偏差（服务端侧：第 1 / 2 / 4 / 6 条）」）在 `server/SPEC.md`「## 切片音频端点（/audio 的 info 与 t/d）」。服务端端点 / 缓存 /「ffmpeg 是硬依赖」也在那一侧。裁决与理由收在架构 SPEC 的切片音频裁决节里，本仓未收录架构 SPEC。本组各节 `路径:行号` 实测于 `436417b` 树；**切片返工第 2 轮新增的行号（`CLIP_INFO_TIMEOUT_MS`、`clipUnknown`、unknown 判据）实测于第 2 轮改动后的树**；**切片返工第 3 轮（`18979c8` / `9cf14c7`）重锚的行号（`syncClipRoom`、`noChorus` 判据、`probe`、`playSegmentAt`、`knownTotal`、unknown 兜底）实测于第 3 轮改动后的树**。）

### 问题与验收判据

当初的现状（切片之前的实测）：房间音频只有一个入口 `/api/room/<8hex>/audio?song=<songId>`（`server/rooms-http.mjs:26`），命中即转 `proxyDav`（`server/rooms-http.mjs:61`）整首直通；页面把它整首拉进内存再播（`js/room-page/song.mjs:505` 的 `{whole:true}` → `js/player.js` 的 `prefetchSong`/`loadWhole`），「从第 90 秒开播」必须先下完前 90 秒；副歌起点只能由浏览器整首 Web Audio 解码算出（`js/room-page/chorus.mjs:116` → `js/player.js:753` 的 `analyzeChorus`），算不出来就 `waitChorusAt(s.id, 20000)` 干等（`js/room-page/chorus.mjs:168`）。慢网上「点开 → 出声」是几十秒。**ADR-0046 之后**：房间页**不再有整首路径** —— `?info=1` 的体里没有 `clip` 字段（客户端不再学「服务端能不能切」），也没有「回落整首」那一档。

判据（每条都能机械核对）：

- **G1 首次出声**：在线模式（`solo` / `bid`）任何一次开播，对同一首歌的**整首**音频请求数 = 0；猜歌段开播只拉 1 个片段（≤ `CLIP_MAX_SEC` 秒且 ≤ `CLIP_MAX_BYTES` 字节）。**没有例外**（ADR-0046）：服务端硬依赖 ffmpeg（缺它起不来）⇒ 「这一首能不能切」不是一件事 ⇒ 不存在「这一首整首下 1 次」的那一格。
- **G2 省流量**：一首歌跑完「猜歌段 + 副歌段」，下载的音频**总秒数** ≤ 猜歌段数 × 单段秒数 + 副歌秒数 —— 猜歌段数：**单排模式** ≤ 3 段、每段 ≤ `soloDur` 秒；**拍卖模式** 1 段、≤ `dur` 秒；副歌 1 段、≤ `CHORUS_LEN` = 45 秒。不是整首的总长（整首是几十分钟，这里是几十秒；按 `CLIP_BPS = 128000` 折算约 16 KB/秒）。**预取不额外增字节**：预取的就是到点要播的那一段的同一份字节，提前取不另取一份；唯一的例外是这一题提前结束（提前答对进副歌）而预取的那一段没播上，那份字节就白下了。**没有降级态例外**（ADR-0046）：服务端切不了就不会起服务 ⇒ 这一首的秒数永远是片段的秒数。
- **G3 副歌单点**：`?info=1` 一次拿到 `{total, chorusAt}`；浏览器**不再**为算副歌解码整首；`chorusAt` 由**服务端自己算出并缓存**（`server/clip.mjs`，缓存在 clip 目录里）⇒ **客户端不再把它报回房间**（ADR-0040）；**客户端不再有第二条路**（ADR-0046：`/chorus` 这个 action 没了；`chorus_cache` 表留着但没人写）。
- **G4 没有「降级」这一档**（ADR-0046）：`ffmpeg` 不存在 ⇒ **服务起不来**（启动即失败：中文报错 + exit 1）；切片失败 / 上游断流 ⇒ 确定响应（502 / `res.destroy()`），页面**这一轮不出声**（G8 的「缺段就跳过」口径），**不回整首路径**（没有整首可回）。
- **G5 可观测**：片段模式下 `<audio>` 带 `data-clip-base="<歌内起点秒>"`，测试据此把 `audio.currentTime` 换算回歌内位置（「播放器接口」P3）。
- **G6 单机页不退化**：`index.html` 经 `/dav/<32hex>/...` 拉整首的请求形状与字节与切片模式之前完全一致（切片模式不给它切片）。
- **G7 预取下一段**：**单排模式**每一段开始时，客户端就把**下一段**的音频片段取到本机缓存里 —— 下一段的歌内起点由服务端随快照下发（`nextStartAt`，见 `js/room/SPEC.md`「下一段的起点（`nextStartAt`）」）。到点切段时那次请求是**缓存命中**（同一个 URL，服务端回 `cache-control: private, max-age=86400`）。预取失败就当这次预取失败（到点切段前 3 秒还会再试一次，见下）。**预取不等 `?info=1`**（ADR-0009）：`?info=1` 是后台 fire-and-forget，预取不等它；切不出来（400 / 502）照旧算这次预取失败。**ADR-0046：没有「这一首切不了」这件事** —— 服务端硬依赖 ffmpeg，没有「降级服务器把整首代理过来」那一格；客户端也不按字节数认整首了（不像一段就当这一段取不到，不许当片段放出去）。**下一段的预取等这一首的「当前片段」落定才开始**（ADR-0005 的下载顺序：当前片段 → 预取片段 → 副歌片段）—— 两条路同时打过去就不是这个顺序了。切段前 3 秒还没取到，再试一次（只试一次；还不成就在到点时跳过这一段）。预取到的**字节留在播放器手里**（ADR-0003）：到点装这一段时用这份字节，不让浏览器按同一个地址再请求一次（见 P1 的例外与 G9）。
- **G8 任何时候都不遮罩，缺段就跳过**：**任何时候都不出现**加载遮罩（**单排模式**与**拍卖模式**都一样；猜歌阶段是 ADR-0002 定的，扩到所有阶段是 ADR-0038；唯一例外不是加载遮罩 —— ADR-0047 那个「正在开局…」是自己点的「准备」引起的、≤1 秒的过渡），猜歌条在音频未就绪时也能点，拍卖的「出价」按钮也永远点得到；本机还没出声时改用状态行写一句（如「音频还在加载…（照常猜）」）。到点若下一段还没取到（失败或仍在途中），**跳过这一段**：不播这一段、这一题照常计时、猜与计分不受影响，只在本机弹一条右下角提示。中途进房 / 刷新页面、从来就没机会预取的玩家：照今天的路子走正式加载（取到就放，可能晚几秒），不算跳过。
- **G9 换段即出声**：从「该换段了」到「这一段真的出声」≤ 300ms（正常设备 ≤ 50ms）—— 字节在手边时，播放器用这份字节装进播放器，不再等媒体请求（本地实测：冷缓存 693ms、缓存命中 20~160ms、Blob 5ms）。到点还没取到就按 G8 跳过这一段。（服务端 400ms 的 tick 只管「什么时候换段」，不在这个判据里。）**2026-12-03 订正**：这条曾因「两端时钟差」的口径算错而失效 —— 换算出来的起播时刻被推到 20 秒之后（用一份 20 秒前的快照算时差），播放器排了个 20 秒后的定时器，又被下一段作废 ⇒ 那一段「字节在手边、播放器也装好了」却一直不出声（线上实测晚 19.8 秒，点「重新播放」反而能出声）。现在两端时钟差在快照到达时量一次就固定住（ADR-0008、P9）。
- **G10 副歌片段提前取（排在下一段之后，不看「还剩多少秒」）**：副歌那一段（46 秒 ≈ 700KB）是这一首里最重的一个下载 —— 同一份字节，只是把下载提前（不额外增字节，见 G2）。**取它的时刻 = 这条链的第 4 步**（ADR-0039 的资源流水线：第 1 段 → 第 2 段 → 第 3 段 → 副歌片段，每一块取完报一声「加载好」）：前几段都落袋了就轮到它，这一题的 60 秒有的是时间取她 —— **不再是「这题还剩 15 秒才取」**（ADR-0007 那条已被 `docs/adr/0010-server-knows-song-length-and-fetch-chorus-after-next.md` 取代）。**取它的顺序仍排在当前片段与预取片段之后**（见 G13）：**下一首的片段另算**（ADR-0011：副歌里把下一首的第一段与第二段取好，见 G15）。**下一首的副歌片段**走它自己那条链（ADR-0039）：下一首在**揭底**时就定了 ⇒ 它的副歌片段也在揭底时取（见 G19）。副歌一开播就能出声，不必现取现播；取不到就照旧现取（不拦着）。**取失败要退避 10 秒**（`CHORUS_RETRY_MS`）：快照每 400ms 来一份，不退避就是每份快照重取一趟。**（已作废，ADR-0046）认得出整首**：降级服务器（没装 ffmpeg）把整首代理给片段地址那一格没有了 —— 现在判据只用来挡畸形响应：不像一段就当这一段取不到。 **它这么重，所以要分块取**（ADR-0044，见 G22）：750KB 一次下完会把同一拍里所有小请求压在它后面 ⇒ 副歌片段那一趟按 48KB 一块、**顺序**取。
- **G11 第一段也在倒计时里取好**：**单排模式**开场倒计时（`starting`）里，服务端已经把第一段的歌内起点与时长定好并随快照下发（见 `js/room/SPEC.md`「第一段的起点在开场倒计时里就定好」）⇒ 客户端在倒计时里就把**第一段**的字节取回来、装进播放器，**开播那一刻不再现取**（现取要等服务端现切，弱网下就是「60 秒开播卡 3 秒」，ADR-0004）。**服务端自己拿歌长**（ADR-0010：info 缓存 → ffprobe 探测）⇒ 抽到歌那一刻通常就知道这一首有多长 ⇒ **倒计时里的第一份快照就带 `startAt > 0`**，倒计时里取第一段是常态。**起点还没定下来之前，一个字节都不取**：只问一次 `?info=1` 拿**歌长**（歌长正是服务端定起点的前提；**ADR-0046：客户端不再把它报上去** —— 服务端自己等），**不取任何音频字节** —— 特别是**不再取「0 秒起」的占位片段**（那个窗口是「起点和时长都还不知道」时算出来的，服务端要为此白切一段，还跟真正要用的那一段抢机器；实测占位片段与真片段同时在跑，真片段被拖慢）。例外：**歌长仍未知**时照取（那时候服务端会从 0:00 开播，那个窗口就是真片段，不是占位）。中途进房 / 刷新、没赶上倒计时的玩家走正式加载（不算跳过，见 G8）。

- **G12 到点自己切**：**单排模式**客户端按快照里写好的时刻（`nextSegmentAt` 减时钟偏差）**自己**切到下一段，不等服务端开口（服务端每 400ms 才看一次房间，等它开口要晚几百毫秒）。服务端那条推送只做核对：**不一致以服务端为准** —— 客户端立刻改成服务端说的（起始时间不用取，就在快照里；字节可能要重新取，到点还取不到就按 G8 跳过这一段）。**但「以服务端为准」有前提：服务端说的不能比客户端手上的旧** —— 快照的**段序号**（`segmentIndex`）比当前段更小 ⇒ 那是迟到的旧消息（服务端每 400ms 一跳，切段推送最多晚 400ms），**丢掉**：不回退、不重排切段、不重发预取（ADR-0006）。
- **G13 下载的顺序**：同一首歌里的下载按「**马上要用**」排 —— ① **当前片段**（60 秒后就要响）→ ② **预取片段**（下一段，20 秒后要用）→ ③ **副歌片段**（这一题结束才用得上，最重的一个）。**取副歌片段不许阻塞 60 秒时的正常播放**：它是 fire-and-forget（不 await），排在最后发起 —— 但「排在最后」指的是**发起顺序**，不是「等到最后 15 秒才发起」（ADR-0010：她跟着下一段取完就发起）。**每首歌一条链**（ADR-0039）：**当前这一首**：第 1 段 → 第 2 段 → 第 3 段 → 副歌片段；**下一首**：揭底就开始，第 1 段 → 第 2 段 → 第 3 段 → 副歌片段（见 G19）—— 每取完一块报一声「加载好」（带 part）。两条链**互不排队**（下一首的更急，但它自己那条链先跑自己的），**也不看倒计时的脸色**（**这两条改了 ADR-0005 那句「上一首的副歌阶段不再下载下一首的任何字节」**：现在下一首的字节就是在副歌阶段取的）。**同一个窗口只准备一次**：起点没定下来的那次准备只问一次 `?info=1` 就收工，不会顺带发副歌请求把顺序打破（ADR-0007）。**下一首的排期不再由客户端报**（ADR-0046：服务端自己等歌长、自己定起点）⇒ 下一首的字节排在**快照里那个起点到齐**之后 —— 这个先后是**依赖关系**定的，不是约定（见 G20）。
- **G14 不等信息往返就取片段**：客户端问 `?info=1`（歌长、副歌起点）**不许挡在取字节前面**（ADR-0009）—— 那是一次网络往返（弱网 1~3 秒：服务端要整首下载 + 整首解码），而它给的东西都不是「现在就要」的。**判据：服务端定好起点 → 客户端上报「加载好」≤ 800ms**（不含片段本身的下载时间）。**例外：起点还没定下来时**（`startAt === 0`）要先问一次 `?info=1` —— 只有客户端不知道服务端会不会从 0:00 开播（歌长都不知道 ⇒ 服务端会从头放 ⇒ 那个窗口就是真的）时，这个答案才会影响「取哪一段」。**这个例外现在很少出现**：服务端自己拿歌长（ADR-0010：info 缓存 → ffprobe 探测）⇒ 倒计时里的第一份快照通常就带 `startAt > 0` ⇒ **客户端不等 `?info=1` 就把第一段与之后的片段取回来**（顺序仍是 G13 的「当前 → 下一段 → 副歌」）。**ADR-0046：没有「降级服务器把整首代理给片段地址」这一格** —— 服务端切不了就不会起服务；客户端也不把整首当片段喂给播放器（不像一段就当这一段取不到，不许当片段放出去）。
- **G15 副歌里就把下一首取好**（ADR-0011）：**换歌那一刻不再现取下一首的第一段** —— 副歌阶段（45 秒，绰绰有余）就把下一首的片段取回来，换歌时直接出声。做法：服务端在**知道下一首有多长**之后定下它的三段起点（`nextSongStartAt` / `nextSongNextStartAt` / `nextSongThirdStartAt`，随快照下发）；客户端在**揭底**时就用这三个起点算出窗口，按流水线把下一首的**三段 + 副歌片段**取回来（字节留给播放器，换歌时命中缓存 ⇒ 不用回源）。**副歌一进来就问下一首的信息**（`?info=1`，不再只问最后 3 秒）⇒ 客户端早知道下一首的排期（这一问同时把服务端的 info 缓存热起来了）⇒ 不用把下载挤在那 3 秒里。**起点由服务端等精确歌长来定**（ADR-0036，见 G20）：ffprobe 探出来的时长对没有 Xing 头的 VBR mp3 **偏小约 9%** ⇒ 估的值不敢用来定起点（可能落在歌的外面）⇒ 服务端在后台轮询着读（每 2 秒一轮、最多 30 轮 = 1 分钟），等 info 缓存热起来再读一次就是精确值；**客户端不再报歌长**（ADR-0046：这条第二条路没了）⇒ 服务端自己等到的精确值就是唯一定点来源。**下一首的起点还没定（`nextSongStartAt === 0`）时不取它的段字节**（取也是白取：起点是服务端的唯一定义者，ADR-0001）—— **它的副歌片段不受这条管**：副歌片段的窗口只由副歌起点（`chorusAt`）决定，跟段起点无关 ⇒ 起点没定也取得到（ADR-0034，见 G19）。**顺序**：下一首走**自己那条链**（ADR-0039，见 G13 / G19）—— **不排在**当前这一首的任何下载后面：当前这一首的副歌片段（46 秒 ≈ 745KB）还在下，下一首的第 1 段就已经在取（换歌那道门只认它，见 G19）。**ADR-0011 那句「下一首的两段排在当前歌的『下一段』之后、当前歌的副歌片段之前」已作废**（照它实现，客户端把两条流水线串成一条全局链 ⇒ 下一首的第 1 段被那一大块拖住 ⇒ 「等副歌加载完才换歌」）。**同一个窗口只取一次**（`segPrefetches` 按「歌号 + 窗口」去重）。**下一首在揭底时就定了**（`js/room/songs.mjs` 的 `prepareNextSong()` 只定一次，换歌那一刻不重抽）⇒ 它那条链**揭底就跑**，不等「进入下一首」（ADR-0039，见 G19）。


- **G16 猜歌提前结束：不许再切段，副歌的封面只取一次**：猜歌提前结束（**全员答对 / 过半放弃**，服务端走 `toChorus()`）之后，客户端**不再切段、不再预取这一题的下一段** —— 服务端把「下一段」撒手了（快照 `nextSegmentAt = 0` / `nextStartAt = null`），客户端也把猜歌阶段排下的定时器撤掉（到点切段 / 切段前重试）；到点那一刻再自查一次相位与歌号（ADR-0012）。**副歌的封面只取一次**：揭底那处与副歌装歌那处用同一个地址（`js/room-page/cover-url.mjs`）⇒ `setCover()` 认得出「地址没变」⇒ 不再取第二次。**判据**：这一题提前结束之后，副歌从头播到尾，封面一直是那一张；「进入下一首」不再触发本首歌的封面请求，也不再重新取这一首歌的副歌片段。

- **G17 封面只取一次，图没到之前唱机中心是哑光黑**：一首歌从揭底到进副歌再到「进入下一首」，`/api/room/<id>/cover?song=…` **只请求一次**（揭底与副歌装歌报的是同一个地址，播放器按地址去重；锁屏也不为它再发一次）；**封面还没到时中心保持哑光黑**（没有高光、没有斜向亮面、也不显示成「有封面」的空盘），图到了自己冒出来（**歌不等封面**）；换歌把封面撤掉，下一首重新取。**判据**：网络面板里这一首的封面请求数 = 1；封面图到之前中心是哑光黑、到了之后是那张图，没有中间态。
- **G18 练习房的样子**（ADR-0015）：点「练习模式」之后 **①不进大厅、直接开播**（页面上看不到「准备」按钮，也没有「等别人进来才能开始」那行字）；**②顶栏写「第 N 首」**，不写「0/21」这种（练习房没有首数上限）；**③倒计时按这一题的时长封顶**（顶栏数字从快照算：这一题的时长是服务端给的 `roundMs`，客户端不写死）；**④分数榜不出现** —— 面板不弹、右下角那颗分数按钮也不在（一个人练没有分数）；**⑤答对不写「+N 分」**（提示条只写「你已经答对啦」）。**判据**：点「练习模式」→ 页面直接进猜歌（没有大厅那一屏）、顶栏是「第 1 首」、倒计时按建房时选的那一档起（没选就是中档 45 秒）、右下角没有分数按钮、答对后提示条里没有「分」字。

- **G18 副歌阶段中途加入的人：不卡房间、按钮不锁**（ADR-0017）：副歌阶段有人新加入（他没参与这一首，服务端也不认他的「加载好了」）⇒ ① **房间照样定下下一首、3 秒倒计时照样走完**（不等他点「进入下一首」—— 服务端只等「这一首里的人」）；② **他自己那一页的「进入下一首」按钮可点**（不被「我这一首还没加载完」锁成「加载中…」），副歌面板上**不显示「K/M 人加载完」**那截。**判据**：他在副歌里加入后，房里的人 3 秒后进入下一首（他没点过）；他的按钮文字是「进入下一首」、不灰、也不是「加载中…」。

- **G19 每首歌一条资源流水线**（ADR-0039，**取代 ADR-0034**）：**当前这一首**从**进猜歌页面**就跑这条链，**下一首**从**揭底**就跑：**第 1 段 → 报「加载好（seg1）」→ 第 2 段 → 报（seg2）→ 第 3 段 → 报（seg3）→ 副歌片段 → 报（chorus）**。链**不看倒计时的脸色**（倒计时是服务端定的时刻，下载不看它；下载也不拖住它 —— 倒计时数完就出声，ADR-0037）；两条链**互不排队**（下一首的更急，但它自己那条链先跑自己的）。**每块取完才报「加载好」**：字节没到手不许说（说了服务端就换过去，而那一页是哑的）。**服务端只把 seg1 记进门**（`js/room/actions-ready.mjs`）：开赛与换歌两道门都**只等第 1 段**（换歌那一刻要播的就是它；第 2 段 20 秒后、第 3 段 40 秒后、副歌片段 45 秒后才用得上 ⇒ 等它们 = 白等）。**第三段也要提前取** ⇒ 服务端**三段起点一起定、一起下发**（`thirdStartAt` / `nextSongThirdStartAt`；起点仍是服务端的唯一定义者，ADR-0001）；换段时起点是**位移**（第 1 段 → 第 2 段 → 第 3 段依次用掉那三个起点）⇒ 提前取回来的三段字节都对得上。**没这一段就跳过**（`null` ⇒ 这一首歌只有两段）、**还没定就等下一份快照**（`0`）。**判据**：揭底后能看到 `/cover`（当前这一首）⇒ 接着 `/audio?info=1`（下一首）⇒ 下一首第 1 段的 `/audio` ⇒ `/loaded`（带 `part: 'seg1'`）⇒ 第 2 段的 `/audio` ⇒ `/loaded`（`seg2`）⇒ 第 3 段 ⇒ `/loaded`（`seg3`）⇒ 副歌片段的 `/audio` ⇒ `/loaded`（`chorus`）；换歌倒计时里**什么也不报**（ADR-0039：流水线里 `seg1` 那一声就是它；ADR-0040：副歌起点不由客户端报），**不再有「副歌片段在倒计时里才取」这件事**（ADR-0034 作废）。

- **G20 下一首的排期由服务端自己算；「加载好」＝字节真到手**（ADR-0036 + ADR-0046）：**下一首的排期（歌长 → 段起点）不再由客户端报** —— 服务端自己等精确歌长、自己定下一首的三段起点（`nextSongStartAt` / `nextSongNextStartAt` / `nextSongThirdStartAt`，随快照下发，见 `js/room/SPEC.md`「下一段的起点」）。**副歌起点也不由客户端报**（ADR-0040 + ADR-0046）：切片模式下服务端自己就分析出来了（`?info=1` 回的 `chorusAt`）⇒ 客户端报回去只是把同一个数传一趟（实测还晚了 8 秒）⇒ **`/chorus` 与 `/duration` 两个动作都没有了**。**顺序仍由依赖关系保证，不靠约定**：客户端要取下一首的第一段，必须先在快照里看到服务端给的起点 ⇒ 「快照给起点 → 取字节」是结构上成立的（服务端那边是「等精确歌长 → 定起点」，见 `js/room/songs.mjs` 的 `planNextSongSegments`）。**问不到就不猜**（`?info=1` 失败 ⇒ 不用猜的值污染客户端自己的判断；那一首按 unknown 走，见上面那条）；**副歌起点问不到就从歌内 0 秒起放一段**（`?t=0&d=45`）。**「下一首加载好」＝下一首第一段的字节在手里**（只有片段这一种形态）—— 原来那个「拿到了信息就算加载好」不再报：报了服务端到点就换歌 ⇒ 那一刻有人手里还没有那一段 ⇒ 那一个人迟到 ⇒ 破「所有人同一刻听同一段」（`goal-and-requirements.md`）。**「加载好」按流水线一块一声**（`seg1` / `seg2` / `seg3` / `chorus`，带 part）：揭底时下一首的那条链就跑起来了，一块到手报一声。**换歌倒计时里不再多报一声**（ADR-0039：流水线里 `seg1` 那一声就是它 —— 服务端数完倒计时看的就是它）。**同一首歌的同一块只报一次**（去重键 `块:歌号`，**不带「用途」这一维** —— ADR-0040：换歌那一刻客户端会把「当前这一首」那条链重跑一遍，以前会多报三声）。**字节没到手不许说「准备好了」**（说了服务端就换过去，而这一页是哑的）⇒ 一块取回来才报那一声。**封面排在最前**：浏览器把 `<img>` 的取图排在**同一个 tick 里的 `fetch()` 后面**（实测：同一拍里先设 `img.src` 再 `fetch` ⇒ 服务器先收到 fetch；隔一个 `setTimeout(0)` ⇒ 封面先到）⇒ **封面刚挂上时，「下一首的准备」晚一个宏任务再发**（`scheduleNextSongPrep()`，晚一拍之后用最新快照重跑）。**判据**：揭底后能看到 `/cover`（当前这一首）⇒ 接着 `/audio?info=1`（下一首）⇒ 下一首第一段的 `/audio` ⇒ `/loaded`（带 `part`）⇒ 第二段、第三段、副歌片段依次取（每块后面跟一声 `/loaded`，见 G19）；换歌倒计时里**什么也不报**：没有副歌片段的请求（它在揭底时就取了）、没有多出来的 `/loaded`、也没有副歌起点（ADR-0040）。
- **G21 服务端不认这个歌号（404）＝这一首没法放**（ADR-0041）：服务端 404 的条件只有一条（`server/rooms-http.mjs`）：**房间不在，或者那个号不在这个房间的 `room.songs` 里** ⇒ 客户端**不回落整首、不重试**（整首用的是**同一个号** ⇒ 必然也 404 ⇒ 回落是白跑一趟），并把这个号记下来（后面连问都不问）。**「切不出来」是另一回事**：那是**服务端有这一首、但这一段切不出来**（ffmpeg 忙、源文件坏了）⇒ 那种情况**这一轮不出声**（ADR-0046：没有整首可退）⇒ 客户端要**分得清 404 与 400 / 502**（片段请求抛出的错误带 `e.status`）。**判据**：服务端对一个不认的号回 404 ⇒ 客户端对那个号的片段请求**只发一次**、**整首请求数 = 0**、播放器没被告知装整首。（这一首确实没有声音，是服务端选歌那一层的事：副歌里定的下一首若太短会被退回，那个号就查不到了 —— 见 `docs/adr/0041-*.md` 的「Considered Options」。）

- **G22 重的那一块要分块顺序取**（ADR-0044）：**副歌片段（46 秒 ≈ 750KB）那一趟按 48KB 一块、顺序取**（`js/room-page/clip-fetch.mjs` 的 `fetchClipBytes` + `CLIP_CHUNK_BYTES`；`Range: bytes=start-end`，服务端本来就支持，`server/clip.mjs` 的 `sendAudio` 回 206 + `content-range` ⇒ **协议不用改**）。**理由**：浏览器在**同一条 HTTP/2 连接**上，一个大响应体在飞，会把后面的小请求压在它后面（线上实测：750KB 在飞 ⇒ 后面那个几字节的 `/ready` 等 1.7s；50KB ⇒ 63ms；延迟 ≈ 当时在飞的字节数 ÷ 带宽）⇒ 副歌阶段客户端正好在取下一首的副歌片段、用户正好在点「进入下一首」⇒ 两件事撞在一起。**顺序是硬要求**：并行取只是把在飞的字节摊开，总量不变 ⇒ 堵得更狠（实测 8 路并行 ⇒ 1.7s，比一次下完还差）。**只给副歌片段用**：3 秒的一段（≈48KB）仍是单次请求。**回退**：服务端不认 Range（回 200）⇒ 那一趟就是全部；206 但没有 `content-range` ⇒ 退回整段取一次；整段比「一段」该有的上限还大 ⇒ **当场放弃**（`fetchClipBytes` 的 `abortIfTooBig`：认出来太大就停，那一大块一个字节都不再下 —— ADR-0046：没有整首可退 ⇒ 下下来也没有去处，G1「整首请求数 = 0」在服务端坏掉时也成立）。**判据**：网络面板里副歌片段那一趟是十几次带 `Range` 的请求、**上一块回来才发下一块**；同时点的「进入下一首」那个 `/ready` 在 300ms 内回来。

### 播放器接口（`js/player.js` + `js/room-page/song.mjs` + `js/room-page/chorus.mjs`；拍板 P6 P7）

**零新增 `__solo` / `__bid` 键**：冻结清单的权威源是本文件，一个键都不加 —— 判模式靠 P3 的 DOM 属性，不靠新门面。

**常量**：`CLIP_INFO_TIMEOUT_MS = 8000`（`js/room-page/song.mjs:36`：`CLIP_INFO_TIMEOUT_MS` 导出；`?info=1` 的超时上限，毫秒）。**取值依据**：比 BL-83 登记的那个超时**更短** —— 换来**更早开播**（`?info=1` 是后台 fire-and-forget，但服务端算副歌起点要跑整首分析，慢歌就会撞上这个上限）；代价是**撞上这个上限的那首歌这一局按 unknown 处理**（不重问、不猜、副歌不等、起点听服务端的 —— 见「共享播放器与音频」那条不变量）。BL-83 那版登记的修法还把「问失败」与「切不了」混成了一态（`server/SPEC.md` 的 BL-63），本轮把切片状态拆成了三态。

`CLIP_CHUNK_BYTES = 48 * 1024`（`js/room-page/clip-fetch.mjs`：`CLIP_CHUNK_BYTES` 导出；**分块顺序取**时一块多大，字节；ADR-0044）。**取值依据**：3 秒的一段本身就是 ≈48KB（3 × 16000 字节/秒，`js/chorus-core.js` 的 `CLIP_BYTES_PER_SEC`）⇒ 同一把尺子；实测这一档让「同时在飞的小请求」等 65~85ms（≈ 没有大响应在飞时的基线 63ms），94KB ⇒ 96~181ms、188KB ⇒ 440ms。

- **P1 片段怎么进播放器**：`setExternalSong(song, opts)` 增加 `opts.clip = {t, d}`；`audio.src` 直接指片段 URL（**不 fetch 成 Blob** —— Blob 要等整段下完才有第一字节，正是切片模式要消掉的东西）。**例外（ADR-0003）**：这份片段的字节**已经完整在手里**时（预取到手），用 Blob 装进播放器 —— P1 的那个理由对已完整拿到手的片段不成立，而「不让浏览器再请求一次」正是换段即出声（G9）的关键。内部记 `mediaBase = t`，**唯一换算点** `songPos = audio.currentTime + mediaBase`；片段 src 拼 `&t=&d=` 的那行见 `js/room-page/song.mjs:510`（`clipSrcFor(base, win.t, win.d)`）。**片段的 `song` 对象要带年代**（快照的 `songYear`）—— 页面那几个徽章是装歌时写的，年代被抹掉就会闪一下（见「共享播放器与音频」那条）。
- **P2 「一首歌」的数不许取片段长度**：片段模式下凡写 `song.playable` / `song.total` 的地方**一律不许**取 `audio.duration`（那是片段长）。`total` 只认 `?info=1` 的 `total` 或快照的 `songDuration`；片段模式下一律用 `?info=1` 的 `total` 或快照的 `songDuration`（ADR-0046：`durationOfCached` 已删）。
- **P3 模式可观测**：`<audio>` 带 `data-clip-base="<t>"`（ADR-0046 之后**永远有**：房间页只有片段这一条路）。
- **P4 `probe` 不许等网络**：`js/room-page/song.mjs:527` 的 `probe` 在片段模式返回 `s.songDuration`（可能是 0）并**立刻**返回，不许 `await` 任何请求 —— 否则首声被 info 请求拖住，等于把要省的延迟又加回去。`?info=1` 是后台 fire-and-forget：拿到 `total` / `chorusAt` **都不报**（ADR-0040 + ADR-0046：副歌起点客户端不再报回去，歌长客户端也不再报 —— 服务端自己等精确值）。**服务端在抽到歌时就把这一首的 info 算好（`server/SPEC.md` 的「缓存」一节）+ 同一首只算一次**：客户端这发多半是读缓存（毫秒级），不必在开局的关键路径上等整首下载 + 整首解码。
- **P5 副歌播放**：`js/room-page/chorus.mjs:233` 的 `playSegmentAt(from, CHORUS_LEN, …)` 在片段模式变成「请求 `t=from&d=CHORUS_LEN` 那一个片段并从头播」，`from` 由服务端 `chorusAt` 给（不再回退到「整首解码 + 客户端算」）；`waitChorusAt` 已删（ADR-0046：没有人会再报副歌起点）⇒ 问不到起点就从歌内 0 秒起放一段（`?t=0&d=45`）。
- **P6 `audio-ready` 口径不改**：「可播」＝ `readyState >= 2`（`js/room-page/audio-ready.mjs:10` 的 `waitCanPlay`，6 秒兜底）。参考实现 `749da74`（等真能出声才报加载好）在本项目**已经存在**（`js/room-page/audio-ready.mjs:10` + `js/room-audio.js` 的 `waitBudgets`），**不动**这条语义。
- **P7 不需要「续块 chain」**：参考实现在 `js/player.js` 加了 `chain/clearChain/chainNext/swapChain/pumpChain` 约 100 行，因为它的播放可能跑过单段必填长度。本项目房间播放**永远是定长段**（`startAt` + `dur` 由服务端给，副歌 45 秒、`js/room/songs.mjs:19` 的 `MIN_SONG_SEC = 46` 保证整段装得下），且 `CHORUS_LEN`(45) ≤ `CLIP_MAX_SEC`(46) ⇒ **一刀切得下整段，不需要 chain**。这是本项目比参考实现少改约 100 行的结构性原因，落地时不许「顺手加上」。

- **P8 预取的字节留在手里**：预取走 `fetch()` 把字节读掉（浏览器 HTTP 缓存里也留着），并把这份字节交给播放器（`rememberClipBytes(url, bytes)`，`js/player.js`）—— 到点装这一段时，播放器用这份字节建 Blob、`audio.src` 指 Blob URL，**不再让浏览器按同一个地址请求一次**（ADR-0003）。**字节不在手边时**（中途进房 / 刷新 / 预取失败）照旧 `audio.src` 直指片段 URL（P1 不变）。下一段的片段 URL 与正式播放必须**用同一个窗口算法**（`clipWindow()` 的取整口径），否则地址对不上、播放器就找不到那份字节。

- **P9 两端时钟的差量一次就固定住**：服务端时刻 → 本机时刻的换算，全页**只有一处**算（`js/room-page/clock.mjs` 的 `stampClockSkew` / `clockSkewOf`）：**快照到达时量一次**，写在快照自己身上（`clockSkew` —— 客户端量的，不落盘、不上报）⇒ 换段时派生出来的那份快照带着同一份差值，换算出来的起播时刻就是这一段的边界；同一份快照不管用多少次，算出来的都是同一个时刻，各端不会各算各的。**旧口径（「快照里的 `serverNow` − 用它的这一刻的本机时间」）算出来的是「两端时钟差 − 这份快照有多旧」** —— 一份 20 秒前的快照就偏 20 秒 ⇒ 起播时刻被推到 20 秒之后 ⇒ 那一段「装好了却不出声」（ADR-0008）。手工造的快照（还没量过）退回旧公式，不至于没数。注意这个差值**含快照那一程的网络延迟**（服务端发 → 本机收到）⇒ 它是「服务端时刻换算到本机时刻」的偏移量，不是纯粹的时钟偏差；弱网下它会偏大（几十到几百毫秒），但**只偏一次、不随快照变旧而累积**。

### 非目标（客户端侧：第 1–3 条）

1. **不做「点击即停的播放意图追踪」**（参考实现 `8ce079b`）。**重复**：本项目已有 `setPlayGate`（`js/player.js`）与 `pausedSongId` / `pauseHolds()`（`js/room-page/chorus.mjs`），语义已覆盖「一次点击必停」。
2. **不做「等可播才报加载好」**（`749da74`）。**已存在**（`js/room-page/audio-ready.mjs:10`），见「播放器接口」P6。
3. **不做 HLS / DASH / `MediaSource`**：单个 mp3 片段覆盖 46 秒窗口够用；引 MSE＝第二条协议＋浏览器差异化。

（第 4–9 条（服务端侧）见 `server/SPEC.md`「## 切片音频端点（/audio 的 info 与 t/d）」的「非目标（服务端侧：第 4–9 条）」一节；第 10 条收在架构 SPEC 的切片音频裁决节里，本仓未收录架构 SPEC。已知残留（BL-61 / BL-62 / BL-63 与那条知识型残留）见 `server/SPEC.md` 同节的「#### 已知残留」。）
