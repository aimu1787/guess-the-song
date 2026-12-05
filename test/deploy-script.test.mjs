// 部署脚本（deploy.sh）的静态体检。
//
// 这条缝里没有浏览器、没有曲库、也没有 Docker：脚本在 NAS 上跑，测试在这台开发机上跑，
// 所以这里只查「脚本本身写得对不对」——能不能解析、用的是不是 bash 3.2 有的语法、
// 会不会把部署机上的改动冲掉、验收问的是不是该问的那两件事。
// 真跑一遍（拉代码 → 构建 → 重启 → 探活）要 docker，那是部署机上的事，不是这里的测试。
//
// 为什么要有这个测试：
//   ① 部署脚本装错一次，代价是「线上服务没起来」而不是「某个页面歪了」；
//   ② 脚本会改别人的代码库（git pull、checkout、重启容器），它自己得守规矩；
//   ③ bash 3.2（macOS 自带）与 bash 5 的语法差别，测试机上不一定撞得到，得主动查。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(ROOT, 'deploy.sh');
const src = fs.readFileSync(SCRIPT, 'utf8');

/** 只留代码：整行注释去掉（行内注释留着也没关系，它们不含会被误判的写法）。 */
const codeLines = src.split('\n').filter((l) => !/^\s*#/.test(l));
const code = codeLines.join('\n');

/** 有没有 bash 可用（Windows 上没有）。 */
const HAS_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;

/** 跑脚本，返回 {status, stdout, stderr}。 */
function run(args, opts = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', ...opts });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

describe('deploy.sh：能跑起来', () => {
  test('bash -n 语法检查通过', { skip: !HAS_BASH && '这台机器没有 bash' }, () => {
    const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    assert.equal(r.status, 0, `语法错：\n${r.stderr}`);
  });

  test('--help 说清楚每个选项，退出码 0', { skip: !HAS_BASH && '这台机器没有 bash' }, () => {
    const r = run(['--help']);
    assert.equal(r.status, 0);
    for (const opt of ['--branch', '--no-update', '--build', '--no-build', '--yes', '--timeout']) {
      assert.ok(r.stdout.includes(opt), `--help 里没提到 ${opt}`);
    }
    assert.ok(r.stdout.includes('/version'), '--help 里没说验收怎么算');
  });

  test('选项写错退出码是 2（不是 1，也不是 0）', { skip: !HAS_BASH && '这台机器没有 bash' }, () => {
    // 2 = 用法错；1 = 部署本身失败。两者的区别在脚本里要能一眼看出来。
    assert.equal(run(['--nope']).status, 2);
    assert.equal(run(['--branch']).status, 2, '--branch 后面没跟分支名');
    assert.equal(run(['--timeout']).status, 2, '--timeout 后面没跟秒数');
  });
});

describe('deploy.sh：只用 bash 3.2 就有的东西', () => {
  // macOS 自带的还是 bash 3.2，NAS 上更可能是 bash 4/5 也可能只有 3.2。
  // 关联数组、mapfile、大小写展开都是 bash 4 才有的，脚本一用就挑机器。
  const banned = [
    ['mapfile', /(^|[^.\w])mapfile\b/],
    ['readarray', /(^|[^.\w])readarray\b/],
    ['关联数组 declare -A', /declare\s+-A\b/],
    ['local -A', /local\s+-A\b/],
    ['${x,,} 小写展开', /\$\{[A-Za-z_][A-Za-z0-9_]*,,/],
    ['${x^^} 大写展开', /\$\{[A-Za-z_][A-Za-z0-9_]*\^\^/],
  ];

  for (const [name, re] of banned) {
    test(`没用 bash 4 才有的：${name}`, () => {
      assert.ok(!re.test(code), `脚本里出现了 ${name}，bash 3.2 会直接报错`);
    });
  }
});

describe('deploy.sh：变量后面紧跟中文时必须写 ${VAR}', () => {
  // 踩过的坑：bash 3.2 在 UTF-8 locale 下会把 $health 后面那个「，」也算进变量名，
  // 于是 "$health，" 被当成一个叫 "health，" 的变量，报 "unbound variable"。
  // 写测试是因为这坑只在 bash 3.2 + 中文标点同时出现时才炸，肉眼很难发现。
  const bad = [];
  codeLines.forEach((line, i) => {
    const m = /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/.exec(line);
    if (m) bad.push(`${i + 1}: ${line.trim()}`);
  });

  test('没有裸 $变量 紧跟中文的地方', () => {
    assert.deepEqual(bad, [], '这些行里的 $变量 后面紧跟中文，要改成 ${变量}');
  });

  test('脚本自己踩过这个坑（说明注释里留着原因）', () => {
    // 不是要它一定写这段注释，是要它别把原因删掉 —— 删了下次有人又会写回去。
    assert.ok(src.includes('${VAR}'), '脚本里没写清楚这条规矩');
  });
});

describe('deploy.sh：不许动部署机上的本地改动', () => {
  const forbidden = [
    ['git reset --hard', /git\s+reset\s+--hard/],
    ['git checkout .', /git\s+checkout\s+\.(?!\/)/],
    ['git clean -f', /git\s+clean\s+-[a-z]*f/],
    // 只查真的会执行的写法：错误提示里让人「先 git stash」是建议，不是脚本自己在 stash。
    ['git stash push/pop', /git\s+stash\s+(push|pop|apply|store|save|clear|drop)\b/],
    ['rm -rf', /rm\s+-rf\b/],
    ['删 .env', /\.env/],
    ['删 data/', /data\//],
  ];

  for (const [name, re] of forbidden) {
    test(`脚本里没有：${name}`, () => {
      assert.ok(!re.test(code), `脚本里出现了 ${name}：部署机上的改动不该被脚本冲掉`);
    });
  }

  test('更新前先看工作区脏不脏，脏了就停', () => {
    assert.ok(code.includes('git status --porcelain'), '没检查工作区是否干净');
    assert.ok(code.includes('--untracked-files=no'),
      '检查工作区时要把未跟踪文件排除掉：data/ 里本来就有一堆运行时文件');
  });

  test('更新只接受快进（分叉了让人自己决定）', () => {
    assert.ok(code.includes('git merge --ff-only'), '合并没写 --ff-only：分叉时会自动造合并提交');
  });
});

describe('deploy.sh：验收问的是该问的那两件事', () => {
  test('要看容器健康状态', () => {
    assert.ok(code.includes('.State.Health'), '没查容器的 healthcheck 状态');
  });

  test('要真问一次 /version（光看 healthy 不算数）', () => {
    assert.ok(code.includes('/version'), '没探测 /version 接口');
  });

  test('要有超时，不能无限等', () => {
    assert.ok(code.includes('TIMEOUT'), '没有超时设定');
    assert.ok(code.includes('SECONDS'), '没在算等待时长');
  });
});

describe('deploy.sh：自己更新自己不会把自己跑坏', () => {
  // 脚本第一步就 git pull，而拉下来的新版本可能正好改了这个脚本。
  // bash 边执行边读文件 ⇒ 文件中途变了，后面的指令会读歪。
  test('先把脚本复制到临时文件再从副本跑', () => {
    assert.ok(code.includes('mktemp'), '没有把脚本复制到临时文件');
    assert.ok(code.includes('GTS_DEPLOY_REEXEC'), '没有重入标记');
  });

  test('副本要记得部署目录在哪（副本在 /tmp，推不出仓库路径）', () => {
    assert.ok(code.includes('GTS_DEPLOY_ROOT'), '副本没有拿到部署目录');
  });
});

describe('deploy.sh：文件本身', () => {
  test('在仓库里是可执行的', { skip: process.platform === 'win32' && 'Windows 没有执行位' }, () => {
    const mode = fs.statSync(SCRIPT).mode & 0o777;
    assert.ok(mode & 0o111, `deploy.sh 不是可执行的（mode ${mode.toString(8)}）`);
  });

  test('有 bash 的 shebang', () => {
    assert.ok(src.startsWith('#!/usr/bin/env bash\n'), '第一行不是 #!/usr/bin/env bash');
  });
});
