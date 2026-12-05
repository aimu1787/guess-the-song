/* 猜歌输入框的「翻上一条」小件：↑ / ↓ 在这一首这一轮提交过的猜测里来回翻。
 *
 * 为什么单独一个件：这套逻辑是纯状态机（几条历史 + 一个游标 + 一格草稿），
 * 不碰页面上的任何别的东西 ⇒ 可以不起浏览器就测（见 test/room-page-guess-history.test.mjs）。
 *
 * 三条口径（都是跟人问过才定的，别自己改）：
 *   ① 只记**服务端收下**的猜测 —— 被服务端拒收的那条还留在输入框里，用不着找回；
 *   ② 只在本机内存里 —— 不上报服务端、不进快照、刷新页面即清；
 *   ③ 换歌或换轮就清 —— 跟输入框清空的时机一致（见 js/room-page/dom.mjs 的 focusGuessInput）。
 *
 * 键的分工：
 *   ↑ 往回退（更旧）：没翻过时按一次 = 翻出最近提交过的那条；连按一路往旧翻，到最旧那条停住。
 *   ↓ 往前走（更新）：**只在翻历史时接管** —— 没在翻的时候按 ↓ 仍是浏览器原生行为
 *      （macOS 上是「光标到行尾」，编辑长歌名全靠它）。翻历史时按 ↓ 往更新的一条走，
 *      回到你开始翻之前那行字就停住。
 *
 * 翻走的时候，当前那一格里改过的字会**留在那一格**（翻出来就地改错别字是主要用法），
 * 所以回头再按 ↑ 还看得到改过的版本。
 *
 * 顶层零副作用：所有状态都在工厂的闭包里，模块顶层不碰 document / window / Date.now()。
 */

import { isHotkey } from '../hotkeys.mjs';

export const GUESS_HISTORY_LIMIT = 20;   // 一首一轮里能提交几次猜？撑死十来次；20 条足够翻，超出丢最老的

/**
 * 造一份「这一首这一轮」的输入历史。
 *
 * @param {object} [opts]
 * @param {number} [opts.limit] 最多留几条（超出丢最老的一条）
 * @returns {{ reset: () => void, record: (text: string) => void, handleKey: (e: object, input: object) => boolean }}
 */
export function createGuessHistory({ limit = GUESS_HISTORY_LIMIT } = {}) {
  // entries：提交出去过的猜测，**最老的在前**
  let entries = [];
  // draft：开始翻之前输入框里那行字 —— ↓ 翻回来时要原样还给你
  let draft = '';
  // cursor：现在翻到哪一格
  //   null   = 没在翻（输入框里是你自己写的字）
  //   'draft'= 草稿那一格（你开始翻之前那行字）
  //   数字 n = entries 的下标（0 = 最近提交的那条，往后越老）
  let cursor = null;

  /** 换歌 / 换轮：这一首这一轮的历史全清。 */
  function reset() {
    entries = [];
    draft = '';
    cursor = null;
  }

  /**
   * 记一条提交出去的猜测（只在服务端收下之后才调）。
   * 提交完就退出翻历史：输入框已经被清空了，没有「翻到哪一格」这回事了。
   */
  function record(text) {
    const t = String(text == null ? '' : text);
    cursor = null;
    draft = '';
    if (!t) return;
    // 连着提交同一条只留一条：历史里连着两行一样的字，翻起来像是坏了
    if (entries.length && entries[entries.length - 1] === t) return;
    entries.push(t);
    while (entries.length > limit) entries.shift();   // 超出上限丢最老的一条
  }

  // 当前这一格里显示的字
  function slotText() {
    if (cursor === 'draft') return draft;
    if (cursor === null) return '';
    return entries[entries.length - 1 - cursor];
  }

  // 翻走之前先把输入框里的字写回当前那一格：改过的版本留在那一格，回头 ↑ 还看得到
  function saveCurrent(input) {
    if (cursor === null || !input) return;
    const v = input.value == null ? '' : String(input.value);
    if (cursor === 'draft') { draft = v; return; }
    entries[entries.length - 1 - cursor] = v;
  }

  function show(input, text) {
    if (!input) return;
    input.value = text;
    // 光标落在末尾：翻出来的字接着改就行
    try { input.setSelectionRange(text.length, text.length); } catch { /* 不支持选区的输入类型就算了 */ }
  }

  // ↑：往回退（更旧）
  function up(input) {
    if (cursor === null) {
      if (!entries.length) return false;    // 一条历史都没有 ⇒ 把 ↑ 让给浏览器（原生是「光标到行首」）
      draft = input ? String(input.value == null ? '' : input.value) : '';
      cursor = 0;
    } else if (cursor === 'draft') {
      if (!entries.length) return true;
      cursor = 0;
    } else {
      const older = cursor + 1;
      if (older >= entries.length) return true;   // 已经是最旧那条了：停住
      cursor = older;
    }
    show(input, slotText());
    return true;
  }

  // ↓：往前走（更新）
  function down(input) {
    if (cursor === null) return false;     // 没在翻 ⇒ 不接管（macOS 上 ↓ 是「光标到行尾」）
    if (cursor === 'draft') return true;   // 已经回到开始翻之前那行字：停住
    cursor = cursor === 0 ? 'draft' : cursor - 1;
    show(input, slotText());
    return true;
  }

  /**
   * 处理输入框上的 ↑ / ↓。
   *
   * @param {object} e 键盘事件（只需要 key / ctrlKey / metaKey / altKey / shiftKey / isComposing）
   * @param {object} input 输入框（只需要 value 与 setSelectionRange）
   * @returns {boolean} true = 这个键被接管了（调用方要 preventDefault）
   */
  function handleKey(e, input) {
    if (!e) return false;
    if (e.isComposing) return false;        // 中文输入法组字中：↑↓ 是选候选词，不抢
    // 键位查 js/hotkeys.mjs 那张表：带修饰键的留给浏览器（ADR-0020）
    if (!isHotkey(e, 'room.history')) return false;
    const isUp = e.key === 'ArrowUp' || e.key === 'Up';
    saveCurrent(input);     // 走之前先把改过的字留在这一格
    return isUp ? up(input) : down(input);
  }

  return { reset, record, handleKey };
}
