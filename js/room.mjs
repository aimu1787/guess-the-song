/* 服务端的多人房间：组队 → 拍卖 → 选起点 → 猜歌 → 揭底播副歌 → 全员就绪进下一首
 *
 * 只在服务端跑（serve.mjs 用 createRoomStore 挂起来），
 * 浏览器端用 js/room-client.js 连过来。
 *
 * 规则（按需求定）：
 *   · 两队轮流竞价，1~5 秒；本方出价后对方有 5 秒还价窗口，
 *     5 秒内对方没还价、或本方直接叫 1 秒 → 本方拿到优先猜歌权；
 *   · 拿到权的队选起始时间（随机或手填），确认后播放自己竞价的时长；
 *   · 本方可以打字猜歌名，对方不能输入；2 分钟没猜出来 → 猜歌权转给对方；
 *   · 竞价 5 秒得 1 分、1 秒得 5 分（分 = 6 - 时长）；
 *   · 一轮里两队都没猜对 → 下一轮两队的播放时长都 +1 秒（最多 5 秒），最多猜三轮；
 *   · 三轮都没猜出来 → 提示「两队都猜歌失败」，然后播副歌；
 *   · 猜对了就播副歌，大家点「进入下一首」，人齐了才换下一首。
 */
import { normText, normGuess } from './util.js';
import { snapshot } from './room/snapshot.mjs';
// 3d：onlineReadyAll / onlineLoadedAll / onlineNextLoadedAll / addLog 随 tick 搬走了；other(team) 的单一权威源在 state.mjs。
// （onlineReadyAll 后来被 ADR-0017 的 songReadyAll 取代，副歌换歌只等「这一首里的人」。）
import { clock, durationFor, makeRoom as buildRoom } from './room/state.mjs';
import { createPersist, createSongKeys } from './room/store.mjs';
import { createSongs } from './room/songs.mjs';
import { createFlow } from './room/flow.mjs';
import { createGame } from './room/game.mjs';
// 3c-4：handle（建房 / 查房 / SSE / 22-case 分发表 / json / 统一落盘）与三个 action 族搬到了 js/room/router.mjs。
import { createRouter } from './room/router.mjs';
// 3d：时钟族（单个房间这一轮该做什么）搬到了 js/room/clock.mjs。
import { createClock } from './room/clock.mjs';
// 3e：回收族（离线太久的座位、没人了的房间）搬到了 js/room/reap.mjs —— ADR-0031。
import { createReaper } from './room/reap.mjs';

// 规则常量（时长、人数、上限）单点定义在 js/room-protocol.mjs：浏览器端多人页面也 import 同一份，
// 服务端从这里原样转出，导出的名字与值跟以前逐字一致。
// 3d：门面前半段不再直接用这些常量（时钟族在 js/room/clock.mjs 里用），这里只负责原样转出。
export * from './room-protocol.mjs';

// 猜歌判定：宽松，但别太宽松。
//   · 归一后完全相同（忽略括号里的内容、大小写、繁简体、全角半角、空格和标点）就算对
//   · 猜的人把歌手一起写进去（「七里香 周杰伦」「周杰伦的七里香」）也算对
//   · 只写了一部分不算对（GTS-40）：《蓝莲花》写「蓝莲」不算答对 ——
//     歌名要写全，差一个字就是差一个字；旧规则是「覆盖六成就算」，
//     3 字歌名只要 2 字就够线，于是少写最后一个字也能蒙对。
//   · 猜得比歌名还长、只是「里面恰好含着歌名」不算对 ——
//     歌名《十年》被「二十年后」蒙对过，就是这条太松造成的。

// 抽歌门槛（MIN_SONG_SEC / MAX_PICK_TRIES / SHORT_LIBRARY_LOG）随选歌族搬到了 js/room/songs.mjs。

