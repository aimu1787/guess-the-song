/* 曲库选择 / 校验 / 抽歌（阶段 3 · 3c-1 从 js/room.mjs 的选歌族搬出）
 *
 * 缓存的归属（阶段 3 契约第 5 条：跨模块共享可变状态统一经 ctx 注入）：
 *   · durationCache 是**状态** → 由 js/room.mjs 的 createRoomStore 建，
 *     经 ctx.caches 注入（必须走 ctx，不许直接 import 模块级 Map）；
 *   · knownShort 是**读 durationCache 的谓词**（不是状态）→ 就在本模块里，读 ctx.caches.durationCache。
 *
 * 副歌起点不再由客户端上报（ADR-0046）：服务端自己分析整首就得出起点（?info=1 的 chorusAt），
 * 客户端报一遍只是把同一个数在房间里传一趟 ⇒ chorusCache / room.chorusAt 那一族已删。
 *
 * 本模块顶层零副作用、零模块级可变状态：有状态的东西（缓存 / 落盘 / DAV / songKey）一律经 ctx 拿；
 * 纯 helper（addLog）直接从 js/room/state.mjs import。
 */
import { randomBytes } from 'node:crypto';
import { normText, splitName } from '../util.js';
import { addLog, clearParts, randomStartSec } from './state.mjs';

// 抽歌门槛：短于这个秒数的歌不抽。
// 45 秒的副歌要整段装得下：= js/chorus-core.js:9 的 CHORUS_LEN（45）+ 1。
// 12 秒那种短歌抽进来，每个玩家的 playChorusFor 都会在等副歌起点上白等一会儿，
// 而状态行还写着「放完这 45 秒」，话术跟实际放的长度对不上。
const MIN_SONG_SEC = 46;
// 一次 pickSong() 最多读几次歌长（含最后认下的那一首）：抽到太短的换一首，最多换 4 次。
// 曲库可能几百首，不能为了过滤把所有人在开局时卡住，也不能因为一次读失败就抽不出歌。
const MAX_PICK_TRIES = 5;
const SHORT_LIBRARY_LOG = '曲库里都是不到 46 秒的短歌，这一局按整首循环放';
// 「这一条在 DAV 上读不出来」的记录留多久（毫秒）。
// 抽歌时碰到读不出来的文件（列得出来、GET 永远 404 / 一个字节都读不到）就换一首，
// 并把这条记下来：同一次开局里别再反复抽到它。
// 为什么要过期：DAV 会抖动（NAS 睡眠 / TLS 握手被掐 / 升级中），一次抽风不能把一首好歌
// 永久拉黑 —— 10 分钟后重新试（与 `server/scrape.mjs` 的 BROKEN_TTL 同一个道理）。
const BAD_FILE_TTL_MS = 10 * 60 * 1000;

