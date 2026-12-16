/* 建房 / 加房 / 选队 UI（阶段 2d 新增）：两页的「打开建房页 → 加入房间 → 建房并开始」。
 *
 * 两页原来各写一份（solo 99 行 / 拍卖页 145 行），这一份把真身收成**两个独立工厂**：
 * createSoloGate() 与 createBidGate() —— 同一个文件、两条实现，**没有 mode 分支**：
 * 共享模块里不许出现 if (mode === 'bid')（SPEC 风险⑤），差异靠「两页各调各的工厂」表达。
 *
 * 页面那边只剩同名薄包装（openGate / showJoinInfo / gateErr / joinExisting / createRoom /
 * selectSide / pickSide / joinRoom / autoPickSide / refreshSideCounts），调用点一行不改。
 *
 * 依赖全部从参数递进来（api / enterRoom / 页面状态 / 曲库配置 / ?room= / ?debug=）：
 * 模块顶层零副作用 —— 不碰 document / window / localStorage，
 * 「连点只进一次」的标记与拍卖页的人数轮询定时器都由**实例闭包**持有（绝不落成模块级变量）。
 * `node -e "import('./js/room-page/gate.mjs')"` 只加载代码，不动页面。
 */
import { lsGet, lsSet } from '../util.js';
import { LS_NAME, clientId } from './storage.mjs';

/* 单排页的建房 / 加房 UI（真身）。
 * 页面那边：function openGate() { gate.openGate(); } …… 调用点一行不改。 */
