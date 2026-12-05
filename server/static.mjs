// 静态文件族（SPEC 阶段 4 · 4d）：serve.mjs 里「静态文件」那一段的搬家。
//
// 逐字搬自 serve.mjs 的静态段（搬迁前的 serve.mjs:261-280）与 TYPES MIME 表（搬迁前 :73-95）。
// 行为零变化：状态码、响应体文案、响应头（content-type / cache-control）、分支顺序、
// 目录穿越守卫的判断式全部原样保留。
//
// 顶层零副作用：不读 .env、不改 process.env、不建 Map/Set、不读 Date.now()、不监听端口。
// TYPES 是纯常量表（模块级但不可变 —— 没有任何代码写它）。
//
// 依赖注入：静态根目录 root 由 serve.mjs 传入（本模块在 server/ 子目录里，
// 不许自己用 import.meta.url 反推上一级 —— 那样会把「根目录的定义」复制一份）。
//
// 阶段 5（5a）：静态兜底从「整个 root 目录」收紧为白名单（见 STATIC_ALLOW）。
// 除新增的白名单判定这一步外，状态码、响应体文案、响应头（content-type / cache-control）、
// 分支顺序、目录穿越守卫的判断式全部沿用搬迁前的写法 —— 403 守卫仍早于白名单。
//
// 阶段 5（5a+1）：静态支持「无扩展 URL」（/solo → solo.html；BL-24「URL 形态」的前置半步）。
// 白名单判定之前插一步：相对路径末段不含 '.'（extname(rel) === ''）时先试 `${rel}.html`，
// 候选落在 STATIC_ALLOW 里才改用它 —— 仍走同一套「白名单 → stat → 读文件 → 200」，不另开分支发包。
// 为什么 403 守卫仍早于这一步：/%2e%2e%2fSPEC.md 必须在「算出候选文件名」之前就被拦下；
// 顺序一换，穿越就从 403 退化成 404（「有人在试穿越」这层信号被抹掉）。
// 为什么只在无扩展名时才试：带扩展名的路径语义已定（/solo.html、/js/player.js），
// 再加一层回退 = 「文件名写错也悄悄命中别的文件」，白名单面被悄悄放大。
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, relative, sep } from 'node:path';

// MIME 表（搬迁前 serve.mjs:73-95，逐字不变）：扩展名 → content-type
export const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm'
};

// 维护约定（长期约束）：
//   新增静态资源（图片 / 字体 / 新页面 / 新 css / 新 js 目录）必须「同提交」把它加进下面
//   这份 STATIC_ALLOW —— 否则线上静默 404：页面引用的资源 404 不会让任何别的东西变红。
//
// 静态白名单（SPEC 阶段 5 · 5.1.1）：静态兜底只服务这几样，其余一律 404。
//
// 唯一声明处 = 本模块（与 TYPES 同级）。写法 = 相对 root 的归一化路径、无前导 '/'：
//   精确文件：index.html / solo.html / bid.html
//   目录前缀：js/ / css/（含全部子目录）
//
// 只读：Object.freeze 逐层冻结，任何代码都不得写它 —— 写它 = 悄悄放开兜底面。
export const STATIC_ALLOW = Object.freeze({
  files: Object.freeze(['index.html', 'solo.html', 'bid.html']),
  prefixes: Object.freeze(['js/', 'css/'])
});

// 白名单判定（SPEC 5.1.1）：判定对象 = normalize(join(root, pathname)) 之后的相对路径。
// 不能拿 decodeURIComponent 后的 pathname 判 —— 否则 /js/../SPEC.md 既满足「js/ 前缀」
// 又没越出 root，会把 SPEC.md 放出去。分隔符归一（Windows 下 relative 交的是 '\'）。
function isAllowedStatic(relPath) {
  const rel = relPath.split(sep).join('/');
  if (STATIC_ALLOW.files.includes(rel)) return true;
  return STATIC_ALLOW.prefixes.some((p) => rel.startsWith(p));
}

// 静态文件族：URL → 磁盘文件 → 回发。
// 顺序（SPEC 5.1.2 钉死；阶段 5 在 403 与 stat 之间插了一步白名单，
//       5a+1 又在 403 与白名单之间插了一步「无扩展名 → 试 .html」）：
//   解码 → 目录补 index.html → 穿越守卫（403）→ 无扩展名试 .html → 白名单（404）→ stat + 目录回落 → readFile → 200。
//
// 异常不在本模块兜底：stat 的 ENOENT（文件不存在）、decodeURIComponent 的 URIError
// 一律往上抛，由 serve.mjs 外层的 catch 统一落 404（'404 Not Found'）—— 与搬迁前一致。
// 白名单那一步的 404 不是异常：本模块自己回（不靠外层 catch 兜）。
export async function serveStatic({ req, res, url, root }) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname.endsWith('/')) pathname += 'index.html';

  // 防目录穿越
  let file = normalize(join(root, pathname));
  if (!file.startsWith(root.endsWith(sep) ? root : root + sep) && file !== root.replace(/[\\/]$/, '')) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('403 Forbidden');
    return;
  }

  // 无扩展名 → 试 `.html`（BL-24「URL 形态」；必须在 403 守卫之后、白名单之前）。
  // 条件：相对路径末段不含 '.' —— relative() 交的是平台分隔符形式，extname 同样是平台版，口径一致。
  // 动作：候选 `${rel}.html` 落在 STATIC_ALLOW 里 → 改用候选（file 与 rel 一起改），
  //        继续走下面的白名单 → stat → 读文件 → 200（不在这里发包）。
  // 否则原样继续 → 落到白名单那一步的 404（白名单外一律 404，不泄露存在性）。
  let rel = relative(root, file);
  if (extname(rel) === '' && isAllowedStatic(rel + '.html')) {
    file = file + '.html';
    rel = rel + '.html';
  }

  // 白名单（SPEC 5.1.2 第 ⑤ 步）：不在集合 → 404，本模块自己回。
  // 文案与「文件不存在」同一口径（'404 Not Found'），不泄露路径是否存在。
  // 403 守卫必须早于本步：/%2e%2e%2fSPEC.md 要拿 403（有人在试穿越的信号，不能退化成 404）。
  if (!isAllowedStatic(rel)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 Not Found');
    return;
  }

  const info = await stat(file);
  const target = info.isDirectory() ? join(file, 'index.html') : file;
  const body = await readFile(target);

  res.writeHead(200, {
    'content-type': TYPES[extname(target).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-cache'
  });
  res.end(body);
}
