/* 房间页的服务层（阶段 2a 建）：HTTP 与 SSE 都在这里，页面只管显示和播放。
 *
 * 端点一律走相对路径（`/api/room/...`）：页面挂在哪个 host/port 上，请求就跟着走哪儿，
 * 不写死 origin。身份走 `x-player-id` 头，不塞进 URL。
 *
 * **凭据**（ADR-0030）：服务端只认凭据认人，不再信客户端自报的 pid ⇒ 每个房间内的请求都带
 * `x-player-secret` 头；SSE 握手只能走查询参数 `?secret=`（EventSource 不能带自定义头）。
 *
 * `es` / `esFails` / `goneChecked` 是**每个实例的私有闭包变量**，一个 createNet 一份：
 * 阶段 1 在 js/room-page/ 里踩过模块级游标的坑（跨文档串状态），这里不再犯。
 * 页面上的 `roomId` / `pid` 由页面自己拿着，服务层每次现问现要（getPid / getRoomId）。
 */
import { ssGet, SS_ROOM, SS_PID, SS_SECRET, clientId } from './storage.mjs';

export function createNet({ getPid, getRoomId, onStatus, refetchState, onGone, hooks = {} } = {}) {
  const h = hooks;
  let es = null;
  let esFails = 0;
  let goneChecked = '';     // 已经确认不存在的房间，避免反复请求
  let leaving = false;      // 已经有一趟离开在途：重复的离开直接忽略
  let credentialGone = false;   // 凭据作废只处理一次（一次失效能刷出好几条 401）
  let leftHandled = false;      // 服务端说「你走了」只处理一次（移出房间 / 30 秒没选）

  // 这个标签页的凭据（座位发的通行证）。没有就没有 —— 服务端会当没带凭据处理。
  function mySecret() { return ssGet(SS_SECRET) || ''; }

  // 凭据作废了（座位被人接管 / 房间没了）：清掉记住的身份，回建房页（页面那边决定去哪儿）。
  function credentialLost() {
    if (credentialGone) return;
    // 服务端已经明说「你被移出房间 / 30 秒没选自动离开」⇒ 那是另一条路，别再改成「身份失效」
    if (leftHandled) return;
    credentialGone = true;
    h.clearKeys();
    if (h.onCredentialLost) h.onCredentialLost();
  }

  // 服务端在断线之前先递一个「left」事件，告诉我为什么走（ADR-0035）：
  // reason = 'moved'（被移出房间）/ 'timeout'（30 秒没选，自动离开）。
  function handleLeft(reason) {
    if (leftHandled) return;
    leftHandled = true;
    h.clearKeys();
    if (h.onLeft) h.onLeft(reason);
  }

  async function api(path, body, method = 'POST') {
    try {
      const headers = { 'content-type': 'application/json' };
      const pid = getPid();
      if (pid) headers['x-player-id'] = pid;
      // 凭据只给**房间里**的请求带（ADR-0030）：
      // 加房页那些「进房前看一眼房间」的请求不带 ⇒ 拿着旧凭据也不会被判成「身份失效」。
      const secret = getRoomId() ? mySecret() : '';
      if (secret) headers['x-player-secret'] = secret;
      const res = await fetch(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body || {}) });
      const j = await res.json().catch(() => ({}));
      // 401 = 凭据不对（ADR-0030）⇒ 这个座位已经不是我的了 ⇒ 回建房页重来
      if (res.status === 401) credentialLost();
      return { ok: res.ok && j.ok !== false, status: res.status, ...j };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : '连不上服务器' };
    }
  }

  function connect() {
    const roomId = getRoomId();
    if (es) { es.close(); es = null; }
    // SSE 握手只能走查询参数（EventSource 不能带自定义头）—— 凭据也一样（ADR-0030）
    es = new EventSource(`/api/room/${roomId}/events?secret=${encodeURIComponent(mySecret())}`);
    if (h.onStream) h.onStream(es);
    es.onopen = () => { esFails = 0; onStatus(''); };
    es.onmessage = (e) => { try { refetchState(JSON.parse(e.data)); } catch { /* 忽略半条消息 */ } };
    // 「你走了」：服务端先把原因递过来，再断这条连接（ADR-0035）
    es.addEventListener('left', (e) => {
      let reason = '';
      try { reason = (JSON.parse(e.data) || {}).reason || ''; } catch { /* 忽略半条消息 */ }
      handleLeft(reason);
    });
    es.onerror = () => {
      if (h.onStreamError) h.onStreamError(es);
      esFails += 1;
      onStatus('和服务器的连接断了，正在重连…');
      // 服务端拒了这次握手（凭据作废 / 房间没了）⇒ EventSource 不会自己重连了（readyState = CLOSED）
      //   ⇒ 马上查一下：房间里就查房间还在不在（顺带发现凭据是不是废了 —— state 带着凭据，带错就 401）
      if (es.readyState === EventSource.CLOSED || esFails >= 2) checkRoomGone();
    };
  }

  // 房间没了（服务重启，或者最后一个人也走了、房间被销毁）就回建房页，
  // 别让人卡在一个已经不存在的房间的结算页上。
  async function checkRoomGone() {
    const roomId = getRoomId();
    if (!roomId || goneChecked === roomId) return;
    const r = await api(`/api/room/${roomId}/state`, null, 'GET');
    if (r.status !== 404) return;
    goneChecked = roomId;
    if (es) { es.close(); es = null; }
    h.clearKeys();
    onGone();
  }

  // 进房间：记身份（含凭据）→ 建房页 UI 让位 → 先把手上这份快照画出来 → 连 SSE → 收尾（页面各自的 hook）
  function enterRoom(id, myPid, state, secret) {
    h.setIdentity(id, myPid, secret);
    h.onEnterRoom(id);
    if (state) refetchState(state);
    connect();
    h.onEntered(id);
  }

  // 离开房间：顶栏那颗按钮和 Ctrl+Q 都走这里，**一律先弹确认框**（GTS-2）。
  // 「离开中」这个标志挡的是「手快」：确认框刚点掉、请求还在路上，又按了一次 Ctrl+Q。
  // 标志在失败时放开（还能再试一次），成功时不用放开（马上就回建房页了）。
  async function leaveRoom() {
    const roomId = getRoomId();
    if (!roomId) return;
    if (leaving) return;
    if (!confirm('确定离开这个房间吗？')) return;
    leaving = true;
    h.onLeaveStart();
    const r = await api(`/api/room/${roomId}/leave`, {});
    if (!r.ok) { leaving = false; h.onLeaveFail(r); return; }
    // 回建房页：清掉记住的房间号和身份（拍卖页那边连队伍一起清），重新来
    h.clearKeys();
    h.clearIdentity();
    onGone();
  }

  // 刷新页面：自动回到上次的房间（带凭据重新 join，不会在队里多占一个位置）
  async function tryRejoin(urlRoom) {
    const room = ssGet(SS_ROOM), savedPid = ssGet(SS_PID);
    if (!room || !savedPid) return false;
    if (urlRoom && urlRoom !== room) return false;      // 明确进了别的房间 → 走正常加入流程
    // 不传 side 和 name：刷新页面不应该把人换到别的队去，也不该把名字改成别的标签页的名字
    // 带 playerId（浏览器身份）：座位跟身份走（ADR-0028）—— 服务器凭它认出「还是你」
    // 带凭据（ADR-0030）：服务器凭它认座位 ⇒ 回房不占新座、也不会撞名被拒
    const r = await api(`/api/room/${room}/join`, { pid: savedPid, clientId: clientId(), secret: mySecret() });
    if (!r.ok || !r.pid) { h.clearKeys(); return false; }
    h.onRejoin(r, room);
    return true;
  }

  function close() {
    if (es) { es.close(); es = null; }
  }

  return { api, connect, checkRoomGone, enterRoom, leaveRoom, tryRejoin, close, es: () => es };
}
