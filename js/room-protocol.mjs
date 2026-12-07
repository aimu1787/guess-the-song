/* 多人房间的规则常量：时长、人数、上限。
 *
 * 服务端（js/room.mjs → serve.mjs）与浏览器端多人页面（solo.html / bid.html）都从这里取，
 * 免得「服务端 3 秒倒计时、页面自己再抄一个 3」这种两份字面量慢慢漂移。
 * 这里只放常量（外加一个从毫秒派生的秒数），不 import 任何东西，浏览器和 Node 都能直接跑。
 */

export const GUESS_MS = 60000;       // 猜歌时限：1 分钟
export const BID_WINDOW_MS = 10000;  // 一队的出价窗口：10 秒（窗口里没出更低的价，猜歌权就归上一手）
export const FIRST_BID_MS = 20000;   // 旧的第一家出价时限（现在每队都是固定的 BID_WINDOW_MS 窗口）
export const COUNTDOWN_MS = 3000;    // 全员准备好后的开场倒计时
export const CLAIM_MS = 30000;       // 选起点的时限
export const MAX_ROUNDS = 3;         // 每首歌最多猜三轮
export const DEFAULT_SONGS = 10;     // 一局默认十首歌
export const SOLO_DEFAULT_SONGS = 21; // 单排模式一局默认二十一首
export const SOLO_DEFAULT_DUR = 3;   // 单排模式每首默认播 3 秒
// 单排模式不再有「最多几个人算结束」：房里在线的人都答对才结束这一首
// 等「歌长上报 + 在线的人都把音频取到本机」最多等这么久。以前是 12 秒，
// 慢网下 12 秒根本不够：音频还在路上就开赛，玩家对着「正在加载中」的时候本轮倒计时已经空跑了
export const SOLO_START_WAIT_MS = 60000;
// 一个房间至少要有这么多人（在线）才能开赛：只有房主一个人时，点了准备也不开始
export const MIN_PLAYERS = 2;
// 单排模式没有「选起点」这一步：服务端直接挑一段，并定好大家一起开播的时刻。
// 音频在倒计时那几秒里就装好了，所以「数完就出声」，不再多留一段预加载的缓冲
// （留着的话，顶栏计时器会把这几秒也算成竞猜时间，玩家看到的倒计时就不止 60 秒了）。
// 只有「歌长后知后觉地读出来、当场换一个片段」时才留一点点提前量给各端。
// 副歌里等「下一首都取下来」最多等这么久：有人一直报不上来就先换过去，
// 到了下一首再等他们（卡在副歌比多取一次音频更难受）。
export const AWAIT_LOAD_MS = 8000;
export const SOLO_SWITCH_LEAD_MS = 600;
// 换到一首歌的第一次播放时，出声前留的一点空白。
// **单排不用它了**（ADR-0037）：换歌的倒计时数完就出声，不再空一秒。
// 剩下的两处还在用：拍卖里「选完起始时间 → 出声」（页面先切过来，得给客户端一点安装时间），
// 以及 ADR-0018 的抢救（迟到的那个端把整轮挪到「现在 + 1 秒」）。
export const PLAY_GAP_MS = 1000;
// 单排模式的**猜歌时长档位**：一题多长（roundMs）、每段多长（segmentMs）。
// 段长 = 题长 ÷ 3 ⇒ 一题恒分 3 段（js/room/state.mjs 的 segmentCount 仍按比例推，
// 加一档节奏只要往这张表里加一行，别的地方一个数字都不用改）。
// 短：一题 30 秒、每 10 秒换一段；中：45 秒 / 15 秒；长：60 秒 / 20 秒（ADR-0023）。
export const SOLO_TEMPOS = {
  short: { roundMs: 30000, segmentMs: 10000 },
  mid: { roundMs: 45000, segmentMs: 15000 },
  long: { roundMs: 60000, segmentMs: 20000 },
};
// 档位的中文名与下拉次序：服务端与页面共用这一份（页面别另抄一份 30/45/60 —— 抄了就多一份可能对不上的真相）
export const SOLO_TEMPO_ORDER = ['short', 'mid', 'long'];
export const SOLO_TEMPO_NAMES = { short: '短', mid: '中', long: '长' };
export const SOLO_TEMPO_SHORT = 'short';
export const SOLO_TEMPO_MID = 'mid';
export const SOLO_TEMPO_LONG = 'long';
// 新建房的默认档位：中（45 秒）
export const SOLO_DEFAULT_TEMPO = SOLO_TEMPO_MID;
// 重播：谁喊了重播，就定一个大家一起开始播的时刻（留一点提前量给各端准备）
export const REPLAY_LEAD_MS = 1200;
// 拍卖模式：一次重播开始后，同队的人都要等这一段放完再加 2 秒才能再点（不然一排人连点就乱了）
export const REPLAY_LOCK_MS = 2000;
export const MAX_CHAT = 80;
// 表态窗口（ADR-0035）：结算浮层一出现就有这么长时间选「再来一局」还是「离开房间」。
// 到点还没选 ⇒ 当成选了「离开房间」（系统替他按那个按钮）。
// 为什么是 30 秒：一局猜完大家本来就在等结果，30 秒够读完两句提示、够想一下要不要再来；
// 再长就变成有人在结算页上挂着不动、整局卡在那儿。
export const REMATCH_WINDOW_MS = 30000;