export function createSoloGate({
  els,
  api,
  enterRoom,
  getPid = () => null,
  urlRoom = '',        // ?room=xxx（后加入的人走「加入房间」那条路）
  urlDebug = false,    // ?debug=1（给自测房间开调试钩子）
  getDavEnv = () => ({}),      // 曲库配置（服务器环境变量给了哪几样）
  isDavConfigured = () => false,
  clipDurationText = () => '',   // 片段时长的文案（boot.mjs 递进来）
  tempoText = () => '',          // 猜歌时长的文案（boot.mjs 递进来）
  getPlaylistId = () => '',      // 选中的歌单 id（空串 = 全部歌曲，ADR-0049）
} = {}) {
  // 「加入房间」只有一次：连着点两下也只进一次（游标由实例持有，不落模块级）
  let joinBusy = false;

  function gateErr(t) { els.createErr.textContent = t || ''; }

  // 加入房间前先看一眼这个房间的设定：一局几首、每首几秒、房里几个人
  async function showJoinInfo() {
    if (!urlRoom || !els.gateInfo) return;
    els.gateInfo.hidden = false;
    els.gateInfo.textContent = '正在读这个房间的设置…';
    const r = await api(`/api/room/${urlRoom}/state`, null, 'GET');
    // 房间不在了：这块不写内容（那行提示在下面那块错误行里，写两遍是噪音）
    if (!r.ok || !r.state) { els.gateInfo.textContent = ''; els.gateInfo.hidden = true; return; }
    const s = r.state;
    const people = s.playerCount || 0;
    // 练习房：没有首数、也不计分 —— 别拿「一局 0 首」这种话吓人
    if (s.practice) {
      els.gateInfo.textContent = `这是一个练习房：一个人练，猜歌时长 ${tempoText(s)}`;
      return;
    }
    els.gateInfo.textContent = `一局 ${s.totalSongs || 0} 首 · 猜歌时长 ${tempoText(s)} · 片段时长 ${clipDurationText(s.soloDur)} · 房间里 ${people} 人`;
  }

  function openGate() {
    const davEnv = getDavEnv();
    const davEnvConfigured = isDavConfigured();
    els.create.hidden = false;
    els.nameInput.value = lsGet(LS_NAME) || '';
    if (!urlRoom) els.nameInput.focus();
    if (urlRoom) {
      els.gateSub.textContent = `加入房间 ${urlRoom}`;
      els.davBox.classList.remove('on');
      // 后加入的人不建房，也没资格定歌曲数 / 时长：按钮就叫「加入房间」
      els.btnCreate.hidden = false;
      els.btnCreate.textContent = '加入房间';
      // 练习模式是「自己开一个练习房」，进别人的房时不许开 ⇒ 藏起来（ADR-0015）
      if (els.btnPractice) els.btnPractice.hidden = true;
      if (els.gateDurEdit) els.gateDurEdit.hidden = true;
      if (els.playlistBar) els.playlistBar.hidden = true;   // 进别人的房不改抽歌池：歌单不在这儿选
      showJoinInfo();   // 先把这个房间的歌曲数 / 播出时长亮出来，进之前心里有数
    } else if (davEnvConfigured) {
      els.gateSub.textContent = '大家一起猜，谁先答对谁分高';
      els.davBox.classList.remove('on');
      els.btnCreate.hidden = false;
      els.btnCreate.textContent = '建房并开始';
      if (els.btnPractice) els.btnPractice.hidden = false;
      if (els.gateDurEdit) els.gateDurEdit.hidden = false;
      if (els.playlistBar) els.playlistBar.hidden = false;
    } else {
      // 服务器配了一部分（比如只给了账号密码）：只把缺的那几项摆出来，别让人再输一遍
      const partial = davEnv.hasUser || davEnv.hasPass || !!davEnv.url;
      els.davBox.classList.add('on');
      els.davUrl.hidden = !!davEnv.url;
      els.davUser.hidden = davEnv.hasUser;
      els.davPass.hidden = davEnv.hasPass;
      if (!davEnv.url && (davEnv.hasUser || davEnv.hasPass)) {
        els.gateSub.textContent = '大家一起猜，谁先答对谁分高（服务器配好了账号密码，这里只要填曲库地址）';
      } else if (partial) {
        els.gateSub.textContent = '大家一起猜，谁先答对谁分高（下面缺哪项补哪项）';
      } else {
        els.gateSub.textContent = '大家一起猜，谁先答对谁分高（第一次来的话，下面填曲库地址建房）';
      }
      els.btnCreate.hidden = false;
      els.btnCreate.textContent = '建房并开始';
      if (els.btnPractice) els.btnPractice.hidden = false;
      if (els.gateDurEdit) els.gateDurEdit.hidden = false;
      if (els.playlistBar) els.playlistBar.hidden = false;
    }
    const dav = lsGet('guess-the-song.dav');
    if (dav) { els.davUrl.value = dav.url || ''; els.davUser.value = dav.user || ''; }
  }

  async function joinExisting() {
    if (getPid() || joinBusy) return;   // 连着点两下也只进一次
    const name = (els.nameInput.value || '').trim();
    if (!name) { gateErr('先写个名字'); els.nameInput.focus(); return; }
    lsSet(LS_NAME, name);
    joinBusy = true;
    try {
      const r = await api(`/api/room/${urlRoom}/join`, { name, clientId: clientId() });
      if (!r.ok) { gateErr(r.error || '进房失败'); return; }
      gateErr('');   // 进去了就把上一句报错擦掉（不然「身份失效了」会一直挂在建房页上）
      enterRoom(r.roomId || urlRoom, r.pid, r.state, r.secret);
    } finally {
      joinBusy = false;
    }
  }

  // 建房前先把曲库配置凑齐：页面填的 + 服务器环境变量里有的
  // 返回 { ok:true, cfg }（cfg 可以是 null：服务器自己配好了就不用送）
  // 凑不齐就 { ok:false }（错已经写到错误行上了）
  function ensureDav(davEnv, davEnvConfigured) {
    if (!davEnvConfigured) {
      const url = (els.davUrl.value || '').trim();
      if (!url && !davEnv.url) { gateErr('先填曲库地址'); els.davUrl.focus(); return { ok: false }; }
      if (!davEnv.hasUser && !(els.davUser.value || '').trim()) { gateErr('先填用户名'); els.davUser.focus(); return { ok: false }; }
      if (!davEnv.hasPass && !(els.davPass.value || '')) { gateErr('先填密码'); els.davPass.focus(); return { ok: false }; }
    }
    // 页面只送自己填的那几项，服务器环境变量里有的它自己会补上
    const cfg = davEnvConfigured ? null : {
      url: (els.davUrl.value || '').trim() || davEnv.url || '',
      user: (els.davUser.value || '').trim() || davEnv.user || '',
      pass: els.davPass.value || ''
    };
    if (cfg) lsSet('guess-the-song.dav', cfg);
    return { ok: true, cfg };
  }

  async function createRoom() {
    if (getPid() || joinBusy) return;   // 已经在房间里了（或正在进）就不再 join 一次
    const davEnv = getDavEnv();
    const davEnvConfigured = isDavConfigured();
    const name = (els.nameInput.value || '').trim();
    if (!name) { gateErr('先写个名字'); els.nameInput.focus(); return; }
    lsSet(LS_NAME, name);
    const dav = ensureDav(davEnv, davEnvConfigured);
    if (!dav.ok) return;
    const oldSub = els.gateSub.textContent;
    els.gateSub.textContent = '正在检查曲库…';
    gateErr('');
    els.btnCreate.disabled = true;
    const r = await api('/api/room', {
      name,
      mode: 'solo',
      clientId: clientId(),
      dav: dav.cfg,
      totalSongs: Number(els.songCount.value) || 10,
      soloDur: Number(els.soloDur.value) || 3,   // 「片段时长」选的就是秒数
      tempo: els.soloTempo ? els.soloTempo.value : undefined,   // 猜歌时长档位（服务端查表给题长）
      nameOrder: lsGet('guess-the-song.nameorder') === 'title' ? 'title' : 'artist',   // 曲库文件名次序（单机页那边设置过就共用）
      playlistId: getPlaylistId() || undefined,
      debug: urlDebug
    });
    els.btnCreate.disabled = false;
    if (!r.ok) { els.gateSub.textContent = oldSub; gateErr(r.error || '建房失败'); return; }
    enterRoom(r.roomId, r.pid, r.state, r.secret);
  }

  // 练习模式：一个人直接开练（ADR-0015 / ADR-0023）。
  // 它也是一局：时长与段长跟上面那两个下拉走（猜歌时长 / 片段时长），
  // 跟普通房不一样的只是「一个人、直接开赛、不计分不结算、没有首数上限」。
  async function createPractice() {
    if (getPid() || joinBusy) return;
    if (urlRoom) return;              // 进别人的房时不许开练习（那颗按钮那时是藏起来的）
    const davEnv = getDavEnv();
    const davEnvConfigured = isDavConfigured();
    const name = (els.nameInput.value || '').trim();
    if (!name) { gateErr('先写个名字'); els.nameInput.focus(); return; }
    lsSet(LS_NAME, name);
    const dav = ensureDav(davEnv, davEnvConfigured);
    if (!dav.ok) return;
    const oldSub = els.gateSub.textContent;
    els.gateSub.textContent = '正在检查曲库…';
    gateErr('');
    els.btnPractice.disabled = true;
    const r = await api('/api/room', {
      name,
      mode: 'solo',
      practice: true,                 // 练习模式标记（ADR-0023）：不是档位，是独立标记
      clientId: clientId(),
      dav: dav.cfg,
      soloDur: Number(els.soloDur.value) || 3,   // 「片段时长」选的就是秒数（练习房也用它）
      tempo: els.soloTempo ? els.soloTempo.value : undefined,   // 猜歌时长档位（练习房也用它）
      nameOrder: lsGet('guess-the-song.nameorder') === 'title' ? 'title' : 'artist',
      playlistId: getPlaylistId() || undefined,
      debug: urlDebug
    });
    els.btnPractice.disabled = false;
    if (!r.ok) { els.gateSub.textContent = oldSub; gateErr(r.error || '开练习失败'); return; }
    enterRoom(r.roomId, r.pid, r.state, r.secret);
  }

  return { openGate, showJoinInfo, gateErr, joinExisting, createRoom, createPractice };
}

