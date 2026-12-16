/* 房间状态流转（进/出房、单排分段、竞拍、claim、转副歌）
 *
 * 阶段 3 · 3c-2：从 js/room.mjs 的 flow 侧整段搬出（见 SPEC.md「阶段 3 · 3c · 3c-2」行）。
 *
 * 有状态的东西（rooms / store / dav / dirty / 落盘）一律经 ctx 注入；
 * 纯 helper（addLog / clampInt / clock / ...）直接从 js/room/state.mjs import。
 * 本模块顶层零副作用、零模块级可变状态。
 *
 * 4a：返回口径统一为**对象**（SPEC「阶段 4 · 4a · 顺带裁决（changed 口径，D1 根因）」）：
 *   · changed = 这一支原来有没有落过盘（true = 原来落过盘）——真语义，与 songs/game 同口径；
 *   · placeBid 额外带 taken（是否真出价成功，控制流谓词，语义不变）；
 *   · join 不带 changed（它返回的是玩家对象，不是状态变更标志）；
 *   · join / setClaimTurn / nextSoloSegment / resegmentSolo / toChorus 恒 false（SPEC:310：
 *     这几支原来就没有 save(room)，落盘由调用方 / tick 自己记账）——「改了房间状态」≠「原来落过盘」。
 * 本模块**不落盘**——落盘唯一动作级落盘点仍是 js/room/router.mjs。
 */
import { randomBytes } from 'node:crypto';
import {
  addLog, addChat, clampInt, clock, durationFor, isPractice, nameKey, newSecret, other, randomStartSec, seatOfSecret, solversOf, segmentCount, dropParts,
} from './state.mjs';
// 重开一局（ADR-0035）：「谁该被移出房间」的判定在 restart.mjs，动作在本模块
import { nonVoterIds } from './restart.mjs';
import {
  CLAIM_MS, GUESS_MS, PLAY_GAP_MS, REMATCH_WINDOW_MS,
  SOLO_SWITCH_LEAD_MS,
} from '../room-protocol.mjs';
// 分档计分（ADR-0014）
import { nowPointsOf } from '../score-ladder.mjs';

// 3d：other(side) 已收编进 js/room/state.mjs（单一权威源）——
// 这里只 import 使用，**不再 re-export**（flow.mjs 的导出面少 1 个）。

