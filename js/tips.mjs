/* 按钮提示：鼠标停在按钮上（或用键盘聚焦它）时弹出来的那条小字（GTS-39 · ADR-0020）。
 *
 * 提示由两段组成：
 *   说明 —— 一句话，说清这颗按钮按下去会发生什么；
 *   键位徽章 —— 可选，写这颗按钮对应的键位（从 js/hotkeys.mjs 那张表来）。
 *
 * 三条规矩：
 *   ① 说明只写「做什么」，不解释「怎么用」——怎么用是徽章的事；
 *   ② 没绑键的按钮不显示徽章（空着比瞎写强）；
 *   ③ 徽章上的键是真的键：键盘处理器也查同一张表，所以提示不会骗人。
 *
 * 文案集中在下面这张 TIPS 表里（按 DOM id 查），HTML 里只留 id：
 * 三个页面的按钮 id 不重名，一张表管全部。
 *
 * 提示框本身是纯视觉的（aria-hidden），读屏读的是每颗按钮各自挂着的那份隐藏文字
 * （.tipdesc，靠 aria-describedby 指过去）—— 键位徽章不读，它只是给人看的。
 *
 * 顶层零副作用：所有 DOM 动作都发生在 createTips() 返回的那个实例里。
 */

import { hotkeyDisplay } from './hotkeys.mjs';

/* 悬停多久才弹：扫过一颗按钮不该弹一条。 */
export const TIP_DELAY_MS = 300;

/* 窄屏不显示：这是「电脑端」的功能，窄屏上那点地方留给按钮本身。 */
export const TIP_MAX_WIDTH = 760;

/**
 * 按钮提示表：DOM id → { text: 说明, hotkey: 键位 id（可选）}
 *
 * 说明一句话就够，键位徽章单独显示；两样凑在一起不超过一行半。
 */
