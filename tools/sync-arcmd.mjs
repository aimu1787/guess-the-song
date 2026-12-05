#!/usr/bin/env node
// GitHub Issues ↔ ArcMD「Guess the Song」任务库 同步脚本。
//
// 方向：
//   pull  GitHub issue → ArcMD 记录（按「GitHub 号」匹配；匹配不到就新建记录）
//   push  ArcMD 记录 → GitHub issue（只处理勾了「发布到 GitHub」的记录）
//
// 零依赖（只用 node 内置模块），Node ≥22，与仓库其余部分同一套约定。
// 用法见文件末尾的 usage()。
//
// 为什么「GitHub 号」要手改 frontmatter：
//   ArcMD 的 unique_id（编号）属性，其值由服务端在「新建记录」时自动分配，
//   API（db add-record / db update-record）不接受外部指定的编号值。
//   实测：db add-record 传 {"github_number":"#42"} 会被覆盖成自动分配的 "#-2"。
//   所以「GitHub 号」只能落在这条路径上：先让 ArcMD 建记录，再直接改该记录的
//   Markdown frontmatter（app 的文件监听会重读，db query 立刻能看到新值）。

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** triage 五态：GitHub 标签 ↔ ArcMD「Triage 状态」选项。 */
const TRIAGE_LABELS = ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix'];
/** 类别标签：GitHub 标签 ↔ ArcMD「GitHub 类别」选项。 */
const CATEGORY_LABELS = ['bug', 'enhancement'];
/** 优先级标签：GitHub 标签 ↔ ArcMD「优先级」选项。 */
const PRIORITY_LABELS = ['P0', 'P1', 'P2'];

/**
 * 属性 key（英文）。frontmatter 里写的是它，db add-record / update-record 的
 * -fields 也接受它。
 */
const K = {
  githubNumber: 'github_number',
  githubUrl: 'github_url',
  triageState: 'triage_state',
  githubCategory: 'github_category',
  githubLabels: 'github_labels',
  blockedBy: 'blocked_by',
  githubState: 'github_state',
  publishToGithub: 'push_to_github',
  priority: 'priority',
  status: 'status',
};

/**
 * 属性 key → 属性名（中文）。db query 返回的 fields 用的是属性名，不是 key。
 */
const NAME = {
  [K.githubNumber]: 'GitHub 号',
  [K.githubUrl]: 'GitHub 链接',
  [K.triageState]: 'Triage 状态',
  [K.githubCategory]: 'GitHub 类别',
  [K.githubLabels]: 'GitHub 标签',
  [K.blockedBy]: '阻塞于',
  [K.githubState]: 'GitHub 状态',
  [K.publishToGithub]: '发布到 GitHub',
  [K.priority]: '优先级',
  [K.status]: '状态',
};

function usage() {
  return `用法：node tools/sync-arcmd.mjs [选项]

  --db <路径>          ArcMD 数据库文件名（默认 "Guess the Song.db.md"）
  --space <名字>       ArcMD Space 名（默认 Personal）
  --repo <owner/repo>  GitHub 仓库（默认取 git remote origin）
  --pull               只做 GitHub → ArcMD
  --push               只做 ArcMD → GitHub
  --no-pull            不做 GitHub → ArcMD
  --no-push            不做 ArcMD → GitHub
  --dry-run            只打印将要做的改动，不落盘
  -h, --help           本帮助

默认两个方向都跑。pull 只会写「GitHub 号」已能对上的 issue，或为还没有对应记录的
issue 新建一条记录；push 只会处理勾了「发布到 GitHub」且还没有 GitHub 号的记录。`;
}

// ---------------------------------------------------------------- 参数解析

