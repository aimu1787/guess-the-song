/* 房间这一首的「副歌运行时」（阶段 2b 建）：两页共用的副歌播放 / 看门狗 / 暂停继续。
 *
 * 这一份收走两页原来一字不差抄着的那些活儿：
 *   - 放副歌（playChorusForRoom）、副歌掉音后自动续播（ensureChorusLoop）；
 *   - 「暂停 / 继续」按钮与快捷键的那一套（syncChorusPauseBtn / toggleChorusPause）；
 *   - 副歌时把音量压到一半（syncChorusVolume）。
 *
 * 两页不一样的地方一律走 hooks —— 这里**不许**出现 if (mode === 'bid')：
 *   - 结算后算不算「还在副歌里」（settledIsChorus）。
 *
 * 副歌起点只有一个来源：服务端 ?info=1（`server/clip.mjs` 的分析结果）。
 * 客户端**不许**自己算（那要拉整首，ADR-0044 之后整首这条路已经没有了）。
 * 算不出起点 ⇒ 从歌内 0 秒起放同样长的一段（?t=0&d=45，server/SPEC.md 的 BL-62）。
 *
 * 播放器（player）与 <audio> 都在页面末尾才准备好，所以一律经
 * hooks.getPlayer() / hooks.getAudio() 现取现用；
 * 「自己按了暂停」「结算里点了表态」这两个开关留在页面上（页面自己的变量），
 * 这里经 hooks.isChorusPaused / setChorusPaused / isSettleStopped / setSettleStopped 读写。
 *
 * 顶层不碰 document / window / localStorage：
 * `node -e "import('./js/room-page/chorus.mjs')"` 只加载代码，不动页面。
 */
import { fmtTime } from '../util.js';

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
  // 这一首的副歌段切不出来过（400 / 502）⇒ 这一首不再试副歌段，
  // 直接放「歌内 0 秒起的那一段」（没有整首可退，ADR-0044）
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
    // 副歌起点**只认 ?info=1 问回来的那一个**（服务端算，客户端不许自己算）：
    // 在这儿再算一遍，窗口就会跟预取那一段对不上，浏览器缓存命不中，同一段音频白下一遍（G2「一首歌 ≤2 个片段」直接破）。
    // 客户端上报副歌起点那条链已删（ADR-0044）：整首要靠它算，服务器硬依赖 ffmpeg 之后不需要了。
    const plan = (song && song.clipPlanFor) ? song.clipPlanFor(s.songId) : null;
    // 这一首**问过、没问到**（unknown，song.mjs 的 clipUnknownFor）：副歌起点无从谈起 ⇒ 按「从 0 秒起」处理
    const unknown = !!(song && song.clipUnknownFor && song.clipUnknownFor(s.songId));
    const win = (plan && !plan.failed && !unknown) ? chorusWindow(plan.chorusAt) : null;
    // 要装的那一段：副歌窗口（有起点、且这一首的副歌段没切坏过），或 0 秒起 CHORUS_LEN 秒
    //（server/SPEC.md 的 BL-62：副歌都从歌内 0 秒起播 … 现取一段（?t=0&d=45），不重装整首）。
    const wantChorus = !!(win && !clipBroken.has(s.songId));
    let seg = wantChorus ? win : { t: 0, d: CHORUS_LEN };
    let from = wantChorus ? (Number(plan.chorusAt) || 0) : 0;
    const totalSec = Math.round(Number(s.songDuration) || 0);
    const pl = player();
    // 装这一段：只有片段（?t=&d=），整首一个字节都不下（`js/room-page/SPEC.md`「问题与验收判据」一节 G1）
    let loaded = false;
    if (pl) {
      // 同一段窗口**且同一首歌**已经装在播放器里了：别再装一遍 —— 再设一次 src 会让浏览器
      // 把封面重取一遍、把媒体请求重开一遍，副歌要等它 metadata 就绪才出声。
      // （片段模式下 pl.song.fetchSrc 记的是**整首地址**（stripClipParams 之后的那个），
      //   所以拿它跟 src 比就能分清「还是这一首」还是「上一首恰好窗口一样」。）
      const sameBase = !!(pl.song && (pl.song.fetchSrc || pl.song.src) === src);
      const same = sameBase && !!(pl.clip && pl.clip.t === seg.t && pl.clip.d === seg.d);
      if (same) {
        loaded = true;
      } else {
        try {
          await pl.setExternalSong({
            ...chorusSongMeta(s), art, src: pl.clipSrcFor(src, seg.t, seg.d),
            total: (plan && plan.total) || totalSec,
          }, { clip: seg });
          loaded = true;
        } catch (e) {
          console.info('[clip] 副歌这一段切不出来：', String((e && e.message) || e));
          // 没有整首可退（ADR-0044）⇒ 退到「歌内 0 秒起的那一段」；还是切不出来就这一轮不出声。
          if (wantChorus) {
            clipBroken.add(s.songId);
            seg = { t: 0, d: CHORUS_LEN };
            from = 0;
            try {
              await pl.setExternalSong({
                ...chorusSongMeta(s), art, src: pl.clipSrcFor(src, 0, CHORUS_LEN),
                total: (plan && plan.total) || totalSec,
              }, { clip: seg });
              loaded = true;
            } catch (e2) {
              console.info('[clip] 副歌这一段与 0 秒起的那一段都切不出来：', String((e2 && e2.message) || e2));
            }
          }
        }
      }
    } else {
      console.warn('[room] player 未就绪，跳过装副歌片段');
    }
    h.setStatus(!loaded
      ? '这一段取不到（这一题照常猜）'
      : (wantChorus
        ? `副歌从 ${fmtTime(from)} 开始，循环放这 ${CHORUS_LEN} 秒`
        : `没算出这首歌的副歌，从歌里 0 秒起放这 ${CHORUS_LEN} 秒`));
    // 播放区间：副歌从**副歌本体起点**播（`js/room-page/SPEC.md`「播放器接口」一节 P5：请求那一个片段并从头播）：
    // 播放区间 = [chorusAt, chorusAt + CHORUS_LEN)，from 一律取 plan.chorusAt（服务端 ?info=1 给的
    // 那个副歌起点），不是片段窗口起点 seg.t —— PRE_ROLL 的语义是「片段窗口的前置余量，
    // **不属于播放区间**」：seg.t 可以更早（片段要早一点到，播放从副歌本体开始）。
    // 播放器会自己减掉 mediaBase 换算成 <audio> 里的位置（js/player.js mediaTime()）——
    // 这里**不许**再减一次、也不许再加一次。
    // 没有副歌起点 ⇒ from = 0（从歌内 0 秒起放这一段）。
    // 和拍卖模式一样：副歌这 45 秒循环放，直到大家都准备好开始下一首。
    // 最后一首不循环：放完这一遍就停（结算会盖上来，没有「下一首」可等）
    // 出声之前再查一次暂停：上面等副歌起点可能等了很久，用户可能在这期间按了暂停
    if (pauseHolds(s.songId)) return;
    if (!loaded) return;              // 这一段没取到 ⇒ 这一轮不出声（这一题照常计时、照常能猜）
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
