// 唱机播放器：取歌、播放片段、时间轴、起始时间/时长输入、副歌检测、系统媒体控制。
// 单机模式（index.html）、单排模式（solo.html）、拍卖模式（bid.html）共用这一份。
import { clamp, fmtTime, decadeOf, lsGet, lsSet, once } from './util.js';
// 排查埋点：把「装进播放器 → 等元数据 → 定位 → 出声」这条链上的每一次等待摊成时间线。
// 默认就打控制台（每行带 [trace] 前缀），想安静就 URL 带 ?trace=0。详见 js/trace.js。
import { trace } from './trace.js';
import { CHORUS_LEN, CHORUS_V, CLIP_MAX_SEC, chorusFromPcm } from './chorus-core.js';
// 播放键的提示文字随状态走（播放 / 暂停 / 继续）⇒ 用提示模块那一份 setTip 改文案，
// 不自己另写一套（js/tips.mjs 顶层零副作用，import 它不会多出任何副作用）。
import { setTip } from './tips.mjs';
// 副歌常量与副歌起点算法都搬到 js/chorus-core.js 了（阶段 8 · S8-1）：服务端切片
// （server/clip.mjs，阶段 8 · S8-2）要算同一段副歌，两边必须共用一份口径。
// 下面这行照旧把 CHORUS_LEN 转出去 —— 既有 import 面不许因为这次搬家失效。
// 算法本体在 js/chorus-core.js 的 chorusFromPcm(pcm, rate)。
export { CHORUS_LEN };

// 埋点里用的短地址：片段 URL 很长，整条写进时间线会把别的行淹掉
// ⇒ 只留「是 blob 还是 URL + 歌号 + 窗口」。
function shortUrl(u) {
  const s = String(u || '');
  if (!s) return '';
  if (s.length <= 90) return s;
  const song = /[?&]song=([^&]+)/.exec(s);
  const t = /[?&]t=([^&]+)/.exec(s);
  const d = /[?&]d=([^&]+)/.exec(s);
  const info = /[?&]info=1/.test(s);
  const kind = s.startsWith('blob:') ? 'blob' : 'url';
  return `${kind}${song ? ' song=' + song[1] : ''}${info ? ' info=1' : ''}${t ? ' t=' + t[1] : ''}${d ? ' d=' + d[1] : ''}`;
}

// 「一段最长多少秒」（CLIP_MAX_SEC）的**唯一真相在 js/chorus-core.js:20**（阶段 8 · S8-5b）：
// 客户端这里直接 import，**不再自己抄一份 46**（服务端 server/clip.mjs:23 也 import 本文件的
// CHORUS_LEN / CHORUS_V，只有 CLIP_MAX_SEC 在那边留了一份独立副本 —— 服务端会把它夹到 [1, 46]：
// d = Math.min(46, Math.max(1, Math.round(d)))）。
// 客户端只拿它算「这一段要取多长」，别处不许再写死 46。

// 唱针的摆动范围：黑胶带只剩 15%，针尖在「离盘边一点」到「贴着封面边缘」之间走完
  // 唱针：没在放歌时抬在最外圈（ARM_REST），一开播就落到盘面上，随时间往里走（ARM_START → ARM_END）
  // 曲库里的歌 0:00 时落在黑胶带上（离外沿留一点），放到最后停在封面外沿；数值按当前唱臂路径量出来的（7°≈r139、8°≈r136）
  export const ARM_START = 10.1, ARM_END = 20.9, ARM_REST = 6.7;
export const BASE_TITLE = '歌er特熟';
export const DEFAULT_ART = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">' +
  '<rect width="512" height="512" fill="#1b1714"/>' +
  '<circle cx="256" cy="256" r="238" fill="#0d0b0a"/>' +
  '<circle cx="256" cy="256" r="170" fill="#16120f"/>' +
  '<circle cx="256" cy="256" r="96" fill="#2a211a"/>' +
  '<circle cx="256" cy="256" r="13" fill="#0d0b0a"/>' +
  '<text x="256" y="272" font-family="sans-serif" font-size="46" fill="#8d8477" text-anchor="middle">&#9834;</text>' +
  '</svg>'
);

// 起始时间输入框：点一下进编辑（显示 4 位数字、全选），回车或点外面确认，
// 确认后展示成 01:23，再点一下继续编辑。不足 4 位前面补 0，超出上限自动夹回。
// 单机模式页的起始时间、房间版的「选起点」用的是同一套逻辑。
export function attachStartInput(input, opts) {
  const typing = { on: false };
  const curSec = () => Math.max(0, Math.floor(opts.get ? opts.get() : 0));
  const capSec = () => Math.max(0, Math.floor(opts.cap ? opts.cap() : 3599));
  const fmt = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  const show = () => {
    if (typing.on) return;                       // 正在手打，不打断
    input.value = fmt(curSec());
    input.classList.remove('editing');
  };
  const beginEdit = () => {
    if (input.classList.contains('editing')) return;
    input.classList.add('editing');
    typing.on = false;
    input.value = fmt(curSec()).replace(':', '');  // 4 位数字，比如 0123
    input.select();
  };
  const confirm = () => {
    if (!input.classList.contains('editing')) return;
    const digits = input.value.replace(/\D/g, '').slice(-4).padStart(4, '0');
    let sec = Math.floor(digits / 100) * 60 + (digits % 100);
    const cap = capSec();
    if (sec > cap) sec = cap;                   // 超出上限夹回（比如歌只有 12 秒）
    typing.on = false;
    if (opts.set) opts.set(sec);
    input.classList.remove('editing');
    input.value = fmt(sec);
  };
  input.addEventListener('focus', beginEdit);
  input.addEventListener('click', () => {
    if (!input.classList.contains('editing')) { beginEdit(); return; }
    if (!typing.on) input.select();             // 刚进编辑态，浏览器可能把光标放到点击处 → 重新全选
  });
  input.addEventListener('input', () => {
    typing.on = true;
    const digits = input.value.replace(/\D/g, '').slice(-4);
    if (input.value !== digits) input.value = digits;
  });
  input.addEventListener('blur', confirm);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); confirm(); input.blur(); }
  });
  return { show, beginEdit, confirm, isTyping: () => typing.on };
}

// 状态行的小规矩（单机页用）：
//   ① 「取歌失败：… — 点『下一首』重试」这类失败提示，别被随后的「正在取歌…」盖掉
//      —— 失败提示只闪一下等于没说，用户得能看清哪儿坏了；
//   ② 提示里说了「点『下一首』重试」→ 那颗按钮就得是能点的（不然用户点不动）。
export function createStatusLine(els) {
  return function setStatus(t, warn) {
    const text = String(t == null ? '' : t);
    if (/取歌失败/.test(els.status.textContent || '') && /^正在/.test(text)) {
      if (els.next) els.next.disabled = false;
      return;
    }
    els.status.textContent = t;
    els.status.classList.toggle('warn', !!warn);
    if (/取歌失败/.test(text) && els.next) els.next.disabled = false;
  };
}

