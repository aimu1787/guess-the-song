// 音效：全部用 WebAudio 现场合成，不带任何音频文件
// （离线也能用，仓库里不用放素材；音量都很小，只当提示）
export function createSfx() {
  let ctx = null;
  let master = null;

  function ensure() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 3.0;    // 用户一路往上调：0.55 → 0.825 → 2.06 → 3.0
      // 放大到 2 倍以后三层叠起来的那个「厚重高音」可能超过 1.0，加一道限幅，别爆音
      if (typeof ctx.createDynamicsCompressor === 'function') {
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -3;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.15;
        master.connect(limiter);
        limiter.connect(ctx.destination);
      } else {
        master.connect(ctx.destination);
      }
    } catch {
      ctx = null;
    }
    return ctx;
  }

  // 浏览器要求「用户先动过」才允许出声：第一次点/按键时把 context 唤醒
  function unlock() {
    const c = ensure();
    if (c && c.state === 'suspended') c.resume().catch(() => {});
  }

  function tone({ freq, at = 0, dur = 0.12, type = 'sine', vol = 0.3, sweep = null }) {
    const c = ensure();
    if (!c || c.state !== 'running') return;
    const t0 = c.currentTime + at;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (sweep) osc.frequency.exponentialRampToValueAtTime(Math.max(20, sweep), t0 + dur);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain);
    gain.connect(master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  }

  return {
    unlock,
    get ready() { return !!ctx && ctx.state === 'running'; },
    // 答对（房间里所有人都听得到）：一声清亮的「叮」
    ding() {
      tone({ freq: 1046.5, dur: 0.5, vol: 0.26 });
      tone({ freq: 1318.5, at: 0.055, dur: 0.5, vol: 0.18 });
      tone({ freq: 2093, at: 0.11, dur: 0.42, vol: 0.1 });
    },
    // 猜错（只给自己听）：往下掉的两声
    error() {
      tone({ freq: 233, dur: 0.16, type: 'triangle', vol: 0.26, sweep: 175 });
      tone({ freq: 175, at: 0.15, dur: 0.24, type: 'triangle', vol: 0.22, sweep: 110 });
    },
    // 准备好了：往上的一小跳
    ready() {
      tone({ freq: 587, dur: 0.09, vol: 0.2 });
      tone({ freq: 880, at: 0.075, dur: 0.15, vol: 0.18 });
    },
    // 取消准备：往下的一小跳
    cancel() {
      tone({ freq: 523, dur: 0.09, vol: 0.18 });
      tone({ freq: 349, at: 0.07, dur: 0.14, vol: 0.16 });
    },
    // 放弃（房间里所有人都听得到）：一声往下掉的「叹气」——比「取消准备」低、也拖得更长，
    // 底下垫一点很轻的低音，听起来是「算了」而不是「往回退一步」
    giveUp() {
      tone({ freq: 392, dur: 0.26, type: 'triangle', vol: 0.22, sweep: 262 });
      tone({ freq: 196, at: 0.13, dur: 0.42, type: 'sine', vol: 0.2, sweep: 147 });
      tone({ freq: 92, at: 0.02, dur: 0.18, type: 'sine', vol: 0.12 });
    },
    // 有人进房间（房间里所有人都听得到）：往上两跳，比「准备」更亮、也更短，
    // 听感上像门口响了一下铃 —— 和「准备」的 587→880 区分得开
    join() {
      tone({ freq: 784, dur: 0.1, vol: 0.2 });
      tone({ freq: 1174.7, at: 0.085, dur: 0.18, vol: 0.17 });
    },
    // 有人离开：往下两跳，尾巴上垫一点很轻的低音，和「取消准备」（523→349）不是一回事
    leave() {
      tone({ freq: 440, dur: 0.12, type: 'triangle', vol: 0.19, sweep: 392 });
      tone({ freq: 330, at: 0.1, dur: 0.22, type: 'sine', vol: 0.17, sweep: 262 });
      tone({ freq: 220, at: 0.16, dur: 0.24, type: 'sine', vol: 0.1 });
    },
    // 倒计时每秒一下：880Hz
    tick() {
      tone({ freq: 880, dur: 0.07, type: 'square', vol: 0.14 });
    },
    // 数到 0 的那一下：比每秒的「嘀」更厚重的高音
    // （基音 E5 垫底 + 上面一个五度 + 一个八度，三个音一起收，比单音结实、也更「高」）
    go() {
      tone({ freq: 659.3, dur: 0.36, vol: 0.26 });
      tone({ freq: 987.8, at: 0.012, dur: 0.32, type: 'triangle', vol: 0.2 });
      tone({ freq: 1318.5, at: 0.024, dur: 0.28, vol: 0.14 });
    }
  };
}
