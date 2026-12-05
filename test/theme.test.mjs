// 主题（明/暗两套配色 · ADR-0024）：三态切换、两份 token、三个页面上的那颗钮。
//
// 缝：js/theme.mjs（切换逻辑）、css/app.css（两份 token 表）、三个页面的 <head> 脚本与钮。
// 不开浏览器：DOM / window / localStorage 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   ① 浅色下每一处都要有对应的深色值：少一枚 token 就会在深色下留一块默认色（浏览器画的那种白），
//      这种漏在深色下才看得见，肉眼很难一一查 —— 只能让机器对着两枚 token 表比。
//   ② 三态的顺序不能乱：点一下换下一态，得是「跟随系统 → 始终浅色 → 始终深色」绕圈。
//   ③ 首帧的颜色得在样式表生效前定好：晚一步就会先闪一下默认色（这是改颜色时最容易被忽略的缝）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const {
  LS_THEME, THEME_ORDER, THEME_LABEL,
  resolveTheme, nextPref, readPref, writePref,
  createTheme, installTheme,
} = await import('../js/theme.mjs');
const { TIPS } = await import('../js/tips.mjs');

const PAGES = ['index.html', 'solo.html', 'bid.html'];
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

/* ------------------------------------------------------------------ *
 * 一、三态：是什么、按什么顺序转
 * ------------------------------------------------------------------ */

describe('三态', () => {
  test('三态的名字与顺序就是按钮上的那三枚图标', () => {
    assert.deepEqual(THEME_ORDER, ['auto', 'light', 'dark']);
    assert.deepEqual(Object.keys(THEME_LABEL).sort(), ['auto', 'dark', 'light']);
  });

  test('跟着系统时听系统的（系统说是深色就走夜晚那套）', () => {
    assert.equal(resolveTheme('auto', true), 'dark');
    assert.equal(resolveTheme('auto', false), 'light');
  });

  test('定住了就不听系统的', () => {
    assert.equal(resolveTheme('light', true), 'light');
    assert.equal(resolveTheme('dark', false), 'dark');
  });

  test('点一下换下一态，绕圈', () => {
    assert.equal(nextPref('auto'), 'light');
    assert.equal(nextPref('light'), 'dark');
    assert.equal(nextPref('dark'), 'auto');
  });

  test('认不得的状态当 auto（存档里存了别的东西也不会乱）', () => {
    assert.equal(nextPref('purple'), 'auto');
    assert.equal(resolveTheme('purple', true), 'dark');
  });
});

/* ------------------------------------------------------------------ *
 * 二、存档：读得到、存得下、读不到也不炸
 * ------------------------------------------------------------------ */

describe('存档', () => {
  function mkStorage(init = {}) {
    const map = new Map(Object.entries(init));
    return {
      map,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, v),
    };
  }

  test('存过的读回来，读不到的就是 auto', () => {
    assert.equal(readPref(mkStorage({ [LS_THEME]: 'dark' })), 'dark');
    assert.equal(readPref(mkStorage()), 'auto');
    assert.equal(readPref(mkStorage({ [LS_THEME]: '乱写的' })), 'auto');
  });

  test('写进去的就是刚写的那一态', () => {
    const st = mkStorage();
    writePref(st, 'light');
    assert.equal(st.map.get(LS_THEME), 'light');
  });

  test('隐私模式（存/读都抛）不炸，当 auto', () => {
    const bad = { getItem() { throw new Error('nope'); }, setItem() { throw new Error('nope'); } };
    assert.equal(readPref(bad), 'auto');
    assert.doesNotThrow(() => writePref(bad, 'light'));
  });
});

/* ------------------------------------------------------------------ *
 * 三、控制器：把状态画到 DOM 上
 * ------------------------------------------------------------------ */

