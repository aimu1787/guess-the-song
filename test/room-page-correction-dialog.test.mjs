// GTS-22：纠错弹窗与纠错列表（浏览器侧，ADR-0022）。
//
// 缝：js/corrections.mjs 的 createCorrectionDialog / createCorrectionList。
// 断言钉四件事：
//   1) 勾上哪一项，那一项下面才出现说明输入框（不勾就不许填）；
//   2) 一项都没勾就提交 ⇒ 窗内提示「至少选一项」，请求不发；
//   3) 提交只带勾上的那几项（说明可以留空 ⇒ 空串）；
//   4) 提交失败（服务端报错）⇒ 错误显示在窗里、窗不关。
//
// 浏览器没有 ⇒ 自带一个极小的 DOM 替身（只实现这个模块用到的那几个动作）。
// 这是本仓库里第二个前端测试（第一个是 test/room-page-guess-history.test.mjs）。

import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';

// ---------- 极小 DOM 替身 ----------
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.className = '';
    this.hidden = false;
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.colSpan = 1;
    this.type = '';
    this.title = '';
    this.placeholder = '';
    this.maxLength = 0;
    this._text = '';
    this._html = '';
    this.listeners = new Map();
    this.parent = null;
  }
  appendChild(c) { this.children.push(c); c.parent = this; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  fire(type, ev = {}) {
    const e = { type, target: this, ...ev };
    for (const fn of this.listeners.get(type) || []) fn(e);
  }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join('');
    return this._text;
  }
  set innerHTML(v) { this._html = String(v ?? ''); this.children = []; }
  get innerHTML() { return this._html; }
  // 找后代（按 className 找，测试里够用）
  all(cls) {
    const out = [];
    for (const c of this.children) {
      if (String(c.className).split(/\s+/).includes(cls)) out.push(c);
      out.push(...c.all(cls));
    }
    return out;
  }
  first(cls) { return this.all(cls)[0] || null; }
  // 找后代（按标签名找）
  byTag(tag) {
    const want = String(tag).toUpperCase();
    const out = [];
    for (const c of this.children) {
      if (c.tagName === want) out.push(c);
      out.push(...c.byTag(tag));
    }
    return out;
  }
}

const docListeners = new Map();
globalThis.document = {
  createElement: (tag) => new FakeEl(tag),
  body: new FakeEl('body'),
  addEventListener(type, fn) {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  },
};

const { createCorrectionDialog, createCorrectionList, CORRECTION_ITEMS } = await import('../js/corrections.mjs');

// 弹窗是挂在 body 上的：找最近挂上来的那个 .corr
function lastModal() {
  const modals = globalThis.document.body.all('corr');
  return modals[modals.length - 1] || null;
}
function submitButton(modal) {
  const btns = modal.all('corr-btn');
  return btns.find((b) => b.textContent === '提交') || null;
}
function checksOf(modal) {
  return modal.all('corr-chk');
}
function noteOf(modal, key) {
  return modal.all('corr-note').find((n) => n.dataset.key === key) || null;
}

