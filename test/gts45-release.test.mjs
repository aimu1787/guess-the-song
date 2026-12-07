// GTS-45：版本号与更新记录（ADR-0027）。
//
// 这条缝里有三样东西：
//   ① js/version.mjs —— 全仓库唯一手写的版本号；
//   ② js/changelog.mjs —— 更新记录的数据表，三样产物从它长出来；
//   ③ js/release-ui.mjs —— 页脚版本号 + 更新记录弹层 + 「看过了哪个版本」。
//
// 不开浏览器：DOM / window / localStorage 都是替身，替的是浏览器环境，不是产品代码。
//
// 为什么要有这个测试：
//   ① 版本号散在几个文件里的时候，改一处漏一处 —— 页面上写着 v0.1.0、
//      服务端说 v0.0.9，只有真跑起来对着看才发现得了。
//   ② 更新记录是「数据表 + 生成物」两份：改了数据表忘了重新生成 CHANGELOG.md，
//      仓库里留的就是一份旧的记录（这种错没人会自己看出来）。
//   ③ 「换过版本之后的第一次进页面弹一次」这条规矩，全靠「看过的版本号」记在
//      localStorage 里 —— 记错了就是每次进页面都弹，或者永远不弹。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const { APP_VERSION } = await import('../js/version.mjs');
const { RELEASES, REPO_URL, releaseByVersion, issueUrl, latestRelease, sortedReleases } = await import('../js/changelog.mjs');
const { installReleaseUI, needsUpdate, LS_SEEN_VERSION } = await import('../js/release-ui.mjs');
const { renderChangelog, renderReleaseNotes } = await import('../tools/release-render.mjs');
const { TIPS } = await import('../js/tips.mjs');

/* ------------------------------------------------------------------ *
 * 一、版本号：只有一处手写
 * ------------------------------------------------------------------ */

/** 把注释去掉（只看代码）：块注释 + 整行注释。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('版本号的唯一来源', () => {
  test('js/version.mjs 里的版本号 == package.json 里的 version', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.equal(APP_VERSION, pkg.version,
      '两边对不上：改版本只改了一处（js/version.mjs 或 package.json）');
  });

  test('版本号长得像版本号（x.y.z）', () => {
    assert.match(APP_VERSION, /^\d+\.\d+\.\d+$/);
  });

  test('代码里没有第二份手写的版本号', () => {
    // 只查代码面：页面、服务端、模块。文档与生成物里出现版本号是应该的。
    // 两处除外：js/version.mjs（就是它本身）与 js/changelog.mjs（数据表里版本号是内容）。
    const skip = new Set(['js/version.mjs', 'js/changelog.mjs']);
    const files = [
      'serve.mjs', 'index.html', 'solo.html', 'bid.html',
      ...fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.mjs') || f.endsWith('.js')).map((f) => `js/${f}`),
      ...fs.readdirSync(path.join(ROOT, 'server')).filter((f) => f.endsWith('.mjs')).map((f) => `server/${f}`),
    ].filter((f) => !skip.has(f));
    const literal = new RegExp(`['"\`]${APP_VERSION.replace(/\./g, '\\.')}['"\`]`);
    for (const f of files) {
      const src = stripComments(read(f));
      assert.ok(!literal.test(src),
        `${f} 里又手写了一份版本号（'${APP_VERSION}'）：版本号只该在 js/version.mjs 里写一次`);
    }
  });

  test('页面上的版本号不是写死在 HTML 里的', () => {
    // 页面里那颗版本号是空的（v—），由 js/release-ui.mjs 按 js/version.mjs 填
    for (const f of ['index.html', 'solo.html', 'bid.html']) {
      assert.ok(read(f).includes('v—'), `${f} 里的版本号该留空（v—），由脚本填`);
    }
  });

  test('服务端从 js/version.mjs 取版本号', () => {
    const src = read('serve.mjs');
    assert.match(src, /import\s*\{\s*APP_VERSION\s*\}\s*from\s*'\.\/js\/version\.mjs'/);
  });
});

/* ------------------------------------------------------------------ *
 * 二、更新记录的数据表
 * ------------------------------------------------------------------ */

