/* 「本机这一首 / 下一首到底能不能出声」这几个判断，外加等 <audio> 能播的小工具。
 *
 * 页面里的 audioReadyFor / nextAudioReadyFor / preloadPendingId 都是页面自己的游标
 * （preloadRoomSong() 真正等到能播之后才置上），一律当入参传进来，模块里不存页面状态。
 * 两页原来各抄一份、逐字节相同。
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

export function myNextReady(s, { nextReadyFor }) {
  if (!s || !s.nextSongId) return false;
  return nextReadyFor === s.nextSongId;
}

// 「本机这一首真的能出声了吗」——readyFor 只在 preloadRoomSong() 真正等到能播之后才置上
export function myAudioReadyFor(s, { readyFor, preloadPendingId, audio }) {
  if (!s || !s.songId) return false;
  if (readyFor !== s.songId) return false;
  if (preloadPendingId && preloadPendingId === s.songId) return false;
  return !!audio && audio.readyState >= 2;
}

export function loadingPending({ state, preloadPendingId, playerSong, audio }) {
  const sid = (state && state.songId) || '';
  if (preloadPendingId && preloadPendingId === sid) return true;
  if (!playerSong) return true;
  // 已经出声了就不算「加载中」：否则这层遮罩会一直压着底下的猜歌条（点不到重播/放弃）
  if (audio && !audio.paused && audio.currentTime > 0) return false;
  return (audio && audio.readyState || 0) < 2;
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
