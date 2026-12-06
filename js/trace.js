// 排查用的埋点：把「这一轮从揭底到出声之间，每个 await 各自等了多久」摊成一条时间线。
//
// 为什么需要它：网络层的请求都很快、服务端的日志也干净时，剩下的卡点只能在
// 「播放器这一侧的 await」上（装进播放器 → 等元数据 → 定位 → play）。
// 光看抓包看不出「谁在等谁」——这一份埋点就是给这件事用的。
//
// 怎么用：
//   · 每条都进了 `globalThis.__gtsTrace`（环形缓冲，最近 800 条）⇒ 任何时候都能在
//     控制台里 `copy(__gtsTrace.join('\n'))` 拿走，不必事先开开关。
//   · 同时也打控制台（默认开）：排查时直接看控制台那几行 `[trace …]`。
//     想安静就 URL 带 `?trace=0`（或控制台里 `__GTS_TRACE__ = false`）。

const MAX_LINES = 800;

let cachedOn = null;   // null = 还没判过；true/false = 判过了

// 埋点开没开：**默认开着**（打控制台），排查时直接看控制台那几行 [trace]。
// 想安静就 URL 带 ?trace=0（或在控制台里先执行 __GTS_TRACE__ = false）。
// 每一行同时进 globalThis.__gtsTrace（环形缓冲）⇒ 任何时候都能 copy(__gtsTrace.join('\n')) 拿走。
export function traceOn() {
  if (cachedOn !== null) return cachedOn;
  try {
    const q = (globalThis.location && globalThis.location.search) || '';
    if (globalThis.__GTS_TRACE__ === false) cachedOn = false;
    else if (globalThis.__GTS_TRACE__ === true) cachedOn = true;
    else if (/[?&](trace|gts-trace)=0(&|$)/.test(q)) cachedOn = false;
    else cachedOn = true;
  } catch {
    cachedOn = true;
  }
  return cachedOn;
}

// 一行埋点：tag 是短标签，data 是补充信息（对象）。
export function trace(tag, data) {
  const at = Date.now();
  const line = `[trace ${new Date(at).toISOString().slice(11, 23)}] ${tag}${data === undefined ? '' : ' ' + stringify(data)}`;
  try {
    const arr = (globalThis.__gtsTrace = globalThis.__gtsTrace || []);
    arr.push(line);
    while (arr.length > MAX_LINES) arr.shift();
  } catch { /* 浏览器外没有全局对象 ⇒ 忽略 */ }
  if (traceOn()) {
    try { console.info(line); } catch { /* ignore */ }
  }
  return line;
}

// 把 data 摊成一行短文本：对象走 JSON，字符串直接用，长了截断。
function stringify(data) {
  if (data === null || data === undefined) return '';
  if (typeof data === 'string') return data.length > 200 ? data.slice(0, 200) + '…' : data;
  try {
    const s = JSON.stringify(data);
    return s && s.length > 240 ? s.slice(0, 240) + '…' : String(s);
  } catch {
    return String(data);
  }
}
