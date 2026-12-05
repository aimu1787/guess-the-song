/* 版本号与更新记录在页面上的那一份（ADR-0027）。
 *
 * 三件事：
 *   ① 页脚一行：版本号（可点）+ 版本号右上角的一颗小 ✨（房间页才有，纯装饰）+ 右端一颗 GitHub 图标钮；
 *   ② 点版本号：弹层里是全部版本的更新记录，**新的版本排在前面**；
 *   ③ 换过版本之后的第一次进页面：单机页自动弹一次，房间页只挂个 ✨ 角标（不打断正在做的事）。
 *
 * 数据从 js/changelog.mjs 来（那里是唯一手写的一份），这里只管怎么摆出来。
 * 「看过了哪个版本」记在 localStorage 里 —— 判据是「上次看到的版本号 ≠ 现在的版本号」，
 * 所以每发一版，升级过的人会自动看到一次提示，没升级的人什么都感觉不到。
 *
 * 顶层零副作用：所有 DOM 动作都发生在 installReleaseUI() 里面。
 */

import { RELEASES, REPO_URL, issueUrl, sortedReleases } from './changelog.mjs';

/* localStorage 里的键名：三页共用一个键（跟主题一个道理）。
 * 存的是「上次看到的版本号」，比如 '0.1.0'。 */
export const LS_SEEN_VERSION = 'gts.seen-version';

/** 是不是该提示更新：看过这个版本（或更新的）就不用提示了。 */
export function needsUpdate(seen, current) {
  return String(seen || '') !== String(current || '');
}

/* localStorage 在隐私模式下可能直接抛异常，取的时候包一层（跟 js/theme.mjs 一个写法）。 */
function defaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

