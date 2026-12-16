---
id: guess-the-song-server
type: module-design
status: active
title: HTTP 服务层（server/）
parent: guess-the-song-goal
tags: [http, static-whitelist, dav-proxy]
---

# HTTP 服务层（server/）

本文件拥有 Node 侧传输层的契约：从 `createServer` 拿到 `(req, res)` 之后的一切 —— 路由、静态文件、WebDAV 代理、房间 API 的转手、设备端环境。业务规则不在这里。
本文档引用的代码位置实测于 `f60a43c` 树。

## 职责与边界

| 文件 | 职责 |
|---|---|
| `serve.mjs` | 唯一启动入口（空依赖 ESM，无框架）：读环境 → 建库 → 建房间门面 → 建路由 → `listen`。行数上限见 `MAX_SERVE_BOOTSTRAP`（现值不抄） |
| `server/env.mjs` | `loadDotEnv(dir)`、`readConfig({argv, env})`：把 argv / 环境变量收敛成一个配置对象。顶层零副作用 |
| `server/router.mjs` | 路由表与分派（13 条 route，顺序敏感）；`createRouter({...})` → `{handle}`，顶层零副作用 |
| `server/static.mjs` | 静态文件：类型表、白名单、穿越守卫、404/403 文案 |
| `server/dav-proxy.mjs` | WebDAV 上游助手：`readBody` / `fetchUpstream` / `fetchRetry` / `proxyDav` / `davRead` / `davListFiles` / `davSend` / `davPathOf` / `displayRel` / `coverCandidates` / `looksLikeWav` … |
| `server/dav-session.mjs` | `createSessionStore({davEnv, dav})` → 会话表 + `sendSessionExpired(res)`（410 `session expired`） |
| `server/rooms-http.mjs` | `handleRoomHttp({req, res, url, roomStore, getSession, sendSessionExpired})`：把 `/api/room*` 交给房间门面 |
| `server/scrape.mjs` | 外部元数据抓取的限速与来源健康度 |
| `server/corrections.mjs` | 纠错面（ADR-0022）：`createCorrectionsApi({store, roomStore, getSession, sendSessionExpired})` → `{submit, list, apply, ignore}` |
| `server/playlists.mjs` | 歌单面（ADR-0049）：`createPlaylistsApi({store, createSession, getSession, sendSessionExpired, adminKey})` → `{handle, resolvePlaylist, filterToLibrary}`；系统歌单生成/元数据增量扫描、自定义歌单 CRUD、管理口令强制删除 |
| `server/clip.mjs` | 房间音频的切片层（ADR-0042 / ADR-0045）：参数解析、切片生成、片段缓存、副歌起点。接线点只有 `server/rooms-http.mjs` 一处 |
| `server/song-cache.mjs` | 整曲缓存（ADR-0045）：整首音频与 `.info.json` 落在 `CACHE_DIR`，按曲库分目录；到期与超量按最后使用时间清 |
| `server/duration.mjs` | 服务端自己拿歌长：`songDurationFor()`（info 缓存 → ffprobe 探测 → 不知道）、`probeRemoteDuration()`（只读文件头的远程探测，2 秒超时）。见本文件「## 服务端自己拿歌长」 |

边界：

- **不 import `js/room/**`**：房间门面由 `serve.mjs` 注入（`roomStore` 形参），`server/` 对房间只认 `handle(req, res)` 这一个面。对 `js/` 的 import 只有两处：`js/tags.js` + `js/util.js`（`server/dav-proxy.mjs:5-6`，都是纯函数助手，无状态、无 DOM）；要引第三个共享件先登记到 `SPEC.md` 的依赖边表。
- **单向依赖不成环**：`router` → `{dav-proxy, scrape, rooms-http, static}`；`rooms-http` → `dav-proxy`（不反向）；`dav-session` 不 import `router`。
- **顶层零副作用**：每个 `server/*.mjs` 都不读 `.env`、不改 `process.env`、不在模块作用域建 `Map`/`Set`、不取 `Date.now()`、不监听端口 —— 顺序表与会话表都建在 `createXxx` 的闭包里。想「顺手缓存一下」就破了这条。
- 不碰 DOM / `window`；不直接 `fs` 读静态文件目录以外的东西（`data/` 由 `js/store.mjs` 管）。
- 不改房间状态：HTTP 状态码与响应体由房间层返回的 `{status, body}` 决定，这一层只搬运与兜底。

## 对外接口

启动序列（`serve.mjs`，顺序不可换）：

1. `loadDotEnv(root)`（`serve.mjs:27`）—— 先把 `.env` 写进 `process.env`，再交给 `readConfig`，颠倒就白读。
2. `readConfig()`（`serve.mjs:28`）→ `{port, host, davEnv, davEnvOn, dbPath}`。
3. `openStore(DB_PATH)`（`serve.mjs:48`）→ `createRoomStore({createSession, dropSession, hasDefault, listFiles, readTitle}, store)`（`serve.mjs:54`）。
4. `process.on('uncaughtException')` / `('unhandledRejection')` 两个监听（`serve.mjs` 的容错段）：只打日志、不退出。
5. `setInterval(() => roomStore.tick().catch(() => {}), 400).unref?.()`（`serve.mjs:70`）—— 挂空时钟推进器，`.unref()` 让进程能正常退出。
6. `roomStore.restore()`（`serve.mjs:72`）—— 冷启动把落盘的房间读回内存。
7. `createRouter({version, davEnv, davEnvOn, createSession, dropSession, getSession, sendSessionExpired, roomStore, root})`（`serve.mjs:77`）→ `{handle}`。
8. `createServer(async (req, res) => { try { if (!(await router.handle(req, res))) 404 } catch { 404 } }).listen(port, host, ...)`（`serve.mjs:89-98`）。

路由表（`server/router.mjs:36` 起，顺序即优先级）：

| # | route id | 匹配 | 出处 |
|---|---|---|---|
| 1 | `/version` | `pathname === '/version'`（不判方法） | `server/router.mjs:38` |
| 2 | `GET /dav/config` | `GET /dav/config`（`davEnvOn` 关时返回关闭态） | `server/router.mjs:47` |
| 3 | `POST /dav/session` | 建会话（单机模式下带 `env:false`，用页面填的地址） | `server/router.mjs:64` |
| 4 | `DELETE /dav/session/<sid>` | 删会话 | `server/router.mjs:82` |
| 5 | `/dav/<32hex>` | WebDAV 代理（`DAV_SID_RE`；未命中 410 `session expired`） | `server/router.mjs:92` |
| 6 | `/scrape` | 外部元数据抓取 | `server/router.mjs:118` |
| 7 | `/api/room*` | 房间 API（**复数 fall-through 是设计的**：未消费则继续往下走） | `server/router.mjs:160` |
| 8 | `GET /api/corrections` | 本曲库的纠错报告列表（要 `x-dav-sid`） | `server/router.mjs:172` |
| 9 | `POST /api/corrections` | 交一条纠错报告（房间客人 / 单机模式自己报） | `server/router.mjs:181` |
| 10 | `POST /api/corrections/apply` | 处理一条：改曲库里的 `<文件名>.json`（要 `x-dav-sid`） | `server/router.mjs:192` |
| 11 | `POST /api/corrections/ignore` | 忽略一条：作废这条报告（不改值，要 `x-dav-sid`） | `server/router.mjs:203` |
| 12 | `/api/playlists*` | 歌单面（ADR-0049）：列表/详情/扫描/自定义歌单增删改/强制删除；接线在 `server/playlists.mjs` | `server/playlists.mjs` |
| 13 | 静态文件族（终端兜底） | `match: () => true` | `server/router.mjs:203-204` |

分派语义（`server/router.mjs:181-192`）：`new URL(req.url, 'http://localhost')` → 顺序遍历 → `match(pathname, req)` 为假继续 → `await handle({req, res, url})`，返回 `true` = 已消费、立即 `return true`；返回 `false` = 继续下一条；表走完 `return false`，由 `serve.mjs` 落 404（外层 `catch` 也落 404）。**route 对象没有 `method` 字段，方法判定写在各自的 `match` 里。**

静态面（`server/static.mjs`）：`TYPES`（`:28`，扩展名 → content-type，键全小写、调用点归一）与 `STATIC_ALLOW`（`:64`，`{files: [...], prefixes: [...]}`，逐层 `Object.freeze`）是唯一白名单；判定在 `:74-75`。顺序钉死（`:79-81` 注释）：解码 → 目录补 `index.html` → 穿越守卫 403 → **无扩展名试 `.html`** → 白名单 404 → `stat`（ENOENT 再由兜底落 404）→ 读文件 → 200。穿越守卫用 `normalize(join(root, pathname))` 后比对 root（`:92`），白名单用 `relative(root, file)`（`:102`）。**改白名单等于改 HTTP 面契约**（跨切面不变量 · 5：HTTP 面冻结）。

**「无扩展名试 `.html`」这一步**（`server/static.mjs:97-106`，BL-24「URL 形态」的前置半步，2026-11-29）：相对路径末段不含 `.`（`extname(rel) === ''`）时先试 `${rel}.html`；候选落在 `STATIC_ALLOW` 里才改用它（`file` 与 `rel` 一起改），**仍走同一条「白名单 → stat → 读文件 → 200」**，不在这一步发包；否则原样继续 → 落到白名单那一步的 404。因此 `/solo` 与 `/solo.html` 逐字同体、`/index` ≡ `/index.html`、`/team` ≡ `/team.html`；`/js/player`、`/css/app`、`/nosuch` 仍 404（候选不在白名单或文件不存在），`/%2e%2e%2fSPEC.md` 仍 403（**403 守卫早于这一步**，穿越口径不变）。这一步**只扩「可达 URL 形态」，`STATIC_ALLOW` 的内容一个字未改**（`team.html` → `bid.html` 的改名仍归 BL-24，须先由 architect 棒改契约）。

