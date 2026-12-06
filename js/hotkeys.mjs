/* 键位表：键与动作的对应关系（GTS-39 · ADR-0020）。
 *
 * 一份数据，两处用：
 *   ① 键盘处理器查它 —— 按键灵不灵，看这张表；
 *   ② 按钮提示查它 —— 提示上写的键位徽章，也从这张表来。
 * 两边读同一张表，提示就不会写出「按了没反应」的键（ADR-0020 的全部理由）。
 *
 * 分两组：
 *   machine —— 单机页（index.html）
 *   room    —— 房间页（solo.html / bid.html）。单排与拍卖的键位本来就一样，合一组。
 *
 * 顶层零副作用：这里只有数据与纯函数，import 进来不会碰 document / window。
 */

/* 空格有两种写法（code / key），两种都认。 */
const isSpace = (e) => e.code === 'Space' || e.key === ' ';

/* 字母键：code 形如 'KeyG'，key 形如 'g'，按住 Shift 时是大写 'G'。 */
const isLetter = (e, letter) => e.code === `Key${letter.toUpperCase()}` || e.key === letter || e.key === letter.toUpperCase();

/**
 * 键位表：id → { display: 提示上怎么写, match(e): 这个键是不是这一条 }
 *
 * match 只认「键本身」，不认「此刻该不该生效」——
 * 「此刻该不该生效」是页面的事（焦点在不在输入框、结算浮层盖没盖着）。
 * 所以同一个键在页面上有前提条件时，条件留在处理器里，match 只管键。
 */
export const HOTKEYS = {
  machine: {
    // 空格 = 播放 / 停掉这一段。
    // 修饰键只排除「副歌那条」会接走的组合（Ctrl/⌘+Shift+空格）：
    // 单机页里这一支是「兜底」，上面那支先 return 了，它才轮得到。
    // 其余组合（Ctrl+空格、Shift+空格…）原本也照样能触发播放/暂停，这里照旧。
    playPause: { display: '空格', match: (e) => isSpace(e) && !((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey) },
    // Ctrl+Shift+空格 = 从副歌开始播这一首。
    chorus: { display: 'Ctrl + Shift + 空格', match: (e) => (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && isSpace(e) },
    // Ctrl+← / Ctrl+→ = 上一首 / 下一首。
    prevSong: { display: 'Ctrl + ←', match: (e) => (e.ctrlKey || e.metaKey) && !e.altKey && e.key === 'ArrowLeft' },
    nextSong: { display: 'Ctrl + →', match: (e) => (e.ctrlKey || e.metaKey) && !e.altKey && e.key === 'ArrowRight' },
    // V = 显示 / 隐藏歌曲信息。
    toggleInfo: { display: 'V', match: (e) => (e.key === 'v' || e.key === 'V') && !e.ctrlKey && !e.metaKey && !e.altKey },
  },
  room: {
    // 空格 = 当下那颗该按的按钮（准备 / 进入下一首 / 取消准备，看当前阶段）。
    primary: { display: '空格', match: (e) => isSpace(e) && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey },
    // Ctrl+Shift+空格 = 副歌里暂停 / 继续；别的阶段就是重播这一段。
    replay: { display: 'Ctrl + Shift + 空格', match: (e) => e.ctrlKey && e.shiftKey && isSpace(e) },
    // Ctrl+G = 放弃这一题（再按一次收回）。
    giveUp: { display: 'Ctrl + G', match: (e) => e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && isLetter(e, 'g') },
    // Ctrl+Q = 结算页上离开房间，别的地方也是离开房间（同一个动作，ADR-0035）。
    quit: { display: 'Ctrl + Q', match: (e) => e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && isLetter(e, 'q') },
    // 结算页上回车 / 空格 = 再来一局。
    rematch: { display: '回车 / 空格', match: (e) => !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === 'Enter' || isSpace(e)) },
    // 猜歌框里回车 = 提交答案。
    submit: { display: '回车', match: (e) => e.key === 'Enter' },
    // 猜歌框里 ↑ / ↓ = 翻这一轮猜过的。
    history: { display: '↑ / ↓', match: (e) => !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'Up' || e.key === 'ArrowDown' || e.key === 'Down') },
    // Alt+T = 展开 / 收起聊天框（GTS-15）。
    // 本项目第一批「Alt + 字母」的键位：**认物理键位**（e.code）——
    // macOS 上 Option+T 打出来的是「≈」、Option+S 是「ß」，按字符认不出来。
    // 修饰键只留 Alt：Ctrl/⌘+Alt 是别的系统的输入键（AltGr），Shift+Alt+字母在中文输入法里是候选词。
    toggleChat: { display: 'Alt + T', match: (e) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyT' },
    // Alt+S = 展开 / 收起分数榜（同样按物理键位认）。
    toggleScore: { display: 'Alt + S', match: (e) => e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === 'KeyS' },
  },
};

/** 按 id（'room.giveUp'）取一条键位；取不到就是 undefined。 */
export function lookupHotkey(id) {
  if (!id || typeof id !== 'string') return undefined;
  const [group, key] = id.split('.');
  const table = HOTKEYS[group];
  return (table && table[key]) || undefined;
}

/** 提示上该怎么写这个键（'Ctrl + G'）；没有这条键就写空串。 */
export function hotkeyDisplay(id) {
  const h = lookupHotkey(id);
  return h ? h.display : '';
}

/** 这个键是不是 id 那一条？ */
export function isHotkey(e, id) {
  const h = lookupHotkey(id);
  return !!(h && e && h.match(e));
}

/** 表里所有键位的 id（测试用：确认每条键位都真的接在某个处理器上）。 */
export function hotkeyIds() {
  const out = [];
  for (const [group, table] of Object.entries(HOTKEYS)) {
    for (const key of Object.keys(table)) out.push(`${group}.${key}`);
  }
  return out;
}
