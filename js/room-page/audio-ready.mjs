/* 等 <audio> 真的能出声（readyState >= 2）的小工具。
 *
 * 页面里的 preloadPendingId / audioReadyFor 都是页面自己的游标（在 songRuntime 的闭包里），
 * 模块里不存页面状态。
 */

// 等 <audio> 真的能出声（readyState >= 2）再算「加载好」：只等元数据的话，
// 报完 loaded 服务端就开播，前几秒还是边下边听
export function waitCanPlay(audio, ms = 6000) {
  if (!audio || audio.readyState >= 2) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    let poll = 0;
    let timer = 0;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      audio.removeEventListener('canplay', onCanPlay);
      resolve(ok);
    };
    const onCanPlay = () => finish(true);
    audio.addEventListener('canplay', onCanPlay);
    poll = setInterval(() => { if (audio.readyState >= 2) finish(true); }, 100);
    timer = setTimeout(() => finish(audio.readyState >= 2), ms);
  });
}

// 「我这颗准备按钮」现在是什么状态（用来决定响「准备好了」还是「取消了」）
export function myReady(s, { pid }) {
  if (!s || !pid) return false;
  const sides = s.sides || {};
  const list = [].concat((sides.solo && sides.solo.members) || [], (sides.red && sides.red.members) || [],
                         (sides.blue && sides.blue.members) || []);
  const me = list.find((m) => m && m.id === pid);
  return !!(me && me.ready);
}
