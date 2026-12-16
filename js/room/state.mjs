/* 房间状态机里的纯 helper：判定、排名、格式化、日志/聊天写入。
 *
 * 语句整段从 js/room.mjs（以及上一棒暂住在 js/room/snapshot.mjs 的三个）搬过来，
 * 只去掉了一层嵌套缩进：函数体、默认值、语义一个字没改。
 *
 * 本模块只导出纯函数与常量，顶层零副作用：不碰 document/window/localStorage/网络，
 * 也没有任何模块级可变状态（Map/Set/let 缓存一律不许出现在这里）。
 */
import { randomBytes } from 'node:crypto';
import { MAX_CHAT, MIN_PLAYERS, DEFAULT_SONGS, SOLO_DEFAULT_SONGS, SOLO_DEFAULT_DUR,
         SOLO_TEMPOS, SOLO_TEMPO_SHORT, SOLO_TEMPO_LONG, SOLO_DEFAULT_TEMPO } from '../room-protocol.mjs';

// 数值归一：建房参数与恢复记录都靠它夹到合法区间
export const clampInt = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

// 玩家名的比较口径（ADR-0029）：trim → NFKC（全角折成半角）→ 忽略大小写。
// **显示**时保留玩家写的原样，只有「这两个名字算不算同一个」这件事按这个口径比 ——
// 否则「ＬＯＶＥ」和「love」、「小明」和「小明 」能同时挤进一个房间。
export function nameKey(s) {
  return String(s || '').trim().normalize('NFKC').toLowerCase();
}

// 会话凭据（ADR-0030）：座位发一张通行证，客户端每个请求都带上它。
// 服务端只认它认人，不再信客户端自报的 pid（pid 谁都能抄）。
export function newSecret() {
  return randomBytes(16).toString('hex');
}

// 按凭据找座位：座位的 secret 对得上就是它（找不到就是没有这个座位）
export function seatOfSecret(room, secret) {
  const s = String(secret || '').trim();
  if (!s) return null;
  for (const p of room.players.values()) if (p.secret === s) return p;
  return null;
}

// 队伍/队员
export function sideOf(room, id) { return room.sides[id]; }
export function sizeOf(room, id) { return room.sides[id].members.length; }

// 队长（第一个加入这队的人）
export function captainOf(room, id) { return room.sides[id].members[0] || null; }

// 红蓝互换（纯函数、无状态）。
// 3d 收编：这里是**单一权威源** —— 原 js/room.mjs 门面那份随 tick 搬走、
// js/room/flow.mjs 那份（3c-3 加的 export）改为从这里 import 且不再 re-export。
export const other = (side) => (side === 'red' ? 'blue' : 'red');

// 个人得分排名（结算页用）：得分高的排前面；同分比**总用时**（答对那几回的用时之和，
// 越短越靠前），再比猜对次数，最后按名字
export function standingsOf(room) {
  const list = [];
  for (const [pid, p] of room.players) {
    list.push({
      id: pid,
      name: p.name,
      side: p.side,
      points: room.playerScores.get(pid) || 0,
      correct: room.solvedCount.get(pid) || 0,
      timeMs: room.playerTimes.get(pid) || 0,   // 总用时（同分时排先后用）
      online: !!p.online,          // 在线标记（跟大厅一个口径）
      left: false                   // 还在房里
    });
  }
  // 已经离场的人（ADR-0032）：分没丢，榜上留着，标「已离场」。
  // 他们的 id 是空串 ⇒ 客户端不会把哪一行当成「我」（人已经不在房里了）。
  for (const r of room.leftScores.values()) {
    list.push({
      id: '',
      name: r.name,
      side: r.side,
      points: r.points || 0,
      correct: r.correct || 0,
      timeMs: r.timeMs || 0,
      online: false,
      left: true
    });
  }
  list.sort((a, b) => (b.points - a.points) || (a.timeMs - b.timeMs) || (b.correct - a.correct) || a.name.localeCompare(b.name, 'zh'));
  list.forEach((x, i) => { x.rank = i + 1; });
  return list;
}