**房间音频的切片参数**（`GET|HEAD /api/room/<8hex>/audio?song=<songId>`）：可选 query 参数 `info=1` / `t` / `d` 的形状与三态响应见本文件「## 切片音频端点（/audio 的 info 与 t/d）」的「端点」一节（端点形状表、400 判定顺序与 502 文案都在那一节）。实现全在 `server/clip.mjs`（`parseClipParams` / `serveInfo` / `serveClip`），接线点**只有一处**：`server/rooms-http.mjs` 在 audioM 命中后、`proxyDav` 之前分流；不带这三个参数的请求**逐字**走原来的 `proxyDav`（行为与没做切片时完全一致）。**ffmpeg 是硬依赖**（ADR-0046）：服务启动时探一次，探不到就起不来 —— 没有「没装 ffmpeg 就放整首」那条降级路。

## 不变量

1. **HTTP 面冻结**：13 条 route 的路径、方法、匹配顺序、状态码、响应体文案、响应头，以及 `STATIC_ALLOW` 的内容，都不许改。契约编号对应跨切面不变量 · 5（HTTP 面冻结）。
2. **顺序即语义**：`/api/room*` 必须在静态兜底之前，静态兜底必须 `match: () => true` 且排最后 —— 换位置会让某个族整体变 404。
3. **`server/` 不 import `js/room/**`**：房间门面只做形参注入；反向依赖会成环。
4. **顶层零副作用**：所有状态都建在 `createXxx` 闭包里；新增模块也要守。
5. **静态不泄露存在性**：白名单外一律 404（不管文件在不在），穿越 403；两处文案固定 `403 Forbidden` / `404 Not Found`。
6. **启动顺序固定**：`loadDotEnv` → `readConfig` → `openStore` → `createRoomStore` → `setInterval(tick)` → `restore()` → `createRouter` → `listen`。`tick` 的 400ms 间隔与 `.unref()` 都不许动（前者是房间时钟的最小粒度，后者是进程能退出的前提）。
7. **一个进程一份库**：`DB_PATH` 是**唯一不可重建的**持久化位置（房间状态、副歌起点、歌曲稳定 id、纠错报告、自定义歌单与扫描出的曲库元数据都在那几张表里）。两处缓存目录（`CLIP_DIR` 片段、`CACHE_DIR` 整曲与 info）**都是可重建的**：删了重来，服务端会重新算、重新下载 —— 不许把任何「算不出来就得完蛋」的东西放进缓存（ADR-0045）。
8. **缓存不进 SQLite**：片段（`*.mp3` / `*.part`）只写 `CLIP_DIR`（默认 `./data/clips`）；整曲与 `.info.json` 只写 `CACHE_DIR`（默认 `./data/cache`）；两处都不进 SQLite、不新增 KV 表、不改表结构。**唯一例外是歌单的曲库元数据缓存 `playlist_meta`（ADR-0049）**：它是歌单生成的输入、按曲库键存、删了下次扫描会重建；音视频缓存仍然不许进 SQLite。上限与淘汰口径见本文件「## 切片音频端点（/audio 的 info 与 t/d）」的「缓存」一节。

## WebDAV 代理与曲库读取

**为什么必须过本机代理**：`<audio>` 不能带 `Authorization` 头，而多数 NAS 的 WebDAV 不发 `Access-Control-Allow-Origin`，浏览器直接拉会失败。代理面就是三条：`POST /dav/session`（连一次，服务端在内存里存凭据、返会话号）、`/dav/<会话号>/<路径>`（转发并透传 `Range` → `206 + Content-Range`）、`DELETE /dav/session/<会话号>`（清凭据）。**只认已注册的会话号，不是开放代理；代理转发的那股音频流不落盘**（切片层的整曲缓存另算，见下面「## 切片音频端点」的「缓存」一节）。会话过期回 `410 session expired`。

- **客户端断开时把上游一起掐掉**：换歌时浏览器会放弃正在下载的媒体请求（abort），代理若只把响应管道关掉、自己这边断了，上游那半截下载会一直挂着（`Readable.fromWeb(...).pipe(res)` 在 `res` 提前关闭时不会销毁源流）→ NAS 上连接越积越多，播几十首后新歌再也取不回来，只能重启服务。现在 `res.on('close')` 且 `!res.writableEnded` 时 `stream.destroy()`（房间音频那条路径同样处理）。反复掐断请求后，服务端连着 NAS 的连接数必须回到 0。
- **不支持 `Range` 的服务器也能用**：有些 WebDAV 回 `200` + 整个文件 —— 读文件头时只读需要的字节（跳过开头、读够就 `cancel()`），不把几十兆整首拉下来；标签与内嵌封面照常读得到。
- **重试与退避**：上游 TLS 握手可能被间歇性掐断（`Client network socket disconnected before secure TLS connection was established`，几十秒后自愈，curl 也会失败）—— 代理退避重试、页面提示重试，属于外部环境问题。`serve.mjs` 的 `/dav` 代理曾因上游连接被掐断（`UND_ERR_SOCKET`）触发未捕获的流错误把整个服务挂掉；现在流与响应都挂 error 监听，掐断只让那一个请求失败。
- **自签证书的 NAS**：`DAV_INSECURE=1` 跳过 WebDAV 上游证书校验（家用 NAS 用 IP / 名字访问时必需）；默认不开。
- **网络请求都要有超时**（`AbortSignal.timeout`）：读文件头 20s、列目录 20s、取封面 20s、写回封面 60s、建会话 60s。NAS 卡住时宁可报错重试，也不要页面一直转。
- **WebDAV 上游请求：单次 5 秒、重试 3 次**（`server/dav-proxy.mjs` 的 `fetchUpstream()` / `fetchRetry()`）：曲库在局域网里，等一个响应头不该超过 5 秒 ⇒ 单次 5 秒、总共 3 次（最坏约 17 秒，含退避）。**5 秒只掐「等响应头」**：头到了之后音频可以慢慢流（掐在半路最难受）。原来的 25 秒 × 6 次（最坏两分半）太长 —— 曲库抽不出歌时，页面要空转两分半才报错。**一个例外**：切片分析要把**整首**读进来才切（`server/clip.mjs` 的 `davRead(sess, rel, '', 20000)`）⇒ 那一条放宽到 20 秒（跟上面「读文件头 20s」一个口径）—— NAS 慢一点就掐掉的话，切片直接失败（502）、这一段没声音：服务端不再有「放整首」那条降级路（ADR-0046）。
- **曲库扫描**：`PROPFIND` 递归列目录（`Depth: 1` 逐层下钻，并发 4），只收目录不逐首拉元数据；配好之后跑一遍**整库刮削**（并发 4，逐首 `Range: bytes=0-262143` 拉文件头），刮完才开放播放。
- **请求路径用它自己的那一段**（ADR-0048）：`davListFiles` 遇到 `decodeURIComponent` 解不成的 `href`（文件名不是 UTF-8 —— NAS 上 GBK / Big5 上传的老文件）时**不再退回去用原始 href**：那会让 `encodeRel` 把 `%` 再编成 `%25`，路径永远 404（线上事故：曲库 264 首里一首列得出、读不出，抽进房间那一轮静音）。改为把 `rel → 原始 href 路径` 记进进程内的 `RAW_PATH`（上限 5000 条，含派生的 `.json` 侧车与 `.jpg` 封面），此后所有请求路径都走 `davPathOf(rel)`：表里有就原样用，否则 `encodeRel(rel)`。**不靠「认出 %XX」判断**（文件名里可能真有字面 `%41`）。显示用的名字走 `displayRel(rel)`（按百分号字节用 `TextDecoder('gbk')` 试一次，只影响显示）。表在进程重启后由第一次 `PROPFIND` 重新填上；没有它就退回 `encodeRel`（旧行为）。
- **XML 实体先解、再解百分号**（ADR-0048）：PROPFIND 的 href 是 XML 文本，文件名里的 `&` `<` `>` `'` `"` 以实体出现（`&amp;` / `&#38;` / `&#x26;`）。`unescapeXml()` 解一层（数字实体先、命名实体后；只解一层 —— 名字里本来就写着 `&amp;` 的文件不能被吃掉），然后才 `decodeURIComponent`。顺序反了就是双重编码：线上 `梦醒时分 - 伍佰 & China Blue.mp3` 被读成 `伍佰 &amp; China Blue`，请求路径成了 `%26amp%3B`，永远 404。
- **`readTitle` 多报一个 `readable`**：`davRead` 成功为真、一个字节都读不到为假 ⇒ 上层才分得清「文件坏了」与「文件没标签」（两者在标签字段上长得一模一样：空歌名 + 0 时长）。房间侧据此跳过读不出来的歌（`js/room/SPEC.md`「读不出来的歌不进房间」）。
- **体检脚本 `tools/library-check.mjs`**：在能连到 DAV 的机器上跑一次，列出读不出来的 / 读得出但没歌名没时长的 / 文件名不是 UTF-8 的三类文件。`node tools/library-check.mjs`（从 `.env` 或环境变量取 `DAV_URL` / `DAV_USER` / `DAV_PASS`）。
- **缓存口径**：音频 / 封面 `cache-control: private, max-age=86400`（同一个文件浏览器要拿不止一次：媒体流一次、算副歌起点再一次 ⇒ 第二次本地命中，不再从 NAS 重下一遍）；**`.json` 侧车 `no-store`** —— 侧车是**会变的元数据**（主人随时能在纠错列表里改它），缓存一天就等于一天都看不到新值，页面看着像「纠错没生效」（ADR-0022）。客户端 `dav.fetchMeta()` 也跟着发 `cache: 'no-store'`（两边都不留旧副本）。

## 曲库元数据与刮削

服务端侧（`serve.mjs` 的 `davReadTitle()` / `davReadSidecar()`、`server/scrape.mjs` 的 `/scrape`）与浏览器侧（`js/dav.js` / `js/scrape.js`，只有单机页 import）是同一条契约的两半，改一边要核对另一边。

