#!/usr/bin/env node
// 生成一版的发版说明：写到 docs/releases/<版本>.md，同时打印到终端。
//
// docs/releases/ 这个目录**不进版本库**（.gitignore 里写着）：发版说明是给自己
// 留的档（贴到 GitHub release 上、或者直接发到群里），仓库里留 CHANGELOG.md 就够了。
//
// 产出的文件**不带版本号抬头与日期行**（GitHub release 页面自己显示这两样）
// ⇒ 建 release 时 `gh release create v0.1.1 --notes-file docs/releases/v0.1.1.md` 直接可用。
//
// 数据在 js/changelog.mjs —— 那是唯一手写的一份（ADR-0027）。
// 用法：
//   node tools/gen-release-notes.mjs            用最新的一版
//   node tools/gen-release-notes.mjs 0.1.0     指定版本
//
// 零依赖（只用 node 内置模块），Node ≥22。

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RELEASES, releaseByVersion } from '../js/changelog.mjs';
import { renderReleaseNotes } from './release-render.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(REPO_ROOT, 'docs', 'releases');

function main() {
  const want = process.argv[2];
  const rel = want ? releaseByVersion(want) : RELEASES[0];
  if (!rel) {
    process.stderr.write(want ? `没有这一版：${want}\n` : '更新记录是空的\n');
    process.exitCode = 1;
    return;
  }

  const text = renderReleaseNotes(rel);
  mkdirSync(OUT_DIR, { recursive: true });
  const out = join(OUT_DIR, `v${rel.version}.md`);
  writeFileSync(out, text);

  process.stdout.write(`写了 ${out}\n\n`);
  process.stdout.write(text);
}

try {
  main();
} catch (err) {
  process.stderr.write(`生成失败：${err.message}\n`);
  process.exitCode = 1;
}