describe('更新记录的数据表', () => {
  test('版本号唯一、格式合法、新的在前', () => {
    const seen = new Set();
    let prev = null;
    for (const rel of RELEASES) {
      assert.match(rel.version, /^\d+\.\d+\.\d+$/, `版本号 ${rel.version} 不合法`);
      assert.ok(!seen.has(rel.version), `版本号 ${rel.version} 出现了两次`);
      seen.add(rel.version);
      assert.match(rel.date, /^\d{4}-\d{2}-\d{2}$/, `版本 ${rel.version} 的日期不像日期`);
      if (prev) {
        const a = prev.split('.').map(Number);
        const b = rel.version.split('.').map(Number);
        const older = a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]) || (a[0] === b[0] && a[1] === b[1] && a[2] > b[2]);
        assert.ok(older, `版本 ${rel.version} 排在 ${prev} 后面了：新的要排在前面`);
      }
      prev = rel.version;
    }
  });

  test('每条记录都有文字；issue 号是数字（GitHub issue 号，不是 GTS 任务号）', () => {
    for (const rel of RELEASES) {
      for (const g of rel.groups || []) {
        for (const it of g.items || []) {
          assert.ok(it.text && it.text.length > 0, `版本 ${rel.version} 的「${g.title}」里有条记录没文字`);
          if (it.issue !== undefined) {
            assert.ok(Number.isInteger(it.issue), `issue 号得是整数：${it.issue}`);
          }
        }
      }
    }
  });

  test('小节按功能域分、标题不重样', () => {
    for (const rel of RELEASES) {
      const titles = (rel.groups || []).map((g) => g.title);
      assert.equal(new Set(titles).size, titles.length, `版本 ${rel.version} 里有两节同名`);
      assert.ok(titles.length > 0, `版本 ${rel.version} 一个小节都没有`);
    }
  });

  test('条目只写功能点：一行放得下', () => {
    // 更新记录是给人看「这一版能干什么」的，不是原理说明书 ——
    // 一条写长了，就说明混进实现细节了（那属于代码与 ADR）。
    for (const rel of RELEASES) {
      for (const g of rel.groups || []) {
        for (const it of g.items || []) {
          assert.ok(it.text.length <= 32,
            `版本 ${rel.version} 的「${g.title}」里有条太长了（${it.text.length} 字）：${it.text}`);
        }
      }
    }
  });

  test('新的版本排在前面：排序由代码保证', () => {
    const sorted = sortedReleases([
      { version: '0.9.0' }, { version: '1.2.3' }, { version: '1.10.0' }, { version: '1.2.10' },
    ]);
    assert.deepEqual(sorted.map((r) => r.version), ['1.10.0', '1.2.10', '1.2.3', '0.9.0']);
  });

  test('issue 号链到 GitHub 上那一条', () => {
    assert.equal(issueUrl(12), `${REPO_URL}/issues/12`);
    assert.ok(REPO_URL.startsWith('https://github.com/'));
  });

  test('贡献者要么不写，要么写了就有名字；仓库主人自己不用写', () => {
    for (const rel of RELEASES) {
      if (rel.contributors === undefined) continue;
      assert.ok(Array.isArray(rel.contributors) && rel.contributors.length > 0,
        `版本 ${rel.version} 的贡献者写了但是空的：写不了就整节别要`);
      for (const c of rel.contributors) assert.ok(String(c).trim().length > 0);
      // 这个仓库就是 aimu1787 的 ⇒ 主人自己不用进贡献者名单
      assert.ok(!rel.contributors.includes('aimu1787'),
        `版本 ${rel.version} 的贡献者里写了仓库主人自己：不用写`);
      assert.ok(!rel.contributors.includes('yep'),
        `版本 ${rel.version} 的贡献者里写了主人自己：不用写`);
    }
  });

  test('能按版本号找到那一版，也能拿到最新的一版', () => {
    assert.ok(latestRelease());
    assert.equal(releaseByVersion(latestRelease().version).version, latestRelease().version);
    assert.equal(releaseByVersion('0.0.0'), null);
  });
});

