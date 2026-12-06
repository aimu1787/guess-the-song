/* 脱敏：把话里命中的**歌名**换成方块（ADR-0026 · GTS-25）。
 *
 * 为什么单独一个模块：命中口径只有一套（跟猜歌判定同一套归一），脱敏又发生在
 * **写进房间之前**（聊天消息、猜错日志两处出口）—— 服务端是唯一拿着歌名的地方
 * （客户端的快照里 `song` 恒为 `null`，见 js/room/snapshot.mjs），所以脱敏只能在这儿做。
 * 它必须是纯函数：快照、广播、落盘三处拿到的要是同一份字。
 *
 * 口径（ADR-0026 的「决定了什么」）：
 *   · 归一之后**含有**歌名就算命中 —— 比判定宽松是故意的：判定严是为了判分准，脱敏松是为了不漏
 *   · 歌名是「歌手 - 歌名」那种形状时：歌名那半截算命中、整串也算命中，**只写歌手不算**
 *   · **只遮歌名**，歌手不遮（「这是周杰伦的歌」照常显示）
 *   · 命中的那一段换成方块，**方块个数 = 原文那一段的字数**
 *
 * 遮不遮用揭底那把尺（isRevealed(room)，js/room/state.mjs）：快照与脱敏共用一把尺，
 * 各写一份必然漂移（快照放宽了、脱敏没跟上，就等于漏）。
 */
import { normText, stripBrackets, splitName } from '../util.js';

// 方块：命中的一段用它盖住。个数跟原文那一段的字数一样 —— 个数本身不泄露什么，
// 但一眼能看出「这里被遮了几个字」。
const BLOCK = '■';

// 一个字（码点）占几个 UTF-16 码元
function charLen(s) {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/* 归一 + 位置映射。
 *
 * 归一（normText：NFKC、繁简、大小写、标点空白）之后的串跟原文**对不上位置**：
 * 全角字母折成半角、繁体换成简体、标点被抹掉 ⇒ 命中位置要映回原文，
 * 才知道该盖几个字、盖在哪。
 *
 * 做法：按**码点**逐个往前缀里加字，每加一次归一一次，新增的归一字记下它来自原文的哪一段。
 * 按码点走是必须的：emoji 占两个码元，半个 emoji 归一后会消失（归一串变短），
 * 按码元走就会把映射整段错位。
 *
 * 返回 { norm, spans, broken }：spans[k] = 归一后第 k 个字来自原文的 [起, 止)；
 * broken = 归一过程中前缀对不上（极少见），此时位置不可信，调用方要退到最保守的做法。
 */
export function normWithMap(src) {
  const s = String(src || '');
  const spans = [];            // spans[k] = [起, 止)（原文的下标，UTF-16 码元）
  let prev = '';
  let broken = false;
  let at = 0;                  // 前缀已经走到原文的哪个位置
  for (const ch of s) {
    const from = at;
    at += ch.length;
    const cur = normText(s.slice(0, at));
    if (cur.length > prev.length && cur.startsWith(prev)) {
      for (let k = prev.length; k < cur.length; k++) spans.push([from, at]);
    } else if (cur.length === prev.length) {
      // 长度没变：要么跟之前一样，要么这一格被归一改写了（组合字符 "e"+U+0301 → "é"）
      const last = prev.length - 1;
      if (last >= 0 && cur[last] !== prev[last]) {
        const sp = spans[last];
        if (sp) sp[1] = at;   // 这一格来自原文 last 那一段 + 组合符号
      }
    } else {
      // 归一结果变短了：前缀对不上，位置不可信 ⇒ 标 broken（调用方兜底）
      broken = true;
      if (spans.length > cur.length) spans.length = cur.length;
    }
    prev = cur;
  }
  return { norm: prev, spans, broken };
}

/* 一首歌的名字能当成 needle 的几种写法。
 *
 * 名字有三种形状：「十年」（纯歌名）、「七里香 (Live)」（带括号）、
 * 「周杰伦 - 七里香」（连写成一片，歌名/歌手挤在一起）。
 * 括号里的内容不算（跟猜歌判定同一条规则）⇒「七里香 (Live)」的 needle 是「七里香」。
 */
export function titleNeedles(title, artist) {
  const t = String(title || '').trim();
  if (!t) return [];
  const out = [];
  const add = (v) => {
    const n = normText(stripBrackets(v));
    if (n && !out.includes(n)) out.push(n);
  };
  add(t);                       // 整串：写全了也算命中
  const half = songNameHalf(t, artist);
  if (half) add(half);          // 歌名那半截（只写歌手不算 —— 歌手不是答案）
  return out;
}

// 名字是「歌手 - 歌名」那种连写时，歌名只是其中一半。
// 拆法跟仓库别处一致（js/util.js 的 splitName）：按**第一个**破折号切；
// 「01 - 歌名」那种编号开头的，编号不算歌手（splitName 已经处理）。
// 哪一半是歌名：默认左边是歌手（仓库默认的次序），除非右边正好就是歌手名 ——
// 那说明写成了「歌名 - 歌手」（js/util.js 的 nameOrder='title' 那一路）。
function songNameHalf(title, artist) {
  const t = String(title || '').normalize('NFKC');   // 全角破折号先折成半角
  const named = splitName(t, 'artist');
  if (!named || !named.title || named.title === t) return '';   // 没拆开
  const a = normText(artist || '');
  if (a && normText(named.title) === a) return named.artist;   // 「歌名 - 歌手」
  return named.title;                                          // 「歌手 - 歌名」
}

/* 脱敏一句话：命中歌名的那一段换成方块。返回 { text, hit }（hit = 有没有命中）。
 *
 * 命中多处就都遮（漏一处就等于漏）；方块个数 = 原文那一段的字数。
 */
export function maskText(text, title, artist) {
  const src = String(text || '');
  const needles = titleNeedles(title, artist);
  if (!src || !needles.length) return { text: src, hit: false };
  const { norm, spans, broken } = normWithMap(src);
  const hits = [];              // 原文里的区间 [起, 止)
  for (const needle of needles) {
    let from = 0;
    for (;;) {
      const at = norm.indexOf(needle, from);
      if (at < 0) break;
      const s0 = spans[at];
      const s1 = spans[at + needle.length - 1];
      if (s0 && s1) hits.push([s0[0], s1[1]]);
      from = at + needle.length;
    }
  }
  if (!hits.length) return { text: src, hit: false };
  hits.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const sp of hits) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1]) {
      if (sp[1] > last[1]) last[1] = sp[1];
    } else {
      merged.push([sp[0], sp[1]]);
    }
  }
  let out = '';
  let cur = 0;
  for (const [a, b] of merged) {
    out += src.slice(cur, a);
    out += BLOCK.repeat(charLen(src.slice(a, b)));
    cur = b;
  }
  out += src.slice(cur);
  // 兜底：位置映射不可信（broken）或者遮完歌名还在（映射错位）⇒ 整句盖掉。
  // 这一步是安全网：宁可多盖，不可漏盖（漏盖就是剧透）。
  if (broken || needles.some((n) => normText(out).includes(n))) {
    return { text: BLOCK.repeat(charLen(src)), hit: true };
  }
  return { text: out, hit: true };
}
