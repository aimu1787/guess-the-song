/* 更新记录的数据表：仓库里唯一手写的一份（ADR-0027）。
 *
 * 三样产物都从这张表长出来：
 *   ① 根目录的 CHANGELOG.md —— 由 tools/gen-changelog.mjs 生成（npm run changelog）
 *   ② 页面上的「全部更新记录」弹层 —— 浏览器直接 import 这份数据（js/release-ui.mjs）
 *   ③ docs/releases/<版本>.md 的发版说明 —— 由 tools/gen-release-notes.mjs 生成（npm run release:notes）
 *
 * 规矩：
 *   · 新版本往上加一节，**旧版本那一节一个字都不改** —— 历史不能被后来的写法带走。
 *   · 一个版本一节，节内按「功能域」分小节（模式 / 曲库 / 播放 / 玩法 / 界面 / 部署），
 *     小节里平铺条目。
 *   · **条目只写功能点**（有什么、怎么用），不写实现细节、流程和原理 —— 原理是代码和 ADR
 *     的事，更新记录是给人看「这一版能干什么」的。
 *   · 条目可以挂一个 GitHub issue 号（issue 字段）：有号就在条目后面显示成 (#12) 并链过去。
 *     仓库里的任务号是 GTS-xx，不是 GitHub issue 号 —— 两者不要混用。
 *   · 贡献者只写这一版出力的人，**仓库主人自己不用写**（这个仓库就是 aimu1787 的）；
 *     没有就整节不显示（别留一个空标题）。
 */

/* GitHub 仓库地址：页脚里那颗 GitHub 图标钮指向它。发版说明里不放这个链接 ——
 * 正文直接从概述开始，不带版本号抬头与日期行（GitHub release 页面自己显示那两样）。 */
export const REPO_URL = 'https://github.com/aimu1787/guess-the-song';