// 结算页的「再来一局 / 离开房间」表态：谁点了什么、还差几个人
export function rematchOf(room, pid) {
  const votes = {};
  let again = 0, quit = 0;
  for (const [id, v] of room.rematch) {
    votes[id] = v;
    if (v === 'quit') quit++; else again++;
  }
  const total = room.players.size;
  return {
    myVote: room.rematch.get(pid) || '',
    votes,
    again,
    quit,
    waiting: Math.max(0, total - again - quit),
    total
  };
}

// 这一首猜对的人（单排：soloCorrect 里的人；拍卖：room.solved 那位）
export function solversOf(room) {
  if (room.mode === 'solo') return room.soloCorrect.map((x) => x.id);
  return room.solved && room.solved.playerId ? [room.solved.playerId] : [];
}

// 秒数写成 m:ss（日志、提示里用）
export function clock(sec) {
  const n = Math.max(0, Math.round(sec || 0));
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
}

// 随机起点：整首歌中间挑一段（避开开头结尾）
export function randomStartSec(total) {
  const lo = 3;
  const hi = total ? Math.max(lo, total - 30) : 0;
  if (hi > lo) return lo + Math.floor(Math.random() * (hi - lo + 1));
  return hi === lo ? lo : 0;
}

// 副歌阶段进下一首：这一首里的人（报过这一首加载的人）都点了「进入下一首」才算齐。
// 中途加入的人没报过这一首的加载 ⇒ 他不欠这一首的账，不该由他卡住整个房间（ADR-0017）。
// 掉线的人同样不算数（他不算「这一首里的人」，在线的人才算数）。
export function songReadyAll(room) {
  const online = [...room.players.values()].filter((p) => p.online);
  if (!online.length) return false;
  // 欠这一首的账的人 = 在这一首里的人
  const inSong = online.filter((p) => hasPart(room, 'cur', p.id, 'seg1'));
  // 没人欠这一首的账（房里的人都是中途进来的）⇒ 不用等，直接换歌
  if (!inSong.length) return true;
  return inSong.every((p) => room.ready.has(p.id));
}

// 在线的人都把这一首的音频加载好了（都加载完才许进下一首，免得有人还在缓冲就切歌）
export function onlineLoadedAll(room) {
  const online = [...room.players.values()].filter((p) => p.online);
  if (!online.length) return false;
  return online.every((p) => hasPart(room, 'cur', p.id, 'seg1'));
}

// 这一轮「该等的人」：**开播那一刻在房里、在线的人**（ADR-0018）。
// 房间开播时等的就是他们（开播门 onlineLoadedAll 数的是在线的人）——
// 谁在等谁的音频，只有这批人算数。
// 中途加入的人不在其中：他不欠**这一轮**的账（与 ADR-0017 同一个道理），
// 他的到达不许把整轮倒计时推回起点（那会让所有人陪他从 60 秒重来）。
// 掉线的人也不算数（他不算「在等的人」，在线的人才算数）。
export function roundWaiters(room) {
  const online = [...room.players.values()].filter((p) => p.online);
  const ids = room.roundWaitIds;
  if (!ids || !ids.size) return online;   // 没有记录（这一轮还没记下等人）⇒ 退回「在线的人」
  return online.filter((p) => ids.has(p.id));
}

// 下一首：在线的人都把它取到本机了吗（换歌那一刻必须先满足，否则会有人边下边听）
export function onlineNextLoadedAll(room) {
  const online = [...room.players.values()].filter((p) => p.online);
  if (!online.length) return false;
  return online.every((p) => hasPart(room, 'next', p.id, 'seg1'));
}

// 还没加载完的人（写进提示里）
export function loadingNames(room) {
  return [...room.players.values()]
    .filter((p) => p.online && !hasPart(room, 'cur', p.id, 'seg1'))
    .map((p) => p.name)
    .join('、');
}