- **`davReadTitle()` 的返回值**：`{ title, artist, album, year, duration }`；来源依次是内嵌标签 → 曲库里写回的 `<文件名>.json`（`davReadSidecar()`）→ 留空交给房间按 `nameOrder` 拆文件名。返回前统一 `toSimplified()`，并把「歌手 == 歌名」的废话歌手清空。**`duration` 可能是「服务端探测出来的估计值」**（见下面「服务端自己拿歌长」）：那种情况下额外带一个 `durationEstimated: true`，房间侧靠它区分「精确值」与「估计值」。
- **次序自证**：`js/dav.js` 写 `<文件名>.json` 时带上 `order: nameOrder()`；`libIsStale(rel, lib)` 判断这份 json 是否过时（有 `order` 就比次序；没 `order` 时看三种老毛病：歌名和歌手一模一样、正好和文件名拆出来的两边反过来、里面还是繁体），过期时只认专辑 / 年代 / 时长 / 封面；`serve.mjs` 的 `davReadSidecar(sess, rel, order)` 做同样的判断。
- **标签解析**：ID3v2.2/2.3/2.4（`TIT2` / `TPE1` / `TALB` / `TDRC` / `TYER` + `APIC`）、MP4 `moov/udta/meta/ilst`（`©nam` / `©ART` / `©alb` + `covr`）、FLAC（`STREAMINFO` 时长 + `VORBIS_COMMENT` + `PICTURE`）。**FLAC 要按 metadata block 精确取**（先读 4 字节 block 头拿长度，再单独取注释块与封面块）—— 内嵌封面常有几 MB，一次拉 256 KB 会截断，截断的图浏览器解不出来（看着像「有封面却没显示」），而且因为「找到封面了」就不会再走线上刮削；mp3 同理：APIC 帧被截断时不当成有封面（交给线上刮）。
- **Jamendo 音源的元数据字段**：`api.jamendo.com` 返回 `album_name` / `artist_name` / `image` / `releaseDate`（另见全小写的 `releasedate`，两种都读）；年代徽章的区间（如 `2000-2010`）由发行年份推出。字段名与 CORS 头按官方文档核对，整曲路径尚未用真实 `client_id` 端到端跑过（BL-21）。
- **刮削先读缓存**：`davSongMeta()` 第一步查 localStorage（`guess-the-song.dav.meta`），缓存里有歌名且标记「已刮过」就直接返回、不发任何联网请求；封面按缓存里记的侧车文件名从曲库取（只走 NAS），都没有才拉一次文件头找内嵌封面；缓存里缺年代 / 专辑 / 封面时才联网补那几项 —— 同一个曲库第二次打开时 iTunes 请求数为 0。
- **重新扫描的顺序**：先问曲库「这首旁边有 `<文件名>.json` 吗」（GET 一次）→ 有就跳过、只把曲库信息同步到本机缓存；没有才走「内嵌标签 → 曲库 json → 只有缺歌名 / 专辑 / 年代 / 封面时才联网刮」；**判据是曲库而不是本机缓存**，换浏览器打开同一曲库也是 0 次联网。
- **「重新刮削」按钮 = 完全重来**：不管曲库有没有 json，每首都重新取标签 + 联网刮一次，歌名 / 专辑 / 年代 / 封面盖掉旧的并写回（封面重新下载写回，原来刮不到时旧封面文件不动）；**歌手不覆盖**（iTunes 常给英文名，文件名里的中文歌手名更有用）；联网用文件名里的「歌手 - 歌名」搜，不拿上次刮到的名字再搜（越搜越偏）。
- **写回**：每首旁边一份 `<文件名>.json`（歌名 / 歌手 / 专辑 / 年代 / 时长 / 封面文件名 / `fromFile` 标记 / 写入时间）；`fromFile: true` = 这份里的歌名 / 歌手是**拿文件名猜的**（可能猜反，不可信）；主人手动纠过的那份是 `by:'manual'` + `fromFile:false`（主人的值最准，客户端不许盖回去，见 ADR-0022）；封面每首一份 `<文件名>.jpg`，文件夹里再补一张 `cover.jpg` 当代表封面（没有自己封面的歌用代表封面复制一份成自己的，json 指向自己那份，**不会出现一堆 json 都写 `cover.jpg`**）；写不回去（NAS 只读 / `PUT` 403）就存 localStorage 并在状态行说明。
- **读侧车**：侧车读不出来（NAS 抖动 / 超时 / 会话过期）时**不退回 mp3 内嵌的旧标签**（那是改之前的歌名 ⇒ 看着像纠错没生效）⇒ 用本机缓存里「上次看到的值」，并在状态行说明；同时读侧车会重试几次（`dav.fetchMeta()`），会话过期（`410`）则重建会话再试一次。
- **封面查找顺序**：内嵌 → 本机缓存 → 这首歌自己的侧车（`<文件名>.jpg` / `<歌名>.jpg`）→ 曲库 json 里记的封面 → 线上刮削（并写回曲库）→ 文件夹代表封面（`cover.jpg` / `folder.jpg` / `front.jpg` / `album.jpg`）。代表封面放最后，否则会挡住这首歌本该刮到的封面。
- **三个刮削源自动换着试**：iTunes → QQ 音乐 → 网易云。iTunes 搜索接口在很多网络（尤其国内）会 403 或卡住 → 刮削走本机 `/scrape`，**由服务端按顺序换源**；某个源整个用不了（403 / 超时）记下来（10 分钟内失效），后面几首直接跳过；服务端限速（iTunes 700ms、QQ / 网易云 250ms），每首歌最多试 4 次。**刮削在服务端做**：用跑 `serve.mjs` 那台机器的网络，不受浏览器跨域限制。
- **中文歌优先问简中曲库**：`/scrape` 在 `source=auto` 时由 `scrapeOrderFor(term)` 决定顺序 —— 关键词带汉字（`/[\u3400-\u9fff]/`）走 `['qq','netease','itunes']`，否则 `['itunes','qq','netease']`（iTunes 的中文条目几乎都是繁体、歌手还是英文名；QQ / 网易云给的就是简体，歌手 / 专辑 / 年份都齐）。客户端 `scrapeMeta()` 先不带 `source` 让服务端挑，再按语言点名 `qq` / `netease` 或 `itunes` 兜底；`scrapePick()` 在多个同名候选里优先挑「歌名和歌手都是简体、且歌手对得上」的那条。
- **文本比较要 Unicode 化**：`normText()` 用 `\p{P}\p{S}` 剔标点而不是 `\W`（否则汉字会被当符号抹掉，中文歌名永远匹配不上，线上刮削对中文曲库等于失效）；比较前先做繁简归一（ICU `Traditional-Simplified` 转出的 2853 对），iTunes 的中文条目多是繁体（「拆東牆」「蘇格拉沒有底」）。两招合起来把真实曲库里 4 首刮不到的歌救回 3 首（惠化洞在 iTunes 上没有任何条目，救不回）。

## 歌单面（/api/playlists，ADR-0049）

歌单存在服务端 SQLite、按**曲库键**（会话 base URL 的路径部分，与纠错面 `libraryKeyOfUrl` 同一口径）归属；没有账号，读/选用不限，自定义歌单的改删只认创建者（建房/建单时页面给的浏览器玩家身份 `clientId`，即 localStorage `guess-the-song.client-id`）。曲库上下文来自头 `x-dav-sid`（指向一个 DAV 会话）；`POST /api/playlists/connect` 供建房页在还没有会话时开一个（body `{dav?}`，走 `createSession(body.dav || {}, {env: true})`；环境变量没配 DAV 且 body 没给地址/连不上 ⇒ 400（带原因））。

路由（全部由 `server/playlists.mjs` 的 `handle` 按 pathname/method 分派）：

- `POST /api/playlists/connect` ⇒ `200 {ok:true, sid, libraryKey}`。
- `GET /api/playlists`（要 `x-dav-sid`）⇒ `200 {ok:true, libraryKey, scanning, scan:{state,done,total,error?}, playlists}`。`playlists` 每项 `{id,name,kind:'system'|'custom',creatorId?,count}`，顺序固定为：自定义歌单 → 年代歌单（按起始年）→ 歌手歌单（按名字）。**进入时触发一次增量扫描**（见下）；扫描没完成时 `scanning:true`，已完成时 `scan.state === 'ready'`。系统歌单只在元数据缓存齐全时列出当前能生成的，扫描中可以先返回已有缓存生成的歌单。
- `POST /api/playlists/scan`（要 `x-dav-sid`）⇒ `200 {ok:true}`，强制开始/继续一次增量扫描（不等待它完成；页面轮询 `GET /api/playlists` 看 `scanning`）。
- `GET /api/playlists/:id`（要 `x-dav-sid`）⇒ `200 {ok:true, playlist:{id,name,kind,creatorId?,songs:[{rel,title,artist,year,missing}]}}`；`missing:true` = 该 rel 已不在当前曲库列表里（成员保留、抽歌跳过）；系统歌单 id 形如 `sys:artist:<归一化歌手>` / `sys:decade:<起始年>`，即时从 `playlist_meta` 生成；自定义 id 形如 `pl_<16hex>`。找不到 ⇒ 404 `歌单不存在`。
- `POST /api/playlists`（要 `x-dav-sid`，body `{name, clientId}`）⇒ 新建自定义歌单；名字去首尾空白、不能空、归一后不能与任何自定义或当前系统歌单重名（409 `已有同名歌单`）；缺 `clientId` ⇒ 400 `缺少玩家身份`；成功 ⇒ `200 {ok:true, playlist}`。
- `POST /api/playlists/:id/rename`（body `{name, clientId}`）：系统歌单 ⇒ 403（系统歌单不能改/删）；不是创建者 ⇒ 403 `只有创建者能改这个歌单`；重名 409；成功 ⇒ `{ok:true, playlist}`。
- `POST /api/playlists/:id/add`（body `{rels:[...], clientId}`）：系统歌单 403；非创建者 403；`rels` 不是数组 ⇒ 400 `歌曲列表不对`；每个 rel 必须通过 `isSafeRel` 且都在当前曲库里，不在的跳过不报错（页面只能从当前曲库选）；按 rel 去重；成功 ⇒ `{ok:true, playlist}`（详情形状）。
- `POST /api/playlists/:id/remove`（body `{rels:[...], clientId}`）：同上权限；不存在的 rel 忽略；成功 ⇒ `{ok:true, playlist}`。
- `POST /api/playlists/:id/delete`（body `{clientId}`）：仅创建者可删（系统 403、非创建者 403）；成功 ⇒ `{ok:true}`。
- `POST /api/playlists/:id/force-delete`（body `{adminKey}`）：不走创建者身份；服务端拿 `adminKey` 与环境变量 `PLAYLIST_ADMIN_KEY` 做常量时间比较（用 `crypto.timingSafeEqual` 或等价），匹配 ⇒ 删除并 `{ok:true}`；环境变量没配 ⇒ 403（没配管理口令）；口令不对 ⇒ 403 `管理口令不对`；系统歌单 403；口令不进房间日志、不进快照、不回显。
- `GET /api/playlists/songs?q=<text>`（要 `x-dav-sid`）⇒ `{ok:true, songs:[{rel,title,artist,year}], scan}`，按归一化子串匹配歌名或歌手（不要求拼音）；空 query 返回全部缓存，最多 200 条。`GET /api/playlists` 另外返回 `adminEnabled`（是否配了管理口令，决定页面显不显示强制删除）。

