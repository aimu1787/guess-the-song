// 房间 HTTP 路由（阶段 3 · 3c-4 新建）：从 js/room.mjs 的 handle 里搬出。
//
// 见 SPEC.md「阶段 3 · 3c · 3c-4」行。本模块只做四件事：
//   · handle 前言：建房 / 查房 / SSE（action === 'events'）/ player 取值 —— 逐字不变；
//   · 20-case 分发表：键 = 原 msg.action 字面值（duration-solo / cancel-countdown 等），逐字不变；
//   · json 响应助手 —— 逐字不变；
//   · 统一落盘：`action 返回 changed 为真时落盘一次，然后响应（顺序固定：先落盘后响应）`
//     顺序固定「先落盘（=广播）后响应」（偏差 ⑦）；一次 action 最多落盘一次（偏差 ⑥）。
//
// action 只报 { status, body, changed }，自己不碰落盘调用（落盘契约第 4 条）：
// 落盘实现只有 js/room/store.mjs 的 createPersist 一个（落盘契约第 1 条）。
//
// 本模块顶层零副作用、零模块级可变状态：分发表在 createRouter 的闭包里建（不进模块作用域）。
import { addLog, seatOfSecret } from './state.mjs';
import { createLobbyActions } from './actions-lobby.mjs';
import { createReadyActions } from './actions-ready.mjs';
import { createPlayActions } from './actions-play.mjs';