/* ================= 「哪一块加载好了」（ADR-0039） =================
   房间里记的是**每个人哪些块到手了**（seg1 / seg2 / seg3 / chorus），
   不是「谁加载好了」—— 四块都记：客户端流水线每取完一块就报一声（ADR-0039），
   服务端把它记下来 ⇒ 房间随时说得清「每个人走到哪一步了」。
   但**门只认第 1 段**（换歌那一刻要播的就是它；第 2 段 20 秒后、第 3 段 40 秒后、
   副歌片段 45 秒后才用得上 ⇒ 等它们等于白等）。
   role：'cur' = 当前这一首，'next' = 下一首（副歌里预取的那一首）。 */
export function partsOf(room, role) {
  return role === 'next' ? room.nextLoadedParts : room.loadedParts;
}

// 这个人这块到手了没有
export function hasPart(room, role, pid, part = 'seg1') {
  const s = partsOf(room, role).get(pid);
  return !!(s && s.has(part));
}

// 记一笔「这块到手了」；返回 true = 房间的样子变了（要落盘、要广播）
export function markPart(room, role, pid, part) {
  const m = partsOf(room, role);
  let s = m.get(pid);
  if (!s) { s = new Set(); m.set(pid, s); }
  if (s.has(part)) return false;
  s.add(part);
  return true;
}

export function clearParts(room, role) {
  partsOf(room, role).clear();
}

// 这个人走了 ⇒ 他的「哪一块好了」全清（留着会卡住下一首）
export function dropParts(room, pid) {
  room.loadedParts.delete(pid);
  room.nextLoadedParts.delete(pid);
}

// 报过第 1 段的人（这一首里的人 / 门等的那批人）
export function seg1Ids(room, role) {
  const out = new Set();
  for (const [pid, parts] of partsOf(room, role)) if (parts.has('seg1')) out.add(pid);
  return out;
}

export function seg1Count(room, role) {
  let n = 0;
  for (const parts of partsOf(room, role).values()) if (parts.has('seg1')) n += 1;
  return n;
}

// 给快照看的一眼版：{ pid: ['seg1', 'seg2'] }
export function partsView(room, role) {
  // 按流水线的顺序排（seg1 → seg2 → seg3 → chorus），不按字母序 —— 人看的是进度。
  const ORDER = ['seg1', 'seg2', 'seg3', 'chorus'];
  const out = {};
  for (const [pid, parts] of partsOf(room, role)) {
    out[pid] = ORDER.filter((p) => parts.has(p));
  }
  return out;
}

/* 歌名能不能公开：副歌之后公开，调试房一直公开。
 *
 * 这把尺只有一把：快照（歌名能不能下发，js/room/snapshot.mjs）与脱敏
 * （说出去的话要不要遮，js/room/mask.mjs）都用它（ADR-0026）。
 * 各写一份必然漂移 —— 快照放宽了、脱敏没跟上，就等于漏。
 */
export function isRevealed(room) {
  return room.phase === 'chorus' || room.phase === 'done' || !!room.debug;
}

export function addLog(room, text, cls, by, quiet) {
  // cls：'ok' 成功色 / 'err' 危险色（聊天框里照着上色，猜对猜错一眼分得出来）
  //      'ready' / 'cancel' 是准备、取消准备的「只出声」标记（跟着快照广播给整个房间）
  // by：这件事是谁做的（pid）—— 页面上用它判断这条提示要不要弹给自己
  // quiet：只用来触发音效，不写进聊天框
  const item = { at: Date.now(), text };
  if (cls) item.cls = cls;
  if (by) item.by = by;
  if (quiet) item.quiet = true;
  room.log.push(item);
  if (room.log.length > 200) room.log.shift();
}

export function addChat(room, pid, text) {
  const p = room.players.get(pid);
  const msg = {
    id: randomBytes(4).toString('hex'),
    at: Date.now(),
    side: p ? p.side : null,
    name: p ? p.name : '系统',
    playerId: pid || null,
    text: String(text || '').trim().slice(0, 200)
  };
  if (!msg.text) return null;
  room.chat.push(msg);
  if (room.chat.length > MAX_CHAT) room.chat.shift();
  return msg;
}