**元数据增量扫描**：`GET /api/playlists` 首次触发时开始，按曲库键在内存里保证同一时刻每个曲库至多一个扫描任务；用带指纹的 `davListEntries` 列出当前曲库文件（指纹 = 音频文件与同名 `.json` 侧车的修改时间 + 大小），逐个用 `davReadTitle` 读 `{title,artist,year}`。`playlist_meta` 里指纹非空且没变的 rel 跳过；新文件、文件/侧车指纹变了的或指纹为空（服务器不给修改时间）才重读；手动 `POST /api/playlists/scan` 强制重扫。扫描期间进度 `{done,total}` 可查；失败时 `scan.error` 写一句中文并保留已有缓存，下次进页会重试。扫描并发上限 4，不阻塞 HTTP 响应；删除曲库里已不存在的 rel 的元数据行。

**系统歌单**：只读、无创建者、不可改删，id 前缀 `system:`。歌手：把 `artist` 按分隔符 `/`、`、`、`,`、`，`、`;`、`；`、`&`、`×`、`feat.`、`ft.`、`with`（英文按整词大小写不敏感）拆成多个歌手名，去首尾空白、去重；每个歌手一本「<歌手> 的歌」，同一首歌出现在它每位歌手的歌单里；空歌手名跳过。年代：年份是四位数字且 1900–2999 才算已知，按 `Math.floor(year / 10) * 10` 分档，名称为「<起始年> 年代的歌」，年份未知/非法的歌不进年代歌单。系统歌单名字也参与自定义歌单的重名检查。

**扫描结果的读取**：`GET /api/playlists/:id` 与建房时解析歌单都直接读 `playlist_meta`；系统歌单的歌曲按曲库当前文件列表过滤（不存在的不列出）。**不把成员写回数据库**：系统歌单是视图，重建元数据缓存后自动跟着变。

## 纠错面（/api/corrections，ADR-0022）

报告的**收件箱**与曲库主人的**处理台**。三层存法：报告 → SQLite 的 `song_corrections` 表；「这歌手动纠过」→ 同一张表的 `applied_at`；纠完的**值** → 曲库里的 `<文件名>.json`（侧车，打上 `by:'manual'`）。

- **`POST /api/corrections`**（body `{roomId?, songKey?, rel?, title?, artist?, fields}`；房间客人那支还要带凭据 —— 头 `x-player-secret`）：
  - `fields` 是「哪几项不对」：`{title?, artist?, year?}`，值是说明文字（可空）。**一项都没选 ⇒ 400 `至少选一项`**。**时长不在其中**：时长是播放器的口径（这一段播多久），不是歌曲的元数据。
  - **房间客人报**（带 `roomId` + **凭据**，ADR-0030）：房间不存在 ⇒ 404 `房间不存在`；**凭据对不上（不是房里的人）⇒ 403 `你不在这个房间里`**（不再信 body 里的 `pid` —— pid 谁都能抄）；不在副歌阶段 ⇒ 409 `只有副歌阶段才能报错`；`songKey` 对不上当前这一首 ⇒ 409 `这一首已经换掉了`；这一首不在曲库里 ⇒ 409 `这首歌不在曲库里`；房间的曲库会话没了 ⇒ 410 `曲库没连上了：请让房主重新连一次曲库`。**曲库内相对路径由服务端从 `room.songId` 查**（客户端不许自报路径）。
  - **单机模式自己报**（带 `rel`）：要 `x-dav-sid`（没会话 ⇒ 410 `session expired`）；会话的曲库地址取不到 ⇒ 400 `曲库没连上了：请重新连一次曲库`；没给 `rel` ⇒ 400 `没说要纠哪首歌`；路径不安全（带 `..`、绝对路径、windows 盘符）⇒ 400 `路径不对`。
  - 成功 ⇒ `200 {ok:true, row}`。房间客人报完，房间里记一行日志「某某 报了一条纠错（N 项）」（**不带歌名** —— 那还是剧透）。
- **`GET /api/corrections`**（要 `x-dav-sid`）⇒ `200 {ok:true, libraryKey, rows}`：`rows` 是**本曲库**的全部报告（待处理的 + 已处理的），每行 `{libraryKey, rel, libraryUrl, title, artist, notes, status, source, createdAt, appliedAt}`；`status` 为 `pending`（待处理）/ `applied`（已手动改过）/ `ignored`（主人说这条不算错）。
- **`POST /api/corrections/apply`**（body `{rel, title, artist, year}`，要 `x-dav-sid`）：路径不安全 ⇒ 400 `路径不对`；不在列表里 ⇒ 404 `这条纠错不在列表里`；年份不是四位数 ⇒ 400 `年份填四位（没填就留空）`；歌名为空 ⇒ 400 `歌名不能空`；写不进曲库 ⇒ 502（体 `{ok:false,error:…}`）。成功 ⇒ 重写侧车（只改三个字段 —— 歌名 / 演唱者 / 年份 —— 其余原样保留，`by:'manual'`）+ `applied_at` 置上 ⇒ `200 {ok:true, row}`。
- **`POST /api/corrections/ignore`**（body `{rel}`，要 `x-dav-sid`）：路径不安全 ⇒ 400 `路径不对`；不在列表里 ⇒ 404 `这条纠错不在列表里`。成功 ⇒ 把这行 `status` 置成 `ignored`（**作废这条报告**）⇒ `200 {ok:true, row}`。**不改侧车、不动 `applied_at`**：没改过值就不算「纠过」⇒ 这首歌照样能被重新刮削。
- **曲库键 = 曲库根地址的路径部分**（如 `/music/`），**不含主机名**：同一个曲库可能有两种写法（`.env` 里写 nas、页面上填 IP），含主机名会把报告分成两份，谁也看不见谁（ADR-0022）。
- **闸门**：读列表 / 读处理表单要 DAV 会话（只有曲库主人看得到别人报的东西）；提交报告凭房间身份（在线）或 DAV 会话（单机）。
- **这不是房间动作**：房间状态、快照、落盘、SSE 一个字都不动；`msg.action` 的字面值集合不变（ADR-0046 之后是 20 个）。

## 服务端自己拿歌长（`server/duration.mjs`）

**为什么**：起点只有服务端能定（`docs/adr/0001-server-decides-next-segment-start.md`），而服务端要定起点就得知道这一首有多长。以前这个数是**客户端报上来的**（`?info=1` 的答案要等整首下载 + 整首解码）⇒ 开场倒计时（3 秒）里客户端什么也取不到（`docs/adr/0010-server-knows-song-length-and-fetch-chorus-after-next.md`）。现在服务端在抽到歌的那一刻就自己拿到歌长 ⇒ 倒计时里的第一份快照就带起点 ⇒ 客户端在倒计时里就能取第一段。

- **来源有优先级**：`songDurationFor(ffprobePath, sess, rel)` ⇒ ① **info 缓存**（`server/clip.mjs` 的 `cachedTotalFor(sess, rel)`：整首解码算出来的总长，**精确**）→ ② **ffprobe 远程探测**（`probeRemoteDuration()`，**估计值**）→ ③ 都没有 ⇒ `0`（当「不知道」）。**「不知道」由服务端自己在后台等**（`js/room/songs.mjs` 的 `planCurrentSongLength` / `planNextSongSegments`：每 2 秒一轮、最多 30 轮，等 info 缓存热起来再读一次就是精确值）⇒ **客户端不再上报歌长**（ADR-0046）。
- **ffprobe 远程探测**：`spawn(ffprobePath, ['-v','error','-show_entries','format=duration','-of','default=nw=1:nk=1', …, url])`，URL = `sess.base + encodeRel(rel)`（走 WebDAV 的那个会话，凭据用 `-headers "Authorization: Basic …"` 带上去；有用户名才带这个头）。**只读文件头，不读整首** —— 实测 0.19 秒返回。**超时 2 秒** ⇒ 掐掉、返回 0（不拖住开局）；ffprobe 不存在（`spawn` 报 `ENOENT`）⇒ 返回 0，不抛。**自签证书的 NAS 不用额外开关**（ffprobe 的 `-tls_verify` 默认就是关的；WebDAV 代理那边的 `DAV_INSECURE` 是另一回事）。
- **探测值只是估计值**：VBR 没有 Xing 头的 mp3 算不准（实测 163 秒 vs 真歌 180 秒，**偏小 9%**）⇒ 返回值带 `estimated: true`，房间侧记 `room.songDurationEstimated`。**估计值不进 `durationCache`**、**不参与「太短」过滤**、**被客户端纠正时只改数字不换段**（`js/room/SPEC.md` 的动作语义）。
- **ffprobe 路径**：`FFPROBE_PATH` 环境变量优先；不设时由 `FFMPEG_PATH` 推（同目录的 `ffprobe`；`FFMPEG_PATH` 不以 `ffmpeg` 结尾就退回 PATH 里的 `ffprobe`）。
- **`serve.mjs` 的接线点**：`readTitle` 注入点（也就是房间侧 `ctx.dav.readTitle()` 背后那个）—— 标签 / 侧车里没有时长时，才去查缓存、才去探测；探测结果填进 `meta.duration` 并标 `meta.durationEstimated`。**探测值不写缓存**：`cachedTotalFor()` 只认整首解码算出来的精确值（缓存是精确值的地盘，误差不往里堆）。
- **房间会等精确值**（ADR-0036）：`js/room/songs.mjs` 的 `planNextSongSegments()` 读到**估的**就每 2 秒重读一次（最多 30 轮 = 1 分钟）⇒ info 缓存热起来以后再读一次就是精确值 ⇒ **服务端自己就能定下一首的段起点**（客户端**揭底之后**报上来的 `/duration` 是第二条路，不是唯一路）。轮询期间不挡任何流程（后台跑），下一首换了就停（`room.nextSongRel` 没变才继续）。
- **`/chorus` 动作可以带歌号**（ADR-0036）：`body.song` = 报的是**下一首**的副歌起点 ⇒ 按歌号写进 `chorus_cache`（键还是 rel，见「唯一落盘实现」那一节）与进程内缓存 ⇒ **不写当前这一首的 `room.chorusAt`**（那个归正在播的这一首）。