export const TIPS = {
  // —— 单机页（index.html）——
  srcDav: { text: '用自己填的 WebDAV 曲库' },
  srcJam: { text: '用 Jamendo 的公开曲库' },
  hideInfo: { text: '藏起或显示歌曲信息', hotkey: 'machine.toggleInfo' },
  randStart: { text: '每次换歌都从随机时间开始' },
  modeGuess: { text: '猜歌模式：藏起信息让你猜' },
  modeShuffle: { text: '普通模式：整首连着放' },
  prev: { text: '上一首', hotkey: 'machine.prevSong' },
  play: { text: '播放这一段', hotkey: 'machine.playPause' },
  next: { text: '下一首', hotkey: 'machine.nextSong' },
  // 两个输入框：说明是「怎么编辑」的操作步骤，比按钮那种一句话长（GTS-43）
  start: { text: '起始时间：点一下进入编辑（4 位数字，前两位分钟、后两位秒），回车或点外面确认；不足 4 位前面补 0' },
  dur: { text: '播放时长：从起点播多少秒，到时自动停止' },
  chorus: { text: '从最带劲的一段（副歌）开始播', hotkey: 'machine.chorus' },
  settingsSummary: { text: '曲库地址、账号密码都在这儿' },
  davConnect: { text: '连上曲库并扫描一遍' },
  davRescan: { text: '重新扫描曲库' },
  davScrape: { text: '把整库重新刮削一遍' },
  davClear: { text: '忘掉本机存的账号密码' },
  davMissingSummary: { text: '没刮到封面的那些歌' },
  davMissingSave: { text: '把这份清单存成文件' },
  davCorrections: { text: '看谁报了哪些错，改过的歌不会再被重新刮削' },
  btnCorrection: { text: '纠错' },
  btnPlaylistManage: { text: '建歌单、改名、加歌或删歌单' },
  cidSave: { text: '保存这个 Client ID' },
  btnTheme: { text: '主题：跟随系统' },
  appVer: { text: '版本号：点开看更新记录' },
  verGh: { text: '去 GitHub 仓库看看这个项目' },

  // —— 房间页（solo.html / bid.html）——
  btnPractice: { text: '一个人开练：不限歌曲数' },
  btnCreate: { text: '建房或加入指定的房间' },
  btnCopyLink: { text: '把这个房间的地址复制走' },
  btnThemeGate: { text: '主题：跟随系统' },
  btnLeave: { text: '离开这个房间', hotkey: 'room.quit' },
  btnReady: { text: '准备好了，等大家', hotkey: 'room.primary' },
  readyBtn: { text: '进入下一首', hotkey: 'room.primary' },
  btnChorusPause: { text: '暂停或继续副歌', hotkey: 'room.replay' },
  btnReplay: { text: '重播已经放过的某一段（只有你能听到）', hotkey: 'room.replay' },
  btnReplay1: { text: '重播第 1 段（只有你能听到）' },
  btnReplay2: { text: '重播第 2 段（只有你能听到）' },
  btnReplay3: { text: '重播第 3 段（只有你能听到）' },
  btnGuess: { text: '把你猜的歌名交上去', hotkey: 'room.submit' },
  btnGiveUp: { text: '放弃这一题', hotkey: 'room.giveUp' },
  btnChatSend: { text: '把这句话发给所有人' },
  btnFloatOpen: { text: '打开聊天', hotkey: 'room.toggleChat' },
  btnFloatToggle: { text: '收起聊天', hotkey: 'room.toggleChat' },
  btnScoreOpen: { text: '打开分数榜', hotkey: 'room.toggleScore' },
  btnScoreToggle: { text: '收起分数榜', hotkey: 'room.toggleScore' },
  btnCancelReady: { text: '撤掉准备', hotkey: 'room.primary' },
  btnRematch: { text: '再来一局', hotkey: 'room.rematch' },
  btnQuitGame: { text: '离开房间', hotkey: 'room.quit' },
  roomVer: { text: '版本号：点开看更新记录' },

  // —— 只有拍卖页（bid.html）有的 ——
  pickRed: { text: '加入红队' },
  pickBlue: { text: '加入蓝队' },
  btnSwitchSide: { text: '换到另一队去' },
  bidSec1: { text: '花 1 秒换 5 分' },
  bidSec2: { text: '花 2 秒换 4 分' },
  bidSec3: { text: '花 3 秒换 3 分' },
  bidSec4: { text: '花 4 秒换 2 分' },
  bidSec5: { text: '花 5 秒换 1 分' },
  claimRandom: { text: '随便挑一个起点' },
  claimGo: { text: '就从这个点开始播' },

  // —— 只有练习模式的引导（solo.html）有的 ——
  btnGuideHelp: { text: '练习模式怎么玩' },
  guideNext: { text: '看下一步' },
  guidePrev: { text: '回到上一步' },
  guideSkip: { text: '不看这个引导了' },
  guideHelpClose: { text: '关掉这张说明卡' },
  guideHelpReplay: { text: '从头走一遍这个引导' },
  guideDot: { text: '这一步的按钮还没出来，点开先看说明' },
};

/**
 * 改一颗按钮此刻的说明。
 *
 * 运行时才知道的说明走这里（比如「这一段还在放，3 秒后才能再重播」）。
 * 传空串 = 回到 TIPS 表里的静态说明（静态说明永远兜底，不会出现「没话说」）。
 * 隐藏给读屏的那份文字一起改，不然读屏读到的是旧话。
 */
export function setTip(el, text) {
  if (!el) return;
  const fallback = (el.id && TIPS[el.id]) ? TIPS[el.id].text : '';
  const t = text || fallback;
  // 替身（测试里的假元素）可能没有 dataset：没有就现造一个（真浏览器里一定有）
  if (!el.dataset) el.dataset = {};
  el.dataset.tip = t;
  const descId = el.dataset.tipDesc;
  if (!descId) return;
  const doc = el.ownerDocument;
  const desc = doc && doc.getElementById(descId);
  if (desc) desc.textContent = t;
}

/**
 * 提示运行时。
 *
 * @param {object} opts doc / win —— 浏览器里就是 document / window，测试里可以塞替身
 * @returns {{install: Function, show: Function, hide: Function, box: Element}}
 */
