# 一首歌读不出来：从「列出来就算数」改成「读得出来才算数」

> **两处已被 ADR-0046 改掉**（下面这份保留原样，取代关系见各处标注）：
> ① 「客户端拿到 502 ⇒ 整首回落、装歌走整首兜底」那一半 —— **整首那条路已经没有了**（ffmpeg 是硬依赖，服务不会把整首代理给片段地址）⇒ 现在是「这一段取不到 ⇒ 这一轮不出声」。
> ② 「不把整首 fallback 一起砍掉：那种情况是有声音的」那个理由 —— 服务端硬依赖 ffmpeg ⇒ 不存在「服务端没装 ffmpeg 的降级形态」⇒ 这个顾虑不成立。
> **其余全部仍然有效**：`clipDead`（502 ⇒ 这一首的其余段一次都不再问）、服务端只用 DAV 给的那一段做路径、`readable` 判据、抽到读不出来的换一首、`tools/library-check.mjs` 体检。

线上（房间 `cee89ebd`、歌号 `c869196129cd3a0e`）有一首歌是这么坏的：

```
?info=1    → 200 {"clip":true,"total":null,"chorusAt":null}
?t=0&d=3   → 502 {"ok":false,"error":"切不出这一段：文件读不到，或者不是音频"}
（整首）    → 404 正文是上游 DAV 的 "Not Found"
cover      → 404 "no cover"
```

同房间另外两首一切正常。而房间日志里那一轮是这样：

```
第 1 段：从 0:00 开始，每人 3 秒（一题 45 秒）
还不知道这首歌有多长，先从头放（长度读出来以后会换一段）
第 2 段：换成从 0:00 开始 / 第 3 段：换成从 0:00 开始
没人答对，公布答案 → 即将进入下一首
等 宋哥太强、啊 把下一首取下来再换歌
等太久了，先换下一首，到了再接着加载      ← AWAIT_LOAD_MS 8 秒
```

⇒ **那一整轮是静音的**（三个段起点全被定成 0:00，因为没有时长），而且客户端的流水线把每一段都重试 3 次（`PIPE_MAX_TRIES` × `PIPE_RETRY_MS` = 20 秒），换歌那道门就硬等到 8 秒超时。

## 两个根因，一个是我们的 bug

**一、路径被编码了两次（我们的 bug）。** `server/dav-proxy.mjs` 的 `davListFiles` 从 PROPFIND 的 `href` 里解文件名：

```js
let p; try { p = decodeURIComponent(href.split('?')[0]); } catch { p = href; }
```

文件名不是 UTF-8（NAS 上 GBK / Big5 上传的老文件很多）时 `decodeURIComponent` 抛 `URIError` ⇒ 退回**原始 href** ⇒ `rel` 里留着 `%C4%E3`；真正请求时 `encodeRel` 再把 `%` 编成 `%25` ⇒ 路径成了 `%25C4%25E3…` ⇒ **必然 404**。12 行脚本复现：

```
decodeURIComponent 抛错 → URIError
得到的 rel = "%C4%E3%BA%C3%CC%FD.mp3"
再请求时拼出的路径 = http://nas.local/music/%25C4%25E3%25BA%25C3%25CC%25FD.mp3
```

这类文件在 NAS 与任何播放器里都是好的 —— **只有我们读不到**。

**一之半、名字里的 `&` 是 XML 实体（同一个 bug 的第二张脸）。** 曲库里还有一首 `梦醒时分 - 伍佰 & China Blue.mp3` —— PROPFIND 的 href 里 `&` 写作 `&amp;`，我们把 href 当普通字符串取出来，`rel` 于是成了 `伍佰 &amp; China Blue`，请求时 `&` 编成 `%26`、后面还跟着字面 `amp;` ⇒ 同样永远 404。所以 href 要**先解 XML 实体、再做百分号解码**（顺序反了就是双重编码）；`&#38;` / `&#x26;` 这类数字实体一样要解，且**只解一层**（名字里本来就写着 `&amp;` 的文件不能被吃掉）。

**二、「读不出来」与「没有标签」长得一模一样。** `davReadTitle` 内部 `try { … } catch {}` 全吞，永远返回 `{title:'',artist:'',album:'',year:0,duration:0,order:''}`；`js/room/songs.mjs` 的 `readSongMeta` 也把失败当 `null`（注释：「宁可偶尔抽到短歌，也不能因为一次 DAV 抖动把房间卡在抽歌上」）。⇒ 抽歌那一步**分辨不出死文件**，于是照抽不误。

## 定了什么