// —— 练习模式（ADR-0023）——
// 练习模式**不是**节奏档位，是一个独立的标记：一个人、不计分不结算、没有首数上限。
// 但它仍是一局，时长与段长照建房时选的「猜歌时长」「片段时长」来（跟普通房共用同一套）。
// ADR-0015 那套「练习 = 档位」的说法已被 0023 取代。
// 这个 helper 是服务端认出「这是练习房」的唯一地方，别处别自己判 room.practice。
export function isPractice(room) {
  return !!(room && room.practice);
}

// 恢复旧房间记录时把老的档位名翻译成新的（ADR-0015 的 'normal'/'practice' → ADR-0023）：
// 'normal' ⇒ 长档（60 秒）—— 老房保留它原来的节奏，不拿新默认值去改；
// 'practice' ⇒ 短档 + 练习标记（老的练习房建的时候时长写死 30 秒）。
export function restoreTempo(tempo, practice) {
  if (tempo === 'practice') return { tempo: SOLO_TEMPO_SHORT, practice: true };
  if (tempo === 'normal') return { tempo: SOLO_TEMPO_LONG, practice: !!practice };
  return { tempo: SOLO_TEMPOS[tempo] ? tempo : SOLO_DEFAULT_TEMPO, practice: !!practice };
}

// 一题分几段：由「题长 ÷ 段长」推出来（不写死）——
// 短档 30/10 = 3 段，中档 45/15 = 3 段，长档 60/20 = 3 段。
export function segmentCount(room) {
  const seg = room && room.segmentMs > 0 ? room.segmentMs : 15000;
  const round = room && room.roundMs > 0 ? room.roundMs : 45000;
  return Math.max(1, Math.round(round / seg));
}

// 这一首是不是最后一首：练习模式没有首数上限 ⇒ 永远不是（否则会提前进结算）
export function isLastSong(room) {
  return room.totalSongs > 0 && room.songIndex + 1 >= room.totalSongs;
}

export function canStart(room) {
  if (room.mode === 'solo') {
    const n = [...room.players.values()].filter((p) => p.online).length;
    if (!n) return { ok: false, why: '还没人进房间' };
    // 练习模式一个人就能开赛（它只容一个人，见 actions-lobby.mjs 的 join）
    if (!isPractice(room) && n < MIN_PLAYERS) return { ok: false, why: `房间里只有你一个人，等别人进来才能开始` };
    return { ok: true };
  }
  const r = sizeOf(room, 'red'), b = sizeOf(room, 'blue');
  if (!r || !b) return { ok: false, why: '两队都要有人才能开始' };
  if (Math.abs(r - b) > 1) return { ok: false, why: `两队人数相差不能超过 1（现在红队 ${r} 人、蓝队 ${b} 人）` };
  return { ok: true };
}

