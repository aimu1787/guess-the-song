/* 歌单 UI 与接口客户端（ADR-0049）：单机页与房间建房页共用。
 * 歌单本身存在服务端、按曲库键归属；这里只做下拉、记住上次选择、管理弹窗。
 * 系统歌单只读；自定义歌单只有创建者（浏览器玩家身份 clientId）能改删，
 * 强制删除要服务端管理口令（环境变量 PLAYLIST_ADMIN_KEY，没配时按钮不显示）。
 * 顶层不碰 document / localStorage：所有动作都在调用时发生。 */
import { lsGet, lsSet } from './util.js';

export const LS_PLAYLIST = 'guess-the-song.playlist';   // { key: libraryKey, id: playlistId }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 歌单相关的动作按钮一律用图标（文字放 title / aria-label），避免中英文混排拉宽按钮
const ICONS = {
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  edit: '<path d="M4 20l4.5-1 10-10-3.5-3.5-10 10L4 20Z"/><path d="M13.5 6.5L17 10"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  trash: '<path d="M4 7h16M9 7V4.5h6V7M7 7l1 12.5h8L17 7"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>'
};
function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
}
function iconBtn({ act, icon: name, label, id = '', rel = '', cls = '', extra = '' }) {
  const attrs = [
    'type="button"',
    `class="iconbtn sm${cls ? ' ' + cls : ''}"`,
    `data-act="${esc(act)}"`,
    id ? `data-id="${esc(id)}"` : '',
    rel ? `data-rel="${esc(rel)}"` : '',
    `aria-label="${esc(label)}" title="${esc(label)}"`,
    extra
  ].filter(Boolean).join(' ');
  return `<button ${attrs}>${icon(name)}</button>`;
}

function songLine(s, { missing = false, act = '', who = '' } = {}) {
  const title = s.title || (s.rel || '').split('/').pop() || s.rel || '';
  const artist = s.artist ? ` — ${s.artist}` : '';
  const year = s.year ? ` · ${s.year}` : '';
  const miss = missing ? ' <span class="pl-missing">已不在曲库</span>' : '';
  const btn = act ? ` ${iconBtn({ act, icon: act === 'add' ? 'plus' : 'minus', label: who, rel: s.rel || '' })}` : '';
  return `<li class="pl-song${missing ? ' missing' : ''}"><span class="pl-song-name">${esc(title)}${esc(artist)}${esc(year)}${miss}</span>${btn}</li>`;
}

