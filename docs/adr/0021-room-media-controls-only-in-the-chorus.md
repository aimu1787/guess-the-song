# 房间页的系统媒体控制只在副歌阶段有反应

> **后来（ADR-0025）**：本文的前提句「单机页的『暂停』就是『停掉这一段』」已被取代 —— 单机页的播放键改成了真暂停 / 继续（ADR-0025）。本文关于**房间页**的决定不变：房间页递自己的一套动作表，只在副歌阶段有反应。

GTS-29：房间页（`solo.html` / `bid.html`）跟单机页共用 `js/player.js`，也就共用了播放器那一套 `navigator.mediaSession` 的动作处理器（`js/player.js` 的 `bind()`：播放 → 放当前段、暂停 → `stopPlayback()`、停止 → `stopPlayback()`、上一首 / 下一首 → 换歌）。这套在单机页是对的（那里「暂停」就是「停掉这一段」，「下一首」就是抽下一首；单机页那部分后来由 ADR-0025 改掉了）；搬到房间页就全错位了：

- 锁屏上按「暂停」→ `stopPlayback()` 把正在循环的副歌收掉，而副歌看门狗 1.5 秒后又从副歌开头把它拉起来 ⇒ 按了等于没按；
- 锁屏上按「下一首」→ `nextSong()` → `loadSong()` 里写 `els.next.disabled`，房间页根本没有 `els.next` ⇒ TypeError；
- 锁屏上按「上一首」→ `prevSong()`，房间里没有「上一首」这回事，空转。

定了：**房间页往播放器里递一套自己的动作**，这套动作**只在副歌阶段有反应**。

- **暂停 / 继续**：跟页面上那颗「暂停副歌」按钮是**同一个显式状态**（`chorusPaused` + `pausedSongId`，见 `js/room-page/SPEC.md` 不变量 11）。锁屏上按「暂停」＝按了页面那颗按钮；按「继续」从原处接着放（副歌放完照旧循环）。只作用本机。
- **停止**：副歌阶段＝「暂停」（同一个状态，可以恢复）。
- **下一首**：＝房间里的「进入下一首」，**只做「准备」这一个方向**（服务端收 `{"ready": true}`，幂等）。已经准备好了 ⇒ 当没按。**这一首还没加载完（`iLoaded === false`）也照样发** —— 页面上那颗按钮早就不被加载状态锁住了（ADR-0017：中途加入的人本来就没参与这一首，不该被卡在这儿、也卡不住别人；服务端只等「这一首里的人」），锁屏上的键跟按钮看同一份口径 ⇒ 按钮能点它就发（不然又变成「按了等于没按」）。判据跟页面上那颗按钮同一份（`js/room-page/ready-action.mjs`）。
- **上一首**：房间页不提供（`previoustrack` 卸掉）。
- **播放 / 暂停 / 停止在别的相位一律不响**（handler 空实现）：猜歌、结算、大厅里按了锁屏，什么都不发生，音频照放，不弹提示。
- **别的相位里「下一首」那个键藏掉**（把 handler 卸了，UA 就不显示那个键）；「播放 / 暂停」两个键**任何相位都留着**（不注册 ⇒ 浏览器会接管那个键的默认动作，可能把正在响的音频停掉）。

## 浏览器那边的事实依据

