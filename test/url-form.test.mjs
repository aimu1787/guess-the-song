// GTS-34：页面地址一律**不带 .html 后缀**（ADR-0013）。
//
// 缝：两处 —— ① 仓库里所有「跳转目标」的字面量（location.href / location.assign /
//        location.replace / homeHref）与「以 .html 结尾的字符串字面量」；
//        ② 服务端静态面（server/static.mjs 的 serveStatic）：/solo 与 /solo.html 逐字同体。
//
// 为什么要有这个测试：
//   ① 跳转目标是散在 boot.mjs / wiring.mjs 里的一串字面量，漏掉一处没人看得出来
//      （页面上照样跑得通，只是地址栏里多一个 .html，分享出去的链接也跟着多）⇒ 用机械判据钉住。
//   ② 「老链接还能开」是 ADR-0013 敢不改名的前提：服务端认两种形态，这一条得有人保证。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const { serveStatic } = await import('../server/static.mjs');
const { createSoloWiringView, createBidWiringView } = await import('../js/room-page/wiring.mjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// 跳过的目录：没有页面跳转（.thinkrail 是工作区自己的东西）
const SKIP_DIRS = new Set(['.git', 'node_modules', '.thinkrail', 'data', 'test', 'docs']);

// 递归收源码文件：js/ 下的 .js / .mjs
async function collectSources(dir) {
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      out.push(...await collectSources(join(dir, e.name)));
    } else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

// 收集「跳转目标」：只认这些形态 —— 别的一律不算（注释里提到 .html 是另一回事）
function jumpTargets(src) {
  const out = [];
  const patterns = [
    /location\.href\s*=\s*['"]([^'"]*)['"]/g,      // location.href = './solo'
    /location\.(?:assign|replace)\(\s*['"]([^'"]*)['"]/g,
    /homeHref\s*:\s*['"]([^'"]*)['"]/g,            // homeHref: './solo'
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(src)) !== null) out.push(m[1]);
  }
  return out;
}

// 收集「以 .html 结尾的字符串字面量」（注释里的不算 —— 正则要求两边都有引号）
function htmlLiterals(src) {
  const out = [];
  const re = /['"][^'"\n]*\.html['"]/g;
  let m;
  while ((m = re.exec(src)) !== null) out.push(m[0]);
  return out;
}

describe('GTS-34：地址不带 .html', () => {
  test('代码里的跳转目标没有一个带 .html', async () => {
    const files = [...await collectSources(join(ROOT, 'js')), join(ROOT, 'serve.mjs')];
    const bad = [];
    for (const f of files) {
      const src = await readFile(f, 'utf8');
      for (const t of jumpTargets(src)) {
        if (t.includes('.html')) bad.push(`${f.replace(ROOT + '/', '')} → ${t}`);
      }
    }
    assert.deepEqual(bad, [], `这些跳转还带着 .html：\n${bad.join('\n')}`);
  });

  test('js/ 与 serve.mjs 里没有以 .html 结尾的字符串字面量', async () => {
    const files = [...await collectSources(join(ROOT, 'js')), join(ROOT, 'serve.mjs')];
    const bad = [];
    for (const f of files) {
      const src = await readFile(f, 'utf8');
      for (const lit of htmlLiterals(src)) {
        bad.push(`${f.replace(ROOT + '/', '')} → ${lit}`);
      }
    }
    assert.deepEqual(bad, [], `这些字面量还带着 .html：\n${bad.join('\n')}`);
  });

  test('两个房间页的 homeHref 就是 ./solo 与 ./bid', () => {
    assert.equal(createSoloWiringView({}).homeHref, './solo');
    assert.equal(createBidWiringView({}).homeHref, './bid');
  });
});

describe('GTS-34：服务端两种形态逐字同体', () => {
  function mkRes() {
    const out = { status: 0, headers: null, body: '' };
    return {
      out,
      writeHead(status, headers) { out.status = status; out.headers = headers; return this; },
      end(body) { out.body = body === undefined ? '' : body; },
    };
  }

  async function get(pathname) {
    const res = mkRes();
    await serveStatic({ req: {}, res, url: new URL(`http://127.0.0.1${pathname}`), root: ROOT });
    return res.out;
  }

  test('/solo 与 /solo.html 是同一个响应', async () => {
    const a = await get('/solo');
    const b = await get('/solo.html');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    // 响应体是 Buffer：按内容比（strictEqual 比的是引用）
    assert.deepEqual(a.body, b.body);
    assert.equal(a.headers['content-type'], 'text/html; charset=utf-8');
  });

  test('/ 与 /index.html 是同一个响应（单机页入口）', async () => {
    const a = await get('/');
    const b = await get('/index.html');
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, b.body);
  });

  test('/bid 与 /bid.html 是同一个响应', async () => {
    const a = await get('/bid');
    const b = await get('/bid.html');
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, b.body);
  });

  test('/solo/ 带斜杠不是另一种形态：404', async () => {
    const r = await get('/solo/');
    assert.equal(r.status, 404);
  });

  test('/nosuch 还是 404（没扩大的白名单面）', async () => {
    const r = await get('/nosuch');
    assert.equal(r.status, 404);
  });
});