function parseArgs(argv) {
  const opts = {
    db: 'Guess the Song.db.md',
    space: 'Personal',
    repo: null,
    pull: true,
    push: true,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--pull') {
      opts.pull = true;
      opts.push = false;
    } else if (a === '--push') {
      opts.push = true;
      opts.pull = false;
    } else if (a === '--no-pull') {
      opts.pull = false;
    } else if (a === '--no-push') {
      opts.push = false;
    } else if (a === '--db' || a === '--space' || a === '--repo') {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} 缺少取值`);
      opts[a.slice(2)] = v;
      i += 1;
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------- 外部命令

function findArcmd() {
  const fromEnv = process.env.ARCMD_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const inPath = tryExec('which', ['arcmd']);
  if (inPath) return inPath.trim();
  // App 包里的可执行文件叫 ArcMD（大写），命令行子命令是 db / space。
  for (const bundled of ['/Applications/ArcMD.app/Contents/MacOS/arcmd', '/Applications/ArcMD.app/Contents/MacOS/ArcMD']) {
    if (existsSync(bundled)) return bundled;
  }
  throw new Error('找不到 arcmd：请装 ArcMD，或用 ARCMD_BIN 指定可执行文件路径');
}

function tryExec(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
}

function run(file, args, { cwd } = {}) {
  return execFileSync(file, args, {
    encoding: 'utf8',
    cwd: cwd || REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** 跑 arcmd 子命令并解析它的 JSON 输出。 */
function arcmd(arcmdBin, args) {
  return JSON.parse(run(arcmdBin, args));
}

/** 跑 gh 子命令；json=false 时返回原始文本。 */
function gh(args, { json = true } = {}) {
  const out = run('gh', args);
  return json ? JSON.parse(out) : out.trim();
}

// ---------------------------------------------------------------- ArcMD 侧

function spaceRoot(arcmdBin, spaceName) {
  const res = arcmd(arcmdBin, ['space', 'list', '--json']);
  const spaces = res?.result?.spaces || [];
  const hit = spaces.find((s) => s.name === spaceName || s.id === spaceName);
  if (!hit?.root) throw new Error(`找不到 Space「${spaceName}」的目录`);
  return hit.root;
}

function queryRecords(arcmdBin, db, space) {
  const res = arcmd(arcmdBin, ['db', 'query', '-db', db, '-space', space, '--json']);
  return res?.result?.records || [];
}

/** 记录在 Space 根下的相对路径（id 与 path 同值）。 */
function relPath(rec) {
  return rec.path || rec.id;
}

// ---------------------------------------------------------------- frontmatter

/** 判断一个标量在 YAML 里是否必须加引号（与 ArcMD 的 formatYAMLStringScalar 同规则）。 */
function needsYamlQuote(s) {
  if (s === '') return true;
  if (s.trim() !== s) return true;
  if (/[\n\r\t#"'\\]/.test(s)) return true;
  if (s.includes(': ')) return true;
  if (s.endsWith(':')) return true;
  if (/^[[{&*!%@`]/.test(s)) return true;
  if (s.startsWith('- ') || s.startsWith('? ') || s === '-' || s === '?') return true;
  return false;
}

function yamlScalar(s) {
  return needsYamlQuote(s) ? JSON.stringify(s) : s;
}

/**
 * 把 frontmatter 里的某个 key 设成标量值；key 不存在就插到 frontmatter 末尾。
 * 只动这一行，其余内容（含注释、空行、未知键）原样保留。
 */
function setFrontmatterScalar(text, key, value) {
  const lines = text.split('\n');
  let fence = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      fence = i;
      break;
    }
  }
  const line = `${key}: ${yamlScalar(value)}`;
  if (fence === -1) {
    // 没有 frontmatter：补一个在最前面。
    return ['---', line, '---', '', ...lines].join('\n');
  }
  let end = -1;
  for (let i = fence + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) end = lines.length;
  for (let i = fence + 1; i < end; i += 1) {
    const m = /^([A-Za-z0-9_-]+):/.exec(lines[i]);
    if (m && m[1] === key) {
      lines[i] = line;
      return lines.join('\n');
    }
  }
  lines.splice(end, 0, line);
  return lines.join('\n');
}

/** 读取记录 frontmatter 里的某个 key（没有就是 null）。 */
function readFrontmatterScalar(text, key) {
  const m = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(text);
  if (!m) return null;
  let v = m[1].trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v;
}

// ---------------------------------------------------------------- GitHub 侧

/**
 * 从 git remote 里推出 owner/repo。
 * 不只认 github.com：这仓的 origin 是 git@aimu1787:aimu1787/guess-the-song.git
 * （aimu1787 是 ~/.ssh/config 里给 github.com 起的别名）。
 */
