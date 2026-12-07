// 曲库体检：把「列得出、读不出」的文件揪出来。
//
// 为什么要它：线上（房间 cee89ebd、歌号 c869196129cd3a0e）出现过一种歌 ——
// PROPFIND 能列出来（曲库自检说 264 首、状态 ok），但 GET 读头 404 ⇒
// 歌名读不出、时长读不出、片段切不出来（502）、整首 404。
// 这种歌被抽进房间后，那一整轮**是静音的**，还会把换歌那道门拖到 AWAIT_LOAD_MS（8 秒）超时。
// ADR-0048 之后房间会自己跳过读不出来的歌，但这个脚本仍值得跑：它告诉你**哪几个文件坏了**，
// 好让主人把它们挪走或者重新上传。
//
// 用法（在**能连到 DAV 的机器**上跑，部署机最省事）：
//   node tools/library-check.mjs
// 曲库地址/账号从 .env 的 DAV_URL / DAV_USER / DAV_PASS 读（也可用环境变量覆盖）。
// 输出：读不出来的文件清单（路径 + 报什么错）、读得出但没有歌名/时长的清单、
// 以及文件名不是 UTF-8 的清单（那类名字以前会被我们双重编码成 404，ADR-0048 已修）。
import { loadDotEnv, readConfig } from '../server/env.mjs';
import {
  PROPFIND_BODY, basicAuth, fetchRetry, readBodySafely, encodeRel,
  davListFiles, davRead, davReadTitle, isRawRel, displayRel,
} from '../server/dav-proxy.mjs';
import { createSessionStore } from '../server/dav-session.mjs';

// 4 是「NAS 受得住、又不太慢」的折中：264 首要跑一两分钟，队列再长小 NAS 会开始回 502。
const CONCURRENCY = 4;

loadDotEnv(process.cwd());
const cfg = readConfig();
if (!cfg.davEnv.url) {
  console.error('没有曲库地址：请在 .env 里写 DAV_URL / DAV_USER / DAV_PASS，或用环境变量传。');
  process.exit(1);
}
console.log(`曲库：${cfg.davEnv.url}（用户 ${cfg.davEnv.user || '匿名'}）`);

const { createSession } = createSessionStore({
  davEnv: cfg.davEnv,
  dav: { encodeRel, basicAuth, propfindBody: PROPFIND_BODY, fetchRetry, readBodySafely },
});
// createSession 会验账号密码，并把曲库地址规范化 ⇒ 用它返回的 base，
// 跟服务端运行时用的是同一个（不然「列得出、读不出」这种差异会被我们自己造出来）。
const { sid, base } = await createSession({});
const sess = { base, user: cfg.davEnv.user || '', pass: cfg.davEnv.pass || '' };

const files = await davListFiles(sess);
console.log(`列出来了 ${files.length} 个音频文件，开始逐个读文件头…\n`);

const bad = [];        // 读不出来
const noMeta = [];     // 读得出来，但没有歌名也没有时长
const rawNames = [];   // 文件名不是 UTF-8（ADR-0048 已能正确请求，只是名字显示要转码）
let ok = 0;

for (const rel of files) if (isRawRel(rel)) rawNames.push(rel);

async function checkOne(rel) {
  let head;
  try {
    head = await davRead(sess, rel, 'bytes=0-262143');
  } catch (e) {
    bad.push({ rel, why: String((e && e.message) || e) });
    return;
  }
  if (!head || !head.length) { bad.push({ rel, why: '读到了空内容' }); return; }
  let meta = null;
  try { meta = await davReadTitle(sess, rel, 'title'); } catch { meta = null; }
  const title = (meta && meta.title) || '';
  const dur = (meta && meta.duration) || 0;
  if (!title && !dur) noMeta.push(rel);
  else ok += 1;
}

let i = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (i < files.length) { const rel = files[i++]; await checkOne(rel); }
}));

console.log(`读得出来 ${ok + noMeta.length} 个（其中 ${noMeta.length} 个没有歌名也没有时长）；读不出来 ${bad.length} 个`);
if (rawNames.length) {
  console.log('\n—— 文件名不是 UTF-8（照 GBK 之类编码解码出来的名字，只影响显示）——');
  for (const r of rawNames) console.log(`  ${displayRel(r)}   （曲库里：${r}）`);
}
if (noMeta.length) {
  console.log('\n—— 读得出来但没有歌名/时长（猜歌时显示空白、时长未知）——');
  for (const r of noMeta) console.log('  ' + displayRel(r));
}
if (bad.length) {
  console.log('\n—— 读不出来（会 502 / 404，那一轮是静音的）——');
  for (const b of bad) console.log(`  ${displayRel(b.rel)}\n      ${b.why}`);
  console.log('\n这些文件要么从曲库挪走，要么重新上传（文件名带奇怪字符、NAS 上没同步好、或者文件已损坏）。');
} else {
  console.log('\n曲库里的文件都能读出来。');
}
console.log(`（会话 sid=${sid}）`);
