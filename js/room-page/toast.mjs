/* 右下角的提示条 + 本页自己记的状态行。
 *
 * 页面状态（els / pid）一律走入参；这里只留「上次弹到哪儿」这类本页自己的游标。
 * 顶层不碰 document / window：ResizeObserver 之类的订阅留在页面里接线。
 *
 * 阶段 2d 起那几个游标（提示条收起定时器 / 上次看到哪条消息 / 本地状态行）
 * 由**实例闭包**持有，每个页面实例各一份，不再落成模块级变量
 * （SPEC 风险①：模块级游标跨文档串状态）。
 */

/* 服务端把人说的话**脱敏**了（命中歌名，那一段被换成方块）时，给**写的人自己**的一句提示。
 * 判定在服务端做（客户端手上没有歌名可比对）⇒ 服务端在回应里带一个 masked 标记，
 * 页面照着弹这一句（ADR-0026）。聊天框里所有人看到的都是同一份脱敏版。
 */
export const MASK_HINT = '你这句话含歌名，已遮住';

/* tone: '' 普通提示 / 'ok' 猜对 / 'err' 猜错（右下角横向弹一下，颜色不一样）
 * 提示条永远贴在底部操作条上方一点：窄屏上那条会换行、还会在不同阶段换成不同的面板
 * （拍卖 5~10 个按钮 / 猜歌一整行 / 副歌两个按钮），高度差很大，所以底边要实时跟着算，
 * 不能只在弹出来那一刻量一次 —— 否则「副歌里弹出、3 秒后换到猜歌页面」就会被按钮盖住。 */
export function createToast() {
  let toastTimer = null;     // 提示条自己收起的那一下
  let lastSeenChat = 0;      // 上次看到的是哪条消息（比它新的才弹条）
  // 本页自己记的状态行（本地报错之类）：不进服务端，只在本页聊天里显示
  const localStatus = [];

  function syncToastBottom({ els }) {
    const barH = els.bottombar && !els.bottombar.hidden ? Math.round(els.bottombar.getBoundingClientRect().height) : 0;
    els.toast.style.bottom = barH ? `calc(${barH + 18}px + env(safe-area-inset-bottom))` : '';
  }

  function showToast(text, { els, tone = '' } = {}) {
    const t = String(text || '').trim();
    if (!t) return;
    els.toast.className = 'toast' + (tone ? ' ' + tone : '');
    els.toastText.textContent = t.length > 60 ? t.slice(0, 60) + '…' : t;
    syncToastBottom({ els });
    els.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 6000);
  }

  function pushLocalLine(text, cls) {
    const t = String(text || '').trim();
    if (!t) return;
    localStatus.push({ at: Date.now(), text: t, cls: cls || '' });
    while (localStatus.length > 80) localStatus.shift();
  }

  function maybeToast(items, { els, pid }) {
    if (!items.length) return;
    const last = items[items.length - 1];
    const key = last.at || 0;
    if (!lastSeenChat) { lastSeenChat = key; return; }
    if (key <= lastSeenChat) return;
    lastSeenChat = key;
    // 谁猜对了：服务端记的那行 ok 日志（房里每个人都会收到）→ 弹绿条，自己、别人一样对待
    if (last.log && last.log.cls === 'ok') { showToast(last.log.text, { els, tone: 'ok' }); return; }
    // 谁猜错了：房里**别人**那边弹一条危险色的「某某 猜「xxx」，不对」；
    // 猜的人自己提交时状态行已经在说了（输入框也会抖一下），不再重复弹给自己
    if (last.log && last.log.cls === 'err') {
      if (last.log.by && last.log.by === pid) return;
      showToast(last.log.text, { els, tone: 'err' });
      return;
    }
    // 谁点了「放弃」：警告色的横条，让房里其他人知道有人在放弃
    if (last.log && last.log.cls === 'warn') {
      // 自己点的「放弃」不用再提醒自己，别人的才弹
      if (last.log.by && last.log.by === pid) return;
      showToast(last.log.text, { els, tone: 'warn' });
      return;
    }
    // 猜错的提示由猜的人自己弹（见 submitGuess），这里不重复
    if (!last.chat) return;
    // 自己刚发出去的那句不用再弹一遍：屏幕上已经有聊天框、也看得到自己发的
    if (last.chat.playerId && last.chat.playerId === pid) return;
    let text = '';
    if (last.chat) text = `${last.chat.name}：${last.chat.text}`;
    else if (last.log) text = last.log.text;
    else if (last.sys) text = last.sys.text;
    showToast(text, { els });
  }

  return { syncToastBottom, showToast, pushLocalLine, maybeToast, localStatus };
}