export function createSongs(ctx) {
  const dav = ctx.dav;
  // 已知太短的歌（读 durationCache 的谓词，不是状态 —— 状态归 ctx.caches.durationCache）。
  const knownShort = (rel) => {
    const sec = ctx.caches.durationCache.get(rel) || 0;
    return sec > 0 && sec < MIN_SONG_SEC;
  };
  // 最近读不出来的文件（状态归 ctx.caches.badFiles：rel → 第一次读失败的时刻）
  const knownBad = (rel) => {
    const at = ctx.caches.badFiles.get(rel) || 0;
    if (!at) return false;
    if (Date.now() - at > BAD_FILE_TTL_MS) { ctx.caches.badFiles.delete(rel); return false; }
    return true;
  };
  const markBad = (rel) => { if (rel) ctx.caches.badFiles.set(rel, ctx.caches.badFiles.get(rel) || Date.now()); };
  // 给人看的文件名（rel 可能是非 UTF-8 的百分号形式）
  const nameOf = (rel) => String((ctx.dav.displayRel ? ctx.dav.displayRel(rel) : rel) || '').split('/').pop();
  // 随机挑一首：先挑「没放过、也不知道太短、也知道读得出来」的；30 次都没撞上就放宽「没放过」，
  // 但已知太短 / 已知读不出来的一律不挑（返回 '' = 曲库里剩的全是不能用的，交给调用方决定怎么兜底）。
  // 只读缓存，不碰网络 —— prepareNextSong 是同步的，这里也不能 await。
  // 为什么这里也要看 badFiles：pickSong 的循环靠它避开「抽到读不出来 → 退回 → 又抽到同一个」的死循环。
  function chooseSongRel(room) {
    const lib = room.library;
    if (!lib.length) return '';
    for (let i = 0; i < 30; i++) {
      const cand = lib[Math.floor(Math.random() * lib.length)];
      if (knownShort(cand) || knownBad(cand) || room.usedSongs.has(cand)) continue;
      return cand;
    }
    const fresh = lib.filter((c) => !knownShort(c) && !knownBad(c));
    return fresh.length ? fresh[Math.floor(Math.random() * fresh.length)] : '';
  }

  const anySongRel = (room) => room.library[Math.floor(Math.random() * room.library.length)] || '';

  // 读一首歌的歌名/歌长/标签。读失败当「未知」（返回 null）：宁可偶尔抽到短歌，
  // 也不能因为一次 DAV 抖动把房间卡在抽歌上。
  async function readSongMeta(room, rel) {
    try {
      return await dav.readTitle(room.sid, rel, { order: room.nameOrder });
    } catch {
      return null;
    }
  }

  // 副歌倒计时那 3 秒里就把下一首定下来（只定 id 和文件，不动正在播的这一首）：
  // 客户端拿到 nextSongId 就能在倒计时里先把它下载好，真换歌时不用再等网络。
  function prepareNextSong(room) {
    if (room.nextSongId) return true;
    if (!room.library.length) return false;
    // 曲库里只剩（已知的）短歌时照常定一首：这里是同步的，没法读时长，
    // 真抽到短歌由 pickSong() 认下来并说明（见 SHORT_LIBRARY_LOG）。
    const rel = chooseSongRel(room) || anySongRel(room);
    const sid = randomBytes(8).toString('hex');
    room.usedSongs.add(rel);
    room.songs.set(sid, rel);          // /audio?song=<nextSongId> 现在就能用
    room.nextSongId = sid;
    room.nextSongRel = rel;
    room.nextSongDuration = 0;
    room.nextSongStartAt = 0;          // 下一首的段起点（ADR-0011）：这一首有多长才知道
    room.nextSongNextStartAt = 0;
    room.nextSongThirdStartAt = 0;     // 第三段起点（ADR-0039：三段一起定、一起下发）
    // 顺手在**后台**读这一首的歌长（ADR-0011）：读到了就能把下一首的段起点定好，
    // 客户端在副歌里就能按它把下一首的片段取回来 ⇒ 换歌那一刻直接出声（不用现取）。
    // 这里必须同步（调用点在时钟里，不能 await）⇒ 读回来之后由时钟 tick 认出脏标志 ⇒ 落盘 + 推快照。
    void planNextSongSegments(room, rel);
    return true;
  }

  // 等精确歌长要等多久：等几轮、每轮隔几秒（ADR-0036）。
  // 一局里下一首是**开局时**定的 ⇒ 从开局到换歌之间有整首歌的时间（几十秒）⇒
  // 给它 30 轮 × 2 秒 = 1 分钟的机会，够 info 缓存热起来。
  // 每轮就是再读一次标题（读的是本地缓存 + DAV 的标签 ⇒ 便宜）。
  const EXACT_WAIT_ROUNDS = 30;
  const EXACT_WAIT_MS = 2000;
  // 这个等待是**后台任务** ⇒ 别让它把进程吊着（unref）：
  // 服务端自己有 400ms 一拍的时钟在跑，进程不会因为少这一次等待就退出；
  // 而测试里「永远等不到精确歌长」那种房间，不该拖住整个测试文件跑完。
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

  // 后台读下一首的歌长 ⇒ 定好它的段起点（ADR-0011）。
  // **只用精确值**：服务端 ffprobe 探出来的长度是估的（VBR 可能偏小 9%，ADR-0010）⇒
  // 拿估的值定起点，起点可能落在歌的外面（静音）。估的值只当「还不知道」。
  // 精确值的来源：info 缓存（这首歌放过 ⇒ 缓存里有）。
  //
  // **估的时候不要就此收手**（ADR-0036）：info 缓存（整首解码算出来的精确长度）在后台慢慢变热
  // （`serve.mjs` 的 readTitle 会 warmInfo）⇒ 等它热了再读一次就是精确值 ⇒ 起点能定下来。
  // 这一步是「下一首的第一段能在倒计时里就取回来」的前提：客户端要取那一段，必须先在快照里
  // 看到服务端给出的起点；服务端给不出起点（估的不算），客户端就没有窗口。
  // 下一首读不出来 ⇒ 把它退回曲库、重抽一首（ADR-0048）。
  // 只换「下一首」：正在播的这一首不能动（大家正在听）；新那一首由新的 planNextSongSegments 接着定起点。
  // 换的次数有上限（MAX_NEXT_REPICKS）：曲库里坏文件成堆时，不能无限翻 —— 翻完就用现这一首，
  // 让客户端按「没有起点」的旧路走（到点现取），而不是把房间卡在副歌。
  const MAX_NEXT_REPICKS = 3;
  function repickNextSong(room) {
    room.nextSongRepicks = (room.nextSongRepicks || 0) + 1;
    if (room.nextSongRepicks > MAX_NEXT_REPICKS) {
      addLog(room, '坏文件太多，下一首就不再换了');
      return;
    }
    if (room.nextSongRel) room.usedSongs.delete(room.nextSongRel);
    if (room.nextSongId) room.songs.delete(room.nextSongId);
    room.nextSongRel = '';
    room.nextSongId = '';
    room.nextSongDuration = 0;
    room.nextSongStartAt = 0;
    room.nextSongNextStartAt = 0;
    room.nextSongThirdStartAt = 0;
    if (!prepareNextSong(room)) return;
    room.nextSongMetaDirty = true;   // 快照里 nextSongId 变了 ⇒ 时钟 tick 落盘 + 推
  }

  async function planNextSongSegments(room, rel) {
    let meta = null;
    let sec = 0;
    for (let round = 0; round < EXACT_WAIT_ROUNDS; round++) {
      meta = await readSongMeta(room, rel);
      if (!meta) return;
      // 这一首在 DAV 上读不出来（不是「没标签」，是一个字节都读不到）：等下去也不会变好，
      // 而且它永远不会有起点 ⇒ 客户端的「下一首第 1 段」永远取不到 ⇒ 换歌门直等到 8 秒超时。
      // ⇒ 抽到就换一首（ADR-0048）。换完这一首的事就结束了，新那一首由新的一趟去定。
      if (meta.readable === false) {
        markBad(rel);
        if (room.nextSongRel !== rel || !room.nextSongId) return;
        addLog(room, `下一首读不出来，换一首：${nameOf(rel)}`);
        repickNextSong(room);
        return;
      }
      sec = Math.round(Number(meta.duration) || 0);
      // 读到精确值了 ⇒ 不用再等
      if (sec > 0 && !meta.durationEstimated) break;
      // 读回来之前房间已经换歌 / 下一首换人了 ⇒ 这份读数作废
      if (room.nextSongRel !== rel || !room.nextSongId) return;
      await sleep(EXACT_WAIT_MS);
    }
    if (!(sec > 0)) return;
    if (meta.durationEstimated) return;      // 估的：用它定起点会让起点落在歌的外面（静音）
    // 读回来之前房间已经换歌 / 下一首换人了 ⇒ 这份读数作废
    if (room.nextSongRel !== rel || !room.nextSongId) return;
    room.nextSongDuration = sec;
    // 起点只定一次：定过了就别改（客户端已经按它把字节取回来了）
    if (!(room.nextSongStartAt > 0)) {
      room.nextSongStartAt = randomStartSec(sec);
      room.nextSongNextStartAt = randomStartSec(sec);
      // 第三段也一起定（ADR-0039）：客户端要把三段都提前取回来 ⇒ 三个起点一次发下去，
      // 免得它分两次等（第二段、第三段的起点晚到 ⇒ 那两段取不回来）。
      room.nextSongThirdStartAt = randomStartSec(sec);
    }
    room.nextSongMetaDirty = true;   // 时钟 tick 认出它 ⇒ 落盘 + 推快照
  }

  // 当前这一首的歌长：服务端自己等精确值（ADR-0046）。
  //
  // 为什么不用客户端报：切片模式下客户端那份精确值来自 ?info=1 ⇒ 服务端读的是**同一个**
  // info 缓存（单飞）⇒ 客户端报上来只是多一个来回，还没有服务端自己等快。
  // 真正需要救的是「服务端啥都不知道」：ffprobe 探不到 / 标签与侧车都没有 ⇒
  // `room.songDuration = 0` ⇒ 起点定不了 ⇒ 只能从 0:00 开播（那是前奏，剧透）。
  // 这里等 info 缓存热起来，拿到精确值就：
  //   · 把数字改对（估的 → 精确的，ADR-0010：估的不敢用来定起点）；
  //   · 起点还没定 ⇒ 现在定（倒计时里就能把第一段取回来，ADR-0004）；
  //   · 已经在猜歌、而之前是从 0:00 播的 ⇒ 换成随机片段（resegmentSolo）。
  // 估的值被纠正时**只改数字、不换段**（ADR-0010）：换段会把正在猜的这一段换掉。
  async function planCurrentSongLength(room, rel, sid) {
    let meta = null;
    let sec = 0;
    for (let round = 0; round < EXACT_WAIT_ROUNDS; round++) {
      meta = await readSongMeta(room, rel);
      if (!meta) return;
      sec = Math.round(Number(meta.duration) || 0);
      if (sec > 0 && !meta.durationEstimated) break;   // 拿到精确值了 ⇒ 不用再等
      if (room.songId !== sid) return;                  // 换歌了 ⇒ 这份读数作废
      await sleep(EXACT_WAIT_MS);
    }
    if (!(sec > 0)) return;
    if (meta.durationEstimated) return;   // 估的：用它定起点会让起点落在歌的外面（静音）
    if (room.songId !== sid) return;      // 换歌了 ⇒ 这份读数作废
    const wasUnknown = !(room.songDuration > 0);
    room.songDuration = sec;
    room.songDurationEstimated = false;
    if (room.mode === 'solo') {
      if (room.phase === 'starting') {
        // 倒计时里 ⇒ 把这一首的段起点定好（客户端趁倒计时把第一段取回来）
        ctx.flow.prepareSoloSegments(room);
      } else if (room.phase === 'guessing' && wasUnknown) {
        // 已经在猜歌了，而之前是从 0:00 播的（那是前奏）⇒ 换成随机片段
        ctx.flow.resegmentSolo(room);
      }
    }
    room.songMetaDirty = true;   // 时钟 tick 认出它 ⇒ 落盘 + 推快照
  }

  async function pickSong(room) {
    // 选了歌单的局：抽歌池是建房时定死的快照，曲库空了也不回头去抓整库
    if (!room.library.length && room.sid && !room.playlistId) {
      try { room.library = await dav.listFiles(room.sid); } catch { room.library = []; }
    }
    if (!room.library.length) {
      addLog(room, '曲库是空的，没法抽歌');
      room.phase = 'done';
      return { rel: '', sid: '', changed: true };   // 3c-4：曲库空了也落盘 → changed = true
    }
    // 倒计时里已经定好下一首了就直接用它（客户端可能连字节都下完了）
    let rel = room.nextSongRel || '';
    let sid = room.nextSongId || '';
    const preparedRel = rel;                                // 准备好的那一首（不是它就不沿用它的时长）
    const preparedDuration = room.nextSongDuration || 0;
    // 副歌里就定好的段起点（ADR-0011）：客户端按它预取过字节 ⇒ 换过去时沿用，别重抽（换了那份字节就白下了）
    const preparedStartAt = room.nextSongStartAt || 0;
    const preparedNextStartAt = room.nextSongNextStartAt || 0;
    const preparedThirdStartAt = room.nextSongThirdStartAt || 0;
    room.nextSongRel = '';
    room.nextSongId = '';
    room.nextSongDuration = 0;
    room.nextSongStartAt = 0;
    room.nextSongNextStartAt = 0;
    room.nextSongThirdStartAt = 0;
    // 抽歌 + 读歌长：抽到不足 MIN_SONG_SEC 的歌就把它退回曲库、换一首重抽。
    // 读的次数有界（MAX_PICK_TRIES）：缓存里已经知道太短的候选不花这一次读；
    // 读不到时长 = 未知 → 直接放行；库里的候选全是短歌时认下一首、照常开局（绝不让房间卡成 done）。
    //
    // 「读不出来」不等同于「未知」（ADR-0048）：文件在曲库里躺着、PROPFIND 列得出来，
    // GET 却永远 404 / 502（GBK 文件名、或者 NAS 上的死文件）⇒ 这一首永远不会出声，
    // 三个起点也会全被定成 0:00（没有时长），换歌门还得硬等 8 秒超时。
    // 所以：**读不出来就换一首**（记进 badFiles，同一次开局不再抽它），
    // 日志里点名说清楚，主人去曲库里收拾那个文件。
    let meta = null;
    let sec = 0;
    let estimated = false;      // 这个长度是**估的**（服务端 ffprobe 探出来的，ADR-0010）还是精确的
    let reads = 0;
    let badPicks = 0;             // 这一轮抽到几个读不出来的（也受 MAX_PICK_TRIES 管）
    let acceptShort = false;      // 兜底：库里的候选全是（已知的）短歌，这一首照放
    const dropCandidate = () => {  // 退回曲库：不算「放过」，也不占 songs 里的号
      room.usedSongs.delete(rel);
      room.songs.delete(sid);
      rel = '';
      sid = '';
    };
    for (;;) {
      if (!rel) {
        rel = chooseSongRel(room);
        if (!rel) {
          rel = anySongRel(room);
          acceptShort = true;
          addLog(room, SHORT_LIBRARY_LOG);
        }
        room.usedSongs.add(rel);
        sid = randomBytes(8).toString('hex');
        room.songs.set(sid, rel);
      }
      // 缓存里已经知道太短 / 读不出来：不花读的次数，直接退回换一首
      if (!acceptShort && knownShort(rel)) { dropCandidate(); continue; }
      if (!acceptShort && knownBad(rel)) { dropCandidate(); continue; }
      meta = await readSongMeta(room, rel);
      reads += 1;
      // 文件本身读不出来（区别于「读到了但没标签」）：换一首。
      // 兜底（acceptShort）时不换：那时候库里的候选已经被筛过一轮，再转也抽不出别的。
      if (meta && meta.readable === false) {
        badPicks += 1;
        markBad(rel);
        addLog(room, `曲库里这首读不出来，换一首：${nameOf(rel)}`);
        if (badPicks < MAX_PICK_TRIES && !acceptShort) { dropCandidate(); continue; }
        addLog(room, '读不出来的歌太多，这一首先放着（可能不会有声音）');
        break;
      }
      sec = Math.round(Number(meta && meta.duration) || 0);
      // 「估的」= 服务端自己探出来的（`meta.durationEstimated`，ADR-0010）：可能是 VBR 差个 9%。
      estimated = !!(meta && meta.durationEstimated);
      // **只把精确值进缓存**：估计值会偏小 ⇒ 拿它判「太短」会把一首 50 秒的歌当成 44 秒的短歌扔掉。
      if (sec > 0 && !estimated) ctx.caches.durationCache.set(rel, sec);
      // 「太短」的判断也只认精确值（估计值偏小 ⇒ 可能误杀）
      if (acceptShort || !(sec > 0 && !estimated && sec < MIN_SONG_SEC)) break;   // 够长 / 未知 / 估的 / 兜底：就它了
      if (reads >= MAX_PICK_TRIES) {
        // 读的次数用完了：认下这一首，别把开局拖住（日志里说清楚）
        addLog(room, `曲库里的歌都太短（这首 ${sec} 秒），这一局按整首循环放`);
        break;
      }
      dropCandidate();
    }
    clearParts(room, 'cur');   // 新的一首：重新等人报告「我加载好了」
    room.songId = sid;
    room.songKey = ctx.songKeyFor(rel);   // 稳定的缓存键（同一个文件永远是同一个）
    room.songTitle = '';
    room.songArtist = '';
    room.songYear = 0;
    room.songAlbum = '';
    room.songDuration = 0;
    room.songDurationEstimated = false;   // 这一首的歌长是「估的」还是精确的（ADR-0010）
    // 副歌起点不再由客户端上报（ADR-0046）：服务端自己分析整首就得出起点（?info=1 的 chorusAt），
    // 客户端报一遍只是把同一个数在房间里传一趟 ⇒ 这一族（chorusCache / chorusAt）已删。
    if (meta) {
      // 文件名拆一份备用：标签 / json 缺歌名或歌手时（比如老 json 把歌手写成了歌名）补上。
      // 次序以服务端认出来的为准（`meta.order`：标签或曲库里的 json 对得上文件名哪一边），
      // 房间传进来的次序只是兜底 —— 页面没存过次序时它永远是 'artist'，会把歌名歌手弄反。
      const order = meta.order === 'title' ? 'title' : (meta.order === 'artist' ? 'artist' : room.nameOrder);
      const stem = rel.split('/').pop().replace(/\.[^.]+$/, '');
      const named = splitName(stem, order);
      room.songTitle = meta.title || named.title || stem;
      // 歌手缺了才用文件名补；补上来的那份如果正好等于歌名（说明次序猜错了）就换一种拆法
      const swap = splitName(stem, order === 'title' ? 'artist' : 'title');
      const sameAsTitle = (v) => !!v && normText(v) === normText(room.songTitle);
      room.songArtist = meta.artist
        || (sameAsTitle(named.artist) ? '' : named.artist)
        || (sameAsTitle(swap.artist) ? '' : swap.artist)
        || '';
      room.songAlbum = meta.album || '';
      room.songYear = Number(meta.year) || 0;
    } else {
      // 读不到标签（DAV 抖动 / 没填时长）：只留文件名，时长当未知
      room.songTitle = rel.split('/').pop().replace(/\.[^.]+$/, '');
    }
    // 这一首多长：服务端读到多少算多少（标签 / 侧车 / info 缓存 / ffprobe 探测，ADR-0010）
    room.songDuration = sec;
    room.songDurationEstimated = estimated;
    // 下一首的歌长（服务端自己等出来的**精确值**，ADR-0011 / ADR-0046）：
    // 只对「准备好的那一首」有效，换过歌就不能套用。
    if (preparedDuration && rel === preparedRel && (!room.songDuration || room.songDurationEstimated)) {
      room.songDuration = preparedDuration;
      room.songDurationEstimated = false;
    }
    // 服务端还没拿到精确歌长（估的、或压根不知道）⇒ 后台等 info 缓存热起来（ADR-0046）：
    // 客户端不再上报歌长了（那条链是冗余的）⇒ 精确值只能由服务端自己等。
    if (!room.songDuration || room.songDurationEstimated) void planCurrentSongLength(room, rel, sid);
    addLog(room, room.mode === 'solo'
      ? `第 ${room.songIndex + 1} 首开始`
      : `第 ${room.songIndex + 1} 首开始拍卖`);
    // 备好的段起点（ADR-0011）：交给调用方（flow.prepareSoloSegments）落进这一首 ——
    // 只有「抽到的还是准备好的那一首」才算数（换过歌的话客户端预取的是另一首的字节）。
    const prepared = (rel === preparedRel && preparedStartAt > 0)
      ? { startAt: preparedStartAt, nextStartAt: preparedNextStartAt, thirdStartAt: preparedThirdStartAt }
      : null;
    return { rel, sid, changed: false, prepared };   // 3c-4：这一支没落盘 → changed = false
  }

  // 开赛前先确认曲库真的连得上（并且不为空），否则不让开赛
  // 连一次曲库看看通不通（不碰房间）
  async function checkLibrary(sid, prevError) {
    if (!sid) {
      return { status: 'error', count: 0, error: prevError || '还没连上 WebDAV 曲库', at: Date.now(), files: [] };
    }
    try {
      const files = await dav.listFiles(sid);
      return {
        status: files.length ? 'ok' : 'empty',
        count: files.length,
        error: files.length ? '' : `曲库是空的（扫到 0 首）：先往曲库里放几首歌`,
        at: Date.now(),
        files,
      };
    } catch (e) {
      return { status: 'error', count: 0, error: `连不上 WebDAV 曲库：${e?.message || e}`, at: Date.now(), files: [] };
    }
  }

  async function verifyLibrary(room) {
    const st = await checkLibrary(room.sid, room.davState && room.davState.error);
    // 选了歌单的局：抽歌池是建房那一刻的快照，连接重验只更新曲库状态，不覆盖池子（ADR-0049）
    if (!room.playlistId) room.library = st.files;
    room.davState = { status: st.status, count: st.count, error: st.error, at: st.at };
    return { ok: st.status === 'ok', error: st.error, changed: true };   // 3c-4：原来会落盘 → changed = true
  }

  return { chooseSongRel, anySongRel, readSongMeta, prepareNextSong, pickSong, verifyLibrary, checkLibrary };
}