describe('控制器', () => {
  function mkRoot() {
    const classes = new Set();
    return {
      dataset: {},
      offsetWidth: 0,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        has: (c) => classes.has(c),
      },
      classes,
    };
  }

  function mkBtn(id) {
    const attrs = {};
    return {
      id,
      dataset: {},
      attrs,
      setAttribute(k, v) { attrs[k] = v; },
    };
  }

  function mkStorage(init = {}) {
    const map = new Map(Object.entries(init));
    return {
      map,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, v),
    };
  }

  test('画上去：html 上是当前那一套，钮上的图标跟着状态换', () => {
    const root = mkRoot();
    const btn = mkBtn('btnTheme');
    const ctl = createTheme({ root, storage: mkStorage({ [LS_THEME]: 'dark' }), media: { matches: false }, buttons: [btn] });
    ctl.paint();
    assert.equal(root.dataset.theme, 'dark');
    assert.equal(btn.dataset.mode, 'dark');
    assert.equal(btn.attrs['aria-label'], '主题：始终深色');
  });

  test('钮上的提示也跟着换（那颗钮得说清现在是什么状态）', () => {
    const root = mkRoot();
    const btn = mkBtn('btnTheme');
    const ctl = createTheme({ root, storage: mkStorage({ [LS_THEME]: 'auto' }), media: { matches: true }, buttons: [btn] });
    ctl.paint();
    assert.equal(btn.dataset.tip, '主题：跟随系统');
    ctl.cycle();
    assert.equal(btn.dataset.tip, '主题：始终浅色');
    assert.equal(btn.dataset.mode, 'light');
  });

  test('换下一态：存档、颜色、提示一起变', () => {
    const root = mkRoot();
    const st = mkStorage();
    const btn = mkBtn('btnTheme');
    const ctl = createTheme({ root, storage: st, media: { matches: false }, buttons: [btn] });
    ctl.cycle();
    assert.equal(ctl.pref(), 'light');
    assert.equal(st.map.get(LS_THEME), 'light');
    assert.equal(root.dataset.theme, 'light');
    ctl.cycle();
    assert.equal(root.dataset.theme, 'dark');
    ctl.cycle();
    assert.equal(ctl.pref(), 'auto');
    assert.equal(root.dataset.theme, 'light');   // 系统是浅色 ⇒ 跟随系统落在浅色
  });

  test('换的时候有一小段淡入淡出，过完自己摘掉', () => {
    const root = mkRoot();
    const timers = [];
    const ctl = createTheme({
      root, storage: mkStorage(), media: { matches: false }, buttons: [],
      setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      clearTimer: () => {},
    });
    ctl.cycle();
    assert.equal(root.classes.has('theme-switching'), true, '换色那一小段该挂上过渡');
    assert.equal(timers.length, 1);
    timers[0].fn();
    assert.equal(root.classes.has('theme-switching'), false, '过渡完就该摘掉');
  });

  test('首帧（不换色）不挂过渡：颜色在 <head> 里已经定好了', () => {
    const root = mkRoot();
    const ctl = createTheme({ root, storage: mkStorage(), media: { matches: false }, buttons: [] });
    ctl.paint();
    assert.equal(root.classes.has('theme-switching'), false);
  });
});

/* ------------------------------------------------------------------ *
 * 四、装上以后：钮能点、系统变了会跟
 * ------------------------------------------------------------------ */

