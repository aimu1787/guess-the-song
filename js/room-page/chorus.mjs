/* 房间这一首的「副歌运行时」（阶段 2b 建）：两页共用的副歌播放 / 看门狗 / 暂停继续。
 *
 * 这一份收走两页原来一字不差抄着的那些活儿：
 *   - 算副歌起点（prefetchChorus）、等服务端给副歌起点（waitChorusAt）；
 *   - 放副歌（playChorusForRoom）、副歌掉音后自动续播（ensureChorusLoop）；
 *   - 「暂停 / 继续」按钮与快捷键的那一套（syncChorusPauseBtn / toggleChorusPause）；
 *   - 副歌时把音量压到一半（syncChorusVolume）。
 *
 * 两页不一样的地方一律走 hooks —— 这里**不许**出现 if (mode === 'bid')：
 *   - 副歌起点要不要取整（chorusFrom）；
 *   - 结算后算不算「还在副歌里」（settledIsChorus）。
 *
 * 播放器（player）与 <audio> 都在页面末尾才准备好，所以一律经
 * hooks.getPlayer() / hooks.getAudio() 现取现用；
 * 「自己按了暂停」「结算里点了表态」这两个开关留在页面上（页面自己的变量），
 * 这里经 hooks.isChorusPaused / setChorusPaused / isSettleStopped / setSettleStopped 读写。
 *
 * 顶层不碰 document / window / localStorage：
 * `node -e "import('./js/room-page/chorus.mjs')"` 只加载代码，不动页面。
 */
import { lsGet, lsSet, fmtTime, isNum } from '../util.js';

import { CHORUS_LEN, chorusWindow } from '../chorus-core.js';   // 副歌循环放多长（两页一样）+ 副歌片段窗口（唯一口径）
// 封面地址：副歌是揭底**之后** ⇒ 封面该在（跟揭底那一刻写的是同一条地址，见 cover-url.mjs）
import { coverUrl } from './cover-url.mjs';
import { setTip } from '../tips.mjs';

// 「暂停副歌 / 继续播放副歌」这两颗图标（ADR-0022：它从副歌面板搬到歌名容器右上角，
// 跟「报错」并排 —— 所以它得是图标，不是原来那个带字的次要按钮）。
const PAUSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 5.5v13M14.5 5.5v13"/></svg>';
const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 5.6l10.5 6.4L8 18.4z"/></svg>';

// 装副歌这一段时给播放器的歌曲信息：揭底之后服务端都给了（曲名 / 歌手 / 专辑 / 年代）。
// 年代一定要带上：播放器的年代徽章是从这里写的，缺了它每次装副歌都会先写一次
// 「年代未知」，要等 250ms 那一拍才补回来（GTS-10）。
// 专辑一起带上：播放器把「专辑 · 年代」写在同一格里，只给年代会让这一格先少一段专辑名。
function chorusSongMeta(s) {
  return {
    title: s.song ? s.song.title : '',
    artist: s.song ? s.song.artist : '',
    album: s.song ? (s.song.album || '') : '',
    year: Number((s.song && s.song.year) || s.songYear) || 0,
  };
}