0. **href 先解 XML 实体。** `unescapeXml()`（命名实体 + 两种数字实体，一层），解完再百分号解码。
1. **请求路径用「它自己的那一段」。** `davListFiles` 遇到解不成 UTF-8 的 href 时，把 `rel → 原始 href 路径` 记进 `RAW_PATH` 表（上限 5000 条，含派生出来的 `.json` 侧车与 `.jpg` 封面），此后所有请求路径都走 `davPathOf(rel)`：表里有就原样用，否则 `encodeRel(rel)`。**不是**靠「认出 %XX」——文件名里可能真有字面 `%41`。
2. **歌名单独解一次，只影响显示。** `displayRel(rel)` 对解不成 UTF-8 的名字按百分号字节用 `TextDecoder('gbk', {fatal:false})` 试一次；`davReadTitle` 的文件名 stem 与各处日志都用它。
3. **`davReadTitle` 多报一个 `readable`。** `davRead` 成功 ⇒ `readable: true`；一个字节都读不到 ⇒ `readable: false`。区分开了，上层才有得选。
4. **抽到读不出来的歌就换一首。** `pickSong` 读到 `readable === false` ⇒ 记黑名单（`ctx.caches.badFiles`，**10 分钟**过期 —— DAV 抖一下不该永久拉黑）、把这首从候选里删掉、写房间日志「曲库里这首读不出来，换一首：<歌名>」、重新抽（最多 `MAX_PICK_TRIES` 次）。`chooseSongRel` 与兜底分支也要过滤黑名单，否则会「抽到 → 退回 → 又抽到同一个」死循环。
5. **下一首也一样。** `planNextSongSegments` 读到 `readable === false` ⇒ 记黑名单 + 写日志 + `repickNextSong(room)`（清掉 `nextSongRel/Id/Duration` 与三个起点、从 `usedSongs` 与 `songs` 撤回、重新 `prepareNextSong`；最多 3 次）。
6. **客户端不再为坏文件反复重试。** 片段请求回 **502**（服务端说过这一首切不出来）⇒ 记进 `clipDead`（与 ADR-0041 的 `clipGone` 分开：502 不代表服务端不认这个歌号，整首回落那条路还留着）⇒ 这一首的其余段**一次都不再问**，装歌时直接走整首兜底。以前是每一段重试 3 次，白白占掉 20 秒与两个 ffmpeg 名额。
7. **体检脚本 `tools/library-check.mjs`。** 在能连到 DAV 的机器上（部署机最省事）跑一次，列出三类：读不出来的（会 502/404）、读得出但没歌名没时长的、文件名不是 UTF-8 的。

## 为什么

- **静音的一轮比报错的一轮糟**：报错至少看得见；静音要等玩家自己发现「怎么没声音」。
- **抽歌那一步不能只信 PROPFIND**：它证明「这个路径在目录里」，不证明「GET 得出来」。而猜歌要的是后者。
- **10 分钟过期而不是永久**：判据是「我读不到」这一事实，不是「文件坏了」这个判断 —— NAS 可能正在同步、权限可能刚改回来、网线可能刚插好。
- **不把整首 fallback 一起砍掉**：502 的那一类里还有一种「服务端没装 ffmpeg」的降级形态（整首代理），那是有声音的；砍掉它就等于把能放的歌也判死。

## Considered Options

- **只在 `readSongMeta` 里把异常记下来、不重抽** —— 否决。房间日志会写出原因，但那一轮照样静音；用户要的是「不要出现这种局」。
- **抽到读不出来的就直接判整局失败（报错回大厅）** —— 否决。曲库里一个坏文件不该拦住一整局；换一首就够。
- **永久拉黑坏文件** —— 否决。判据是「这次读不到」，NAS 同步完就恢复了；写进磁盘还会让人换硬盘后忘记清。
- **不改路径编码，改成「列库时把非 UTF-8 的条目直接剔除」** —— 否决。那是把用户的歌藏起来（曲库自检会说 261 首，主人永远不知道少了哪三个）。
- **客户端拿到 502 就整首回落，但其余段继续重试** —— 否决（就是现在的行为）。20 秒的空转正好横跨换歌那道门。

## Consequences

- `server/dav-proxy.mjs` 新增 `davPathOf` / `isRawRel` / `displayRel`，`proxyDav` / `davRead` / `davExists` / `davSend` / `duration.mjs` / `corrections.mjs` 全部改用它；`RAW_PATH` 是一张进程内的表，进程重启后由第一次 PROPFIND 重新填上（起手没有它就退回 `encodeRel`，也就是旧行为）。
- `js/room/songs.mjs` 多了 `knownBad` / `markBad` / `nameOf` 与 `BAD_FILE_TTL_MS`、`MAX_NEXT_REPICKS`；`pickSong` 的循环多一条出口（`badPicks >= MAX_PICK_TRIES` ⇒ 这一首放着并写日志）。
- 曲库里全是坏文件时**不许卡死**：写日志「读不出来的歌太多，这一首先放着（可能不会有声音）」然后照常开局 —— 静音的一轮总比开不了局强。
- 房间日志会多出「曲库里这首读不出来，换一首：…」「下一首读不出来，换一首：…」两句：出问题时第一眼看的就是它。
- 体检脚本放在 `tools/`（与发版脚本同一层），零依赖、直接 `node tools/library-check.mjs`。
