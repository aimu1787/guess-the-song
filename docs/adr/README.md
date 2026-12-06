# ADR 索引

决策记录按编号顺序排在 `docs/adr/`，文件名是 `NNNN-短横线slug.md`。**编号是文档之间唯一的引用锚点**（正文里写「（ADR-0012）」），所以同一个号只能有一篇。

## 编号占用表

| 号 | 决策 | 文件 |
|---|---|---|
| 0001 | 下一段的起点由服务端提前定好，随快照下发 | `0001-server-decides-next-segment-start.md` |
| 0002 | 猜歌阶段不再有加载遮罩；这一段没取到就跳过 | `0002-guessing-phase-has-no-loading-veil.md` |
| 0003 | 预取到的片段字节直接喂给播放器 | `0003-feed-prefetched-bytes-to-the-player.md` |
| 0004 | 第一段在开场倒计时里就取好，到点自己切段 | `0004-prepare-first-segment-before-start.md` |
| 0005 | 下载的顺序：当前片段 → 预取片段 → 副歌片段 | `0005-download-order-current-next-chorus.md` |
| 0006 | 迟到的旧快照不许把客户端倒回上一段 | `0006-drop-stale-snapshots.md` |
| 0007 | 下载的时机：离用还有多远，就什么时候取 | `0007-download-timing-by-distance-to-use.md` |
| 0008 | 两端时钟的差量一次就固定住 | `0008-fix-the-clock-skew-once.md` |
| 0009 | 客户端不等切片信息就取片段 | `0009-dont-wait-for-clip-info.md` |
| 0010 | 服务端自己拿歌长；副歌片段在下一段取完之后就取 | `0010-server-knows-song-length-and-fetch-chorus-after-next.md` |
| 0011 | 副歌里就把下一首取好；换歌时沿用备好的起点 | `0011-fetch-the-next-song-during-the-chorus.md` |
| 0012 | 提前进副歌：下一段的承诺要作废 | `0012-retract-next-segment-on-early-chorus.md` |
| 0013 | 页面地址不带 .html 后缀 | `0013-url-without-html-extension.md` |
| 0014 | 计分按猜对用时分档 | `0014-score-by-guess-time.md` |
| 0015 | 练习模式是单排模式的一个节奏档位 | `0015-practice-mode-is-a-solo-tempo.md` |
| 0016 | 猜歌必须写全歌名 | `0016-guess-must-match-the-whole-title.md` |
| 0017 | 副歌换歌只等「这一首里的人」 | `0017-chorus-gate-only-waits-for-the-songs-own-people.md` |
| 0018 | 起算点重算只认「这一轮该等的人」 | `0018-restart-only-for-the-round-s-own-waiters.md` |
| 0019 | 练习模式的首次引导：跟着相位走的分步说明 | `0019-practice-mode-first-time-guide.md` |
| 0020 | 按钮提示自己画，键位与按键同源 | `0020-draw-button-tips-and-keep-hotkeys-single-sourced.md` |
| 0021 | 房间页的系统媒体控制只在副歌阶段有反应 | `0021-room-media-controls-only-in-the-chorus.md` |
| 0022 | 纠错：报告进数据库，值进曲库的侧车 | `0022-corrections-inbox-in-sqlite-and-manual-values-in-sidecar.md` |
| 0023 | 猜歌时长是三档；练习模式不再是档位，是一个标记 | `0023-guess-duration-tiers-and-practice-as-a-flag.md` |
| 0024 | 两套主题、一层 token；浅色是暖阳金黄 | `0024-sunny-light-theme-and-one-token-set.md` |
| 0025 | 单机页的播放键是「暂停 / 继续」，不是「停掉这一段」 | `0025-single-player-play-button-is-pause-resume.md` |
| 0026 | 聊天与猜错日志里的歌名，由服务端脱敏 | `0026-server-masks-song-titles-in-chat.md` |
| 0027 | 版本号与更新记录的事实源在仓库里 | `0027-version-and-changelog-source-of-truth.md` |
| 0028 | 座位跟浏览器身份走：一个浏览器在一个房间里只有一个座位 | `0028-one-seat-per-browser-identity.md` |
| 0029 | 一个房间里不许有两个同名玩家：撞名就拒，服务端说了算 | `0029-player-names-are-unique-per-room.md` |
| 0030 | 每个请求都带凭据：座位发一张通行证，服务端只认它 | `0030-every-request-carries-a-seat-credential.md` |
| 0031 | 离线太久的座位收回来，没人了的房间也收回来 | `0031-reap-offline-seats-and-empty-rooms.md` |
| 0032 | 分跟着人走：离场的人留在榜上，标「已离场」 | `0032-score-follows-the-player-not-the-seat.md` |
| 0033 | 人数只算在线的人：离线与已离场的都不进分母 | `0033-count-only-online-people.md` |
| 0034 | 下一首的副歌片段在「进入下一首」之后取（**已被 ADR-0039 取代**） | `0034-fetch-next-song-chorus-clip-after-ready.md` |
| 0035 | 不等别人表态也能重开一局：没表态的人被移出房间 | `0035-restart-a-match-without-waiting-for-everyone.md` |
| 0036 | 下一首的歌长揭底后就报，副歌起点在换歌倒计时里报；「加载好」＝字节真到手 | `0036-report-next-song-schedule-and-loaded.md` |
| 0037 | 倒计时数完就出声：单排换歌不再空那 1 秒 | `0037-play-as-soon-as-the-countdown-ends.md` |
| 0038 | 任何时候都不弹加载遮罩 | `0038-no-loading-veil-anywhere.md` |
| 0039 | 资源流水线：每首歌的段与副歌按一条链取完；换歌的门只等第 1 段 | `0039-resource-pipeline-and-first-segment-gate.md` |
| 0040 | 切片模式不报副歌起点；「加载好」的去重键不带「用途」；只有第 1 段触发落盘与广播 | `0040-slice-mode-does-not-report-chorus-point.md` |