function detectRepo() {
  const out = tryExec('git', ['remote', 'get-url', 'origin']);
  if (!out) return null;
  const url = out.trim();
  let m = /^git@[^:/]+:([^/]+)\/([^/\s]+?)(?:\.git)?$/.exec(url);
  if (!m) m = /^[a-z]+:\/\/(?:[^@/]+@)?[^/]+\/([^/]+)\/([^/\s]+?)(?:\.git)?$/.exec(url);
  if (!m) return null;
  return `${m[1]}/${m[2]}`;
}

function listIssues(repo) {
  return gh([
    'issue', 'list',
    '--repo', repo,
    '--state', 'all',
    '--limit', '300',
    '--json',
    'number,title,body,labels,state,url,closedAt,blockedBy,assignees',
  ]);
}

/** issue → ArcMD 各字段的目标值。GitHub 是这几列的事实来源。 */
function issueFields(issue) {
  const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
  const triage = TRIAGE_LABELS.find((l) => labels.includes(l)) || 'needs-triage';
  const category = CATEGORY_LABELS.find((l) => labels.includes(l)) || null;
  const priority = PRIORITY_LABELS.find((l) => labels.includes(l)) || null;
  const rest = labels.filter(
    (l) => !TRIAGE_LABELS.includes(l) && !CATEGORY_LABELS.includes(l) && !PRIORITY_LABELS.includes(l),
  );
  // GitHub API 返回的状态是大写的 OPEN / CLOSED。
  const state = String(issue.state || '').toLowerCase();
  const blockers = (issue.blockedBy?.nodes || [])
    .filter((b) => String(b.state || '').toLowerCase() === 'open')
    .map((b) => `#${b.number}`);
  return {
    [K.githubNumber]: `#${issue.number}`,
    [K.githubUrl]: issue.url,
    [K.githubState]: state === 'open' ? 'open' : 'closed',
    [K.triageState]: triage,
    [K.githubCategory]: category,
    [K.githubLabels]: rest.join(', '),
    [K.blockedBy]: blockers.join(', '),
    [K.priority]: priority,
  };
}

// ---------------------------------------------------------------- 字段比对

/** 从 db query 的结果里读某属性的当前值（fields 的 key 是属性名）。 */
function readFieldValue(rec, propKey) {
  const v = rec.fields?.[NAME[propKey]];
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  return String(v);
}

/** 目标值与当前值是否一致（null / 空串 / 'false' 视作空）。 */
function sameValue(current, target) {
  const norm = (x) => {
    if (x === null || x === undefined) return '';
    const s = String(x).trim();
    if (s === '' || s === 'false' || s === '[ ]') return '';
    return s;
  };
  return norm(current) === norm(target);
}

