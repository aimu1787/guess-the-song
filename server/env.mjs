// 配置与环境：.env 解析 + 运行配置（端口 / 主机 / DAV_INSECURE）+ 曲库环境变量（DAV_ENV）+ DB_PATH
// + 切片配置（阶段 8 · S8-3：CLIP_DIR / CLIP_MAX_FILES / CLIP_KEEP_FILES / FFMPEG_PATH）
// + 整曲缓存配置（ADR-0045：CACHE_DIR / CACHE_TTL_DAYS / CACHE_MAX_BYTES）。
//
// **顶层零副作用**：这个模块只定义函数，不在 import 时读 .env、不改 process.env、不打印任何东西。
// 读取与打印都由 serve.mjs 显式调用时发生（loadDotEnv → readConfig 的顺序不能颠倒：
// .env 里可能就写着 PORT / HOST / DAV_URL / DAV_PASS / DB_PATH）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// 同目录的 .env 文件（可选）：里面可以写 PORT / HOST / DAV_URL / DAV_USER / DAV_PASS / DAV_INSECURE / DB_PATH。
// 已经存在的环境变量优先，不被 .env 覆盖。零依赖，自己解析，不装 dotenv。
export function loadDotEnv(dir) {
  let raw = '';
  try { raw = readFileSync(join(dir, '.env'), 'utf8'); } catch { return; }
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim().replace(/^export\s+/, '');
    let val = t.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!key || key in process.env) continue;
    process.env[key] = val;
  }
  console.log('已读取同目录的 .env');
}

// 读运行配置：端口 / 主机 / DAV_INSECURE / 曲库环境变量 / 数据库路径 / 切片配置。
// 必须在 loadDotEnv() 之后调用（.env 里可能就写着这些值）。
// argv / env 可以注入，默认取进程自己的（测试时不用改全局）。
// readConfig({ argv, env, quiet })
//   quiet=true ⇒ 不打那几行「曲库配没配上」的日志。
//   给那些**自己也会读配置**的模块用（如 server/clip.mjs 的懒加载快照）：
//   否则启动时那行曲库日志会打两遍（serve.mjs 先打一遍，clip.mjs 读配置时又一遍）。
export function readConfig({ argv = process.argv, env = process.env, quiet = false } = {}) {
  const port = Number(argv[2] || env.PORT || 8765);
  // 默认只听本机：服务内存里存着 WebDAV 凭据，别随手暴露到局域网。
  // 容器里要对外映射端口，用 HOST=0.0.0.0。
  const host = env.HOST || '127.0.0.1';
  // WebDAV 用自签证书时（家用 NAS 常见），用 IP / 名字访问会证书名对不上，
  // 这时开 DAV_INSECURE=1 跳过证书校验（只影响本进程对 WebDAV 的请求）。
  if (env.DAV_INSECURE === '1') {
    env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    console.warn('DAV_INSECURE=1：WebDAV 证书不做校验（自签证书的 NAS 需要）');
  }
  // WebDAV 曲库也可以写在服务端环境变量里（DAV_URL / DAV_USER / DAV_PASS），
  // 这样页面就不用再展示地址和账号密码了（密码根本不用进浏览器）。
  const davEnv = {
    url: String(env.DAV_URL || env.WEBDAV_URL || '').trim(),
    user: String(env.DAV_USER || env.WEBDAV_USER || '').trim(),
    pass: String(env.DAV_PASS || env.WEBDAV_PASS || ''),
  };
  const davEnvOn = !!davEnv.url;
  // 启动时把「曲库到底配没配上」说清楚：环境变量没进到这个进程时，页面当然还会要地址。
  if (!quiet && davEnvOn) {
    console.log(`曲库：用环境变量里的 ${davEnv.url}（用户 ${davEnv.user || '匿名'}，密码${davEnv.pass ? '已配' : '没配'}）`);
  } else if (!quiet && (davEnv.user || davEnv.pass)) {
    console.log('曲库：收到了 DAV_USER / DAV_PASS，但没收到 DAV_URL —— 建房时页面上还是得填地址（三样都要给齐）');
  } else if (!quiet) {
    console.log('曲库：没配环境变量，建房时在页面上填地址和账号');
  }
  // 落盘（SQLite）：房间快照、副歌起点、歌曲稳定 id
  // 路径可以用 DB_PATH 改，测试时传 DB_PATH=:memory: 就只在内存里
  const dbPath = env.DB_PATH || './data/guess-the-song.db';
  // 切片缓存目录（阶段 8 · S8-2）：切片产物只落这里，**不进 SQLite**（`server/SPEC.md` 的「缓存」一节 / P2）。
  // 不另起 DATA_DIR —— 这个项目没有「产物目录」这个概念，多一个变量多三处文档。
  const clipDir = env.CLIP_DIR || './data/clips';
  // 缓存产物的上限与保留线（`server/SPEC.md` 的「缓存」一节「常量写一次」）：到 400 个就按“最久没用”删到 300。
  const clipMaxFiles = Number(env.CLIP_MAX_FILES || 400);
  const clipKeepFiles = Number(env.CLIP_KEEP_FILES || 300);
  // 整曲缓存目录（ADR-0045）：从曲库取来的**整首**音频落这里，切片段与算副歌都从它来。
  // 两处缓存目录都是**可重建**的：删了重来，服务端下次照常下载（DB_PATH 才是唯一不可重建的落盘）。
  const cacheDir = env.CACHE_DIR || './data/cache';
  // 整曲缓存放多久（天）：按**最后使用时间**算 —— 300 天没再用过的整曲清掉。
  const cacheTtlDays = Number(env.CACHE_TTL_DAYS || 300);
  // 整曲缓存总量上限（字节）：默认 5 GB。超了就从最久没用的开始删。
  const cacheMaxBytes = Number(env.CACHE_MAX_BYTES || 5 * 1024 * 1024 * 1024);
  // ffmpeg 可执行文件：镜像里装的是系统自带的 ffmpeg；自建环境可以指到别处。
  const ffmpegPath = env.FFMPEG_PATH || 'ffmpeg';
  // ffprobe 可执行文件：服务端**自己量歌长**用（ADR-0010：抽到歌那一刻就知道这一首多长
  // ⇒ 第一份 starting 快照就带 startAt ⇒ 客户端在倒计时里就能取第一段）。
  // 默认从 FFMPEG_PATH 推（ffmpeg 与 ffprobe 装在一处：换的是整段 basename，不是后缀）；
  // FFMPEG_PATH 不像 ffmpeg 时退回 PATH 里的 ffprobe。
  // 歌单强制删除的管理口令（ADR-0049）：为空表示没配，强制删除入口在服务端一律拒绝
  const adminKey = String(env.PLAYLIST_ADMIN_KEY || '');
  const ffprobePath = env.FFPROBE_PATH
    || (ffmpegPath.endsWith('ffmpeg') ? ffmpegPath.replace(/ffmpeg$/, 'ffprobe') : 'ffprobe');
  return {
    port, host, davEnv, davEnvOn, dbPath,
    clipDir, clipMaxFiles, clipKeepFiles,
    cacheDir, cacheTtlDays, cacheMaxBytes,
    ffmpegPath, ffprobePath,
    adminKey,
  };
}
