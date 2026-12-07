/* 屏幕中央的倒计时遮罩，外加它自带的两声提示音。
 *
 * 秒数由服务端的 COUNTDOWN_MS 派生，不再在页面里抄一个 `COUNT_SEC = 3`。
 *
 * **这层只数倒计时**（ADR-0037）：加载中不再弹它 —— 不管是「这一首还没取到」
 * 还是「下一首还没取到」，一律不弹「正在加载中…」，不挡猜歌条，也不挡鼠标。
 * 音频没到位时用状态行写一句话（「音频还在加载…（照常猜）」）；
 * 服务端该等人齐还是等人齐（ADR-0017 / ADR-0018），但**页面不拿遮罩压着人**。
 */
import { COUNTDOWN_MS } from '../room-protocol.mjs';
import { clockSkewOf } from './clock.mjs';

const COUNT_SEC = COUNTDOWN_MS / 1000;   // 服务端 COUNTDOWN_MS / 1000

/* 「响到哪个数字了」是本页自己的游标：阶段 2d 起由**实例闭包**持有，
 * 每个页面实例各一份，不再落成模块级变量（SPEC 风险①：模块级游标跨文档串状态）。 */
export function createCountdown() {
  let countBeeped = 0;         // 上一次响过的倒计时数字（同一秒只响一次）
  let countZeroDone = false;   // 这一轮「数到 0」那一下响过没有

  function countBeep(digit, { sfx }) {
    // 3 / 2 / 1 各响一声一样的「嘀」；数字没了（数到 0）再响一声不一样的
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

  // 倒计时那一层遮罩。
  function showCountVeil(num, cap, { els, sfx, cancel = false } = {}) {
    const digit = /^[0-9]+$/.test(String(num || '')) ? Number(num) : 0;
    countBeep(digit, { sfx });
    els.countVeil.hidden = false;
    els.countNum.textContent = num;
    els.countCap.textContent = cap;
    els.btnCancelReady.hidden = !cancel;
  }

  function updateCountVeil(s, { els, sfx }) {
    // 「现在」一律用**服务端口径**（P9）：快照里的 deadline 是服务端时钟，拿本机时间
    // 直接减 ⇒ 差一个两端时钟差（客户端时钟慢 3 秒，倒计时就一直多 3 秒）。
    const now = Date.now() + clockSkewOf(s);
    const left = ((s && s.countdownUntil) || 0) - now;      // 开局前那 3 秒
    const nextLeft = ((s && s.nextSongAt) || 0) - now;      // 换下一首前那 3 秒
    // 数字最多 3：网络慢的时候服务端那条「3 秒后开始」会晚一点才到，
    // 直接用 ceil 会先闪一个 4 出来
    const digit = (ms) => String(Math.min(COUNT_SEC, Math.max(1, Math.ceil(ms / 1000))));
    // 正在开局（ADR-0045）：大家都准备好了 ⇒ 服务端在后台开局（曲库在验、歌在抽），
    // 这不到一秒里给一层遮罩，别让人以为页面卡了。
    // 这**不是** ADR-0038 说的「正在加载中…」：那一层是等**音频**、可能等很久、还会挡猜歌条；
    // 这一层是自己点的「准备」引起的短暂过渡（开局那 3 秒倒计时紧接着就来）。
    if (s && s.startingUp) {
      showCountVeil('', '正在开局…', { els, sfx, cancel: false });
      return;
    }
    if (left > 0) {
      showCountVeil(digit(left), '大家都准备好了，比赛开始', { els, sfx, cancel: true });
      return;
    }
    if (nextLeft > 0) {
      showCountVeil(digit(nextLeft), '即将进入下一首', { els, sfx, cancel: true });
      return;
    }
    // 数完了 ⇒ 收起这层。
    // **这里不再有「正在加载中」那一支**（ADR-0037）：
    //   · 猜歌阶段从来没有（ADR-0002）：猜歌的时候本机还没出声就靠状态行说一声，
    //     不弹遮罩、不挡猜歌条（弱网下那一挡就是十几秒不能猜）。
    //   · 开播前 / 换歌前也不弹：服务端会等人齐（ADR-0017 / ADR-0018），
    //     那是**服务端**的事；页面拿遮罩压着，只会把「还在等别人」演成「卡住了」，
    //     还会挡鼠标（弱网时换歌那几秒里连「取消准备」都点不着）。
    //   · 拍卖的出价 / 认领阶段同理：那儿的按钮必须点得到。
    countBeep(0, { sfx });   // 遮罩直接收起（没经过数字）也要响数到 0 那一声
    els.countVeil.hidden = true;
    els.btnCancelReady.hidden = true;
  }

  return { countBeep, showCountVeil, updateCountVeil };
}
