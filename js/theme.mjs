/* 主题：深 / 浅两套配色，三态切换（跟随系统 / 始终浅色 / 始终深色）。
 *
 * 颜色值全都收在 css/app.css 的两份 token 里（:root 是白天，:root[data-theme="dark"] 是夜晚），
 * 这里只管三件事：现在是哪一套、怎么切、系统主题变了要不要跟着变。
 *
 * 为什么是三态而不是两态：「跟随系统」最省心 —— 白天用白天那套，晚上用晚上那套，
 * 用户什么都不用管；想固定下来的人再点两下切成「始终浅色 / 始终深色」（ADR-0024）。
 *
 * 首帧的颜色是各页面 <head> 里那段内联脚本定的（只有它能抢在样式表生效前把颜色定下来，
 * 晚一步就会先闪一下默认色再跳过去）；这里装上以后只管钮上的图标和切换。
 */

import { setTip } from './tips.mjs';

/* localStorage 里的键名。三页共用同一个键 ⇒ 在单机页切了，房间页也是那套。 */
export const LS_THEME = 'gts.theme';

/* 三态的顺序就是按钮点一下往后走的顺序：跟随系统 → 始终浅色 → 始终深色 → 跟随系统 */
export const THEME_ORDER = ['auto', 'light', 'dark'];

/* 每种状态的说明，钮的 title / aria-label 用它 */
export const THEME_LABEL = { auto: '跟随系统', light: '始终浅色', dark: '始终深色' };

/* 三态 → 真正生效的那一套。auto 时看系统（系统说是深色就走夜晚那套）。 */
export function resolveTheme(pref, prefersDark) {
  if (pref === 'light' || pref === 'dark') return pref;
  return prefersDark ? 'dark' : 'light';
}

/* 点一下换下一态。认不得的状态当成 auto。 */
export function nextPref(pref) {
  const i = THEME_ORDER.indexOf(pref);
  return THEME_ORDER[(i + 1) % THEME_ORDER.length];
}

/* 读存档。读不到（隐私模式）或存的是不认识的值 ⇒ 当作 auto。 */
export function readPref(storage) {
  try {
    const v = storage && storage.getItem(LS_THEME);
    return THEME_ORDER.includes(v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

/* 写存档。写不了（隐私模式）就算了：这一页还能用，只是下次打开又回到 auto。 */
export function writePref(storage, pref) {
  try {
    if (storage) storage.setItem(LS_THEME, pref);
  } catch { /* 隐私模式写不了就算了 */ }
}

/* 主题的控制器（不碰 DOM 以外的东西，方便测）。
 * root 是 <html>（data-theme 挂它身上）、storage 是 localStorage、media 是 matchMedia 的结果。 */
export function createTheme({ root, storage, media, buttons = [], setTimer, clearTimer } = {}) {
  const set = setTimer || ((fn, ms) => setTimeout(fn, ms));
  const unset = clearTimer || ((id) => clearTimeout(id));
  let pref = readPref(storage);
  let timer = null;

  /* 现在生效的是哪一套 */
  function theme() {
    return resolveTheme(pref, !!(media && media.matches));
  }

  /* 把状态画到 DOM 上：data-theme 换色、钮上的图标跟着状态换。
   * fade = true 时给 <html> 挂一个临时的 .theme-switching，过一会儿摘掉 ——
   * 那一小段时间里所有元素都有过渡（css/app.css 里写），于是换色是淡入淡出而不是「啪」一下。 */
  function paint({ fade = false } = {}) {
    const now = theme();
    if (fade) {
      root.classList.add('theme-switching');
      void root.offsetWidth;   // 强制回流：让浏览器先把过渡挂上，再换颜色
    }
    root.dataset.theme = now;
    if (fade) {
      unset(timer);
      timer = set(() => { root.classList.remove('theme-switching'); }, 220);
    }
    for (const b of buttons) {
      if (!b) continue;
      b.dataset.mode = pref;                 // 图标由 CSS 按 data-mode 挑（换 DOM 会抖一下）
      const label = THEME_LABEL[pref];
      b.setAttribute('aria-label', `主题：${label}`);
      // 提示也跟着换（那颗钮的说明要说清现在是什么状态）；不用原生 title ——
      // 原生 title 会跟自建的提示框叠成两层（ADR-0020 的规矩）
      setTip(b, `主题：${label}`);
    }
    return now;
  }

  /* 换到下一态并存档 */
  function cycle() {
    pref = nextPref(pref);
    writePref(storage, pref);
    paint({ fade: true });
    return pref;
  }

  /* 直接定到某一态（存档里读到不认识的值时归位用） */
  function setPref(p) {
    pref = THEME_ORDER.includes(p) ? p : 'auto';
    writePref(storage, pref);
    paint({ fade: true });
    return pref;
  }

  return { pref: () => pref, theme, paint, cycle, setPref };
}

/* localStorage 在隐私模式下可能直接抛异常，取的时候包一层 */
function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/* 装主题：找到页面里所有 [data-theme-toggle] 的钮，给它们绑上点击，
 * 再把当前状态画上去。首帧不淡入（颜色 <head> 里已经定好了，这里只是把钮对上）。 */
export function installTheme(opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const root = opts.root || (doc && doc.documentElement);
  const storage = opts.storage || defaultStorage();
  const win = opts.win || (typeof window !== 'undefined' ? window : null);
  const media = opts.media || (win && win.matchMedia ? win.matchMedia('(prefers-color-scheme: dark)') : null);
  const buttons = opts.buttons || (doc ? Array.from(doc.querySelectorAll('[data-theme-toggle]')) : []);
  const ctl = createTheme({
    root, storage, media, buttons,
    setTimer: opts.setTimer, clearTimer: opts.clearTimer,
  });
  if (!root) return ctl;
  ctl.paint();
  for (const b of buttons) {
    if (b && typeof b.addEventListener === 'function') b.addEventListener('click', () => ctl.cycle());
  }
  // 系统主题变了：只有「跟随系统」这一态要跟着变；用户自己定住的不动
  if (media && typeof media.addEventListener === 'function') {
    media.addEventListener('change', () => { if (ctl.pref() === 'auto') ctl.paint({ fade: true }); });
  }
  return ctl;
}