export function createPlayer(opts) {
  const els = opts.els;
  const audio = opts.audio;
  const dav = opts.dav;                 // WebDAV 客户端
  const getJamendo = opts.getJamendo;   // async () => song
  const rawSetStatus = opts.setStatus || (() => {});
  // 自己记一份「状态行现在是什么」：失败提示要留得住（别被随后的「正在取歌…」盖掉）
  let lastStatus = '';
  const setStatus = (t, warn) => { lastStatus = String(t == null ? '' : t); rawSetStatus(t, warn); };
  // 取歌失败时的统一说法：说清楚 + 给出下一步（用户看得见才知道要干什么）
  const failNote = (why) => `取歌失败：${why} — 点「下一首」重试`;
  const getSource = opts.getSource || (() => 'webdav');
  const onSongChanged = opts.onSongChanged || (() => {});
  const onBeforeLoad = opts.onBeforeLoad || (() => {});

  const p = {
    song: null,
    seg: null,
    stopTimer: null,
    stopTicker: null,
    nextStartTimer: null,  // 「到点再播」的句柄：每次 playSegment 一份（见 pendingStarts）
    segSeq: 0,             // playSegment 的序号：每段一个，用来认「我已经被新的一段顶掉了」
    playGate: null,        // 页面递进来的闸门：返回 false 时播放器不许自己出声（副歌里的暂停）
    loading: false,
    busy: false,
    startN: 0,             // 起点（秒）
    tlHeadOverride: null,  // 拖动时间轴时，播放指示条先跟指针（null = 跟音频真实位置）
    audioRetried: false,   // 音频报错时重建会话重试，只试一次
    tlSeekTarget: null,    // 正在 seek 到的位置（seek 完成前，指示条不能被 timeupdate 拉回旧位置）
    playHistory: [],       // 播过的歌（按顺序），「上一首」从这里回退
    artObjectUrl: null,    // 锁屏封面那个 blob 的地址（换歌时撤销）
    coverUrl: '',          // 唱机中心现在要显示的封面地址（去重靠它：同一张只请求一次）
    modes: null,           // 猜歌模式（js/guess.js 注入）
    source: 'webdav',
    tlDragging: false,
    durBeforeShuffle: null,
    chorusPrevDur: null,   // 点「播放副歌」之前的播放时长（换歌时还原回去）
    lastStop: null,        // 上一次「这一段放完」的记录：{ start, len, note, again }
    pendingRun: null,      // 取歌 / 刮削窗口里点下的换歌意图：窗口一结束补跑一次（连点只留最后一次）
    pendingTimer: null,    // 等窗口结束的轮询（刮削结束没有回调可挂，排队期间才存在）
    clip: null,           // 片段模式：这一份音频覆盖歌里的 [t, t+d)（整首模式 = null）
    mediaBase: 0,         // <audio> 里的 0 秒 = 歌里的第几秒（整首模式 = 0）
    mediaSpan: 0,         // 这一份音频覆盖多少秒（0 = 整首）
    paused: false,        // 用户按了暂停：这一段还在，只是没出声（继续＝从原处接着放）
    segStatus: '',        // 播放时写过的状态行文案（暂停后继续要把它写回去）
  };

  /* ================= 取歌 ================= */
  // 「下一首」在取歌 / 刮削窗口里被点下时不丢：槽里只留一位（最后一首赢），窗口结束补跑一次。
  function queuePending(wantRel) {
    p.pendingRun = () => loadSong(wantRel);
    setStatus(dav && dav.scraping ? '已排队：曲库正在刮削，刮完自动换' : '已排队：正在取歌，取完自动换');
    if (p.pendingTimer) return;
    // 刮削结束没有回调可挂 → 排队期间轻量轮询（只在这段窗口里存在，补跑时清掉）
    p.pendingTimer = setInterval(flushPending, 400);
  }
  function flushPending() {
    if (!p.pendingRun) return;
    if (p.loading || (dav && dav.scraping)) return;   // 窗口还没结束：槽留着，下一拍再试
    const run = p.pendingRun;
    p.pendingRun = null;
    if (p.pendingTimer) { clearInterval(p.pendingTimer); p.pendingTimer = null; }
    run();
  }
  async function loadSong(wantRel) {
    if (p.loading || (dav && dav.scraping)) {
      // 早退不再静默（BL-18）：把这次换歌意图记进槽里，窗口结束由 flushPending() 补跑
      queuePending(wantRel);
      return;
    }
    p.loading = true;
    p.audioRetried = false;
    stopPlayback();
    els.next.disabled = true;
    els.prev.disabled = true;
    els.play.disabled = true;
    setStatus('正在取歌…');
    onBeforeLoad();
    try {
      let got = null, err = null;
      if (getSource() === 'webdav') {
        for (let i = 0; i < 2 && !got; i++) {
          try { got = await dav.song(wantRel); } catch (e) { err = e; }
        }
      } else {
        const cid = (lsGet('guess-the-song.jamendo-client-id') || '').trim();
        if (!cid) throw new Error('还没配置音源：在「⚙ 音源设置」里填 Jamendo Client ID，或填 WebDAV 曲库地址（放自己的音乐文件夹）');
        for (let i = 0; i < 2 && !got; i++) {
          try { got = await getJamendo(cid); } catch (e) { err = e; }
        }
      }
      if (!got) throw err || new Error('取歌失败');

      p.song = got;
      if (p.song.rel) {
        if (p.playHistory[p.playHistory.length - 1] !== p.song.rel) p.playHistory.push(p.song.rel);
        if (p.playHistory.length > 40) p.playHistory.shift();
      }
      els.title.textContent = p.song.title;
      els.artist.textContent = p.song.artist || '—';
      els.album.textContent = p.song.album
        ? `${p.song.album}${p.song.year ? ' · ' + p.song.year : ''}`
        : (p.song.year ? String(p.song.year) : '');
      els.era.textContent = p.song.year ? decadeOf(p.song.year) : '年代未知';
      // 报错那颗（ADR-0022）：有曲库位置才能报（Jamendo 那边的歌不在自己的曲库里）
      if (els.btnCorrection) els.btnCorrection.hidden = !p.song.rel;
      setDurBadge();
      if (p.modes && p.modes.guessModeOn) p.modes.setHideInfo(true);   // 猜歌模式：每次换歌都自动把歌曲信息藏起来
      updateDocTitle();
      if (p.artObjectUrl) { URL.revokeObjectURL(p.artObjectUrl); p.artObjectUrl = null; }
      setCover(p.song.art || '');   // 没有封面就只留唱片的标签底色
      setArmRest();               // 换歌：唱针回到最外圈，开播再落到盘面上
      resetPlatter();             // 换歌：唱片角从此前的角度回到 0°
      updateMediaSession();

      const ready = once(audio, 'loadedmetadata').catch(() => {});
      audio.src = p.song.src;
      audio.load();
      // 音频读不出来（NAS 上文件没了 / 404）→ 说清楚，别让状态行空着
      let mediaError = '';
      // 服务重启过 → 会话 id 失效，音频会直接报错：重建会话再试一次
      audio.onerror = async () => {
        mediaError = mediaError || '音频读取失败（文件可能已经不在了）';
        // 重建会话也救不回来 → 状态行留一句能看懂的话（用户只看到转圈不知道出了啥事）
        if (!p.song || !p.song.rel || p.audioRetried) {
          setStatus(failNote(mediaError), true);
          return;
        }
        p.audioRetried = true;
        try {
          await dav.dropSession();
          await dav.session();
          audio.src = dav.src(p.song.rel);
          audio.load();
          // 重建之后能出声 → 刚才那次报错就不算数了（失败提示撤掉）
          audio.addEventListener('loadedmetadata', () => {
            mediaError = '';
            if (/^取歌失败/.test(lastStatus)) setStatus('');
          }, { once: true });
        } catch {
          setStatus(failNote(mediaError), true);
        }
      };
      await Promise.race([ready, new Promise((r) => setTimeout(r, 20000))]);
      if (isFinite(audio.duration) && audio.duration > 0) {
        p.song.playable = audio.duration;
        if (!p.song.total) p.song.total = audio.duration;
        setDurBadge();
      }

      restorePreChorusDuration();            // 上一首点过「播放副歌」：把时长还原成点之前的值
      resetStart();
      p.tlHeadOverride = null;               // 新歌从头开始，指示条回到区间开头（否则会留着上一首的位置）
      p.tlSeekTarget = null;
      if (p.modes && p.modes.guessModeOn && p.modes.randStartOn) p.modes.applyRandomStart();
      els.play.disabled = p.busy;
      els.next.disabled = p.busy;
      els.prev.disabled = p.busy || p.playHistory.length < 2;
      els.chorus.disabled = p.busy || (p.modes && p.modes.shuffleOn);
      renderTimeline();
      onSongChanged(p.song);
      // 取歌的同时把副歌算好（后台跑，失败就算了）：点「播放副歌」时直接开播
      prefetchChorus(p.song);
      // 音频读不出来就别装作「好了」：状态行留一句能看懂的话（能重试的那种）
      // 曲库里那份 json 读不到也是：这时候屏幕上可能是「上次看到的值」，得说清楚（ADR-0022）
      const readErr = p.song && p.song.readError;
      setStatus(mediaError ? failNote(mediaError) : (readErr ? `⚠️ ${readErr}（曲库暂时读不到，显示的是上次看到的歌名）` : ''));
    } catch (e) {
      p.song = null;
      updateDocTitle();
      els.play.disabled = true;
      els.next.disabled = p.busy;
      els.prev.disabled = p.busy || p.playHistory.length < 2;
      els.chorus.disabled = true;
      const hint = location.protocol === 'file:'
        ? '（file:// 下浏览器会拦跨域请求，请用 node serve.mjs 打开）'
        : '';
      setStatus(`取歌失败：${e.message}${hint} — 点「下一首」重试`, true);
    } finally {
      p.loading = false;
      flushPending();   // 取歌期间排队的换歌意图：此刻 p.loading 已落回 false，补跑一次
    }
  }

  // 只把当前这首歌的「歌名 / 歌手 / 年代 / 专辑」重新读一遍 ——
  // 主人刚在纠错列表里改过值时用（ADR-0022）：改好的值就在曲库那份 json 里，
  // 不动音频、不换歌，只把屏幕上的信息换成新的。读不出来就当没发生。
  async function refreshMeta() {
    if (!dav || getSource() !== 'webdav') return false;
    if (!p.song || !p.song.rel) return false;
    try {
      const m = await dav.songMeta(p.song.rel, false);
      if (!m || !m.title) return false;
      p.song.title = m.title;
      p.song.artist = m.artist || '';
      p.song.album = m.album || '';
      p.song.year = m.year || null;
      els.title.textContent = p.song.title;
      els.artist.textContent = p.song.artist || '—';
      els.album.textContent = p.song.album
        ? `${p.song.album}${p.song.year ? ' · ' + p.song.year : ''}`
        : (p.song.year ? String(p.song.year) : '');
      els.era.textContent = p.song.year ? decadeOf(p.song.year) : '年代未知';
      updateDocTitle();
      return true;
    } catch {
      return false;
    }
  }

  // 唱机中心的封面：播放器独占（页面不直接写 els.art）。
  // 同一张封面只请求一次 —— 地址没变就什么都不做；换地址才设 src（每次设 src 浏览器都要重新取这张图）。
  // 图还在路上时中心保持「哑光黑」（跟猜歌时一样），图到了才翻成有封面的样子：
  // 早一步翻样式，看到的就是「看着有封面、其实中心空着」。
  function setCover(url) {
    const label = els.art.parentElement;
    const want = url || '';
    if (!want) {                                   // 没有封面：中心只留哑光黑
      p.coverUrl = '';
      els.art.removeAttribute('src');
      els.art.classList.remove('shown');
      els.art.classList.add('no-cover');
      if (label) label.classList.add('no-cover');
      return;
    }
    if (want === p.coverUrl) return;               // 同一张：不重发请求（揭底与副歌装歌会各叫一次）
    p.coverUrl = want;
    els.art.classList.remove('shown');             // 图还没到：先藏着，中心保持哑光黑
    els.art.classList.add('no-cover');
    if (label) label.classList.add('no-cover');
    els.art.src = want;                            // 这一张图只在这里被请求
    els.art.onload = () => {
      if (p.coverUrl !== want) return;             // 已经换成别的封面了：这一张的 load 不算数
      els.art.classList.add('shown');
      els.art.classList.remove('no-cover');
      if (label) label.classList.remove('no-cover');
    };
    els.art.onerror = () => {                      // 取不到：还是哑光黑，不留半个空封面
      if (p.coverUrl !== want) return;
      els.art.classList.remove('shown');
      els.art.classList.add('no-cover');
      if (label) label.classList.add('no-cover');
    };
  }

  /* ================= 外部给歌（组队页用：歌、封面都来自房间） ================= */
  // 一次下载两处用：{whole:true} 时先把整首歌拉成 bytes，播放走 blob URL，
  // 算副歌起点直接解码这份 bytes —— 同一首歌不再从曲库下第二遍。
  // 分析完就把 bytes 删掉（blob 自己还抱着自己要用的那份），下一首再清 blob。
  const wholeCache = new Map();   // fetchSrc → ArrayBuffer（已经取完的）
  const chorusJobs = new Map();    // 副歌 key → Promise（同一首只算一次：换歌时点两下不会排两趟解码）
  const wholeTypes = new Map();   // fetchSrc → 这次取回来的 Content-Type（建 blob 时用）
  const inflight = new Map();     // fetchSrc → Promise<{buf,type}>（正在取的：同一首绝不并发要两遍）
  let lastBlobUrl = '';
  // 同一份字节只建一个 blob URL：预取里量过时长 / 换段重设同一个 src 时都复用它，
  // 不然每设一次就是一个新的 blob:，看起来像「同一首请求了两遍」。
  const blobUrls = new Map();   // fetchSrc → blob URL
  // 片段字节（ADR-0003）：预取到手的片段，片段 URL → ArrayBuffer。
  // 装片段时直接用这份字节建 blob —— 不用它的话，浏览器要把同一个地址再请求一次、
  // 再等一遍 metadata/canplay，换段起播就等于把网络延迟算进去了（实测能差两秒）。
  const clipBytes = new Map();   // 片段 URL → ArrayBuffer
  const CLIP_BYTES_MAX = 8;      // 留几份：一首歌最多 3 段 + 副歌，8 份足够（每份几十 KB）
  // keep 既可以是 fetchSrc（键）也可以是 blob URL：换歌时要留下「这一首正在用的那个」
  function releaseBlob(keep = '') {
    for (const [k, u] of blobUrls) {
      if (k === keep || u === keep) continue;
      try { URL.revokeObjectURL(u); } catch { /* ignore */ }
      blobUrls.delete(k);
    }
    if (lastBlobUrl && lastBlobUrl !== keep) lastBlobUrl = '';
  }
  function blobFor(url, bytes, type) {
    const had = blobUrls.get(url);
    if (had) { lastBlobUrl = had; return had; }
    const made = URL.createObjectURL(new Blob([bytes], { type: type || 'audio/mpeg' }));
    blobUrls.set(url, made);
    lastBlobUrl = made;
    return made;
  }
  async function loadWhole(song) {
    const url = song.fetchSrc || song.src;
    // 倒计时里正在预取（prefetchSong）：等它那一份，绝不再发第二个请求 ——
    // 这就是「倒计时数完了音频还没下完」时最容易重复回源的地方
    const pending = inflight.get(url);
    if (!wholeCache.has(url) && pending) {
      try {
        const got = await pending;
        wholeCache.set(url, got.buf);
        wholeTypes.set(url, got.type);
      } catch { /* 预取失败就走下面那次正常的取法 */ }
    }
    // 倒计时里已经预取过（prefetchSong）：字节就在手边，不用再等网络
    const cached = wholeCache.get(url);
    if (cached) {
      song.fetchSrc = url;
      const type = wholeTypes.get(url) || 'audio/mpeg';
      releaseBlob(url);
      song.src = blobFor(url, cached, type);
      return song;
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`取音频失败（HTTP ${res.status}）`);
    const buf = await res.arrayBuffer();
    wholeCache.set(url, buf);
    song.fetchSrc = url;
    const type = res.headers.get('content-type') || 'audio/mpeg';
    releaseBlob(url);
    song.src = blobFor(url, buf, type);
    return song;
  }

  /* ================= 片段模式（`js/room-page/SPEC.md` 的「播放器接口」一节 P1/P2/P3） ================= */
  // 片段模式：<audio> 里放的不是整首，而是歌里的某一段（t 起、d 长）。
  // 于是有两个时间：audio.currentTime（段内时间）和 songPos()（歌内时间）。
  // 「现在播到歌里第几秒」全仓只认 songPos() 这一个换算点，别处不许自己拿 currentTime 当歌内位置。
  // 片段 URL：整首地址后面挂 &t=&d=（服务端按歌内起点切一段；参数口径与服务端一致）。
  function clipSrcFor(base, t, d) {
    const b = String(base || '');
    if (!b) return '';
    const ti = Math.max(0, Math.round(Number(t) || 0));
    const di = Math.min(CLIP_MAX_SEC, Math.max(1, Math.round(Number(d) || 1)));
    return `${b}${b.includes('?') ? '&' : '?'}t=${ti}&d=${di}`;
  }
  // 从带片段参数的地址里还原整首地址（我们自己拼的 t/d 一定在最后面）
  function stripClipParams(src) {
    const s = String(src || '');
    const m = s.match(/^(.*?)[?&]t=\d+(?:&d=\d+)?$/);
    return m ? m[1] : s;
  }
  // 播放头在歌里的位置（秒）—— 全仓唯一的换算点
  function songPos() {
    const t = audio.currentTime;
    if (!isFinite(t)) return p.mediaBase;
    return p.mediaBase + t;
  }
  // 歌内位置 → <audio> 里的位置（片段模式下要减掉这一段自己的起点）
  function mediaTime(abs) {
    const a = Number(abs) || 0;
    if (!p.mediaSpan) return Math.max(0, a);
    return Math.max(0, a - p.mediaBase);
  }
  // 歌里的某一秒是不是已经在手头这份音频里
  function inMedia(abs, pad = 0) {
    if (!p.mediaSpan) return true;              // 整首：整首歌都在
    const a = Number(abs) || 0;
    return a >= p.mediaBase - pad && a <= p.mediaBase + p.mediaSpan + pad;
  }
  // 这首歌能播到第几秒（片段模式：长度认服务端给的 total，不认这一段的长；total 拿不到 ⇒ 不设上界（0）：拿「这一段的长」当整首的上界是假界 —— 问不到时手上那段只有 1 秒 ⇒ `playSegment` 以为已经唱完，不播也不取段）
  function availEnd() {
    if (p.mediaSpan) return (p.song && p.song.total) || 0;
    return (p.song && (p.song.playable || p.song.total)) || 0;
  }
  // 取一段：<audio> 直接指这一段的 URL（不 fetch、不建 blob —— `js/room-page/SPEC.md` 的「播放器接口」一节 P1）
  async function loadClipWindow(abs, needSec) {
    const base = (p.song && (p.song.fetchSrc || p.song.src)) || '';
    if (!base) return false;
    const t = Math.max(0, Math.round(Number(abs) || 0));
    const d = Math.min(CLIP_MAX_SEC, Math.max(1, Math.round(Number(needSec) || 1)));
    const ready = once(audio, 'loadedmetadata').catch(() => {});
    // 这一步是「出声前最后一次可能回源的地方」：元素直接指片段 URL，等它的元数据。
    const t0 = Date.now();
    trace('player.loadClipWindow 开始', { t, d, base: shortUrl(base) });
    try { audio.src = clipSrcFor(base, t, d); audio.load(); } catch { return false; }
    await Promise.race([ready, new Promise((r) => setTimeout(r, 10000))]);
    trace('player.loadClipWindow 元数据就绪', { t, d, ms: Date.now() - t0, readyState: audio.readyState });
    if (audio.readyState < 1) return false;
    p.clip = { t, d };
    p.mediaBase = t;
    p.mediaSpan = d;
    audio.setAttribute('data-clip-base', String(t));    // 片段模式的标记（整首模式这个属性必须缺席）
    return true;
  }
  // 回落整首：片段切不出来时走这条路（只回落这一次）
  async function loadWholeMedia() {
    const base = (p.song && (p.song.fetchSrc || p.song.src)) || '';
    if (!base) return false;
    const ready = once(audio, 'loadedmetadata').catch(() => {});
    try { audio.src = base; audio.load(); } catch { return false; }
    await Promise.race([ready, new Promise((r) => setTimeout(r, 10000))]);
    p.clip = null;
    p.mediaBase = 0;
    p.mediaSpan = 0;
    audio.removeAttribute('data-clip-base');
    return true;
  }

  async function setExternalSong(song, opts = {}) {
    if (!song) return null;
    const traceT0 = Date.now();
    trace('player.setExternalSong 开始', { src: shortUrl(song.src), clip: opts.clip || null, whole: !!opts.whole });
    // 倒计时里预取过整首（prefetchSong 塞进 wholeCache）就直接用这份字节，
    // 否则播放器会再按 Range 把它流式下载一遍 —— 一首歌两次回源就是这么来的。
    // 先把上一首停掉、再把它从上一首的 blob 上摘下来：loadWhole() 之后会撤销上一首的
    // blob URL，而 <audio> 这时要是还指着它，浏览器会再请求一次那个地址 →
    // 控制台里就是 GET blob:… net::ERR_FILE_NOT_FOUND 和「音频加载失败」
    stopPlayback();
    try { audio.removeAttribute('src'); audio.load(); } catch { /* 老浏览器忽略 */ }
    // 片段模式（`js/room-page/SPEC.md` 的「播放器接口」一节 P1）：audio.src 直接指片段 URL —— 不整首下载、不建 blob
    const clip = opts.clip && typeof opts.clip === 'object'
      ? {
        t: Math.max(0, Math.round(Number(opts.clip.t) || 0)),
        d: Math.min(CLIP_MAX_SEC, Math.max(1, Math.round(Number(opts.clip.d) || 1))),
      }
      : null;
    if (clip) {
      p.clip = clip;
      p.mediaBase = clip.t;
      p.mediaSpan = clip.d;
      song.fetchSrc = song.fetchSrc || stripClipParams(song.src);   // 整首地址：切不出来时回落用
      // 已经预取到手的片段字节：直接建 blob 装进播放器（ADR-0003）。
      // P1「audio.src 直接指片段 URL」在这条上有例外：那份字节已经完整在手里，
      // 再让浏览器按同一个地址回源一次，起播就等于把网络延迟算进去。
      const bytes = clipBytes.get(song.src);
      if (bytes && bytes.byteLength) song.src = blobFor(song.src, bytes, 'audio/mpeg');
      audio.setAttribute('data-clip-base', String(clip.t));          // 片段模式的标记（整首模式必须没有这个属性）
    } else {
      p.clip = null;
      p.mediaBase = 0;
      p.mediaSpan = 0;
      audio.removeAttribute('data-clip-base');                        // 整首模式：属性必须缺席（不是空串）
      if (opts.whole || inflight.has(song.src) || wholeCache.has(song.src) || wholeCache.has(song.fetchSrc || '')) {
        p.loading = true;
        try { await loadWhole(song); } catch (e) { p.loading = false; throw e; }
      } else {
        song.fetchSrc = song.fetchSrc || song.src;
      }
    }
    p.loading = true;
    p.song = song;
    // 只留这一首（和刚装进来的这一首）的字节，别把几十首攒着
    for (const k of [...wholeCache.keys()]) if (k !== (song.fetchSrc || song.src)) wholeCache.delete(k);
    els.title.textContent = song.title || '—';
    els.artist.textContent = song.artist || '—';
    els.album.textContent = song.album
      ? `${song.album}${song.year ? ' · ' + song.year : ''}`
      : (song.year ? String(song.year) : '');
    els.era.textContent = song.year ? decadeOf(song.year) : '年代未知';
    // 报错那颗（ADR-0022）：有曲库位置才能报
    if (els.btnCorrection) els.btnCorrection.hidden = !song.rel;
    setDurBadge();
    if (p.artObjectUrl) { URL.revokeObjectURL(p.artObjectUrl); p.artObjectUrl = null; }
    setCover(song.art || '');
    setArmRest();
    resetPlatter();
    updateMediaSession();
    // 只清别人的 blob：这一首要用的那个（song.src 现在就指着它）必须留着。
    // 片段也可能是 blob（预取到手的片段字节，ADR-0003）⇒ 那种情况留 src 这个。
    if (!opts.whole) releaseBlob(song.src.startsWith('blob:') ? song.src : (blobUrls.get(song.fetchSrc || '') || ''));
    const ready = once(audio, 'loadedmetadata');
    let mediaErr = null;
    const readySafe = ready.catch((e) => { mediaErr = e; });   // 换歌时旧的 blob 被撤销会在这里 reject
    audio.src = song.src;
    audio.load();
    // 这个 10 秒的兜底只管「等不等得到元数据」：等到了就别让它继续挂着
    // （页面里无所谓，测试里会拖住进程，白等十秒）。
    let waitTimer = null;
    await Promise.race([readySafe, new Promise((r) => { waitTimer = setTimeout(r, 10000); })]);
    clearTimeout(waitTimer);
    // 这一等就是「装进播放器」的耗时：慢的话声音就出不来（页面等它报「加载好」）。
    trace('player.setExternalSong 元数据就绪', { ms: Date.now() - traceT0, err: mediaErr ? String(mediaErr) : null, readyState: audio.readyState });
    if (clip) {
      // 片段模式：audio.duration 只是这一段的长，不许写进 playable/total（`js/room-page/SPEC.md` 的「播放器接口」一节 P2）
      if (mediaErr) { p.loading = false; throw mediaErr; }    // 切不出来 → 交给调用方回落整首
    } else if (isFinite(audio.duration) && audio.duration > 0) {
      p.song.playable = audio.duration;
      if (!p.song.total) p.song.total = audio.duration;
      setDurBadge();
    }
    restorePreChorusDuration();
    resetStart();
    p.tlHeadOverride = null;
    p.tlSeekTarget = null;
    renderTimeline();
    onSongChanged(p.song);
    p.loading = false;
    return p.song;
  }

  // 倒计时里先"取好"下一首：整首拉成 bytes 存在内存里（真换歌时 loadWhole 直接命中，
  // 不再等网络），并用同一份字节的 blob URL 问一下 <audio> 有多长（不额外请求）。
  // 返回这首歌的长度（秒），读不出来就是 0。
  // 用 Web Audio 解一遍字节，量出秒数（不解出第二个 blob，也不发第二个请求）。
  // decodeAudioData 会把传入的 ArrayBuffer 取走，所以给它的是一份拷贝。
  async function durationOfBytes(buf) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx || !buf || !buf.byteLength) return 0;
    let ctx = null;
    try {
      ctx = new Ctx();
      const audioBuf = await ctx.decodeAudioData(buf.slice(0));
      const d = audioBuf && Number.isFinite(audioBuf.duration) ? Math.round(audioBuf.duration) : 0;
      return d > 0 ? d : 0;
    } catch { return 0; } finally { try { ctx && ctx.close(); } catch { /* ignore */ } }
  }

  async function prefetchSong(src) {
    if (!src) return 0;
    if (wholeCache.has(src)) return 0;
    // 同一首只取一遍：已经在取就把那个 promise 还给调用方
    const running = inflight.get(src);
    if (running) { try { await running; } catch { /* 已经有人在取，失败也算这一次 */ } return 0; }
    const job = (async () => {
      const res = await fetch(src);
      if (!res.ok) throw new Error(`取音频失败（HTTP ${res.status}）`);
      return { buf: await res.arrayBuffer(), type: res.headers.get('content-type') || 'audio/mpeg' };
    })();
    inflight.set(src, job);
    try {
      const { buf, type } = await job;
      wholeCache.set(src, buf);
      wholeTypes.set(src, type);
      // 字节一到位就把 blob URL 建好：猜歌阶段直接用这一个，不再新建 ——
      // 浏览器里那次 blob: 请求因此发生在倒计时里，换歌时不会再多出来一次。
      const url = blobFor(src, buf, type);
      // 量时长用解码，不建临时 <audio>：临时元素会为同一个 blob 再发一次媒体请求，
      // 看起来就像「同一首歌下载了两遍」。解码失败（少见）再退回临时元素。
      const byDecode = await durationOfBytes(buf);
      if (byDecode > 0) return byDecode;
      const dur = await new Promise((resolve) => {
        const a = new Audio();
        let done = false;
        const secs = () => (Number.isFinite(a.duration) ? Math.round(a.duration) : 0);
        const finish = (v) => { if (done) return; done = true; resolve(v); };
        // 字节已经在内存里（上面刚下完整首，播的时候用 blob，不会再走网络），
        // 所以拿到元数据就算「这一首取好了」；canplay 先到就更快一些。
        // 超时不能长：取好了却迟迟不报，服务端就一直停在副歌等人。
        a.oncanplay = () => finish(secs());
        a.onloadedmetadata = () => { if (secs() > 0) finish(secs()); };
        a.onerror = () => finish(0);
        setTimeout(() => finish(secs()), 4000);
        a.preload = 'metadata';
        a.src = url;
      });
      return dur;
    } catch { return 0; }
    finally { if (inflight.get(src) === job) inflight.delete(src); }
  }

  /* ================= 起点（单个输入框：确认时显示 01:23，编辑时显示 0123） ================= */
  function maxStart() {
    if (!p.song) return 99 * 60 + 59;
    return Math.max(0, Math.floor(p.song.total || 0));
  }
  // 起始时间输入框：和组队页「选起点」共用 attachStartInput 的逻辑
  const startInput = attachStartInput(els.start, {
    get: () => startSeconds(),
    set: (sec) => {
      p.startN = Math.floor(sec / 60) * 100 + (sec % 60);
      applyStartChange(startSeconds());   // 指示条（白条）跟着起点走，正在播就把播放位置也挪过去
      syncDuration();
    },
    cap: () => maxStart(),
  });
  function startRawDigits() {
    const sec = startSeconds();
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}${String(sec % 60).padStart(2, '0')}`;
  }
  function renderStart() { startInput.show(); }
  function beginEditStart() { startInput.beginEdit(); }
  function confirmStart() { startInput.confirm(); }
  function setStartSeconds(sec) {
    const s = Math.max(0, Math.floor(sec));
    p.startN = Math.floor(s / 60) * 100 + (s % 60);
    renderStart();
    syncDuration();
    renderTimeline();
  }
  function resetStart() { p.startN = 0; renderStart(); syncDuration(); }
  // 「播放副歌」会把播放时长改成 45 秒：换到下一首就该还原成点副歌之前那个时长
  // （只记第一次点副歌时的值；同一首歌里反复点不会把 45 当成「原来的时长」）
  function restorePreChorusDuration() {
    if (p.chorusPrevDur == null) return;
    const back = p.chorusPrevDur;
    p.chorusPrevDur = null;
    if (els.dur) els.dur.value = String(back);
  }
  function startSeconds() { return Math.floor(p.startN / 100) * 60 + (p.startN % 100); }
  function syncDuration() {
    if (!p.song) return;
    const shuffle = p.modes && p.modes.shuffleOn;
    if (shuffle) {
      // 普通播放随机：时长 = 整首，起点固定 0，两个框变灰锁定
      const total = Math.max(1, Math.floor(maxStart()));
      els.dur.max = String(total);
      els.dur.value = String(total);
      setTip(els.dur, `播放时长：随机播放模式下时长 = 整首（${total} 秒）`);
      setTip(els.start, '起始时间：随机播放模式下起点固定 0（整曲从头放）');
      renderTimeline();          // 时长变了，时间轴上的可播放区间跟着更新
      return;
    }
    // 这首歌的长度还不知道时（组队页的音频还在流式加载，total 是 0），别拿 0 当总长
    // 把时长压成 1 秒：服务端让我们放 5 秒，页面却只放 1 秒，进度条和状态行也跟着错。
    const totalSec = Math.max(0, Math.floor((p.song && p.song.total) || 0));
    const cap = totalSec > 0 ? Math.max(1, totalSec - startSeconds()) : 99 * 60 + 59;
    els.dur.max = String(cap);
    setTip(els.dur, `播放时长：从起点播多少秒，到时自动停止；上限是总时长 − 起点（当前最多 ${cap} 秒）`);
    setTip(els.start, '起始时间：点一下进入编辑（显示 4 位数字，前两位分钟、后两位秒），回车或点输入框外面确认；不足 4 位会前面补 0；上限是这首歌的总时长');
    let v = parseFloat(els.dur.value) || 1;
    if (v > cap) { v = cap; els.dur.value = String(v); }
    if (v < 1) { v = 1; els.dur.value = String(v); }
    renderTimeline();            // 时长变了，时间轴上的可播放区间跟着更新
  }

  /* ================= 时间轴 ================= */
  // 当前播放区间的起点（秒）：随机播放 = 整曲 0；正在播的那一段 = 它的起点；否则 = 起点输入框
  function segStartSec() {
    if (p.modes && p.modes.shuffleOn) return 0;
    if (p.seg && !p.seg.shuffle) return p.seg.start;
    return startSeconds();
  }
  // 切换开关后播放区间可能变了：没在播的时候，让指示条跟到新区间的开头
  function syncHeadToSeg() {
    if (!p.song) return;
    if (!audio.paused) return;          // 正在播：以音频真实位置为准
    p.tlHeadOverride = segStartSec();
    updateHead();
  }
  function renderTimeline() {
    if (!p.song) return;
    const total = Math.max(1, p.song.total || 1);
    let s, l;
    if (p.modes && p.modes.shuffleOn) {
      s = 0; l = total;                              // 普通播放随机 = 整曲都能播
    } else if (p.seg && !p.seg.shuffle) {
      s = p.seg.start; l = p.seg.len;                // 正在播的那一段
    } else {
      s = startSeconds(); l = parseFloat(els.dur.value) || 0;
    }
    const pct = (v) => `${clamp((v / total) * 100, 0, 100).toFixed(3)}%`;
    els.tlSeg.style.left = pct(s);
    els.tlSeg.style.width = pct(l);
    els.tlStart.textContent = fmtTime(s);
    els.tlEnd.textContent = fmtTime(s + l);
    els.tlTotal.textContent = fmtTime(total);
    updateHead();
  }
  function updateHead() {
    if (!p.song) return;
    const total = Math.max(1, p.song.total || 1);
    // 拖动时间轴时，指示条先跟着指针走（不等音频真的 seek 完）
    const pos = p.tlHeadOverride !== null ? p.tlHeadOverride : songPos();
    const pc = clamp((pos / total) * 100, 0, 100);
    els.tlHead.style.left = `${pc.toFixed(3)}%`;
    const s = p.seg ? p.seg.start : 0;
    const l = p.seg ? p.seg.len : 0;
    const played = clamp(songPos() - s, 0, l);
    const from = l > 0 ? (s / total) * 100 : 0;
    const to = l > 0 ? ((s + played) / total) * 100 : 0;
    els.tlPlayed.style.left = `${from.toFixed(3)}%`;
    els.tlPlayed.style.width = `${Math.max(0, to - from).toFixed(3)}%`;
  }

  /* ============== 时间轴 ↔ 起点输入框 联动 ============== */
  // 点 / 拖时间轴 = 改起点（输入框跟着变）；正在播就把播放位置也挪过去
  function applyStartChange(sec) {
    const s = Math.max(0, Math.floor(sec));
    p.tlHeadOverride = s;                 // 指示条先跟到新起点
    setStartSeconds(s);
    if (p.seg && p.song) {
      const avail = availEnd();
      let len = p.seg.len;
      if (avail && s + len > avail) len = Math.max(0.1, avail - s);
      p.seg.start = s;
      p.seg.len = len;
      if (!audio.paused) {
        p.tlSeekTarget = s;              // seek 期间指示条停在目标位置，别被 timeupdate 拉回去
        audio.currentTime = mediaTime(s);
        if (p.stopTimer) { clearTimeout(p.stopTimer); p.stopTimer = setTimeout(() => finish(), len * 1000 + 3000); }
      } else if (p.paused) {
        // 暂停中挪位置（拖回段首再点播放 ⇒ 从那儿接着放）：位置挪过去，
        // 兜底定时器先撤掉 —— 暂停期间不计时长，继续时再按新的位置重算
        p.tlSeekTarget = s;
        if (inMedia(s, 0.3)) audio.currentTime = mediaTime(s);
        if (p.stopTimer) { clearTimeout(p.stopTimer); p.stopTimer = null; }
      }
    }
    renderTimeline();
    updateHead();
    setArm(s / Math.max(1, (p.song && p.song.total) || 0));   // 唱针也跟着走
  }
  function tlPick(clientX) {
    if (!p.song) return;
    const rect = els.tlTrack.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    const total = Math.max(1, p.song.total || 1);
    let sec = Math.floor(ratio * total);
    const cap = maxStart();
    if (sec > cap) sec = cap;
    if (sec < 0) sec = 0;
    if (p.modes && p.modes.shuffleOn) {
      // 随机模式：起点固定 0，但可以拖进度条定位播放位置（松手时才真 seek）
      p.tlHeadOverride = sec;
      renderTimeline();
      updateHead();
      setArm(sec / total);
      return;
    }
    applyStartChange(sec);
  }
  function tlHoverAt(clientX) {
    if (!p.song) return;
    const rect = els.tlTrack.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    const total = Math.max(1, p.song.total || 1);
    const sec = Math.min(total, Math.floor(ratio * total));
    els.tlHover.style.left = `${(ratio * 100).toFixed(3)}%`;
    els.tlHover.classList.add('on');
    els.tlTip.textContent = fmtTime(sec);
    els.tlTip.style.left = `${(ratio * 100).toFixed(3)}%`;
    els.tlTip.classList.add('on');
  }

  /* ================= 副歌检测 ================= */
  // 思路：把整首歌解码，算出 0.25 秒一格的能量包络，
  // 找到全曲最响的那一点（副歌高潮），再从那里往前找“最后一次明显安静下去的地方”
  // —— 那就是副歌真正的开头。最后往前留 1.5 秒余量。找不到（跨域 / 解码失败）就退回全曲 70% 处。
  function hashKey(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function chorusKey(song) {
    return 'guess-the-song.chorus.' + hashKey(song.rel || song.fetchSrc || song.src || song.title || '');
  }
  // 副歌位置算过就存在本机（按歌曲 + 长度）：取歌的时候顺手算好，点「播放副歌」就不用再等
  function cachedChorusAt(song) {
    if (!song) return null;
    const hit = lsGet(chorusKey(song));
    if (hit && hit.v === CHORUS_V && hit.total === (song.total || 0) && isFinite(hit.at)) return hit.at;
    return null;
  }
  async function analyzeChorus(song, quiet) {
    const total = song.total || 0;
    const key = chorusKey(song);
    const hit = lsGet(key);
    if (hit && hit.v === CHORUS_V && hit.total === total && isFinite(hit.at)) return { at: hit.at, cached: true };

    // 播放那一趟已经把这整首歌拉下来了（setExternalSong({whole:true})）：直接用它，不再下一次
    let buf = wholeCache.get(song.fetchSrc || song.src);
    if (buf) {
      wholeCache.delete(song.fetchSrc || song.src);
      if (!quiet) setStatus('正在分析音频…');
    } else {
      const res = await fetch(song.fetchSrc || song.src);
      if (!res.ok) throw new Error(`取音频失败（HTTP ${res.status}）`);
      // 副歌分析要把整首音频拉下来算能量（只有这里会下载整个文件；刮削只读文件头）
      const size = Number(res.headers.get('content-length') || 0);
      if (!quiet) setStatus(`正在分析音频（${size ? Math.round(size / 1048576) + ' MB' : '整首'}）…`);
      buf = await res.arrayBuffer();
    }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('这个浏览器不支持 Web Audio，算不了副歌');
    const ctx = new Ctx();
    let audioBuf;
    try { audioBuf = await ctx.decodeAudioData(buf); } finally { try { ctx.close(); } catch { /* ignore */ } }
    if (!audioBuf || !audioBuf.length) throw new Error('音频解码为空');

    // 副歌起点算法搬走了（阶段 8 · S8-1）：算法本体现在只有 js/chorus-core.js 一份。
    //
    // 为什么搬：服务端切片（server/clip.mjs，阶段 8 · S8-2）要算的是同一段副歌 ——
    // 以前这份文件一份常量一份算法，js/room-page/chorus.mjs 又抄了一份 CHORUS_LEN，
    // 服务端将来还得再抄一份；各抄各的，页面播的副歌和服务端给的副歌起点早晚不是
    // 同一段。现在两边都 import js/chorus-core.js，算法只剩一份，口径不可能再漂。
    //
    // 搬走的那段算法，逐字留在 js/chorus-core.js 的 chorusFromPcm(pcm, rate) 里，
    // 步骤照抄一遍，改那边时这里不用改：
    //   1) 0.25 秒一格算能量包络：每格把采样点两两相乘求和再开方（每 16 个采样点取一个
    //      就够），得到一条 0.25 秒一格的能量曲线；
    //   2) 2 秒滑动平均（±4 格）抹掉鼓点瞬态，免得一下鼓点把“副歌高潮”顶到假峰值；
    //   3) 找全曲最响的一格 —— 副歌高潮就在这附近；
    //   4) “副歌响度”取全曲能量的 90 分位（比最大值稳，不会被一下爆音带偏）；
    //   5) 从最响点往回找：只要能量还在副歌响度的 75% 以上，就还在副歌里；遇到明显
    //      安静下去的那一格，那里就是副歌真正开始的地方，最多往回找 30 秒；
    //   6) 再往前留 1.5 秒余量，别从高潮硬切；
    //   7) 起点太靠前/太靠后都夹住，保证能播满 45 秒。
    //
    // 一起搬走的常量（数值一字未改，定义见 js/chorus-core.js:9-14）：
    //   CHORUS_LEN       45    副歌播多长（秒）
    //   CHORUS_V         6     算法版本：改了算法就把缓存作废
    //   CHORUS_PRE_ROLL  1.5   副歌起点再往前留 1.5 秒，别从高潮硬切
    //   CHORUS_MAX_BACK  30    从最响点往回找副歌起点，最多 30 秒
    //   CHORUS_FLOOR     0.75  能量掉到“副歌响度”的 75% 以下，就认为副歌从下一格才开始
    //   CHORUS_LEVEL_Q   0.9   用全曲能量的 90 分位当“副歌响度”（比最大值稳）
    //
    // 调用方只管喂采样：单声道 Float32 采样 + 采样率。算法按 rate 换算 0.25 秒一格，
    // 所以浏览器用解码后的原生采样率、服务端用 8 kHz 解码，跑的是同一套算法。
    //
    // 缓存口径没变：算出来的副歌起点仍按 CHORUS_V 写进本机缓存（chorusKey），
    // 改了算法就撞 CHORUS_V 把缓存作废 —— 这条不变。
    // 数字别在别处再抄一份：常量只有 js/chorus-core.js 一处定义。
    //
    // 搬走算法是为了让口径只有一份，不是为了让这段变短：这里保留同样多的行数，
    // 下面的行号（analyzeChorus 之后的每一条锚点）一个都不许动 —— 页面与房间页的
    // SPEC 都按行号指着 js/player.js 的下面那些行（:804 / :815 / :917 / :1155）。
    const at = chorusFromPcm(audioBuf.getChannelData(0), audioBuf.sampleRate);
    lsSet(key, { v: CHORUS_V, total, at, at_time: Date.now() });
    return { at, cached: false };
  }
  // 静默预取：换歌时就悄悄把副歌算好（失败就算了，不打扰）
  // 单机模式在 loadSong() 里就会调它 —— 取歌的同时把副歌位置算出来，
  // 点「♪ 播放副歌」时直接命中缓存、立刻开播，不用再等一趟下载 + 解码。
  async function prefetchChorus(song) {
    if (!song) return null;
    const key = chorusKey(song);
    if (chorusJobs.has(key)) return chorusJobs.get(key);
    const job = (async () => {
      try {
        const r = await analyzeChorus(song, true);
        return r.at;
      } catch { return null; }
    })().finally(() => chorusJobs.delete(key));
    chorusJobs.set(key, job);
    return job;
  }
  async function playChorus() {
    if (!p.song || p.busy || els.play.disabled) return;
    const cur = p.song;
    // 取歌的时候已经算好了：直接开播，别让「正在找副歌…」这种字样闪一下
    const known = cachedChorusAt(cur);
    if (known == null) {
      els.chorus.disabled = true;
      setStatus('正在找副歌…');
    }
    let at = null, note = '';
    try {
      const r = await analyzeChorus(cur);
      at = r.at;
    } catch (e) {
      at = Math.floor((cur.total || 0) * 0.7);
      note = `没算出副歌（${e && e.message ? e.message : '解码失败'}），按全曲 70% 处开始 · `;
    }
    if (!p.song || (p.song.fetchSrc || p.song.src) !== (cur.fetchSrc || cur.src)) {   // 期间换歌了
      els.chorus.disabled = p.busy || (p.modes && p.modes.shuffleOn);
      return;
    }
    setStartSeconds(at);
    if (p.chorusPrevDur == null && els.dur) p.chorusPrevDur = els.dur.value;   // 记住点副歌之前的时长，换歌时还原
    els.dur.value = String(CHORUS_LEN);
    syncDuration();
    els.chorus.disabled = p.busy || (p.modes && p.modes.shuffleOn);
    playSegment(`${note}副歌从 ${fmtTime(at)} 开始，播 ${CHORUS_LEN} 秒`);
  }

  /* ================= iOS / 系统媒体控制 ================= */
  // 同源判断：相对地址（本房间的 /api/room/<id>/cover）与同源的绝对地址都算同源。
  // 判断不了就当同源 —— 宁可少转一次 blob，也不要为锁屏多发一次封面请求。
  function isSameOrigin(url) {
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch {
      return true;
    }
  }
  function absoluteUrl(url) {
    try { return new URL(url, location.href).href; } catch { return url; }
  }
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const hidden = document.body.classList.contains('guess');
    const art = hidden ? DEFAULT_ART : (p.song && p.song.art ? p.song.art : DEFAULT_ART);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: hidden ? '未知歌曲' : (p.song ? p.song.title || '' : ''),
        artist: hidden ? '' : (p.song ? p.song.artist || '' : ''),
        album: hidden ? '' : (p.song ? p.song.album || '' : ''),
        artwork: [{ src: absoluteUrl(art), sizes: '512x512', type: art === DEFAULT_ART ? 'image/svg+xml' : 'image/jpeg' }]
      });
    } catch { /* 老浏览器不认就算了 */ }
    // 跨域封面（如 Jamendo）先转成 blob 再挂上去，iOS 才肯显示；
    // 同源的直接用原地址 —— 转 blob 只是把同一张图再取一遍。
    if (!hidden && p.song && p.song.art && !p.song.art.startsWith('blob:') && !isSameOrigin(p.song.art)) {
      const song = p.song;
      fetch(song.art).then((r) => (r.ok ? r.blob() : null)).then((b) => {
        if (!b || !b.size) return;
        if (p.song !== song) return;      // 已经换歌了
        const url = URL.createObjectURL(b);
        p.artObjectUrl = url;             // 换歌时撤销（以前建了从不撤销 ⇒ 每次换歌漏一个 blob）
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: song.title || '', artist: song.artist || '', album: song.album || '',
            artwork: [{ src: url, sizes: '512x512', type: b.type || 'image/jpeg' }]
          });
        } catch { /* ignore */ }
      }).catch(() => {});
    }
  }
  function setMediaPlaybackState(state) {
    if (!('mediaSession' in navigator)) return;
    try { navigator.mediaSession.playbackState = state; } catch { /* ignore */ }
  }
  // 系统媒体控制（锁屏 / 控制中心 / 耳机按键）的那一套动作。
  // 页面可以递一套自己的进来（房间页递的那套只有副歌阶段有反应，见 ADR-0021）；
  // **没递就是单机页原来那套** ⇒ 单机页一行不改、行为一点没变。
  // 递进来的表里哪一项是 null ⇒ 那个键不装（UA 就不显示它）。
  let mediaActions = null;
  function applyMediaActions() {
    if (!('mediaSession' in navigator)) return;
    const on = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch { /* ignore */ } };
    if (!mediaActions) {
      // 单机页：播放 / 暂停 / 停止 / 上一首 / 下一首，各管各的
      // （锁屏上的「暂停」= 页面那颗键的同一个暂停：从原处接着放，不是停掉这一段）
      on('play', () => { if (p.paused) resumePlayback(); else if (audio.paused) playSegment(); });
      on('pause', () => { if (!audio.paused) pausePlayback(); });
      on('stop', () => stopPlayback());
      on('previoustrack', () => { prevSong(); });
      on('nexttrack', () => { nextSong(); });
      return;
    }
    // 房间页：页面自己说了算（没给的那一项 = 卸掉那个键）
    on('play', mediaActions.play || null);
    on('pause', mediaActions.pause || null);
    on('stop', mediaActions.stop || null);
    on('previoustrack', mediaActions.previoustrack || null);
    on('nexttrack', mediaActions.nexttrack || null);
  }
  // 年代旁边的时长标签
  function setDurBadge() {
    if (!els.durBadge) return;
    const total = p.song && isFinite(p.song.total) && p.song.total > 0 ? p.song.total : 0;
    els.durBadge.textContent = total ? fmtTime(total) : '时长未知';
  }
  // 浏览器标签页标题：猜歌模式下不剧透，平时显示当前这首歌的歌名和歌手
  function updateDocTitle() {
    const guess = document.body.classList.contains('guess');
    document.title = (!guess && p.song && p.song.title)
      ? `${p.song.title}${p.song.artist ? ' · ' + p.song.artist : ''}`
      : BASE_TITLE;
  }

  /* ================= 播放 ================= */
  // 「到点再播」的定时器：每次 playSegment 一份（闭包私有），不再共用一个槽位。
  // 以前所有段共用一个槽位：迟到的 begin（旧段的 seek 迟到）会把新段的句柄顶掉，
  // 新段的句柄就此丢失 —— 那份定时器再也取消不掉，到点自己出声，顶掉用户刚按下的暂停。
  // 现在每段各一个句柄，谁也顶不掉谁；取消时（停播 / 换段 / 收段）把还没到点的句柄一并清掉：
  // 清完之后不会再有任何定时器响。
  const pendingStarts = new Set();
  const clearPendingStarts = () => {
    for (const t of pendingStarts) clearTimeout(t);
    pendingStarts.clear();
    p.nextStartTimer = null;
  };
  function stopPlayback() {
    if (p.stopTimer) { clearTimeout(p.stopTimer); p.stopTimer = null; }
    if (p.stopTicker) { clearInterval(p.stopTicker); p.stopTicker = null; }
    clearPendingStarts();
    audio.pause();
    p.seg = null;
    p.paused = false;         // 停掉了 ⇒ 没有「暂停中」这回事
    if (els.platter) els.platter.classList.remove('playing');
    setPlayIcon('idle');
    setMediaPlaybackState('paused');
    setArm(p.song ? songPos() / Math.max(1, p.song.total) : 0);
    updateHead();
  }
  // 播放键的样子跟着状态走（单机页那颗大圆键，GTS-43）：
  //   idle    没在放        → ▶  「播放」
  //   playing 正在放        → ❚❚ 「暂停」（按下就是暂停这一段）
  //   paused  暂停着        → ▶  「继续」（按下从原处接着放）
  // 图标字形跟着状态走，提示文字和读屏标签也一起换 —— 一颗键一个意思。
  const PLAY_FACE = {
    idle: { icon: '▶', label: '播放', tip: '播放这一段' },
    playing: { icon: '❚❚', label: '暂停', tip: '暂停这一段' },
    paused: { icon: '▶', label: '继续', tip: '继续放这一段' },
  };
  function setPlayIcon(state) {
    if (!els.play) return;
    const key = PLAY_FACE[state] ? state : 'idle';
    const face = PLAY_FACE[key];
    // 图标写在 <span class="picon"> 里：CSS 要能单独把它挪位置（三角按重心对齐，见 css/app.css）。
    // 页面上那颗键的初始样子在 HTML 里（<span class="picon">▶</span>）。
    const icon = els.play.querySelector ? els.play.querySelector('.picon') : null;
    (icon || els.play).textContent = face.icon;
    if (els.play.dataset) {
      els.play.dataset.face = key;   // 状态：idle / playing / paused
      // CSS 挪图标位置只认「形状」，不认「状态」：暂停的时候图标也是三角，
      // 若按状态写规则，暂停就会拿到双竖条那套挪法 ⇒ 三角的位置又跑回没调过的地方。
      els.play.dataset.glyph = face.icon === '▶' ? 'tri' : 'bars';
    }
    els.play.setAttribute('aria-label', face.label);
    setTip(els.play, face.tip);
  }
  // 墙钟兜底：这一段最多播 len 秒（+3 秒宽限），到点自己收掉。
  // 「还剩多少歌没放」按播放头算（不是按墙钟）：暂停期间播放头不动 ⇒ 暂停那段时间
  // 天然不算进这一段的时长；继续时重新算一遍，兜底永远落在「歌放完之后 3 秒」。
  function armWallClock() {
    if (p.stopTimer) { clearTimeout(p.stopTimer); p.stopTimer = null; }
    if (!p.seg) return;
    const played = clamp(songPos() - p.seg.start, 0, p.seg.len);
    const rest = Math.max(0, (p.seg.len - played) * 1000 + 3000);
    p.stopTimer = setTimeout(() => finish(), rest);
  }
  // 按暂停：这一段留着，只是没出声。暂停的时间不算进时长，继续时从原处接着放
  //（跟房间页副歌的暂停一个意思）。
  function pausePlayback() {
    if (!p.seg || p.paused) return false;
    if (audio.paused) return false;   // 还没出声（被浏览器拦了 / 闸门关着）⇒ 不算暂停
    p.paused = true;
    if (p.stopTimer) { clearTimeout(p.stopTimer); p.stopTimer = null; }
    audio.pause();
    if (els.platter) els.platter.classList.remove('playing');
    setPlayIcon('paused');
    setMediaPlaybackState('paused');
    setStatus('已暂停 —— 再点一次继续，从原处接着放');
    return true;
  }
  // 继续：从原处接着放（音频的当前播放位置没动，接着播就是接着放）。
  function resumePlayback() {
    if (!p.seg || !p.paused) return false;
    p.paused = false;
    armWallClock();
    setPlayIcon('playing');
    setMediaPlaybackState('playing');
    if (p.segStatus) setStatus(p.segStatus);
    audio.play().then(() => {
      if (els.platter) els.platter.classList.add('playing');
    }).catch(() => {
      setPlayIcon('paused');
      setStatus('播放被浏览器拦截，请再点一次继续', true);
    });
    return true;
  }
  // 播放键的总入口：没在放 ⇒ 放；在放 ⇒ 暂停；暂停着 ⇒ 继续。
  function togglePlayback() {
    if (p.paused) return resumePlayback();
    if (p.seg && !audio.paused) return pausePlayback();
    return playSegment();
  }
  function setArm(progress) {
    const angle = ARM_START + (ARM_END - ARM_START) * clamp(progress, 0, 1);
    els.tonearm.style.setProperty('--arm-angle', `${angle.toFixed(2)}deg`);
  }
  // 换歌：唱片从 0° 重新开始转（CSS 动画停在哪儿就是哪儿，不重启的话新封面会歪着出现）
  function resetPlatter() {
    const pl = els.platter;
    if (!pl) return;
    pl.style.animation = 'none';
    void pl.offsetWidth;        // 强制回流，动画才会真的回到起点
    pl.style.animation = '';
  }
  // 换歌 / 还没开始播：唱针停回唱片最外圈
  function setArmRest() {
    els.tonearm.style.setProperty('--arm-angle', `${ARM_REST}deg`);
  }
  function playSegmentAt(start, len, note, opts) {
    // 直接播一段指定的区间（组队页：起点和时长由房间决定）
    // opts.atMs：本地时钟上的起播时刻（毫秒）。多人一起重播时用：
    // 先把播放头定位好，等到那一刻再真正开播，各端就几乎同时出声。
    if (!p.song) return;
    setStartSeconds(Math.max(0, Math.floor(start || 0)));
    els.dur.value = String(Math.max(1, Math.floor(len || 1)));
    syncDuration();
    playSegment(note, opts);
  }

  function playSegment(note, opts = {}) {
    if (!p.song || (els.play && els.play.disabled)) return;
    // 每一次 playSegment 都是新的一段：序号 +1。
    // 旧的那一次（它的 seek 可能迟到）回头再开口时，会认出自己已经被顶掉了 —— 不出声。
    const seq = (p.segSeq = p.segSeq + 1);
    const avail = availEnd();
    const full = !!(p.modes && p.modes.shuffleOn);   // 普通播放随机：整曲播放，不限时
    let start = full ? 0 : startSeconds();
    let len = full ? (avail || p.song.total || 0) : parseFloat(els.dur.value);
    if (!isFinite(len) || len <= 0) len = 1;

    let clipped = false;
    // avail = 0 是「**不知道**这首歌多长」，不是「这首歌 0 秒」⇒ 只有真知道上界（avail > 0）才判越界。
    // 不知道上界时宁可放出去让服务端回 400 / 502 再回落整首，也不拿一个假上界（片段长）去误判。
    if (!full && avail > 0 && start >= avail) {
      setStatus(`起点 ${fmtTime(start)} 超出这首歌的长度（${fmtTime(avail)}）`, true);
      return;
    }
    if (!full && avail > 0 && start + len > avail) { len = avail - start; clipped = true; }
    if (len <= 0) len = 0.1;

    // note / repeat 一起记下来：循环播放（组队副歌）放完要从头再来一遍，
    // 状态行还得写着「副歌 · 正在播放…」
    p.seg = { start, len, full, shuffle: !!(p.modes && p.modes.shuffleOn), note, repeat: opts.repeat || null };
    p.tlHeadOverride = null;
    p.tlSeekTarget = null;    // 随机模式：暂停后接着放就从暂停处继续，否则整曲从头开始
    let at = start;
    if (full) {
      const t = songPos();
      if (isFinite(t) && t > 0.5 && t < (avail || p.song.total || 0) - 0.5) at = t;
    }
    if (!p.mediaSpan) audio.currentTime = at;   // 片段模式：等 seekThenPlay 定位（可能要现取这一段）
    if (p.stopTimer) clearTimeout(p.stopTimer);
    if (p.stopTicker) clearInterval(p.stopTicker);
    clearPendingStarts();

    renderTimeline();

    // 先把播放位置钉死，再开始播：
    // 换歌 / 重播时浏览器可能先从旧位置开播（旧位置往往正好是上一段的结尾，
    // 听起来就像「每次往后漂一秒」）。所以等 seek 真的落到目标位置再播。
    // opts.atMs：多人一起重播时，全员在同一个时刻开播 —— 先定位，等到了那一刻再播。
    const atMs = opts && isFinite(opts.atMs) ? opts.atMs : 0;
    let began = false;
    // 这一段自己的「到点再播」句柄：闭包私有，跟别的段各拿各的
    let startTimer = null;
    const dropStartTimer = (t) => {
      if (!t) return;
      pendingStarts.delete(t);
      if (p.nextStartTimer === t) p.nextStartTimer = null;
      if (startTimer === t) startTimer = null;
    };
    const begin = () => {
      if (began) return;
      began = true;
      const wait = atMs ? atMs - Date.now() : 0;
      const doPlay = () => {
        // 页面递进来的闸门（副歌里的「暂停」是显式状态、有优先级）：闸门关着时
        // 这一段留着但不出声 —— 用户一按「继续」就从原处接着走
        const gated = typeof p.playGate === 'function' && !p.playGate();
        p.paused = false;                     // 新的一段 ⇒ 不是「暂停中」
        setPlayIcon('playing');
        if (els.platter && !gated) els.platter.classList.add('playing');
        setMediaPlaybackState(gated ? 'paused' : 'playing');
        // 墙钟兜底从真正开播时算起（还剩多少歌没放，按播放头算）
        armWallClock();
        // 状态行先写：音频还在缓冲时 play() 的 promise 会一直挂着，
        // 写在 then() 里的话这一段时间状态行还停在上一句（甚至「正在取歌…」）。
        // 谓词存在不等于这一遍真会重来（最后一首的副歌传的是「永远假」的谓词）：
        // 问一次它会不会重来，状态行才不会写着「放完自动重来」却停在那儿
        const looping = !!(p.seg && p.seg.repeat && p.seg.repeat());
        const statusText =
          (note ? note + ' · ' : '') +
          (full
            ? `正在播放整曲：0:00 → ${fmtTime(avail || p.song.total)}，随机播放中`
            : (clipped
              ? `已截断到可播区间：${fmtTime(start)} → ${fmtTime(avail)}`
              : `正在播放：${fmtTime(start)} → ${fmtTime(start + len)}（全曲 ${fmtTime(p.song.total)}）${looping ? '，放完自动重来' : '，到时自动停止'}`));
        p.segStatus = statusText;            // 暂停后继续 ⇒ 把这行写回去
        setStatus(statusText, clipped);
        // 「放完这一段就停 / 就循环」按播放头算：闸门关着的时候也挂着，
        // 用户一按「继续」就接着走完这一段
        const watchEnd = () => {
          p.stopTicker = setInterval(() => {
            if (p.seg && songPos() >= p.seg.start + p.seg.len - 0.02) finish();
          }, 50);
        };
        if (gated) { watchEnd(); return; }
        trace('player.play 请求出声', { at, len, mediaBase: p.mediaBase, mediaSpan: p.mediaSpan });
        audio.play().then(() => {
          trace('player.play 真的开始播了', { at });
          watchEnd();
        }).catch(() => {
          setPlayIcon('idle');
          if (els.platter) els.platter.classList.remove('playing');
          setStatus('播放被浏览器拦截，请再点一次播放', true);
        });
      };
      if (wait > 30) {
        // 还没到点：先把画面摆到「要播了」的样子，等一下再出声
        setPlayIcon('playing');
        // 这一段自己的句柄：别的段顶不掉它，它也顶不掉别的段
        const t = setTimeout(() => {
          // 这一份到点了：自己出列
          dropStartTimer(t);
          // 已经被新的一段顶掉了：不出声。
          // 迟到的 begin 尤其要防：它会把「上一段」的开播定时器重新装回来，
          // 到点后把当前这一段（或者用户刚按下的暂停）顶掉。
          if (seq !== p.segSeq) return;
          doPlay();
        }, wait);
        startTimer = t;
        pendingStarts.add(t);
        p.nextStartTimer = t;
      } else {
        doPlay();
      }
    };
    const seekThenPlay = async () => {
      let target = at;
      if (p.mediaSpan) {
        // 片段模式：这一段不一定在手头这份音频里（换段、换副歌都会跑到别处）——
        // 不在就现取这一段（还是不整首下）；切不出来就回落整首（只回落这一次）。
        if (!inMedia(at, 0.3)) {
          const ok = await loadClipWindow(at, Math.min(len, CLIP_MAX_SEC));
          if (seq !== p.segSeq) return;                  // 等的时候又点了别的：这一段作废
          if (!ok) {
            setStatus('这一段取不到，改下整首', true);
            await loadWholeMedia();
            if (seq !== p.segSeq) return;
            target = at;
          } else {
            target = mediaTime(at);
          }
        } else {
          target = mediaTime(at);
        }
      }
      try { audio.currentTime = target; } catch { /* ignore */ }
      if (audio.seeking) {
        const onSeeked = () => begin();
        audio.addEventListener('seeked', onSeeked, { once: true });
        setTimeout(() => { audio.removeEventListener('seeked', onSeeked); begin(); }, 1500);
      } else {
        begin();
      }
    };
    if (audio.readyState >= 1) {
      seekThenPlay();
    } else {
      // 元数据还没好：等它加载完再定位（浏览器会把默认播放起点记成 at）
      const onMeta = () => seekThenPlay();
      audio.addEventListener('loadedmetadata', onMeta, { once: true });
      setTimeout(() => { audio.removeEventListener('loadedmetadata', onMeta); begin(); }, 4000);
    }
  }
  function finish() {
    if (!p.seg) return;
    const seg = p.seg;
    // 自己按了暂停（单机页的播放键、房间页副歌的暂停）：这一段还在，不该被收掉
    // —— 收掉了就接不回原来那一段
    if (audio.paused && !seg.full && songPos() < seg.start + seg.len - 0.02) return;
    const end = seg.start + seg.len;
    const len = seg.len;
    const wasFull = !!seg.full;
    if (p.stopTimer) { clearTimeout(p.stopTimer); p.stopTimer = null; }
    if (p.stopTicker) { clearInterval(p.stopTicker); p.stopTicker = null; }
    clearPendingStarts();
    // 留一条痕迹：这一段放完到底该不该循环、判成了什么（调试「副歌不循环」时看它最快）
    const again = !wasFull && seg.repeat ? !!seg.repeat() : false;
    p.lastStop = { at: Date.now(), start: seg.start, len: seg.len, note: seg.note || '', again };
    // 循环这一段（组队副歌）：放完就从起点再来一遍，直到房间离开副歌阶段
    if (again) {
      p.seg = null;
      p.stopTimer = null;
      playSegmentAt(seg.start, seg.len, seg.note || '', { repeat: seg.repeat });
      return;
    }
    audio.pause();
    if (els.platter) els.platter.classList.remove('playing');
    p.paused = false;
    setPlayIcon('idle');
    setArm(1);
    updateHead();
    p.seg = null;
    if (wasFull && p.modes && p.modes.shuffleOn) {
      // 普通播放随机：整曲放完 → 自动接着随机放下一首
      setStatus('随机播放：接着下一首…');
      playNextAuto();
      return;
    }
    setStatus(`已播完 ${fmtTime(len)}（到 ${fmtTime(end)} 自动停止）`);
    if (opts.onSegmentEnd) opts.onSegmentEnd({ start: end - len, len, end });
  }
  // 自动接着放下一首（普通播放随机）
  async function playNextAuto() {
    await loadSong();
    if (p.modes && p.modes.shuffleOn && p.song && !els.play.disabled) playSegment('随机播放');
  }

  /* ================= 下一首 / 上一首 ================= */
  function nextSong() {
    const wasPlaying = !audio.paused;
    resetStart();
    if (p.modes && p.modes.shuffleOn && wasPlaying) {
      loadSong().then(() => { if (p.modes.shuffleOn && p.song && !els.play.disabled) playSegment('随机播放'); });
    } else {
      loadSong();
    }
  }
  async function prevSong() {
    if (getSource() !== 'webdav' || p.playHistory.length < 2) return;
    const wasPlaying = !audio.paused;
    p.playHistory.pop();                                   // 丢掉当前这首
    const rel = p.playHistory[p.playHistory.length - 1];   // 回到上一首
    resetStart();
    await loadSong(rel);
    if (wasPlaying && p.song && !els.play.disabled) playSegment();
  }

  /* ================= 事件 ================= */
  function bind() {
    els.dur.addEventListener('change', () => { syncDuration(); syncHeadToSeg(); });
    els.dur.addEventListener('blur', () => { syncDuration(); syncHeadToSeg(); });
    els.dur.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); syncDuration(); syncHeadToSeg(); els.dur.blur(); }
    });

    // 事件绑在 .tl-wrap 上（命中区比可见的 12px 轨道大一圈），但换算比例仍然用轨道的矩形
    // 组队页里进度条不让拖：起点和时长由房间统一决定
    if (!opts.lockTimeline) {
    els.tlWrap.addEventListener('pointerdown', (e) => {
      if (!p.song || els.play.disabled) return;
      p.tlDragging = true;
      try { els.tlWrap.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      tlPick(e.clientX);
      e.preventDefault();
    });
    els.tlWrap.addEventListener('pointermove', (e) => {
      tlHoverAt(e.clientX);
      if (p.tlDragging) tlPick(e.clientX);
    });
    els.tlWrap.addEventListener('pointerup', (e) => {
      p.tlDragging = false;
      try { els.tlWrap.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      // 松手后把音频真的定位过去（一次 seek），指示条就停在拖到的地方
      if (p.tlHeadOverride !== null) {
        const target = p.tlHeadOverride;
        p.tlSeekTarget = target;          // seek 完成前，指示条一直停在目标位置
        const seek = () => { try { audio.currentTime = mediaTime(target); } catch { /* ignore */ } };
        if (audio.readyState >= 1) seek();
        else audio.addEventListener('loadedmetadata', seek, { once: true });   // 元数据还没好就等它
      }
    });
    els.tlWrap.addEventListener('pointercancel', () => { p.tlDragging = false; });
    els.tlWrap.addEventListener('pointerleave', () => {
      els.tlHover.classList.remove('on');
      els.tlTip.classList.remove('on');
    });
    }

    els.chorus && els.chorus.addEventListener('click', () => playChorus());
    // 播放键：没在放 ⇒ 放；在放 ⇒ 暂停；暂停着 ⇒ 继续（GTS-43）
    els.play && els.play.addEventListener('click', () => { togglePlayback(); });
    els.next && els.next.addEventListener('click', () => nextSong());
    els.prev && els.prev.addEventListener('click', () => prevSong());

    audio.addEventListener('timeupdate', () => {
      if (!p.song) return;
      if (!audio.paused && !p.tlDragging) {
        if (p.tlSeekTarget === null) {
          p.tlHeadOverride = null;                       // 真的在播 → 指示条跟音频
        } else if (Math.abs(songPos() - p.tlSeekTarget) < 1.2) {
          p.tlSeekTarget = null;                         // seek 到位了 → 交还给音频时钟
          p.tlHeadOverride = null;
        }
      }
      updateHead();
      setArm(songPos() / Math.max(1, p.song.total));
      if (!p.seg) return;
      if (songPos() - p.seg.start >= p.seg.len - 0.03) finish();
    });
    audio.addEventListener('seeked', () => {
      // seek 结束：位置已经跟上了，指示条交还给音频时钟
      if (p.tlSeekTarget !== null && Math.abs(songPos() - p.tlSeekTarget) < 1.5) p.tlSeekTarget = null;
    });
    audio.addEventListener('ended', () => { if (p.seg) finish(); });
    // 排查埋点：元素侧的关键节点（谁在等、等到没有）。
    // src 只留尾段（片段 URL 很长，整条会淹没时间线）。
    for (const ev of ['loadedmetadata', 'canplay', 'playing', 'waiting', 'stalled', 'error']) {
      audio.addEventListener(ev, () => {
        trace(`player.audio ${ev}`, {
          src: shortUrl(audio.getAttribute('src') || audio.src || ''),
          readyState: audio.readyState,
          currentTime: Number(audio.currentTime || 0).toFixed(2),
        });
      });
    }
    audio.addEventListener('pause', () => setMediaPlaybackState('paused'));
    // 音频真的开始放了 ⇒ 锁屏上那个图标该显示「正在播放」
    //（副歌里从暂停恢复走的是 audio.play()，不靠这一行的话图标会一直停在「暂停」）
    audio.addEventListener('play', () => setMediaPlaybackState('playing'));

    // 系统媒体控制的动作：页面递了自己的就用递的（bind 之前递也行 —— applyMediaActions
    // 直接去装，bind 只是再装一遍同样的）
    applyMediaActions();
  }

  return {
    state: p,
    get song() { return p.song; },
    get seg() { return p.seg; },
    get clip() { return p.clip; },            // 片段模式：{ t, d }（整首模式 = null）
    get mediaBase() { return p.mediaBase; },  // <audio> 里的 0 秒 = 歌里的第几秒
    get mediaSpan() { return p.mediaSpan; },  // 这一份音频覆盖多少秒（0 = 整首）
    get busy() { return p.busy; },
    set busy(v) { p.busy = v; },
    loadSong, maxStart, renderStart, startRawDigits, beginEditStart, confirmStart,
    refreshMeta,
    setStartSeconds, resetStart, startSeconds, syncDuration,
    segStartSec, syncHeadToSeg, renderTimeline, updateHead, applyStartChange, tlPick, tlHoverAt,
    analyzeChorus, prefetchChorus, playChorus,
    updateMediaSession, setMediaPlaybackState, updateDocTitle,
    // 系统媒体控制的动作表：页面递一套自己的进来（房间页递的那套只有副歌阶段有反应，
    // 见 ADR-0021）；不递就是单机页原来那套。哪一项是 null ⇒ 那个键不装。
    setMediaActions: (actions) => { mediaActions = actions || null; applyMediaActions(); },
    // 唱机中心的封面归播放器管：页面只报地址（setCover(url)），请求与样式都在这儿。
    setCover,
    stopPlayback, setArm, playSegment, playSegmentAt, setExternalSong, prefetchSong, finish, playNextAuto, nextSong, prevSong, bind,
    // 播放键的三态（单机页那颗大圆键）：暂停 / 继续 / 三态总入口（GTS-43）
    pausePlayback, resumePlayback, togglePlayback,
    // 片段层：songPos() 是「现在播到歌里第几秒」的唯一换算点；
    // clipSrcFor() 是片段 URL 的唯一拼法（服务端按同一口径切）。
    songPos, mediaTime, clipSrcFor,
    // 页面递进来的闸门：返回 false 时播放器不许自己出声（副歌里的「暂停」靠它压住
    // tick / 房间副歌同步 / 看门狗 / 迟到的定时器）。不递就是放行。
    setPlayGate: (fn) => { p.playGate = typeof fn === 'function' ? fn : null; },
    get lastStop() { return p.lastStop; },   // 上一次「这一段放完」的判据（调试副歌循环用）
    // 把预取到手的片段字节记住（ADR-0003）：url = 片段 URL。
    // 下一次装这一段时直接用这份字节建 blob —— 换段起播不再等网络。
    rememberClipBytes: (url, bytes) => {
      if (!url || !bytes || !bytes.byteLength) return false;
      clipBytes.set(url, bytes);
      while (clipBytes.size > CLIP_BYTES_MAX) clipBytes.delete(clipBytes.keys().next().value);
      return true;
    },
    // 这段字节在不在手里（页面预取完想知道，不用再发一次请求）
    hasClipBytes: (url) => clipBytes.has(url),
    // 把**整首**的字节记住（降级服务器把整首代理给片段地址时用）：url = 整首地址（不带 t/d）。
    // 播放器的 `loadWhole` 会命中 wholeCache ⇒ 整首不用下两遍（认整首的那条路已经拿到字节了）。
    // `type` 用响应头给的那个：曲库里不一定都是 mp3（flac / m4a / wav 都可能）⇒ 贴错
    // content-type 浏览器多半解不出声（整轮无声）。
    rememberWholeBytes: (url, bytes, type) => {
      if (!url || !bytes || !bytes.byteLength) return false;
      wholeCache.set(url, bytes);
      wholeTypes.set(url, type || 'audio/mpeg');
      return true;
    },
    // 整首字节已经在内存里时，直接从字节量长度：慢网下 <audio> 的 duration 可能是 NaN
    //（VBR 的 mp3 没有头，浏览器一直算不出来），服务端就只能一直等歌长。
    durationOfCached: async (src) => (src && wholeCache.has(src) ? durationOfBytes(wholeCache.get(src)) : 0),
    get audio() { return audio; },
    get els() { return els; },
  };
}