（2026-12-05 查证：规范 [Media Session API](https://www.w3.org/TR/mediasession/) §4.4、
MDN、web.dev《About the Media Session API》、WebKit 与 Chromium 的源码。）

- **注册了 handler 就等于接管了那个键**：规范说「若没有为当前媒体会话提供 play / pause 的处理器，
  建议 UA 实现一个默认处理器」；WebKit 的 `MediaSession::callActionHandler()` 在没有 handler 时
  直接把遥控命令交给媒体元素（`didReceiveRemoteControlCommand`），Chromium 也把 play / pause / stop
  当作默认动作（`media_session_impl.cc`）。⇒ **不注册 ⇒ 浏览器会接管那个键的默认动作，可能把正在响的音频停掉**
  （这正是「播放 / 暂停 / 停止」任何相位都要注册的原因）；
  **注册了 ⇒ UA 的默认动作关闭，我们的回调必须自己动那个元素**（`pauseChorus()` 里 `audio.pause()`、
  `resumeChorus()` 里 `audio.play()`，两处都在）。
- **非副歌相位「按了不响」靠的是回调不做事，不是藏按钮**：`playbackState = 'none'` 只是给 UA 的提示，
  iOS 不会因此收起控制条（WebKit 内部另有 `allowsNowPlayingControlsVisibility` 标志，没有对外的 API）。
  真正会让某个键消失的是**把那个 handler 卸掉**（`setActionHandler('nexttrack', null)`）⇒
  「下一首」那个键在非副歌相位会真的不显示，其余键照旧在（点了什么也不发生，音频照放）。
- **锁屏上的「继续」不会被自动播放策略拦**：规范 §4.4 规定动作回调结束时执行「激活通知」步骤；
  Blink 里 `play`（以及 `nexttrack` 等）会通知用户激活，`pause` / `stop` 不给激活但也不需要。
  WebKit 同理（WebKit bug 225875，2021 年修好）。⇒ 锁屏「继续」里的 `audio.play()` 是被允许的，
  状态行那句「浏览器拦下了自动播放」只是兜底。
- **支持面**：iOS / iPadOS 15 起才有 `navigator.mediaSession`（`setActionHandler`；`MediaMetadata`
  caniuse 口径是 14 起，但 Safari 15 的发行说明只提到 MediaSession，14 存疑）；Android Chrome 73 起有
  `setActionHandler`。⇒ 老系统上这套东西压根不存在，代码里「没有 `mediaSession` 就什么都不做」那条路径就是给它们的。
- **iOS 肯显示控制条的前提**（`MediaElementSession.cpp` 的 `canShowControlsManager()`）：音频元素没静音、
  在页面里、没报错、**时长大于 0.95 秒**，或者已经设了 `navigator.mediaSession.metadata`；
  还需要页面可见、并且有过用户手势。副歌片段 45 秒（`js/chorus-core.js` 的 `CHORUS_LEN`）、页面进房间就有手势、`metadata` 在 `updateMediaSession()`
  里设好 ⇒ 条件都满足。
- **iOS 上没有「停止」那个按钮**（只有播放 / 暂停 / 快进 / 上一首 / 下一首）⇒ 「停止 = 暂停」这条
  只对别的平台（Android、桌面）有意义，副歌阶段的语义不变。
- **Android 要出媒体通知**，页面得持有音频焦点、且媒体时长至少 5 秒（Chromium `MediaSessionImpl::IsControllable()`）⇒ 副歌片段够。

## Considered Options

- **什么都不做**（锁屏上那排键对房间页无效）：省事，但手机上副歌正响着、锁屏上那颗「暂停」按下去没反应，是最招人烦的一种坏。GTS-29 报的就是这个。
- **锁屏的暂停直接去动 `audio.paused`**：看着最省事，但副歌的暂停在本项目里是**显式状态**（不看 `audio.paused`：循环换段那一瞬音频正好是暂停的，拿它反推会把「继续」显示错，而且看门狗会立刻把副歌拉回来）。锁屏与页面按钮必须是同一个状态，否则两处会互相打脸。
- **锁屏的「下一首」做成开关**（再按一下收回准备）：页面上那颗按钮本来就是开关，两处都做成开关最省事；但锁屏上误按「收回准备」很难察觉（没有页面上的文字提示），而误按「准备」是幂等的、没有副作用 ⇒ 锁屏那个键只做「准备」这一个方向。
- **锁屏的「下一首」做成「跳过这一首」**：房间里没有「跳过」这个概念（下一首是服务端按顺序定的、要所有人准备好才切），要另造服务端语义，超出这条改动的范围。
- **把「上一首」也接上**（回到上一首）：房间是多人一起猜的一局，房间里没有「上一首」；接上只能做成「回到大厅」之类的别的东西，那是另一个动作。
- **让非副歌阶段的锁屏键也做点什么**（比如猜歌阶段按暂停＝暂停当前段）：会跟「猜歌阶段不许有加载遮罩、音频照放」那套节奏打架，而且一个页面上有两套「暂停」语义更难解释。统一成「只在副歌阶段有反应」。

## Consequences

- `js/player.js` 多一个注入口 `setMediaActions(actions)`：**递了就用递进来的，没递就是单机页原来那套** ⇒ 房间页不用管单机页的锁屏行为。（单机页那套后来由 ADR-0025 改了：它的「暂停」现在是真暂停，不是停掉这一段。）
- 房间页的动作表在 `js/room-page/media-session.mjs`（纯逻辑：不起浏览器就能测）；它按相位换表（副歌阶段才装「下一首」）。
- 副歌运行时（`js/room-page/chorus.mjs`）的 `toggleChorusPause()` 拆成 `pauseChorus()` / `resumeChorus()` 两半 + 原来的开关：**清标志的地方仍然只有一处**（`resumeChorus()` 里），页面按钮与锁屏共用它。
- 「进入下一首」的判据（谁准备好了）抽成 `js/room-page/members.mjs` + `js/room-page/ready-action.mjs`，页面按钮与锁屏键看的是同一份口径。
- 从锁屏「继续」时若被浏览器的自动播放策略拦下，状态行说明一句（页面按钮那条路原来是静默吞掉的，现在两边共用这一句）。
- 暂停与「准备」都只作用本机：暂停不上报服务端；「准备」照旧走服务端（那是房间的事）。