## 环境变量与单机 / 在线配置差异

- **曲库可以配在环境变量里**：`DAV_URL` / `DAV_USER` / `DAV_PASS`（也可用 `WEBDAV_*` 同名变量），或写在 `serve.mjs` 同目录的 `.env`（启动时自动读；命令行变量优先，`.env` 不覆盖）。
- **配了之后**单排 / 拍卖页面**不再出现地址 / 账号 / 密码输入框**（只留一行说明），**密码不下发到浏览器**（`GET /dav/config` 只返回地址、用户名和 `hasUser` / `hasPass`），拍卖页的建房弹窗也不再要填地址；只配了一部分时页面只问缺的那几项（`createSession()` 逐项合并环境变量）。
- **单机模式（`index.html`）只借用环境变量里的地址和用户名**：曲库连接仍然用页面里填的地址和账号（`POST /dav/session` 走 `createSession(cfg, { env: false })`，没填地址直接报错）；环境变量里的 `DAV_URL` / `DAV_USER` 由页面通过 `GET /dav/config` **预填**到表单里（**密码永远不预填、密码不出服务端**），本机填过的优先（只填空着的格子）。
- **其他配置**：`PORT` / `HOST`（默认 `8765` / `127.0.0.1`，只听本机，因为进程内存里有 WebDAV 凭据）、`DAV_INSECURE`、`DB_PATH`、`FFMPEG_PATH`（默认 `ffmpeg`）、`FFPROBE_PATH`（默认由 `FFMPEG_PATH` 推，见「服务端自己拿歌长」）、`CACHE_DIR`（默认 `./data/cache`，整曲缓存目录）、`CACHE_TTL_DAYS`（默认 `300`，整曲缓存的过期天数，按**最后使用时间**算）、`CACHE_MAX_BYTES`（默认 `5GB`，整曲缓存总量上限，超了从最久没用的开始清）。Jamendo 的 Client ID 与 WebDAV 凭据在浏览器侧只存在 localStorage（服务端只在内存里存会话）。

## 持久化

- **唯一落盘实现**：`js/store.mjs` 的 `openStore(path = ':memory:')` 用 `node:sqlite` 的 `DatabaseSync`，开 `PRAGMA journal_mode = WAL` + `synchronous = NORMAL`，建表**按 KV 用、不把房间拆成关系表**：`chorus_cache(rel PRIMARY KEY, at, updated_at)`、`song_keys(rel PRIMARY KEY, key UNIQUE)`、`rooms(id PRIMARY KEY, mode, phase, updated_at, json)` + `rooms_updated` 索引、`song_corrections(library_key, rel, …)`（纠错报告的收件箱，ADR-0022）；歌单面新增 `playlists(library_key, id, name, name_norm, creator_id, created_at, updated_at)`、`playlist_songs(library_key, id, rel, added_at)` 与 `playlist_meta(library_key, rel, title, artist, year, fingerprint, updated_at)`（ADR-0049）。对外暴露 `chorusAll / setChorus / keysAll / setKey / roomsAll / saveRoom / deleteRoom / purgeOlderThan / close`，纠错面另有 `correctionsAll / correctionsFor / correctionGet / correctionPut / correctionApplied / correctionMarkApplied / correctionsAppliedRels`，歌单面另有 `playlistAll / playlistGet / playlistCreate / playlistRename / playlistDelete / playlistSongs / playlistAdd / playlistRemove / playlistMetaAll / playlistMetaUpsert / playlistMetaDelete / playlistMetaReplace`。
- **接进房间状态机**：`createRoomStore(dav, store)` 构造时把 `chorusAll()` / `keysAll()` 读回 `chorusCache` / `songKeys`；`restore()` 读 `rooms` 表（语义见 `js/room/SPEC.md`「冷启动恢复语义」）。
- **`roomRecord()` 存什么**：`players` / `sides`（含 `members`）/ `score` / `phase` / 曲目游标 / `giveUps` / `pending` / `chat` 等「接着打完这一局」需要的字段；`clients`（SSE 响应对象）、`sid`（WebDAV 会话句柄）、`ready` / `loaded` 这类「这一轮」的临时状态**不存**。`save(room)` 只做「广播 + `dirty.add(room.id)`」，由 500ms 的攒脏定时器合并成一次 `saveRoom`。
- **`DB_PATH` 默认 `./data/guess-the-song.db`**（由 `serve.mjs` 读出后传给 `openStore`），测试用 `DB_PATH=:memory:`。
- **容器里 `/app` 是只读挂载**，所以 compose 额外给 `./data:/app/data` 可写卷；镜像在 `USER node` 之前 `RUN mkdir -p /app/data && chown node:node /app/data`（`openStore` 的 `mkdirSync` 此后只是「目录已在」的兜底）。`data/` 已进 `.gitignore`。
- **音频只以缓存的形式落盘**（ADR-0045）：整曲与它的 `.info.json` 落在 `CACHE_DIR`（默认 `./data/cache`）、片段落在 `CLIP_DIR`（默认 `./data/clips`）—— **两处都能随时删了重来**，服务端会重新下载、重新算。**房间状态不在这儿**：落 SQLite 的仍只有 `rooms` / `chorus_cache` / `song_keys` / `song_corrections` 四张表（跨切面不变量 · 8；架构 SPEC 未收录在本仓）。代理转发的那股音频流（不带切片参数的那些请求）仍然不落盘。

## 验证记录（真实环境）

- WebDAV 曲库在一台真实 NAS 上端到端验证过（连得上、扫得到歌、能播、能定点限时停）；当时那几首没有内嵌标签，歌名 / 歌手 / 年代 / 封面走「线上刮削 + 写回曲库」这条路，写回的 `<歌名>.jpg` 在真机上可见。
- 整库刮削（「正在获取歌曲信息… i/N」+ 期间锁住操作）在本机 WebDAV 替身与真实 NAS 上都验证过。
- 封面写回侧车在真实 NAS 上成功过（`PUT` 返回 201）；「`PUT` 403」只出现在「往曲库根路径 PUT 空内容」时，与写回封面无关。
- 刮削信息写回曲库（`<文件名>.json`）在真实 NAS 上验证过：整库全部写成功，新开浏览器（无本机缓存）打开同一曲库时线上请求数为 0。
- **Jamendo 整曲路径尚未用真实 Client ID 端到端跑过**（接口形状、字段名与 CORS 头均按官方文档核对）；未做项编号：BL-21。

## 已知限制

本节是「刻意不修」的行为与约束的**唯一主述**；六条一律不占未做项编号（逐条理由在条目末），它们是已决的终态而不是待订正项。任一条要翻案：契约面相关的走跨切面不变量 5 的契约变更路径，功能性诉求另开一条未做项编号（本文件即登记处）。

- **`POST /dav/session` 的坏 body 返回 404 而不是 400**：`JSON.parse` 在 `try` 之外，异常冒到 `serve.mjs` 的外层 `catch` → 404。这是现行行为，改它等于改 HTTP 面契约。**结论：就地声明，不编号** —— 合法客户端只会发合法 body，404 与 400 对它们等价；真要改走跨切面不变量 5（HTTP 面冻结）的契约变更，不是排期项。
- **静态段不判 `res.headersSent`**：上游若已经写过半个响应，兜底仍可能再写 404 头（日志里表现为 `ERR_HTTP_HEADERS_SENT`）。**结论：就地声明，不编号** —— 触发路径要求上游先写过半个响应，当前没有这种上游；且只能靠日志观测、无法机械验收，编号会变成永远勾不掉的项。将来动 404 兜底时同轮顺手加 `if (res.headersSent) return`。
- **`/api/rooms`（复数）不是 `/api/room` 的别名**：它落到静态兜底 → 白名单 404。保留这个差异以免误以为有批量接口。**结论：就地声明，不编号** —— 刻意保留的差异，不是缺陷。
- **`server/rooms-http.mjs` 的 502 兜底是嵌套单行 catch**：只保证「端口不崩」，不保证响应体可解析。**结论：就地声明，不编号** —— 降级层次刻意只到「端口不崩」，拆行只改可读性；要提高响应体质量另开条目。
- **封面缓存在房间对象上**（`room.covers`），不进快照、不落盘：进程重启后第一次访问每张封面会重新走上游。**结论：就地声明，不编号** —— 缓存落盘是新功能（重启后首访重走上游可接受），不是修 bug。
- **`TYPES` 只有一份、只在 `server/static.mjs`**：别在别处再建一份扩展名映射。**结论：就地声明，不编号** —— 这是维护约束，条目本身就是约束的写法。

## 切片音频端点（/audio 的 info 与 t/d）

（切片音频的服务端侧契约，2026-11-30 锁定、2026-12-01 收口订正。**这一组契约跨两份文件**：本文件覆盖服务端侧子集（「端点」/「缓存」/「ffmpeg 是硬依赖」/「非目标（服务端侧：第 4–9 条）」/「与任务书 / 参考实现的实测偏差（服务端侧：第 1 / 2 / 4 / 6 条）」），客户端侧子集（「问题与验收判据」/「播放器接口」/「非目标（客户端侧：第 1–3 条）」）在 `js/room-page/SPEC.md`「## 片段模式（客户端义务）」。验收判据 G1–G6 的主述在 `js/room-page/SPEC.md` 的「问题与验收判据」，其中 G4 与 G6 单机页不退化的服务端口径见本文件「ffmpeg 是硬依赖」与「非目标（服务端侧：第 4–9 条）」第 4 条。裁决与理由收在架构 SPEC 的切片音频裁决节里，本仓未收录架构 SPEC。本组各节 `路径:行号` 实测于 `436417b` 树，收口订正补进来的锚点（「端点」一节的 400 判定顺序、「缓存」一节的缓存键与 `.part` 清理）实测于 `4abf979` 树。）

