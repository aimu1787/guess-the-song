/* 房间聊天框：服务端聊天 + 日志 + 本页自己的状态行，按时间排好写进去。
 *
 * 容器和「我是谁」都由入参给（els.chatGame / pid），模块里不留页面全局。
 * 两页的唯一差别是拍卖页会给说话人的名字挂上队伍色（.who.red / .who.blue），
 * 用 withSide 显式开关，不在模块里判断模式。
 */
import { escapeHtml } from './dom.mjs';

/* 本地状态行与提示条都在 toast 实例里（阶段 2d 起不再落成模块级）：
 * 页面把自己的 toast 实例递进来（hooks.toast），本模块不自己造一个 ——
 * 造出来的那个和页面那个不是同一份状态行。 */
export function renderChat(s, { els, pid, withSide = false, toast }) {
  const localStatus = (toast && toast.localStatus) || [];
  const items = [];
  for (const c of ((s && s.chat) || [])) items.push({ at: c.at || 0, chat: c });
  // quiet 的那些日志只用来触发音效（准备 / 取消准备要广播给整个房间），不写进聊天
  for (const l of ((s && s.log) || [])) if (!l.quiet) items.push({ at: l.at || 0, log: l });
  for (const l of localStatus) items.push({ at: l.at, sys: l });
  items.sort((a, b) => a.at - b.at);
  // 有新消息 → 右下角横条提示一下，点一下就打开聊天窗口
  if (toast) toast.maybeToast(items, { els, pid });
  if (!items.length) { els.chatGame.innerHTML = '<div style="opacity:.45">还没有人说话</div>'; return; }
  els.chatGame.innerHTML = items.slice(-120).map((it) => {
    if (it.log) return `<div class="sys ${it.log.cls || ''}">${escapeHtml(it.log.text)}</div>`;
    if (it.sys) return `<div class="sys ${it.sys.cls || ''}">${escapeHtml(it.sys.text)}</div>`;
    const who = withSide ? `who ${it.chat.side || ''}` : 'who';
    return `<div class="${it.chat.playerId === pid ? 'mine' : ''}"><span class="${who}">${escapeHtml(it.chat.name)}：</span>${escapeHtml(it.chat.text)}</div>`;
  }).join('');
  els.chatGame.scrollTop = els.chatGame.scrollHeight;   // 新的在最下面
}
