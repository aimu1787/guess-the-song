/* 房间页共用的一份 DOM 选择器表（阶段 2a 建）：solo.html 与 bid.html 原来各写一份
 * 字面量（87 / 114 键，其中 83 键逐字相同），抽查对不上就是刷新回房会断的那种 bug。
 * 只出表，不碰 document：收集动作还是 js/room-page/dom.mjs 的 collectEls 干。 */
import { collectEls } from './dom.mjs';

/* 两页都有的 83 键 */
export const BASE_SELECTORS = {
  create: '#pageCreate',
  createErr: '#createErr',
  gateSub: '#gateSub',
  nameInput: '#nameInput',
  davBox: '#davBox',
  davUrl: '#davUrl',
  davUser: '#davUser',
  davPass: '#davPass',
  playlistBar: '#playlistBar',
  playlistSelect: '#playlistSelect',
  btnPlaylistManage: '#btnPlaylistManage',
  playlistHint: '#playlistHint',
  btnCreate: '#btnCreate',
  songCount: '#songCount',
  mhead: '#mhead',
  btnCopyLink: '#btnCopyLink',
  songChip: '#songChip',
  songProgress: '#songProgress',
  phase: '#phase',
  countdown: '#countdown',
  lobby: '#lobby',
  arena: '#arena',
  btnReady: '#btnReady',
  btnLeave: '#btnLeave',
  readyLine: '#readyLine',
  scoreBoard: '#scoreBoard',
  scoreList: '#scoreList',
  btnScoreOpen: '#btnScoreOpen',
  btnScoreToggle: '#btnScoreToggle',
  countVeil: '#countVeil',
  countNum: '#countNum',
  countCap: '#countCap',
  btnCancelReady: '#btnCancelReady',
  songCountView: '#songCountView',
  gateInfo: '#gateInfo',
  floatPanel: '#floatPanel',
  floatBody: '#floatBody',
  btnFloatToggle: '#btnFloatToggle',
  btnFloatOpen: '#btnFloatOpen',
  chatFormGame: '#chatFormGame',
  chatInGame: '#chatInGame',
  chatGame: '#chatGame',
  lobbyErr: '#lobbyErr',
  davState: '#davState',
  toast: '#toast',
  toastText: '#toastText',
  bottombar: '#bottombar',
  roomVer: '#roomVer',             // 页脚版本号（ADR-0027）
  roomVerBadge: '#roomVerBadge',   // 版本号右上角那颗 ✨（有新版时才有；纯装饰，不点、没提示）
  verGh: '#verGh',                 // 页脚右端那颗 GitHub 图标钮
  panelGuess: '#panelGuess',
  guessTitle: '#guessTitle',
  guessForm: '#guessForm',
  guessInput: '#guessInput',
  btnGuess: '#guessForm .guessbtn',
  btnReplay: '#btnReplay',
  btnGiveUp: '#btnGiveUp',
  settleVeil: '#settleVeil',
  settleTitle: '#settleTitle',
  settleSides: '#settleSides',
  settleCols: '#settleCols',
  btnRematch: '#btnRematch',
  btnQuitGame: '#btnQuitGame',
  panelChorus: '#panelChorus',
  readyBtn: '#readyBtn',
  readyState: '#readyState',
  btnChorusPause: '#btnChorusPause',
  btnCorrection: '#btnCorrection',   // 报错那颗（ADR-0022：副歌阶段才有）
  panelDone: '#panelDone',
  doneTitle: '#doneTitle',
  doneScore: '#doneScore',
  status: '#status',
  platter: '#platter',
  art: '#art',
  tonearm: '#tonearm',
  era: '#era',
  durBadge: '#durBadge',
  title: '#title',
  artist: '#artist',
  album: '#album',
  start: '#start',
  dur: '#dur',
  tlPlayed: '#tlPlayed',
  tlSeg: '#tlSeg',
  tlHead: '#tlHead',
  tlWrap: '#tlWrap',
  tlTrack: '#tlTrack',
  tlStart: '#tlStart',
  tlEnd: '#tlEnd',
  tlTotal: '#tlTotal',
};

/* 只有 solo.html  有的 19 键（13 颗是练习模式的新手引导，ADR-0019） */
export const SOLO_SELECTORS = {
  soloDur: '#soloDur',            // 片段时长（每段放几秒）
  soloTempo: '#soloTempo',        // 猜歌时长（一题多长，ADR-0023）
  gateDurEdit: '#gateDurEdit',
  lmembers: '#lmembers',
  lboxAll: '#lboxAll',
  btnPractice: '#btnPractice',   // 「练习模式」那颗（ADR-0015）
  // 单排重播 ①②③：某一段开始放了才出现对应的那颗（base 的 btnReplay 是这组按钮的容器）
  btnReplay1: '#btnReplay1',
  btnReplay2: '#btnReplay2',
  btnReplay3: '#btnReplay3',
  // —— 练习模式的新手引导（ADR-0019）——
  btnGuideHelp: '#btnGuideHelp',   // 顶栏那颗「?」：打开完整说明卡
  guideCard: '#guideCard',         // 分步引导的卡片
  guideTitle: '#guideTitle',
  guideBody: '#guideBody',
  guideMeta: '#guideMeta',
  guidePrev: '#guidePrev',
  guideNext: '#guideNext',
  guideSkip: '#guideSkip',
  guideDot: '#guideDot',           // 目标还没出现时，卡片收成的这颗小点
  guideHelp: '#guideHelp',         // 完整说明卡（含背景）
  guideHelpBody: '#guideHelpBody',
  guideHelpReplay: '#guideHelpReplay',
  guideHelpClose: '#guideHelpClose',
};

/* 只有 bid.html 有的 31 键 */
export const BID_SELECTORS = {
  pickRed: '#pickRed',
  pickBlue: '#pickBlue',
  redCount: '#redCount',
  blueCount: '#blueCount',
  gateSongEdit: '#gateSongEdit',
  mySideChip: '#mySideChip',
  mySideName: '#mySideName',
  mySideScore: '#mySideScore',
  foeSideChip: '#foeSideChip',
  foeSideName: '#foeSideName',
  foeSideScore: '#foeSideScore',
  lnameRed: '#lnameRed',
  lnameBlue: '#lnameBlue',
  lmembersRed: '#lmembersRed',
  lmembersBlue: '#lmembersBlue',
  lboxRed: '#lboxRed',
  lboxBlue: '#lboxBlue',
  lrenameRed: '#lrenameRed',
  lrenameBlue: '#lrenameBlue',
  btnSwitchSide: '#btnSwitchSide',
  panelBid: '#panelBid',
  bidTitle: '#bidTitle',
  bidBtns: '#bidBtns',
  bidNote: '#bidNote',
  claimModal: '#claimModal',
  claimStart: '#claimStart',
  claimRandom: '#claimRandom',
  claimGo: '#claimGo',
  claimCount: '#claimCount',
  claimEra: '#claimEra',
  claimDur: '#claimDur',
};

export function collectSoloEls() {
  return collectEls({ ...BASE_SELECTORS, ...SOLO_SELECTORS });
}

export function collectBidEls() {
  return collectEls({ ...BASE_SELECTORS, ...BID_SELECTORS });
}
