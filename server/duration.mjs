// 服务端自己拿歌长（ADR-0010）：抽到歌的那一刻就知道这一首多长 ⇒ 第一份 starting 快照就带 startAt
// ⇒ 客户端在开场倒计时里就能把第一段取回来（不必等 ?info=1 的往返：那一发要等服务端算完整首才准，
// 而「等倒计时结束才开始取第一段」正是今天观感上「开局慢半拍」的来源）。
//
// 两条来源，优先级固定：
//   ① **info 缓存**：这一首的 info 已经算过（整首解码 ⇒ **精确**的歌长），命中就是精确值；
//   ② **ffprobe 远程探测**：只读文件头（不发整首），快（实测 ~0.2s），但 **VBR-无 Xing 的 mp3 会偏小**
//      （实测 163 秒 vs 真歌 180 秒，约差 9%）⇒ 这是**估计值**，必须标出来。
//
// 估计值够用来定起点：起点落在 [3, 歌长-30]，偏小 ⇒ 起点仍在歌里（只是分布偏前一点）。
// 服务端自己等到的精确歌长会纠正它，但纠正**不换段**（否则猜到一半音乐会跳到别处，
// 见 js/room/actions-lobby.mjs 的 `duration` 动作）。
//
// 本模块顶层零副作用：只定义函数，不 spawn、不读文件（一切发生在显式调用时）。
import { spawn } from 'node:child_process';
import { basicAuth, davPathOf } from './dav-proxy.mjs';
import { cachedTotalFor } from './clip.mjs';

// 探测的超时：DAV 卡住时不能把开局拖住（超过这个数就当「不知道」，服务端自己在后台继续等精确值）。
const PROBE_TIMEOUT_MS = 2000;

// ffprobe 远程探一个音频文件的长度（秒）：只读文件头，不等整首下载完。
// 认证走 -headers（ffmpeg 的 http 协议选项）：URL 里带 userinfo 不行（WebDAV 服务端不认）。
// 探不出来（没装 ffprobe / DAV 报错 / 超时 / 时长为 0）⇒ 返回 0，调用方当「不知道」。
// 自签证书的 NAS 不用额外开关：ffprobe 的 -tls_verify 默认就是 false（不校验）。
export function probeRemoteDuration(ffprobePath, sess, rel, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  if (!ffprobePath || !sess || !sess.base || !rel) return Promise.resolve(0);
  const url = sess.base + davPathOf(rel);
  const args = ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1'];
  if (sess.user) args.push('-headers', `Authorization: ${basicAuth(sess.user, sess.pass)}`);
  args.push(url);
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let timer = null;
    const finish = (sec) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(sec);
    };
    let child;
    try {
      child = spawn(ffprobePath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      finish(0);
      return;
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已经退了 */ }
      finish(0);
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => finish(0));          // 没装 ffprobe / 权限不够
    child.on('close', () => {
      const sec = Number(String(out).trim());
      finish(Number.isFinite(sec) && sec > 0 ? Math.round(sec) : 0);
    });
  });
}

// 这一首多长（秒）：{ sec, estimated }。
//   info 缓存命中 ⇒ { sec, estimated: false }（精确值）；
//   ffprobe 探到 ⇒ { sec, estimated: true }（估计值，差几秒是常事）；
//   都没有 ⇒ { sec: 0, estimated: false }（「不知道」：服务端自己在后台继续等精确值，ADR-0046）。
export async function songDurationFor(ffprobePath, sess, rel, deps = {}) {
  // ① info 缓存（**精确值**：整首解码算出来的）：现在住在整曲缓存里（ADR-0045），
  //    认歌要带曲库身份 —— 同 rel 在两个曲库里是两首歌。
  const cached = deps.cachedTotalFor ? deps.cachedTotalFor(sess, rel) : cachedTotalFor(sess, rel);
  if (cached > 0) return { sec: cached, estimated: false };
  const probe = deps.probeRemoteDuration || probeRemoteDuration;
  const sec = await probe(ffprobePath, sess, rel);
  return sec > 0 ? { sec, estimated: true } : { sec: 0, estimated: false };
}