export function createTips({ doc = document, win = window } = {}) {
  // 看的那份提示框：纯视觉，藏给读屏
  const box = doc.createElement('div');
  box.className = 'tipbox';
  box.setAttribute('aria-hidden', 'true');
  box.hidden = true;
  const boxText = doc.createElement('span');
  boxText.className = 'tip-text';
  const boxKey = doc.createElement('span');
  boxKey.className = 'tip-key';
  boxKey.hidden = true;
  box.append(boxText, boxKey);
  doc.body.appendChild(box);

  // 给读屏用的那份文字：视觉上藏起来，但不能 display:none（那样就不在无障碍树里了）
  const descs = doc.createElement('div');
  descs.className = 'tip-descs';
  doc.body.appendChild(descs);

  let timer = 0;
  let current = null;

  // 触屏没有「悬停」这回事（:hover:none）：不装鼠标那半边，只留键盘聚焦那半边
  const noHover = () => !!(win.matchMedia && win.matchMedia('(hover: none)').matches);
  const narrow = () => win.innerWidth <= TIP_MAX_WIDTH;
  const focusVisible = (el) => {
    try { return el.matches(':focus-visible'); } catch { return true; }
  };

  function hide() {
    if (timer) { win.clearTimeout(timer); timer = 0; }
    if (current) { current = null; box.hidden = true; }
  }

  function schedule(el) {
    if (timer) win.clearTimeout(timer);
    timer = win.setTimeout(() => { timer = 0; show(el); }, TIP_DELAY_MS);
  }

  function show(el) {
    if (!el || el.disabled || el.hidden) return;
    if (narrow()) return;
    const text = el.dataset.tip || '';
    if (!text) return;
    const disp = hotkeyDisplay(el.dataset.tipKey || '');
    boxText.textContent = text;
    boxKey.textContent = disp;
    boxKey.hidden = !disp;
    box.hidden = false;
    place(el);
    current = el;
  }

  // 位置：默认在按钮上方；上方不够就翻到下方；左右居中，贴边时靠内
  function place(el) {
    const r = el.getBoundingClientRect();
    // 量宽高之前先把提示框归位（left 归零）：提示框是 fixed + width:auto（按内容收缩），
    // 带着上一条提示留下的 left 去量，可用宽度会被挤窄 —— 屏幕右侧那颗按钮上的
    // 提示就被压成好几行字（GTS-43）。
    box.style.left = '0px';
    const w = box.offsetWidth;
    const h = box.offsetHeight;
    const gap = 8;
    const pad = 8;
    let top = r.top - gap - h;
    if (top < pad) top = r.bottom + gap;
    let left = r.left + r.width / 2 - w / 2;
    const maxLeft = win.innerWidth - w - pad;
    left = maxLeft < pad ? pad : Math.max(pad, Math.min(left, maxLeft));
    box.style.left = `${Math.round(left)}px`;
    box.style.top = `${Math.round(top)}px`;
  }

  function bind(el) {
    el.addEventListener('mouseenter', () => { if (noHover()) return; schedule(el); });
    el.addEventListener('mouseleave', () => hide());
    el.addEventListener('mousedown', () => hide());
    el.addEventListener('focus', () => { if (!focusVisible(el)) return; schedule(el); });
    el.addEventListener('blur', () => hide());
  }

  // 窗口变了（缩窄、旋转屏幕）：弹着的那条位置就过时了，收起来；
  // 顺带把窄屏那条规矩补齐（缩窄后正在弹的那条也不该留着）。
  if (win.addEventListener) win.addEventListener('resize', () => hide());

  /**
   * 把 TIPS 表里的每一颗按钮都接上。
   * 这颗按钮不在这个页面上就跳过（三个页面共用一张表）。
   */
  function install() {
    let n = 0;
    for (const [id, tip] of Object.entries(TIPS)) {
      const el = doc.getElementById(id);
      if (!el) continue;
      const desc = doc.createElement('span');
      desc.className = 'tipdesc';
      desc.id = `tipdesc-${id}`;
      // 运行时已经改过说明（setTip）就沿用那一版，别被静态文案盖回去
      desc.textContent = el.dataset.tip || tip.text;
      descs.appendChild(desc);
      if (!el.dataset.tip) el.dataset.tip = tip.text;
      el.dataset.tipKey = tip.hotkey || '';
      el.dataset.tipDesc = desc.id;
      el.setAttribute('aria-describedby', desc.id);
      bind(el);
      n += 1;
    }
    return n;
  }

  return { install, show, hide, box };
}

/** 装上提示（页面启动时调一次）。 */
export function installTips(opts = {}) {
  const tips = createTips(opts);
  tips.install();
  return tips;
}
