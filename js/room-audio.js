// 房间这一首的音频预载（单排 solo.html / 组队 bid.html 共用一份）。
//
// 四条规矩（都是踩过的坑）：
//   ① 装不上要看得见：状态行给一句能看懂的话，不能静默卡在「正在加载中」；
//   ② 装不上还能再试：不能因为一次网络抖动就永远失败（隔一会儿自动重试，越试越疏）；
//   ③ 等不到能出声就不报「加载好」：宁可一直停在「正在加载中」，也不要提前报「加载好」
//      （报早了服务端就开播、计时器跟着跑，玩家却什么都听不到）。
//   ④ 重试有上界：同一首歌最多连续试 maxTries 次；越往后等「能出声」的耐心越短
//      （45s → 15s → 5s）。不然一次 45 秒的等待会把「重试间隔」淹没成事实上的单次等待：
//      永久坏音频的有效重试周期会变成 ~47 秒，而且请求数没有上界。
//
// 页面只管给这几样东西：怎么取音频（load）、这一首有多长（probe）、量出来了要做什么
// （onDuration）、真能出声了要做什么（onReady）、以及一份能重试时拿回来的最新状态（getState）。
export function createRoomAudio(opts) {
  const setStatus = opts.setStatus || (() => {});
  const waitCanPlay = opts.waitCanPlay || (() => Promise.resolve(true));
  const load = opts.load || (() => Promise.reject(new Error('没给取音频的活儿')));
  const probe = opts.probe || (() => 0);
  const onDuration = opts.onDuration || (() => {});
  const onReady = opts.onReady || (() => {});
  const getState = opts.getState || (() => null);
  const canPlayMs = Number(opts.canPlayMs) || 45000;   // 第 1 次尝试等「能出声」的上限
  const elOkMs = Number(opts.elOkMs) || 800;            // 先给 <audio> 这么长时间自己出声
  const retryGap = Number(opts.retryGap) || 2500;      // 失败后第一次重试隔多久
  const maxGap = Number(opts.maxGap) || 12000;        // 重试间隔的上限
  const maxTries = Math.max(1, Number(opts.maxTries) || 3);   // 同一首歌最多连续失败几次（到了就停，不再发请求）
  // 第 1/2/3 次尝试各等「能出声」多久：越往后越短，别让一次 45 秒的等待把重试间隔淹没。
  const waitBudgets = (Array.isArray(opts.waitBudgets) && opts.waitBudgets.length)
    ? opts.waitBudgets.map((n) => Number(n) || 0)
    : [canPlayMs, 15000, 5000];

  let curId = '';       // 正在装 / 装好了哪一首
  let failedId = '';    // 哪一首取失败了（这一首允许重试）
  let failedWhy = '';   // 失败的原因（给状态行看）
  let tries = 0;        // 这一首已经失败几次了（= 已经试了几次）
  let nextTryAt = 0;    // 下次重试的最早时刻
  let timer = 0;
  let inflight = '';    // 正在装的那一首（同一首不重复请求）
  let inflightP = null; // 那一首的预载过程（别人来问就等它）
  let dur = 0;          // 这一首的长度（秒）：从 <audio> 或字节里量出来的
  let durFor = '';      // 这份长度是哪一首歌的
  let exhaustedId = ''; // 这一首已经试够次数了：不再自动重试（请求数到此封顶）

  // 「取音频失败（HTTP 404）」这种消息自带原因 → 别再套一层「取歌失败：取音频失败（…）」
  function why(e) {
    const raw = String((e && e.message) || '').trim() || '未知原因';
    const m = raw.match(/^取(?:音频|歌)失败[（(]?(.*?)[）)]?$/);
    return (m && m[1]) ? m[1] : raw;
  }

  // 播放器里现在装着哪一首
  function currentId() { return curId; }
  // 这一首是不是已经装好了（装好了就别再请求一次；失败的那首不算）
  function isLoaded(id) { return !!id && curId === id && failedId !== id; }

  // 换歌了：把这一首的状态全清掉（包括挂着的重试）
  function reset() {
    curId = ''; failedId = ''; failedWhy = ''; tries = 0; nextTryAt = 0; dur = 0; durFor = '';
    inflight = ''; inflightP = null; exhaustedId = '';
    if (timer) { clearTimeout(timer); timer = 0; }
  }

  // 失败以后隔一会儿再试一次（别对着服务器连发）
  function schedule() {
    if (timer) clearTimeout(timer);
    const gap = Math.min(maxGap, retryGap * Math.max(1, tries));
    nextTryAt = Date.now() + gap;
    timer = setTimeout(() => {
      timer = 0;
      const s = getState();
      // 只重试同一首：换歌了就不关这一首的事（新歌有它自己的那一轮预载）
      if (s && s.songId && s.songId === failedId) preload(s).catch(() => {});
    }, gap);
  }

  // 第 attempt 次尝试（attempt 从 0 数）该等「能出声」多久
  function waitBudgetFor(attempt) {
    const i = Math.min(Math.max(0, attempt), waitBudgets.length - 1);
    return Math.max(elOkMs, waitBudgets[i] || canPlayMs);
  }

  // 把这一首的音频装进播放器（只装、不出声）。
  // 返回 true = 这一首已经装好（或本来就装好了）；false = 还没装上（失败 / 正在重试）。
  async function preload(s) {
    if (!s || !s.songId) return false;
    const id = s.songId;
    // **先看「同一首是不是正在装」**（再看重不重下）：curId 在装之前就置上了，
    // 所以正在装的时候 isLoaded(id) 也是 true —— 谁要是先查 isLoaded，
    // 就会拿到一个假的「装好了」，接着 playSegmentAt 在音频还没装进播放器时出手
    // ⇒ js/player.js 里那声就被丢了（换歌后第一段没声音就是这么来的）。
    if (inflight === id) return inflightP;         // 同一首正在装：等它，别重复请求
    if (isLoaded(id)) return true;                 // 装好了就别再请求一次
    if (failedId && failedId !== id) { failedId = ''; failedWhy = ''; tries = 0; exhaustedId = ''; }  // 换歌了：上一首的事一笔勾销
    if (exhaustedId === id) return false;          // 已经试够次数：这一首不再发请求（请求数封顶）
    if (failedId === id) {
      if (Date.now() < nextTryAt) return false;    // 刚失败过：等一会儿再试
      failedId = '';                                // 到点了：再试一次
    }
    curId = id;
    inflight = id;
    inflightP = run(s, id).finally(() => { if (inflight === id) { inflight = ''; inflightP = null; } });
    return inflightP;
  }

  // 真正干活的（装音频 → 量长度 → 等能出声 → 报「加载好」）
  async function run(s, id) {
    const attempt = tries;          // 0 = 第 1 次尝试；1 = 已经失败过一次、这轮是重试
    const budget = waitBudgetFor(attempt);
    try {
      if (curId !== id) return false;               // 已经换歌了：这一首的结果作废
      // 重试的这一轮先把话说清楚：现在是在**等这一首解码**，不是「已经在重试了但其实在干等」。
      // （第 1 次尝试不动状态行：那时候页面自己会写「正在取歌…」。）
      if (attempt > 0) {
        setStatus(`取歌失败：${failedWhy} — 正在重试（第 ${attempt + 1}/${maxTries} 次，正在等这一首解码）`, 'err');
      }
      await load(s);
      // 这一首有多长：量不出来（0）就不报给服务端（服务端挑起点要靠它）
      const known = Math.round(Number(await Promise.resolve(probe(s)).catch(() => 0)) || 0);
      dur = known; durFor = id;
      if (known > 0) await onDuration(known, s);
      if (curId !== id) return false;               // 已经换歌了：这一首的结果作废
      // 「加载好」的判据：这一份字节真的能出声。
      //   ① <audio> 自己能出声（readyState >= 2）—— 正常路径，几十毫秒就好；
      //   ② 字节能解出正时长 —— 页面切到后台时浏览器会挂起媒体加载（<audio> 的
      //      readyState 一直是 0），这时候「字节能不能解码」才是准的：好歌解得出来，
      //      坏音频（HTTP 200 的垃圾字节）解不出来。
      // 两条都不行还没完：再按这次尝试的耐心（budget）等一次 <audio>，免得把「刚换歌、
      // 还在加载」误判成坏歌 —— 到点还不行，这一首就不算「加载好」（服务端也就不会提前开播）。
      // budget 越往后越短（第 1 次 45s、之后 15s / 5s）：免得永久坏音频的一次重试
      // 又是一整轮 45 秒，把「重试间隔」淹没成事实上的单次等待。
      const elOk = await waitCanPlay(Math.min(elOkMs, budget));
      const bytesOk = elOk ? true : (durFor === id && dur > 0);
      const rest = Math.max(0, budget - elOkMs);
      const ok = elOk || bytesOk || (rest > 0 ? await waitCanPlay(rest) : false);
      if (!ok) throw new Error(`这一首一直解不开（等了 ${Math.round(budget / 1000)} 秒还没能出声）`);
      if (curId !== id) return false;
      failedId = ''; failedWhy = ''; tries = 0; exhaustedId = '';
      await onReady(s);
      return true;
    } catch (e) {
      if (curId !== id) return false;               // 已经换歌了：别把新歌的状态搅乱
      failedId = id;
      failedWhy = why(e);
      tries += 1;
      if (tries >= maxTries) {
        // 试够了：不再自动重试（这一首的请求数到此封顶），给一句终态文案。
        exhaustedId = id;
        setStatus(`取歌失败：${failedWhy} — 已试 ${tries} 次，不再自动重试`, 'err');
        return false;
      }
      setStatus(`取歌失败：${failedWhy} — 正在重试（第 ${tries}/${maxTries} 次）`, 'err');
      schedule();
      return false;
    }
  }

  return {
    preload, reset, currentId, isLoaded,
    get failedWhy() { return failedWhy; },
    get tries() { return tries; },
    get exhausted() { return !!exhaustedId; },
  };
}
