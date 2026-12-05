/* 封面地址只有这一处造。
 *
 * 揭底那一刻（`js/room-page/song.mjs`）与副歌装歌那一刻（`js/room-page/chorus.mjs`）
 * 都要报封面 —— 两处报出来的地址必须**逐字相同**：
 * 封面归播放器管（`player.setCover()`），它按地址去重（地址没变就不再请求），
 * 两处地址不一致 = 同一首歌的封面被取两次（线上看到的就是「点进入下一首后封面又转了一圈」）。
 *
 * 顶层零副作用：只是把两个参数拼成一条地址。
 */

/**
 * 房间这一首的封面地址。
 * @param {string} roomId 房间号（快照里的 id）
 * @param {string} songId 歌号（快照里的 songId）
 * @returns {string} 封面地址；缺房间号或歌号时返回空串（调用方据此「不写封面」）
 */
export function coverUrl(roomId, songId) {
  if (!roomId || !songId) return '';
  return `/api/room/${roomId}/cover?song=${encodeURIComponent(songId)}`;
}