export function createChorusRuntime({ mode = 'solo', els, hooks = {}, song = null } = {}) {
  const h = hooks;
  // mode 只跟 createRoomPage 保持签名对称：这里**不给它开 if (mode === 'bid') 的后门**，
  // 两页的差异一律从 hooks 递进来（见文件头的说明）。
  void mode;

  // —— 这一份的看门狗状态（每个实例各持一份，绝不落成模块级 let）——
  let chorusKickAt = 0;      // 下次允许拉起副歌的时刻（拉起一次歇 1.5 秒，别反复起播）
  let chorusKicking = false; // 正在拉起副歌
  // 这一首的副歌片段切不出来过（400 / 502）→ 这一首回落整首，不再反复试（只回落一次）
  const clipBroken = new Set();

  const player = () => (h.getPlayer ? h.getPlayer() : null);
  const state = () => (h.getState ? h.getState() : null);
  const audioEl = () => (h.getAudio ? h.getAudio() : null);
  const isPaused = () => (h.isChorusPaused ? !!h.isChorusPaused() : false);
  const setPaused = (v) => { if (h.setChorusPaused) h.setChorusPaused(!!v); };
  const isSettleStopped = () => (h.isSettleStopped ? !!h.isSettleStopped() : false);
  const setSettleStopped = (v) => { if (h.setSettleStopped) h.setSettleStopped(!!v); };
  // —— 「暂停」是一个有优先级的显式状态 ——
  //   1) 不靠 audio.paused 反推（它会被异步改：迟到的定时器一响就变回 false）；
  //   2) 用户按了「暂停」，这一轮副歌就不许再被拉起来：250ms 的 tick、房间副歌同步、
  //      看门狗、迟到的定时器都算；
  //   3) 恢复只有一条路：用户按「继续」（按钮或 Ctrl+Shift+空格）。
  let pausedSongId = '';    // 用户按暂停时所在的那首歌（换歌就作废）
  let chorusSongId = '';    // 现在这一轮副歌是哪首歌
  let gateOn = false;       // 闸门装到播放器上了没有

  const curSongId = () => {
    const st = state();
    return (st && st.songId) || '';
  };

  // 用户的「暂停」现在还成立吗？
  // 只对「用户按暂停时所在的那首歌的副歌」成立：换了歌、或已经不在副歌阶段了，就算了。
  function pauseHolds(songId) {
    if (!isPaused()) return false;
    const id = songId === undefined ? curSongId() : (songId || '');
    if (!id) return true;                                  // 歌号还没出来：先按住这一轮副歌
    if (pausedSongId && pausedSongId !== id) return false;  // 换歌了：上一次的暂停作废
    const st = state();
    const inChorus = !!(st && (st.phase === 'chorus' || (h.settledIsChorus && h.settledIsChorus(st))));
    return inChorus;
  }

  // 用户按了「暂停」：记下是按在哪一首上（换歌就作废）
  function markPaused() {
    pausedSongId = curSongId() || chorusSongId;
    setPaused(true);
  }

  // 解除暂停（用户按了「继续」，或这一轮副歌已经过去了）
  function clearPaused() {
    pausedSongId = '';
    setPaused(false);
  }

  // 把「暂停」接到播放器上：闸门关着的时候，播放器自己不许出声
  // （tick / 房间副歌同步 / 看门狗 / 迟到的定时器都要从这儿过）
  function ensureGate() {
    if (gateOn) return;
    const pl = player();
    if (!pl || !pl.setPlayGate) return;
    pl.setPlayGate(() => !pauseHolds());
    gateOn = true;
  }

  // 副歌起点算出来之前，别让服务端干等：本地先算，算出来报给服务端
  // （阶段 8 切片层例外：片段模式下起点只认服务端的 ?info=1，客户端不许为算起点拉整首）
  async function prefetchChorus(s) {
    if (!s || !s.songId) return;
    // 这一首的切片状态（跟 playChorusForRoom 读的是同一份 clipPlans）：
    //   clip === true  → 片段模式：副歌起点只认服务端的 ?info=1，客户端不许为算起点拉整首
    //   clip === false → 服务端没 ffmpeg（`server/SPEC.md`「降级三态」一节的降级态）：保留整首兜底
    //   状态未知       → 这一首还没问回来，**或问过没问到**（`clipPlans` 里没有这一首）：
    //                    本地不算副歌，等服务端（不猜起点）
    const plan = (song && song.clipPlanFor) ? song.clipPlanFor(s.songId) : null;
    if (!plan || plan.clip !== false) return;
    // 服务端已经知道这一首的副歌起点了（别人算过 / sqlite 里存着）：不用再下载一遍去算
    if (isNum(s.chorusAt)) return;
    const key = `guess-the-song.chorus.room.${s.songKey || s.songId}`;
    const cached = lsGet(key);
    if (cached && isNum(cached.at)) {
      if (!isNum(s.chorusAt)) await h.api(`/api/room/${s.id}/chorus`, { at: cached.at });
      return;
    }
    try {
      const src = `/api/room/${s.id}/audio?song=${encodeURIComponent(s.songId)}`;
      // fetchSrc 跟播放那次是同一个地址：整首已经拉下来了就直接用，不再下一遍
      const fake = { rel: `room:${s.songKey || s.songId}`, src, fetchSrc: src, title: s.songId, total: s.songDuration || 0 };
      const pl = player();
      const r = pl ? await pl.analyzeChorus(fake, true) : null;
      if (r && isNum(r.at)) {
        lsSet(key, { at: r.at, at_time: Date.now() });
        await h.api(`/api/room/${s.id}/chorus`, { at: r.at });
      }
    } catch { /* 算不出来就算了 */ }
  }

  // 服务端还没算出来时它一直在那儿等；超时就当「没有」（返回 NaN）
  function waitChorusAt(id, timeout) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const st = state();
        if (st && st.id === id && isNum(st.chorusAt)) { clearInterval(iv); resolve(st.chorusAt); }
        else if (Date.now() - t0 > timeout) { clearInterval(iv); resolve(NaN); }
      }, 300);
    });
  }

  async function playChorusForRoom(s) {
    ensureGate();
    // 用户按了暂停：这一轮副歌不再被拉起来（tick / 房间同步 / 看门狗都算）
    if (pauseHolds(s.songId)) return;
    // 换到别的歌了：上一次那个暂停作废（暂停只对当时那一首有效）
    if (isPaused()) clearPaused();
    chorusSongId = s.songId || '';
    setSettleStopped(false);
    const src = `/api/room/${s.id}/audio?song=${encodeURIComponent(s.songId)}`;
    // 副歌在揭底**之后** ⇒ 封面该在这一刻就挂上（封面归播放器管，见 js/room-page/SPEC.md）。
    // 以前这里写死空串（"等揭底时再取"），于是装副歌那一刻把封面清掉、揭底那一刻再挂上
    // ⇒ 同一首歌的封面被取两次；现在地址跟揭底那处逐字相同（cover-url.mjs），
    // 封面由播放器按地址去重 ⇒ 揭底与装歌各叫一次也只请求一次。
    const art = coverUrl(s.id, s.songId);
    document.body.classList.remove('guess');
    // —— 片段模式（阶段 8 · S8-5）——
    // 这一首能不能切片、副歌起点在哪，服务端 ?info=1 已经答过了（song.mjs 问过，记在 clipPlans 里）。
    // 副歌起点**只认这一个来源**：在这儿再算一遍，窗口就会跟预取那一段对不上，
    // 浏览器缓存命不中，同一段音频白下一遍（G2「一首歌 ≤2 个片段」直接破）。
    const plan = (song && song.clipPlanFor) ? song.clipPlanFor(s.songId) : null;
    let win = (plan && plan.clip && !clipBroken.has(s.songId)) ? chorusWindow(plan.chorusAt) : null;
    // 这一首**问过、没问到**（unknown，song.mjs 的 clipUnknownFor）：本局没人会报它的副歌起点
    //（客户端只报 ?info=1 问回来的，服务端也不会自己推进 room 状态）⇒ 不进 waitChorusAt
    //（那会白等 20 秒），按「本地不算副歌、等服务端」走。
    const unknown = !!(song && song.clipUnknownFor && song.clipUnknownFor(s.songId));
    // 「问到了、但副歌起点算不出来」也是**没人会报**的那一态：
    // 服务端分析失败时回的就是 `{clip:true,total:null,chorusAt:null}`（`server/clip.mjs`）⇒
    // 这一局没人会报它的 chorusAt ⇒ 等 20 秒必然是空的 ⇒ 跟 unknown 一样**不等**。
    const noChorus = unknown || !!(plan && plan.clip && !win);
    // 服务端还没算出来时 s.chorusAt 是 null —— 必须当成「不知道」，
    // 用全局 isFinite() 判断会把 null 当成 0，于是副歌永远从 0000 开始播。
    let atSec = isNum(s.chorusAt) ? s.chorusAt : NaN;
    // 片段模式：?info=1 已经给了副歌起点 → 不用干等服务端（整首模式才等那 20 秒）
    if (!isNum(atSec) && win) atSec = plan.chorusAt;
    if (!isNum(atSec) && !noChorus) {
      h.setStatus('正在找副歌…');
      atSec = await waitChorusAt(s.id, 20000);
    }
    if (!isNum(atSec)) {
      const cached = lsGet(`guess-the-song.chorus.room.${s.songKey || s.songId}`);
      if (cached && isNum(cached.at)) atSec = cached.at;
    }
    let found = true;
    if (!isNum(atSec)) { atSec = 0; found = false; }
    const pl = player();
    // 服务端记的歌长来自标签，可能是错的（标签写的 3:32，真歌 4:14）：
    // 副歌起点超出它就会被播放器拒掉，副歌干脆不响 —— 所以按真实长度夹一下
    const totalSec = Math.round(Number(s.songDuration) || (pl && pl.song && pl.song.total) || 0);
    // 片段模式：atSec 就是服务端给的那个副歌起点，窗口已经按它算好了 ——
    // 这里再夹一下就把窗口改掉了，缓存又命不上了（整首模式才夹）
    if (!win && totalSec > 0 && atSec > totalSec - 1) atSec = Math.max(0, totalSec - 1);
    // 这一首已经装在播放器里了（猜歌阶段装的）：别再装一遍 —— 再设一次 src 会让浏览器
    // 把封面重取一遍、把媒体请求重开一遍，副歌要等它 metadata 就绪才出声。
    // 片段模式另有一套判据：比的是「片段窗口」，不是「整首地址」——
    // 片段模式下 pl.song.fetchSrc 记的是**整首**地址，拿它比会每次都判成「没装过」，
    // 于是每轮都重装一次（媒体请求重开、封面重取，副歌开头一卡）；同一个窗口就该命中。
    const loadedSrc = pl && pl.song ? (pl.song.fetchSrc || pl.song.src) : '';
    if (win && pl) {
      // 片段模式：只取副歌这一段（?t=&d=），整首一个字节都不下（`js/room-page/SPEC.md`「问题与验收判据」一节 G1）
      const clipSrc = pl.clipSrcFor(src, win.t, win.d);
      const same = pl.clip && pl.clip.t === win.t && pl.clip.d === win.d;
      if (!same) {
        try {
          await pl.setExternalSong({
            ...chorusSongMeta(s), art, src: clipSrc, total: (plan && plan.total) || 0
          }, { clip: win });
        } catch (e) {
          // 降级：这一段切不出来（400 / 502）→ 这一首改放整首，**只回落这一次**
          console.info('[clip] 副歌这一段切不出来，改放整首：', String((e && e.message) || e));
          clipBroken.add(s.songId);
          win = null;
          await pl.setExternalSong({
            ...chorusSongMeta(s), art, src, total: (plan && plan.total) || 0
          });
        }
      }
    } else if (loadedSrc !== src) {
      // 整首路径（这一首切不了 / 副歌起点未知）：装法照旧，只是把歌曲信息带上
      //（曲名 / 歌手 / 专辑 / 年代）——播放器会把它们写进信息区，年代缺了会闪一下（GTS-10）
      if (pl) await pl.setExternalSong({
        ...chorusSongMeta(s), art, src, total: 0
      });
      else console.warn('[room] player 未就绪，跳过装副歌片段');
    }
    // 片段模式：这一段从**副歌本体起点**播（`js/room-page/SPEC.md`「播放器接口」一节 P5：请求那一个片段并从头播）：
    // 播放区间 = [chorusAt, chorusAt + CHORUS_LEN)，from 一律取 plan.chorusAt（服务端 ?info=1 给的
    // 那个副歌起点），不是片段窗口起点 win.t —— PRE_ROLL 的语义是「片段窗口的前置余量，
    // **不属于播放区间**」：win.t 可以更早（片段要早一点到，播放从副歌本体开始）。
    // 播放器会自己减掉 mediaBase 换算成 <audio> 里的位置（js/player.js mediaTime()）——
    // 这里**不许**再减一次、也不许再加一次。
    // 整首模式：还是原来的歌内起点（hooks.chorusFrom 的取整口径不变）。
    const from = win ? plan.chorusAt : (h.chorusFrom ? h.chorusFrom(atSec) : atSec);
    h.setStatus(found
      ? `副歌从 ${fmtTime(from)} 开始，循环放这 ${CHORUS_LEN} 秒`
      : `没算出这首歌的副歌，从头循环放这 ${CHORUS_LEN} 秒`);
    // 和拍卖模式一样：副歌这 45 秒循环放，直到大家都准备好开始下一首。
    // 最后一首不循环：放完这一遍就停（结算会盖上来，没有「下一首」可等）
    // 出声之前再查一次暂停：上面等副歌起点可能等了很久，用户可能在这期间按了暂停
    if (pauseHolds(s.songId)) return;
    if (pl) pl.playSegmentAt(from, CHORUS_LEN, '副歌', {
      repeat: () => {
        const st = state();
        return !!(st && (st.phase === 'chorus' || (h.settledIsChorus && h.settledIsChorus(st)))
          && !isPaused() && !st.lastRound);
      }
    });
    else console.warn('[room] player 未就绪，跳过播放副歌');
  }

  // 副歌这一段是循环的（和拍卖模式一致）：被按停了就再点一次。
  // 最后一首例外：只放一遍，放完就停在那儿（结算已经盖上来）
  function ensureChorusLoop(s) {
    ensureGate();
    if (!s || s.phase !== 'chorus' || s.lastRound) return;
    if (isPaused()) return;                    // 自己按了暂停，就别自动续播
    if (isSettleStopped()) return;             // 结算里已经点了表态，别再响
    if (s.nextSongAt || s.awaitingLoad) return;
    if (chorusKicking) return;
    const audio = audioEl();
    const pl = player();
    if (!pl || !pl.song || !audio) return;
    if (!audio.paused && pl.seg) return;
    const now = Date.now();
    if (now < chorusKickAt) return;
    chorusKickAt = now + 1500;
    chorusKicking = true;
    playChorusForRoom(s).catch(() => {}).finally(() => { chorusKicking = false; });
  }

  // 副歌里的「暂停 / 继续」：只作用在本机（各人想停就停，互不影响）
  function syncChorusPauseBtn() {
    if (!els.btnChorusPause) return;
    const st = state();
    const inChorus = !!(st && st.phase === 'chorus');
    els.btnChorusPause.hidden = !inChorus;
    if (!inChorus) return;
    // 文案只认显式的暂停标记：audio.paused 会被异步改（迟到的定时器一响就变回 false），
    // 拿它反推会把「继续」显示错
    const paused = isPaused();
    // 这颗是图标钮了（ADR-0022）⇒ 换图标，不换文字
    const want = paused ? 'play' : 'pause';
    if (els.btnChorusPause.dataset.pauseIcon !== want) {
      els.btnChorusPause.dataset.pauseIcon = want;
      els.btnChorusPause.innerHTML = paused ? PLAY_ICON : PAUSE_ICON;
      els.btnChorusPause.setAttribute('aria-label', paused ? '继续播放副歌' : '暂停副歌');
    }
    // 键位不用写在这里：按钮提示会从键位表里带上徽章（ADR-0020）
    setTip(els.btnChorusPause, paused ? '继续放这段副歌' : '暂停这段副歌');
  }

  // 副歌里的「继续」：从暂停处接着放。
  // **恢复只有这一条路**（标志只在这儿清）—— 页面那颗按钮与系统媒体控制（锁屏）
  // 都走它，两边才是同一个状态（ADR-0021）。
  function resumeChorus() {
    const st = state();
    if (!st || st.phase !== 'chorus') return false;
    const pl = player();
    const audio = audioEl();
    if (!pl || !pl.song || !audio) return false;
    clearPaused();               // 恢复只有这一条路：用户按「继续」
    const pr = audio.play();
    if (pr && typeof pr.catch === 'function') {
      pr.catch(() => {
        // 浏览器把「继续」拦下了（自动播放策略：锁屏上按的那一下算不算用户手势，
        // 各家不一样）—— 说清楚，别让人以为已经放上了
        if (h.setStatus) h.setStatus('浏览器拦下了自动播放：点一下页面上的「继续」');
      });
    }
    if (els.platter) els.platter.classList.toggle('playing', !audio.paused);
    syncChorusPauseBtn();
    return true;
  }

  // 副歌里的「暂停」：显式标记 + 真的把音频停住
  function pauseChorus() {
    const st = state();
    if (!st || st.phase !== 'chorus') return false;
    const pl = player();
    const audio = audioEl();
    if (!pl || !pl.song || !audio) return false;
    markPaused();                // 记下是按在哪一首上（换歌就作废）
    audio.pause();
    if (els.platter) els.platter.classList.toggle('playing', !audio.paused);
    syncChorusPauseBtn();
    return true;
  }

  // 页面那颗按钮：点一下切换。按显式的暂停标记判，不看 audio.paused ——
  // 循环换段的那一瞬间音频正好是暂停的，用 audio.paused 判会把「暂停」点成「继续」
  function toggleChorusPause() {
    if (isPaused()) resumeChorus();
    else pauseChorus();
  }

  // 副歌这一段是「听出这首歌」用的：音量压到猜歌时的一半
  function syncChorusVolume(s) {
    const target = s && (s.phase === 'chorus' || s.settled) ? 0.5 : 1;
    const audio = audioEl();
    if (audio && Math.abs(audio.volume - target) > 0.01) audio.volume = target;
  }

  // 同一首歌换到下一段：委托给歌曲运行时（那边才有 segmentAt / 开播时刻那套算式）
  function resumeSegment(s) {
    if (!song || !song.resumeSegment) return;
    return song.resumeSegment(s);
  }

  return {
    prefetchChorus,
    waitChorusAt,
    playChorusForRoom,
    ensureChorusLoop,
    syncChorusPauseBtn,
    toggleChorusPause,
    // 系统媒体控制（锁屏）要的那几个口子：暂停 / 继续 / 现在是不是暂停着（ADR-0021）
    pauseChorus,
    resumeChorus,
    isPaused,
    syncChorusVolume,
    resumeSegment,
  };
}