export function createFlow(ctx) {
  // 座位是「谁」：一个浏览器（玩家身份）在一个房间里只有一个座位（ADR-0028）。
  // 座位按**玩家身份**找，不按 pid 找 —— pid 只是座位的一次性句柄，客户端可以随便送。
  function seatOfClient(room, clientId) {
    const cid = String(clientId || '').trim();
    if (!cid) return null;
    for (const p of room.players.values()) if (p.clientId === cid) return p;
    return null;
  }

  // 名字撞了没有（ADR-0029）：离线的人也算 —— 名字是座位的属性，人走了座位才没。
  function seatOfName(room, name, exceptId = '') {
    const key = nameKey(name);
    if (!key) return null;
    for (const p of room.players.values()) {
      if (exceptId && p.id === exceptId) continue;
      if (nameKey(p.name) === key) return p;
    }
    return null;
  }

  // 房里还没有房主（空房间退回大厅之后，ADR-0031）⇒ 第一个进来的人当房主。
  // 房主管的是「这一局怎么开」（首数、单排时长那些），没人管的话新来的人进的是个不能开的房间。
  function claimOwner(room, p) {
    if (room.ownerId) return;
    room.ownerId = p.id;
    addLog(room, `${p.name} 成了新房主`);
  }

  // 加入房间：名字 / 队伍 / 玩家身份 / pid / 凭据 都由客户端带上来。
  // 返回 { ok:true, player } 或 { ok:false, status, error }（拒的时候带一句人话）。
  function join(room, { name, side, pid, clientId, secret }) {
    const rawName = String(name || '').trim().slice(0, 20);
    const cleanName = rawName || '匿名';
    // 单排模式没有队伍，所有人都在「所有人」这一组
    let wantSide = room.mode === 'solo' ? 'solo' : (side === 'blue' ? 'blue' : 'red');
    const cid = String(clientId || '').trim();
    const sec = String(secret || '').trim();

    // 带凭据来的（ADR-0030）：凭据就是这张座位的通行证 —— 对得上就是它。
    // 不看 pid、不改名、不换队、**不轮换凭据**（刷新页面时凭据还在，凭据不该失效）。
    if (sec) {
      const seat = seatOfSecret(room, sec);
      if (!seat) {
        return { ok: false, status: 401, error: '身份失效了，请重新进房间' };
      }
      seat.online = true;
      claimOwner(room, seat);
      return { ok: true, player: seat };
    }

    // 找座位：先按玩家身份找（座位跟浏览器身份走，不跟标签页走 ⇒ 换标签页不会多出一个人）
    let seat = seatOfClient(room, cid);
    let claimed = false;   // 升级前的旧座位（没有玩家身份）被 pid 认领了
    if (!seat && pid && room.players.has(pid)) {
      const cand = room.players.get(pid);
      // 旧座位没有玩家身份：第一次回来时用 pid 认领一次（之后就走身份那条路了）
      if (!cand.clientId) { seat = cand; claimed = true; }
    }

    if (seat) {
      // 「在线」的判据是「有没有活的 SSE 连接」（ADR-0028），座位上的 online 只是先摆着。
      // 这里按连接对一次账：只 join 不连 SSE 的请求（脚本、或者连上之前就断了）会把座位
      // 永远标成在线 ⇒ 那样座位再也接管不了、持座的人也再也进不去（死锁在 409 上）。
      if (seat.online && !room.clients.has(seat.id)) seat.online = false;
      // 座位在线、又不是同一个 pid 回来 ⇒ 这是这个浏览器的**另一个标签页** ⇒ 拒（ADR-0028）
      if (seat.online && pid !== seat.id) {
        return { ok: false, status: 409, error: '这个浏览器已经在房间里了' };
      }
      if (claimed) seat.clientId = cid;
      // 名字是座位的属性：回房**不改名、不换队**（要改走「离开房间 → 改名 → 重新进」）
      seat.online = true;
      // 客户端**没带凭据**就坐到了这个座位上 ⇒ 换一张新凭据（ADR-0030）：
      // 旧持有者（可能是被接管前的那个标签页）手里的那张立刻作废 ⇒ 他的动作请求会拿到 401。
      seat.secret = newSecret();
      claimOwner(room, seat);
      return { ok: true, player: seat };
    }

    // 练习房只容一个人（ADR-0015）：别的浏览器拿链接进来就拒，他留在建房页。
    // 自己回来（刷新页面 / 换个标签页）走上面那条「认座位」的路，不受这条限制。
    if (room.practice && room.players.size > 0) {
      return { ok: false, status: 400, error: '这是练习房，已经有人在练了' };
    }

    // 名字不能重（ADR-0029）：服务端说了算，客户端只负责把这句话显示出来
    const taken = seatOfName(room, cleanName);
    if (taken) {
      return { ok: false, status: 409, error: `「${rawName || cleanName}」这个名字被占了，换一个吧` };
    }

    const newPid = randomBytes(8).toString('hex');
    // 分跟着人走（ADR-0032）：这个人之前在这个房间离场过（或者掉线太久被收了座位）⇒
    // 把他的分拿回来；队也回他离开时的那支队 —— 分不该在两支队之间漂。
    const back = cid ? room.leftScores.get(cid) : null;
    if (back) {
      room.leftScores.delete(cid);
      room.playerScores.set(newPid, back.points || 0);
      room.solvedCount.set(newPid, back.correct || 0);
      room.playerTimes.set(newPid, back.timeMs || 0);
      wantSide = back.side || wantSide;
    }
    const p = {
      id: newPid,
      clientId: cid,
      secret: newSecret(),   // 座位发一张通行证（ADR-0030）
      name: cleanName,
      side: wantSide,
      online: true,
      joinedAt: Date.now(),
      offlineSince: 0,   // 现在还连着（没有连接了才开始计时，ADR-0031）
    };
    room.players.set(p.id, p);
    room.sides[p.side].members.push(p.id);
    addLog(room, `${p.name} 加入了${room.sides[p.side].name}`, 'join', p.id);
    claimOwner(room, p);
    return { ok: true, player: p };
  }

  // 房间没人了 ⇒ 把它从内存里摘掉（连带曲库会话和落盘记录）。
  // 次序是冻结面（SPEC 不变量 7）：rooms.delete → dirty.delete → store.deleteRoom。
  function dropRoom(room) {
    ctx.rooms.delete(room.id);
    if (room.sid && typeof ctx.dav.dropSession === 'function') { try { ctx.dav.dropSession(room.sid); } catch {} }
    ctx.dirty.delete(room.id);
    if (ctx.store) { try { ctx.store.deleteRoom(room.id); } catch { /* 下次清理 */ } }
  }

  // 3c-4：返回 changed —— true = 这一支原来会落盘，false = 不会。
  // opts.reaped：这张座位是**超时回收**的（ADR-0031），不是人自己点了离开 ——
  //   日志换个说法，而且**不删房间**：空房间由回收器管（先退回大厅，再留 12 小时）。
  // opts.logText：自己写的日志整句（移出房间 / 30 秒没选自动离开，这两种说法不一样）。
  // opts.reason：为什么要走（'moved' | 'timeout'）—— 走之前先给这条 SSE 递一个
  //   「left」事件，客户端据此显示「你被移出房间」还是「30 秒没选，已自动离开房间」。
  function leave(room, pid, opts = {}) {
    const p = room.players.get(pid);
    if (!p) return { changed: false };
    room.players.delete(pid);
    // 分跟着人走（ADR-0032）：座位没了，分不能跟着没 ——
    // 把这个人的分挪到「已离场」名单（键 = 玩家身份），他再进同一个房间就把分拿回去；
    // 榜上他还在，标「已离场」。队伍总分不动：这些分是他替队挣的。
    if (p.clientId) {
      room.leftScores.set(p.clientId, {
        name: p.name,
        side: p.side,
        points: room.playerScores.get(pid) || 0,
        correct: room.solvedCount.get(pid) || 0,
        timeMs: room.playerTimes.get(pid) || 0
      });
    }
    room.playerScores.delete(pid);
    room.solvedCount.delete(pid);
    room.playerTimes.delete(pid);
    room.sides[p.side].members = room.sides[p.side].members.filter((x) => x !== pid);
    room.ready.delete(pid);
    // 走掉的人不再算「表态过」（ADR-0035）：他占着「本局玩家」的名额不放，
    // 大厅里的「已表态 N/M」也会把他算进 N 里 —— 两边对不上。
    room.rematch.delete(pid);
    room.loadedParts.delete(pid);   // 都走了还留着「已加载」会卡住下一首
    room.nextLoadedParts.delete(pid);
    // 走掉的人不该继续占着「该谁定起点」
    if (room.claimTurnId === pid) room.claimTurnId = '';
    const res = room.clients.get(pid);
    if (res) {
      try {
        // 要走之前先把「为什么」告诉这一条连接：客户端收到就自己回建房页，
        // 不用等断线以后再去猜（ADR-0035）。
        if (opts.reason) res.write(`event: left\ndata: ${JSON.stringify({ reason: opts.reason })}\n\n`);
        res.end();
      } catch {}
    }
    room.clients.delete(pid);
    addLog(room, opts.logText
      ? opts.logText
      : (opts.reaped
        ? `${p.name} 掉线太久，座位收回了`
        : (room.mode === 'solo' ? `${p.name} 离开了房间` : `${p.name} 离开了${room.sides[p.side].name}`)), 'leave', p.id);
    // 队长走了就顺位接班：队长就是队里第一个人，剩下的自动顶上
    if (room.phase !== 'lobby' && room.sides[p.side].members.length === 0 && room.activeSide === p.side) {
      room.activeSide = other(p.side);
    }
    // 房主走了：把房主交给还在房间里的第一个人（队伍和分数都不动）
    if (room.ownerId === pid) {
      const next = [...room.players.values()].find((x) => x.online) || room.players.values().next().value;
      room.ownerId = next ? next.id : '';
      if (next) addLog(room, `${next.name} 成了新房主`);
    }
    // 人都走了：把房间从内存里摘掉（副歌缓存留着，同一首歌下次还能用）
    // 超时回收的座位不走到这一步：空房间先退回大厅、留 12 小时（ADR-0031）。
    if (!room.players.size && !opts.reaped) {
      dropRoom(room);
      // 3c-4：原来这里会落盘（广播 + dirty.add）；现在由 router 统一落盘 ——
      // 次序不变：rooms.delete → dirty.delete → store.deleteRoom → 落盘（落盘契约第 7 条）
      return { changed: true };      // 3c-4：这一支原来会落盘 → changed = true
    }
    return { changed: false };       // 3c-4：这一支没落盘 → changed = false
  }

  // 「这个人还在不在」：看的是**有没有活的 SSE 连接**（room.clients），不是座位上那个
  // online 标记 —— 那个标记只是进房时先摆着的，ADR-0031 的教训：只 join 不连事件流的
  // 请求会把座位永远标成「在线」，害得该收的人收不掉。
  function isHere(room, p) {
    return room.clients.has(p.id);
  }

  // 结算时离线的人：移出房间（ADR-0035）
  // 别人选了「再来一局」时就把他们请出去：离线的人没法表态，也没法参加下一局，
  // 把他留在房里只会占着名字、让大厅里的名单看着还有人。
  // opts.keep：正在操作的那个人别动（他刚点了「再来一局」，别把他自己请出去）。
  function dropOffline(room, opts = {}) {
    const gone = [];
    for (const p of [...room.players.values()]) {
      if (opts.keep && p.id === opts.keep) continue;
      if (isHere(room, p)) continue;
      leave(room, p.id, { logText: `${p.name} 不在线，被移出房间`, reason: 'moved' });
      gone.push(p.id);
    }
    return gone;
  }

  // 没表态的人：移出房间（ADR-0035）
  // opts.timeout = 表态窗口到点（这时候的说法是「30 秒没选，自动离开」）；
  // 不带 = 起跑那一刻（这时候的说法是「没选再来一局，被移出」）。
  function dropNonVoters(room, opts = {}) {
    const gone = [];
    for (const id of nonVoterIds(room)) {
      const p = room.players.get(id);
      if (!p) continue;
      // 离线的人跟「没选」不是一回事：他没法表态，说法也不该是「自动离开」
      const offline = !isHere(room, p);
      const logText = offline
        ? `${p.name} 不在线，被移出房间`
        : (opts.timeout
          ? `${p.name} ${REMATCH_WINDOW_MS / 1000} 秒没选，自动离开了房间`
          : `${p.name} 没选「再来一局」，被移出房间`);
      const reason = (offline || !opts.timeout) ? 'moved' : 'timeout';
      leave(room, id, { logText, reason });
      gone.push(id);
    }
    return gone;
  }


  // 下一段的歌内起点（ADR-0001）：**服务端是唯一定义者**，各端拿到同一个值去预取，到点直接切。
  //   null = 没有下一段（已经是最后一段）；
  //   0    = 下一段存在但起点待定（歌长还不知道 —— randomStartSec 在歌长未知时返回 0）；
  //   其它 = 下一段从歌里第几秒开始。
  // 提前定好的理由：客户端要能在本段开着的这 20 秒里把下一段取回来；
  // 到点才随机的话，各端随机出来的起点会不一样（而且那时候才开始下载，弱网必卡）。
  function nextSegmentStart(room) {
    if ((room.segmentIndex || 0) + 1 >= segmentCount(room)) return null;   // 已经是最后一段
    return randomStartSec(room.songDuration);
  }

  // 第三段（再下一段）的歌内起点（ADR-0039）：三段起点**一起定、一起下发**。
  //   null = 没有第三段；0 = 待定（歌长还不知道）；其它 = 起点（秒）。
  // 为什么提前定：客户端要按同一条流水线把三段都取回来（ADR-0039）⇒ 三个起点得一次发下去，
  // 免得它分两次等（第二段、第三段的起点晚到 ⇒ 那两段取不回来）。
  function thirdSegmentStart(room) {
    if ((room.segmentIndex || 0) + 2 >= segmentCount(room)) return null;   // 没有第三段
    return randomStartSec(room.songDuration);
  }

  // 开播前就把这一首的段起点定好（ADR-0004）：
  // 客户端要能在倒计时（'starting'）里把**第一段**也取回来。
  // 老做法是 `beginSoloGuessing()` 在开局那一刻才抽第一段的起点 ⇒ 客户端直到 60s
  // 才知道要播哪一段，只能现取 ⇒ 服务端现切（弱网下 2~3 秒）⇒ 开播卡住。
  // 这里提前定：歌长一知道就把第一段、第二段的起点都抽好，随快照下发。
  // 歌长还不知道 ⇒ 返回 false，等歌长读出来再来一次（js/room/songs.mjs 的 planCurrentSongLength，ADR-0046）。
  //
  // prepared（ADR-0011）：副歌里服务端就按「下一首」定好的起点。
  // 客户端在副歌里就是按这个起点把下一首的片段取回来了 ⇒ 换过去时**沿用**，
  // 别重抽（重抽了客户端手里那份字节就白下了，开播那一刻还得现取）。
  function prepareSoloSegments(room, prepared = null) {
    if (room.mode !== 'solo') return false;
    if (prepared && prepared.startAt > 0) {
      if (room.startAt > 0) return false;         // 已经定过了（别改）
      room.startAt = prepared.startAt;
      room.segmentStarts = [room.startAt];
      room.dur = room.soloDur;
      // 第二段：备好的就用备好的；没备好（那时候歌长还没问出来）就现在定
      room.nextStartAt = prepared.nextStartAt > 0 ? prepared.nextStartAt : nextSegmentStart(room);
      // 第三段（ADR-0039）：一样，备好的就用备好的
      room.thirdStartAt = (prepared.thirdStartAt > 0) ? prepared.thirdStartAt : thirdSegmentStart(room);
      addLog(room, `这一首从 ${clock(room.startAt)} 开始（开播前就能把片段取好）`);
      return true;
    }
    if (!room.songDuration) {
      // 歌长还不知道：第一段和下一段的起点都待定（0 —— 不是「没有下一段」）
      if (!room.startAt) { room.nextStartAt = 0; room.thirdStartAt = 0; room.segmentStarts = []; }
      return false;         // 等歌长读出来再来一次（ADR-0046：服务端自己等，客户端不再上报）
    }
    if (room.startAt > 0) return false;         // 已经定过了（客户端可能已经按它预取过，别改）
    const sec = randomStartSec(room.songDuration);
    if (!sec) return false;
    room.startAt = sec;
    room.segmentStarts = [sec];
    // 这一段有多长：客户端算片段窗口要用（不然窗口是「0 秒起、1 秒长」的占位片段）
    room.dur = room.soloDur;
    // 第二段一起定好：客户端在倒计时里两段都取，开播与第一次换段都不用等
    room.nextStartAt = nextSegmentStart(room);
    // 第三段也一起定好（ADR-0039）：客户端要把三段都提前取回来
    room.thirdStartAt = thirdSegmentStart(room);
    addLog(room, `这一首从 ${clock(sec)} 开始（开播前就能把片段取好）`);
    return true;
  }

  // 单排模式：系统自己随机挑一段当起点（不弹窗）
  // 3d：now 注入面（见 SPEC.md「### 3d」）——tick 传自己的 now（假时钟可控），
  // action 调用点不传 → 走默认真实时钟（Date.now()）。
  function beginSoloGuessing(room, now = Date.now()) {
    // 第一段的歌内起点：**已经提前定好的就用它**（ADR-0004：客户端在倒计时里就按它预取过了）。
    // 还没定（歌长到得太晚）⇒ 这时才抽 —— 与老行为一样。
    const sec = room.startAt > 0 ? room.startAt : randomStartSec(room.songDuration);
    room.startAt = sec;
    room.dur = room.soloDur;
    room.phase = 'guessing';
    room.soloCorrect = [];
    // 这一首开始时有几个人在线：记在案（结算页看得到），但**不再决定分数** ——
    // 分数按猜对用时分档（ADR-0014），跟房里几个人无关。
    room.soloRoundPlayers = [...room.players.values()].filter((p) => p.online).length;
    // 这一轮**该等的人**：这一刻在房里、在线的人（ADR-0018）。
    // 房间开播时等的就是他们的音频（开播门数的是在线的人）——
    // 中途加入的人不在其中：他不欠这一首的账，他的到达不许把整轮倒计时推回起点。
    room.roundWaitIds = new Set([...room.players.values()].filter((p) => p.online).map((p) => p.id));
    // 定好大家一起开播的时刻：各端提前把音频加载好，到点同时出声
    // 开局那 3 秒倒计时还没走完的话，等它走完（服务端还要等人齐，见 ADR-0017 / ADR-0018）
    const baseAt = Math.max(now, room.countdownUntil || 0);
    // 开局那 3 秒倒计时就让它数完（这里别清零，清了页面上会一闪而过）；
    // **数完就出声**（ADR-0037）：这里原来还留 1 秒（PLAY_GAP_MS），
    // 用意是「听感上把前一首的副歌和这一首的片段分开」—— 代价是每次换歌都白等一秒
    //（实测换歌到出声 1.26 秒，那 1 秒就是这么来的）。
    // 现在：倒计时数完 → 服务端确认各端的音频都到位（ADR-0017 / ADR-0018）→ 立刻出声。
    room.guessStartAt = baseAt;
    // 这一题的时长从「真正开播」那一刻算起（那几秒预加载不该吃掉玩家的时间）
    // —— 走房间自己的猜歌时长档位：长档 60 秒、中档 45 秒、短档 30 秒（ADR-0023；练习房也走它选的那一档）
    room.guessDeadline = room.guessStartAt + room.roundMs;
    // 「现在猜对得几分」的开场值：刚开播 ⇒ 首档满分（后面每过一档少 1 分，由时钟往下调）
    // 档数跟着题长走 ⇒ 长档 6 档（6/5/4/3/2/1），中档 5 档，短档 3 档（3/2/1）
    // 练习模式不计分（ADR-0015）⇒ 没有「现在猜对得几分」，恒为 0
    room.nowPoints = isPractice(room) ? 0 : nowPointsOf(baseAt, room.guessStartAt, room.roundMs);
    room.giveUps.clear();
    room.ready.clear();   // 大厅里的「准备」到此为止，后面副歌里要重新点
    // 一题分几段、每段多长，走房间自己的猜歌时长档位（长档 60/20、中档 45/15、短档 30/10）
    room.segmentIndex = 0;
    room.segmentStarts = [sec];
    room.segmentAt = room.guessStartAt;
    room.nextSegmentAt = room.guessStartAt + room.segmentMs;
    // 下一段的歌内起点现在就定好，随快照一起下发（ADR-0001）
    // 已经提前定好的（ADR-0004：倒计时阶段就定了）就沿用；
    // 「待定」（0）而歌长现在知道了 ⇒ 重抽；歌长还不知道 ⇒ 仍是 0（待定，不是「没有下一段」）
    if (room.songDuration) {
      if (!(room.nextStartAt > 0)) room.nextStartAt = nextSegmentStart(room);
      // 第三段（ADR-0039）：待定（0）而歌长现在知道了 ⇒ 重抽；没有第三段（null）就还是 null
      if (room.thirdStartAt === 0) room.thirdStartAt = thirdSegmentStart(room);
    } else {
      room.nextStartAt = 0;
      room.thirdStartAt = 0;
    }
    addLog(room, `第 1 段：从 ${clock(sec)} 开始，每人 ${room.dur} 秒（一题 ${Math.round(room.roundMs / 1000)} 秒）`);
    if (!room.songDuration) addLog(room, '还不知道这首歌有多长，先从头放（长度读出来以后会换一段）');
    return { changed: true };      // 3c-4：原来会落盘 → changed = true（落盘由 router 统一做）
  }

  // 单排模式换片段：起点用**上一段开始时就定好的那个**，到点直接切，不再当场随机
  //（ADR-0001：服务端唯一定义起点，各端提前预取的就是这个值）。
  // 3d：now 是「重排起点」（resegmentSolo）的透传位：tick 传自己的 now，action 调用点不传 → 默认真实时钟。
  // 换段本身不读时钟；当前游戏路径也不在这里重排起点（歌长读出来时由后台等待触发，ADR-0046），
  // 所以这里只占位不改行为（签名与注入面保持一致）。
  function nextSoloSegment(room, now = Date.now()) {
    void now;
    room.segmentIndex += 1;
    room.segmentAt = room.nextSegmentAt;
    room.nextSegmentAt = room.segmentAt + room.segmentMs;
    // 这一段从哪开始：用开始时就定好的那个（0 = 起点待定 ⇒ 从头放；null = 不该发生，兜底重随机）
    const pre = room.nextStartAt;
    room.startAt = (pre === null || pre === undefined) ? randomStartSec(room.songDuration) : pre;
    // 记下这一段原本的起点：单排的 ①②③ 重播要按原起点重放已经放过的段
    room.segmentStarts = Array.isArray(room.segmentStarts) ? room.segmentStarts : [];
    room.segmentStarts[room.segmentIndex] = room.startAt;
    // 下一段的起点接着提前定好（ADR-0039：三段起点一起定 ⇒ 下一段就是「再下一段」那份）
    const third = room.thirdStartAt;
    room.nextStartAt = (third === null || third === undefined || third === 0)
      ? nextSegmentStart(room)
      : third;
    // 再下一段：一题三段 ⇒ 换到第二段之后就没有了（null = 没有）
    room.thirdStartAt = null;
    const left = Math.max(0, Math.round((room.guessDeadline - room.segmentAt) / 1000));
    addLog(room, `第 ${room.segmentIndex + 1} 段：换成从 ${clock(room.startAt)} 开始，每人 ${room.dur} 秒（还剩 ${left} 秒）`);
    return { changed: false };     // 4a-返工：SPEC:310 契约——这一支原来没有 save(room) → 恒 false（落盘由 tick 那一支自己记账）
  }

  // 这首歌已经从头开始放了，可歌长后来才读出来：换成随机片段重新开播。
  // 客户端按 snapshot 里的 segmentAt 认「这一段什么时候开」，所以改它就等于换段。
  function resegmentSolo(room, now = Date.now()) {
    const sec = randomStartSec(room.songDuration);
    if (!sec) return { changed: false };
    room.startAt = sec;
    room.segmentStarts = Array.isArray(room.segmentStarts) ? room.segmentStarts : [];
    room.segmentStarts[room.segmentIndex || 0] = sec;
    room.segmentAt = now + SOLO_SWITCH_LEAD_MS;
    room.nextSegmentAt = Math.min(room.segmentAt + room.segmentMs, room.guessDeadline || room.segmentAt + room.segmentMs);
    // 这一段的起点换了，下一段的也得跟着重算（ADR-0001）：
    // 客户端是按快照里的 nextStartAt 预取的，起点变了就得重新预取
    room.nextStartAt = nextSegmentStart(room);
    // 第三段同理（ADR-0039）
    room.thirdStartAt = thirdSegmentStart(room);
    addLog(room, `歌长读出来了，换成从 ${clock(sec)} 开始`);
    return { changed: false };      // 4a-返工：SPEC:310 契约——这一支原来没有 save(room) → 恒 false（落盘由调用方自己记账）
  }

  // 出价：同一支队伍在窗口期内谁都能出，队伍的成绩取队里最短的那个
  function placeBid(room, side, seconds, opts = {}) {
    const s = clampInt(seconds, 1, 5, 3);
    const cur = room.bids[side];
    // 4a：统一返 { taken, changed } —— taken = 是否真出价成功；changed = 这一支原来落没落过盘
    if (cur != null && s >= cur) return { taken: false, changed: false };      // 队里已经有人出得更短了
    room.bids[side] = s;
    room.bidBy[side] = opts.name || '';
    room.lastBidder = side;
    const who = opts.name ? `${opts.name}（${room.sides[side].name}）` : room.sides[side].name;
    addLog(room, `${who} 出价 ${s} 秒${opts.auto ? '（超时自动出价）' : ''}`);
    if (opts.pid) addChat(room, opts.pid, `出价 ${s} 秒`);
    return { taken: true, changed: true };      // 3c-4：成功出价才 true（提前 return 的那一支没落盘）
  }

  // 现在该队里的谁定起点：按进队顺序依次来，第一次是队长
  function setClaimTurn(room, side) {
    const members = room.sides[side].members;
    // 4a-返工：统一返 { changed } —— SPEC:310 契约：这一支原来没有 save(room) → 恒 false（落盘由调用方 / tick 自己记账）
    if (!members.length) { room.claimTurnId = ''; room.claimTurnName = ''; return { changed: false }; }
    const idx = (room.claimSeq[side] || 0) % members.length;
    const pid = members[idx];
    room.claimTurnId = pid;
    const p = room.players.get(pid);
    room.claimTurnName = p ? p.name : '';
    return { changed: false };      // 4a-返工：恒 false（同上）
  }

  function award(room, side, now = Date.now()) {
    room.winner = side;
    room.activeSide = side;
    room.transferred = false;
    room.phase = 'claiming';
    room.claimDeadline = now + CLAIM_MS;
    setClaimTurn(room, side);
    addLog(room, `${room.sides[side].name} 拿到优先猜歌权，${room.claimTurnName || '队员'}来选起始时间`);
    return { changed: true };      // 3c-4：原来会落盘 → changed = true（落盘由 router 统一做）
  }

  function beginGuessing(room, start, now = Date.now()) {
    room.giveUps.clear();
    room.startAt = clampInt(start, 0, 3600, 0);
    room.dur = durationFor(room, room.activeSide);
    room.phase = 'guessing';
    // 页面先切过来，空 1 秒再出声：前一首的副歌和这一首的片段听感上分得开
    // （拍卖的这一秒还在：客户端要现取刚选定的起点那一段，得给它一点时间；
    //  单排换歌已经不要这 1 秒了 —— ADR-0037：倒计时数完就出声）
    room.guessStartAt = now + PLAY_GAP_MS;
    room.guessDeadline = room.guessStartAt + GUESS_MS;
    addLog(room, `${room.sides[room.activeSide].name} 从 ${room.startAt} 秒开始，有 ${room.dur} 秒时间`);
    return { changed: true };      // 3c-4：原来会落盘 → changed = true（落盘由 router 统一做）
  }

  // 进副歌：猜对这一首的人不用再点「进入下一首」，直接算准备好；准备音效整个房间都听得到
  function toChorus(room) {
    room.phase = 'chorus';
    // 进副歌 ⇒ 这一题没有「下一段」了：把「下一段什么时候换」「下一段从哪开始」撒手
    // （ADR-0012）。猜歌提前结束（全员答对 / 过半放弃）时不撒手的话，客户端手上那份
    // 「还在切段」的快照会照样到点切 —— 副歌播到一半被换成预取的下一段，封面和歌名一起丢。
    // 只撒手「下一段」这一对字段：guessDeadline / segmentAt 是这一题的历史，结算还要看。
    room.nextSegmentAt = 0;
    room.nextStartAt = null;
    // 猜对的两个人一起进副歌时只响一声准备好了（合成一条日志，免得音效叠成一团）
    const names = [];
    let firstId = '';
    for (const id of solversOf(room)) {
      const p = room.players.get(id);
      if (!p || p.online === false || room.ready.has(id)) continue;
      room.ready.add(id);
      if (!names.length) firstId = id;
      names.push(p.name);
    }
    if (names.length) {
      addLog(room, `${names.join('、')} 猜对了，自动准备好`, 'ready', firstId, true);
    }
    return { changed: false };     // 4a-返工：SPEC:310 契约——这一支原来没有 save(room) → 恒 false（落盘由 tick / action 那一支自己记账）
  }

  return {
    join, leave, dropRoom, dropOffline, dropNonVoters, prepareSoloSegments, beginSoloGuessing, nextSoloSegment, resegmentSolo,
    placeBid, setClaimTurn, award, beginGuessing, toChorus,
  };
}