export function createPlaylistsUI({
  els = {},
  getSid = () => '',
  ensureSid = null,          // 需要时换一个歌单面可用的 sid（建房页 connect）
  refreshSid = null,         // 会话失效（410）时刷新并返回新 sid（单机页重建 DAV 会话）
  getClientId = () => '',
  onSelect = () => {},       // (playlistId, playlist|null) — 选中项变化时通知页面
  onChanged = () => {},      // 歌单增删改后通知页面刷新（可能当前选中被删）
} = {}) {
  let list = [];
  let libraryKey = '';
  let adminEnabled = false;
  let scan = { state: 'idle', done: 0, total: 0 };
  let lastSelection = '';
  let pollTimer = null;
  let modal = null;
  let detail = null;
  let activeId = '';
  let searchResults = [];
  let searchFor = '';
  let searchTimer = null;
  let sidForUi = '';          // 建房页 connect 拿到的 sid；单机页为空时用 getSid()
  let sel = {};

  function currentSid() {
    return sidForUi || getSid() || '';
  }

  async function api(path, { method = 'GET', body, retry = true } = {}) {
    let sid = currentSid();
    if (!sid && ensureSid) {
      const got = await ensureSid();
      if (got) { sid = got; if (!getSid()) sidForUi = got; }
    }
    if (!sid) throw new Error('还没连上曲库，歌单暂时用不了');
    const headers = { 'x-dav-sid': sid };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 410 && retry && (refreshSid || ensureSid)) {
      const nsid = refreshSid ? await refreshSid() : await ensureSid();
      if (nsid) {
        if (!getSid()) sidForUi = nsid;
        res = await fetch(path, {
          method,
          headers: { ...headers, 'x-dav-sid': nsid },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
      }
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || `请求失败（${res.status}）`);
    return data;
  }

  function setHint(text, isErr = false) {
    if (!els.playlistHint) return;
    els.playlistHint.textContent = text || '';
    els.playlistHint.classList.toggle('err', !!isErr);
  }

  function scanText() {
    if (scan.state === 'scanning' || scan.state === 'idle') {
      const n = scan.total ? `（${scan.done}/${scan.total}）` : '';
      return `正在整理歌单…${n}`;
    }
    if (scan.state === 'error') return '整理歌单失败，稍后再试';
    return '';
  }

  function storedSelection() {
    const v = lsGet(LS_PLAYLIST);
    if (!v || typeof v !== 'object' || !v.id) return '';
    // 换了曲库就不沿用旧曲库的歌单 id
    if (libraryKey && v.key && v.key !== libraryKey) return '';
    return String(v.id);
  }

  function remember(id) {
    if (!NUL(id)) lsSet(LS_PLAYLIST, { key: libraryKey, id });
  }

  function selectedId() {
    return (els.playlistSelect && els.playlistSelect.value) || '';
  }

  function playlistById(id) {
    return list.find((p) => p.id === id) || null;
  }

  function renderSelect() {
    if (!els.playlistSelect) return;
    const prev = els.playlistSelect.value || lastSelection || storedSelection();
    const cus = list.filter((p) => p.kind === 'custom');
    const decades = list.filter((p) => p.kind === 'system' && String(p.id).startsWith('sys:decade:'));
    const artists = list.filter((p) => p.kind === 'system' && !String(p.id).startsWith('sys:decade:'));
    const opt = (p) => `<option value="${esc(p.id)}">${esc(p.name)}（${p.count || 0} 首）</option>`;
    let html = '<option value="">全部歌曲</option>';
    if (cus.length) html += `<optgroup label="自定义歌单">${cus.map(opt).join('')}</optgroup>`;
    if (decades.length) html += `<optgroup label="年代歌单">${decades.map(opt).join('')}</optgroup>`;
    if (artists.length) html += `<optgroup label="歌手歌单">${artists.map(opt).join('')}</optgroup>`;
    els.playlistSelect.innerHTML = html;
    // 上次选的歌单不在了（被删了 / 不在这个曲库）：回退到「全部歌曲」，不悄悄换池子
    let want = prev && playlistById(prev) ? prev : '';
    if (!want && prev) remember('');
    els.playlistSelect.value = want;
    lastSelection = want;
    if (want !== prev || (prev === '' && storedSelection() === '' && want === '')) {
      // 首次加载也把当前选择同步给页面（单机页要据此设抽歌池）
    }
    syncSelection(true);
  }

  function syncSelection(force = false) {
    const id = selectedId();
    if (!force && id === sel.id) return;
    sel = { id, playlist: playlistById(id) };
    remember(id);
    onSelect(id, sel.playlist);
  }

  function schedulePoll() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => { pollTimer = null; refresh({ silent: true }); }, 700);
  }

  async function refresh({ silent = false } = {}) {
    if (!els.playlistSelect) return;
    try {
      const data = await api('/api/playlists');
      libraryKey = data.libraryKey || '';
      adminEnabled = !!data.adminEnabled;
      list = data.playlists || [];
      scan = data.scan || { state: 'ready' };
      const wasScanning = scan.state === 'scanning' || scan.state === 'idle';
      renderSelect();
      setHint(scanText());
      if (modal && !modal.hidden) renderModal();
      if (wasScanning) schedulePoll();
      else if (detail && activeId && modal && !modal.hidden) {
        // 扫描刚结束：详情里的缺歌标记可能变了，重新取一遍
        if (scan.state === 'ready' && detail._scanStamp !== scan.done) {
          detail._scanStamp = scan.done;
          loadDetail(activeId, { keepSelection: true }).catch(() => {});
        }
      }
    } catch (e) {
      if (!silent) setHint(e.message || '歌单加载失败', true);
    }
  }

  /* ---------- 管理弹窗 ---------- */
  function ensureModal() {
    if (modal) return modal;
    const wrap = document.createElement('div');
    wrap.className = 'plmodal';
    wrap.hidden = true;
    wrap.innerHTML = `<div class="plmodal-card" role="dialog" aria-modal="true" aria-label="管理歌单">
      <div class="plmodal-head">
        <b>管理歌单</b>
        <span class="plmodal-scan" data-scan></span>
        ${iconBtn({ act: 'close', icon: 'close', label: '关闭' })}
      </div>
      <div class="plmodal-cols">
        <div class="plmodal-left">
          <div class="plmodal-new">
            <input type="text" data-new-name maxlength="60" placeholder="新歌单名称" autocomplete="off" />
            ${iconBtn({ act: 'create', icon: 'plus', label: '创建歌单' })}
          </div>
          <p class="plmodal-err" data-err></p>
          <ul class="plmodal-list" data-list></ul>
        </div>
        <div class="plmodal-right" data-detail></div>
      </div>
    </div>`;
    document.body.appendChild(wrap);
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) { wrap.hidden = true; return; }
      const btn = e.target.closest && e.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'close') { wrap.hidden = true; return; }
      if (act === 'create') { onCreate(); return; }
      if (act === 'open') { loadDetail(btn.dataset.id).catch((err) => setModalErr(err.message)); return; }
      if (act === 'rename') { onRename(); return; }
      if (act === 'delete') { onDelete(btn.dataset.id); return; }
      if (act === 'force') { onForceDelete(btn.dataset.id); return; }
      if (act === 'add') { onAdd(btn.dataset.rel); return; }
      if (act === 'remove') { onRemove(btn.dataset.rel); return; }
    });
    wrap.addEventListener('input', (e) => {
      const inp = e.target;
      if (!inp || !inp.dataset) return;
      if (inp.dataset.search !== undefined) { scheduleSearch(inp.value || ''); }
    });
    wrap.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const inp = e.target;
      if (!inp || !inp.dataset) return;
      if (inp.dataset.newName !== undefined) { e.preventDefault(); onCreate(); }
      if (inp.dataset.rename !== undefined) { e.preventDefault(); onRename(); }
    });
    modal = wrap;
    return modal;
  }

  function modalParts() {
    return {
      list: modal.querySelector('[data-list]'),
      detail: modal.querySelector('[data-detail]'),
      err: modal.querySelector('[data-err]'),
      scan: modal.querySelector('[data-scan]'),
      newName: modal.querySelector('[data-new-name]')
    };
  }
  function setModalErr(t) { if (modal) modalParts().err.textContent = t || ''; }

  function renderModal() {
    if (!modal) return;
    const p = modalParts();
    p.scan.textContent = scanText();
    if (p.newName && !p.newName.value && document.activeElement !== p.newName) p.newName.value = '';
    const rowHtml = (pl) => {
      const isCustom = pl.kind === 'custom';
      const isMine = isCustom && pl.creatorId && pl.creatorId === getClientId();
      const badge = pl.kind === 'system' ? '<span class="pl-badge">系统</span>' : (isMine ? '' : '<span class="pl-badge">只读</span>');
      const del = isMine
        ? iconBtn({ act: 'delete', icon: 'trash', label: '删除歌单', id: pl.id, cls: 'danger' })
        : '';
      const active = activeId === pl.id ? ' active' : '';
      return `<li class="pl-row${active}">
        <button type="button" class="pl-open" data-act="open" data-id="${esc(pl.id)}">
          <span class="pl-name">${esc(pl.name)}</span>
          <span class="pl-count">${pl.count || 0} 首</span>${badge}
        </button>${del}
      </li>`;
    };
    // 左侧列表和下拉框同分组、同顺序：自定义 → 年代 → 歌手
    const groups = [
      ['自定义歌单', list.filter((pl) => pl.kind === 'custom')],
      ['年代歌单', list.filter((pl) => pl.kind === 'system' && String(pl.id).startsWith('sys:decade:'))],
      ['歌手歌单', list.filter((pl) => pl.kind === 'system' && !String(pl.id).startsWith('sys:decade:'))]
    ];
    const items = groups.filter(([, arr]) => arr.length)
      .map(([label, arr]) => `<li class="pl-group">${label}</li>${arr.map(rowHtml).join('')}`)
      .join('');
    p.list.innerHTML = items || '<li class="pl-empty">还没有歌单</li>';
    renderDetail();
  }

  function renderDetail() {
    if (!modal) return;
    const box = modalParts().detail;
    if (!detail) { box.innerHTML = '<p class="muted">选一个歌单查看或编辑</p>'; return; }
    const isCustom = detail.kind === 'custom';
    const isMine = isCustom && detail.creatorId && detail.creatorId === getClientId();
    const songs = detail.songs || [];
    // 删除按钮固定在标题同一行右侧：自己建的走普通删除；别人的（且服务端配了管理口令）走强制删除
    let delBtn = '';
    if (isCustom && isMine) {
      delBtn = iconBtn({ act: 'delete', icon: 'trash', label: '删除歌单', id: detail.id, cls: 'danger' });
    } else if (isCustom && !isMine && adminEnabled) {
      delBtn = iconBtn({ act: 'force', icon: 'trash', label: '强制删除', id: detail.id, cls: 'pl-danger' });
    }
    const head = `<div class="pl-detail-head"><b>${esc(detail.name)}</b><span class="pl-badge">${detail.kind === 'system' ? '系统歌单 · 只读' : (isMine ? '我创建的' : '只读')}</span><span class="pl-head-gap"></span>${delBtn}</div>`;
    let tools = '';
    if (isCustom && isMine) {
      tools += `<div class="pl-rename"><input type="text" data-rename maxlength="60" value="${esc(detail.name)}" placeholder="歌单名称" autocomplete="off" />${iconBtn({ act: 'rename', icon: 'check', label: '保存新名称' })}</div>`;
    }
    const songHtml = songs.length
      ? `<ul class="pl-songs">${songs.map((s) => songLine(s, {
        missing: !!s.missing,
        act: isMine && !s.missing ? 'remove' : '',
        who: '移出歌单'
      })).join('')}</ul>`
      : '<p class="muted">歌单里还没有歌</p>';
    let add = '';
    if (isCustom && isMine) {
      add = `<div class="pl-search">
        <input type="text" data-search placeholder="搜索歌名或歌手，加入歌单" autocomplete="off" />
        <ul class="pl-search-results" data-results></ul>
      </div>`;
    }
    box.innerHTML = `${head}${tools}${songHtml}${add}`;
    if (isCustom && isMine) renderSearchResults();
  }

  function renderSearchResults() {
    if (!modal) return;
    const box = modal.querySelector('[data-results]');
    if (!box) return;
    if (!searchFor) { box.innerHTML = ''; return; }
    if (!searchResults.length) { box.innerHTML = '<li class="pl-empty">没搜到匹配的歌</li>'; return; }
    box.innerHTML = searchResults.map((s) => songLine(s, { act: 'add', who: '加入歌单' })).join('');
  }

  function scheduleSearch(q) {
    searchFor = q.trim();
    if (searchTimer) clearTimeout(searchTimer);
    if (!searchFor) { searchResults = []; renderSearchResults(); return; }
    searchTimer = setTimeout(async () => {
      searchTimer = null;
      try {
        const data = await api(`/api/playlists/songs?q=${encodeURIComponent(searchFor)}`);
        if (searchFor !== q.trim()) return;
        searchResults = data.songs || [];
        renderSearchResults();
      } catch (e) { setModalErr(e.message); }
    }, 180);
  }

  async function loadDetail(id, { keepSelection = false } = {}) {
    try {
      const data = await api(`/api/playlists/${encodeURIComponent(id)}`);
      detail = data.playlist;
      if (detail) detail._scanStamp = scan.done;
      activeId = id;
      if (!keepSelection) setModalErr('');
      renderModal();
    } catch (e) {
      setModalErr(e.message || '读歌单失败');
    }
  }

  async function afterChange(selectId) {
    onChanged();
    await refresh({ silent: true });
    if (selectId) await loadDetail(selectId, { keepSelection: true });
  }

  async function onCreate() {
    const p = modalParts();
    const name = (p.newName.value || '').trim();
    if (!name) { setModalErr('先写歌单名称'); p.newName.focus(); return; }
    try {
      const data = await api('/api/playlists', { method: 'POST', body: { name, clientId: getClientId() } });
      p.newName.value = '';
      setModalErr('');
      await afterChange(data.playlist.id);
      setHint('歌单建好了，往里面加歌吧');
    } catch (e) { setModalErr(e.message || '创建失败'); }
  }

  async function onRename() {
    if (!detail) return;
    const inp = modal.querySelector('[data-rename]');
    const name = (inp?.value || '').trim();
    if (!name) { setModalErr('歌单名不能空'); return; }
    try {
      await api(`/api/playlists/${encodeURIComponent(detail.id)}/rename`, {
        method: 'POST', body: { name, clientId: getClientId() }
      });
      setModalErr('');
      await afterChange(detail.id);
    } catch (e) { setModalErr(e.message || '改名失败'); }
  }

  async function onDelete(id) {
    if (!id) return;
    if (!window.confirm('删除这个歌单？歌单里的歌不会被删。')) return;
    try {
      await api(`/api/playlists/${encodeURIComponent(id)}/delete`, {
        method: 'POST', body: { clientId: getClientId() }
      });
      if (activeId === id) { activeId = ''; detail = null; }
      setModalErr('');
      await afterChange('');
    } catch (e) { setModalErr(e.message || '删除失败'); }
  }

  async function onForceDelete(id) {
    if (!id) return;
    const adminKey = window.prompt('输入服务端管理口令：');
    if (!adminKey) return;
    try {
      await api(`/api/playlists/${encodeURIComponent(id)}/force-delete`, {
        method: 'POST', body: { adminKey }
      });
      if (activeId === id) { activeId = ''; detail = null; }
      setModalErr('');
      await afterChange('');
    } catch (e) { setModalErr(e.message || '强制删除失败'); }
  }

  async function onAdd(rel) {
    if (!detail || !rel) return;
    try {
      await api(`/api/playlists/${encodeURIComponent(detail.id)}/add`, {
        method: 'POST', body: { rels: [rel], clientId: getClientId() }
      });
      setModalErr('');
      await afterChange(detail.id);
    } catch (e) { setModalErr(e.message || '加入失败'); }
  }

  async function onRemove(rel) {
    if (!detail || !rel) return;
    if (!window.confirm('把这首歌移出歌单？')) return;
    try {
      await api(`/api/playlists/${encodeURIComponent(detail.id)}/remove`, {
        method: 'POST', body: { rels: [rel], clientId: getClientId() }
      });
      setModalErr('');
      await afterChange(detail.id);
    } catch (e) { setModalErr(e.message || '移出失败'); }
  }

  function openManage() {
    ensureModal();
    modal.hidden = false;
    setModalErr('');
    renderModal();
    refresh({ silent: true });
    if (!activeId && list.length) {
      const first = selectedId() || (list.find((p) => p.kind === 'custom') || list[0]).id;
      loadDetail(first).catch(() => {});
    } else if (activeId) {
      loadDetail(activeId, { keepSelection: true }).catch(() => {});
    }
  }

  function bind() {
    if (els.playlistSelect) {
      els.playlistSelect.addEventListener('change', () => syncSelection(false));
    }
    if (els.btnPlaylistManage) {
      els.btnPlaylistManage.addEventListener('click', () => openManage());
    }
  }

  // 建房页：POST /api/playlists/connect 换一个有曲库的 sid，再拉歌单
  // 这一步不能用 api()：api() 会先 ensureSid，而 ensureSid 干的正是 connect（会绕圈）
  async function connectAndLoad(cfg) {
    const res = await fetch('/api/playlists/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dav: cfg || undefined })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || '连曲库失败');
    if (!getSid()) sidForUi = data.sid;
    await refresh();
    return data;
  }

  function setVisible(visible) {
    if (els.playlistBar) els.playlistBar.hidden = !visible;
  }

  return {
    bind, refresh, connectAndLoad, openManage, selectedId, setVisible,
    fetchDetail: (id) => api(`/api/playlists/${encodeURIComponent(id)}`),
    selected: () => playlistById(selectedId()),
    get list() { return list; },
    get scan() { return scan; },
    get libraryKey() { return libraryKey; }
  };
}

function NUL(v) { return v === null || v === undefined || v === ''; }