/* ------------------------------------------------------------------ *
 * 三、生成物：CHANGELOG.md 跟数据表对得上
 * ------------------------------------------------------------------ */

describe('CHANGELOG.md', () => {
  test('仓库里那份跟数据表生成的完全一样', () => {
    assert.equal(read('CHANGELOG.md'), renderChangelog(RELEASES),
      '改了 js/changelog.mjs 却忘了重新生成：跑一次 npm run changelog');
  });

  test('生成器自己说一声「是最新的」', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'gen-changelog.mjs'), '--check'],
      { cwd: ROOT, encoding: 'utf8' });
    assert.match(out, /最新/);
  });

  test('一个版本一个大节：新版本不覆盖旧版本', () => {
    const md = renderChangelog(RELEASES);
    for (const rel of RELEASES) {
      assert.ok(md.includes(`## v${rel.version}（${rel.date}）`), `缺 v${rel.version} 那一节`);
    }
  });

  test('发版说明：有重点更新与怎么跑起来；这一版没有改进与修复', () => {
    const rel = latestRelease();
    const notes = renderReleaseNotes(rel);
    assert.ok(notes.includes('## 重点更新'));
    assert.ok(notes.includes('## 怎么跑起来'));
    // 「改进与修复」那一节：数据里有就出现，没有就别留一个空标题（0.1.0 没有，0.2.0 有）
    const hasFixes = !!(rel.fixes && rel.fixes.length);
    assert.equal(notes.includes('## 改进与修复'), hasFixes,
      hasFixes ? '这一版有改进与修复，就该有那一节' : '这一版没有改进与修复，就别留那个标题');
    // 贡献者：这一版没有人可写（仓库主人自己不用列）⇒ 整节不出现
    assert.ok(!notes.includes('贡献者'), '没有贡献者就别留那个标题');
    assert.ok(!renderChangelog(RELEASES).includes('贡献者'), 'CHANGELOG.md 里也别留那个标题');
    // 渲染器本身还留着这个能力（以后的版本可能用得上），只是这一版没用
    const withFixes = renderReleaseNotes({
      version: '9.9.9', date: '2030-01-01', groups: [], fixes: [{ text: 'x' }], run: [],
    });
    assert.ok(withFixes.includes('## 改进与修复'));
    const without = renderReleaseNotes({ version: '9.9.9', date: '2030-01-01', groups: [], fixes: [], run: [] });
    assert.ok(!without.includes('贡献者'), '没有贡献者就别留那个标题');
  });

  test('发版说明：正文不带版本号抬头与日期行', () => {
    const rel = latestRelease();
    const notes = renderReleaseNotes(rel);
    assert.ok(!notes.includes(`v${rel.version}`), '正文里别再写版本号：GitHub release 页面自己显示');
    assert.ok(!notes.includes(rel.date), '正文里别再写日期：GitHub release 页面自己显示');
    assert.ok(notes.startsWith(rel.summary), '正文直接从概述开始');
    // 更新记录（累积的那一份）不受影响：那里版本号与日期都要在
    assert.ok(renderChangelog(RELEASES).includes(`## v${rel.version}（${rel.date}）`));
  });
});

/* ------------------------------------------------------------------ *
 * 四、页面上的那一份
 * ------------------------------------------------------------------ */

/** 够用的假 DOM：能挂事件、装文本、装子节点。 */
function mkDoc() {
  return {
    body: { appendChild() {} },
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        dataset: {},
        style: {},
        children: [],
        handlers: {},
        hidden: false,
        textContent: '',
        className: '',
        setAttribute() {},
        append(...kids) { this.children.push(...kids); },
        appendChild(kid) { this.children.push(kid); return kid; },
        addEventListener(type, fn) { this.handlers[type] = fn; },
      };
    },
  };
}

/** 假 localStorage。 */
function mkStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    _map: map,
  };
}

