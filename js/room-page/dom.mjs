/* 多人页面共用的 DOM 小件：查元素、收集 els、HTML 转义、猜歌输入框聚焦。
 *
 * 顶层不碰 document / window：所有函数只在被调用时才摸 DOM，
 * 所以 Node 里 `import('./js/room-page/dom.mjs')` 也能跑起来（重构时的冒烟检查就靠这个）。
 * 元素一律从入参的 els 里取，模块里不留页面全局。
 */

export const $ = (s) => document.querySelector(s);

// els 收集器：传一张「元素名 → 选择器」表，返回同样形状的元素对象。
// 两页原来各写一份 els 字面量，现在只在这里收一遍；选择器写法与原页面逐字一致
export function collectEls(selectors) {
  const els = {};
  for (const [key, sel] of Object.entries(selectors)) els[key] = $(sel);
  return els;
}

export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* 猜歌输入框的聚焦游标是**本页自己的**状态，阶段 2d 起不再落成模块级变量
 * （SPEC 风险①：模块级游标跨文档串状态 —— 两个文档同时开着时会互相抢焦点）。
 * 每个实例各持一份，工厂被调用时才建这份游标，模块顶层依旧零副作用。 */
export function createDom() {
  // 进入猜歌阶段时把光标放进输入框：想猜的人不用再点一下（一题只聚焦一次，
  // 免得每份快照都把焦点抢回去，别人正在打字时被拽走）
  let guessFocusedFor = '';
  // 返回值：这次是不是「进了新的一首 / 新的一轮」——清了输入框的那一次返回作用域键
  // （`歌号|轮号`），其余返回 ''。调用方靠它把只属于这一首这一轮的东西（猜歌输入历史）
  // 一起清掉；同一个作用域里的重复快照返回 ''，免得把这一题的历史也清了。
  function focusGuessInput(s, { els }) {
    if (!s || s.phase !== 'guessing') { guessFocusedFor = ''; return ''; }
    const key = `${s.songId || ''}|${s.round || 0}`;
    if (guessFocusedFor === key) return '';
    if (!els.guessInput || els.guessInput.disabled) return '';
    guessFocusedFor = key;
    // 进到新的一首（或新的一轮）：输入框清空，别把上一首没提交的半截歌名带过来
    els.guessInput.value = '';
    try { els.guessInput.focus({ preventScroll: true }); } catch { els.guessInput.focus(); }
    return key;
  }
  return { focusGuessInput };
}