export const RELEASES = [
  {
    version: '0.3.0',
    date: '2026-12-17',
    summary: '歌单来了：按歌手或年代圈定抽歌范围，也能自己建歌单；整曲缓存让每首歌只从曲库下载一次；猜歌条可以重播已经放出的片段。',
    groups: [
      {
        id: 'playlists',
        title: '歌单',
        items: [
          { text: '系统歌单：按歌手与年代档自动生成，只能选用不能改删' },
          { text: '自定义歌单：搜索加歌、按曲库共享，创建者可改删' },
          { text: '建房时选歌单，成员快照进房间，整局抽歌池固定' },
          { text: '单机页也能选歌单，限定随机播放与猜歌模式' },
          { text: '大厅显示歌单歌数' },
        ],
      },
      {
        id: 'playback',
        title: '播放与加载',
        items: [
          { text: '单排猜歌条可按原起点重播已放出的 ①②③ 段' },
        ],
      },
    ],
    fixes: [
      { text: '服务端现在必须装 ffmpeg：没装就起不来' },
      { text: '切不出片段的那一轮不再退回整首播放' },
      { text: '整曲缓存：同一首歌只从曲库下载一次，切片段与算副歌都从本地缓存取' },
      { text: '整曲缓存在 data/cache，300 天不用就清，总量上限 5GB' },
      { text: '缓存位置、天数与上限可用 CACHE_* 环境变量调' },
      { text: '配了 PLAYLIST_ADMIN_KEY 才显示歌单强制删除入口' },
      { text: '修复复制链接' },
      { text: '重播按钮图标细化' },
    ],
    run: [
      { text: '要 Node ≥ 22（用到 node:sqlite）与 ffmpeg（服务端切片与分析副歌需要）。零依赖，不需要构建。' },
      { text: '本机跑：npm start，然后打开 http://127.0.0.1:8765/' },
      { text: '局域网对战：HOST=0.0.0.0 PORT=8900 npm start，同一个 Wi-Fi 下的电脑直接进' },
      { text: 'Docker：docker compose up -d' },
    ],
  },
  {
    version: '0.2.0',
    date: '2026-12-07',
    summary: '房间里的人和座位终于管清楚了；换歌只等下一首的第 1 段，取到就开播；曲库里读不出来的歌不再毁掉一整轮。',
    groups: [
      {
        id: 'room',
        title: '房间与对战',
        items: [
          { text: '一个浏览器在一个房间里只有一个座位，刷新不会多出一张' },
          { text: '一个房间里不许有两个同名玩家，撞名当场拒' },
          { text: '每个请求都带座位凭据：断线重连还是原来那个人' },
          { text: '离线的座位会被收回来，空房间过一阵自动清掉' },
          { text: '结算页 30 秒表态：没表态的人被移出房间，别人不用干等' },
          { text: '分跟着人走：提前离场的人也留在榜上，标「已离场」' },
          { text: '人数只算在线的人，离线的进不了分母' },
          { text: '聊天与猜错日志里的歌名自动盖掉，不剧透' },
        ],
      },
      {
        id: 'playback',
        title: '播放与加载',
        items: [
          { text: '换歌只等下一首的第 1 段：取到就开播，不等副歌' },
          { text: '倒计时数完就出声，换歌不再空一秒' },
          { text: '每首歌按自己的顺序取，几首歌互不排队' },
          { text: '大片段分块取，一边下副歌一边照常点按钮、照常倒计时' },
          { text: '不弹加载遮罩；这一段取不到就跳过' },
          { text: '切片更快：直接从段的起点切，算副歌不占播放' },
          { text: '服务端不认的歌不再反复请求整首' },
          { text: '再来一局之后页面跟着房间走，不用手动刷新' },
        ],
      },
      {
        id: 'library',
        title: '曲库',
        items: [
          { text: '读不出来的文件自动跳过、换一首，房间日志里说明' },
          { text: '文件名带 & 之类特殊字符的歌能正常列出与播放' },
          { text: 'GBK 那类老编码文件名的歌也能读' },
          { text: '曲库请求单次 5 秒、最多重试 3 次，一次抖动不毁一轮' },
          { text: '曲库自检脚本：一次列出读不出来的文件' },
        ],
      },
      {
        id: 'lobby',
        title: '大厅与开局',
        items: [
          { text: '点「准备」立刻返回，开局在后台跑，那一下有遮罩' },
          { text: '开不了局的原因写进房间日志，房里的人都看得到' },
        ],
      },
      {
        id: 'ui',
        title: '界面',
        items: [
          { text: '纠错按钮：报错窗里改歌名歌手，写回曲库' },
          { text: '展开聊天框就把焦点放进输入框' },
          { text: '引导、答对提示、封面图标、主题钮与大厅排版的小改' },
        ],
      },
    ],
    fixes: [
      { text: '换歌时页面与声音对不上（页面还停在大厅）' },
      { text: '抽到读不出来的歌，那一轮静音还把换歌拖到超时' },
    ],
    run: [
      { text: '要 Node ≥ 22（用到 node:sqlite）。零依赖，不需要构建。' },
      { text: '本机跑：npm start，然后打开 http://127.0.0.1:8765/' },
      { text: '局域网对战：HOST=0.0.0.0 PORT=8900 npm start，同一个 Wi-Fi 下的电脑直接进' },
      { text: 'Docker：docker compose up -d' },
    ],
  },
  {
    version: '0.1.0',
    date: '2026-12-05',
    summary: '随手抽一首歌，按起点与时长听它的一段——精确到秒起播，到点自己停；另有单排与拍卖两种房间玩法。',
    groups: [
      {
        id: 'modes',
        title: '模式',
        items: [
          { text: '单机模式：抽一首歌，掐表复听，猜歌名' },
          { text: '单排模式：一个房间一起猜，按答对顺序拿分，打完有个人排名' },
          { text: '拍卖模式：红蓝两队轮流叫价抢歌，限时抢答，猜对播副歌' },
          { text: '练习模式：一个人开练，不限首数、不计分' },
        ],
      },
      {
        id: 'library',
        title: '曲库',
        items: [
          { text: 'WebDAV 曲库：填地址与账号就能连' },
          { text: '两种取歌模式：只听不改，和可写歌名歌手与封面' },
          { text: 'Jamendo：另一路可用的音源' },
          { text: '自动刮削歌名、歌手与封面' },
          { text: '侧车缓存：刮过的信息存在歌旁边，不用重复联网' },
          { text: '文件名自动分出歌手与歌名，也能手动改' },
          { text: '纠错：报错窗里改歌名歌手，写回曲库' },
        ],
      },
      {
        id: 'playback',
        title: '播放',
        items: [
          { text: '精确到秒起播、到点自己停' },
          { text: '副歌一键：自动找到副歌开头' },
          { text: '猜歌模式：藏起歌名，年代照常显示' },
          { text: '唱机：唱片会转，唱针跟着歌曲进度走' },
          { text: '时间轴显示整首歌的进度' },
          { text: '锁屏与耳机按键能暂停继续' },
        ],
      },
      {
        id: 'gameplay',
        title: '玩法',
        items: [
          { text: '倒计时不飘' },
          { text: '建房时可设猜歌时长与片段时长' },
          { text: '猜歌必须写全歌名才算对' },
          { text: '计分按猜对用时分档' },
          { text: '防剧透：歌名、歌手、封面不下发' },
          { text: '片段提前取好，播放不卡' },
          { text: '猜歌阶段不遮屏；取不到的片段直接跳过' },
        ],
      },
      {
        id: 'ui',
        title: '界面',
        items: [
          { text: '深浅两套主题：跟随系统 / 始终浅色 / 始终深色' },
          { text: '按钮悬停有说明，另有键位表' },
          { text: '练习模式的分步引导' },
          { text: '音效' },
          { text: '手机可用：窄屏单列' },
          { text: '页脚显示版本号，点开是全部更新记录' },
        ],
      },
      {
        id: 'deploy',
        title: '部署',
        items: [
          { text: '零依赖、零构建：Node ≥ 22 直接跑' },
          { text: 'SQLite 落盘：房间与曲库信息存在本地' },
          { text: '环境变量与 .env：端口、主机、曲库地址与账号都能配' },
          { text: 'Docker Compose 与 docker 两种部署' },
          { text: '一条命令更新部署：更新代码 → 重建镜像 → 重启 → 验收' },
          { text: '局域网对战：同一个 Wi-Fi 下的电脑能进房间' },
        ],
      },
    ],
    run: [
      { text: '要 Node ≥ 22（用到 node:sqlite）。零依赖，不需要构建。' },
      { text: '本机跑：npm start，然后打开 http://127.0.0.1:8765/' },
      { text: '局域网对战：HOST=0.0.0.0 PORT=8900 npm start，同一个 Wi-Fi 下的电脑直接进' },
      { text: 'Docker：docker compose up -d' },
    ],
    // 贡献者这一节整节不写：仓库主人自己不用列进去（ADR-0027）。
    // 以后真有别人参与，再把 contributors 补上；空数组就别写这一节。
  },
];

/* 版本号比较：新的更大（0.1.10 比 0.1.9 新）。 */
function cmpVersion(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 按版本号排好，**新的在前** —— 数据表里谁没排好，输出也不会乱。 */
export function sortedReleases(releases = RELEASES) {
  return [...releases].sort((a, b) => cmpVersion(b.version, a.version));
}

/* 最新的那一版。 */
export function latestRelease() {
  return sortedReleases()[0] || null;
}

/* 按版本号找一版。 */
export function releaseByVersion(version) {
  return RELEASES.find((r) => r.version === version) || null;
}

/* issue 号 → GitHub 上的那条 issue 的地址。 */
export function issueUrl(issue) {
  return `${REPO_URL}/issues/${issue}`;
}