// 这队这一轮要听多少秒：自己出的价 + 前面失败的轮数（最多 5 秒）
export function durationFor(room, side) {
  const base = room.bids[side] || 3;
  return Math.min(5, base + (room.round - 1));
}
export function makeRoom(opts = {}) {
  const id = randomBytes(4).toString('hex');
  const mode = opts.mode === 'solo' ? 'solo' : 'bid';
  // 猜歌时长的档位（ADR-0023）：客户端只送档位名，题长与段长由服务端的档位表给
  // ⇒ 两端只有一份数字。练习房也用建房时选的那一档（它只是玩法不同，不是不计时长）。
  const practice = mode === 'solo' && !!opts.practice;
  const tempo = mode === 'solo' && SOLO_TEMPOS[opts.tempo] ? opts.tempo : SOLO_DEFAULT_TEMPO;
  const beat = SOLO_TEMPOS[tempo];
  const room = {
    id,
    createdAt: Date.now(),
    ownerId: '',            // 房主的 pid（建房的人）——歌曲数、每首播放时长只有他能定
    emptySince: 0,          // 房间从什么时候起空着的（0 = 还有人）；空够 12 小时就删掉（ADR-0031）
    mode,                  // bid（拍卖）| solo（单排）
    tempo,                 // 猜歌时长档位：short | mid | long —— 建房时定死
    practice,               // 练习模式标记（ADR-0023）：一个人、不计分不结算、没有首数上限
    roundMs: beat.roundMs,   // 一题多长（这一局的所有端都按它算倒计时）
    segmentMs: beat.segmentMs, // 每段多长
    // 练习模式没有首数上限：totalSongs = 0 表示「一直换歌」。
    // 别拿 0 当「没有下一首」用 —— 「还有下一首吗」看的是 isLastSong(room)（ADR-0015）
    totalSongs: practice
      ? 0
      : clampInt(opts.totalSongs, 1, 100, mode === 'solo' ? SOLO_DEFAULT_SONGS : DEFAULT_SONGS),
    soloDur: clampInt(opts.soloDur, 1, 30, SOLO_DEFAULT_DUR),   // 单排模式每首播多少秒
    sides: {
      red: { id: 'red', name: '红队', members: [] },
      blue: { id: 'blue', name: '蓝队', members: [] },
      solo: { id: 'solo', name: '所有人', members: [] }
    },
    players: new Map(),
    phase: 'lobby',          // lobby | bidding | claiming | guessing | chorus | done
                            // 单排模式：lobby | starting | guessing | chorus | done
    startLock: false,        // 开赛的幂等锁：开赛中间（await 窗口）不再开第二个
    score: { red: 0, blue: 0 },
    playerScores: new Map(),  // pid → 个人得分（结算排名用）
    solvedCount: new Map(),   // pid → 猜对了几次
    playerTimes: new Map(),   // pid → 答对那几回的用时之和（毫秒）—— 同分时排先后（ADR-0014）
    // 已经离场的人留下的分（ADR-0032）：键 = 玩家身份（clientId），值 = {name, side, points, correct, timeMs}。
    // 座位没了分不能跟着没 —— 挪到这里，他再进同一个房间就把分拿回去；
    // 榜上他还在，标「已离场」（新一局开始时一起清掉，见 actions-play.mjs / game.mjs）。
    leftScores: new Map(),
    soloCorrect: [],          // 单排模式：这一首已经答对的人（每人一份：得了多少分、用了几秒）
    nowPoints: 0,             // 「现在猜对得几分」—— 单排猜歌阶段，随用时往下掉（ADR-0014）
    rematch: new Map(),       // pid → 'again' | 'quit'（结算页的表态）
    rematchDeadline: 0,       // 表态窗口什么时候到点（服务端时钟的绝对毫秒；0 = 窗口没开）
                               // 窗口开着 = 结算页正在收表态（ADR-0035）
    songIndex: 0,            // 第几首（0 起）
    songId: null,            // 不透明的歌曲 id（客户端拿它换音频，别把文件名泄出去）
    songKey: '',            // 同一首歌稳定的缓存键（不泄露文件名）
    songs: new Map(),        // songId → 曲库里的相对路径
    songTitle: '',
    songArtist: '',
    songDuration: 0,           // 这一首多长（秒）—— 服务端自己拿的（ADR-0010：标签 / 侧车 / info 缓存 / ffprobe 探测）
    songDurationEstimated: false,  // 上面那个长度是**估的**吗（探测出来的 ⇒ 差几秒是常事 ⇒ 纠正时不换段）
    songMetaDirty: false,      // 后台等到了精确歌长 ⇒ 时钟 tick 认出它 ⇒ 落盘 + 推快照（ADR-0046）
    usedSongs: new Set(),
    round: 1,                // 这首歌的第几轮
    bids: { red: null, blue: null },     // 每队目前最短的出价（秒）
    bidBy: { red: '', blue: '' },         // 出价的人（显示用）
    bidTurn: 'red',                      // 现在轮到哪个队出价（每队一个固定 5 秒窗口）
    bidDeadline: 0,
    countdownUntil: 0,       // 全员准备好后的开场倒计时（到点才真正开拍）
    nextSongAt: 0,           // 副歌里大家都准备好了，3 秒倒计时进下一首（两种模式一样）
    nextSongId: '',          // 倒计时一开始就定下的下一首（客户端好在这几秒里先下载）
    nextSongRel: '',
    nextSongDuration: 0,     // 客户端的倒计时预取顺手报回来的长度
    // 下一首的**段起点**（ADR-0011）：客户端在副歌里问到了这一首有多长 ⇒ 服务端现在就能把
    // 它的段起点定好，随快照下发 ⇒ 客户端趁还在副歌里把下一首的片段取回来，换歌那一刻直接出声。
    //   0 = 还没定（下一首的歌长还不知道：客户端还没问，或问了没问出来）。
    nextSongStartAt: 0,
    nextSongNextStartAt: 0,  // 下一首的第二段起点（同样 0 = 还没定）
    nextLoadedParts: new Map(),   // 副歌里已经把下一首的音频取到本机的人（按块记，ADR-0039）
    awaitingLoad: false,     // 换下一首的 3 秒数完了，但还有人的音频没取完：先停在副歌等他们
    awaitingLoadSince: 0,    // 从什么时候开始等的（等太久就先换过去）
    settleAt: 0,             // 单排最后一首猜完了：3 秒后弹结算（页面还留在副歌，副歌接着循环）
    settled: false,          // 结算弹出来了（阶段仍是 chorus，不再换歌）
    lastBidder: null,
    winner: null,            // 拍卖赢家
    activeSide: null,        // 当前有猜歌权的队
    transferred: false,      // 本轮对方是不是已经猜过了
    startAt: 0,
    // 下一段（单排一题里的下一段时间片）的**歌内起点**，服务端提前定好（ADR-0001）：
    //   null = 没有下一段（已经是最后一段）；0 = 下一段存在但起点待定（歌长还不知道）；
    //   其它 = 下一段从歌里第几秒开始。各端拿同一个值预取，到点直接切。
    nextStartAt: null,
    // 这一首已经放过的各段歌内起点（0 起，最多 3 项）：单排重播 ① ② ③ 用，
    // 换段时把当前段写进去；换歌 / 回大厅清空。不落盘（与 segmentAt / nextStartAt 同理）。
    segmentStarts: [],
    dur: 0,
    claimDeadline: 0,
    claimSeq: { red: 0, blue: 0 },        // 队内选起点的顺序（第一次是队长）
    claimTurnId: '',                      // 现在该谁定起点（pid）
    claimTurnName: '',                    // 他的名字（顶栏显示「XXX 正在定起点」）
    guessDeadline: 0,
    startDeadline: 0,       // 单排模式：等歌曲时长上报的截止时间

    replaySeq: 0,           // 重播计数（每次有人喊重播就 +1，大家跟着一起重播）
    replayAt: 0,            // 重播定在什么时刻开始（服务器时钟，毫秒）
    replayStart: 0,         // 重播从第几秒开始
    replayLen: 0,           // 重播播多久
    solved: null,            // {side, playerId, name, points}
    failedAll: false,
    replay: null,            // 最近一次重播：{seq, at, start, len}
    giveUps: new Set(),       // 这一轮点了「放弃」的人（单排过半就收工、拍卖本队过半就把猜歌权交出去）
    ready: new Set(),
    loadedParts: new Map(),    // 已经把这个房间当前这首歌加载好的玩家（按块记，ADR-0039）
    // 这一轮该等的人（pid 集合）：开播那一刻在房里、在线的人（ADR-0018）。
    // 房间在等的就是他们的音频；中途加入的人不在其中（他不欠这一首的账）。
    roundWaitIds: new Set(),
    chat: [],
    log: [],
    clients: new Map(),      // pid → SSE 响应
    sid: null,               // 房间自己的 WebDAV 会话
    davCfg: null,            // 建房时填的曲库配置（重启后要拿它重新连一次）
    nameOrder: opts.nameOrder === 'title' ? 'title' : 'artist',   // 曲库文件名是「歌手 - 歌名」还是「歌名 - 歌手」
    library: [],
    davState: { status: 'unknown', count: 0, error: '', at: 0 },   // 曲库连接状况（开赛前要先确认连得上）
    debug: !!opts.debug      // 自测用：把歌名一起下发（正常房间不下发，防作弊）
  };
  return room;
}