### 端点（唯一形状，拍板 P1）

**不新开路径**：切片挂在既有房间音频入口上，用三个**可选** query 参数区分；`server/router.mjs` 的路由表**不动**。

| 请求 | 响应 |
|---|---|
| `GET\|HEAD /api/room/<8hex>/audio?song=<songId>` | 逐字走今天的 `proxyDav` 整首直通；状态码 / 头 / 体一个字节不改 |
| 同上 `&info=1` | `200 application/json; charset=utf-8`，`cache-control: no-store`，体 `{"clip":boolean,"total":number\|null,"chorusAt":number\|null}` |
| 同上 `&t=<秒>&d=<秒>` | `200 audio/mpeg`；命中缓存走 `Range`（`206` / `416`，带 `accept-ranges: bytes` 与 `cache-control: private, max-age=86400`，与 `proxyDav` 同口径） |
| `t` / `d` 缺一、非有限数、`t < 0`、`d < 0`、`t + d > CLIP_MAX_T_SEC`、`info` 与 `t/d` 同给 | `400 text/plain`，体 `bad clip` |
| `&t&d` 且一个字节都切不出来 | `502 application/json`，体 `{"ok":false,"error":"切不出这一段：文件读不到，或者不是音频"}`（**不许空 200**，参考实现 `a592e94` 的教训） |
| `&t&d` 已开始写字节后失败 | `res.destroy()`（不补状态码，长度已发） |

规则细节：

- **判定顺序**（`server/clip.mjs:75` 的 `parseClipParams`；判 400 的先后就是代码里的先后，别改序）：`info` 非字面 `1` → 400；`info` 与 `t`/`d` 同给 → 400；`t`/`d` 缺一 → 400；`Number.isFinite` 为假 → 400；`t < 0` **或 `d < 0`** → 400；`ti + di > CLIP_MAX_T_SEC` → 400。`reason` 只是给日志看的短词（`bad info` / `info with t/d` / `need t and d` / `bad number` / `negative` / `too long`），**响应体一律 `bad clip`**，reason 不外泄。
- **负数判在取整之前**：`t = -0.4` 是 400（`negative`），不是取整成 0 就放行 —— 判据是「给的是不是负数」，不是「取整后是不是负数」。
- **夹取只作用于「合法正数但超过上限」**：`ti = Math.round(t)`、`di = Math.min(CLIP_MAX_SEC, Math.max(1, Math.round(d)))`。所以 `d = 0` **不是** 400 而是夹到 1（`Math.max(1, …)`），`d > CLIP_MAX_SEC` 夹到 `CLIP_MAX_SEC`；`t` 不夹取（只受下面那条跨度上限约束）。
- **越界判的是跨度，不是起点**：`ti + di > CLIP_MAX_T_SEC` ⇒ `CLIP_MAX_T_SEC` 是「起点 + 时长」的上限，不是「起点」的上限：`t` 自己是合法秒数、但 `t + d` 把跨度顶出去，照样 400。
- `?info=1` 只有两种体（ADR-0046：**没有「服务能力缺失」这一态** —— ffmpeg 是硬依赖，服务起不来 ⇒ 不存在「这一首切不了」这件事）：分析不出（超时 / 不是音频）→ `{"total":null,"chorusAt":null}`（200 + 一行 `console.warn`；**不是** 502 —— 这是这首文件的性质，不是服务能力缺失）；歌太短（总长 < `CHORUS_LEN`）→ `{"total":<秒>,"chorusAt":null}`。**体里没有 `clip` 字段** —— 客户端不再学「服务端能不能切」。
- `total` = 整首秒数（`Math.round`），`chorusAt` 与 `js/chorus-core.js` 同一函数同一组常量 ⇒ 服务端与浏览器口径逐字一致（「与任务书 / 参考实现的实测偏差」第 2 条的偏差就此消掉）。
- 实现落点：**新模块 `server/clip.mjs`**，导出 `assertFfmpeg()` / `serveInfo(req, res, {rel})` / `serveClip(req, res, {rel, t, d})` / `clipConfig()`；由 `server/rooms-http.mjs` 在 `:26` 的 `audioM` 命中后、`:43` 的 `proxyDav` 之前分流（**唯一**接线点；`server/router.mjs` 与 `server/dav-proxy.mjs` 都不改）。
- `server/clip.mjs` 顶部 `import { CHORUS_LEN } from '../js/chorus-core.js'` 并断言 `CLIP_MAX_SEC >= CHORUS_LEN`（≤ 46 与 45 的关系必须有断言，不许靠注释）。

### 缓存（目录 / 命名 / 上限与淘汰，拍板 P2 P3）

- **目录**：`CLIP_DIR`，默认 `./data/clips`（`.gitignore` 已有 `/data/`）。**不引入 `DATA_DIR`**：本项目没有这个概念，多一个变量＝多一处文档、一处 `.env.example`、一处测试注入。
- **命名**：片段 `<sha1("<库目录>|<rel>|<t>|<d>|<CLIP_BPS>|<CLIP_RATE>|<CLIP_V>") 截前 24 位>.mp3`（与 `server/clip.mjs` 的 `createHash('sha1')` 逐字一致）、`<name>.part` 是写一半的残留面。**info 不在这里了**：它与整曲并排落在 `CACHE_DIR`，文件名就是 `<歌名>.info.json`，版本位（`INFO_V.CHORUS_V`）在文件内容里 —— 见下面「### 整曲缓存」。**改副歌算法必须同时抬 `CHORUS_V`**，否则旧 info 会一直喂错的 `chorusAt`（本节最容易踩的坑）。**库目录进片段键**（ADR-0045）：同一个相对路径在两个曲库里是两首歌，共用片段就是**放错歌**；片段字节不受库身份影响，所以**不必**抬 `CLIP_V`，改键就行（旧片段自然不再命中，被 400/300 的计数淘汰顺手清掉）。
- **键的口径**：**凡是会改变输出字节的输入都必须进键**。`CLIP_RATE` 就是这样进来的 —— 它是 ffmpeg 的 `-ar`，采样率一改同一段音频就是另一批字节，不进键就会把旧采样率的切片当新切片发出去（审校 N4）。`CLIP_V` 是给「**无法从键表达的变化**」留的手工 bump 位（ffmpeg 大版本升级、切法本身改口径）；**不许**把它当成「参数变了忘了进键」的兜底 —— 那种情况的正确做法是把参数加进键（`CLIP_RATE` 就是先例），抬 `CLIP_V` 只是让全部切片和白下的那批一起作废。键里**不含 `sid`**（见下面「缓存键不含 `sid` / 房间号」那条）。
- **写**：先写 `<name>.part` 再 `rename`（同目录 ⇒ 原子）；info 同理。
- **`.part` 是原子写的残留面**：进程被杀 / 抛错会留下写一半的半成品，`writeAtomic` 之外没有第二套清理。`sweep()`（`server/clip.mjs:240`）顺手删 mtime 超过 `PART_TTL_MS`（1 小时）的 `.part`。口径是「**超 1 小时的 `.part` 一律可删**」：单次生成最长只受 `ANALYZE_TIMEOUT_MS` 约束（分钟级，远小于 1 小时），所以 1 小时前还在写的 `.part` 不可能对应一次进行中的生成。**但残留清理不是即时的**：`sweep()` 每 `SWEEP_EVERY`（40）次切片生成才跑一次，死掉的 `.part` 最坏要等 40 次生成才消失；期间它只占磁盘，不进 400/300 的计数（淘汰只看 `.mp3`）。
- **上限与淘汰**：`CLIP_MAX_FILES = 400`、`CLIP_KEEP_FILES = 300`；每 `SWEEP_EVERY` 次生成扫一次目录，超 400 就按 `atimeMs || mtimeMs` 最旧先删到 300。**要加**（参考实现本来就有，任务书「参考实现没有上限」与实测不符，见「与任务书 / 参考实现的实测偏差」第 1 条）：不设上限＝`./data/clips` 随「曲库 × 时段」无限涨，NAS 用户的 `data/` 会慢慢吃满盘；代价是「正在播的片段可能被 unlink」——POSIX 下已打开的 fd 不受影响，本项目不支持 Windows，可接受。
- **缓存键不含 `sid` / 房间号**：同一首歌在任何房间、任何 WebDAV 会话共用同一片段（这才是「40 分钟的歌只听 46 秒」仍然省流的根本原因）。客户端提前预取下一段时，多个端预取同一段也只切一次、只落一份 —— 提前来取不改变缓存口径，只是来得更早。
- **切片的并发规矩（ADR-0004）**：机器上的 CPU 有限，几个 ffmpeg 一起跑会互相拖慢（实测三个切片请求 1.85 / 3.2 / 2.04 秒 —— 互相等着）。因此：① **同一段只切一次**（单飞）：几个人同时预取同一段，只跑一次 ffmpeg，后来者等它切完；② **ffmpeg 同时最多跑 `MAX_CLIP_JOBS = 2` 个**，再多的排队等名额；③ **正式取优先于预取**：到点要播的那一段（正式取）永远排在「提前来取」的预取前面。预取靠**请求头 `x-gts-prefetch`** 标识 —— **不走 query 参数**：query 会进 URL，浏览器会按两个不同的 URL 各存一份字节（缓存就废了）。
- **info 只算一次（同一首）+ 抽到歌时后台预热**：同一首歌的 info（总长 + 副歌起点）**同时只算一次**（在途单飞，与切片同一口径）：几个玩家一起问 `?info=1`、或服务端刚后台算过撞上客户端那一发，都等同一个 Promise —— 不重复下载整首、不重复整首解码（实测：冷启一次 0.96~2.3 秒；命中 `.info.json` 则是毫秒级）。算出来的结果与整曲并排落盘（`<歌名>.info.json`，版本位在文件内容里：`INFO_V.CHORUS_V`）。**服务端在抽到歌时就把这一首的 info 算好**（`serve.mjs` 的 `readTitle` 注入点 fire-and-forget 调 `warmInfo`）：客户端那发 `?info=1` 于是多半是读缓存，不必在开局的关键路径上等整首下载 + 整首解码。**这是「提前算信息」，不是「提前切片段」** —— 它不产生任何没人要的音频字节（见下面非目标第 9 条）。
- **切片怎么切（ADR-0042）**：**输入侧 seek** —— ffmpeg 的参数顺序锁在 `server/clip.mjs` 的 `clipFfmpegArgs()`（导出给测试）：`-ss <t>` 在 `-i <文件>` **前面** ⇒ 直接跳到 t 附近解，只解一个关键帧间隔。老口径（`-i pipe:0 -ss <t> -t <d>`）对着管子没法 seek ⇒ ffmpeg 得从 0 秒一路解到 t ⇒ 一首歌切三段加一段副歌要解 450 多秒音频 ⇒ CPU 被吃满 ⇒ Node 的事件循环排不出队 ⇒ 玩家点「准备」要等一两秒（线上实测 `/ready` 慢约 2 秒，客户端探针量到服务端延迟从 2214ms 线性降到 457ms）。
  - **输入侧 seek 需要一个可 seek 的输入** ⇒ 源先写成**本地临时文件**（系统临时目录，不是曲库那个网络盘），用完即删（`finally` 里 `rm`）。
  - **副歌分析（info）搬进 worker 线程**（`server/clip-analyze.mjs` + `server/clip-analyze-worker.mjs`）：PCM 换算与能量包络是纯计算 ⇒ 放 worker 里跑，主线程只等结果；**唯一一份实现**在 `analyzePcm()`，worker 只是把它挪到别的线程 ⇒ 两边结果必须一致（有测试比对）；worker 起不来时退回主线程算（慢一点，但出得来结果）。