/* 拍卖页的建房 / 加房 / 选队 UI（真身）。
 * 页面那边：function openGate() { gate.openGate(); } …… 调用点一行不改。 */
export function createBidGate({
  els,
  api,
  enterRoom,
  getPid = () => null,
  urlRoom = '',        // ?room=xxx（后加入的人走「加入房间」那条路）
  urlDebug = false,    // ?debug=1（给自测房间开调试钩子）
  getDavEnv = () => ({}),      // 曲库配置（服务器环境变量给了哪几样）
  isDavConfigured = () => false,
  getPlaylistId = () => '',        // 选中的歌单 id（空串 = 全部歌曲，ADR-0049）
} = {}) {
  // —— 这一份的游标（每个实例各持一份，绝不落成模块级 let）——
  let joinBusy = false;        // 「加入房间」只有一次：连着点两下也只会进一个人
  let pendingSide = 'red';     // 名字弹窗里选的队伍
  let sideCountTimer = null;   // 人数轮询定时器（进房间就停）

  function gateErr(t) { els.createErr.textContent = t || ''; }

  // 加入房间前先看一眼这个房间的设定：一局几首歌（别的都由建房的人定）
  async function showJoinInfo() {
    if (!urlRoom || !els.gateInfo) return;
    els.gateInfo.hidden = false;
    els.gateInfo.textContent = '正在读这个房间的设置…';
    const r = await api(`/api/room/${urlRoom}/state`, null, 'GET');
    // 房间不在了：这块不写内容（提示在下面那块错误行里）
    if (!r.ok || !r.state) { els.gateInfo.textContent = ''; els.gateInfo.hidden = true; return; }
    const s = r.state;
    const people = s.playerCount || 0;
    els.gateInfo.textContent = `一局 ${s.totalSongs || 0} 首歌`;
  }

  // 加入房间：默认选人少的队，两队一样多就选红队
  async function autoPickSide() {
    let red = 0, blue = 0;
    try {
      const r = await api(`/api/room/${urlRoom}/state`, null, 'GET');
      const t = r && r.state && r.state.sides;
      red = ((t && t.red && t.red.members) || []).length;
      blue = ((t && t.blue && t.blue.members) || []).length;
    } catch { /* 读不到就先按红队算 */ }
    selectSide(blue < red ? 'blue' : 'red');
  }

  // 选队伍时看看两队现在各有几个人
  async function refreshSideCounts() {
    if (!urlRoom || els.create.hidden) return;
    try {
      const r = await api(`/api/room/${urlRoom}/state`, {}, 'GET');
      const s = r && r.state;
      if (!s || !s.sides) return;
      const red = (s.sides.red && s.sides.red.members || []).length;
      const blue = (s.sides.blue && s.sides.blue.members || []).length;
      els.redCount.textContent = `${red} 人`;
      els.blueCount.textContent = `${blue} 人`;
      els.redCount.classList.toggle('on', red > 0);
      els.blueCount.classList.toggle('on', blue > 0);
    } catch {
      // 房间还没建出来 / 拿不到状态：先按 0 人显示
      els.redCount.textContent = '0 人';
      els.blueCount.textContent = '0 人';
    }
  }

  // 选队伍：只高亮，不连曲库
  function selectSide(side) {
    pendingSide = side;
    els.pickRed.classList.toggle('sel', side === 'red');
    els.pickBlue.classList.toggle('sel', side === 'blue');
  }

  function pickSide(side) {
    // 选队伍只是「选中」，进房要再点下面的按钮：先选后点，给个反悔的机会
    selectSide(side);
    const name = (els.nameInput.value || '').trim();
    if (name) lsSet(LS_NAME, name);
    gateErr('');
    els.gateSub.textContent = urlRoom
      ? '选好队伍了，点下面的「加入房间」'
      : '选好队伍了，点下面的「建房并开始」';
  }

  // 建房并开始：这一步才验证曲库
  async function joinRoom(side, name) {
    if (getPid() || joinBusy) return;
    joinBusy = true;
    try {
      const r = await api(`/api/room/${urlRoom}/join`, { name, side, clientId: clientId() });
      if (!r.ok) { gateErr(r.error || '进房失败'); return; }
      gateErr('');   // 进去了就把上一句报错擦掉
      enterRoom(r.roomId || urlRoom, r.pid, side, r.state, r.secret);
    } finally {
      joinBusy = false;
    }
  }

  async function createRoom() {
    if (getPid() || joinBusy) return;   // 已经进房间了（比如先点了队伍按钮就直接进了），别再 join 一次多出一个人
    const davEnv = getDavEnv();
    const davEnvConfigured = isDavConfigured();
    const name = (els.nameInput.value || '').trim();
    if (!name) { gateErr('先写个名字'); els.nameInput.focus(); return; }
    if (!pendingSide) { gateErr('先选一支队伍'); return; }
    // 从房间里点进来的（?room=xxx）：这个是「加入房间」，不是再建一个房间
    if (urlRoom) { await joinRoom(pendingSide, name); return; }
    lsSet(LS_NAME, name);
    if (!davEnvConfigured) {
      const url = (els.davUrl.value || '').trim();
      if (!url && !davEnv.url) { gateErr('先填曲库地址'); els.davUrl.focus(); return; }
      if (!davEnv.hasUser && !(els.davUser.value || '').trim()) { gateErr('先填用户名'); els.davUser.focus(); return; }
      if (!davEnv.hasPass && !(els.davPass.value || '')) { gateErr('先填密码'); els.davPass.focus(); return; }
    }
    // 页面只送自己填的那几项，服务器环境变量里有的它自己会补上
    const cfg = davEnvConfigured ? null : {
      url: (els.davUrl.value || '').trim() || davEnv.url || '',
      user: (els.davUser.value || '').trim() || davEnv.user || '',
      pass: els.davPass.value || ''
    };
    if (cfg) lsSet('guess-the-song.dav', cfg);
    // 建房前服务端会先真去连一次曲库：连不上就不建房，这里先给个提示
    const oldSub = els.gateSub.textContent;
    els.gateSub.textContent = '正在检查曲库…';
    gateErr('');
    els.btnCreate.disabled = true;
    const r = await api('/api/room', {
      name, side: pendingSide, clientId: clientId(), dav: cfg, totalSongs: Number(els.songCount.value) || 10,
      nameOrder: lsGet('guess-the-song.nameorder') === 'title' ? 'title' : 'artist',   // 曲库文件名次序（单机页那边设置过就共用）
      playlistId: getPlaylistId() || undefined,
      debug: urlDebug,
    });
    els.btnCreate.disabled = false;
    if (!r.ok) { els.gateSub.textContent = oldSub; gateErr(r.error || '建房失败'); return; }
    enterRoom(r.roomId, r.pid, pendingSide, r.state, r.secret);
  }

  function openGate() {
    const davEnv = getDavEnv();
    const davEnvConfigured = isDavConfigured();
    els.create.hidden = false;
    els.nameInput.value = lsGet(LS_NAME) || '';
    els.nameInput.focus();
    if (urlRoom) {
      els.gateSub.textContent = `加入房间 ${urlRoom}`;
      els.davBox.classList.remove('on');
      if (els.playlistBar) els.playlistBar.hidden = true;
      // 后加入的人不建房：按钮直接叫「加入房间」（建房才叫「建房并开始」）
      els.btnCreate.hidden = false;
      els.btnCreate.textContent = '加入房间';
      els.gateSongEdit.hidden = true;   // 一局几首歌只有建房的人能定
      selectSide('red');                // 先占个默认值，读到人数再换成少的那队
      showJoinInfo();                   // 加入前先看到这个房间的设定
      autoPickSide();
    } else if (davEnvConfigured) {
      selectSide('red');                // 建房默认红队
      els.gateSongEdit.hidden = false;
      els.gateSub.textContent = '取个名字，选一支队伍';
      els.davBox.classList.remove('on');
      els.btnCreate.hidden = false;
      els.btnCreate.textContent = '建房并开始';
    } else {
      selectSide('red');
      els.gateSongEdit.hidden = false;
      // 服务器配了一部分（比如只给了账号密码）：只把缺的那几项摆出来，别让人再输一遍
      const partial = davEnv.hasUser || davEnv.hasPass || !!davEnv.url;
      els.davBox.classList.add('on');
      els.davUrl.hidden = !!davEnv.url;
      els.davUser.hidden = davEnv.hasUser;
      els.davPass.hidden = davEnv.hasPass;
      if (!davEnv.url && (davEnv.hasUser || davEnv.hasPass)) {
        els.gateSub.textContent = '取个名字，选一支队伍（服务器配好了账号密码，这里只要填曲库地址）';
      } else if (partial) {
        els.gateSub.textContent = '取个名字，选一支队伍（下面缺哪项补哪项）';
      } else {
        els.gateSub.textContent = '取个名字，选一支队伍（第一次来的话，下面填曲库地址建房）';
      }
      els.btnCreate.hidden = false;
      els.btnCreate.textContent = '建房并开始';
    }
    if (els.playlistBar) els.playlistBar.hidden = !!urlRoom;
    const dav = lsGet('guess-the-song.dav');
    if (dav) { els.davUrl.value = dav.url || ''; els.davUser.value = dav.user || ''; }
    refreshSideCounts();
    if (!sideCountTimer) sideCountTimer = setInterval(refreshSideCounts, 3000);
  }

  // 进了房间就别再轮询人数了（人数轮询是建房页的事）
  function stopSideCounts() {
    if (sideCountTimer) { clearInterval(sideCountTimer); sideCountTimer = null; }
  }

  return { openGate, showJoinInfo, autoPickSide, refreshSideCounts, gateErr,
           selectSide, pickSide, joinRoom, createRoom, stopSideCounts };
}
