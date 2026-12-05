// 播放模式：猜歌模式（含子选项：藏起歌曲信息 / 随机起始时间）与普通播放随机。
// 猜歌模式和普通播放随机互斥；单机模式页和房间版页面共用这一份。
import { lsGet, lsSet } from './util.js';
import { isHotkey } from './hotkeys.mjs';

export const LS_GUESS = 'guess-the-song.guess';             // 子选项：藏起歌曲信息
export const LS_GUESS_AUTO = 'guess-the-song.guess-auto';   // 猜歌模式
export const LS_RAND_START = 'guess-the-song.random-start'; // 子选项：随机起始时间
export const LS_SHUFFLE = 'guess-the-song.shuffle';         // 普通播放随机（整曲连着放）

export function createGuessModes(opts) {
  const player = opts.player;
  const els = opts.els;
  const setStatus = opts.setStatus || (() => {});

  const m = {
    guessModeOn: false,   // 猜歌模式（与「普通播放随机」互斥）
    hideInfoOn: false,    // 子选项：藏起歌曲信息
    randStartOn: false,   // 子选项：随机起始时间
    shuffleOn: false,     // 普通播放随机：整曲连着放
    durBeforeShuffle: null,
  };

  // 猜歌模式：藏起歌曲信息让人猜；下面两个开关是它的子选项
  function setGuessMode(on, save) {
    on = !!on;
    m.guessModeOn = on;
    document.body.classList.toggle('guessmode', on);
    els.modeGuess.classList.toggle('on', on);
    els.modeGuess.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (save !== false) lsSet(LS_GUESS_AUTO, on ? '1' : null);
    if (on) {
      if (m.shuffleOn) setShuffleMode(false);        // 互斥：普通播放随机要关掉
      if (save !== false) setHideInfo(true);        // 打开猜歌模式默认把信息藏起来
      if (player.song) setStatus('猜歌模式：藏起歌曲信息让人猜');
    } else if (player.song && !m.shuffleOn) {
      setStatus('');
    }
    applyGuessVisibility();
    player.updateDocTitle();
    player.renderTimeline();
    player.syncHeadToSeg();
  }

  // 子选项：显示/隐藏歌曲信息（只有猜歌模式下才生效）
  function setHideInfo(on, save) {
    on = !!on;
    m.hideInfoOn = on;
    els.hideInfo.classList.toggle('on', on);
    els.hideInfo.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (save !== false) lsSet(LS_GUESS, on ? '1' : null);
    applyGuessVisibility();
    player.updateDocTitle();
    player.syncHeadToSeg();
  }

  // 子选项：随机起始时间（每次换歌都从随机时间开始，避开前 3 秒和最后 30 秒）
  function setRandomStart(on, save) {
    on = !!on;
    m.randStartOn = on;
    els.randStart.classList.toggle('on', on);
    els.randStart.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (save !== false) lsSet(LS_RAND_START, on ? '1' : null);
    if (on && player.song) applyRandomStart();
    player.syncHeadToSeg();
  }

  // 实际生效的“藏信息”状态：只有猜歌模式开了才可能藏（两个模式互斥）
  function applyGuessVisibility() {
    const hidden = m.guessModeOn && m.hideInfoOn;
    document.body.classList.toggle('guess', hidden);
    player.updateMediaSession();   // 猜歌模式下锁屏 / 控制中心的封面换成默认的，不剧透
  }

  // 随机起点：落在 [3 秒, 总时长 − 30 秒] 之间；歌太短就回到 0
  function applyRandomStart() {
    if (!player.song) return;
    const total = Math.max(0, player.song.playable || player.song.total || 0);
    const lo = 3, hi = total - 30;
    if (!(hi > lo)) { player.applyStartChange(0); return; }
    // 走 applyStartChange：指示条和唱针一起跟到新的起点
    player.applyStartChange(Math.floor(lo + Math.random() * (hi - lo)));
  }

  // 普通播放随机：像普通播放器那样，整曲连着放；起点 / 时长锁定
  function setShuffleMode(on, save) {
    on = !!on;
    m.shuffleOn = on;
    document.body.classList.toggle('shuffle', on);
    els.modeShuffle.classList.toggle('on', on);
    els.modeShuffle.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (save !== false) lsSet(LS_SHUFFLE, on ? '1' : null);
    if (on && m.guessModeOn) setGuessMode(false);     // 互斥：猜歌模式要关掉
    els.start.disabled = on || player.busy;
    els.dur.disabled = on || player.busy;
    els.chorus.disabled = on || player.busy;
    if (on) {
      m.durBeforeShuffle = els.dur.value;          // 记下原来的时长，关掉时还原
      player.resetStart();
      if (player.song) {
        const total = Math.max(1, Math.floor(player.song.total || 0));
        els.dur.max = String(total);
        els.dur.value = String(total);
      }
      player.syncDuration();
      player.renderTimeline();
      if (player.song) setStatus(m.hideInfoOn ? '随机播放：整曲连着放（已自动显示歌曲信息）' : '随机播放：整曲连着放，一首接一首');
    } else {
      if (m.durBeforeShuffle) { els.dur.value = m.durBeforeShuffle; m.durBeforeShuffle = null; }
      player.syncDuration();
      player.renderTimeline();          // 可播放区间回到"起点 + 时长"那一段
      applyGuessVisibility();           // 关掉随机播放后，回到用户自己的隐藏偏好
      if (player.song) setStatus('');
    }
    player.syncHeadToSeg();            // 播放区间变了：指示条跟到新区间开头
  }

  function bind() {
    els.modeGuess.addEventListener('click', () => setGuessMode(!m.guessModeOn));
    els.hideInfo.addEventListener('click', () => setHideInfo(!m.hideInfoOn));
    els.randStart.addEventListener('click', () => setRandomStart(!m.randStartOn));
    els.modeShuffle.addEventListener('click', () => setShuffleMode(!m.shuffleOn));

    // 点歌名或唱片也能切换“显示 / 隐藏歌曲信息”（隐藏时点一下就露出来）
    const toggleInfo = () => {
      const hidden = document.body.classList.contains('guess');
      if (hidden) setHideInfo(false);          // 现在藏着 → 露出来
      else { setGuessMode(true); setHideInfo(true); }  // 现在露着 → 藏起来（连猜歌模式一起开）
    };
    const toggleByClick = (el) => {
      if (!el) return;
      el.classList.add('clickable');
      el.setAttribute('role', 'button');
      el.setAttribute('tabindex', '0');
      el.title = '点一下显示 / 隐藏歌曲信息';
      el.addEventListener('click', toggleInfo);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleInfo(); }
      });
    };
    toggleByClick(els.title);
    toggleByClick(els.platter);

    // 快捷键：按 V 显示 / 隐藏歌曲信息（多人页没有这组开关，就不绑）
    // 键位查 js/hotkeys.mjs 那张表：按钮提示上的徽章与这里认的键同源（ADR-0020）
    document.addEventListener('keydown', (e) => {
      if (!isHotkey(e, 'machine.toggleInfo')) return;
      const t = e.target;
      const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
      e.preventDefault();
      toggleInfo();
    });
  }

  // 记住上次的开关状态（猜歌模式放最后：它和随机互斥）
  function restore() {
    setHideInfo((lsGet(LS_GUESS) || '') === '1', false);
    setRandomStart((lsGet(LS_RAND_START) || '') === '1', false);
    setShuffleMode((lsGet(LS_SHUFFLE) || '') === '1', false);
    setGuessMode((lsGet(LS_GUESS_AUTO) || '') === '1', false);
  }

  return {
    get guessModeOn() { return m.guessModeOn; },
    get hideInfoOn() { return m.hideInfoOn; },
    get randStartOn() { return m.randStartOn; },
    get shuffleOn() { return m.shuffleOn; },
    setGuessMode, setHideInfo, setRandomStart, setShuffleMode,
    applyGuessVisibility, applyRandomStart, bind, restore,
  };
}