- **常量写一次**（其它地方只引用）：`CLIP_BPS = 128000`、`CLIP_RATE = 44100`、`CLIP_MAX_BYTES = 768000`（**`CLIP_BPS` 与 `CLIP_MAX_BYTES` 住在 `js/chorus-core.js`** —— 浏览器那边也要用：客户端靠「一段该有多少字节」认出「这不是一段」（别把畸形响应当片段放出去）⇒ 两边共用一份，别抄两遍）、`CLIP_MIN_BYTES = 2048`、`CLIP_MAX_SEC = 46`、`CLIP_MAX_T_SEC = 86400`、`CLIP_MAX_FILES = 400`、`CLIP_KEEP_FILES = 300`、`CLIP_V = 3`、`INFO_V = 1`、`ANALYZE_TIMEOUT_MS = 180000`、`SWEEP_EVERY = 40`、`PART_TTL_MS = 3600000`。`CLIP_V = 3` 的依据（两次 bump 叠在一起）：① 加 `-vn` 砍内嵌封面（源 mp3 里的 attached-pic 会被 `-f mp3` **重编码成 PNG** 写进 ID3v2 APIC 帧）⇒ 输出字节变了而「有没有封面」键里表达不了，只能靠这个手工 bump 位作废旧切片；② **切片改走输入侧 seek**（ADR-0042）⇒ 编码器起始填充变了、字节与老口径逐位不同 ⇒ 同样只能靠这个 bump 位作废旧切片。改 `ANALYZE_RATE`（副歌分析的采样率）也要抬 `INFO_V`：info 的版本位里不含它 ⇒ 旧 info 的 `chorusAt` 会按老采样率一直喂错（只影响副歌起点精度，不影响字节）。`CLIP_MAX_SEC` 取 46 而不是 45：给「45 秒 + pre-roll 取整 + mp3 帧对齐」留 1 秒；46 ≥ 45 由上面的断言锁住。`CLIP_MIN_BYTES` 是**字节下限**（S8 收口补，`2a7a7bc`）：`d` 最小为 1 秒、`CLIP_BPS` 128 kbps ⇒ 最坏合法片段 ≈ 16 KB，与 ffmpeg 对越界 `-ss` 吐出的 45 字节空容器差两个数量级；判据 `buf.length < CLIP_MIN_BYTES` ⇒ 按 502 处理（不许空 200）；改 `CLIP_BPS` 或放宽 `d` 下限时必须连带复核（改码率本来就要 bump `CLIP_V`）。

### 整曲缓存（ADR-0045）

**为什么**：老口径是「切一段就把整首从曲库下载一次」—— 一首歌切三段加一段副歌 = 下载四次。整曲缓存把这件事收成「下载一次、落盘一次，之后每一段从本地文件切」。

- **目录**：`CACHE_DIR`，默认 `./data/cache`（`.gitignore` 已有 `/data/`）。形状：`<CACHE_DIR>/<库目录>/<曲库里的目录>/<歌名>` —— **照搬曲库里的目录结构**，一眼看得出是哪首、来自哪个库。
- **库目录 = 主机 + 端口 + 路径**（例 `192.168.1.10_5005_music`）：认得出是哪个库，又**不把账号密码写进目录名**（会话的 `base` 里可能带着 `user:pass@`）。这跟纠错面的「曲库键 = 路径部分、不含主机名」是两回事：那边要的是「同一个库两种写法算一个」，这边要的是「两个库哪怕同 rel 也不能串味」。
- **文件名 = 曲库里的文件名**（含扩展名，例 `周杰伦 - 稻香.mp3`）：不另编一套名字，人在目录里就能认出来；ffmpeg 靠扩展名认格式，所以扩展名必须留着。
- **`.info.json` 跟整曲并排**（`<歌名>.info.json`）：名字就是歌名 + 后缀，一眼知道是哪首的副歌起点。文件里带版本位（`INFO_V.CHORUS_V`）：口径变了旧 info 自动作废（ADR-0026 的老规矩：改副歌算法必须同时抬 `CHORUS_V`）。
- **整曲是唯一的一份「下载源」**：副歌分析与切片都从这里取 —— `?info=1` 先看 `.info.json`，没有就分析缓存里的整曲；切片段时 ffmpeg **直接吃缓存里那个本地文件**（输入侧 seek 不需要可 seek 的临时文件了，源本来就是本地文件）。
- **同一首同时只下一次**（在途单飞，与切片同一口径）：几个请求撞在一起也只下载一次。
- **最后使用时间**：每次命中都把 mtime 挪到现在（`utimes`）⇒ 过期看的是「最近还用不用」，不是「什么时候下载的」。
- **过期与上限**：默认 **300 天**（`CACHE_TTL_DAYS`）后不用了就清；总量默认 **5GB**（`CACHE_MAX_BYTES`），超了从**最久没用的**开始清。两个上限各自独立，扫盘的节奏有节流（十分钟内不重复扫）。
- **写不进去就降级，不致命**：缓存目录不可写（磁盘满、权限不对）时，切片退回老路（整首读到内存 → 写临时文件 → 切）—— 与现状一致（`CLIP_DIR` 写不进去本来也会 502）。

### ffmpeg 是硬依赖（拍板 P4；ADR-0046 改写）

**ffmpeg 缺失不是一种「态」，是服务起不来**：`serve.mjs` 在读配置之后探一次 ffmpeg（`server/clip.mjs` 的 `assertFfmpeg()`：`spawnSync(ffmpegPath, ['-version'])`）⇒ 探不到就打印一行中文错误并 `process.exit(1)`。**没有「没装 ffmpeg 就放整首」那条降级路**（以前有，那张「降级三态」表已随 ADR-0046 作废；下面是现口径）。

| 情形 | 判定 | `?info=1` | `?t&d` | 页面 |
|---|---|---|---|---|
| **ffmpeg 不存在** | `assertFfmpeg()` 抛错 ⇒ 进程 `exit(1)`（**启动时**，不是请求时） | — | — | 服务根本起不来 ⇒ 没有页面 |
| 切片失败（ffmpeg 非 0 退出且字节数不足） | 生成后字节数 < `CLIP_MIN_BYTES` | 分析失败 → `{"total":null,"chorusAt":null}` | `502` JSON（上文文案） | `js/room-audio.js` 既有重试（`maxTries=3` / `retryGap=2500`）原样生效；都不成 ⇒ **这一轮不出声**（没有整首可退，ADR-0046） |
| 上游断流（已写出字节后断） | 写流 `error` | — | `res.destroy()` | `<audio>` 触发 `error` → 既有 `onerror` 重建 DAV 会话 |

- **不许用 `SKIP` 掩盖功能缺失**：`ffmpeg` 缺失必须是**硬失败**，不许 `skip`、不许 `continue-on-error`；镜像必须同提交加 `RUN apk add --no-cache ffmpeg`（`Dockerfile` 里那一段；`node:22-alpine` 用 `apk`）。**CI 是第二个环境，同一条口径**：`.github/workflows/ci.yml` 在跑测试与冒烟**之前** `apt-get install ffmpeg`（GitHub 的 `ubuntu-latest` 镜像里**没有** ffmpeg —— 2026-12-08 上硬依赖那天，冒烟步骤红在 `[启动失败] 没有可用的 ffmpeg（ffmpeg：spawnSync ffmpeg ENOENT）`，等了 30 秒才报「服务 30 秒内没返回 200」）；装不上就红，**不许**把冒烟步骤改成「没 ffmpeg 就跳过」。**硬失败落在启动那一刻**：起不来的服务比「放整首」的用户体验差得多 —— 放整首意味着每个人都在下整首歌（NAS 上更慢），而且听不出这是「切不出片段」还是「这首歌本来就这么唱」。
- 探测**只在启动时跑一次**（不许放在请求路径上每次都跑：每请求 fork 一个 ffmpeg ＝ 首声倒退）。

### 非目标（服务端侧：第 4–9 条）