describe('GTS-22 · 纠错弹窗', () => {
  test('上下文里没有年份时不留多余的间隔号', () => {
    const dialog = createCorrectionDialog({ onSubmit: async () => {} });
    dialog.open({ title: '测试歌', artist: '测试歌手' });
    assert.equal(lastModal().first('corr-ctx').textContent, '测试歌 · 测试歌手');
    dialog.open({ title: '测试歌', artist: '', year: 0 });
    assert.equal(lastModal().first('corr-ctx').textContent, '测试歌');
  });

  test('勾上哪一项，那一项下面才出现说明输入框', () => {
    const dialog = createCorrectionDialog({ onSubmit: async () => {} });
    dialog.open({ title: '测试歌', artist: '测试歌手', year: 2003 });
    const modal = lastModal();
    assert.ok(modal, '弹窗应该挂在 body 上');
    assert.equal(dialog.isOpen, true);
    // 顶部是当前这首歌的上下文：歌名 · 歌手 · 年份（同一格式，缺的那段不显示）
    assert.match(modal.first('corr-ctx').textContent, /测试歌 · 测试歌手 · 2003/);

    const chks = checksOf(modal);
    assert.equal(chks.length, 3, '三个复选框：歌名 / 演唱者 / 年份（时长不算错）');
    assert.deepEqual(chks.map((c) => c.dataset.key), ['title', 'artist', 'year']);
    // 一开始都没勾，说明框都藏着
    for (const c of chks) assert.equal(noteOf(modal, c.dataset.key).hidden, true);

    // 勾上「演唱者不对」⇒ 只有它那一项的说明框露出来
    const artistChk = chks[1];
    artistChk.checked = true;
    artistChk.fire('change');
    assert.equal(noteOf(modal, 'artist').hidden, false);
    assert.equal(noteOf(modal, 'title').hidden, true);
    assert.equal(noteOf(modal, 'year').hidden, true);
  });

  test('一项都没勾就提交 ⇒ 提示「至少选一项」，不发请求', async () => {
    let called = 0;
    const dialog = createCorrectionDialog({ onSubmit: async () => { called++; } });
    dialog.open({ title: '测试歌' });
    const modal = lastModal();
    submitButton(modal).fire('click');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(called, 0, '一项都没选就不该发请求');
    assert.equal(modal.first('corr-err').textContent, '至少选一项');
    assert.equal(dialog.isOpen, true, '窗还开着（让用户改）');
  });

  test('提交只带勾上的那几项（说明可以留空）', async () => {
    let got = null;
    const dialog = createCorrectionDialog({ onSubmit: async (fields) => { got = fields; } });
    dialog.open({ title: '测试歌', artist: '测试歌手' });
    const modal = lastModal();
    const chks = checksOf(modal);
    chks[0].checked = true;                       // 歌名不对，没写说明
    chks[0].fire('change');
    chks[2].checked = true;                       // 年份不对，写了说明
    chks[2].fire('change');
    noteOf(modal, 'year').value = '其实是 2003 年';

    submitButton(modal).fire('click');
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(got, { title: '', year: '其实是 2003 年' });
    assert.equal(dialog.isOpen, false, '提交成功就关窗');
  });

  test('提交失败 ⇒ 错误显示在窗里、窗不关', async () => {
    const dialog = createCorrectionDialog({ onSubmit: async () => { throw new Error('只有副歌阶段才能报错'); } });
    dialog.open({ title: '测试歌' });
    const modal = lastModal();
    const chks = checksOf(modal);
    chks[1].checked = true;
    chks[1].fire('change');
    submitButton(modal).fire('click');
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(modal.first('corr-err').textContent, '只有副歌阶段才能报错');
    assert.equal(dialog.isOpen, true, '报错了窗不能关');
  });

  test('说明最多 200 字（服务端也这么裁）', () => {
    const dialog = createCorrectionDialog({ onSubmit: async () => {} });
    dialog.open({});
    const note = noteOf(lastModal(), 'title');
    assert.equal(note.maxLength, 200);
    assert.equal(note.placeholder, '哪儿不对？（可以不填）');
  });
});