// ---------------------------------------------------------------- 主流程

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const repo = opts.repo || detectRepo();
  if (!repo) throw new Error('判断不出 GitHub 仓库：用 --repo owner/repo 指定');

  const arcmdBin = findArcmd();
  const root = spaceRoot(arcmdBin, opts.space);
  const records = queryRecords(arcmdBin, opts.db, opts.space);

  // 「GitHub 号」是 unique_id：值只能从磁盘 frontmatter 上读（API 写不进去）。
  const byGithubNumber = new Map();
  for (const rec of records) {
    const abs = join(root, relPath(rec));
    let raw = null;
    try {
      raw = readFrontmatterScalar(readFileSync(abs, 'utf8'), K.githubNumber);
    } catch {
      raw = null;
    }
    if (!raw) continue;
    const num = raw.replace(/^#\s*/, '').trim();
    if (!/^\d+$/.test(num)) continue;
    byGithubNumber.set(num, { rec, abs });
  }

  const report = [];
  const plan = [];

  if (opts.pull) {
    for (const issue of listIssues(repo)) {
      const fields = issueFields(issue);
      const hit = byGithubNumber.get(String(issue.number));
      if (!hit) {
        plan.push({ kind: 'create', issue, fields });
        continue;
      }
      const changes = {};
      for (const [key, target] of Object.entries(fields)) {
        if (key === K.githubNumber) continue;
        if (!sameValue(readFieldValue(hit.rec, key), target)) changes[key] = target;
      }
      if (Object.keys(changes).length > 0) {
        plan.push({ kind: 'update', issue, changes, abs: hit.abs });
      }
    }
  }

  if (opts.push) {
    for (const rec of records) {
      const publish = readFieldValue(rec, K.publishToGithub);
      if (publish !== 'true' && publish !== '[x]') continue;
      const abs = join(root, relPath(rec));
      const raw = readFrontmatterScalar(readFileSync(abs, 'utf8'), K.githubNumber);
      if (raw && /#?\s*\d+$/.test(raw)) continue; // 已经有 GitHub 号了，不再重复建。
      plan.push({ kind: 'publish', rec, abs });
    }
  }

  if (plan.length === 0) {
    process.stdout.write('没有需要同步的内容。\n');
    return;
  }

  for (const step of plan) {
    if (step.kind === 'create') {
      const { issue, fields } = step;
      report.push(`[create] #${issue.number} ${issue.title}`);
      if (opts.dryRun) continue;
      // 编号列不能由 API 指定，先不带它建记录。
      const fieldsForApi = { ...fields };
      delete fieldsForApi[K.githubNumber];
      // 新建的记录一律从「未开始」起步；类型、日期这些 ArcMD 自有维度留空。
      fieldsForApi[K.status] = '未开始';
      const res = arcmd(arcmdBin, [
        'db', 'add-record',
        '-db', opts.db,
        '-space', opts.space,
        '-title', issue.title,
        '-fields', JSON.stringify(fieldsForApi),
        '-body', issue.body || '',
        '--json',
      ]);
      const rel = res?.result?.record?.path;
      if (!rel) throw new Error(`建记录失败：#${issue.number} ${issue.title}`);
      const abs = join(root, rel);
      writeFileSync(abs, setFrontmatterScalar(readFileSync(abs, 'utf8'), K.githubNumber, fields[K.githubNumber]));
      report.push(`         → ${rel}（GitHub 号 ${fields[K.githubNumber]}）`);
    } else if (step.kind === 'update') {
      const { issue, changes } = step;
      report.push(`[update] #${issue.number} ${issue.title}`);
      for (const [key, target] of Object.entries(changes)) {
        report.push(`         ${NAME[key]} → ${target === null ? '(清空)' : target}`);
      }
      if (opts.dryRun) continue;
      arcmd(arcmdBin, [
        'db', 'update-record',
        '-db', opts.db,
        '-space', opts.space,
        '-record', relPath(byGithubNumber.get(String(issue.number)).rec),
        '-fields', JSON.stringify(changes),
        '--json',
      ]);
    } else if (step.kind === 'publish') {
      const { rec } = step;
      const body = readRecordBody(join(root, relPath(rec)));
      report.push(`[publish] ${rec.title}`);
      if (opts.dryRun) continue;
      const created = gh(['issue', 'create', '--repo', repo, '--title', rec.title, '--body', body], { json: false });
      const m = /\/issues\/(\d+)/.exec(created);
      if (!m) throw new Error(`建 issue 失败：${rec.title}`);
      const number = m[1];
      const abs = join(root, relPath(rec));
      writeFileSync(abs, setFrontmatterScalar(readFileSync(abs, 'utf8'), K.githubNumber, `#${number}`));
      arcmd(arcmdBin, [
        'db', 'update-record',
        '-db', opts.db,
        '-space', opts.space,
        '-record', relPath(rec),
        '-fields', JSON.stringify({
          [K.githubUrl]: `https://github.com/${repo}/issues/${number}`,
          [K.githubState]: 'open',
        }),
        '--json',
      ]);
      report.push(`         → https://github.com/${repo}/issues/${number}`);
    }
  }

  const verb = opts.dryRun ? '（dry-run，未落盘）' : '';
  process.stdout.write(`${report.join('\n')}\n`);
  process.stdout.write(`同步计划 ${plan.length} 项${verb}\n`);
}

/** 读记录正文（去掉 frontmatter 与标题行）。 */
function readRecordBody(abs) {
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    return '';
  }
  const m = /^---\n[\s\S]*?\n---\n?/.exec(text);
  return (m ? text.slice(m[0].length) : text).trim();
}

try {
  main();
} catch (err) {
  process.stderr.write(`同步失败：${err.message}\n`);
  process.exitCode = 1;
}