describe('装主题', () => {
  function mkDoc(buttons) {
    return { querySelectorAll: (sel) => (sel === '[data-theme-toggle]' ? buttons : []) };
  }

  function mkBtn() {
    const handlers = {};
    const attrs = {};
    return {
      dataset: {}, attrs, handlers,
      setAttribute(k, v) { attrs[k] = v; },
      addEventListener(t, fn) { handlers[t] = fn; },
    };
  }

  function mkStorage(init = {}) {
    const map = new Map(Object.entries(init));
    return {
      map,
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, v),
    };
  }

  test('页面里所有的 [data-theme-toggle] 都归它管（一个都不落）', () => {
    const buttons = [mkBtn(), mkBtn(), mkBtn()];
    const root = { dataset: {}, classList: { add() {}, remove() {} }, offsetWidth: 0 };
    const ctl = installTheme({ doc: mkDoc(buttons), root, storage: mkStorage(), media: { matches: false } });
    assert.equal(buttons.filter((b) => b.handlers.click).length, 3);
    assert.ok(ctl);
  });

  test('点一下就换（按钮回调真的接上了）', () => {
    const btn = mkBtn();
    const root = { dataset: {}, classList: { add() {}, remove() {} }, offsetWidth: 0 };
    const st = mkStorage();
    installTheme({ doc: mkDoc([btn]), root, storage: st, media: { matches: false } });
    assert.equal(root.dataset.theme, 'light');
    btn.handlers.click();
    assert.equal(st.map.get(LS_THEME), 'light');
    assert.equal(root.dataset.theme, 'light');
  });

  test('系统主题变了：只有「跟随系统」这一态跟着变', () => {
    const listeners = {};
    const media = { matches: false, addEventListener: (t, fn) => { listeners[t] = fn; } };
    const root = { dataset: {}, classList: { add() {}, remove() {} }, offsetWidth: 0 };
    const st = mkStorage({ [LS_THEME]: 'auto' });
    installTheme({ doc: mkDoc([]), root, storage: st, media });
    media.matches = true;
    listeners.change();
    assert.equal(root.dataset.theme, 'dark', '跟着系统 ⇒ 系统变深色，页面也变深色');

    // 用户自己定住「亮」：系统再变也不动
    const st2 = mkStorage({ [LS_THEME]: 'light' });
    const root2 = { dataset: {}, classList: { add() {}, remove() {} }, offsetWidth: 0 };
    const listeners2 = {};
    const media2 = { matches: true, addEventListener: (t, fn) => { listeners2[t] = fn; } };
    installTheme({ doc: mkDoc([]), root: root2, storage: st2, media: media2 });
    media2.matches = false;
    listeners2.change();
    assert.equal(root2.dataset.theme, 'light', '定住了就不听系统的');
  });
});

/* ------------------------------------------------------------------ *
 * 五、样式：两份 token 表必须一一对应
 * ------------------------------------------------------------------ */

