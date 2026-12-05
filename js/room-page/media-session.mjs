/* media-session.mjs —— 房间页的系统媒体控制（锁屏 / 控制中心 / 耳机按键）。
 *
 * 房间页跟单机页共用 js/player.js，也就共用播放器那一套 mediaSession 动作：
 * 暂停 → stopPlayback()、下一首 → nextSong()（房间里没有 els.next，会抛）。
 * 那套在单机页是对的，搬到房间页全错位 ⇒ 房间页往播放器里递一套自己的动作
 *（js/player.js 的 setMediaActions），语义见 ADR-0021：
 *
 *   ① 只有副歌阶段有反应：别的相位按了不响（音频照放、不弹提示）；
 *   ② 暂停 / 继续 = 页面上那颗「暂停副歌」按钮的同一个显式状态（从暂停处接着放）；
 *   ③ 停止 = 暂停（同一个状态，还能恢复）；
 *   ④ 下一首 = 房间里那颗「进入下一首」，只做「准备」这一个方向；
 *   ⑤ 上一首不提供（房间里没有「上一首」）。
 *
 * 「播放 / 暂停 / 停止」这三个键任何相位都注册（不注册的话浏览器会接管那个键的
 * 默认动作，可能把正在响的音频停掉）；「下一首」那个键只在副歌阶段装
 *（别的相位它不该出现）。
 *
 * 纯逻辑：不碰 DOM、不碰浏览器 ⇒ 可以直接在 node 里测。
 */
import { readyInfo } from './ready-action.mjs';

export function createMediaSession({
  getState = () => null,
  getPid = () => '',
  getRoomId = () => '',
  api = () => {},
  chorus = null,          // { isPaused(), pause(), resume() } —— 副歌运行时的那一套
  hooks = {},             // { soloSideOf } —— 房里的人从哪拿（两页不一样）
  setActions = () => {},  // 把动作表递进播放器（js/player.js 的 setMediaActions）
} = {}) {
  // 「副歌阶段」＝ phase === 'chorus'（跟页面上那颗「暂停副歌」按钮露不露是同一个口径：
  // 结算画面虽然还响着副歌，但那已经是结算了，按钮也不在那儿 ⇒ 不算）
  const inChorus = (s) => !!(s && s.phase === 'chorus');

  // 锁屏上的「继续」：从暂停处接着放（标志只有副歌运行时那半个 resumeChorus 会清）
  function onPlay() {
    if (!inChorus(getState())) return;
    if (!chorus || !chorus.isPaused()) return;   // 已经在放了
    chorus.resume();
  }

  // 锁屏上的「暂停」：跟页面那颗按钮是同一个显式状态
  function onPause() {
    if (!inChorus(getState())) return;
    if (!chorus || chorus.isPaused()) return;
    chorus.pause();
  }

  // 锁屏上的「停止」：副歌阶段就是暂停（还能恢复）
  function onStop() {
    onPause();
  }

  // 锁屏上的「下一首」：房间里那颗「进入下一首」，只做「准备」这一个方向
  function onNext() {
    const s = getState();
    if (!inChorus(s)) return;
    const info = readyInfo(s, getPid(), hooks);
    if (!info.canPrepare) return;      // 准备好了 ⇒ 当没按
    const room = getRoomId();
    if (!room) return;
    api(`/api/room/${room}/ready`, { ready: true });
  }

  // 动作表：相位变了要重装（不重装的话 UA 上那个「下一首」键不会自己消失）
  function tableFor(s) {
    return {
      play: onPlay,
      pause: onPause,
      stop: onStop,
      previoustrack: null,                       // 房间里没有「上一首」
      nexttrack: inChorus(s) ? onNext : null,     // 别的相位：把那个键藏掉
    };
  }

  let installed = '';   // 已经装上去的是哪一套（'chorus' / 'other'）
  function apply(key, s) {
    installed = key;
    setActions(tableFor(s));
  }

  // 装上第一套（页面一装配好就装 —— 播放器自带的那套是单机页的，在房间里会抛错）
  function install(s) {
    const st = s || getState();
    apply(inChorus(st) ? 'chorus' : 'other', st);
  }

  // 每份快照都过一下：相位变了就换一套动作
  function sync(s) {
    const key = inChorus(s) ? 'chorus' : 'other';
    if (key === installed) return false;
    apply(key, s);
    return true;
  }

  return { install, sync, tableFor, inChorus };
}
