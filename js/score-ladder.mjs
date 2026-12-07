/* 分档计分：按「猜对用时」给分（GTS-11 · ADR-0014）。
 *
 * 规则（GTS-11 的票面原文）：
 *   「如果总时间是 60s，那么前 10s 猜对得 6 分，接着是 5 分，以此类推，最后 1 分；
 *     如果总时间是 30s，那么前 10s 猜对得 3 分，接着是 2 分，最后 1 分。」
 * 两组数出自同一条规则：**每 10 秒一档，档数 = 总时长 ÷ 10 秒，首档满分、末档 1 分**。
 *   得分 = max(1, 档数 − floor(用时 ÷ 10 秒))
 *   60 秒 ⇒ 6 档（6/5/4/3/2/1）；30 秒 ⇒ 3 档（3/2/1）；45 秒 ⇒ 5 档（5/4/3/2/1）。
 *
 * 为什么单独一个文件：服务端算分用它，页面画「几分对应几秒」的悬浮提示也用它 ——
 * 同一份字面量写在两处必然慢慢漂移（页面写死 6/5/4、服务端改成 5 档，谁也看不出来）。
 * 本文件不 import 任何东西、顶层零副作用 ⇒ Node 与浏览器都能直接 import
 *（js/ 在静态白名单里，.mjs 按 text/javascript 发出去）。
 */

/** 一档多少毫秒（10 秒）。票面里的「前 10s」就是这一档。 */
export const SCORE_STEP_MS = 10000;

/** 一题总共分几档：总时长 ÷ 10 秒（向上取整；总时长是 0 时按 1 档算，别让分数变成 0 分）。 */
export function tiersOf(roundMs) {
  const total = Math.max(0, Number(roundMs) || 0);
  return Math.max(1, Math.ceil(total / SCORE_STEP_MS));
}

/**
 * 猜对用时（毫秒）：判定答对那一刻 − 这一题的开播时刻，夹在 [0, 总时长] 之间。
 *
 * 为什么要夹两头：
 *   · 下限 0 —— 开播那一刻之前提交的答案算出来是负数（单排换歌现在没有那 1 秒空档了，
 *     见 ADR-0037；但答得太早也不该给分）。
 *   · 上限 = 总时长 —— 超时（或者客户端时钟跑偏）报上来的用时不能超过一题的长度，
 *     否则会算出比首档还高的分。
 * 夹完以后：最快的一档拿满分，最慢的一档保底 1 分。
 */
export function elapsedOf(now, startAt, roundMs) {
  const span = Math.max(0, Number(roundMs) || 0);
  const raw = (Number(now) || 0) - (Number(startAt) || 0);
  if (!(raw > 0)) return 0;
  if (span > 0 && raw > span) return span;
  return raw;
}

/** 这一手猜对得几分：用时落在第几档就掉几档分，最少 1 分。 */
export function pointsFor(elapsedMs, roundMs) {
  const tiers = tiersOf(roundMs);
  const step = Math.floor(Math.max(0, Number(elapsedMs) || 0) / SCORE_STEP_MS);
  return Math.max(1, tiers - step);
}

/** 「现在猜对得几分」：现在这一刻答对能拿多少（房间级的值，快照里下发）。 */
export function nowPointsOf(now, startAt, roundMs) {
  return pointsFor(elapsedOf(now, startAt, roundMs), roundMs);
}

/** 分档表：每档的起止秒数与分数（页面画悬浮提示用）。 */
export function ladderOf(roundMs) {
  const tiers = tiersOf(roundMs);
  const out = [];
  for (let i = 0; i < tiers; i++) {
    out.push({
      from: i * (SCORE_STEP_MS / 1000),
      to: (i + 1) * (SCORE_STEP_MS / 1000),
      points: tiers - i
    });
  }
  return out;
}

/** 分档表写成一句话：「0–10 秒 6 分 · 10–20 秒 5 分 · …」。 */
export function ladderText(roundMs) {
  return ladderOf(roundMs)
    .map((x) => `${x.from}–${x.to} 秒 ${x.points} 分`)
    .join(' · ');
}
