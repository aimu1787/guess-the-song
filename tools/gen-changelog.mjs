#!/usr/bin/env node
// 生成根目录的 CHANGELOG.md（进版本库）。
//
// 数据在 js/changelog.mjs —— 那是唯一手写的一份（ADR-0027）。
// 用法：
//   node tools/gen-changelog.mjs          重新生成 CHANGELOG.md
//   node tools/gen-changelog.mjs --check  只检查是不是最新的（不一样就退出码 1）
//
// --check 是给测试和 CI 用的：改了数据表忘了重新生成，测试就会红。
//
// 零依赖（只用 node 内置模块），Node ≥22。

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RELEASES } from '../js/changelog.mjs';
import { renderChangelog } from './release-render.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO_ROOT, 'CHANGELOG.md');

function main() {
  const check = process.argv.includes('--check');
  const text = renderChangelog(RELEASES);

  if (check) {
    let old = '';
    try {
      old = readFileSync(OUT, 'utf8');
    } catch {
      process.stderr.write('CHANGELOG.md 不在：跑一次 npm run changelog\n');
      process.exitCode = 1;
      return;
    }
    if (old !== text) {
      process.stderr.write('CHANGELOG.md 跟 js/changelog.mjs 对不上：跑一次 npm run changelog\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write('CHANGELOG.md 是最新的\n');
    return;
  }

  writeFileSync(OUT, text);
  process.stdout.write(`写了 ${OUT}\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`生成失败：${err.message}\n`);
  process.exitCode = 1;
}