describe('两份 token 表', () => {
  function tokensOf(css, selector) {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, `css/app.css 里没有 ${selector}`);
    const open = css.indexOf('{', at);
    const close = css.indexOf('}', open);
    const body = css.slice(open + 1, close);
    return new Set([...body.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  }

  test('深色那份与浅色那份 token 名一一对应（少一枚就会在深色下露出默认色）', () => {
    const css = read('css/app.css');
    const light = tokensOf(css, ':root{');
    const dark = tokensOf(css, ':root[data-theme="dark"]{');
    const missingInDark = [...light].filter((k) => !dark.has(k));
    const extraInDark = [...dark].filter((k) => !light.has(k));
    assert.deepEqual(missingInDark, [], `深色里少这几枚：${missingInDark.join(', ')}`);
    assert.deepEqual(extraInDark, [], `深色里多这几枚：${extraInDark.join(', ')}`);
    assert.ok(light.size > 30, `token 太少（${light.size} 枚），怕是没收编干净`);
  });

  test('强调色拆成三件套（文字色 / 填充色 / 填充上的字色）', () => {
    const css = read('css/app.css');
    for (const k of ['--accent', '--accent-fill', '--on-accent']) {
      assert.ok(css.includes(`${k}:`), `少了 ${k}`);
    }
  });

  test('唱机暖光晕落在唱片的影子上（唱片直径随舞台变，用 box-shadow 最稳）', () => {
    const css = read('css/app.css');
    const platter = css.match(/\.platter\{([^}]*)\}/);
    assert.ok(platter, 'css/app.css 里没有 .platter');
    assert.ok(/var\(--halo\)/.test(platter[1]), '唱片的影子里没有光晕');
  });

  test('每一枚 token 都在文档里写着（代码改了、文档没跟上就红）', () => {
    const css = read('css/app.css');
    const doc = read('docs/color-scheme.md');
    const names = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    const undocumented = [...names].filter((k) => !doc.includes(k));
    assert.deepEqual(undocumented, [], `文档里没写这几枚 token：${undocumented.join(', ')}`);
  });

  test('文档里写的 token 值跟代码一致（改了一边忘了另一边就红）', () => {
    const css = read('css/app.css');
    const doc = read('docs/color-scheme.md');
    // 代码里两份的值：浅色那份在 :root{…} 里，深色那份在 :root[data-theme="dark"]{…} 里
    const valuesOf = (selector) => {
      const at = css.indexOf(selector);
      assert.ok(at >= 0, `css/app.css 里没有 ${selector}`);
      const open = css.indexOf('{', at);
      const close = css.indexOf('}', open);
      const body = css.slice(open + 1, close);
      return new Map([...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
    };
    const codeLight = valuesOf(':root{');
    const codeDark = valuesOf(':root[data-theme="dark"]{');
    let checked = 0;
    for (const line of doc.split('\n')) {
      const m = line.match(/^\|\s*`(--[a-z0-9-]+)`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/);
      if (!m) continue;
      const [, name, light, dark] = m;
      assert.equal(codeLight.get(name), light, `文档里 ${name} 的浅色值跟代码对不上`);
      assert.equal(codeDark.get(name), dark, `文档里 ${name} 的深色值跟代码对不上`);
      checked++;
    }
    assert.ok(checked > 30, `文档里的 token 行太少（${checked} 行），怕是表没写全`);
  });
});

/* ------------------------------------------------------------------ *
 * 六、三个页面：首帧定色 + 钮
 * ------------------------------------------------------------------ */

describe('页面上的主题', () => {
  test('首帧定色的内联脚本在样式表之前（晚一步就会闪一下默认色）', () => {
    for (const file of PAGES) {
      const html = read(file);
      const atScript = html.indexOf("document.documentElement.dataset.theme");
      const atCss = html.indexOf('<link rel="stylesheet"');
      assert.ok(atScript > 0, `${file} 里没有定主题的内联脚本`);
      assert.ok(atCss > 0, `${file} 里没有样式表`);
      assert.ok(atScript < atCss, `${file} 的定色脚本排在样式表后面 ⇒ 首帧会闪`);
      assert.ok(html.includes(`'${LS_THEME}'`), `${file} 的定色脚本没有读 ${LS_THEME}`);
    }
  });

  test('每个页面都有主题钮，且 id 在文案表里（提示按 id 查）', () => {
    for (const file of PAGES) {
      const html = read(file);
      const n = (html.match(/data-theme-toggle/g) || []).length;
      assert.ok(n >= 1, `${file} 里没有主题钮`);
      for (const m of html.matchAll(/<button[^>]*data-theme-toggle[^>]*>/g)) {
        const id = (m[0].match(/\bid="([^"]+)"/) || [])[1] || '';
        assert.ok(id, `${file} 里的主题钮没有 id`);
        assert.ok(TIPS[id], `${file} 的 #${id} 没有说明（文案表里缺这条）`);
        assert.ok(!/\btitle=/.test(m[0]), `${file} 的 #${id} 还留着原生 title（会跟自建提示叠成两层）`);
      }
    }
  });

  test('主题钮上三枚图标齐全（跟随系统 / 浅 / 深）', () => {
    for (const file of PAGES) {
      const html = read(file);
      for (const cls of ['ic-auto', 'ic-light', 'ic-dark']) {
        assert.ok(html.includes(cls), `${file} 里少了 ${cls} 这枚图标`);
      }
    }
  });

  test('房间页在顶栏与建房页各有一颗钮（建房时还没有顶栏）', () => {
    for (const file of ['solo.html', 'bid.html']) {
      const html = read(file);
      assert.ok(html.includes('id="btnTheme"'), `${file} 的顶栏里没有主题钮`);
      assert.ok(html.includes('id="btnThemeGate"'), `${file} 的建房页里没有主题钮`);
    }
  });
});