describe('GTS-22 · 纠错列表', () => {
  const realFetch = globalThis.fetch;
  after(() => { globalThis.fetch = realFetch; });

  test('读列表要带曲库会话；待处理的与已纠错的分开显示', async () => {
    const seen = [];
    globalThis.fetch = async (url, opts = {}) => {
      seen.push({ url, sid: (opts.headers || {})['x-dav-sid'] });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          rows: [
            { rel: '一首歌.mp3', title: '测试歌', artist: '测试歌手', notes: { artist: '歌手写错了' }, status: 'pending', source: 'online', appliedAt: 0 },
            { rel: '另一首.mp3', title: '另一首', artist: '某某', notes: { title: '' }, status: 'applied', source: 'solo', appliedAt: 1700000000000 },
          ],
        }),
      };
    };

    const list = createCorrectionList({ getSid: () => 'sid-1', getJson: async () => null });
    await list.open();
    assert.equal(seen[0].sid, 'sid-1', '读列表必须带曲库会话（只有主人看得到）');

    const modal = lastModal();
    const rows = modal.byTag('tr');
    const texts = rows.map((r) => r.textContent);
    assert.ok(texts.some((t) => t.includes('测试歌') && t.includes('歌手写错了')), '待处理的要列出来');
    assert.ok(texts.some((t) => t.includes('已纠错 1 首')), '已纠错的那部分只报个数');
    // 已处理的那首不该再占一行「处理」
    assert.ok(!texts.some((t) => t.includes('另一首')), '已处理的行不进待处理表');
  });

  test('没连曲库 ⇒ 读不到列表', async () => {
    globalThis.fetch = async () => { throw new Error('连不上'); };
    const errs = [];
    const list = createCorrectionList({ getSid: () => '', getJson: async () => null, onError: (m) => errs.push(m) });
    await list.open();
    assert.ok(errs.length, '出错要回调出去（页面弹提示条）');
  });

  test('处理窗里能「忽略」：作废这条报告，不改值', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url === '/api/corrections/ignore') {
        return { ok: true, status: 200, json: async () => ({ ok: true, row: { rel: '一首歌.mp3', status: 'ignored', appliedAt: 0 } }) };
      }
      // 列表：忽略之前有一条待处理的，忽略之后没了
      const ignored = calls.some((c) => c.url === '/api/corrections/ignore');
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          rows: ignored ? [] : [
            { rel: '一首歌.mp3', title: '测试歌', artist: '测试歌手', notes: { artist: '歌手写错了' }, status: 'pending', source: 'online', appliedAt: 0 },
          ],
        }),
      };
    };

    const ignoredRows = [];
    const list = createCorrectionList({
      getSid: () => 'sid-1',
      getJson: async () => ({ title: '测试歌', artist: '测试歌手', year: 2003 }),
      onIgnored: (row) => ignoredRows.push(row),
    });
    await list.open();

    // 点「处理」⇒ 弹出处理窗（新的一个弹窗）
    const listModal = lastModal();
    const handleBtn = listModal.all('corr-btn').find((b) => b.textContent === '处理');
    handleBtn.fire('click');
    await new Promise((r) => setTimeout(r, 0));

    const applyModal = lastModal();
    assert.deepEqual(
      applyModal.all('corr-btn').map((b) => b.textContent),
      ['忽略', '取消', '保存'],
      '处理窗三颗钮：忽略 / 取消 / 保存'
    );

    applyModal.all('corr-btn').find((b) => b.textContent === '忽略').fire('click');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    const post = calls.find((c) => c.url === '/api/corrections/ignore');
    assert.ok(post, '要发忽略请求');
    assert.equal(post.method, 'POST');
    assert.deepEqual(post.body, { rel: '一首歌.mp3' });
    assert.equal(ignoredRows.length, 1, '回调出去（页面弹提示条）');
    assert.equal(applyModal.hidden, true, '忽略完就关窗');
  });

  test('用户已经改过的格子，不会被曲库那份异步初值冲掉', async () => {
    // 曲库里那份 json 是从 NAS 异步读来的（慢的时候几百毫秒）⇒
    // 用户很可能已经动手改了 ⇒ 初值到了也不能把人家敲的字冲掉（ADR-0022）
    const calls = [];
    let releaseJson = null;
    const jsonPromise = new Promise((r) => { releaseJson = r; });
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      if (url === '/api/corrections/apply') {
        return { ok: true, status: 200, json: async () => ({ ok: true, row: { rel: '一首歌.mp3', status: 'applied' } }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          rows: [{ rel: '一首歌.mp3', title: '测试歌', artist: '测试歌手', notes: {}, status: 'pending', source: 'online', appliedAt: 0 }],
        }),
      };
    };

    const list = createCorrectionList({ getSid: () => 'sid-1', getJson: () => jsonPromise });
    await list.open();
    const listModal = lastModal();
    listModal.all('corr-btn').find((b) => b.textContent === '处理').fire('click');
    await new Promise((r) => setTimeout(r, 0));

    const applyModal = lastModal();
    const inputs = applyModal.all('corr-in');
    // 用户先改歌名
    inputs[0].value = '我改的歌名';
    inputs[0].fire('input');
    // 这时候曲库里那份 json 才读到
    releaseJson({ title: '测试歌', artist: '测试歌手', year: 2003 });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(inputs[0].value, '我改的歌名', '我敲的字不能被初值冲掉');
    assert.equal(inputs[1].value, '测试歌手', '没动过的格子照旧填初值');
    assert.equal(inputs[2].value, '2003');

    applyModal.all('corr-btn').find((b) => b.textContent === '保存').fire('click');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    const post = calls.find((c) => c.url === '/api/corrections/apply');
    assert.ok(post, '要发保存请求');
    assert.equal(post.body.title, '我改的歌名', '存回去的是我改的值');
    assert.equal(post.body.artist, '测试歌手');
  });
});