4. **不给单机页（`index.html`，`/dav/<32hex>/...`）切片**：目标只点在线模式；`server/router.mjs:33` 的 DAV 分支不挂切片，G6 据此可验收。
5. **不引入任何 npm 依赖**（不变量 2）：ffmpeg 是外部二进制，路径只经 `FFMPEG` 环境变量改。
6. **不做多码率 / 自适应**：`CLIP_BPS` 固定 128k。
7. **不做服务端预热（参考实现的 `primeAudioInfo`）**：理由见 P4（`js/room.mjs` 148/150、`js/room/songs.mjs` 201/300 没有余量）。
8. **不新增 KV 表、不改表结构**：`chorus_cache` 沿用（本文件不变量 8）。**ADR-0046 之后没人写它了**（客户端不再上报副歌起点 ⇒ 表空着；仓库没有迁移机制，DROP 要动部署库 ⇒ 表留着不删，空着无害）。
9. **不做服务端主动的切片预热**：服务端不自己提前切没人要的片段 —— 服务端自己发起的切片只有「客户端来要的那一次」，不提前切下一首。**但客户端提前来取同一首歌的下一段时，服务端照常按请求切**：那是按需生成，不是预热；切出来的那一段与正式播放是同一份（缓存键 `(rel,t,d)` 不含 `sid`），不额外增字节。**「抽到歌时后台算 info」不算预热切片**：它只算这一首的总长与副歌起点（`?info=1` 的那份报告），不产生任何音频片段。**「副歌里就把下一首取好」（ADR-0011）也不算预热切片**：服务端只是**提前定好下一首的段起点**并随快照下发（起点这件事本来就是服务端的职责，ADR-0001），切片仍然等客户端来要才切。**「下一首的副歌片段在进入下一首之后取」（ADR-0034）同样不算**：客户端提前来要，服务端就照请求切 —— 服务端自己一个字节都不多切。

（第 1–3 条（客户端侧）见 `js/room-page/SPEC.md`「## 片段模式（客户端义务）」的「非目标（客户端侧：第 1–3 条）」一节；第 10 条收在架构 SPEC 的切片音频裁决节里，本仓未收录架构 SPEC。）

### 与任务书 / 参考实现的实测偏差（服务端侧：第 1 / 2 / 4 / 6 条）

**1.** 「参考实现没有缓存上限」→ **有**：`js/clip.mjs` 的 `sweepSoon()` 每 40 次生成扫一次，`.mp3` 超 400 个按 `atimeMs || mtimeMs` 删到 300（「缓存」一节的 400/300 即照此）。

**2.** 「副歌算法被抄两份」→ **确实两份**：`js/clip.mjs` 的 `CHORUS_LEN = 45` 与一组私有常量（注释自称「保持一模一样」）vs `js/player.js:9-14`；本项目还有第三份 `js/room-page/chorus.mjs:23`。S8-1 收成 `js/chorus-core.js` **一份**，`server/clip.mjs`、`js/player.js`、`js/room-page/chorus.mjs` 同时 import 它 —— 这是切片契约里唯一一条新 import 边，`server/**` → `js/**` 是既有允许面（`server/dav-proxy.mjs:5-6` 先例）。

**4.** 接线点比参考实现**少**：参考实现既在 `serve.mjs` 的 DAV 分支挂 `serveMedia`、也在房间音频分支挂；本项目**只在 `server/rooms-http.mjs:26` 一处**接（单机页不在目标内）。

**6.** 参考实现把常量与端点写在同一个 352 行文件；本项目受 `MAX_SERVER_MODULE = 300` 约束，**必须**在文件内收紧（`analyze` 与 `generate` 共用一段 ffmpeg 封装即可压到 300 内），拆第二个模块会让 `|server/*.mjs|` +2、`FLOOR_BROWSER` 自动 +2，不推荐。

**这一条在 ADR-0045 之后不再成立**：`server/clip.mjs` 已经 478 行（超了 300），整曲缓存（目录形状、按曲库分目录、最后使用时间、两个上限、淘汰）是**另一件职责**——硬塞进 `clip.mjs` 只会让那个文件更没法读。于是新增 `server/song-cache.mjs`（本仓的 `|server/*.mjs|` 从 10 变 11）。代价认了：那个「+2 会动 `FLOOR_BROWSER`」的顾虑是任务书的编排约束，不是技术约束 —— 本仓没有这条 lint，真实代价是「多一个文件要读」。

（第 3 / 5 条是「为什么这么定」的裁决理由，收在架构 SPEC 的切片音频裁决节里，本仓未收录架构 SPEC。）

#### 已知残留（实测于 `4abf979` 树）

三条都有未做项编号（BL-61 / BL-62 / BL-63）；这里只记「收口那一刻到底是什么状态」—— **别按登记的原话读**，BL-62 的登记文字已被证伪过一次（审校 N1）。

**ADR-0046 之后的读法**：这三条里提到的一切「整首降级路径」（`plan.clip === false`、整首预取、`waitChorusAt` 等人报副歌起点、回落整首）**都已经不存在了** —— 现在只有「片段」这一条路：副歌起点算不出来就从歌内 0 秒起放一段（`?t=0&d=45`），这一段也切不出来就**这一轮不出声**。下面三条留作历史记录。

- **BL-61 已修**（`6ec3ae9`）：`js/room-page/song.mjs` 的 `prefetchNextSong` 把整首预取的兜底收紧到 `plan && plan.clip === false`（`js/room-page/song.mjs:438`）。`plan.clip === true` 但 `chorusAt` 算不出来那一格不再预取（`js/room-page/song.mjs:455` 的 else 只报 `duration` 就收工），与 `js/room-page/chorus.mjs:102` 早就写对的形状（`if (!plan || plan.clip !== false) return;`）一致。G1「整首请求 = 0」不再被这一态打破。
- **BL-62 的 20 秒空等本轮修掉了，触发面也收窄了**（`9cf14c7`；**契约按纠正后的行为写**）：`chorusAt` 算不出来（`plan.clip === true && chorusAt === null`）时副歌那一步 `win` 为 `null`（`js/room-page/chorus.mjs:152`）—— **触发面只在 `?info=1` 分析失败的那一首**（服务端回 200 `{clip:true,total:null,chorusAt:null}`，`server/clip.mjs:199`）：**超时**那半边走的是 unknown（`?info=1` 请求失败 ⇒ 记进 `clipUnknown`），而 unknown 那一首现在**也不等**了。修法 = 把判据从「只排除 unknown」扩到「unknown **或**『问到了但副歌起点是空的』」（`js/room-page/chorus.mjs:160` 的 `noChorus`）⇒ 这两种情形都不再进 `waitChorusAt(s.id, 20000)`（`js/room-page/chorus.mjs:168`）—— 原先那里会**空等 20 秒**：这一态**没有任何人**会报 `chorusAt`（片段模式下 `js/room-page/song.mjs` 只在 `chorusAt != null` 时才报，`prefetchChorus` 又因 `pl.clip` 为真不跑）⇒ `atSec = 0, found = false`。接下来**不是「重装整首」**（登记文字是错的）：`loadedSrc === src` ⇒ `js/room-page/chorus.mjs:210` 的 `else if (loadedSrc !== src)` 不进 ⇒ **不重装、从歌内 0 秒起播**，由 `js/room-page/chorus.mjs:233` 的 `pl.playSegmentAt(from, CHORUS_LEN, …)`（此时 `from` = 0）现取一段（`js/player.js:1081` 的 `seekThenPlay` ⇒ `loadClipWindow(at, Math.min(len, CLIP_MAX_SEC))` ⇒ `?t=0&d=45`；`d` 的上限由 `js/player.js:365` 的 `CLIP_MAX_SEC` 夹住，45 夹不到 46）⇒ 这一首的歌内起点是 **2** 个（猜歌段 + 这个 0 秒段），**没有破** G2「≤2 个片段」的口径 —— 原登记里「第 3 个歌内起点 / `?t=0&d=46`」那半边复核后**不成立**（预取那一格在 `chorusAt` 为空时**不取**副歌段 ⇒ 这一首只有这两段请求；`d` 是 45 不是 46）。播放**正确**（状态行也诚实：「没算出这首歌的副歌，从头循环放这 45 秒」）。**产品问题（片段模式下等不到要不要等）仍留 BL-62**，本轮只把「白等 20 秒」去掉。
- **BL-63 已闭环**（`18979c8` + `9cf14c7`）：`askClipInfo` 的 catch 不再把「问失败」与「服务端说切不了」记成**同一个**形状 —— 问失败记**第三态** `{clip:null,failed:true,total:0,chorusAt:null,why}`（`js/room-page/song.mjs:142` 的 `unknownPlan`），存进 `clipUnknown` 表（`js/room-page/song.mjs:167` 的 `clipUnknown.set`），**不写** `clipPlans`（那里只放「问到了」的答案）。后果：一次网络抖动不再被当成「这一首不能切」缓存 ⇒ `prefetchNextSong` 不会落进 `plan.clip === false` 那一格走**整首预取** ⇒ G1 的「整首请求 = 0」不再被它破成 1。**「问失败 ⇒ 本局按 unknown 处理（不重问、不猜、副歌不等 20 秒），下一局 / 换房再问」** —— 不在前台重问的理由：`?info=1` 要服务端跑整首分析（`ANALYZE_TIMEOUT_MS = 180000`），前台重问就是干等；而「一首歌至多问一次」是硬约束（同一首歌在本局只问一次，不在前台重问）。「下一局 / 换房再问」的落点：`js/room-page/song.mjs:82` 的 `syncClipRoom()` —— `h.getRoomId()` 变了就清 `clipPlans` / `clipUnknown` 两张表；同一房间内「再来一局」不会重问同一首（`js/room/game.mjs:12` 的 `startGame` 不清 `room.usedSongs` ⇒ 同一房间不重唱同一首）。

另记一条**知识型残留**（BL-68 ③；上面三条是行为条目，本条只是知识登记，无待改行为）：ffmpeg 对**超出歌长的 `-ss`** 退出码为 **0**，只吐一个 45 字节空容器（ID3 头、无音频帧）——因此「零字节」不是可靠的失败判据，必须用字节下限 `CLIP_MIN_BYTES`（「缓存」一节的判据）；生成路径与缓存命中路径都已按此判 502。
