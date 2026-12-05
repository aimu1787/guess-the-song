// 纠错面（ADR-0022）的浏览器侧：报告弹窗 + 纠错列表 + 处理表单。
//
// 谁用：
//   · 房间页（solo.html / bid.html）：只用报告弹窗（副歌阶段才开得了）——
//     房间客人报的东西进服务端的收件箱，房间里记一行「某某 报了一条纠错（N 项）」。
//   · 单机页（index.html）：报告弹窗 + 纠错列表 + 处理表单 ——
//     曲库主人看得到别人报的东西，点「处理」才改曲库里那份 <文件名>.json。
//
// 三块 UI 各自造自己的 DOM（挂到 body 上），不碰页面自己的节点：
// 这样两个页面的结构差得远（房间页的歌名容器在 .mid-info 里，单机页的要新加 .songinfo），
// 而弹窗本身可以完全共用一份代码。模块顶层零副作用：DOM 在工厂函数里造。
//
// 这一层只管「收集 + 显示」，不碰协议：请求由页面自己发（房间页走 roomId + pid，
// 单机页走 x-dav-sid 会话），回调进来。

// 能指哪几项错 —— 跟服务端 server/corrections.mjs 的 CORRECTION_FIELDS 一一对应
// 只有三项：时长不算错（时长是播放器的口径，不是元数据；歌放慢放快都轮不到主人改）
export const CORRECTION_ITEMS = [
  { key: 'title', label: '歌名不对', form: '歌名' },
  { key: 'artist', label: '演唱者不对', form: '演唱者' },
  { key: 'year', label: '年份不对', form: '年份' }
];

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function esc(s) {
  return String(s == null ? '' : s);
}

// 一块遮罩 + 一张卡片。close 回调在关掉时给页面一个机会（清状态等）。
function makeModal({ title, onClose }) {
  const root = el('div', 'corr');
  root.hidden = true;
  const card = el('div', 'corr-card');
  const head = el('div', 'corr-head');
  const h1 = el('div', 'corr-h1', title);
  const ctx = el('div', 'corr-ctx');
  const x = el('button', 'corr-x', '×');
  x.type = 'button';
  x.title = '关闭';
  x.setAttribute('aria-label', '关闭');
  const headL = el('div', 'corr-head-l');
  headL.appendChild(h1);
  headL.appendChild(ctx);
  head.appendChild(headL);
  head.appendChild(x);
  const body = el('div', 'corr-body');
  const foot = el('div', 'corr-foot');
  const err = el('div', 'corr-err');
  const btns = el('div', 'corr-btns');
  foot.appendChild(err);
  foot.appendChild(btns);
  card.appendChild(head);
  card.appendChild(body);
  card.appendChild(foot);
  root.appendChild(card);
  document.body.appendChild(root);

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    root.hidden = true;
    if (onClose) onClose();
  }
  function show() {
    closed = false;
    err.textContent = '';
    root.hidden = false;
  }
  x.addEventListener('click', close);
  // 点遮罩外面 = 关闭（点在卡片里不关）
  root.addEventListener('click', (e) => { if (e.target === root) close(); });
  // Esc = 关闭
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !root.hidden) close();
  });
  return { root, card, ctx, body, foot, btns, err, close, show, get isOpen() { return !root.hidden; } };
}