**下一个可用号：0041。**

## 怎么取号

1. 先看这张表，取**下一个可用号**（表里没有的最大号 + 1）。
2. 并行分支常常会从同一个基线切出、算出同一个号。**先合进主干的留小号，后合的顺延**：把文件改成新号，把正文、SPEC、代码与测试注释里所有 `ADR-NNNN` 一起改掉，出一个「ADR 编号顺延到 NNNN」的提交。
3. 预留号（已分配但分支还没合进来）在表里注明分支名；分支合进来之后把「未合入主干」去掉。
   - **0026 归已合进主干的 GTS-25**（聊天与猜错日志里的歌名脱敏）。它与 `gts-47-chorus-prefetch`（GTS-47，下一首的副歌片段什么时候取）当初都算到了 0026 ⇒ **先合的留 0026**；GTS-47 已于 2026-12-07 合并进来 ⇒ 那一篇**顺延成了 0034**（改文件名、正文与 SPEC 里的 `ADR-0026` 引用；0034 本来就在本表预留给它）。
   - 0027 归已合进主干的 GTS-45（准备发版 v0.1.0）；**0028 到 0033 归已合进主干的 GTS-46 / GTS-49 / GTS-50 / GTS-51 / GTS-53**（这一线是从老基线切出来的，编号跟 0026 / 0027 撞上了 ⇒ 合并时整体顺延到 0028 起）。
   - **0035 归 GTS-9**（不等别人表态也能重开一局，2026-12-06 已合进主干）：它从 0026 那条老基线切出来，直接撞上了 ⇒ 取 0034（已留给 GTS-47）之后的号。**下一个可用号是 0041**（0034 与 0035 都被占了；此后本分支一路取到 0040）。
4. **0034 的来历**：这一篇（`gts-47-chorus-prefetch` 分支）当初算成了 0026 ⇒ 主干那边 0026 已归 GTS-25（聊天里的歌名脱敏）、0027 归 GTS-45（版本与更新记录）、0028–0033 归 GTS-46/49/50/51/53 ⇒ 按第 2 条**整体顺延到 0034**（主干已把 0034 预留给本分支）。
5. **0035 归 GTS-9**（不等别人表态也能重开一局，2026-12-06 已合进主干）：本分支那两篇原先算成了 0035 与 0036 ⇒ 撞号 ⇒ 按第 2 条**整体顺延**（0035 → 0036、0036 → 0037），文件、正文、SPEC、代码与测试注释里的 `ADR-NNNN` 一起改掉。
6. **0036 的来历**：本分支上接着 ADR-0034 取的号（下一首的排期分两个时机报）—— 原先算成 0035，因 0035 归 GTS-9 而顺延到 0036。
7. **0037 的来历**：本分支上再接着取的号 —— 原先算成 0036（随 0035 一起顺延过来），那一版写的是「音频请求不许卡住这一轮」，**2026-12-06 用户拍板推翻**（服务端的两道门要留着，去掉的是换歌后那 1 秒留白），这一版改成「倒计时数完就出声」。
8. **0038 的来历**：本分支上再接着取的号（任何时候都不弹加载遮罩）—— 上一版 0037 里混着的「遮罩」那半条拆出来单独成篇。
9. **0039 的来历**：本分支上再接着取的号（资源流水线 + 三段起点一起定 + 换歌的门只等第 1 段 + `/loaded` 带 part）—— 用户 2026-12-06 拍板：「进入揭底后就立即依次进行 …… 第1首封面、第2首第1段、第2首第1段已加载、…… 、第2首副歌已加载。整个获取数据的过程不打断倒计时，也不受倒计时影响。倒计时结束后，只要第2首第1段已加载，就立即开始播放」。它**取代 ADR-0034**（下一首的副歌片段改到揭底时的流水线里取）。
10. **0040 的来历**：本分支上再接着取的号（切片模式不报副歌起点 + 「加载好」的去重键去掉「用途」这一维 + 只有第 1 段触发落盘与广播）—— 用户 2026-12-06 看实测请求清单时问：「`/chorus` 这个请求的作用具体是什么，我看服务端不用等这个请求也可以拿到副歌片段，它是必须的吗？」「倒计时结束进入第二首歌的猜歌页的时候，接连发了 3 个 `/loaded` 请求，而相同的请求在上一首歌的副歌片段不是已经发送过了吗」⇒ 用户拍板「切片模式不发、整首模式照发」「去重键去掉「用途」这一维」「只有第 1 段触发落盘和广播」。它**取代 ADR-0036 里「副歌起点在换歌倒计时里报」那一条**。