/* 建元素的小工具：标签、类名、文字，三样都可省。 */
function el(doc, tag, cls, text) {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/* GitHub 那只猫：官方 mark 图标（16×16），用 currentColor 填 —— 跟着主题一起变。
 * 页脚里那颗钮的图标由这里填（HTML 里那颗 <a> 是空的）。 */
const GITHUB_ICON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.012 8.012 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';

/* 一个版本 → 一段 DOM。 */
function releaseSection(doc, rel) {
  const sec = el(doc, 'section', 'rel-rel');

  const h = el(doc, 'h3', 'rel-h3');
  h.appendChild(el(doc, 'span', 'rel-v', `v${rel.version}`));
  h.appendChild(el(doc, 'span', 'rel-date', rel.date));
  sec.appendChild(h);

  if (rel.summary) sec.appendChild(el(doc, 'p', 'rel-sum', rel.summary));

  for (const g of rel.groups || []) {
    sec.appendChild(el(doc, 'h4', 'rel-gt', g.title));
    const ul = el(doc, 'ul', 'rel-items');
    for (const it of g.items || []) {
      const li = el(doc, 'li', 'rel-item');
      li.appendChild(el(doc, 'span', 'rel-text', it.text));
      // 有 issue 号就在条目后面挂一个 (#12)，链到 GitHub 上那条
      if (it.issue) {
        const a = el(doc, 'a', 'rel-issue', `#${it.issue}`);
        a.href = issueUrl(it.issue);
        a.target = '_blank';
        a.rel = 'noreferrer';
        li.appendChild(a);
      }
      ul.appendChild(li);
    }
    sec.appendChild(ul);
  }

  if (rel.fixes && rel.fixes.length) {
    sec.appendChild(el(doc, 'h4', 'rel-gt', '改进与修复'));
    const ul = el(doc, 'ul', 'rel-items');
    for (const it of rel.fixes) {
      const li = el(doc, 'li', 'rel-item');
      li.appendChild(el(doc, 'span', 'rel-text', it.text));
      if (it.issue) {
        const a = el(doc, 'a', 'rel-issue', `#${it.issue}`);
        a.href = issueUrl(it.issue);
        a.target = '_blank';
        a.rel = 'noreferrer';
        li.appendChild(a);
      }
      ul.appendChild(li);
    }
    sec.appendChild(ul);
  }

  // 贡献者没有就整节不显示（别留一个空标题）
  if (rel.contributors && rel.contributors.length) {
    sec.appendChild(el(doc, 'h4', 'rel-gt', '贡献者'));
    const ul = el(doc, 'ul', 'rel-items');
    for (const name of rel.contributors) ul.appendChild(el(doc, 'li', 'rel-item', name));
    sec.appendChild(ul);
  }

  return sec;
}

/* 弹层：外壳借用 .corr 那一套（遮罩 + 卡片 + 头 + 身子 + 脚），里头的内容是 .rel-* 。 */
function buildModal(doc, { releases }) {
  const root = el(doc, 'div', 'corr rel-root');
  root.hidden = true;

  const card = el(doc, 'div', 'corr-card rel-card');

  const head = el(doc, 'div', 'corr-head');
  const headL = el(doc, 'div', 'corr-head-l');
  headL.appendChild(el(doc, 'h2', 'corr-h1', '更新记录'));
  head.appendChild(headL);
  const x = el(doc, 'button', 'corr-x', '✕');
  x.type = 'button';
  x.title = '关闭';
  x.setAttribute('aria-label', '关闭');
  head.appendChild(x);
  card.appendChild(head);

  const body = el(doc, 'div', 'corr-body rel-body');
  for (const rel of releases) body.appendChild(releaseSection(doc, rel));
  card.appendChild(body);

  const foot = el(doc, 'div', 'corr-foot rel-foot');
  const close = el(doc, 'button', 'corr-btn', '关闭');
  close.type = 'button';
  foot.appendChild(close);
  card.appendChild(foot);

  root.appendChild(card);
  return { root, x, close };
}

/**
 * 装上「版本号 + 更新记录」这一套。
 *
 * @param {object} opts
 *   doc / win      —— 浏览器里就是 document / window，测试里塞替身
 *   storage        —— localStorage（默认取全局的）
 *   chip           —— 页脚里那颗版本号按钮（必给）
 *   badge          —— 版本号右上角的小 ✨（房间页给，单机页不给）。纯装饰：不点它、它也没提示，
 *                    要看更新记录就点版本号那颗钮。
 *   repoLink       —— 页脚里那颗 GitHub 图标钮（HTML 里是空的 <a>，图标与地址在这里填）
 *   version        —— 当前版本号（从 js/version.mjs 来）
 *   releases       —— 更新记录数据（默认 js/changelog.mjs 里那份）
 *   repoUrl        —— GitHub 仓库地址
 *   prompt         —— 'modal'：换版本后第一次进页面自动弹一次；'badge'：只挂 ✨ 角标
 */
export function installReleaseUI(opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const win = opts.win || (typeof window !== 'undefined' ? window : null);
  const storage = opts.storage || defaultStorage();
  const version = String(opts.version || '');
  // **新的版本排在前面**：数据表里谁没排好，输出也不会乱
  const releases = sortedReleases(opts.releases || RELEASES);
  const repoUrl = opts.repoUrl || REPO_URL;
  const chip = opts.chip || null;
  const badge = opts.badge || null;
  const repoLink = opts.repoLink || null;
  const prompt = opts.prompt === 'modal' ? 'modal' : 'badge';

  let modal = null;

  function readSeen() {
    try { return storage ? storage.getItem(LS_SEEN_VERSION) : null; } catch { return null; }
  }
  function writeSeen(v) {
    try { if (storage) storage.setItem(LS_SEEN_VERSION, v); } catch { /* 隐私模式写不了就算了 */ }
  }

  function open() {
    if (!doc) return;
    if (!modal) {
      modal = buildModal(doc, { releases });
      // 点遮罩空白处关掉，点卡片里不关
      modal.root.addEventListener('click', (e) => { if (e.target === modal.root) close(); });
      modal.x.addEventListener('click', () => close());
      modal.close.addEventListener('click', () => close());
      if (win && win.addEventListener) {
        win.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
      }
      const host = doc.body || doc.documentElement;
      if (host && host.appendChild) host.appendChild(modal.root);
    }
    modal.root.hidden = false;
  }

  function close() {
    if (modal) modal.root.hidden = true;
  }

  /* 看过就算看过了：记下版本号、收掉 ✨ 角标。 */
  function markSeen() {
    writeSeen(version);
    if (badge) badge.hidden = true;
  }

  /* 版本号：页脚上写死的那串 'v—' 由这里填上（版本号只有 js/version.mjs 一处手写）。 */
  if (chip) {
    chip.textContent = version ? `v${version}` : 'v—';
    if (chip.addEventListener) {
      chip.addEventListener('click', () => {
        open();
        markSeen();
      });
    }
  }

  /* ✨ 角标：版本号右上角那一颗小星，**纯装饰** —— 不给它挂点击、也不给它挂提示，
     它的意思只有「有新版」；要看更新记录就点版本号那颗钮。 */

  /* GitHub 图标钮：页脚里版本号右边那颗，图标与地址都在这里填。 */
  if (repoLink) {
    repoLink.href = repoUrl;
    repoLink.innerHTML = GITHUB_ICON;
  }

  const stale = needsUpdate(readSeen(), version);
  if (stale) {
    if (prompt === 'modal') {
      open();
      writeSeen(version);       // 弹过了就算看过了
    } else if (badge) {
      badge.hidden = false;     // 房间页不打断：只挂个角标
    }
  }

  return { open, close, isStale: () => stale, version };
}