function button(text, cls, onClick) {
  const b = el('button', cls || 'corr-btn', text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/**
 * 报告弹窗：勾哪几项不对、每一项下面写一句说明（可以留空），然后提交。
 * onSubmit(fields) 收到 {title:'…',artist:'…',…}（只有勾上的那几项，说明可以空串）。
 * onSubmit 可以返回 Promise：成功就关窗，抛错就把错误显示在窗里（不关）。
 */
export function createCorrectionDialog({ onSubmit } = {}) {
  const m = makeModal({ title: '报错' });
  const items = [];
  for (const it of CORRECTION_ITEMS) {
    const lab = el('label', 'corr-item');
    const chk = el('input', 'corr-chk');
    chk.type = 'checkbox';
    chk.dataset.key = it.key;
    lab.appendChild(chk);
    lab.appendChild(el('span', 'corr-lbl', it.label));
    const note = el('input', 'corr-note');
    note.type = 'text';
    note.dataset.key = it.key;
    note.maxLength = 200;
    note.placeholder = '哪儿不对？（可以不填）';
    note.hidden = true;
    // 勾上才让填说明：报告要说清「哪一项不对」，说明是补充
    chk.addEventListener('change', () => { note.hidden = !chk.checked; });
    m.body.appendChild(lab);
    m.body.appendChild(note);
    items.push({ it, chk, note });
  }
  m.btns.appendChild(button('取消', 'corr-btn ghost', () => m.close()));
  const submit = button('提交', 'corr-btn primary', async () => {
    const fields = {};
    for (const { it, chk, note } of items) {
      if (!chk.checked) continue;
      fields[it.key] = note.value.trim().slice(0, 200);
    }
    if (!Object.keys(fields).length) {
      m.err.textContent = '至少选一项';
      return;
    }
    submit.disabled = true;
    try {
      if (onSubmit) await onSubmit(fields);
      m.close();
    } catch (e) {
      m.err.textContent = String((e && e.message) || e || '提交失败');
    } finally {
      submit.disabled = false;
    }
  });
  m.btns.appendChild(submit);

  return {
    /** 打开：ctx = {title, artist, year}（当前这首歌的上下文，给人看的） */
    open(ctx = {}) {
      for (const { chk, note } of items) { chk.checked = false; note.value = ''; note.hidden = true; }
      // 歌名、歌手、年份同一格式：' · ' 分隔；空的就不要那一段
      const parts = [esc(ctx.title || ''), esc(ctx.artist || ''), esc(ctx.year || '')].filter(Boolean);
      m.ctx.textContent = parts.length ? parts.join(' · ') : '';
      m.err.textContent = '';
      m.show();
    },
    close: m.close,
    get isOpen() { return m.isOpen; }
  };
}

/**
 * 纠错列表 + 处理表单（曲库主人用）。
 *   · getSid()   —— 拿 DAV 会话 id（读列表 / 处理都要它：只有曲库主人看得到别人报的东西）
 *   · getJson(rel) —— 读曲库里那份 <文件名>.json（处理表单的初值）
 *   · onSaved(row) —— 处理完的回调（页面刷新列表、刷新曲库）
 *   · onError(msg) —— 出错时的回调（页面弹提示条）
 */
export function createCorrectionList({ getSid, getJson, onSaved, onIgnored, onError, onSessionExpired } = {}) {
  const m = makeModal({ title: '纠错列表' });
  const table = el('table', 'corr-table');
  const thead = el('thead');
  const trh = el('tr');
  for (const h of ['歌名', '演唱者', '哪几项不对', '说明', '来源', '处理']) trh.appendChild(el('th', null, h));
  thead.appendChild(trh);
  const tbody = el('tbody');
  table.appendChild(thead);
  table.appendChild(tbody);
  m.body.appendChild(table);
  m.btns.appendChild(button('关闭', 'corr-btn ghost', () => m.close()));

  const api = async (path, body, retry = true) => {
    const sid = getSid ? getSid() : '';
    if (!sid) throw new Error('还没连上曲库');
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: {
        'content-type': 'application/json',
        'x-dav-sid': sid
      },
      body: body ? JSON.stringify(body) : undefined
    });
    // 服务重启过 ⇒ 服务端的会话没了（会话在内存里）⇒ 让页面重建一个再来一次
    if (res.status === 410 && retry && onSessionExpired) {
      await onSessionExpired();
      return api(path, body, false);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  };

  // 「说明」那一列：把每项的说明拼起来（没说明就只写哪一项不对）
  function noteText(notes) {
    const out = [];
    for (const it of CORRECTION_ITEMS) {
      const v = notes && notes[it.key];
      if (v == null) continue;
      out.push(v ? `${it.label}：${v}` : it.label);
    }
    return out.join('；');
  }
  function whichText(notes) {
    const out = [];
    for (const it of CORRECTION_ITEMS) if (notes && notes[it.key] != null) out.push(it.label);
    return out.join('、');
  }

  let rows = [];
  function render() {
    tbody.textContent = '';
    const pending = rows.filter((r) => r.status !== 'applied' && r.status !== 'ignored');
    // 「已纠过」跟「待处理」是两回事：纠过的歌（applied_at > 0）以后不会再被重新刮削，
    // 但它要是又被报了一次，就还得再处理一遍（那时它不在待处理里，在这儿）。
    const fixed = rows.filter((r) => Number(r.appliedAt) > 0);
    // 「忽略」过的：主人看过说这条不算错，作废了（没改过值，歌照样能重新刮）
    const ignored = rows.filter((r) => r.status === 'ignored');
    if (!pending.length) {
      const tr = el('tr');
      const td = el('td', 'corr-none', (fixed.length || ignored.length) ? '没有待处理的纠错。' : '还没有人报过错。');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    for (const r of pending) {
      const tr = el('tr');
      tr.appendChild(el('td', null, r.title || '—'));
      tr.appendChild(el('td', null, r.artist || '—'));
      tr.appendChild(el('td', null, whichText(r.notes)));
      tr.appendChild(el('td', 'corr-notes', noteText(r.notes)));
      tr.appendChild(el('td', null, r.source === 'solo' ? '单机模式' : '在线模式'));
      const td = el('td');
      td.appendChild(button('处理', 'corr-btn primary', () => openApply(r)));
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    // 已纠错的那部分：只是个数（那些歌以后不会再被重新刮削）
    if (fixed.length) {
      const tr = el('tr', 'corr-applied-row');
      const td = el('td', 'corr-none', `已纠错 ${fixed.length} 首（这些歌不会再被重新刮削）`);
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    if (ignored.length) {
      const tr = el('tr', 'corr-applied-row');
      const td = el('td', 'corr-none', `已忽略 ${ignored.length} 条（主人说这些不算错，没改过值）`);
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
  }

  // 处理表单：值从曲库里那份 json 取，纠错说明小字显示在对应输入框下面
  function openApply(row) {
    const f = makeModal({ title: '处理纠错' });
    const ctx = el('div', 'corr-rel', row.rel || '');
    f.ctx.textContent = '';
    f.ctx.appendChild(ctx);
    const form = el('div', 'corr-form');
    const inputs = {};
    // 用户已经动手改过的格子：初值来了也不能冲掉（ADR-0022）
    const touched = new Set();
    for (const it of CORRECTION_ITEMS) {
      const wrap = el('div', 'corr-fwrap');
      const lab = el('label', 'corr-f');
      lab.appendChild(el('span', 'corr-fl', it.form));
      const inp = el('input', 'corr-in');
      inp.type = 'text';
      inp.dataset.key = it.key;
      lab.appendChild(inp);
      wrap.appendChild(lab);
      const note = el('div', 'corr-fnote');
      const v = row.notes && row.notes[it.key];
      if (v != null) note.textContent = v ? `${it.label}：${v}` : `${it.label}（没写说明）`;
      wrap.appendChild(note);
      form.appendChild(wrap);
      inputs[it.key] = inp;
      inp.addEventListener('input', () => touched.add(it.key));
    }
    f.body.appendChild(form);
    // 三颗钮：忽略（作废这条报告，不改值）/ 取消（先不管它，还在列表里）/ 保存（改值写回曲库）
    // 忽略排在最左边（.left 会把它推到行首），跟右边那两颗分开，别点错。
    const ignoreBtn = button('忽略', 'corr-btn ghost left', async () => {
      ignoreBtn.disabled = true;
      try {
        const data = await api('/api/corrections/ignore', { rel: row.rel });
        f.close();
        await refresh();
        if (onIgnored) onIgnored(data.row || row);
      } catch (e) {
        f.err.textContent = String((e && e.message) || e || '忽略失败');
        ignoreBtn.disabled = false;
      }
    });
    ignoreBtn.title = '忽略：不改这首歌，这条报错就此作废（以后再有人报它，还会再列出来）';
    f.btns.appendChild(ignoreBtn);
    f.btns.appendChild(button('取消', 'corr-btn ghost', () => f.close()));
    const save = button('保存', 'corr-btn primary', async () => {
      save.disabled = true;
      try {
        await ready;          // 初值还没到就等一下（免得把空格子存回去）
        const data = await api('/api/corrections/apply', {
          rel: row.rel,
          title: inputs.title.value.trim(),
          artist: inputs.artist.value.trim(),
          year: inputs.year.value.trim()
        });
        f.close();
        await refresh();
        if (onSaved) onSaved(data.row || row);
      } catch (e) {
        f.err.textContent = String((e && e.message) || e || '保存失败');
        save.disabled = false;
        return;
      }
      save.disabled = false;
    });
    f.btns.appendChild(save);
    f.show();
    // 初值：曲库里那份 json（读不到就退回报告里记的歌名 / 歌手）
    // 这份 json 是从 NAS 异步读来的 ⇒ 用户可能已经动手改了 ⇒ 只填「还没动过」的格子，
    // 不然会把人家刚敲的字冲掉（存回去的还是改之前的值，看着像纠错没生效）
    let readyDone = null;
    const ready = new Promise((r) => { readyDone = r; });
    Promise.resolve(getJson ? getJson(row.rel) : null)
      .then((j) => {
        const v = j || {};
        const set = (key, val) => { if (!touched.has(key)) inputs[key].value = val; };
        set('title', v.title != null ? v.title : (row.title || ''));
        set('artist', v.artist != null ? v.artist : (row.artist || ''));
        set('year', v.year != null && v.year !== 0 ? String(v.year) : '');
      })
      .catch(() => {
        if (!touched.has('title')) inputs.title.value = row.title || '';
        if (!touched.has('artist')) inputs.artist.value = row.artist || '';
        f.err.textContent = '曲库里那份 json 读不到，初值用的是报告里写的歌名 / 歌手，保存前请核对';
      })
      .finally(() => readyDone());
  }

  async function refresh() {
    try {
      const data = await api('/api/corrections');
      rows = data.rows || [];
      render();
    } catch (e) {
      rows = [];
      render();
      const msg = String((e && e.message) || e || '读不到纠错列表');
      m.err.textContent = msg;
      if (onError) onError(msg);
    }
  }

  return {
    async open() {
      m.show();
      await refresh();
    },
    close: m.close,
    refresh,
    get isOpen() { return m.isOpen; }
  };
}
