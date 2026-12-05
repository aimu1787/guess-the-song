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