/** 把一棵假 DOM 树里的文字全捞出来。 */
function textOf(node) {
  if (!node) return '';
  if (typeof node.textContent === 'string' && node.children.length === 0) return node.textContent;
  return node.children.map(textOf).join('');
}

describe('页脚版本号与更新记录弹层', () => {
  test('「看过了哪个版本」：看过就不提示，没看过才提示', () => {
    assert.equal(needsUpdate('0.1.0', '0.1.0'), false);
    assert.equal(needsUpdate('0.0.9', '0.1.0'), true);
    assert.equal(needsUpdate(null, '0.1.0'), true);
    assert.equal(needsUpdate('', '0.1.0'), true);
  });

  test('版本号填在页脚那颗钮上', () => {
    const doc = mkDoc();
    const chip = doc.createElement('button');
    const storage = mkStorage({ [LS_SEEN_VERSION]: APP_VERSION });
    installReleaseUI({ doc, win: mkDoc(), storage, chip, version: APP_VERSION });
    assert.equal(chip.textContent, `v${APP_VERSION}`);
  });

  test('换了版本之后的第一次进页面：单机页弹一次，房间页只挂角标', () => {
    // 单机页：自动弹
    const doc = mkDoc();
    const chip = doc.createElement('button');
    const storage = mkStorage();
    const ui = installReleaseUI({ doc, win: mkDoc(), storage, chip, version: APP_VERSION, prompt: 'modal' });
    assert.equal(ui.isStale(), true);
    assert.equal(storage.getItem(LS_SEEN_VERSION), APP_VERSION, '弹过就算看过了');

    // 房间页：不弹，只挂角标
    const doc2 = mkDoc();
    const chip2 = doc2.createElement('button');
    const badge = doc2.createElement('span');
    badge.hidden = true;
    const storage2 = mkStorage();
    const ui2 = installReleaseUI({ doc: doc2, win: mkDoc(), storage: storage2, chip: chip2, badge, version: APP_VERSION, prompt: 'badge' });
    assert.equal(ui2.isStale(), true);
    assert.equal(badge.hidden, false, '房间页该挂个「新」角标');
    assert.equal(storage2.getItem(LS_SEEN_VERSION), null, '没弹过就别记「看过了」');
  });

  test('看过这一版之后：不再弹，角标也不挂', () => {
    const doc = mkDoc();
    const badge = doc.createElement('span');
    badge.hidden = true;
    const ui = installReleaseUI({
      doc, win: mkDoc(), storage: mkStorage({ [LS_SEEN_VERSION]: APP_VERSION }),
      chip: doc.createElement('button'), badge, version: APP_VERSION, prompt: 'badge',
    });
    assert.equal(ui.isStale(), false);
    assert.equal(badge.hidden, true);
  });

  test('点版本号：弹层挂到页面上，顺手记下「看过了」', () => {
    const doc = mkDoc();
    const nodes = [];
    doc.body = { appendChild(n) { nodes.push(n); } };
    const chip = doc.createElement('button');
    const storage = mkStorage({ [LS_SEEN_VERSION]: APP_VERSION });
    installReleaseUI({ doc, win: mkDoc(), storage, chip, version: APP_VERSION });
    assert.equal(nodes.length, 0, '没点就不该挂弹层');

    chip.handlers.click();
    assert.equal(nodes.length, 1, '点了就该把弹层挂上来');
    assert.equal(nodes[0].hidden, false, '挂上来就该是开着的');
    assert.equal(storage.getItem(LS_SEEN_VERSION), APP_VERSION);
  });

  test('三个页面都有页脚版本号；房间页的角标也在', () => {
    assert.ok(read('index.html').includes('id="appVer"'));
    for (const f of ['solo.html', 'bid.html']) {
      const src = read(f);
      assert.ok(src.includes('id="roomVer"'), `${f} 没有页脚版本号`);
      assert.ok(src.includes('id="roomVerBadge"'), `${f} 没有「新」角标`);
      assert.ok(src.includes('class="pagefoot"'), `${f} 没有页脚`);
    }
  });

  test('房间页的角标是版本号右上角的一颗 ✨', () => {
    for (const f of ['solo.html', 'bid.html']) {
      const src = read(f);
      assert.match(src, /class="verwrap"/, `${f} 的版本号该有个外壳来挂角标`);
      assert.match(src, /<span id="roomVerBadge" class="verbadge" hidden aria-hidden="true">✨<\/span>/, `${f} 的角标该是颗 ✨`);
    }
  });

  test('✨ 是纯装饰：不点、没提示', () => {
    for (const f of ['solo.html', 'bid.html']) {
      const src = read(f);
      assert.ok(!/<button[^>]*id="roomVerBadge"/.test(src), `${f} 的角标不该是能按的钮`);
      assert.ok(!/id="roomVerBadge"[^>]*aria-label/.test(src), `${f} 的角标不该带 aria-label`);
    }
    assert.equal(TIPS.roomVerBadge, undefined, '角标不该有提示');
    const ui = read('js/release-ui.mjs');
    assert.ok(!/badge\.addEventListener/.test(ui), '角标不该挂点击');
    const css = read('css/app.css');
    const badgeRule = css.match(/\.verbadge\{[^}]*\}/)[0];
    assert.ok(!/cursor:pointer/.test(badgeRule), '角标不该看着像能按');
    assert.match(badgeRule, /pointer-events:none/);
  });

  test('GitHub 图标钮在页脚里、版本号右边', () => {
    for (const f of ['index.html', 'solo.html', 'bid.html']) {
      const src = read(f);
      const wrap = src.indexOf('class="verwrap"');
      const gh = src.indexOf('id="verGh"');
      assert.ok(wrap > 0, `${f} 没有版本号外壳`);
      assert.ok(gh > wrap, `${f} 的 GitHub 钮该在版本号右边`);
    }
  });

  test('GitHub 图标钮：地址与图标都在里面', () => {
    const doc = mkDoc();
    const repoLink = doc.createElement('a');
    installReleaseUI({
      doc, win: mkDoc(), storage: mkStorage({ [LS_SEEN_VERSION]: APP_VERSION }),
      chip: doc.createElement('button'), repoLink, version: APP_VERSION,
    });
    assert.equal(repoLink.href, REPO_URL);
    assert.match(repoLink.innerHTML, /<svg/, '图标得是 SVG，不是文字');
  });

  test('页脚在内容流里，不在固定层里（房间页的固定件别把它压住）', () => {
    // 房间页：页脚在 .mwrap 里（</main> 之后、.mwrap 的 </div> 之前）
    for (const f of ['solo.html', 'bid.html']) {
      const src = read(f);
      const foot = src.indexOf('class="pagefoot"');
      const main = src.indexOf('</main>');
      const bottombar = src.indexOf('class="bottombar"');
      assert.ok(foot > main, `${f} 的页脚不在内容末尾`);
      assert.ok(foot < bottombar, `${f} 的页脚跑到固定底栏里去了`);
    }
    // 单机页：页脚在 .deck 里（</section> 之后、</main> 之前）
    const idx = read('index.html');
    const foot = idx.indexOf('class="pagefoot"');
    const end = idx.indexOf('</main>');
    assert.ok(foot > 0 && foot < end, '单机页的页脚该在 .deck 里');
  });

  test('页脚那颗钮在提示表里有说明', () => {
    assert.ok(TIPS.appVer, 'appVer 没有说明');
    assert.ok(TIPS.roomVer, 'roomVer 没有说明');
  });

  test('房间页新增的 id 登记进 els.mjs（页面契约）', () => {
    const els = read('js/room-page/els.mjs');
    assert.match(els, /roomVer:\s*'#roomVer'/);
    assert.match(els, /roomVerBadge:\s*'#roomVerBadge'/);
  });

  test('样式：用 hidden 藏起来的类都得配 [hidden] 守卫', () => {
    const css = read('css/app.css');
    assert.match(css, /\.verbadge\[hidden\]\{\s*display:none/);
    assert.match(css, /\.pagefoot\{/);
    assert.match(css, /\.verchip\{/);
  });

  test('版本号那颗钮不描边；✨ 挂在版本号右上角', () => {
    const css = read('css/app.css');
    const chipRule = css.match(/\.verchip\{[^}]*\}/)[0];
    assert.ok(!/border:\s*1px/.test(chipRule), '版本号那颗钮不该描边');
    assert.match(chipRule, /border:0/);
    const wrapRule = css.match(/\.verwrap\{[^}]*\}/)[0];
    assert.match(wrapRule, /position:relative/, '外壳得是定位的参照');
    const badgeRule = css.match(/\.verbadge\{[^}]*\}/)[0];
    assert.match(badgeRule, /position:absolute/);
    assert.match(badgeRule, /top:/);
    assert.match(badgeRule, /right:/);
  });
});

