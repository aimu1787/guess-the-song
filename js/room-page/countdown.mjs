/* 屏幕中央的倒计时遮罩 / 「正在加载中」那一层，外加它自带的两声提示音。
 *
 * 秒数由服务端的 COUNTDOWN_MS 派生，不再在页面里抄一个 `COUNT_SEC = 3`。
 * 「本机这一首能不能出声」「下一首取好没有」是页面侧的概念（播放器与音频元素都在页面里），
 * 所以由入参 isAudioReadyFor / isNextReady 给，模块自己不认路。
 */
import { COUNTDOWN_MS } from '../room-protocol.mjs';
import { clockSkewOf } from './clock.mjs';

const COUNT_SEC = COUNTDOWN_MS / 1000;   // 服务端 COUNTDOWN_MS / 1000

/* 「响到哪个数字了」是本页自己的游标：阶段 2d 起由**实例闭包**持有，
 * 每个页面实例各一份，不再落成模块级变量（SPEC 风险①：模块级游标跨文档串状态）。
 * onlineCount / loadingText 是纯函数（只读快照），留在模块级。 */
export function createCountdown() {
  let countBeeped = 0;         // 上一次响过的倒计时数字（同一秒只响一次）
  let countZeroDone = false;   // 这一轮「数到 0」那一下响过没有

  function countBeep(digit, { sfx }) {
    // 3 / 2 / 1 各响一声一样的「嘀」；数字没了（数到 0 或切到「正在加载中」）再响一声不一样的
    if (digit > 0) {
      if (digit !== countBeeped) {
        countBeeped = digit;
        countZeroDone = false;
        sfx.tick();
      }
      return;
    }
    if (countBeeped > 0 && !countZeroDone) {
      countZeroDone = true;
      sfx.go();
    }
    countBeeped = 0;
  }

  // 倒计时 / 「正在加载中」共用的那层遮罩。num 为空表示不数数字。
  function showCountVeil(num, cap, { els, sfx, cancel = false, loading = false, soft = false } = {}) {
    const digit = /^[0-9]+$/.test(String(num || '')) ? Number(num) : 0;
    countBeep(digit, { sfx });
    els.countVeil.hidden = false;
    els.countVeil.classList.toggle('loading', !!loading);
    els.countVeil.classList.toggle('soft', !!soft);
    els.countNum.textContent = num;
    els.countCap.textContent = cap;
    els.btnCancelReady.hidden = !cancel;
  }

  function updateCountVeil(s, { els, sfx, isAudioReadyFor, isNextReady }) {
    // 「现在」一律用**服务端口径**（P9）：快照里的 deadline 是服务端时钟，拿本机时间
    // 直接减 ⇒ 差一个两端时钟差（客户端时钟慢 3 秒，倒计时就一直多 3 秒）。
    const now = Date.now() + clockSkewOf(s);
    const left = ((s && s.countdownUntil) || 0) - now;      // 开局前那 3 秒
    const nextLeft = ((s && s.nextSongAt) || 0) - now;      // 换下一首前那 3 秒
    // 数字最多 3：网络慢的时候服务端那条「3 秒后开始」会晚一点才到，
    // 直接用 ceil 会先闪一个 4 出来
    const digit = (ms) => String(Math.min(COUNT_SEC, Math.max(1, Math.ceil(ms / 1000))));
    if (left > 0) {
      showCountVeil(digit(left), '大家都准备好了，比赛开始', { els, sfx, cancel: true });
      return;
    }
    if (nextLeft > 0) {
      showCountVeil(digit(nextLeft), '即将进入下一首', { els, sfx, cancel: true });
      return;
    }
    // 音频没到位就挡在「正在加载中」：这一首还没到本机（或还在缓冲）时绝不开播，
    // 60 秒的计时也不会跑（服务端要等在线的人都报过「加载好」才进 guessing）
    // 换下一首时也一样：数完 3 秒还没取完，就一直停在上一首的副歌页面（服务端不换歌），
    // 这一层是半透明的，底下的副歌页面还看得见。
    // 数完 3 秒但还没进猜歌（服务端在等所有人的音频）= 一直是「正在加载中」；
    // 自己早就加载好、在等别人的那种也算（不然页面就干在那儿，看着像卡住）
    // 「还没开播」的几个阶段都算：慢网下倒计时数完就要立刻把这层顶上来，
    // 不能等 phase 变成 guessing 才显示（那中间会有一段什么都没有的空窗）。
    // 只在这些「还没开播」的阶段挡：进了猜歌页面以后就不再拿这层遮罩压着它
    //（慢网下猜歌页面里还要补数据也不再弹遮罩，免得点不到猜歌条）。
    // 数完 3 秒以后、真正开播之前的那几个阶段，一律挡住 —— 不看「我/大家都报过 loaded 没有」：
    // 报了 loaded 也不等于这一首马上能听（服务端还得等歌长、等别人），
    // 中间只要漏一秒，页面上就是「副歌没了、猜歌页还没来」的空窗。
    // starting（数完 3 秒、还没开播）一律挡住；拍卖的出价/认领阶段只在音频还没到位时挡，
    // 别把拍卖的界面糊住
    const prePlay = !!s && s.phase === 'starting';
    const prePlaySoft = !!s && (s.phase === 'bidding' || s.phase === 'claiming') && !isAudioReadyFor(s);
    // 换下一首的数完了、下一首还没换过去（服务端在等各端报「取好了」）= 同样挡着
    const nextWaited = !!s && s.phase === 'chorus' && !!s.nextSongAt && nextLeft <= 0;
    // 猜歌阶段**不再有加载遮罩**（ADR-0002）：猜歌的时候本机还没出声，
    // 改成状态行写一句「音频还在加载…（照常猜）」，不弹遮罩、不挡猜歌条。
    // （原来这里是 audioNotReady：猜歌阶段本机不能出声就一直挂着遮罩。
    //  弱网下那一层一挡就是十几秒不能猜，而且遮罩挡鼠标 —— 猜歌条点不着。
    //  到点还没取到的那一段按「跳过这一段」处理：题照常计时、照常能猜、计分不受影响。）
    const waitLoad = s && (prePlay || prePlaySoft || s.awaitingLoad
                           || (nextWaited && !isNextReady(s)));
    if (waitLoad) {
      // 换下一首时这一层要挡住鼠标（不能穿过去按副歌里的按钮），所以留一个「取消准备」的出口，
      // 免得网络慢的时候被这层卡着什么都点不了
      // soft：拍卖的出价/认领阶段不能挡（那儿要能点「出价」），其余加载场景一律挡住鼠标
      showCountVeil('', loadingText(s, nextWaited), {
        els, sfx, loading: true, cancel: nextWaited, soft: prePlaySoft && !s.awaitingLoad && !nextWaited,
      });
      return;
    }
    countBeep(0, { sfx });   // 遮罩直接收起（没经过「正在加载中」）也要响数到 0 那一声
    els.countVeil.hidden = true;
    els.countVeil.classList.remove('loading');
    els.btnCancelReady.hidden = true;
  }

  return { countBeep, showCountVeil, updateCountVeil };
}

// 房里在线几个人（两页原来各有一份，纯读快照）
export function onlineCount(s) {
  const sides = (s && s.sides) || {};
  const list = [].concat((sides.solo && sides.solo.members) || [], (sides.red && sides.red.members) || [],
                         (sides.blue && sides.blue.members) || []);
  return list.filter((m) => m && m.online).length;
}

// 「正在加载中…（2/3）」——人多的时候让等的人知道还差几个人；一个人玩就不带括号
export function loadingText(s, waitingNext = false) {
  const n = onlineCount(s);
  if (n < 2) return '正在加载中…';
  // 等下一首的时候数的是「下一首」那本账，别的阶段数的是这一首
  const raw = (s.awaitingLoad || waitingNext) ? Number(s.nextLoadedCount) : Number(s.loadedCount);
  return `正在加载中…（${Math.min(Math.max(0, raw || 0), n)}/${n}）`;
}
