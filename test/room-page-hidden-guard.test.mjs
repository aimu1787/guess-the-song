// GTS-42 的回归护栏：`hidden` 属性必须真的把元素藏起来。
//
// 缝：作者样式表（css/*.css）与「哪些元素是用 `hidden` 属性切换的」这两份事实的
// 交叉点 —— 不开浏览器，也不替身 DOM：判据是「作者样式表给某个元素写了 display，
// 就必须给同一个元素配一条 `[hidden]{display:none}` 守卫」。
//
// 为什么这条值得写成测试（而不是只补一行 CSS）：
//   `.createbtn{display:block}` 一直都在，`#btnPractice.hidden = true` 也一直都在，
//   两边各自都对，错在中间没人对过一眼 ⇒ 结果是「从房间链接进来时，「练习模式」
//   那颗还在屏幕上」（GTS-42）。同类元素有二十几颗（.lobby/.mcols/.mhead/.gate/
//   .modal/.toast/.floatpanel/.settleveil/...），一颗一颗靠人记，就是下一次再漏一颗。
//   这个测试把「谁被 hidden 切换」从代码里读出来，跟样式表自动对一遍 —— 以后新增
//   元素忘了写守卫，红的就是这里，而不是用户的屏幕。
//
// 为什么不开浏览器：假 DOM 看不见 display（`hidden` 属性照样被设上），只有真浏览器
// 算出来的 computed style 才算数 —— 那是 GTS-42 那个浏览器回路（.thinkrail/context/
//   gts42-hidden-check.mjs，不进仓库）干的事。这里守的是「样式表契约」这一半。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const REPO = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, REPO), 'utf8');

// 房间页用到的两份样式表（index.html 的单机页也读 app.css，一起扫）
const CSS_FILES = ['css/app.css', 'css/online.css'];
const HTML_FILES = ['solo.html', 'bid.html'];
const JS_DIR = 'js/room-page';

/* —— 极简 CSS 解析：只取「选择器 + 声明」这一层，够判 [hidden] 守卫用 ——
 * 不引第三方解析器（仓库零依赖），也不追求完整 CSS 语法：只要能回答
 * 「哪条规则命中了这个元素、它有没有写 display」。 */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseDecls(body) {
  const out = new Map();
  for (const part of body.split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const prop = part.slice(0, i).trim().toLowerCase();
    const val = part.slice(i + 1).trim().toLowerCase();
    if (prop) out.set(prop, val);
  }
  return out;
}

// 一条复杂选择器拆成若干「简单选择器」：`.bottombar > .panel` → ['.bottombar', '.panel']
function parseComplex(sel) {
  return sel
    .split(/\s+/)
    .filter((t) => t && !/^[>+~]$/.test(t))
    .map((simple) => ({
      ids: [...simple.matchAll(/#([\w-]+)/g)].map((m) => m[1]),
      classes: [...simple.matchAll(/\.([\w-]+)/g)].map((m) => m[1]),
      hasHiddenAttr: /\[hidden\]/.test(simple),
      tag: (simple.match(/^([a-zA-Z][\w-]*)/) || [, ''])[1].toLowerCase(),
    }));
}

function parseCss(text) {
  const src = stripComments(text);
  const rules = [];
  let buf = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch !== '{') {
      if (ch !== '}') buf += ch;
      i++;
      continue;
    }
    const selector = buf.trim();
    buf = '';
    let depth = 1;
    let body = '';
    i++;
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === '{') { depth++; body += c; i++; continue; }
      if (c === '}') { depth--; i++; if (depth === 0) break; body += c; continue; }
      body += c;
      i++;
    }
    if (selector.startsWith('@')) {
      // @media 里的规则一样算数（窄屏下的 display 照样能盖掉 hidden）
      rules.push(...parseCss(body));
      continue;
    }
    const decls = parseDecls(body);
    for (const one of selector.split(',')) {
      const sel = one.trim();
      if (!sel) continue;
      const parts = parseComplex(sel);
      // 复杂选择器的「主语」是最后一个简单选择器（`.bottombar > .panel` 的主语是 `.panel`）：
      // 前面那些是祖先，只当背景，不参与命中判断。
      const subject = parts[parts.length - 1];
      rules.push({ selector: sel, subject, hasHidden: subject.hasHiddenAttr, decls });
    }
  }
  return rules;
}

// 一个简单选择器能不能命中这个元素（近似：后代关系不查，只看 id/class/标签）
function simpleMatches(part, el) {
  if (part.ids.length && !part.ids.includes(el.id)) return false;
  if (part.classes.length && !part.classes.some((c) => el.classes.includes(c))) return false;
  if (part.tag && part.tag !== el.tag) return false;
  return true;
}