/* ------------------------------------------------------------------ *
 * 五、弹层渲染
 * ------------------------------------------------------------------ */

describe('更新记录弹层的内容', () => {
  test('版本、小节、条目都在；issue 号挂在条目后面', () => {
    const doc = mkDoc();
    const chip = doc.createElement('button');
    const ui = installReleaseUI({
      doc, win: mkDoc(), storage: mkStorage({ [LS_SEEN_VERSION]: APP_VERSION }),
      chip, version: APP_VERSION,
      releases: [{
        version: '1.2.3', date: '2030-01-02', summary: '一句话',
        groups: [{ id: 'g', title: '模式', items: [{ text: '条目一' }, { text: '条目二', issue: 42 }] }],
        fixes: [{ text: '修好了' }],
        contributors: ['某人'],
      }],
    });
    ui.open();

    // 弹层挂在 body 上：把 body 换成会记东西的替身，重来一遍
    const doc2 = mkDoc();
    const nodes = [];
    doc2.body = { appendChild(n) { nodes.push(n); } };
    const chip2 = doc2.createElement('button');
    const ui2 = installReleaseUI({
      doc: doc2, win: mkDoc(), storage: mkStorage({ [LS_SEEN_VERSION]: APP_VERSION }),
      chip: chip2, version: APP_VERSION,
      releases: [{
        version: '1.2.3', date: '2030-01-02', summary: '一句话',
        groups: [{ id: 'g', title: '模式', items: [{ text: '条目一' }, { text: '条目二', issue: 42 }] }],
        fixes: [{ text: '修好了' }],
        contributors: ['某人'],
      }],
    });
    ui2.open();

    assert.equal(nodes.length, 1, '弹层该挂在 body 上');
    const text = textOf(nodes[0]);
    assert.ok(text.includes('v1.2.3'), '缺版本号');
    assert.ok(text.includes('一句话'), '缺概述');
    assert.ok(text.includes('模式'), '缺小节标题');
    assert.ok(text.includes('条目一') && text.includes('条目二'), '缺条目');
    assert.ok(text.includes('#42'), 'issue 号没显示');
    assert.ok(text.includes('改进与修复'), '缺「改进与修复」');
    assert.ok(text.includes('某人'), '缺贡献者');
    assert.ok(!text.includes('GitHub 仓库'), 'GitHub 按钮挪到页脚去了，弹层里不该再有');
  });

  test('新的版本排在前面：数据表没排好也照样', () => {
    const doc = mkDoc();
    const nodes = [];
    doc.body = { appendChild(n) { nodes.push(n); } };
    const ui = installReleaseUI({
      doc, win: mkDoc(), storage: mkStorage({ [LS_SEEN_VERSION]: APP_VERSION }),
      chip: doc.createElement('button'), version: APP_VERSION,
      releases: [
        { version: '0.9.0', date: '2026-01-01', groups: [{ id: 'g', title: '旧', items: [{ text: '旧的' }] }] },
        { version: '1.2.3', date: '2030-01-02', groups: [{ id: 'g', title: '新', items: [{ text: '新的' }] }] },
      ],
    });
    ui.open();
    const text = textOf(nodes[0]);
    assert.ok(text.indexOf('v1.2.3') < text.indexOf('v0.9.0'), '新的版本该排在前面');
  });
});