export function createRouter(ctx) {
  // 装配顺序（SPEC）：ctx → songs → flow → game → actions-* → router。
  // 三个 action 族在这里就地装配 —— ctx 成员清单里没有 actions，不许私自往 ctx 上加成员。
  const lobbyActions = createLobbyActions(ctx);
  const readyActions = createReadyActions(ctx);
  const playActions = createPlayActions(ctx);
  // 20 条分发表：键 = 原 msg.action 字面值，逐字不变。
  // ADR-0046：删掉了 `chorus`（副歌起点不再由客户端上报）与 `duration`（歌长不再由客户端上报，
  // 服务端自己等精确值）⇒ 22 条变 20 条（不变量 8 同步改了，见 SPEC.md）。
  const ACTION_TABLE = {
    join: lobbyActions.join,
    leave: lobbyActions.leave,
    side: lobbyActions.side,
    rename: lobbyActions.rename,
    start: lobbyActions.start,
    check: lobbyActions.check,
    bid: lobbyActions.bid,
    'duration-solo': lobbyActions.durationSolo,
    loaded: readyActions.loaded,
    replay: readyActions.replay,
    giveup: readyActions.giveup,
    claim: readyActions.claim,
    'cancel-countdown': readyActions.cancelCountdown,
    guess: playActions.guess,
    ready: playActions.ready,
    songs: playActions.songs,
    chat: playActions.chat,
    state: playActions.state,
    rematch: playActions.rematch,
    debug: playActions.debug,
  };

  function json(res, code, obj) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  // 返回 true 表示这个请求已经被处理了
  async function handle(req, res, url, body) {
    const parts = url.pathname.split('/').filter(Boolean);   // api / room / [id] / [action]
    if (parts[0] !== 'api' || parts[1] !== 'room') return false;

    // 建房间
    if (!parts[2]) {
      if (req.method !== 'POST') { json(res, 405, { error: '只能用 POST' }); return true; }
      const name = String(body?.name || '').trim().slice(0, 20) || '主持人';

      // 建房之前先确认曲库真的连得上：连不上（或曲库是空的）就不建房
      if (!body?.dav && !ctx.dav.hasDefault()) {
        json(res, 400, { ok: false, error: '还没连 WebDAV 曲库：建房时填地址，或让服务器配好环境变量 DAV_URL' });
        return true;
      }
      let sid = null;
      try {
        const s = await ctx.dav.createSession(body?.dav);
        sid = s.sid;
      } catch (e) {
        json(res, 400, { ok: false, error: `连不上 WebDAV 曲库：${e?.message || e}` });
        return true;
      }
      const probe = await ctx.songs.checkLibrary(sid);
      if (probe.status !== 'ok') {
        json(res, 400, { ok: false, error: probe.error || '曲库连不上' });
        return true;
      }

      // 歌单（ADR-0049）：建房那一刻把成员快照进房间，整局抽歌池固定；
      // 歌单里没有能播的歌就拒绝建房，绝不悄悄回落整库。
      let playlistId = '';
      let playlistName = '';
      let pool = probe.files;
      if (body?.playlistId) {
        const pl = ctx.resolvePlaylist ? ctx.resolvePlaylist(sid, String(body.playlistId)) : null;
        if (!pl) {
          json(res, 400, { ok: false, error: '歌单不存在' });
          return true;
        }
        const set = new Set(probe.files);
        pool = pl.rels.filter((rel) => set.has(rel));
        if (!pool.length) {
          json(res, 400, { ok: false, error: `这个歌单里没有能播的歌` });
          return true;
        }
        playlistId = pl.id;
        playlistName = pl.name;
      }
      const room = ctx.makeRoom({
        totalSongs: body?.totalSongs,
        soloDur: body?.soloDur,
        mode: body?.mode === 'solo' ? 'solo' : 'bid',
        tempo: body?.tempo,   // 猜歌时长档位：short | mid | long（ADR-0023）
        practice: !!body?.practice,   // 练习模式标记（ADR-0023）：不是档位，是独立标记
        debug: body?.debug
      });
      room.sid = sid;
      room.davCfg = body?.dav || null;   // 重启后要拿它重新连一次曲库
      room.nameOrder = body?.nameOrder === 'title' ? 'title' : 'artist';   // 页面按曲库约定的文件名次序传过来
      room.library = pool;
      room.playlistId = playlistId;
      room.playlistName = playlistName;
      room.davState = { status: probe.status, count: probe.count, error: probe.error, at: probe.at };
      addLog(room, `曲库连上了，一共 ${probe.count} 首`);
      if (playlistId) addLog(room, `抽歌范围：歌单「${playlistName}」（${pool.length} 首）`);
      const r = ctx.flow.join(room, { name, side: body?.side, clientId: body?.clientId });
      if (!r.ok) {
        // 进不去就把刚建的房子拆掉：不能留一个没人住的空房在那儿占着房号
        ctx.rooms.delete(room.id);
        if (room.sid && typeof ctx.dav.dropSession === 'function') { try { await ctx.dav.dropSession(room.sid); } catch {} }
        json(res, r.status || 400, { ok: false, error: r.error });
        return true;
      }
      const p = r.player;
      room.ownerId = p.id;    // 建房的人就是房主
      // 建房的人默认就是「已准备」：别人一进来点准备就能开，不用房主再点一下
      room.ready.add(p.id);
      // 练习模式：一个人，直接开赛（不进大厅、不用点「准备」——ADR-0015）
      if (room.practice) {
        const started = await ctx.game.startGame(room, {});
        if (!started.ok) {
          json(res, 400, { ok: false, error: started.error || '开不了局' });
          return true;
        }
      }
      // 建房间这一支也要落盘：不然「房主一个人建完房、什么都不做就重启服务」→ 房间整间丢失
      // （原来这里没有 save(room)，房间不在 dirty 集合里，flush() 不会写盘；要等一次 changed 为真的操作才落盘）。
      // 口径与 router 的统一落盘点同形（ctx.save = 广播 + 攒脏，唯一实现 = js/room/store.mjs 的 createPersist）；
      // 不变量 4（先落盘、后响应）：落盘放在 json() 之前。
      ctx.save(room);
      json(res, 200, { ok: true, roomId: room.id, pid: p.id, secret: p.secret, state: ctx.snapshot(room, p.id) });
      return true;
    }

    const room = ctx.rooms.get(parts[2]);
    if (!room) { json(res, 404, { error: '房间不存在' }); return true; }
    const action = parts[3] || '';

    // 认人（ADR-0030）：**凭据**才是座位的通行证，客户端自报的 pid 不再作数。
    //   · SSE 握手只能走查询参数（EventSource 不能带自定义头），其余动作走 HTTP 头。
    const headerSecret = String(req.headers['x-player-secret'] || '');
    const querySecret = String(url.searchParams.get('secret') || '');

    if (action === 'events') {
      // SSE：状态一变就推一份快照
      const secret = querySecret || headerSecret;
      const seat = secret ? seatOfSecret(room, secret) : null;
      if (!seat) { json(res, 401, { ok: false, error: '身份失效了，请重新进房间' }); return true; }
      const pid = seat.id;
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      });
      room.clients.set(pid, res);
      const p = room.players.get(pid);
      // 座位在线 = 它有一条活的 SSE 连接（ADR-0028）。
      // 之前只在断开时置 false、连上时从来不置 true ⇒ 刷新回来的座位一直显示「离线」。
      if (p && !p.online) { p.online = true; ctx.broadcast(room); }
      // 连上了 ⇒ 断线计时归零（ADR-0031：断线够久，座位连名字一起回收）
      if (p) p.offlineSince = 0;
      res.write(`data: ${JSON.stringify(ctx.snapshot(room))}\n\n`);
      const timer = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
      req.on('close', () => {
        clearInterval(timer);
        const p = room.players.get(pid);
        // 连接被换掉了（刷新页面时新连接先到了）⇒ 这条已经不是那个座位的连接了，
        // 别把座位标成离线、也别把新连接踢掉（否则刷新回来的座位会一直显示「离线」）
        if (room.clients.get(pid) === res) {
          room.clients.delete(pid);
          if (p) { p.online = false; p.offlineSince = Date.now(); ctx.broadcast(room); }
        }
      });
      return true;
    }

    const secret = headerSecret || querySecret;
    const seat = secret ? seatOfSecret(room, secret) : null;
    // 带了凭据就必须对得上：带错 ⇒ 这个座位已经换人了（ADR-0030）
    if (secret && !seat) { json(res, 401, { ok: false, error: '身份失效了，请重新进房间' }); return true; }
    // 没带凭据：只有 join（凭据的入口）与 state（进房前看一眼房间）放行
    if (!seat && action !== 'join' && action !== 'state') {
      json(res, 401, { ok: false, error: '身份失效了，请重新进房间' });
      return true;
    }
    // 这个请求是谁：**座位真实的 pid**（客户端自报的那个不作数了 —— ADR-0030）
    const pid = seat ? seat.id : '';
    const player = seat;

    // 20 个 action 查表分发（case 体在 js/room/actions-*.mjs，键 = 原 msg.action 字面值，逐字不变）。
    const fn = ACTION_TABLE[action];
    if (!fn) { json(res, 404, { error: '没有这个操作' }); return true; }
    const r = await fn(ctx, room, { action, pid, player, body });
    // 3c-4：统一落盘（落盘契约第 5 条）——changed 真值 = 这一支原来有没有落过盘。
    // 顺序固定「先落盘（=广播）后响应」（偏差 ⑦）；一次 action 最多落盘一次（偏差 ⑥）。
    if (r.changed) ctx.save(room);
    json(res, r.status, r.body);
    return true;
  }

  // 系统记一行（ADR-0022 的纠错通知用）：房间里加一条日志，并落盘 + 广播。
  // server/ 不许直接改房间对象（SPEC 不变量 11）⇒ 这条入口必须由房间模块自己实现。
  // 落盘契约第 4 处（SPEC 不变量 6 已随本次改动更新）：入口多了一个，但落盘实现仍只有 createPersist 一个。
  function note(roomId, text, cls = 'ok') {
    const room = ctx.rooms.get(String(roomId || ''));
    if (!room) return false;
    addLog(room, String(text || '').slice(0, 200), cls);
    ctx.save(room);
    return true;
  }

  return { handle, note };
}