function ruleMatches(rule, el) {
  return simpleMatches(rule.subject, el);
}

/* —— HTML 里的元素清单（只取 id / class / 标签，够算样式命中）—— */
function parseHtml(html) {
  const byId = new Map();
  const byClass = new Map();
  const re = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const id = (attrs.match(/\bid="([^"]*)"/) || [, ''])[1];
    const cls = (attrs.match(/\bclass="([^"]*)"/) || [, ''])[1];
    const classes = cls ? cls.split(/\s+/).filter(Boolean) : [];
    const el = { tag, id, classes };
    if (id) byId.set(id, el);
    for (const c of classes) {
      if (!byClass.has(c)) byClass.set(c, []);
      byClass.get(c).push(el);
    }
  }
  return { byId, byClass };
}

const cssRules = CSS_FILES.flatMap((f) => parseCss(read(f)));
const htmls = HTML_FILES.map((f) => parseHtml(read(f)));

// 「哪些元素是用 hidden 属性切换的」：从 JS 里读 —— els.<名字>.hidden = …
const { BASE_SELECTORS, SOLO_SELECTORS, BID_SELECTORS } = await import('../js/room-page/els.mjs');
const SELECTORS = { ...BASE_SELECTORS, ...SOLO_SELECTORS, ...BID_SELECTORS };

function hiddenToggledNames() {
  const names = new Set();
  for (const file of readdirSync(new URL(JS_DIR, REPO))) {
    if (!file.endsWith('.mjs')) continue;
    const src = read(`${JS_DIR}/${file}`);
    for (const m of src.matchAll(/\bels\.([A-Za-z0-9_]+)\.hidden\b/g)) names.add(m[1]);
  }
  return [...names].sort();
}

// 一个 els 名字 → HTML 里对应的元素（选择器可能是 '#id'，也可能是 '#a .b'）
function elementsOf(name) {
  const sel = SELECTORS[name];
  if (!sel) return [];
  const last = sel.trim().split(/\s+/).pop();
  const out = [];
  for (const html of htmls) {
    if (last.startsWith('#')) {
      const el = html.byId.get(last.slice(1));
      if (el) out.push(el);
    } else {
      const cls = last.replace(/^\./, '');
      for (const el of html.byClass.get(cls) || []) out.push(el);
    }
  }
  return out;
}

// 这颗元素「会被 hidden 藏起来」吗？作者样式表有没有把 display 盖过？
function inspect(el) {
  const shown = [];   // 命中它、且写了 display（不是 none）的规则
  const guard = [];   // 命中它、且带 [hidden] 且 display:none 的规则
  const badHidden = []; // 命中它、且带 [hidden] 却把 display 写成别的（那就是明着不藏）
  for (const rule of cssRules) {
    if (!ruleMatches(rule, el)) continue;
    const display = rule.decls.get('display');
    if (rule.hasHidden) {
      if (display === 'none') guard.push(rule.selector);
      else if (display) badHidden.push(`${rule.selector} { display: ${display} }`);
      continue;
    }
    if (display && display !== 'none') shown.push(`${rule.selector} { display: ${display} }`);
  }
  return { shown, guard, badHidden };
}

describe('hidden 属性的样式表守卫（GTS-42）', () => {
  test('GTS-42：「练习模式」那颗按钮有 [hidden] 守卫（加入房间时必须藏起来）', () => {
    const el = htmls[0].byId.get('btnPractice');
    assert.ok(el, 'solo.html 里找不到 #btnPractice');
    const { guard, badHidden } = inspect(el);
    assert.deepEqual(badHidden, [], '带 [hidden] 的规则不许把 display 写成别的');
    assert.ok(
      guard.some((s) => s.includes('.createbtn') && s.includes('[hidden]')),
      `缺少 .createbtn[hidden]{display:none} 守卫（现有守卫：${guard.join(' / ') || '没有'}）`
    );
    // 守卫比 base 规则更具体（`.createbtn[hidden]` 两段 vs `.createbtn` 一段）⇒ 谁在后面都一样
  });

  test('凡是 JS 用 hidden 切换的元素，样式表都不能用 display 盖过 [hidden]', () => {
    const problems = new Set();
    for (const name of hiddenToggledNames()) {
      for (const el of elementsOf(name)) {
        const { shown, guard, badHidden } = inspect(el);
        const label = el.id ? `#${el.id}` : `.${el.classes.join('.')}`;
        for (const s of badHidden) problems.add(`${name} → ${label}：${s} —— 带 [hidden] 却没藏`);
        if (shown.length && !guard.length) {
          problems.add(`${name} → ${label}：${shown.join(' / ')} 没有 [hidden] 守卫`);
        }
      }
    }
    assert.deepEqual([...problems], [], [...problems].join('\n'));
  });
});
