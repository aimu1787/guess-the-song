/* 把 js/changelog.mjs 里的数据表渲染成 Markdown。
 *
 * 两样产物都用这个渲染器：
 *   ① 根目录的 CHANGELOG.md（进版本库，GitHub 的 release 侧栏能直接看到）
 *   ② docs/releases/<版本>.md（发版说明，本地留档，这个目录不进版本库）
 *
 * 顶层零副作用：只导出函数。
 */

import { issueUrl, sortedReleases } from '../js/changelog.mjs';

/* 一条记录：文字后面挂 issue 号（GitHub issue 号，没有就不挂）。 */
function itemLine(item) {
  if (!item || !item.text) return '';
  if (!item.issue) return `- ${item.text}`;
  return `- ${item.text}（[#${item.issue}](${issueUrl(item.issue)}））`;
}

/* 一组记录（按功能域分的小节）。 */
function groupSection(group, level = 3) {
  const h = '#'.repeat(level);
  const out = [`${h} ${group.title}`, ''];
  for (const item of group.items || []) {
    const line = itemLine(item);
    if (line) out.push(line);
  }
  out.push('');
  return out;
}

/* 平铺的一组记录（改进与修复、怎么跑起来、贡献者）。 */
function flatSection(title, items, level = 3) {
  const h = '#'.repeat(level);
  const out = [`${h} ${title}`, ''];
  for (const item of items || []) {
    if (typeof item === 'string') out.push(`- ${item}`);
    else {
      const line = itemLine(item);
      if (line) out.push(line);
    }
  }
  out.push('');
  return out;
}

/**
 * 根目录的 CHANGELOG.md。
 *
 * 一个版本一个大节，**新的版本排在前面** —— 排序在这里做一次，数据表里谁没排好也不乱。
 */
export function renderChangelog(releases) {
  const out = [];
  out.push('# 更新记录');
  out.push('');
  out.push('这个文件是生成的，别手改：数据在 [`js/changelog.mjs`](js/changelog.mjs)，改完跑 `npm run changelog` 重新生成。');
  out.push('');
  for (const rel of sortedReleases(releases)) {
    out.push(`## v${rel.version}（${rel.date}）`);
    out.push('');
    if (rel.summary) {
      out.push(rel.summary);
      out.push('');
    }
    for (const g of rel.groups || []) out.push(...groupSection(g, 3));
    if (rel.fixes && rel.fixes.length) out.push(...flatSection('改进与修复', rel.fixes, 3));
    if (rel.contributors && rel.contributors.length) out.push(...flatSection('贡献者', rel.contributors, 3));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/**
 * 一版的发版说明（贴到 GitHub release 上，或者自己留档）。
 *
 * 版式参考常见的 release 写法：一句话概述 → 重点更新（分小节）→ 改进与修复 →
 * 怎么跑起来 → 贡献者。没有的整节不出现。
 *
 * **正文直接从概述开始**：不写版本号抬头（`# v0.1.0`），也不写日期行
 * （`2026-12-05 · 歌er特熟`）—— GitHub release 页面自己就显示版本号与发布日期，
 * 正文里再写一遍是重复；本地留档靠文件名（`docs/releases/v0.1.0.md`）带着版本号。
 */
export function renderReleaseNotes(rel) {
  const out = [];
  if (rel.summary) {
    out.push(rel.summary);
    out.push('');
  }

  if (rel.groups && rel.groups.length) {
    out.push('## 重点更新');
    out.push('');
    for (const g of rel.groups) out.push(...groupSection(g, 3));
  }
  if (rel.fixes && rel.fixes.length) out.push(...flatSection('改进与修复', rel.fixes, 2));
  if (rel.run && rel.run.length) out.push(...flatSection('怎么跑起来', rel.run, 2));
  if (rel.contributors && rel.contributors.length) out.push(...flatSection('贡献者', rel.contributors, 2));

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