export function judgeGuess(guess, title, artist) {
  const g = normGuess(guess);
  const t = normGuess(title);
  if (!t) return false;
  // 有人会把歌名括起来写（《七里香》）：整句都被当成了括号内容，先用「只去标点」的归一比一次
  if (normText(guess) === normText(title)) return true;
  if (!g) return false;
  if (g === t) return true;
  // 猜的人可能把歌手也写进去了：把歌手名从猜测里去掉再比一次（「周杰伦的七里香」→「的七里香」）
  // 「的」只从**猜测这一侧**去掉 —— 那是歌手名后面的连接词；歌名自己带的「的」（《我的歌声里》）
  // 是歌名的字，不许省，所以歌名这一侧不去「的」（省了就会把「我歌声里」判成对）。
  const a = normGuess(artist);
  if (a) {
    const gNoArtist = g.split(a).join('').replace(/的/g, '');
    if (gNoArtist && gNoArtist === t) return true;
  }
  return false;
}

export function createRoomStore(dav, store = null) {
  const rooms = new Map();
  // 三个缓存的归属（阶段 3 · 3c-1）：
  //   · chorusCache / durationCache 是**状态** → 在这里建（房间活多久它活多久），
  //     经 ctx.caches 注入给 js/room/songs.mjs；副歌那个 action 也要写它 → 只能走 ctx，不许各造一份。
  //   · knownShort 是读 durationCache 的谓词（**不是状态**）→ 跟着选歌族住在 js/room/songs.mjs。
  const caches = { chorusCache: new Map(), durationCache: new Map(), badFiles: new Map() };
  // 副歌起点缓存：曲库相对路径 → 副歌起点（秒）。
  // 同一首歌第二次出现（甚至换一局再遇到）时直接复用，不用重算、也不会从 0000 开始播。
  // 上次跑的时候算出来的副歌起点：从库里读回来（读失败就当空表）
  if (store) {
    try {
      for (const [rel, at] of store.chorusAll()) caches.chorusCache.set(rel, at);
    } catch { /* 库坏了也别影响开服 */ }
  }
  // 曲库相对路径 → 歌长（秒）。抽歌时读出来了就记住：
  //   · 被判定太短、退回曲库的那一首，下次抽到不用再读一遍（I/O 有界，见 js/room/songs.mjs 的 MAX_PICK_TRIES）；
  //   · 副歌里的 prepareNextSong 是同步函数，只能靠这份缓存提前避开已知的短歌（那里不能 await）。
  // 只存读到的非 0 值：读失败/没填时长 = 未知，不缓存（下次再读一次，别把「未知」记成「短」）。

  // 建房：房间本体在 js/room/state.mjs 的 makeRoom（纯函数、不碰 rooms），
  // 这里补上注册 —— 所有调用点都走这一个薄包装，调用点一个字不用改。
  const makeRoom = (opts = {}) => {
    const room = buildRoom(opts);
    rooms.set(room.id, room);
    return room;
  };
  // 持久化（广播/攒脏/落盘/开服恢复）与 songKey 缓存搬到了 js/room/store.mjs：
  // 模块级可变状态收进工厂闭包，这里解构出同名局部。
  const { roomRecord, broadcast, save, flush, restore, dirty } = createPersist({ store, rooms, makeRoom, snapshot, dav });
  const { songKeyFor } = createSongKeys(store);

  // 跨模块注入通道 ctx（阶段 3 的单一权威源；成员清单见 SPEC.md「阶段 3 · ctx 成员清单」）。
  // 有状态的东西（rooms / store / dav / 三个缓存 / 落盘）一律走 ctx；纯 helper 直接 import。
  // 装配顺序：ctx → songs → flow → game → router → clock（3c 逐层加）。
  const ctx = {
    rooms,                     // 房间表（Map<roomId, room>）
    store,                     // 落盘后端（可空）
    dav,                       // WebDAV 客户端
    snapshot,                  // 冻结快照（64 键）
    save,                      // 唯一落盘实现（js/room/store.mjs 的 createPersist）
    broadcast,                 // 广播（save 内部也会广播）
    dirty,                     // 脏房间集合（createPersist 闭包持有的那一个 Set）
    flush,                     // 落盘
    restore,                   // 冷启动恢复
    makeRoom,                  // 建房 + 注册
    songKeyFor,                // 稳定的曲库缓存键（js/room/store.mjs 的 createSongKeys）
    durationFor,               // 纯 helper（js/room/state.mjs）
    clock,                     // 纯 helper（js/room/state.mjs）
    caches,                    // { chorusCache, durationCache }：选歌侧的状态
    songs: null,               // createSongs(ctx) 的返回值（下面装配）
    flow: null,                // 3c-2 装配 js/room/flow.mjs 时覆盖
    game: null,                // 3c-2 装配 js/room/game.mjs 时覆盖
  };
  // 选歌族（曲库选择 / 校验 / 抽歌 + 三个缓存的用法）搬到了 js/room/songs.mjs。
  const songs = createSongs(ctx);
  ctx.songs = songs;

  // 房间流程族（join / leave / 单排分段 / 竞拍 / claim / 转副歌）搬到了 js/room/flow.mjs；
  // 开赛与换歌族（startGame / advanceToNextSong）搬到了 js/room/game.mjs。
  // 装配顺序：ctx → songs → flow → game → router（router 里就地装配三个 action 族）→ clock（3d 最后一层）。
  const flow = createFlow(ctx);
  ctx.flow = flow;
  const game = createGame(ctx);
  ctx.game = game;
  // 3c-4：handle（建房 / 查房 / SSE / 22-case 分发表 / json / 统一落盘）搬到了 js/room/router.mjs。
  // note（系统记一行，ADR-0022 的纠错通知用）也住在那儿：server/ 不许直接改房间对象（SPEC 不变量 11）。
  const { handle, note } = createRouter(ctx);
  // 3d：时钟族（单个房间这一轮该做什么）搬到了 js/room/clock.mjs。
  // clock 只读 ctx.flow / ctx.game / ctx.songs（不往 ctx 加成员），装配放在 router 之后。
  const { tick: clockTick } = createClock(ctx);
  // 回收族（ADR-0031）：离线太久的座位、空了的房间。只读 ctx，不往 ctx 加成员。
  const reaper = createReaper(ctx);
  // 每 400ms 看一次各房间的倒计时 —— 3d：门面只剩薄包装（一轮取一次 now，按房间问一次 clock，改了才落盘）；
  // 7 个时钟分支在 js/room/clock.mjs 里（判定条件与先后顺序逐字不变），落盘点仍留在门面。
  async function tick() {
    const now = Date.now();
    for (const room of rooms.values()) {
      const changed = await clockTick(room, now);
      // 回收（ADR-0031）：时钟管「这一轮该做什么」，回收管「谁还在房间里」。
      // 两边的「变了」合起来落一次盘（落盘点还是四处，见 SPEC 不变量 6）；
      // 房间被回收器删掉了（'deleted'）⇒ 它已经不在房间里了，不能再对它落盘（会把幽灵房间写回去）。
      const reaped = reaper.reapRoom(room, now);
      if (reaped === 'deleted') continue;
      if (changed || reaped === 'changed') ctx.save(room);
    }
  }

  // 3c-4：第 8 键 getRoom（SPEC 冻结面第 2 条的唯一例外）—— (id) => rooms.get(id) || null
  // rooms 键保留不动（别的消费者还在用）。
  const getRoom = (id) => rooms.get(id) || null;
  // 第 9 键 note（ADR-0022）：系统往房间里记一行日志（纠错通知用）。
  // 为什么不走 22 个 action：纠错报告不进房间状态（只进 SQLite 的收件箱），
  // 这条只是「房间里知道有人报了」的一行提示 —— 加 action 会破「22 个 msg.action 字面值不变」那条不变量。
  return { rooms, handle, tick, snapshot, judgeGuess, restore, flush, getRoom, note };
}
