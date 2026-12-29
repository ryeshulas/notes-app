// Notes web client: offline-first (IndexedDB + outbox), syncs with the server, typed text + pen ink.
'use strict';

const NOTE_COLORS = {
  yellow: '#fff6c7', green: '#dff5d8', blue: '#dcecff', pink: '#ffe0ea',
  purple: '#ece2ff', orange: '#ffe6cc', gray: '#eeeeee', white: '#ffffff',
};
const NOTE_COLORS_DARK = {
  yellow: '#3f3a22', green: '#24402c', blue: '#1f3552', pink: '#4a2634',
  purple: '#382c52', orange: '#4a3420', gray: '#353533', white: '#2a2926',
};
// Strong versions of the note colours, used for the colour buttons in dark mode.
const NOTE_COLORS_STRONG = {
  yellow: '#f2c94c', green: '#5fbf6a', blue: '#5b9bea', pink: '#ec7aa4',
  purple: '#a283e8', orange: '#f19a4b', gray: '#a3a3a3', white: '#ffffff',
};
const isDark = () => document.documentElement.classList.contains('dark');
const noteColor = (name) => (isDark() ? NOTE_COLORS_DARK : NOTE_COLORS)[name] || (isDark() ? NOTE_COLORS_DARK : NOTE_COLORS).yellow;
// Black ink, lines and text are shown light in dark mode (they're stored as black).
window.inkColor = (c) => (isDark() && (!c || c === '#1f1f1f' || c === '#000000') ? '#e8e8e8' : c);
const INK_COLORS = ['#1f1f1f', '#1e5bd8', '#d32f2f', '#2e7d32', '#f9a825', '#8e24aa'];
const INK_W = 1000;          // logical canvas width; strokes are stored in these units
const DEFAULT_INK_H = 900;
const SYNC_INTERVAL = 30000;
const APP_VERSION = '__APP_VERSION__';  // filled in by the server
const android = window.NotesAndroid || null;  // set when running inside the Android app

const $ = (sel) => document.querySelector(sel);

// If anything breaks at startup, show the error instead of a blank screen.
function showFatal(msg) {
  let el = document.getElementById('fatal');
  if (!el) {
    el = document.createElement('div');
    el.id = 'fatal';
    el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:99;background:#b3261e;color:#fff;padding:12px 14px;border-radius:10px;font:14px system-ui';
    document.body.append(el);
  }
  el.textContent = `Something went wrong: ${msg}. If it keeps happening, send this message to Claude. `;
  const close = document.createElement('button');
  close.textContent = 'Dismiss';
  close.style.cssText = 'margin-left:8px;background:#fff;color:#b3261e;border:0;border-radius:6px;padding:3px 10px;font-weight:600';
  close.onclick = () => el.remove();
  el.append(close);
  console.error(msg);
}
// Harmless browser warnings that aren't real failures.
const BENIGN = [/ResizeObserver loop/i, /Script error\.?$/i, /AbortError/i, /NetworkError|Failed to fetch|Load failed/i];
const isBenign = (msg) => !msg || BENIGN.some((r) => r.test(msg));
window.addEventListener('error', (e) => { if (!isBenign(e.message)) showFatal(e.message); });
window.addEventListener('unhandledrejection', (e) => {
  const msg = e.reason?.message || String(e.reason);
  if (!isBenign(msg) && e.reason?.name !== 'AbortError') showFatal(msg);
});
const params = new URLSearchParams(location.search);
const isPopout = params.has('popout');

// ---------------------------------------------------------------- storage
const idb = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('notes-app', 2);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        if (e.oldVersion < 1) {
          db.createObjectStore('records', { keyPath: 'key' });
          db.createObjectStore('outbox', { keyPath: 'key' });
          db.createObjectStore('meta', { keyPath: 'k' });
        }
        if (e.oldVersion < 2) db.createObjectStore('files', { keyPath: 'id' });   // images, kept for offline use
      };
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror = () => reject(req.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((resolve, reject) => {
      const t = this.db.transaction(store, mode);
      let result;
      const s = Array.isArray(store) ? store.map((n) => t.objectStore(n)) : t.objectStore(store);
      Promise.resolve(fn(s)).then((r) => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  req(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  all(store) { return this.tx(store, 'readonly', (s) => this.req(s.getAll())); },
  get(store, key) { return this.tx(store, 'readonly', (s) => this.req(s.get(key))); },
  put(store, val) { return this.tx(store, 'readwrite', (s) => { s.put(val); }); },
  del(store, key) { return this.tx(store, 'readwrite', (s) => { s.delete(key); }); },
  clear(stores) { return this.tx(stores, 'readwrite', (ss) => { ss.forEach((s) => s.clear()); }); },
};
const meta = {
  async get(k, dflt = null) { const r = await idb.get('meta', k); return r ? r.v : dflt; },
  set(k, v) { return idb.put('meta', { k, v }); },
};

// ---------------------------------------------------------------- state
const state = {
  records: new Map(),   // key -> {key, kind, id, data, updated_at, deleted}
  view: 'all',          // 'all' | 'inbox' | 'trash' | folder id
  query: '',
  openId: null,         // note open in the editor
  draft: null,          // unsaved brand-new note
  token: null,
  syncing: false,
  pending: 0,
  online: navigator.onLine,
  sort: localStorage.getItem('sortBy') || 'edited',
  layout: localStorage.getItem('listView') || 'grid',
  selecting: false,       // choosing several notes
  picked: new Set(),
  lastSync: 0,
};
const keyOf = (kind, id) => `${kind}:${id}`;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
const bc = 'BroadcastChannel' in window ? new BroadcastChannel('notes-app') : null;

function notes() { return [...state.records.values()].filter((r) => r.kind === 'note'); }
function folders() {
  return [...state.records.values()].filter((r) => r.kind === 'folder' && !r.deleted)
    .sort((a, b) => a.data.name.localeCompare(b.data.name));
}
function getNote(id) {
  if (state.draft && state.draft.id === id) return state.draft;
  return state.records.get(keyOf('note', id));
}

async function save(kind, id, data, deleted = false, extra = {}) {
  const rec = { key: keyOf(kind, id), kind, id, data, updated_at: Date.now(), deleted, ...extra };
  state.records.set(rec.key, rec);
  await idb.tx(['records', 'outbox'], 'readwrite', ([r, o]) => { r.put(rec); o.put(rec); });
  bc?.postMessage({ type: 'changed', keys: [rec.key] });
  state.pending = (await idb.all('outbox')).length;
  renderSyncStatus();
  scheduleSync(1500);
  return rec;
}

// ---------------------------------------------------------------- image files
// Images are saved on the device first (so they work offline), uploaded to the server on sync,
// and downloaded once on other devices.
const files = {
  urls: new Map(),
  async put(id, blob) {
    await idb.put('files', { id, blob, type: blob.type, pending: true });
    this.urls.set(id, URL.createObjectURL(blob));
    scheduleSync(500);
  },
  async url(id) {
    if (!id) return null;
    if (this.urls.has(id)) return this.urls.get(id);
    const rec = await idb.get('files', id);
    if (rec) { const u = URL.createObjectURL(rec.blob); this.urls.set(id, u); return u; }
    if (!state.token) return null;
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${state.token}` } });
      this.lastStatus = res.status;
      if (!res.ok) return null;
      const blob = await res.blob();
      await idb.put('files', { id, blob, type: blob.type, pending: false });
      const u = URL.createObjectURL(blob);
      this.urls.set(id, u);
      return u;
    } catch { return null; }
  },
  async uploadPending() {
    const all = await idb.all('files');
    for (const f of all.filter((x) => x.pending)) {
      const res = await fetch(`/api/files/${encodeURIComponent(f.id)}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${state.token}`, 'Content-Type': f.type || 'image/jpeg' },
        body: f.blob,
      });
      if (res.status === 401) throw Object.assign(new Error('Not signed in'), { status: 401 });
      if (res.ok) await idb.put('files', { ...f, pending: false });
      else if (res.status === 413 || res.status === 415) await idb.put('files', { ...f, pending: false, failed: res.status });
    }
  },
};

// Shrink big photos before saving (max 2000px on the long side).
async function prepareImage(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(file));
  const max = 2000;
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  const keepPng = file.type === 'image/png' && file.size < 1.5 * 1024 * 1024 && k === 1;
  if (keepPng) return { blob: file, w, h };
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bmp, 0, 0, w, h);
  const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
  return { blob, w, h };
}

// ---------------------------------------------------------------- sync
let syncTimer = null;
function scheduleSync(ms) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, ms); }

async function api(path, body, method = 'POST') {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    cache: 'no-store',
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error || res.statusText), { status: res.status });
  return json;
}

async function sync() {
  if (!state.token) return;
  const run = async () => {
    if (state.syncing) return;
    state.syncing = true;
    try {
      let more = true;
      const changedKeys = [];
      await files.uploadPending().catch((e) => { if (e.status === 401) throw e; });
      let outbox = await idb.all('outbox');
      while (more) {
        const since = await meta.get('since', 0);
        const sent = outbox.map(({ kind, id, data, updated_at, deleted, restore }) => ({ kind, id, data, updated_at, deleted, restore }));
        const resp = await api('/api/sync', { since, changes: sent });
        // Clear outbox entries that weren't edited again while we were syncing.
        const sentAt = new Map(sent.map((s) => [keyOf(s.kind, s.id), s.updated_at]));
        await idb.tx('outbox', 'readwrite', (o) => {
          const r = o.getAll();
          r.onsuccess = () => {
            for (const cur of r.result) if (sentAt.get(cur.key) === cur.updated_at) o.delete(cur.key);
          };
        });
        const pendingNow = new Map((await idb.all('outbox')).map((r) => [r.key, r]));
        const incoming = [];
        for (const c of resp.changes) {
          const key = keyOf(c.kind, c.id);
          const local = state.records.get(key);
          const pend = pendingNow.get(key);
          if (pend && pend.updated_at > c.updated_at) continue;
          if (local && local.updated_at > c.updated_at) continue;
          const rec = { key, kind: c.kind, id: c.id, data: c.data, updated_at: c.updated_at, deleted: c.deleted };
          if (local && local.updated_at === c.updated_at) continue; // our own change echoed back
          state.records.set(key, rec);
          incoming.push(rec);
          changedKeys.push(key);
        }
        if (incoming.length) await idb.tx('records', 'readwrite', (r) => { incoming.forEach((rec) => r.put(rec)); });
        await meta.set('since', resp.rev);
        more = resp.more;
        outbox = [];
      }
      state.online = true;
      state.lastSync = Date.now();
      if (changedKeys.length) { bc?.postMessage({ type: 'changed', keys: changedKeys }); onRemoteChange(changedKeys); }
    } catch (e) {
      if (e.status === 401) { state.token = null; await meta.set('token', null); showLogin(); }
      else state.online = false;
    } finally {
      state.syncing = false;
      state.pending = (await idb.all('outbox')).length;
      renderSyncStatus();
      scheduleInkIndex();
      if (android?.ocr) setTimeout(runPictureIndex, 12000);
    }
  };
  if (navigator.locks) await navigator.locks.request('notes-sync', run); else await run();
}

function renderSyncStatus() {
  const el = $('#sync-status');
  el.classList.toggle('pending', state.pending > 0);
  el.classList.toggle('offline', !state.online);
  const when = state.lastSync ? new Date(state.lastSync).toLocaleTimeString() : 'never';
  el.title = !state.online ? `Offline — ${state.pending} change(s) waiting` :
    state.pending ? `${state.pending} change(s) waiting to sync` : `Synced (last: ${when})`;
}

async function reloadKeys(keys) {
  for (const key of keys) {
    const rec = await idb.get('records', key);
    if (rec) state.records.set(key, rec); else state.records.delete(key);
  }
  onRemoteChange(keys);
}

function onRemoteChange(keys) {
  renderSidebar();
  renderList();
  if (state.openId && keys.includes(keyOf('note', state.openId)) && !editor.busy()) editor.load(state.openId);
  if (isPopout && state.openId) {
    const n = getNote(state.openId);
    if (n?.deleted) window.close();
  }
}

// ---------------------------------------------------------------- auth
function showLogin() {
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#login-password').focus();
}
function showApp() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  try {
    const device = deviceLabel();
    const { token } = await api('/api/login', { password: $('#login-password').value, device });
    state.token = token;
    await meta.set('token', token);
    $('#login-password').value = '';
    showApp();
    renderAll();
    sync();
    if (android) window.androidOpen();
  } catch (err) {
    $('#login-error').textContent = err.status === 401 ? 'Wrong password' : (err.message || 'Could not reach the server');
  }
});

$('#logout').addEventListener('click', async () => {
  const pending = (await idb.all('outbox')).length;
  const msg = pending
    ? `${pending} change(s) haven't synced yet and will be lost. Sign out anyway?`
    : 'Sign out of this device? Notes stay on the server.';
  if (!confirm(msg)) return;
  try { await api('/api/logout'); } catch { /* ignore */ }
  await idb.clear(['records', 'outbox', 'meta']);
  state.records.clear();
  state.token = null;
  closeEditor();
  showLogin();
});

// ---------------------------------------------------------------- sidebar & list
const NEW_FOLDER = '__new__';   // the "+ New folder…" choice in a note's folder picker
function renderSidebar() {
  const nav = $('#folders');
  nav.textContent = '';
  const live = notes().filter((n) => !n.deleted);
  const count = (pred) => live.filter(pred).length;
  const hidden = hiddenFolderIds();
  const items = [
    { id: 'all', name: 'All notes', n: count((n) => !hidden.has(n.data.folder)) },
    { id: 'inbox', name: 'Unfiled', n: count((n) => !n.data.folder || !state.records.get(keyOf('folder', n.data.folder)) || state.records.get(keyOf('folder', n.data.folder)).deleted) },
    ...folders().map((f) => ({ id: f.id, name: f.data.name, n: count((n) => n.data.folder === f.id), folder: true, hidden: !!f.data.hideFromAll })),
    { id: 'reminders', name: '⏰ Reminders', n: count((n) => !!n.data.remind?.at) },
    ...allTags().map(([t, c]) => ({ id: `tag:${t}`, name: `#${t}`, n: c, tag: true })),
    { id: 'trash', name: 'Trash', n: notes().filter((n) => n.deleted && !n.data.purged).length },
  ];
  for (const it of items) {
    if (it.tag && !nav.querySelector('.tags-head')) {
      const h = document.createElement('div');
      h.className = 'tags-head';
      h.textContent = 'Tags';
      nav.append(h);
    }
    if (it.id === 'reminders' && !it.n && state.view !== 'reminders') continue;
    const b = document.createElement('button');
    b.className = 'folder' + (it.tag ? ' tag-item' : '') + (state.view === it.id ? ' active' : '');
    const name = document.createElement('span');
    name.className = 'folder-name';
    if (it.folder) name.append(folderIcon(it.id));
    name.append(it.name);
    if (it.hidden) {
      const eye = document.createElement('span');
      eye.className = 'hidden-mark';
      eye.title = 'Hidden from All notes';
      eye.textContent = '🙈';
      name.append(eye);
    }
    const right = document.createElement('span');
    const c = document.createElement('span');
    c.className = 'count';
    c.textContent = it.n || '';
    right.append(c);
    if (it.folder) {
      const more = document.createElement('span');
      more.className = 'more';
      more.textContent = '⋯';
      more.title = 'Rename, color or delete';
      more.addEventListener('click', (e) => { e.stopPropagation(); folderMenu(it.id, more); });
      right.append(more);
    }
    b.append(name, right);
    b.addEventListener('click', () => { state.view = it.id; state.picked.clear(); if (drawerMode()) setDrawer(false); renderSidebar(); renderList(); });
    nav.append(b);
  }
  // folder picker in the editor
  const sel = $('#note-folder');
  const cur = sel.value;
  sel.textContent = '';
  sel.append(new Option('Unfiled', ''));
  folders().forEach((f) => sel.append(new Option(f.data.name, f.id)));
  sel.append(new Option('＋ New folder…', NEW_FOLDER));
  sel.value = cur === NEW_FOLDER ? '' : cur;
}

$('#add-folder').addEventListener('click', async () => {
  const name = prompt('Folder name');
  if (!name || !name.trim()) return;
  const id = uuid();
  await save('folder', id, { name: name.trim() });
  state.view = id;
  renderSidebar(); renderList();
});

// ---- folder colors ----
const FOLDER_COLORS = {
  amber: '#e0a526', red: '#e0524b', orange: '#ee8a3a', green: '#4caf50', teal: '#26a69a',
  blue: '#3d8be0', purple: '#9c6ade', pink: '#e86a9e', brown: '#9b7653', gray: '#8f8f8f',
};
const folderColor = (id) => FOLDER_COLORS[state.records.get(keyOf('folder', id))?.data.color] || FOLDER_COLORS.amber;
function folderIcon(id) {
  const s = document.createElement('span');
  s.className = 'folder-icon';
  s.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 014.5 5h4.6l2 2.2h8.4A1.5 1.5 0 0121 8.7v9.8a1.5 1.5 0 01-1.5 1.5h-15A1.5 1.5 0 013 18.5z" fill="currentColor"/></svg>';
  s.style.color = folderColor(id);
  return s;
}
// The ⋯ menu on a folder: rename, pick a color, delete.
function folderMenu(id, anchor) {
  const f = state.records.get(keyOf('folder', id));
  if (!f) return;
  const m = $('#ctx-menu');
  m.textContent = '';
  const title = document.createElement('div');
  title.className = 'menu-title';
  title.textContent = f.data.name;
  const row = document.createElement('div');
  row.className = 'menu-colors';
  for (const [name, hex] of Object.entries(FOLDER_COLORS)) {
    const b = document.createElement('button');
    b.className = 'folder-swatch' + ((f.data.color || 'amber') === name ? ' active' : '');
    b.style.background = hex;
    b.title = name;
    b.setAttribute('aria-label', `Color: ${name}`);
    b.addEventListener('click', async () => {
      m.classList.add('hidden');
      await save('folder', id, { ...f.data, color: name });
      renderSidebar(); renderList();
    });
    row.append(b);
  }
  const btn = (label, fn, cls) => {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', () => { m.classList.add('hidden'); fn(); });
    return b;
  };
  m.append(title, row,
    btn(f.data.hideFromAll ? '👁 Show in All notes' : '🙈 Hide from All notes', async () => {
      await save('folder', id, { ...f.data, hideFromAll: f.data.hideFromAll ? undefined : true });
      renderSidebar(); renderList();
      toast(f.data.hideFromAll ? `"${f.data.name}" shows in All notes again` : `"${f.data.name}" is hidden from All notes`);
    }),
    btn('✏️ Rename', () => renameFolder(id)),
    btn('🗑 Delete folder', () => deleteFolder(id), 'danger'));
  m.classList.remove('hidden');
  const r = anchor.getBoundingClientRect(), mr = m.getBoundingClientRect();
  m.style.left = `${Math.max(6, Math.min(r.left, innerWidth - mr.width - 6))}px`;
  m.style.top = `${Math.max(6, Math.min(r.bottom + 4, innerHeight - mr.height - 6))}px`;
}
async function renameFolder(id) {
  const f = state.records.get(keyOf('folder', id));
  const name = prompt('Folder name', f.data.name);
  if (!name || !name.trim()) return;
  await save('folder', id, { ...f.data, name: name.trim() });
  renderSidebar(); renderList();
}
async function deleteFolder(id) {
  const f = state.records.get(keyOf('folder', id));
  if (!confirm(`Delete folder "${f.data.name}"? Its notes move to Unfiled.`)) return;
  for (const n of notes().filter((n) => n.data.folder === id)) await save('note', n.id, { ...n.data, folder: null }, n.deleted);
  await save('folder', id, f.data, true);
  if (state.view === id) state.view = 'all';
  renderSidebar(); renderList();
}
async function editFolder(id) {
  const f = state.records.get(keyOf('folder', id));
  const name = prompt('Rename folder (clear the name to delete the folder):', f.data.name);
  if (name === null) return;
  if (name.trim()) { await save('folder', id, { ...f.data, name: name.trim() }); }
  else if (confirm(`Delete folder "${f.data.name}"? Its notes move to Unfiled.`)) {
    for (const n of notes().filter((n) => n.data.folder === id)) await save('note', n.id, { ...n.data, folder: null }, n.deleted);
    await save('folder', id, f.data, true);
    if (state.view === id) state.view = 'all';
  }
  renderSidebar(); renderList();
}

function viewTitle() {
  if (state.view === 'all') return 'All notes';
  if (state.view === 'inbox') return 'Unfiled';
  if (state.view === 'trash') return 'Trash';
  if (state.view === 'reminders') return 'Reminders';
  if (state.view.startsWith('tag:')) return `#${state.view.slice(4)}`;
  return state.records.get(keyOf('folder', state.view))?.data.name || '';
}

// Search: every word must appear (in any order). Wildcards: * = any letters, ? = one letter.
// "Quoted phrases" must appear as written.  e.g.  plumb*  wax gu?rd  "water heater"
function buildMatcher(query) {
  const terms = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = re.exec(query))) terms.push(m[1] ?? m[2]);
  if (!terms.length) return null;
  const regexes = terms.map((t) => {
    const pattern = t.split('').map((ch) => {
      if (ch === '*') return '\\S*';
      if (ch === '?') return '\\S';
      return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }).join('');
    return new RegExp(pattern, 'i');
  });
  return (text) => regexes.every((r) => r.test(text));
}

// Everything search looks at: title, typed text, handwriting and text in pictures.
function searchText(n) {
  if (n.data.locked) return n.data.title || '';        // locked: only the title is searchable
  const pics = [...(n.data.ink?.items || []).filter((it) => it.k === 'img').map((it) => it.file),
    ...(n.data.blocks || []).filter((b) => b.t === 'img').map((b) => b.file)];
  return `${n.data.title || ''}\n${n.data.text || ''}\n${inkText(n.id)}\n${pics.map(imgText).join('\n')}`;
}
function imgText(fileId) { const r = state.records.get(keyOf('imgtext', fileId)); return r && !r.deleted ? r.data.text || '' : ''; }
// Folders set to "Hide from All notes": their notes only show inside the folder itself (and in Reminders).
function hiddenFolderIds() { return new Set(folders().filter((f) => f.data.hideFromAll).map((f) => f.id)); }
function visibleNotes() {
  const folderIds = new Set(folders().map((f) => f.id));
  const hidden = hiddenFolderIds();
  const match = buildMatcher(state.query.trim());
  return notes().filter((n) => {
    if (state.view === 'trash') { if (!n.deleted || n.data.purged) return false; }
    else {
      if (n.deleted) return false;
      if (state.view === 'inbox' && n.data.folder && folderIds.has(n.data.folder)) return false;
      if (hidden.has(n.data.folder) && state.view !== n.data.folder && state.view !== 'reminders') return false;
      if (state.view === 'reminders') { if (!n.data.remind?.at) return false; }
      else if (state.view.startsWith('tag:')) { if (!tagsOf(n).has(state.view.slice(4))) return false; }
      else if (state.view !== 'all' && state.view !== 'inbox' && n.data.folder !== state.view) return false;
    }
    if (match && !match(searchText(n))) return false;
    return true;
  }).sort((a, b) => state.view === 'reminders' ? a.data.remind.at - b.data.remind.at
    : (Number(!!b.data.pinned) - Number(!!a.data.pinned)) || compareNotes(a, b));
}
const titleOf = (n) => (n.data.title || (n.data.text || '').split('\n').find((l) => l.trim()) || '').trim().toLowerCase();
function compareNotes(a, b) {
  // Importance: important notes first, then the ones edited longest ago at the top
  // Recently viewed: last opened first (on any device); notes never opened follow, newest edit first
  if (state.sort === 'viewed') return (lastSeen(b.id) - lastSeen(a.id)) || (b.updated_at - a.updated_at);
  if (state.sort === 'importance') return (Number(!!b.data.important) - Number(!!a.data.important)) || (a.updated_at - b.updated_at);
  if (state.sort === 'created') return (b.data.created || b.updated_at) - (a.data.created || a.updated_at);
  if (state.sort === 'title') return titleOf(a).localeCompare(titleOf(b)) || (b.updated_at - a.updated_at);
  return b.updated_at - a.updated_at;
}

function noteDate(t) {
  const d = new Date(t);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString([], opts);
}

function renderList() {
  if (android) { pushRecentSoon(); pushRemindersSoon(); }
  if (isPopout) return;
  $('#list-title').textContent = viewTitle();
  const grid = $('#notes');
  grid.textContent = '';
  const list = visibleNotes();
  state.visibleIds = list.map((n) => n.id);
  grid.classList.toggle('selecting', state.selecting);
  renderSelBar();
  $('#empty').classList.toggle('hidden', list.length > 0);
  $('#empty').textContent = state.query.trim() ? 'No notes match your search.' : 'No notes here yet.';
  const hasPinned = state.view !== 'trash' && list.some((n) => n.data.pinned);
  let section = null;
  for (const n of list) {
    if (hasPinned) {
      const s = n.data.pinned ? 'Pinned' : 'Notes';
      if (s !== section) {
        section = s;
        const h = document.createElement('h4'); h.className = 'section-title'; h.textContent = s; grid.append(h);
      }
    }
    const card = document.createElement('div');
    card.className = 'card' + (n.id === state.openId ? ' selected' : '') + (state.picked.has(n.id) ? ' picked' : '');
    const check = document.createElement('span'); check.className = 'check'; check.textContent = state.picked.has(n.id) ? '✓' : '';
    card.append(check);
    card.style.setProperty('--c', noteColor(n.data.color));
    // upper-right corner: red ! for important, then the pin
    if (n.data.pinned || n.data.important) {
      const flags = document.createElement('span');
      flags.className = 'pin';
      if (n.data.important) { const imp = document.createElement('span'); imp.className = 'imp-badge'; imp.title = 'Important'; imp.textContent = '!'; flags.append(imp); }
      if (n.data.pinned) flags.append('📌');
      card.append(flags);
    }
    if (n.data.locked) {
      // a locked note shows only its title
      card.classList.add('locked');
      const h = document.createElement('h3');
      const lock = document.createElement('span'); lock.className = 'lock-badge'; lock.textContent = '🔒 ';
      h.append(lock, n.data.title || 'Locked note');
      const m = document.createElement('div'); m.className = 'meta'; m.textContent = noteDate(n.updated_at);
      const p = document.createElement('p'); p.className = 'locked-note'; p.textContent = 'Locked';
      card.append(h, m, p);
      attachCardSelect(card, n);
      if (!(state.view === 'trash' && !state.selecting)) card.addEventListener('click', (e) => { if (!(state.selecting || e.ctrlKey || e.metaKey || e.shiftKey)) openNote(n.id); });
      grid.append(card);
      continue;
    }
    const strokes = n.data.ink?.strokes || [];
    const h = document.createElement('h3');
    h.textContent = n.data.title || (n.data.text ? n.data.text.split('\n')[0].slice(0, 60) : strokes.length ? 'Drawing' : 'Untitled');
    if (!n.data.title) h.classList.add('untitled');

    const m = document.createElement('div'); m.className = 'meta'; m.textContent = noteDate(n.updated_at);
    const nf = n.data.folder && state.records.get(keyOf('folder', n.data.folder));
    let chip = null;
    if (nf && !nf.deleted && state.view !== n.data.folder) {
      chip = document.createElement('span');
      chip.className = 'folder-chip';
      chip.append(folderIcon(n.data.folder), nf.data.name);
    }
    if (n.data.remind?.at) {
      const r = document.createElement('span');
      r.className = 'card-remind' + (n.data.remind.at < Date.now() ? ' overdue' : '');
      r.textContent = `⏰ ${fmtWhen(n.data.remind.at)}`;
      m.append(' · ', r);
    }
    const todos = (n.data.blocks || []).filter((b) => b.t === 'todo');
    if (todos.length) m.textContent += ` · ${todos.filter((b) => b.d).length}/${todos.length} done`;
    const canvasItems = n.data.ink?.items || [];
    const imgCount = canvasItems.filter((it) => it.k === 'img').length + (n.data.blocks || []).filter((b) => b.t === 'img').length;
    if (imgCount) m.textContent += ` · 🖼 ${imgCount}`;
    card.append(h, m);
    // Without a title the first line is the heading, so the preview starts after it.
    const plain = (n.data.text || '').replace(/^\[image\]$/gm, '🖼').replace(/^---$/gm, '──────────');
    const preview = n.data.title ? plain : plain.split('\n').slice(1).join('\n').trim();
    if (preview) { const p = document.createElement('p'); p.textContent = preview; card.append(p); }
    if (strokes.length || canvasItems.length) card.append(thumbnail(strokes, canvasItems));
    if (chip) card.append(chip);
    attachCardSelect(card, n);
    if (state.view === 'trash' && !state.selecting) {
      const row = document.createElement('div'); row.className = 'restore';
      const r = document.createElement('button'); r.textContent = 'Restore';
      r.addEventListener('click', (e) => { e.stopPropagation(); save('note', n.id, n.data, false).then(() => { renderSidebar(); renderList(); }); });
      const d = document.createElement('button'); d.textContent = 'Delete forever';
      d.addEventListener('click', (e) => {
        e.stopPropagation();
        if (confirm('Delete this note permanently?')) save('note', n.id, { purged: true }, true).then(() => { renderSidebar(); renderList(); });
      });
      row.append(r, ' ', d);
      card.append(row);
    } else {
      card.addEventListener('click', (e) => {
        if (state.selecting || e.ctrlKey || e.metaKey || e.shiftKey) return;   // handled by selection
        openNote(n.id);
      });
    }
    grid.append(card);
  }
}

function thumbnail(strokes, items = []) {
  const c = document.createElement('canvas');
  const cssW = 320;
  let maxY = 0;
  for (const s of strokes) for (let i = 1; i < s.p.length; i += 3) maxY = Math.max(maxY, s.p[i]);
  for (const it of items) maxY = Math.max(maxY, it.k === 'shape' ? Math.max(it.y, it.y + it.h) + 10 : it.y + (it.h || (it.size || 28) * 1.3));
  const s = cssW / INK_W;
  const h = Math.min(maxY + 20, 600) * s;
  const dpr = window.devicePixelRatio || 1;
  c.width = cssW * dpr; c.height = Math.max(h, 10) * dpr;
  c.style.width = `${cssW}px`;
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr * s, 0, 0, dpr * s, 0, 0);
  // images first (underneath), then ink, then labels on top
  for (const it of items.filter((x) => x.k === 'img')) {
    ctx.fillStyle = 'rgba(0,0,0,.07)';
    ctx.fillRect(it.x, it.y, it.w, it.h);
    files.url(it.file).then((u) => {
      if (!u) return;
      const img = new Image();
      img.onload = () => { ctx.save(); ctx.drawImage(img, it.x, it.y, it.w, it.h); ctx.restore(); items.filter((x) => x.k === 'shape').forEach((sh) => CanvasItems.drawShape(ctx, sh)); strokes.forEach((st) => drawStroke(ctx, st)); drawLabels(); };
      img.src = u;
    });
  }
  items.filter((x) => x.k === 'shape').forEach((it) => CanvasItems.drawShape(ctx, it));
  strokes.forEach((st) => drawStroke(ctx, st));
  function drawLabels() {
    for (const it of items.filter((x) => x.k === 'text')) {
      ctx.fillStyle = window.inkColor(it.st?.c || '#1f1f1f');
      ctx.font = `${it.st?.b ? '700 ' : ''}${it.size || 28}px system-ui, sans-serif`;
      (it.s || '').split('\n').forEach((line, i) => ctx.fillText(line, it.x + 4, it.y + (it.size || 28) * (1 + i * 1.2)));
    }
  }
  drawLabels();
  return c;
}

$('#search').addEventListener('input', (e) => { state.query = e.target.value; renderList(); });

// ---- selecting several notes: delete, move, recolor or pin them together ----
let lastPicked = null;
let ignoreClickUntil = 0;   // the finger lifting after a long-press isn't a tap
function attachCardSelect(card, n) {
  // Long-press (phones/tablets) starts selecting; Ctrl/Shift-click on the laptop.
  let timer = null, startX = 0, startY = 0;
  card.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || state.selecting) return;
    startX = e.clientX; startY = e.clientY;
    timer = setTimeout(() => { timer = null; ignoreClickUntil = Date.now() + 700; navigator.vibrate?.(15); startSelecting(); togglePick(n.id); }, 550);
  });
  const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  card.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cancel(); });
  card.addEventListener('pointerup', cancel);
  card.addEventListener('pointercancel', cancel);
  card.addEventListener('contextmenu', (e) => { if (matchMedia('(pointer: coarse)').matches) e.preventDefault(); });
  card.addEventListener('click', (e) => {
    if (Date.now() < ignoreClickUntil) { e.preventDefault(); e.stopImmediatePropagation(); return; }
    if (e.shiftKey && lastPicked) {
      startSelecting();
      const ids = state.visibleIds, a = ids.indexOf(lastPicked), b = ids.indexOf(n.id);
      if (a >= 0 && b >= 0) for (const id of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) state.picked.add(id);
      renderList();
      return;
    }
    if (e.ctrlKey || e.metaKey) { startSelecting(); togglePick(n.id); return; }
    if (state.selecting) togglePick(n.id);
  });
}
function startSelecting() {
  if (state.selecting) return;
  state.selecting = true;
  if (state.openId && !isPopout) closeEditor();
  renderList();
}
function stopSelecting() { state.selecting = false; state.picked.clear(); lastPicked = null; renderList(); }
function togglePick(id) {
  if (state.picked.has(id)) state.picked.delete(id); else state.picked.add(id);
  lastPicked = id;
  renderList();
}
function renderSelBar() {
  const bar = $('#sel-bar');
  bar.classList.toggle('hidden', !state.selecting);
  $('#select-mode').classList.toggle('on', state.selecting);
  $('#select-mode').textContent = state.selecting ? '✕ Cancel' : '☑ Select';
  if (!state.selecting) return;
  const n = state.picked.size;
  bar.classList.toggle('in-trash', state.view === 'trash');
  $('#sel-count').textContent = n ? `${n} selected` : 'Tap notes to select them';
  $('#sel-all').textContent = n && n === state.visibleIds.length ? 'Select none' : 'Select all';
  bar.querySelectorAll('.sel-actions button:not(#sel-cancel), .sel-actions select').forEach((el) => { el.disabled = !n; });
  $('#sel-delete').textContent = state.view === 'trash' ? '🗑 Delete forever' : '🗑 Delete';
  const pickedNotes = [...state.picked].map((id) => getNote(id)).filter(Boolean);
  $('#sel-pin').textContent = pickedNotes.length && pickedNotes.every((x) => x.data.pinned) ? '✕ Unpin' : '📌 Pin';
  $('#sel-important').innerHTML = pickedNotes.length && pickedNotes.every((x) => x.data.important) ? '✕ Not important' : '<b class="imp-red">!</b> Important';
  const sel = $('#sel-move');
  sel.textContent = '';
  sel.append(new Option('📁 Move to…', ''), new Option('Unfiled', '__none'));
  folders().forEach((f) => sel.append(new Option(f.data.name, f.id)));
}
async function updatePicked(change) {
  const ids = [...state.picked];
  for (const id of ids) {
    const n = getNote(id);
    if (n) { const r = change(n); if (r) await save('note', id, r.data, r.deleted); }
  }
  return ids.length;
}
$('#select-mode').addEventListener('click', () => (state.selecting ? stopSelecting() : startSelecting()));
$('#sel-cancel').addEventListener('click', stopSelecting);
$('#sel-all').addEventListener('click', () => {
  if (state.picked.size === state.visibleIds.length) state.picked.clear(); else state.visibleIds.forEach((id) => state.picked.add(id));
  renderList();
});
$('#sel-move').addEventListener('change', async (e) => {
  const v = e.target.value;
  if (!v) return;
  const folder = v === '__none' ? null : v;
  await updatePicked((n) => ({ data: { ...n.data, folder }, deleted: n.deleted }));
  stopSelecting(); renderSidebar();
});
(function buildSelColors() {
  for (const [name, hex] of Object.entries(NOTE_COLORS)) {
    const b = document.createElement('button');
    b.style.setProperty('--sw-light', hex);
    b.style.setProperty('--sw-dark', NOTE_COLORS_STRONG[name]);
    b.title = `Make ${name}`;
    b.addEventListener('click', async () => {
      if (!state.picked.size) return;
      await updatePicked((n) => ({ data: { ...n.data, color: name }, deleted: n.deleted }));
      renderList();
    });
    $('#sel-colors').append(b);
  }
})();
$('#sel-important').addEventListener('click', async () => {
  const all = [...state.picked].every((id) => getNote(id)?.data.important);
  await updatePicked((n) => {
    const data = { ...n.data, important: !all || undefined };
    if (!data.important) delete data.important;
    return { data, deleted: n.deleted };
  });
  renderList();
});
// Important: a red ! in the note and on its tile.
function showImportant(on) {
  const b = $('#note-important');
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? 'Important (tap to unmark)' : 'Mark as important';
}
$('#note-important').addEventListener('click', () => {
  const n = getNote(state.openId);
  if (!n) return;
  const on = !n.data.important;
  n.data = { ...n.data, important: on || undefined };
  if (!on) delete n.data.important;
  showImportant(on);
  editor.queueSave(0);
});
$('#sel-pin').addEventListener('click', async () => {
  const all = [...state.picked].every((id) => getNote(id)?.data.pinned);
  await updatePicked((n) => ({ data: { ...n.data, pinned: !all }, deleted: n.deleted }));
  renderList();
});
$('#sel-delete').addEventListener('click', async () => {
  const n = state.picked.size;
  if (!n) return;
  if (state.view === 'trash') {
    if (!confirm(`Delete ${n} note${n === 1 ? '' : 's'} permanently? This can't be undone.`)) return;
    await updatePicked(() => ({ data: { purged: true }, deleted: true }));
  } else {
    if (!confirm(`Move ${n} note${n === 1 ? '' : 's'} to the Trash?`)) return;
    await updatePicked((x) => ({ data: x.data, deleted: true }));
  }
  stopSelecting(); renderSidebar();
});
$('#sel-restore').addEventListener('click', async () => {
  await updatePicked((x) => ({ data: x.data, deleted: false }));
  stopSelecting(); renderSidebar();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.selecting) stopSelecting(); });

// Sort order and card / compact-list view (remembered on this device)
$('#sort-by').value = state.sort;
$('#sort-by').addEventListener('change', (e) => { state.sort = e.target.value; localStorage.setItem('sortBy', state.sort); renderList(); });
function applyLayout() {
  $('#notes').classList.toggle('list', state.layout === 'list');
  document.querySelectorAll('.view-toggle [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === state.layout));
}
document.querySelectorAll('.view-toggle [data-view]').forEach((b) => b.addEventListener('click', () => {
  state.layout = b.dataset.view; localStorage.setItem('listView', state.layout); applyLayout();
}));
applyLayout();
// Folder menu. Pinned = a column beside the notes (default on laptops); otherwise a slide-out drawer.
const phoneWidth = matchMedia('(max-width: 760px)');
const isPinned = () => document.body.classList.contains('menu-pinned');
const drawerMode = () => !isPinned() || phoneWidth.matches;
function setDrawer(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#scrim').classList.toggle('hidden', !open);
}
function applyPinned(pinned) {
  document.body.classList.toggle('menu-pinned', pinned);
  $('#pin-menu').classList.toggle('on', pinned);
  $('#pin-menu').textContent = pinned ? '📌 Menu kept open' : '📌 Keep open';
  if (pinned) document.body.classList.remove('sidebar-collapsed');
  setDrawer(false);
}
$('#menu-btn').addEventListener('click', () => {
  if (drawerMode()) { setDrawer(!$('#sidebar').classList.contains('open')); return; }
  const collapsed = document.body.classList.toggle('sidebar-collapsed');
  localStorage.setItem('sidebarCollapsed', collapsed ? '1' : '0');
});
$('#pin-menu').addEventListener('click', () => {
  const pinned = !isPinned();
  localStorage.setItem('menuPinned', pinned ? '1' : '0');
  applyPinned(pinned);
});
$('#scrim').addEventListener('click', () => setDrawer(false));
phoneWidth.addEventListener('change', () => setDrawer(false));
{
  // Default: kept open on laptops/desktops (mouse or trackpad), a drawer on touch devices.
  const saved = localStorage.getItem('menuPinned');
  applyPinned(saved === null ? matchMedia('(pointer: fine)').matches : saved === '1');
  if (isPinned() && localStorage.getItem('sidebarCollapsed') === '1') document.body.classList.add('sidebar-collapsed');
}
$('#new-note').addEventListener('click', () => newNote());
$('#fab').addEventListener('click', () => newNote());

// ---------------------------------------------------------------- ink drawing
function drawStroke(ctx, st) {
  const p = st.p;
  if (p.length < 3) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = window.inkColor(st.c);
  if (st.t === 'highlighter') {
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = st.w * 4;
    ctx.beginPath();
    ctx.moveTo(p[0], p[1]);
    for (let i = 3; i < p.length; i += 3) ctx.lineTo(p[i], p[i + 1]);
    if (p.length === 3) ctx.lineTo(p[0] + 0.1, p[1]);
    ctx.stroke();
    ctx.restore();
    return;
  }
  const n = p.length / 3;
  if (n === 1) {
    ctx.fillStyle = window.inkColor(st.c);
    ctx.beginPath(); ctx.arc(p[0], p[1], st.w * (0.35 + p[2]) / 2, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    return;
  }
  // Variable-width smoothed line: quadratic segments through midpoints.
  let px = p[0], py = p[1];
  for (let i = 1; i < n; i++) {
    const x = p[i * 3], y = p[i * 3 + 1], pr = p[i * 3 + 2];
    const nx = i + 1 < n ? (x + p[(i + 1) * 3]) / 2 : x;
    const ny = i + 1 < n ? (y + p[(i + 1) * 3 + 1]) / 2 : y;
    ctx.lineWidth = st.w * (0.35 + pr);
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.quadraticCurveTo(x, y, nx, ny);
    ctx.stroke();
    px = nx; py = ny;
  }
  ctx.restore();
}

const ink = {
  canvas: $('#ink'),
  base: document.createElement('canvas'),  // committed strokes, cached
  strokes: [],
  height: DEFAULT_INK_H,
  current: null,
  erasing: false,
  tool: 'pen',
  color: INK_COLORS[0],
  width: 4,
  undo: [],
  penSeen: localStorage.getItem('penSeen') === '1',
  penDown: false,
  finger: null,
  onChange: null,
  frame: 0,
  zoom: 1,
  touches: new Map(),   // active finger touches (for pinch zoom)
  pinch: null,
  lasso: null,          // points of the loop being drawn
  sel: [],              // selected strokes
  selBox: null,         // [x1, y1, x2, y2] of the selection
  moving: null,

  scale() { return this.canvas.clientWidth / INK_W; },

  load(inkData) {
    this.strokes = (inkData?.strokes || []).slice();
    canvasItems.load(inkData?.items || []);
    this.sel = []; this.selBox = null; this.lasso = null; this.moving = null; showLassoBar();
    this.zoom = 1; $('#zoom-reset').textContent = '100%';
    layoutPage();
    // At least enough drawing space to fill the screen below the toolbar.
    const w = this.canvas.parentElement.clientWidth || INK_W;
    const fill = Math.round((window.innerHeight * 0.8) / (w / INK_W));
    this.height = Math.max(inkData?.h || DEFAULT_INK_H, fill);
    this.undo = [];
    this.resize();
  },

  data() { return { h: this.height, strokes: this.strokes, items: canvasItems.items() }; },

  resize() {
    const cssW = this.canvas.parentElement.clientWidth;
    if (!cssW) return;
    const s = cssW / INK_W;
    const dpr = window.devicePixelRatio || 1;
    const cssH = this.height * s;
    this.canvas.style.height = `${cssH}px`;
    $('#ink-wrap').style.height = `${cssH}px`;
    if (!printK) $('#page').style.minHeight = `${cssH}px`;
    for (const c of [this.canvas, this.base]) { c.width = Math.round(cssW * dpr); c.height = Math.round(cssH * dpr); }
    this.renderBase();
    canvasItems.relayout();
  },

  ctxFor(c) {
    const ctx = c.getContext('2d');
    const s = (c.width / (window.devicePixelRatio || 1)) / INK_W * (window.devicePixelRatio || 1);
    ctx.setTransform(s, 0, 0, s, 0, 0);
    return ctx;
  },

  renderBase() {
    const ctx = this.base.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.base.width, this.base.height);
    const lctx = this.ctxFor(this.base);
    this.strokes.forEach((st) => drawStroke(lctx, st));
    this.render();
  },

  render() {
    const ctx = this.canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.base, 0, 0);
    if (this.current) drawStroke(this.ctxFor(this.canvas), this.current);
    if (this.eraserAt) this.drawEraser(this.ctxFor(this.canvas));
    if (this.lasso || this.selBox) this.drawSelection(this.ctxFor(this.canvas));
  },

  drawSelection(ctx) {
    ctx.save();
    ctx.lineWidth = 1.5 / Math.max(this.scale(), 0.2);
    ctx.setLineDash([6, 5]);
    ctx.strokeStyle = '#d99a00';
    if (this.lasso && this.lasso.length > 2) {
      ctx.beginPath();
      ctx.moveTo(this.lasso[0], this.lasso[1]);
      for (let i = 2; i < this.lasso.length; i += 2) ctx.lineTo(this.lasso[i], this.lasso[i + 1]);
      ctx.fillStyle = 'rgba(217,154,0,.08)';
      ctx.fill();
      ctx.stroke();
    }
    if (this.selBox) {
      const [x1, y1, x2, y2] = this.selBox;
      ctx.fillStyle = 'rgba(30,91,216,.07)';
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      ctx.strokeStyle = '#1e5bd8';
      ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    }
    ctx.restore();
  },

  // ---- lasso selection ----
  selectInLasso() {
    const poly = this.lasso;
    const inside = (x, y) => {
      let c = false;
      for (let i = 0, j = poly.length - 2; i < poly.length; j = i, i += 2) {
        const xi = poly[i], yi = poly[i + 1], xj = poly[j], yj = poly[j + 1];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    this.sel = poly.length < 6 ? [] : this.strokes.filter((st) => {
      let n = 0, tot = 0;
      for (let i = 0; i < st.p.length; i += 3) { tot++; if (inside(st.p[i], st.p[i + 1])) n++; }
      return tot && n / tot >= 0.6;
    });
    this.updateSelBox();
  },
  updateSelBox() {
    if (!this.sel.length) { this.selBox = null; showLassoBar(); return; }
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const st of this.sel) {
      const pad = st.t === 'highlighter' ? st.w * 2 : st.w;
      for (let i = 0; i < st.p.length; i += 3) {
        b[0] = Math.min(b[0], st.p[i] - pad); b[1] = Math.min(b[1], st.p[i + 1] - pad);
        b[2] = Math.max(b[2], st.p[i] + pad); b[3] = Math.max(b[3], st.p[i + 1] + pad);
      }
    }
    this.selBox = b;
    showLassoBar();
  },
  clearSelection() {
    if (!this.sel.length && !this.lasso) return;
    this.sel = []; this.selBox = null; this.lasso = null;
    showLassoBar();
    this.requestRender();
  },
  moveSelection(dx, dy) {
    const moved = new Map(this.sel.map((st) => [st, { ...st, p: st.p.map((v, i) => (i % 3 === 0 ? Math.round((v + dx) * 10) / 10 : i % 3 === 1 ? Math.round((v + dy) * 10) / 10 : v)) }]));
    this.strokes = this.strokes.map((st) => moved.get(st) || st);
    this.sel = this.sel.map((st) => moved.get(st));
    this.selBox = [this.selBox[0] + dx, this.selBox[1] + dy, this.selBox[2] + dx, this.selBox[3] + dy];
  },

  // ---- zoom (pinch, Ctrl+scroll, buttons); keeps the point under the fingers in place ----
  setZoom(z, cx, cy) {
    z = Math.max(1, Math.min(4, z));
    if (Math.abs(z - this.zoom) < 0.005) return;
    const wrap = $('#page'), sc = $('#editor-scroll');
    const r = wrap.getBoundingClientRect();
    if (cx === undefined) { const v = sc.getBoundingClientRect(); cx = v.left + v.width / 2; cy = v.top + v.height / 2; }
    const fx = (cx - r.left) / r.width, fy = (cy - r.top) / r.height;
    this.zoom = z;
    layoutPage();
    const n = wrap.getBoundingClientRect();
    sc.scrollLeft += n.left + fx * n.width - cx;
    sc.scrollTop += n.top + fy * n.height - cy;
    $('#zoom-reset').textContent = `${Math.round(z * 100)}%`;
  },

  requestRender() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.render(); });
  },

  point(e) {
    const r = this.canvas.getBoundingClientRect();
    const s = r.width / INK_W;
    const pr = e.pointerType === 'pen' ? (e.pressure || 0.5) : 0.5;
    return [Math.round(((e.clientX - r.left) / s) * 10) / 10, Math.round(((e.clientY - r.top) / s) * 10) / 10, Math.round(pr * 100) / 100];
  },

  // Undo steps hold the strokes; steps that can remove or add shapes/pictures also hold those.
  pushUndo(withItems = false) {
    this.undo.push(withItems ? { strokes: this.strokes.slice(), items: canvasItems.items() } : this.strokes.slice());
    if (this.undo.length > 50) this.undo.shift();
  },

  // Eraser size follows the size picker: Fine / Medium / Bold.
  eraserRadius() { return { 2: 7, 4: 14, 8: 28 }[this.width] || 14; },

  // Erase only the ink under the eraser: points inside the circle are removed and strokes are split.
  eraseAt([x, y]) {
    const r = this.eraserRadius();
    let changed = false;
    // A shape under the eraser becomes ordinary ink, so only the part under the eraser goes.
    const fromShapes = canvasItems.takeShapesAsInk(x, y, r);
    if (fromShapes.length) { this.strokes = this.strokes.concat(fromShapes); changed = true; }
    const out = [];
    for (const st of this.strokes) {
      const pad = st.t === 'highlighter' ? st.w * 2 : st.w * 0.6;
      const bb = strokeBox(st);
      if (x < bb[0] - r - pad || x > bb[2] + r + pad || y < bb[1] - r - pad || y > bb[3] + r + pad) { out.push(st); continue; }
      const p = densify(st.p, Math.max(1.5, r / 3));
      const hit = (i) => Math.hypot(p[i] - x, p[i + 1] - y) < r + pad;
      let any = false;
      for (let i = 0; i < p.length; i += 3) if (hit(i)) { any = true; break; }
      if (!any) { out.push(st); continue; }
      changed = true;
      let seg = [];
      const flush = () => { if (seg.length >= 6) out.push({ ...st, p: seg }); seg = []; };
      for (let i = 0; i < p.length; i += 3) {
        if (hit(i)) flush(); else seg.push(p[i], p[i + 1], p[i + 2]);
      }
      flush();
    }
    if (changed) { this.strokes = out; this.renderBase(); }
  },

  // Show the eraser circle while erasing (and when hovering with the eraser).
  drawEraser(ctx) {
    if (!this.eraserAt) return;
    const [x, y] = this.eraserAt;
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, this.eraserRadius(), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,.5)';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = 'rgba(0,0,0,.45)';
    ctx.stroke();
    ctx.restore();
  },

  growIfNeeded(y) {
    if (y > this.height - 150) { this.height += 500; this.resize(); }
  },

  down(e) {
    if (e.pointerType === 'pen' && !this.penSeen) { this.penSeen = true; localStorage.setItem('penSeen', '1'); }
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.touches.size === 2 && !this.penDown) {
        // Two fingers: pinch to zoom / pan. Drop any stroke a finger had started.
        if (this.current && this.currentByTouch) this.current = null;
        this.finger = null;
        const [a, b] = [...this.touches.values()];
        this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: this.zoom, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
        try { this.canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        this.requestRender();
        return;
      }
    }
    if (e.pointerType === 'touch' && (this.penSeen || this.penDown)) {
      // With a stylus around, fingers scroll and palms are ignored.
      if (this.penDown) return;
      const sc = $('#editor-scroll');
      this.finger = { id: e.pointerId, x: e.clientX, y: e.clientY, top: sc.scrollTop, moved: false };
      return;
    }
    if (e.button !== 0 && e.button !== 5 && e.pointerType === 'mouse') return;
    if (this.tool === 'text') { e.preventDefault(); const [x, y] = this.point(e); canvasItems.addLabel(x, y); return; }
    if (this.tool === 'select') { canvasItems.deselect(); return; }
    e.preventDefault();
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    if (e.pointerType === 'pen') this.penDown = true;
    const pt = this.point(e);
    if (this.tool === 'lasso') {
      const b = this.selBox;
      if (b && pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3]) {
        this.pushUndo();
        this.moving = { x: pt[0], y: pt[1], moved: false };
      } else {
        this.sel = []; this.selBox = null; showLassoBar();
        this.lasso = [pt[0], pt[1]];
      }
      this.requestRender();
      return;
    }
    const penEraser = e.button === 5 || (e.buttons & 32);
    if (this.tool === 'eraser' || penEraser) {
      this.pushUndo(true);
      this.erasing = true;
      this.eraserAt = pt;
      this.eraseAt(pt);
      this.requestRender();
      return;
    }
    if (this.tool === 'shape') {
      this.shaping = true;
      canvasItems.beginShape(pt[0], pt[1], { shape: shapeOpts.shape, fill: shapeOpts.fill, c: this.color, sw: this.width });
      return;
    }
    this.current = { t: this.tool, c: this.color, w: this.width, p: pt.slice() };
    this.currentByTouch = e.pointerType === 'touch';
    this.requestRender();
  },

  move(e) {
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pinch && this.touches.size >= 2) {
      const [a, b] = [...this.touches.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (!this.pinchFrame) {
        this.pinchFrame = requestAnimationFrame(() => {
          this.pinchFrame = 0;
          this.setZoom(this.pinch.z * (d / this.pinch.d), mx, my);
          const sc = $('#editor-scroll');
          sc.scrollLeft -= mx - this.pinch.mx;
          sc.scrollTop -= my - this.pinch.my;
          this.pinch.mx = mx; this.pinch.my = my;
        });
      }
      return;
    }
    if (this.moving) {
      const pt = this.point(e);
      const dx = pt[0] - this.moving.x, dy = pt[1] - this.moving.y;
      if (dx || dy) { this.moveSelection(dx, dy); this.moving.x = pt[0]; this.moving.y = pt[1]; this.moving.moved = true; }
      if (!this.moveFrame) this.moveFrame = requestAnimationFrame(() => { this.moveFrame = 0; this.renderBase(); });
      return;
    }
    if (this.lasso) {
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of (evs.length ? evs : [e])) { const pt = this.point(ev); this.lasso.push(pt[0], pt[1]); }
      this.requestRender();
      return;
    }
    if (this.finger && e.pointerId === this.finger.id) {
      if (Math.abs(e.clientY - this.finger.y) > 8 || Math.abs(e.clientX - (this.finger.x ?? e.clientX)) > 8) this.finger.moved = true;
      $('#editor-scroll').scrollTop = this.finger.top - (e.clientY - this.finger.y);
      return;
    }
    if (this.shaping) { const pt = this.point(e); canvasItems.updateShape(pt[0], pt[1]); return; }
    if (!this.current && !this.erasing) {
      // hovering with the eraser (mouse or pen): show its size
      if (this.tool === 'eraser' && e.pointerType !== 'touch') { this.eraserAt = this.point(e); this.requestRender(); }
      return;
    }
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of (evs.length ? evs : [e])) {
      const pt = this.point(ev);
      if (this.erasing) { this.eraserAt = pt; this.eraseAt(pt); continue; }
      const p = this.current.p;
      const lx = p[p.length - 3], ly = p[p.length - 2];
      if (Math.hypot(pt[0] - lx, pt[1] - ly) < 0.8) continue;
      p.push(...pt);
    }
    this.requestRender();
  },

  up(e) {
    if (e.pointerType === 'touch') {
      this.touches.delete(e.pointerId);
      if (this.pinch) { if (this.touches.size < 2) this.pinch = null; return; }
    }
    if (this.finger && e.pointerId === this.finger.id) {
      const tap = !this.finger.moved;
      this.finger = null;
      const drawingTool = ['pen', 'highlighter', 'eraser'].includes(this.tool);
      if (tap && drawingTool && !this.sel.length && !itemAt(e.clientX, e.clientY)) tapToType(e.clientX, e.clientY);
      return;
    }
    if (this.moving) {
      const moved = this.moving.moved;
      this.moving = null;
      if (moved) { this.renderBase(); this.growIfNeeded(this.selBox[3]); this.onChange?.(); } else this.undo.pop();
      if (e.pointerType === 'pen') this.penDown = false;
      return;
    }
    if (this.lasso) {
      this.selectInLasso();
      this.lasso = null;
      if (e.pointerType === 'pen') this.penDown = false;
      this.requestRender();
      return;
    }
    if (e.pointerType === 'pen') this.penDown = false;
    if (this.shaping) { this.shaping = false; canvasItems.endShape(); return; }
    if (this.erasing) {
      this.erasing = false;
      if (e.pointerType === 'touch') this.eraserAt = null;
      this.requestRender();
      this.onChange?.();
      return;
    }
    if (!this.current) return;
    this.pushUndo();
    this.strokes.push(this.current);
    const maxY = Math.max(...this.current.p.filter((_, i) => i % 3 === 1));
    this.current = null;
    this.renderBase();
    this.growIfNeeded(maxY);
    this.onChange?.();
  },

  undoLast() {
    const prev = this.undo.pop();
    if (!prev) return;
    this.sel = []; this.selBox = null; showLassoBar();
    if (Array.isArray(prev)) this.strokes = prev;
    else { this.strokes = prev.strokes; canvasItems.restore(prev.items); }
    this.renderBase();
    this.onChange?.();
  },
};

const canvasItems = CanvasItems.create($('#ink-items'), {
  scale: () => ink.scale(),
  onChange: () => {
    const low = canvasItems.lowestPoint();
    if (low > ink.height - 100) { ink.height = low + 300; ink.resize(); }
    ink.onChange?.();
  },
  fileURL: (id) => files.url(id),
  barHost: $('#item-bar'),
  onView: (file) => openViewer(file),
  barExtras: (it) => [
    ...(it.k === 'img' ? [['Aa Text', 'Show the text in this picture', () => showPictureText(it.file)]] : []),
    ['⧉ Copy', 'Copy (Ctrl+C)', () => copyDrawing(false)], ['✂ Cut', 'Cut (Ctrl+X)', () => copyDrawing(true)]],
});

function setTool(name) { document.querySelector(`.ink-tools [data-tool="${name}"]`)?.click(); }

// Choosing images: camera, photo gallery, or any file on the device (Downloads, file shares, ...).
const IMAGE_EXTS = '.jpg,.jpeg,.png,.gif,.webp,.bmp,.avif,.heic,.heif';
function pickImages(anchor, multiple, onFiles) {
  const menu = $('#pick-menu');
  const touch = matchMedia('(pointer: coarse)').matches;
  menu.querySelector('[data-src="camera"]').classList.toggle('hidden', !touch);
  menu.querySelector('[data-src="pdf"]').classList.toggle('hidden', anchor.id !== 'add-image');
  const r = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 200))}px`;
  menu.style.top = `${Math.min(r.bottom + 6, innerHeight - 170)}px`;
  menu.classList.remove('hidden');
  menu.onclick = (e) => {
    const src = e.target.closest('[data-src]')?.dataset.src;
    if (!src) return;
    menu.classList.add('hidden');
    if (src === 'scan') { scanDocument(); return; }
    if (src === 'pdf') { pickPdf(); return; }
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple && src !== 'camera';
    // A list of file types (instead of image/*) makes Android open its full file browser.
    input.accept = src === 'files' ? IMAGE_EXTS : 'image/*';
    if (src === 'camera') input.capture = 'environment';
    input.onchange = () => { const list = [...input.files]; if (list.length) onFiles(list); };
    input.click();
  };
}
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#pick-menu, #add-image')) $('#pick-menu').classList.add('hidden');
});
async function readImage(file) {
  try { return await prepareImage(file); }
  catch {
    const heic = /hei[cf]$/i.test(file.name) || /hei[cf]/i.test(file.type);
    throw new Error(heic ? 'HEIC photos can\'t be opened in the browser. Save it as JPEG on the phone (or turn off "High efficiency pictures" in the camera settings) and try again.' : 'that file isn\'t an image this browser can open');
  }
}

// Add images to the drawing area: saved on this device right away, uploaded on the next sync.
$('#add-image').addEventListener('click', () => pickImages($('#add-image'), true, addCanvasImages));
async function addCanvasImages(list) {
  if (!list.length || !state.openId) return;
  // Place it where you can see it: just below the text if that's on screen, otherwise at the top of the view.
  const top = ink.canvas.getBoundingClientRect().top, sc = ink.scale();
  const viewTop = $('.tools-head').getBoundingClientRect().bottom + 90; // room for the picture menu that opens
  const viewBottom = $('#editor-scroll').getBoundingClientRect().bottom;
  const textEnd = body.contentBottom();
  const startAt = textEnd && textEnd > viewTop && textEnd < viewBottom - 80 ? textEnd + 10 : viewTop;
  let y = Math.max(10, (startAt - top) / sc);
  for (const file of list) {
    try {
      const { blob, w, h } = await readImage(file);
      const id = uuid();
      await files.put(id, blob);
      const width = Math.min(700, w * (1 / ink.scale()) * 0.9, 920);
      const height = width * (h / w);
      canvasItems.addImage(id, width, height, 40, y);
      y += height + 20;
    } catch (err) {
      alert(`Couldn't add that image: ${err.message || err}`);
    }
  }
  setTool('select');
}

ink.canvas.addEventListener('pointerdown', (e) => ink.down(e));
ink.canvas.addEventListener('pointermove', (e) => ink.move(e));
ink.canvas.addEventListener('pointerup', (e) => ink.up(e));
ink.canvas.addEventListener('pointercancel', (e) => ink.up(e));
ink.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
ink.canvas.addEventListener('pointerleave', () => { if (!ink.erasing && ink.eraserAt) { ink.eraserAt = null; ink.requestRender(); } });

// helpers for the eraser
const strokeBoxes = new WeakMap();
function strokeBox(st) {
  let b = strokeBoxes.get(st);
  if (!b) {
    b = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < st.p.length; i += 3) {
      b[0] = Math.min(b[0], st.p[i]); b[1] = Math.min(b[1], st.p[i + 1]);
      b[2] = Math.max(b[2], st.p[i]); b[3] = Math.max(b[3], st.p[i + 1]);
    }
    strokeBoxes.set(st, b);
  }
  return b;
}
// add in-between points so long, fast strokes can be erased in the middle too
function densify(p, step) {
  const out = [p[0], p[1], p[2]];
  for (let i = 3; i < p.length; i += 3) {
    const x0 = p[i - 3], y0 = p[i - 2], x1 = p[i], y1 = p[i + 1];
    const n = Math.floor(Math.hypot(x1 - x0, y1 - y0) / step);
    for (let k = 1; k < n; k++) {
      const t = k / n;
      out.push(Math.round((x0 + (x1 - x0) * t) * 10) / 10, Math.round((y0 + (y1 - y0) * t) * 10) / 10, p[i + 2]);
    }
    out.push(x1, y1, p[i + 2]);
  }
  return out;
}

// ---- lasso selection bar ----
function showLassoBar() {
  const n = ink.sel.length;
  $('#lasso-bar').classList.toggle('hidden', !n);
  if (n) $('#lasso-count').textContent = `${n} stroke${n === 1 ? '' : 's'}`;
}
$('#lasso-delete').addEventListener('click', () => {
  if (!ink.sel.length) return;
  ink.pushUndo();
  const gone = new Set(ink.sel);
  ink.strokes = ink.strokes.filter((st) => !gone.has(st));
  ink.sel = []; ink.selBox = null; showLassoBar();
  ink.renderBase(); ink.onChange?.();
});
$('#lasso-dup').addEventListener('click', () => {
  if (!ink.sel.length) return;
  ink.pushUndo();
  const copies = ink.sel.map((st) => ({ ...st, p: st.p.map((v, i) => (i % 3 === 0 || i % 3 === 1 ? v + 30 : v)) }));
  ink.strokes = ink.strokes.concat(copies);
  ink.sel = copies; ink.updateSelBox();
  ink.renderBase(); ink.onChange?.();
});
$('#lasso-done').addEventListener('click', () => ink.clearSelection());
document.addEventListener('keydown', (e) => {
  if (!ink.sel.length || ink.tool !== 'lasso') return;
  if (document.activeElement?.isContentEditable || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) return;
  if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); $('#lasso-delete').click(); }
  if (e.key === 'Escape') ink.clearSelection();
});

// ---- copy, cut and paste for typed text (buttons; the keyboard works too) ----
async function writeClipboard(text) {
  if (android?.writeClipboard) { android.writeClipboard(text); return true; }
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
  return ok;
}
for (const id of ['#text-copy', '#text-cut', '#text-delete', '#text-pick-done', '#text-select-all', '#text-paste']) {
  $(id).addEventListener('pointerdown', (e) => e.preventDefault());   // keep the keyboard / cursor where it is
}
$('#text-copy').addEventListener('click', async () => { if (await writeClipboard(body.pickedText())) toast('Copied'); });
$('#text-cut').addEventListener('click', async () => {
  if (await writeClipboard(body.pickedText())) { body.deletePicked(); toast('Cut'); }
});
$('#text-delete').addEventListener('click', () => body.deletePicked());
$('#text-pick-done').addEventListener('click', () => body.clearPick());
$('#text-select-all').addEventListener('click', () => { pickByButton = true; body.pickAll(); });
$('#text-paste').addEventListener('click', async () => {
  try {
    const text = android?.readClipboard ? android.readClipboard() : await navigator.clipboard.readText();
    if (text) body.pasteText(text); else toast('The clipboard has no text');
  } catch {
    toast(android ? 'Long-press in the text and choose Paste' : 'Press Ctrl+V to paste');
  }
});

// ---- copy, cut and paste for drawings, shapes, pictures and labels ----
// Kept in this browser's storage so it works between notes and windows.
const inkClip = {
  get() { try { return JSON.parse(localStorage.getItem('inkClip') || 'null'); } catch { return null; } },
  set(v) { try { localStorage.setItem('inkClip', JSON.stringify(v)); } catch { /* too big */ } updatePasteButton(); },
};
let pasteNudge = 0;
function updatePasteButton() { $('#ink-paste').classList.toggle('hidden', !inkClip.get()); }
window.addEventListener('storage', (e) => { if (e.key === 'inkClip') updatePasteButton(); });
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 1600);
}
function itemBox(it) {
  if (it.k === 'shape') return [Math.min(it.x, it.x + it.w), Math.min(it.y, it.y + it.h), Math.max(it.x, it.x + it.w), Math.max(it.y, it.y + it.h)];
  return [it.x, it.y, it.x + (it.w || 200), it.y + (it.h || (it.size || 28) * 1.5)];
}
// Copy (or cut) the lasso selection, or else the selected shape/picture/label. Returns false if nothing was selected.
const DRAWING_MARK = '[drawing copied in Notes]';
function copyDrawing(cut) {
  let clip = null;
  if (ink.sel.length) {
    clip = { strokes: JSON.parse(JSON.stringify(ink.sel)), items: [], box: ink.selBox.slice() };
  } else {
    const it = canvasItems.selectedItem();
    if (it) clip = { strokes: [], items: [it], box: itemBox(it) };
  }
  if (!clip) return false;
  inkClip.set({ ...clip, from: state.openId });
  // Put a marker on the system clipboard too, so a later Ctrl+V knows the drawing is the newest thing
  // copied (and text copied afterwards, from anywhere, pastes as text instead of the old drawing).
  writeClipboard(DRAWING_MARK);
  pasteNudge = 0;
  if (cut) {
    if (ink.sel.length) $('#lasso-delete').click();
    else { ink.pushUndo(true); canvasItems.remove(clip.items[0].id); }
  }
  toast(cut ? 'Cut' : 'Copied');
  return true;
}
// Paste at a spot on the page (page units), or next to the original / at the top of the view.
function pasteDrawing(at) {
  const clip = inkClip.get();
  if (!clip || !state.openId) return false;
  setMode('write');
  const [bx1, by1, bx2, by2] = clip.box;
  let x, y;
  if (at) { [x, y] = at; }
  else {
    const top = ink.canvas.getBoundingClientRect().top, s = ink.scale();
    const viewTop = ($('.tools-head').getBoundingClientRect().bottom + 90 - top) / s;
    const viewBottom = ($('#editor-scroll').getBoundingClientRect().bottom - top) / s;
    pasteNudge += 30;
    x = bx1 + pasteNudge;
    y = by1 + pasteNudge;
    // From another note, or the original is off screen: put it at the top of the view.
    if (clip.from !== state.openId || y < viewTop || y > viewBottom - 40) { y = viewTop + pasteNudge - 30; }
  }
  x = Math.max(0, Math.min(x, INK_W - Math.min(INK_W, bx2 - bx1)));
  y = Math.max(0, y);
  const dx = x - bx1, dy = y - by1;
  ink.pushUndo(true);
  ink.clearSelection();
  const copies = clip.strokes.map((st) => ({ ...st, p: st.p.map((v, i) => (i % 3 === 0 ? Math.round((v + dx) * 10) / 10 : i % 3 === 1 ? Math.round((v + dy) * 10) / 10 : v)) }));
  if (copies.length) ink.strokes = ink.strokes.concat(copies);
  const items = clip.items.length ? canvasItems.addCopies(clip.items, dx, dy) : [];
  ink.growIfNeeded(by2 + dy);
  if (copies.length) {
    setTool('lasso');
    ink.sel = copies;
    ink.updateSelBox();
  } else if (items.length) {
    setTool('select');
    canvasItems.select(items[0].id);
  }
  ink.renderBase();
  ink.onChange?.();
  return true;
}
$('#lasso-copy').addEventListener('click', () => copyDrawing(false));
$('#lasso-cut').addEventListener('click', () => copyDrawing(true));
$('#ink-paste').addEventListener('click', () => pasteDrawing(null));
updatePasteButton();

const typingInField = () => {
  const a = document.activeElement;
  return a && (/INPUT|SELECT|TEXTAREA/.test(a.tagName) || a.isContentEditable);
};
// Ctrl+C / Ctrl+X on the drawing (typed text is handled by the text editor).
document.addEventListener('keydown', (e) => {
  if (!state.openId || !(e.ctrlKey || e.metaKey) || e.altKey || typingInField()) return;
  const k = e.key.toLowerCase();
  if ((k === 'c' || k === 'x') && copyDrawing(k === 'x')) e.preventDefault();
});
// Ctrl+V: a picture on the clipboard (e.g. a screenshot) is added to the drawing; otherwise paste
// what was copied from a drawing. Typed text pastes normally while typing.
document.addEventListener('paste', (e) => {
  if (!state.openId || $('#editor').classList.contains('hidden')) return;
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  const inText = typingInField();
  if (files.length && (!inText || body.focused())) {
    e.preventDefault();
    setMode('write');
    addCanvasImages(files);
    return;
  }
  if (inText) return;
  // Text on the clipboard (copied after any drawing): add it as new lines at the end of the note.
  const text = e.clipboardData?.getData('text/plain') || '';
  if (text && text !== DRAWING_MARK) {
    e.preventDefault();
    setMode('type');
    body.appendText(text);
    editor.queueSave(0);
    return;
  }
  if (pasteDrawing(null)) e.preventDefault();
});
// The newest thing copied is a drawing: paste the drawing, even while typing (not the marker text).
document.addEventListener('paste', (e) => {
  if (!state.openId || e.clipboardData?.getData('text/plain') !== DRAWING_MARK) return;
  if (e.target.closest?.('#note-title, #search, .cell')) return;
  e.preventDefault();
  e.stopPropagation();
  if (!pasteDrawing(null)) toast('Nothing to paste');
}, true);

// Right-click (or long-press) menu on shapes, pictures, labels and lasso selections.
function showMenu(x, y, entries) {
  const m = $('#ctx-menu');
  m.textContent = '';
  for (const [label, fn, cls] of entries) {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', () => { m.classList.add('hidden'); fn(); });
    m.append(b);
  }
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(6, Math.min(x, innerWidth - r.width - 6))}px`;
  m.style.top = `${Math.max(6, Math.min(y, innerHeight - r.height - 6))}px`;
}
const hideMenu = () => $('#ctx-menu').classList.add('hidden');
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ctx-menu')) hideMenu(); }, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#ctx-menu').classList.contains('hidden')) { e.preventDefault(); hideMenu(); }
}, true);
$('#editor-scroll').addEventListener('scroll', hideMenu);
$('#page').addEventListener('contextmenu', (e) => {
  if (!state.openId) return;
  const pt = ink.point(e);
  const b = ink.selBox;
  const inSel = state.mode === 'write' && ink.sel.length && b && pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3];
  // Right-click on text selected across lines
  if (body.pickedCount() && e.target.closest?.('#note-body')) {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, [
      ['⧉ Copy', async () => { if (await writeClipboard(body.pickedText())) toast('Copied'); }],
      ['✂ Cut', async () => { if (await writeClipboard(body.pickedText())) { body.deletePicked(); toast('Cut'); } }],
      ['🗑 Delete', () => body.deletePicked(), 'danger'],
    ]);
    return;
  }
  // Long-press / right-click on a picture in the typed text
  const bodyImg = e.target.closest?.('#note-body .body-img');
  if (bodyImg) {
    const file = body.blocks()[[...$('#note-body').children].indexOf(bodyImg.closest('.line'))]?.file;
    if (file) { e.preventDefault(); showMenu(e.clientX, e.clientY, [['🔍 View full screen', () => openViewer(file)], ['Aa Text in picture', () => showPictureText(file)]]); return; }
  }
  const item = !inSel && itemAt(e.clientX, e.clientY, true);
  const clip = inkClip.get();
  let entries = [];
  if (inSel) {
    entries = [['⧉ Copy', () => copyDrawing(false)], ['✂ Cut', () => copyDrawing(true)], ['⧉ Duplicate', () => $('#lasso-dup').click()]];
    if (android) entries.push(['Aa To text', () => $('#lasso-text').click()]);
    entries.push(['🗑 Delete', () => $('#lasso-delete').click(), 'danger']);
  } else if (item) {
    const id = item.dataset.id;
    const pick = () => { setMode('write'); if (ink.tool !== 'select') setTool('select'); canvasItems.select(id); };
    pick();
    entries = [
      ['⧉ Copy', () => { pick(); copyDrawing(false); }],
      ['✂ Cut', () => { pick(); copyDrawing(true); }],
      ['⧉ Duplicate', () => { pick(); if (copyDrawing(false)) pasteDrawing(null); }],
      ['🗑 Delete', () => { ink.pushUndo(true); canvasItems.remove(id); }, 'danger'],
    ];
    if (item.classList.contains('item-img')) entries.unshift(['Aa Text in picture', () => showPictureText(canvasItems.items().find((x) => x.id === id)?.file)]);
    if (item.classList.contains('item-img')) entries.unshift(['🔍 View full screen', () => openViewer(canvasItems.items().find((x) => x.id === id)?.file)]);
    if (item.classList.contains('locked')) entries.unshift(['🔓 Unlock (allow moving)', () => { pick(); [...$('#item-bar').querySelectorAll('button')].find((b) => b.textContent.includes('Unlock'))?.click(); }]);
  } else if (clip && (state.mode === 'write' || !e.target.closest('#note-body .txt'))) {
    entries = [['📋 Paste here', () => pasteDrawing([pt[0], pt[1]])]];
  }
  if (!entries.length) return;   // normal menu (e.g. on typed text)
  e.preventDefault();
  showMenu(e.clientX, e.clientY, entries);
});

// ---- zoom ----
$('#zoom-in').addEventListener('click', () => ink.setZoom(ink.zoom * 1.25));
$('#zoom-out').addEventListener('click', () => ink.setZoom(ink.zoom / 1.25));
$('#zoom-reset').addEventListener('click', () => ink.setZoom(1));
$('#ink-wrap').addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  ink.setZoom(ink.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX, e.clientY);
}, { passive: false });

// ---- shape tool options ----
const shapeOpts = { shape: localStorage.getItem('shapeKind') || 'rect', fill: localStorage.getItem('shapeFill') || null };
document.querySelectorAll('#shape-bar [data-shape]').forEach((b) => {
  b.classList.toggle('on', b.dataset.shape === shapeOpts.shape);
  b.addEventListener('click', () => {
    shapeOpts.shape = b.dataset.shape;
    localStorage.setItem('shapeKind', shapeOpts.shape);
    document.querySelectorAll('#shape-bar [data-shape]').forEach((x) => x.classList.toggle('on', x === b));
  });
});
(function buildShapeFills() {
  const wrap = $('#shape-fills');
  for (const c of CanvasItems.FILL_COLORS) {
    const b = document.createElement('button');
    b.className = `dot${c ? '' : ' none'}${c === '#ffffff' ? ' white' : ''}${(shapeOpts.fill || null) === c ? ' on' : ''}`;
    b.title = c ? 'Fill color' : 'No fill (outline only)';
    if (c) b.style.background = c;
    b.addEventListener('click', () => {
      shapeOpts.fill = c;
      if (c) localStorage.setItem('shapeFill', c); else localStorage.removeItem('shapeFill');
      wrap.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    });
    wrap.append(b);
  }
})();
// ---- the page: typed text with the drawing layer on top ----
// The page has a fixed design width (like a sheet of paper) and is scaled to fit the screen,
// so handwriting stays lined up with the text on every device.
const PAGE_BASE = 380;      // page width (CSS px) at 100%; text is 15px at that size
const PAGE_MAX_K = 1.4;     // don't blow the page up more than this on big screens
let printK = null;
function layoutPage() {
  const sc = $('#editor-scroll'), page = $('#page');
  const cs = getComputedStyle(sc);
  const avail = sc.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  if (avail <= 0) return;
  const k = printK || Math.min(avail / PAGE_BASE, PAGE_MAX_K) * ink.zoom;
  const drawW = Math.round(PAGE_BASE * k);
  // Wide notes (laptop/desktop): the typed text uses the whole window width and wraps to it. The drawing
  // layer keeps its usual size on the left, so handwriting and drawings stay the same on every device.
  const wide = !printK && wideNotes() && avail > drawW + 40;
  page.style.width = `${wide ? Math.round(Math.min(avail, WIDE_MAX)) : drawW}px`;
  page.classList.toggle('wide', wide);
  $('#ink-wrap').style.width = wide ? `${drawW}px` : '';
  $('#backlinks').style.maxWidth = page.style.width;
  page.style.setProperty('--k', k.toFixed(4));
  // Bigger typed text (Note text size setting). Handwriting and drawings are placed against the text at its
  // normal size, so a note that has any, and Write mode, keep the normal size and everything stays lined up.
  const ts = textScale();
  const scaled = !printK && ts !== 1 && state.mode !== 'write' && !noteHasDrawing();
  page.classList.toggle('text-scaled', scaled);
  page.style.setProperty('--ts', `${scaled ? ts : 1}em`);
  ink.resize();
}
function textScale() {
  const phone = touchScreen() && matchMedia('(max-width: 760px)').matches;
  return parseFloat(localStorage.getItem('textSize') || (phone ? '1.15' : '1')) || 1;
}
function noteHasDrawing() {
  try { return ink.strokes.length > 0 || canvasItems.items().length > 0; } catch { return false; }
}
const WIDE_MAX = 2400;

// ---- note panel width (laptop/desktop): drag its left edge, or ⤢ to use the whole window ----
function applyEditorWidth() {
  const w = parseInt(localStorage.getItem('editorWidth') || '', 10);
  document.documentElement.classList.toggle('editor-sized', w > 0);
  if (w > 0) document.documentElement.style.setProperty('--editor-w', `${Math.max(380, Math.min(w, innerWidth - 60))}px`);
  document.body.classList.toggle('editor-full', editorFull());
  $('#note-expand').classList.toggle('on', document.body.classList.contains('editor-full'));
  $('#note-expand').textContent = document.body.classList.contains('editor-full') ? '⤡' : '⤢';
  $('#note-expand').title = document.body.classList.contains('editor-full') ? 'Show the note list again' : 'Use the whole window for this note';
}
// Phones/tablets: when the note goes wide (landscape) it fills the screen like it does upright, unless
// ⤡ was used to bring the list back. Laptop/desktop: the note list stays unless ⤢ is used.
const touchScreen = () => matchMedia('(pointer: coarse)').matches;
function editorFull() {
  if (touchScreen()) return localStorage.getItem('editorFullTouch') !== '0' && wideNotes();
  return localStorage.getItem('editorFull') === '1';
}
$('#note-expand').addEventListener('click', () => {
  localStorage.setItem(touchScreen() ? 'editorFullTouch' : 'editorFull', document.body.classList.contains('editor-full') ? '0' : '1');
  if (touchScreen() && !wideNotes() && localStorage.getItem('editorFullTouch') === '1') { localStorage.setItem('wideNotes', '1'); $('#wide-notes').value = '1'; }
  applyEditorWidth();
});
$('#editor-resize').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const handle = e.currentTarget;
  handle.setPointerCapture(e.pointerId);
  handle.classList.add('dragging');
  const right = $('#editor').getBoundingClientRect().right;
  const move = (ev) => {
    const w = Math.max(380, Math.min(right - ev.clientX, innerWidth - 60));
    localStorage.setItem('editorWidth', String(Math.round(w)));
    applyEditorWidth();
  };
  const up = () => { handle.classList.remove('dragging'); handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
});
$('#editor-resize').addEventListener('dblclick', () => { localStorage.removeItem('editorWidth'); applyEditorWidth(); });
window.addEventListener('resize', applyEditorWidth);
applyEditorWidth();
// On by default where there's a mouse (laptop/desktop); off by default on touch screens.
// Note width setting (per device): "1" always wide, "landscape" wide only when the screen is sideways,
// "0" normal. Default: always wide with a mouse, wide in landscape on phones and tablets.
function wideSetting() {
  const v = localStorage.getItem('wideNotes');
  if (v === '1' || v === '0' || v === 'landscape') return v;
  return matchMedia('(pointer: fine)').matches ? '1' : 'landscape';
}
function wideNotes() {
  const v = wideSetting();
  return v === '1' || (v === 'landscape' && innerWidth > innerHeight);
}
// Button size on touch screens (Button size setting).
function applyUiSize() {
  const v = localStorage.getItem('uiSize') || '1';
  document.documentElement.style.setProperty('--ui', v);
  $('#ui-size').value = v;
}
if (matchMedia('(pointer: coarse)').matches) $('.touch-setting').classList.remove('hidden');
applyUiSize();
$('#ui-size').addEventListener('change', (e) => { localStorage.setItem('uiSize', e.target.value); applyUiSize(); });
$('#text-size').value = String(textScale());
$('#text-size').addEventListener('change', (e) => { localStorage.setItem('textSize', e.target.value); if (state.openId) layoutPage(); });

$('#wide-notes').value = wideSetting();
$('#wide-notes').addEventListener('change', (e) => {
  localStorage.setItem('wideNotes', e.target.value);
  applyEditorWidth();
  if (state.openId) layoutPage();
});
// Turning the phone/tablet re-lays out the open note.
matchMedia('(orientation: landscape)').addEventListener('change', () => { if (state.openId) requestAnimationFrame(layoutPage); });
let pageAvail = 0;
new ResizeObserver(() => {
  const w = $('#editor-scroll').clientWidth;
  if (w === pageAvail) return;
  pageAvail = w;
  if (state.openId) requestAnimationFrame(layoutPage);
}).observe($('#editor-scroll'));
// The page grows as the text gets longer.
new ResizeObserver(() => {
  if (!state.openId) return;
  const need = Math.ceil($('#note-body').offsetHeight / ink.scale()) + 250;
  if (need > ink.height) { ink.height = need; ink.resize(); }
}).observe($('#note-body'));

// ---- Type / Write ----
state.mode = 'type';
function setMode(m) {
  state.mode = m;
  $('#editor').classList.toggle('mode-type', m === 'type');
  $('#editor').classList.toggle('mode-write', m === 'write');
  $('#mode-type').classList.toggle('on', m === 'type');
  $('#mode-write').classList.toggle('on', m === 'write');
  if (m === 'type') { canvasItems.setMode('pen'); ink.clearSelection(); }
  else {
    canvasItems.setMode(ink.tool === 'select' || ink.tool === 'text' ? ink.tool : 'pen');
    body.clearPick();
    if (body.focused()) document.activeElement.blur();
    // Drop any text selection, so Ctrl+V in Write mode doesn't paste over highlighted text.
    if (getSelection().anchorNode && $('#note-body').contains(getSelection().anchorNode)) getSelection().removeAllRanges();
  }
  if (state.openId) layoutPage();
}
$('#mode-type').addEventListener('click', () => { setMode('type'); body.focusEnd(); });
$('#mode-write').addEventListener('click', () => setMode('write'));
// Picture, shape or label under a screen point (they ignore taps while typing, so check by position).
function itemAt(x, y, includeLocked = false) {
  const els = [...document.querySelectorAll(includeLocked ? '#ink-items .item' : '#ink-items .item:not(.locked)')].reverse();
  return els.find((el) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom; }) || null;
}
// Hand a press over to a picture/shape/label so it can be moved.
function grabItem(el, e) {
  if (ink.tool !== 'select') setTool('select');
  const target = document.querySelector(`#ink-items .item[data-id="${el.dataset.id}"]`) || el;
  target.dispatchEvent(new PointerEvent('pointerdown', {
    pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, clientX: e.clientX, clientY: e.clientY,
    pressure: e.pressure, button: e.button, buttons: e.buttons, bubbles: true, cancelable: true,
  }));
}
$('#page').addEventListener('pointerdown', (e) => {
  if (state.mode !== 'type') return;
  const item = itemAt(e.clientX, e.clientY);
  // Pressing on a picture, shape or label (pen, finger or mouse) switches to Write and picks it up.
  if (item) {
    e.preventDefault();
    e.stopPropagation();
    setMode('write');
    grabItem(item, e);
    return;
  }
  // The S Pen always writes: touching the page with it switches to Write and starts the stroke
  // (or the lasso, if that's the tool picked).
  if (e.pointerType !== 'pen') return;
  if (e.clientX > $('#ink-wrap').getBoundingClientRect().right) return;   // wide notes: beyond the drawing area
  e.preventDefault();
  e.stopPropagation();
  setMode('write');
  if (ink.tool === 'select' || ink.tool === 'text') setTool('pen');
  ink.down(e);
}, { capture: true });
// In Type mode, tapping below the text starts typing there. If there's a drawing, shape or
// picture between the end of the text and the tap, the new text starts below it (at the tap).
// (Not after a drag: letting go of the mouse past the end of the text after highlighting is not a tap.)
let pageDown = null;
$('#page').addEventListener('pointerdown', (e) => { pageDown = { x: e.clientX, y: e.clientY }; }, true);
$('#page').addEventListener('click', (e) => {
  const dragged = pageDown && Math.hypot(e.clientX - pageDown.x, e.clientY - pageDown.y) > 4;
  if (dragged || body.pickedCount() || !getSelection().isCollapsed) return;
  if (state.mode === 'type' && (e.target.id === 'page' || e.target.id === 'note-body' || e.target.closest('#ink-wrap'))) typeBelow(e.clientY);
});
// Lowest point (screen px) of anything drawn that starts above screen position y, or null.
function drawingBottomAbove(y) {
  const top = ink.canvas.getBoundingClientRect().top, s = ink.scale();
  const limit = (y - top) / s;
  let low = -1;
  for (const st of ink.strokes) {
    let mn = Infinity, mx = -Infinity;
    for (let i = 1; i < st.p.length; i += 3) { mn = Math.min(mn, st.p[i]); mx = Math.max(mx, st.p[i]); }
    if (mn < limit) low = Math.max(low, mx + (st.w || 3) / 2);
  }
  for (const [t, b] of canvasItems.spans()) if (t < limit) low = Math.max(low, b);
  return low < 0 ? null : top + low * s;
}
function typeBelow(y) {
  const nb = $('#note-body');
  const textEnd = body.contentBottom() ?? (nb.getBoundingClientRect().top + parseFloat(getComputedStyle(nb).paddingTop));
  const drawn = drawingBottomAbove(y);
  // Only add space when something drawn sits below the text; otherwise just continue the text.
  if (y <= textEnd || drawn === null || drawn <= textEnd) { body.focusEnd(); return; }
  const lineH = parseFloat(getComputedStyle(nb).fontSize) * 1.45;
  // Start on the line row containing the tap, but never above the bottom of the drawing.
  let row = Math.floor((y - textEnd) / lineH);
  while (textEnd + row * lineH < drawn - lineH * 0.25) row++;
  body.blankLinesAtEnd(row + 1);
}
// In Write mode with an S Pen, a finger tap on the text switches to typing at that spot.
function tapToType(x, y) {
  setMode('type');
  requestAnimationFrame(() => {
    let node = null, offset = 0;
    if (document.caretPositionFromPoint) { const p = document.caretPositionFromPoint(x, y); if (p) { node = p.offsetNode; offset = p.offset; } }
    else if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(x, y); if (r) { node = r.startContainer; offset = r.startOffset; } }
    const txt = node && (node.nodeType === 1 ? node : node.parentElement)?.closest?.('#note-body .txt');
    if (!txt) { typeBelow(y); return; }
    txt.focus();
    const r = document.createRange();
    r.setStart(node, offset);
    r.collapse(true);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
}

// Older notes had the drawing in its own area below the text. The first time one is opened,
// move its drawing down below the text so nothing overlaps on the combined page.
async function migrateToPage(id) {
  const n = getNote(id);
  if (!n || n.data.page) return;
  const inkCount = (n.data.ink?.strokes?.length || 0) + (n.data.ink?.items?.length || 0);
  if (!inkCount || !(n.data.text || '').trim()) { n.data = { ...n.data, page: 1 }; return; }
  const imgs = [...$('#note-body').querySelectorAll('img')];
  await Promise.race([
    Promise.all(imgs.map((img) => (img.complete && img.naturalWidth ? 0 : new Promise((r) => { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }); })))),
    new Promise((r) => setTimeout(r, 2500)),
  ]);
  const cur = getNote(id);
  if (state.openId !== id || !cur || cur.data.page) return;
  const shift = Math.ceil($('#note-body').offsetHeight / ink.scale()) + 20;
  ink.strokes = ink.strokes.map((st) => ({ ...st, p: st.p.map((v, i) => (i % 3 === 1 ? Math.round((v + shift) * 10) / 10 : v)) }));
  canvasItems.shiftAll(shift);
  ink.height += shift;
  ink.resize();
  cur.data = { ...cur.data, page: 1 };
  editor.queueSave(0);
}

document.querySelectorAll('.ink-tools [data-tool]').forEach((b) => b.addEventListener('click', () => {
  ink.tool = b.dataset.tool;
  document.querySelectorAll('.ink-tools [data-tool]').forEach((x) => x.classList.toggle('active', x === b));
  if (state.mode === 'write') canvasItems.setMode(ink.tool === 'select' || ink.tool === 'text' ? ink.tool : 'pen');
  $('#shape-bar').classList.toggle('hidden', ink.tool !== 'shape');
  if (ink.tool !== 'lasso') ink.clearSelection();
  if (ink.tool !== 'eraser' && ink.eraserAt) { ink.eraserAt = null; ink.requestRender(); }
  localStorage.setItem('inkTool', ink.tool);
}));
(function buildInkColors() {
  const wrap = $('#ink-colors');
  INK_COLORS.forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'ink-swatch' + (i === 0 ? ' active' : '');
    b.style.background = c === '#1f1f1f' ? 'var(--ink-default)' : c;
    b.title = 'Ink color';
    b.addEventListener('click', () => {
      ink.color = c;
      wrap.querySelectorAll('.ink-swatch').forEach((x) => x.classList.toggle('active', x === b));
    });
    wrap.append(b);
  });
})();
$('#ink-width').addEventListener('change', (e) => { ink.width = Number(e.target.value); });
$('#ink-undo').addEventListener('click', () => ink.undoLast());
$('#ink-more').addEventListener('click', () => { ink.height += 500; ink.resize(); ink.onChange?.(); });

// ---------------------------------------------------------------- editor
const body = BodyEditor.create($('#note-body'), {
  onChange: () => editor.queueSave(),
  onTranscribe: { available: () => canTranscribe(), busy: (file) => transcribing.has(file), run: (file) => transcribeMemo(file) },
  onPick: (n) => {
    // With a mouse the keyboard (Ctrl+C / X) and right-click do the job, so the bar would only cover the text.
    $('#text-pick-bar').classList.toggle('hidden', !n || (lastPointer === 'mouse' && !pickByButton));
    pickByButton = false;
    $('#text-pick-count').textContent = n === 1 ? 'Text selected' : `${n} lines selected`;
  },
  onSelectionStyle: (st) => showFormatState(st),
  fileURL: (id) => files.url(id),
  onTag: (tag) => showTag(tag),
  onNoteLink: (title) => openLinkedNote(title),
  onLinkQuery: (q, rect) => showLinkSuggestions(q, rect),
  checkedToBottom: () => localStorage.getItem('checkedToBottom') !== '0',
  onFile: (b, action) => openAttachment(b, action === 'save'),
  onImageView: (file) => openViewer(file),
});

var lastPointer = 'mouse', pickByButton = false;   // var: used by onPick above before this line runs
document.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; }, true);
// ---- #tags ----
// A tag is #word ending at a space or punctuation (so "#arm_freq=1" or "#https:" aren't tags). A line that
// starts with "#" counts only if the whole line is tags, so commented-out settings and code aren't picked up.
const TAG_RE = /(^|[^\w&#/])#([A-Za-z][\w-]{1,39})(?=$|[\s.,;!?)])/g;
const tagCache = new WeakMap();
function tagsOf(n) {
  if (n.data.locked) return new Set();
  const hit = tagCache.get(n.data);
  if (hit) return hit;
  const out = new Set();
  for (const line of `${n.data.title || ''}\n${n.data.text || ''}`.split('\n')) {
    const t = line.trim();
    if (t.startsWith('#') && !/^(#[A-Za-z][\w-]{1,39}[\s,]*)+$/.test(t)) continue;
    for (const m of line.matchAll(TAG_RE)) out.add(m[2].toLowerCase());
  }
  tagCache.set(n.data, out);
  return out;
}
function allTags() {
  const counts = new Map();
  for (const n of notes()) if (!n.deleted) for (const t of tagsOf(n)) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}
function showTag(tag) {
  closeEditor();
  state.view = `tag:${tag}`;
  state.picked.clear();
  renderSidebar(); renderList();
}

// ---- [[links to other notes]] ----
const plainTitle = (n) => n.data.locked ? (n.data.title || 'Locked note') : (n.data.title || (n.data.text || '').split('\n').find((l) => l.trim()) || '').trim().replace(/^([•◦▪☐☑]|\d+[.)])\s+/, '');
function findNoteByTitle(title) {
  const t = title.trim().toLowerCase();
  return notes().filter((n) => !n.deleted && plainTitle(n).toLowerCase() === t).sort((a, b) => b.updated_at - a.updated_at)[0] || null;
}
function openLinkedNote(title) {
  const n = findNoteByTitle(title);
  if (n) { openNote(n.id); return; }
  if (confirm(`There's no note called "${title}". Create it?`)) {
    newNote('text');
    $('#note-title').value = title;
    editor.queueSave(0);
  }
}
let linkQuery = null, linkSel = 0;
function showLinkSuggestions(q, rect) {
  const pop = $('#link-pop');
  if (q === null) { pop.classList.add('hidden'); linkQuery = null; return; }
  const ql = q.toLowerCase();
  const list = notes().filter((n) => !n.deleted && n.id !== state.openId && plainTitle(n))
    .map((n) => plainTitle(n)).filter((t, i, a) => a.indexOf(t) === i)
    .filter((t) => !ql || t.toLowerCase().includes(ql))
    .sort((a, b) => (a.toLowerCase().startsWith(ql) ? 0 : 1) - (b.toLowerCase().startsWith(ql) ? 0 : 1) || a.localeCompare(b))
    .slice(0, 8);
  if (q.trim() && !list.some((t) => t.toLowerCase() === ql)) list.push(`＋ New note: ${q.trim()}`);
  if (!list.length) { pop.classList.add('hidden'); linkQuery = null; return; }
  linkQuery = q;
  linkSel = 0;
  pop.textContent = '';
  const head = document.createElement('div');
  head.className = 'menu-title';
  head.textContent = 'Link to a note';
  pop.append(head);
  list.forEach((t, k) => {
    const b = document.createElement('button');
    b.textContent = t;
    b.dataset.title = t.replace(/^＋ New note: /, '');
    b.className = k === 0 ? 'on' : '';
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => pickLink(b.dataset.title));
    pop.append(b);
  });
  pop.classList.remove('hidden');
  const pr = pop.getBoundingClientRect();
  pop.style.left = `${Math.max(6, Math.min(rect.left, innerWidth - pr.width - 6))}px`;
  pop.style.top = `${rect.bottom + 6 + pr.height > innerHeight ? rect.top - pr.height - 6 : rect.bottom + 6}px`;
}
function pickLink(title) {
  const q = linkQuery;
  $('#link-pop').classList.add('hidden');
  linkQuery = null;
  if (q === null) return;
  body.completeLink(title, q.length);
}
$('#note-body').addEventListener('keydown', (e) => {
  if (linkQuery === null) return;
  const btns = [...$('#link-pop').querySelectorAll('button')];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); e.stopPropagation();
    linkSel = (linkSel + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
    btns.forEach((b, k) => b.classList.toggle('on', k === linkSel));
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault(); e.stopPropagation();
    pickLink(btns[linkSel].dataset.title);
  } else if (e.key === 'Escape') {
    e.preventDefault(); e.stopPropagation();
    $('#link-pop').classList.add('hidden'); linkQuery = null;
  }
}, true);
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#link-pop')) { $('#link-pop').classList.add('hidden'); linkQuery = null; } });
// Notes that link to the open note.
function renderBacklinks() {
  const box = $('#backlinks');
  const n = state.openId && getNote(state.openId);
  const title = n && plainTitle(n);
  box.textContent = '';
  if (!title) { box.classList.add('hidden'); return; }
  const needle = `[[${title.toLowerCase()}]]`;
  const from = notes().filter((x) => !x.deleted && x.id !== n.id && (x.data.text || '').toLowerCase().includes(needle));
  if (!from.length) { box.classList.add('hidden'); return; }
  box.append('Linked from: ');
  from.slice(0, 20).forEach((x, k) => {
    if (k) box.append(', ');
    const a = document.createElement('a');
    a.href = '#';
    a.textContent = plainTitle(x) || 'Untitled';
    a.addEventListener('click', (e) => { e.preventDefault(); openNote(x.id); });
    box.append(a);
  });
  box.classList.remove('hidden');
}

// ---- reminders ----
// A note can have one reminder: data.remind = { at: time }. The Android app shows a phone notification
// at that time (even when closed); in a browser the reminder pops up while the app is open.
function fmtWhen(at) {
  const d = new Date(at), now = new Date();
  const day = new Date(d); day.setHours(0, 0, 0, 0);
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const diff = Math.round((day - today) / 86400000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Tomorrow ${time}`;
  if (diff === -1) return `Yesterday ${time}`;
  if (diff > 1 && diff < 7) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) })} ${time}`;
}
const toLocalInput = (t) => { const d = new Date(t - new Date(t).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
function quickTime(q) {
  const d = new Date();
  if (q === 'hour') return Date.now() + 3600000;
  if (q === 'evening') { d.setHours(18, 0, 0, 0); if (d < new Date()) d.setDate(d.getDate() + 1); return +d; }
  if (q === 'tomorrow') { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return +d; }
  if (q === 'weekend') { const add = (6 - d.getDay() + 7) % 7 || 7; d.setDate(d.getDate() + add); d.setHours(9, 0, 0, 0); return +d; }
  d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); d.setHours(9, 0, 0, 0); return +d;    // next Monday
}
function openReminder() {
  const n = getNote(state.openId);
  if (!n) return;
  $('#note-menu').classList.add('hidden');
  const at = n.data.remind?.at;
  $('#remind-at').value = toLocalInput(at || quickTime('tomorrow'));
  $('#remind-clear').classList.toggle('hidden', !at);
  $('#remind-pop').classList.remove('hidden');
}
async function setReminder(at) {
  const n = getNote(state.openId);
  if (!n) return;
  n.data = { ...n.data, remind: at ? { at } : undefined };
  if (!at) delete n.data.remind;
  $('#remind-pop').classList.add('hidden');
  showRemindChip(n.data.remind);
  editor.queueSave(0);
  if (at) {
    toast(`⏰ ${fmtWhen(at)}`);
    if (!android && 'Notification' in window && Notification.permission === 'default') { try { await Notification.requestPermission(); } catch { /* ignore */ } }
  }
}
function showRemindChip(r) {
  let chip = $('#remind-chip');
  if (!chip) {
    chip = document.createElement('button');
    chip.id = 'remind-chip';
    chip.className = 'remind-chip';
    chip.title = 'Change or remove the reminder';
    chip.addEventListener('click', openReminder);
    $('#note-colors').append(chip);
  }
  chip.classList.toggle('hidden', !r?.at);
  if (r?.at) { chip.textContent = `⏰ ${fmtWhen(r.at)}`; chip.classList.toggle('overdue', r.at < Date.now()); }
}
$('#remind-note').addEventListener('click', openReminder);
document.querySelectorAll('#remind-pop [data-q]').forEach((b) => b.addEventListener('click', () => { $('#remind-at').value = toLocalInput(quickTime(b.dataset.q)); }));
$('#remind-save').addEventListener('click', () => {
  const t = new Date($('#remind-at').value).getTime();
  if (!Number.isFinite(t)) { toast('Pick a date and time'); return; }
  setReminder(t);
});
$('#remind-clear').addEventListener('click', () => setReminder(null));
$('#remind-cancel').addEventListener('click', () => $('#remind-pop').classList.add('hidden'));

// Due reminders while the app is open (the Android app uses phone notifications instead).
function checkReminders() {
  if (!state.token) return;
  const now = Date.now();
  for (const n of notes()) {
    const at = n.data.remind?.at;
    if (n.deleted || !at || at > now || at < now - 86400000) continue;
    const key = `fired:${n.id}:${at}`;
    if (localStorage.getItem(key)) continue;
    localStorage.setItem(key, '1');
    if (android) continue;
    const title = plainTitle(n) || 'Note';
    if ('Notification' in window && Notification.permission === 'granted') {
      navigator.serviceWorker?.ready.then((reg) => reg.showNotification(`⏰ ${title}`, { body: 'Reminder', tag: n.id, data: { id: n.id } }))
        .catch(() => { try { new Notification(`⏰ ${title}`, { body: 'Reminder' }); } catch { /* ignore */ } });
    }
    const banner = $('#remind-banner');
    banner.textContent = '';
    const msg = document.createElement('span');
    msg.textContent = `⏰ ${title}`;
    const open = document.createElement('button');
    open.textContent = 'Open';
    open.addEventListener('click', () => { banner.classList.add('hidden'); openNote(n.id); });
    const done = document.createElement('button');
    done.textContent = 'Done';
    done.addEventListener('click', async () => {
      banner.classList.add('hidden');
      const cur = getNote(n.id);
      const data = { ...cur.data }; delete data.remind;
      await save('note', n.id, data, cur.deleted);
      renderSidebar(); renderList();
    });
    banner.append(msg, open, done);
    banner.classList.remove('hidden');
  }
}
setInterval(checkReminders, 20000);
setTimeout(checkReminders, 3000);
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.type === 'open-note' && getNote(e.data.id)) openNote(e.data.id); });
// Hand the upcoming reminders to the Android app so it can notify even when closed.
// (Not when Pushover alerts are on and its own notifications were turned off.)
var remindTimer = null;   // var: renderList can run before this line
function pushRemindersSoon() {
  if (!android?.setReminders) return;
  clearTimeout(remindTimer);
  remindTimer = setTimeout(() => {
    const now = Date.now();
    const po = pushoverState();
    const list = po.configured && !po.appAlerts ? [] : notes().filter((n) => !n.deleted && n.data.remind?.at > now)
      .map((n) => ({ id: n.id, title: plainTitle(n) || 'Note', at: n.data.remind.at }));
    try { android.setReminders(JSON.stringify(list)); } catch { /* ignore */ }
  }, 1000);
}

// ---- Pushover alerts (sent by the server) ----
function pushoverState() {
  try { return JSON.parse(localStorage.getItem('pushover') || '{}'); } catch { return {}; }
}
function rememberPushover(cfg) {
  localStorage.setItem('pushover', JSON.stringify({ configured: cfg.configured, appAlerts: cfg.appAlerts }));
  pushRemindersSoon();
}
function showPushover(cfg) {
  $('#po-state').textContent = cfg.configured
    ? `On${cfg.fromEnv ? ' (keys set on the server)' : ''}: user key ${cfg.user}`
    : 'Off. Enter your keys to turn it on.';
  $('#po-state').classList.toggle('on', !!cfg.configured);
  $('#po-user').value = ''; $('#po-token').value = '';
  $('#po-user').placeholder = cfg.configured ? 'Saved (type to change)' : '30-character user key';
  $('#po-token').placeholder = cfg.configured ? 'Saved (type to change)' : '30-character API token';
  $('#po-user').disabled = $('#po-token').disabled = !!cfg.fromEnv;
  $('#po-important').checked = cfg.highForImportant !== false;
  $('#po-app').checked = cfg.appAlerts !== false;
  $('#po-app').closest('label').classList.toggle('hidden', !android);
  $('#po-remove').classList.toggle('hidden', !cfg.configured || !!cfg.fromEnv);
}
function poMsg(text, kind = '') { $('#po-msg').textContent = text; $('#po-msg').className = `po-msg ${kind}`; }
async function refreshPushover() {
  try { const cfg = await api('/api/pushover', undefined, 'GET'); rememberPushover(cfg); return cfg; } catch { return null; }
}
$('#pushover-open').addEventListener('click', async () => {
  if (drawerMode()) setDrawer(false);
  poMsg('');
  $('#pushover-pop').classList.remove('hidden');
  const cfg = await refreshPushover();
  if (cfg) showPushover(cfg); else { showPushover({}); poMsg('Connect to your Notes server to change this.', 'bad'); }
});
$('#po-cancel').addEventListener('click', () => $('#pushover-pop').classList.add('hidden'));
$('#po-save').addEventListener('click', async () => {
  const user = $('#po-user').value.trim(), token = $('#po-token').value.trim();
  if ((user || token) && !(user && token) && !pushoverState().configured) { poMsg('Enter both the user key and the API token.', 'bad'); return; }
  try {
    const cfg = await api('/api/pushover', { user, token, appAlerts: $('#po-app').checked, highForImportant: $('#po-important').checked }, 'PUT');
    rememberPushover(cfg); showPushover(cfg);
    poMsg(cfg.configured ? 'Saved. Reminders will now send Pushover alerts.' : 'Saved.', 'ok');
  } catch (e) { poMsg(e.message, 'bad'); }
});
$('#po-test').addEventListener('click', async () => {
  const user = $('#po-user').value.trim(), token = $('#po-token').value.trim();
  poMsg('Sending…');
  try {
    await api('/api/pushover/test', user && token ? { user, token } : {}, 'POST');
    poMsg('Sent. Check your phone.', 'ok');
  } catch (e) { poMsg(e.status === 404 ? 'Update your Notes server to use Pushover.' : e.message, 'bad'); }
});
$('#po-remove').addEventListener('click', async () => {
  try { const cfg = await api('/api/pushover', { remove: true }, 'PUT'); rememberPushover(cfg); showPushover(cfg); poMsg('Pushover alerts are off.', 'ok'); }
  catch (e) { poMsg(e.message, 'bad'); }
});

// ---- templates ----
const B = (s) => ({ t: 'p', s, r: [{ s, b: 1 }] });     // bold heading line
const L = (t, s = '') => ({ t, s });
function plannerHours() {
  const rows = [];
  for (let h = 7; h <= 20; h++) rows.push([`${h % 12 || 12}:00 ${h < 12 ? 'AM' : 'PM'}`, '']);
  return rows;
}
const today = () => new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const TEMPLATES = [
  { id: 'meeting', label: '👥 Meeting notes', make: () => ({ title: `Meeting – ${today()}`, blocks: [
    B('Attendees'), L('ul'), B('Agenda'), L('ol'), B('Notes'), L('p'), B('Action items'), L('todo')] }) },
  { id: 'maintenance', label: '🔧 Maintenance log', make: () => ({ title: 'Maintenance log', blocks: [
    B('Item / location'), L('p'),
    { t: 'table', kind: 'log', cols: ['Date', 'Work done', 'Parts / cost', 'Next due'], rows: [['', '', '', '']] }, L('p')] }) },
  { id: 'ruled', label: '📝 Ruled page (medium)', make: () => ({ title: '', blocks: [L('p')], bg: 'ruled' }) },
  { id: 'planner', label: '📅 Daily planner', make: () => ({ title: `Planner – ${today()}`, blocks: [
    B('Top priorities'), L('todo'), L('todo'), L('todo'),
    B('Schedule'), { t: 'table', kind: 'planner', cols: ['Time', 'Plan'], rows: plannerHours() },
    B('To do'), L('todo'), B('Notes'), L('p')] }) },
  { id: 'tracker', label: '⏱ Activity tracker', make: () => ({ title: 'Activity tracker', blocks: [
    { t: 'table', kind: 'tracker', cols: ['Date', 'Time', 'Note'], rows: [['', '', '']] }, L('p')] }) },
];
function newFromTemplate(id) {
  const t = TEMPLATES.find((x) => x.id === id);
  if (!t) return;
  const { title, blocks, bg } = t.make();
  newNote('text');
  const n = getNote(state.openId);
  n.data = { ...n.data, bg: bg || undefined };
  if (!bg) delete n.data.bg;
  $('#note-title').value = title;
  body.load(blocks.map((b) => ({ s: '', ...b })));
  applyPaper(n.data.bg);
  editor.queueSave(0);
}
$('#templates-btn').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, [...TEMPLATES.map((t) => [t.label, () => newFromTemplate(t.id)]),
    ['📥 Import a document (Word, text, PDF)', () => chooseFiles(DOC_ACCEPT, true, importDocuments)]]);
});
// Paper: dotted (default) or ruled lines that match the typed lines.
function applyPaper(bg) {
  $('#page').classList.toggle('bg-ruled', bg === 'ruled');
  $('#paper-ruled').textContent = bg === 'ruled' ? '📄 Dotted paper' : '📄 Ruled lines';
}
$('#paper-ruled').addEventListener('click', () => {
  $('#note-menu').classList.add('hidden');
  const n = getNote(state.openId);
  if (!n) return;
  const bg = n.data.bg === 'ruled' ? undefined : 'ruled';
  n.data = { ...n.data, bg };
  if (!bg) delete n.data.bg;
  applyPaper(bg);
  editor.queueSave(0);
});

// ---- text in pictures (read on the Android device with ML Kit; synced so every device can search it) ----
async function fileBase64(id) {
  const url = await files.url(id);
  if (!url) return null;
  const blob = await (await fetch(url)).blob();
  return { b64: await blobToBase64(blob), type: blob.type || 'image/jpeg' };
}
function androidCall(method, ...args) {
  const onStatus = typeof args[args.length - 1] === 'function' ? args.pop() : null;
  return new Promise((resolve) => {
    const id = `${method}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const expire = () => setTimeout(() => { androidHandlers.delete(id); resolve({ error: 'timed out' }); }, 180000);
    let t = expire();
    // Progress messages ({status}) keep a long job alive.
    androidHandlers.set(id, (r) => { clearTimeout(t); if (r.status) { t = expire(); onStatus?.(r.status); return; } androidHandlers.delete(id); resolve(r); });
    android[method](...args, id);
  });
}
async function readPictureText(fileId) {
  if (!android?.ocr) return null;
  const f = await fileBase64(fileId);
  if (!f) return null;
  const res = await androidCall('ocr', f.b64);
  if (res.error) return null;
  await save('imgtext', fileId, { text: res.text || '' });
  return res.text || '';
}
async function showPictureText(fileId) {
  const pop = $('#pictext-pop');
  pop.dataset.file = fileId;
  $('#pictext-text').value = imgText(fileId);
  const have = !!state.records.get(keyOf('imgtext', fileId));
  $('#pictext-status').textContent = have ? (imgText(fileId) ? '' : 'No text found in this picture.') : android?.ocr ? 'Reading the picture…' : 'Text in pictures is read by the Android app. Open this note there once, then it shows here too.';
  pop.classList.remove('hidden');
  if (!have && android?.ocr) {
    const text = await readPictureText(fileId);
    if (pop.dataset.file !== fileId) return;
    $('#pictext-text').value = text || '';
    $('#pictext-status').textContent = text ? '' : text === null ? 'Couldn\'t read this picture.' : 'No text found in this picture.';
  }
}
$('#pictext-copy').addEventListener('click', async () => { if (await writeClipboard($('#pictext-text').value)) toast('Copied'); });
$('#pictext-add').addEventListener('click', () => {
  const t = $('#pictext-text').value.trim();
  $('#pictext-pop').classList.add('hidden');
  if (!t) return;
  setMode('type');
  body.appendText(t);
  editor.queueSave(0);
});
$('#pictext-close').addEventListener('click', () => $('#pictext-pop').classList.add('hidden'));
// Background reading of pictures that haven't been read yet (Android app only).
function picturesNeedingText() {
  const ids = [];
  for (const n of notes()) {
    if (n.deleted) continue;
    for (const it of n.data.ink?.items || []) if (it.k === 'img' && it.file && !state.records.get(keyOf('imgtext', it.file))) ids.push(it.file);
    for (const b of n.data.blocks || []) if (b.t === 'img' && b.file && !state.records.get(keyOf('imgtext', b.file))) ids.push(b.file);
  }
  return [...new Set(ids)];
}
const picIndex = { running: false, failedUntil: 0 };
async function runPictureIndex() {
  if (!android?.ocr || picIndex.running || !state.token || Date.now() < picIndex.failedUntil) return;
  picIndex.running = true;
  try {
    for (const id of picturesNeedingText()) {
      const text = await readPictureText(id);
      if (text === null) { picIndex.failedUntil = Date.now() + 10 * 60 * 1000; break; }
    }
  } finally { picIndex.running = false; }
}

// ---- document scanning (Android app: Google's document scanner finds the edges and cleans up the page) ----
async function addPagePictures(blobs, lock = true) {
  if (!state.openId || !blobs.length) return;
  setMode('write');
  // Start below everything that's already on the page.
  const s = ink.scale();
  const textBottom = ($('#note-body').offsetHeight) / s;
  const lowest = Math.max(textBottom, canvasItems.lowestPoint(), ...ink.strokes.map((st) => { let m = 0; for (let i = 1; i < st.p.length; i += 3) m = Math.max(m, st.p[i]); return m; }));
  let y = Math.ceil(lowest + 20);
  for (const blob of blobs) {
    const id = uuid();
    const { blob: b, w, h } = await prepareImage(blob);
    await files.put(id, b);
    const height = Math.round(1000 * (h / w));
    canvasItems.addImage(id, 1000, height, 0, y, lock);
    y += height + 24;
  }
  ink.growIfNeeded(y);
  ink.resize();
  setTool('pen');
  editor.queueSave(0);
  scheduleInkIndex(15000);
}
let scanPages = [];
async function scanDocument() {
  if (!android?.scanDocument || !state.openId) return;
  scanPages = [];
  const res = await androidCall('scanDocument');
  if (res.error) { if (res.error !== 'cancelled') toast(`Couldn't scan: ${res.error}`); return; }
  await addPagePictures(scanPages.map((p) => base64ToFile(p.data, 'scan.jpg', p.type || 'image/jpeg')), false);
  scanPages = [];
  toast(`Added ${res.pages || 0} scanned page${res.pages === 1 ? '' : 's'}`);
  setTimeout(runPictureIndex, 1500);
}
// Scanned pages arrive one at a time before the final answer.
window.androidScanPage = (type, data) => { scanPages.push({ type, data }); };

// ---- PDF: each page becomes a locked picture on the page that you can write on ----
function pickPdf() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf,.pdf';
  input.onchange = () => { if (input.files[0]) importPdf(input.files[0]); };
  input.click();
}
async function importPdf(file) {
  if (!state.openId) return;
  const busy = $('#busy');
  busy.textContent = 'Opening PDF…';
  busy.classList.remove('hidden');
  try {
    const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
    const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const count = Math.min(doc.numPages, 60);
    const blobs = [];
    for (let p = 1; p <= count; p++) {
      busy.textContent = `Reading PDF page ${p} of ${count}…`;
      const page = await doc.getPage(p);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1600 / base.width });
      const c = document.createElement('canvas');
      c.width = Math.round(viewport.width); c.height = Math.round(viewport.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      blobs.push(await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85)));
    }
    busy.textContent = 'Adding pages…';
    await addPagePictures(blobs, true);
    toast(doc.numPages > count ? `Added the first ${count} of ${doc.numPages} pages` : `Added ${count} page${count === 1 ? '' : 's'} – write on them in Write mode`);
    setTimeout(runPictureIndex, 1500);
  } catch (err) {
    alert(`Couldn't open that PDF: ${err.message || err}`);
  } finally {
    busy.classList.add('hidden');
  }
}

// ---- voice memos ----
const rec = { mr: null, chunks: [], start: 0, timer: null, cancelled: false, stream: null };
function recMime() {
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']) if (window.MediaRecorder?.isTypeSupported?.(t)) return t;
  return '';
}
async function startRecording() {
  if (rec.mr || !state.openId) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { alert('Voice recording isn\'t supported here.'); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (err) { alert(`Couldn't use the microphone: ${err.message || err.name}`); return; }
  const mime = recMime();
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  Object.assign(rec, { mr, stream, chunks: [], start: Date.now(), cancelled: false });
  mr.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
  mr.onstop = async () => {
    clearInterval(rec.timer);
    rec.stream.getTracks().forEach((t) => t.stop());
    $('#rec-bar').classList.add('hidden');
    const dur = (Date.now() - rec.start) / 1000;
    const chunks = rec.chunks, cancelled = rec.cancelled;
    rec.mr = null; rec.chunks = [];
    if (cancelled || !chunks.length) return;
    const type = (mr.mimeType || 'audio/webm').split(';')[0];
    const blob = new Blob(chunks, { type });
    const id = uuid();
    await files.put(id, blob);
    setMode('type');
    body.insertObject({ t: 'audio', file: id, dur });
    editor.queueSave(0);
    if (canTranscribe()) transcribeMemo(id, state.openId);
  };
  mr.start(1000);
  $('#rec-time').textContent = '0:00';
  $('#rec-bar').classList.remove('hidden');
  rec.timer = setInterval(() => {
    const s = Math.round((Date.now() - rec.start) / 1000);
    $('#rec-time').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    if (s >= 30 * 60) rec.mr?.stop();      // 30-minute limit
  }, 500);
}
// ---- voice memo → text (Android app: the phone's own speech recognition) ----
const transcribing = new Set();
const canTranscribe = () => !!android?.transcribe;
function setTranscribeButtons(file, label, disabled) {
  for (const b of document.querySelectorAll('.audio-tr')) if (b.dataset.file === file) { b.textContent = label; b.disabled = disabled; }
}
async function transcribeMemo(file, noteId = state.openId) {
  if (!canTranscribe() || transcribing.has(file)) return;
  transcribing.add(file);
  setTranscribeButtons(file, '⏳ Working…', true);
  toast('Turning the recording into text…');
  let res;
  try {
    const url = await files.url(file);
    if (!url) throw new Error(await whyNotHere(file));
    const blob = await (await fetch(url)).blob();
    const ext = /mp4|m4a|aac/.test(blob.type) ? 'm4a' : /ogg/.test(blob.type) ? 'ogg' : /mpeg/.test(blob.type) ? 'mp3' : /wav/.test(blob.type) ? 'wav' : 'webm';
    await pushFileToApp(blob, `memo.${ext}`);
    res = await androidCall('transcribe', (st) => { if (st === 'download') toast('Getting the speech model for this phone… (one time)'); });
  } catch (e) { res = { error: e.message || String(e) }; }
  transcribing.delete(file);
  setTranscribeButtons(file, '📝 Text', false);
  const text = (res.text || '').trim();
  if (!text) { toast(res.error ? `Couldn't turn it into text: ${res.error}` : 'No speech was heard in that recording.'); return; }
  if (state.openId === noteId) {
    body.addTextAfterFile(file, text);
    editor.queueSave(0);
  } else {
    // The note was closed meanwhile: add the text to the saved note.
    const rec = getNote(noteId);
    if (!rec) return;
    const blocks = BodyEditor.blocksForNote(rec.data);
    let at = blocks.findIndex((b) => b.file === file);
    at = at < 0 ? blocks.length : at + 1;
    blocks.splice(at, 0, ...text.split('\n').map((t) => ({ t: 'p', s: t, d: false, i: 0, r: null })));
    await save('note', noteId, { ...rec.data, blocks, text: BodyEditor.textFromBlocks(blocks) });
    renderList();
  }
  toast('Added the text below the recording');
}

// A new note that starts recording straight away (phone).
function newVoiceNote() {
  newNote('text');
  const when = new Date().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  $('#note-title').value = `Voice note ${when}`;
  editor.queueSave(0);
  setTimeout(startRecording, 150);
}
$('#voice-fab')?.addEventListener('click', newVoiceNote);
if (canTranscribe()) $('#voice-fab')?.classList.remove('hidden');

$('#voice-btn').addEventListener('pointerdown', (e) => e.preventDefault());
$('#voice-btn').addEventListener('click', startRecording);
$('#rec-stop').addEventListener('click', () => rec.mr?.stop());
$('#rec-cancel').addEventListener('click', () => { rec.cancelled = true; rec.mr?.stop(); });

// ---- attached files ----
const MAX_ATTACH = 50 * 1024 * 1024;
// Types that are safe to open in a browser tab; everything else is saved/downloaded.
const VIEWABLE = /^(application\/pdf|image\/(png|jpeg|gif|webp)|audio\/|video\/|text\/plain$)/;
async function attachFiles(list) {
  const picked = [...list];
  const tooBig = picked.filter((f) => f.size > MAX_ATTACH);
  if (tooBig.length) alert(`These are over 50 MB and weren't attached:\n${tooBig.map((f) => f.name).join('\n')}`);
  const blocks = [];
  for (const f of picked.filter((x) => x.size <= MAX_ATTACH)) {
    const id = uuid();
    const type = fileType({ name: f.name, type: f.type });
    await files.put(id, new Blob([f], { type }));
    blocks.push({ t: 'file', file: id, name: f.name || 'file', size: f.size, type });
  }
  if (!blocks.length) return;
  setMode('type');
  body.insertObject(blocks);
  editor.queueSave(0);
}
function chooseFiles(accept, multiple, then) {
  const input = document.createElement('input');
  input.type = 'file';
  if (accept) input.accept = accept;
  input.multiple = multiple;
  input.onchange = () => { if (input.files.length) then(input.files); };
  input.click();
}
$('#attach-btn').addEventListener('pointerdown', (e) => e.preventDefault());
$('#attach-btn').addEventListener('click', () => chooseFiles('', true, attachFiles));
// The file's type, worked out from its name when the device didn't say (common on phones).
const EXT_TYPES = {
  pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', rtf: 'application/rtf',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', xml: 'text/xml',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', aac: 'audio/aac',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  zip: 'application/zip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', apk: 'application/vnd.android.package-archive',
};
function fileType(b) {
  const t = (b.type || '').toLowerCase();
  if (t && t !== 'application/octet-stream') return t;
  return EXT_TYPES[(b.name || '').split('.').pop().toLowerCase()] || 'application/octet-stream';
}
async function whyNotHere(id) {
  const rec = await idb.get('files', id);
  if (rec?.failed === 413) return 'This file was too big for the server when it was attached, so it never uploaded.';
  if (rec?.failed) return 'The server didn\'t accept this file when it was attached (it may have been running an older version). Attach it again.';
  if (!navigator.onLine) return 'This file isn\'t on this device yet. Try again when you\'re online.';
  if (files.lastStatus === 404) return 'This file hasn\'t reached the server yet. Open this note on the device where you attached it (while online) so it can finish uploading.';
  return 'Couldn\'t get this file from the server. Try again in a moment.';
}
// Hand a file to the Android app in pieces (big files don't fit through in one go).
async function sendFileToApp(blob, name, type, open) {
  if (!android.fileBegin) {        // older app: one piece
    const b64 = await blobToBase64(blob);
    if (open && android.openFile) android.openFile(name, type, b64);
    else { android.saveFile(name, type, b64); if (open) toast('Saved to Downloads. Update the app (⟳ Check for app update) to open files directly.'); }
    return;
  }
  await pushFileToApp(blob, name);
  android.fileFinish(type, !!open);
}
// Hand a file to the Android app in pieces (big files don't fit through the bridge in one go).
async function pushFileToApp(blob, name) {
  android.fileBegin(name);
  const CHUNK = 768 * 1024;         // multiple of 3, so each piece is whole base64
  for (let i = 0; i < blob.size; i += CHUNK) android.fileAppend(await blobToBase64(blob.slice(i, i + CHUNK)));
}
async function openAttachment(b, save) {
  const type = fileType(b);
  const touch = matchMedia('(pointer: coarse)').matches;
  // On a laptop/desktop, viewable files open in a new tab — opened right away so it isn't blocked as a pop-up.
  const tab = !android && !touch && !save && VIEWABLE.test(type) ? window.open('', '_blank') : null;
  const url = await files.url(b.file);
  if (!url) { tab?.close(); alert(await whyNotHere(b.file)); return; }
  const blob = new Blob([await (await fetch(url)).blob()], { type });
  if (android) { await sendFileToApp(blob, b.name, type, !save); return; }
  const u = URL.createObjectURL(blob);
  if (tab) tab.location = u;
  else {
    // Phones' browsers can't show these inside the app, so they download it (Android then offers "Open").
    const a = document.createElement('a');
    a.href = u; a.download = b.name; document.body.append(a); a.click(); a.remove();
    if (touch && !save) toast('Downloading… tap the download notification to open it');
  }
  setTimeout(() => URL.revokeObjectURL(u), 120000);
}

// ---- import a document (Word, text, PDF) as a new note ----
const DOC_ACCEPT = '.docx,.txt,.md,.text,.pdf,application/pdf,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) { resolve(); return; }
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(`couldn't load ${src}`));
    document.head.append(s);
  });
}
function runsFromNode(node, style = {}, out = []) {
  for (const c of node.childNodes) {
    if (c.nodeType === 3) {
      const s = c.data.replace(/\s+/g, ' ');
      if (s) out.push({ s, ...style });
    } else if (c.nodeType === 1) {
      const tag = c.tagName.toLowerCase();
      if (['ul', 'ol', 'table', 'img'].includes(tag)) continue;
      if (tag === 'br') { out.push({ s: '\n' }); continue; }
      const st = { ...style };
      if (tag === 'strong' || tag === 'b') st.b = 1;
      if (tag === 'em' || tag === 'i') st.i = 1;
      if (tag === 'u') st.u = 1;
      if (tag === 's' || tag === 'del' || tag === 'strike') st.x = 1;
      runsFromNode(c, st, out);
      if (tag === 'a' && /^https?:/.test(c.getAttribute('href') || '') && !c.textContent.includes(c.getAttribute('href'))) out.push({ s: ` (${c.getAttribute('href')})` });
    }
  }
  return out;
}
// Lines of runs -> paragraph blocks (a <br> starts a new line).
function paraBlocks(runs, t = 'p', i = 0, extra = {}) {
  const lines = [[]];
  for (const r of runs) {
    if (r.s === '\n') { lines.push([]); continue; }
    lines[lines.length - 1].push(r);
  }
  return lines.map((rs) => {
    if (rs.length) { rs[0] = { ...rs[0], s: rs[0].s.replace(/^\s+/, '') }; const z = rs.length - 1; rs[z] = { ...rs[z], s: rs[z].s.replace(/\s+$/, '') }; }
    const kept = rs.filter((r) => r.s);
    return { t, i, s: kept.map((r) => r.s).join(''), r: kept, ...extra };
  });
}
async function dataUrlToFileId(src) {
  const blob = await (await fetch(src)).blob();
  const { blob: b, w } = await prepareImage(blob);
  const id = uuid();
  await files.put(id, b);
  return { id, z: w < 260 ? 's' : w < 600 ? 'm' : 'l' };   // keep small pictures small
}
async function htmlToBlocks(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = [];
  async function images(el) {
    for (const img of el.querySelectorAll('img')) {
      const src = img.getAttribute('src') || '';
      if (src.startsWith('data:image/')) { try { const { id, z } = await dataUrlToFileId(src); out.push({ t: 'img', file: id, z }); } catch { /* skip */ } }
    }
  }
  async function list(el, depth) {
    const t = el.tagName.toLowerCase() === 'ol' ? 'ol' : 'ul';
    for (const li of el.children) {
      if (li.tagName.toLowerCase() !== 'li') continue;
      out.push(...paraBlocks(runsFromNode(li), t, Math.min(depth, 4)).slice(0, 1));
      for (const sub of li.querySelectorAll(':scope > ul, :scope > ol')) await list(sub, depth + 1);
      await images(li);
    }
  }
  for (const el of doc.body.children) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'ul' || tag === 'ol') { await list(el, 0); continue; }
    if (tag === 'table') {
      const rows = [...el.querySelectorAll('tr')].map((tr) => [...tr.children].map((td) => td.textContent.replace(/\s+/g, ' ').trim()));
      if (rows.length) {
        const n = Math.min(8, Math.max(...rows.map((r) => r.length)));
        const pad = (r) => Array.from({ length: n }, (_, k) => r[k] || '');
        out.push({ t: 'table', cols: pad(rows[0]), rows: rows.length > 1 ? rows.slice(1).map(pad) : [pad([])] });
      }
      continue;
    }
    const runs = runsFromNode(el, /^h[1-6]$/.test(tag) ? { b: 1 } : {});
    if (runs.length) out.push(...paraBlocks(runs));
    else if (!el.querySelector('img')) out.push({ t: 'p', s: '' });
    await images(el);
  }
  // no more than one blank line in a row
  return out.filter((b, k) => !(b.t === 'p' && !b.s && k && out[k - 1].t === 'p' && !out[k - 1].s));
}
async function pdfToBlocks(file, busy) {
  const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const paras = [];
  let chars = 0;
  for (let p = 1; p <= Math.min(doc.numPages, 300); p++) {
    busy(`Reading page ${p} of ${doc.numPages}…`);
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    // Group the text pieces into lines, then lines into paragraphs by the gaps between them.
    const lines = [];
    let cur = null;
    for (const it of tc.items) {
      if (!('str' in it)) continue;
      const y = it.transform[5], h = Math.abs(it.transform[3]) || it.height || 10;
      if (!cur || Math.abs(cur.y - y) > h * 0.5) { cur = { y, h, s: '' }; lines.push(cur); }
      cur.s += it.str;
      if (it.hasEOL) cur = null;
    }
    let prev = null, para = '';
    const flush = () => { if (para.trim()) { paras.push(para.trim()); chars += para.length; } para = ''; };
    for (const ln of lines) {
      const s = ln.s.replace(/\s+/g, ' ').trim();
      if (!s) { flush(); prev = ln; continue; }
      const gap = prev ? prev.y - ln.y : 0;
      const bullet = /^([•●▪◦\-–*]|\d+[.)])\s/.test(s);
      if (prev && (gap > ln.h * 1.75 || gap < 0 || bullet)) flush();
      para = para ? (para.endsWith('-') ? para.slice(0, -1) + s : `${para} ${s}`) : s;
      prev = ln;
    }
    flush();
    paras.push('');
  }
  while (paras.length && paras[paras.length - 1] === '') paras.pop();
  return { blocks: BodyEditor.blocksFromText(paras.join('\n').replace(/\n{3,}/g, '\n\n')), chars, pages: doc.numPages };
}
async function importDocuments(list) {
  const busyEl = $('#busy');
  const busy = (msg) => { busyEl.textContent = msg; busyEl.classList.remove('hidden'); };
  const folder = state.records.get(keyOf('folder', state.view)) ? state.view : null;
  let lastId = null;
  try {
    for (const f of [...list]) {
      const name = f.name || 'Document';
      const title = name.replace(/\.[^.]+$/, '');
      const ext = (name.match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
      busy(`Importing ${name}…`);
      let blocks = [], attachOriginal = false, scanned = false;
      if (ext === 'docx' || /wordprocessingml/.test(f.type)) {
        await loadScript('/vendor/mammoth/mammoth.browser.min.js');
        const res = await window.mammoth.convertToHtml({ arrayBuffer: await f.arrayBuffer() }, {
          convertImage: window.mammoth.images.imgElement((img) => img.read('base64').then((b64) => ({ src: `data:${img.contentType};base64,${b64}` }))),
        });
        blocks = await htmlToBlocks(res.value);
        attachOriginal = true;
      } else if (ext === 'pdf' || f.type === 'application/pdf') {
        const r = await pdfToBlocks(f, busy);
        blocks = r.blocks;
        attachOriginal = true;
        scanned = r.chars < r.pages * 40;     // hardly any text: a scan, so use the page pictures instead
      } else if (ext === 'doc') {
        alert(`"${name}" is an old Word format (.doc). Open it in Word and save it as .docx, then import that.`);
        continue;
      } else {
        const text = (await f.text()).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
        blocks = BodyEditor.blocksFromText(text);
      }
      // A new note with the document's content (and the original file attached at the end).
      newNote('text');
      lastId = state.openId;
      $('#note-title').value = title.slice(0, 200);
      if (folder) $('#note-folder').value = folder;
      if (attachOriginal && f.size <= MAX_ATTACH) {
        const id = uuid();
        await files.put(id, new Blob([f], { type: f.type || 'application/octet-stream' }));
        blocks.push({ t: 'p', s: '' }, { t: 'file', file: id, name, size: f.size, type: f.type || 'application/octet-stream' });
      }
      body.load((scanned ? blocks.filter((b) => b.t === 'file') : blocks).map((b) => ({ s: '', ...b })));
      await editor.queueSave(0);
      if (scanned) { busy('This PDF is scanned pages; adding them as pictures…'); await importPdf(f); }
    }
    if (lastId) toast('Imported');
  } catch (err) {
    alert(`Couldn't import that document: ${err.message || err}`);
  } finally {
    busyEl.classList.add('hidden');
  }
}
$('#import-doc-btn').addEventListener('click', () => chooseFiles(DOC_ACCEPT, true, importDocuments));

// ---- full-screen picture viewer: pinch / double-tap / scroll-wheel to zoom, drag to move,
// swipe (or ‹ ›) for the other pictures in the note, swipe down or Back to close ----
const viewer = { list: [], i: 0, s: 1, x: 0, y: 0, pointers: new Map(), start: null, lastTap: 0 };
function notePictures() {
  const d = editor.collect();
  const fromText = (d.blocks || []).filter((b) => b.t === 'img' && b.file).map((b) => b.file);
  const fromPage = (d.ink?.items || []).filter((it) => it.k === 'img' && it.file).sort((a, b) => a.y - b.y || a.x - b.x).map((it) => it.file);
  return [...new Set([...fromText, ...fromPage])];
}
async function openViewer(fileId) {
  if (!fileId) return;
  viewer.list = state.openId ? notePictures() : [fileId];
  if (!viewer.list.includes(fileId)) viewer.list = [fileId];
  viewer.i = viewer.list.indexOf(fileId);
  $('#viewer').classList.remove('hidden');
  document.body.classList.add('viewing');
  history.pushState({ ...(history.state || {}), viewer: 1 }, '');
  await showViewerPicture();
}
async function showViewerPicture() {
  const id = viewer.list[viewer.i];
  const img = $('#viewer-img');
  img.removeAttribute('src');
  setViewerTransform(1, 0, 0);
  const url = await files.url(id);
  if (url) img.src = url;
  const n = viewer.list.length;
  $('#viewer-count').textContent = n > 1 ? `${viewer.i + 1} of ${n}` : '';
  $('#viewer-prev').classList.toggle('hidden', viewer.i === 0);
  $('#viewer-next').classList.toggle('hidden', viewer.i >= n - 1);
  $('#viewer-text').classList.toggle('hidden', !imgText(id) && !android?.ocr);
}
function setViewerTransform(s, x, y) {
  const img = $('#viewer-img');
  // keep the zoomed picture covering the screen (it can't be dragged off into empty space)
  if (s <= 1) { s = 1; x = 0; y = 0; }
  else {
    const w = img.offsetWidth, h = img.offsetHeight, W = innerWidth, H = innerHeight;
    const mx = Math.max(0, (w * s - W) / 2) + 30, my = Math.max(0, (h * s - H) / 2) + 30;
    x = Math.max(-mx, Math.min(x, mx));
    y = Math.max(-my, Math.min(y, my));
  }
  Object.assign(viewer, { s, x, y });
  img.style.transformOrigin = 'center center';
  img.style.transform = `translate(${x}px, ${y}px) scale(${s})`;
  $('#viewer').classList.toggle('zoomed', s > 1);
}
function zoomAt(newS, cx, cy) {
  const img = $('#viewer-img');
  const r = img.getBoundingClientRect();
  const ox = r.left + r.width / 2, oy = r.top + r.height / 2;   // current centre of the picture on screen
  newS = Math.max(1, Math.min(newS, 8));
  const f = newS / viewer.s;
  setViewerTransform(newS, viewer.x + (cx - ox) * (1 - f), viewer.y + (cy - oy) * (1 - f));
}
function stepViewer(d) {
  const j = viewer.i + d;
  if (j < 0 || j >= viewer.list.length) return;
  viewer.i = j;
  showViewerPicture();
}
function closeViewer(fromPopstate = false) {
  if ($('#viewer').classList.contains('hidden')) return;
  $('#viewer').classList.add('hidden');
  document.body.classList.remove('viewing');
  if (!fromPopstate && history.state?.viewer) { viewer.popping = true; history.back(); }
}
window.addEventListener('popstate', () => { if (!history.state?.viewer) closeViewer(true); });
$('#viewer-close').addEventListener('click', () => closeViewer());
$('#viewer-prev').addEventListener('click', () => stepViewer(-1));
$('#viewer-next').addEventListener('click', () => stepViewer(1));
$('#viewer-text').addEventListener('click', () => showPictureText(viewer.list[viewer.i]));
$('#viewer-save').addEventListener('click', async () => {
  const id = viewer.list[viewer.i];
  const url = await files.url(id);
  if (!url) return;
  const blob = await (await fetch(url)).blob();
  const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
  const name = `picture-${new Date().toISOString().slice(0, 10)}.${ext}`;
  if (android) { android.saveFile(name, blob.type || 'image/jpeg', await blobToBase64(blob)); return; }
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.append(a); a.click(); a.remove();
});
const stage = $('#viewer-stage');
stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  viewer.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const pts = [...viewer.pointers.values()];
  if (pts.length === 1) viewer.start = { x: e.clientX, y: e.clientY, vx: viewer.x, vy: viewer.y, t: Date.now() };
  if (pts.length === 2) {
    const [a, b] = pts;
    viewer.start = { pinch: Math.hypot(a.x - b.x, a.y - b.y), s: viewer.s, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
  }
});
stage.addEventListener('pointermove', (e) => {
  if (!viewer.pointers.has(e.pointerId) || !viewer.start) return;
  viewer.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  const pts = [...viewer.pointers.values()];
  if (pts.length === 2 && viewer.start.pinch) {
    const [a, b] = pts;
    zoomAt(viewer.start.s * (Math.hypot(a.x - b.x, a.y - b.y) / viewer.start.pinch), (a.x + b.x) / 2, (a.y + b.y) / 2);
  } else if (pts.length === 1 && !viewer.start.pinch) {
    const dx = e.clientX - viewer.start.x, dy = e.clientY - viewer.start.y;
    if (viewer.s > 1) setViewerTransform(viewer.s, viewer.start.vx + dx, viewer.start.vy + dy);
    else $('#viewer-img').style.transform = `translate(${Math.abs(dx) > Math.abs(dy) ? dx : 0}px, ${Math.abs(dy) > Math.abs(dx) && dy > 0 ? dy : 0}px)`;
  }
});
function viewerUp(e) {
  if (!viewer.pointers.has(e.pointerId)) return;
  viewer.pointers.delete(e.pointerId);
  const st = viewer.start;
  if (viewer.pointers.size) { const p = [...viewer.pointers.values()][0]; viewer.start = { x: p.x, y: p.y, vx: viewer.x, vy: viewer.y, t: Date.now() }; return; }
  viewer.start = null;
  if (!st || st.pinch) return;
  const dx = e.clientX - st.x, dy = e.clientY - st.y;
  const moved = Math.hypot(dx, dy) > 10;
  if (!moved) {      // tap: a quick second tap zooms in (or back out)
    const now = Date.now();
    if (now - viewer.lastTap < 300) { viewer.lastTap = 0; if (viewer.s > 1) setViewerTransform(1, 0, 0); else zoomAt(2.5, e.clientX, e.clientY); }
    else viewer.lastTap = now;
    return;
  }
  if (viewer.s > 1) return;
  if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 60) stepViewer(dx < 0 ? 1 : -1);
  else if (dy > 110) { closeViewer(); return; }
  setViewerTransform(1, 0, 0);
}
stage.addEventListener('pointerup', viewerUp);
stage.addEventListener('pointercancel', viewerUp);
stage.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(viewer.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY); }, { passive: false });
document.addEventListener('keydown', (e) => {
  if ($('#viewer').classList.contains('hidden')) return;
  if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closeViewer(); }
  else if (e.key === 'ArrowRight') stepViewer(1);
  else if (e.key === 'ArrowLeft') stepViewer(-1);
}, true);

// ---- short screens (phone held sideways): hide the header and tools while reading ----
const shortScreen = matchMedia('(max-height: 520px)');
let lastScrollTop = 0;
$('#editor-scroll').addEventListener('scroll', () => {
  const top = $('#editor-scroll').scrollTop;
  const d = top - lastScrollTop;
  lastScrollTop = top;
  if (!shortScreen.matches) { $('#editor').classList.remove('chrome-hidden'); return; }
  if (top < 40 || d < -8) $('#editor').classList.remove('chrome-hidden');
  else if (d > 8 && top > 80) { $('#editor').classList.add('chrome-hidden'); $('#editor').classList.remove('show-colors'); }
}, { passive: true });
shortScreen.addEventListener('change', () => $('#editor').classList.remove('chrome-hidden', 'show-colors'));
$('#show-colors').addEventListener('click', () => {
  $('#note-menu').classList.add('hidden');
  $('#editor').classList.toggle('show-colors');
});

// ---- locked notes ----
// A locked note shows only its title until it's unlocked: with the phone's fingerprint / PIN in the
// Android app, Windows Hello (or the device's own lock) in a browser where available, or the notes password.
// It locks again when you leave it, or when the app has been in the background for a minute.
// (This keeps the note private on screen; it isn't encrypted on the server.)
const unlocked = new Set();
let unlockResolve = null;
async function deviceUnlockAvailable() {
  if (android?.authenticate) return true;
  try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); } catch { return false; }
}
// Browser: the device's own lock (Windows Hello fingerprint / PIN, Touch ID…) through a passkey made for this.
async function webDeviceUnlock() {
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const stored = localStorage.getItem('lockKey');
  if (stored) {
    await navigator.credentials.get({ publicKey: { challenge: rand(32), allowCredentials: [{ type: 'public-key', id: unb64(stored) }], userVerification: 'required', timeout: 60000 } });
    return true;
  }
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: rand(32), rp: { name: 'Notes' }, user: { id: rand(16), name: 'notes-lock', displayName: 'Notes lock' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' }, timeout: 60000,
  } });
  localStorage.setItem('lockKey', b64(cred.rawId));
  return true;
}
async function tryDeviceUnlock(title) {
  if (android?.authenticate) {
    const r = await androidCall('authenticate', `Unlock "${title}"`);
    if (r.ok) return 'ok';
    return r.error === 'cancelled' ? 'cancelled' : r.error === 'no-lock' ? 'no-lock' : 'failed';
  }
  try { await webDeviceUnlock(); return 'ok'; } catch (err) { return err?.name === 'NotAllowedError' ? 'cancelled' : 'failed'; }
}
// Ask to unlock; resolves true when unlocked.
async function unlockNote(n) {
  const title = n.data.title || 'Locked note';
  const device = await deviceUnlockAvailable();
  if (device) {
    const r = await tryDeviceUnlock(title);
    if (r === 'ok') return true;
    if (r === 'cancelled') { showUnlockDialog(title, true, 'Unlock with your fingerprint / PIN, or type your notes password.'); }
    else showUnlockDialog(title, r !== 'no-lock', r === 'no-lock' ? 'This phone has no screen lock set up, so use your notes password.' : 'Fingerprint / PIN didn\'t work here. Type your notes password instead.');
  } else showUnlockDialog(title, false, 'Type your notes password to unlock.');
  return new Promise((resolve) => { unlockResolve = resolve; });
}
function showUnlockDialog(title, deviceButton, msg) {
  $('#unlock-title').textContent = title;
  $('#unlock-status').textContent = msg;
  $('#unlock-password').value = '';
  $('#unlock-device').classList.toggle('hidden', !deviceButton);
  $('#unlock-pop').classList.remove('hidden');
  if (!matchMedia('(pointer: coarse)').matches || !deviceButton) setTimeout(() => $('#unlock-password').focus(), 50);
}
function finishUnlock(ok) {
  $('#unlock-pop').classList.add('hidden');
  const r = unlockResolve;
  unlockResolve = null;
  r?.(ok);
}
$('#unlock-cancel').addEventListener('click', () => finishUnlock(false));
$('#unlock-device').addEventListener('click', async () => {
  const r = await tryDeviceUnlock($('#unlock-title').textContent);
  if (r === 'ok') finishUnlock(true);
  else if (r !== 'cancelled') $('#unlock-status').textContent = 'That didn\'t work. Type your notes password instead.';
});
$('#unlock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const password = $('#unlock-password').value;
  if (!password) return;
  try {
    const res = await fetch('/api/verify-password', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify({ password }) });
    if (res.ok) { finishUnlock(true); return; }
    $('#unlock-status').textContent = res.status === 429 ? 'Too many wrong tries. Wait 15 minutes.' : res.status === 401 && (await res.json().catch(() => ({}))).error === 'Wrong password' ? 'Wrong password.' : 'Couldn\'t check the password (are you online?).';
  } catch { $('#unlock-status').textContent = 'Couldn\'t check the password (are you online?).'; }
  $('#unlock-password').select();
});
// ⋯ → Lock note / Remove lock
function showLockButton(locked) { $('#lock-note').textContent = locked ? '🔓 Remove lock' : '🔒 Lock note'; }
$('#lock-note').addEventListener('click', async () => {
  $('#note-menu').classList.add('hidden');
  const n = getNote(state.openId);
  if (!n) return;
  if (!n.data.locked) {
    // make sure it can be unlocked again on this device before locking (sets up Windows Hello etc. the first time)
    if (!android && await deviceUnlockAvailable() && !localStorage.getItem('lockKey')) {
      const r = await tryDeviceUnlock(n.data.title || 'this note');
      if (r !== 'ok') toast('Fingerprint / PIN not set up here — the notes password will unlock it');
    }
    n.data = { ...n.data, locked: true };
    unlocked.add(n.id);
    toast('🔒 Locked — it locks when you leave the note');
  } else {
    const data = { ...n.data }; delete data.locked;
    n.data = data;
    toast('Lock removed');
  }
  showLockButton(!!n.data.locked);
  editor.queueSave(0);
});
// Back in the app after a minute away: close an open locked note (it needs unlocking again).
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (Date.now() - hiddenAt < 60000) return;
  unlocked.clear();
  const n = state.openId && getNote(state.openId);
  if (n?.data.locked) { closeEditor(); history.state?.note && history.back(); }
});

// Setting: move checked items to the bottom of their checklist.
$('#checked-bottom').checked = localStorage.getItem('checkedToBottom') !== '0';
$('#checked-bottom').addEventListener('change', (e) => localStorage.setItem('checkedToBottom', e.target.checked ? '1' : '0'));

// Pictures in the text
async function addTextImage([file]) {
  if (!file || !state.openId) return;
  try {
    const { blob } = await readImage(file);
    const id = uuid();
    await files.put(id, blob);
    body.insertImage(id);
  } catch (err) { alert(`Couldn't add that picture: ${err.message || err}`); }
}

// ---- formatting bar ----
const TEXT_COLORS = [null, '#d32f2f', '#e67700', '#2e7d32', '#1e5bd8', '#8e24aa', '#6d4c41', '#757575', '#ffffff'];
const HIGHLIGHTS = [null, '#fff176', '#b9f6a8', '#a8dcff', '#ffc1d3', '#ffd8a8'];
let lastColor = '#d32f2f';
let lastHighlight = '#fff176';

function showFormatState(st) {
  document.querySelectorAll('.format-tools [data-fmt]').forEach((b) => b.classList.toggle('active', !!st[b.dataset.fmt]));
  $('#fmt-font').value = st.f || '';
  $('#fmt-color-bar').style.background = st.c || '#1f1f1f';
}
function keepFocus(el) { el.addEventListener('pointerdown', (e) => e.preventDefault()); }

document.querySelectorAll('.format-tools [data-fmt]').forEach((b) => {
  keepFocus(b);
  b.addEventListener('click', () => body.format(b.dataset.fmt, 1));
});
$('#fmt-font').addEventListener('change', (e) => body.format('f', e.target.value || null));

function openPalette(anchor, colors, onPick) {
  const pop = $('#fmt-pop');
  if (!pop.classList.contains('hidden') && pop.dataset.for === anchor.id) { pop.classList.add('hidden'); return; }
  pop.textContent = '';
  pop.dataset.for = anchor.id;
  for (const c of colors) {
    const b = document.createElement('button');
    if (c) { b.style.background = c; if (c === '#ffffff') { b.className = 'white'; b.title = 'White'; } }
    else { b.className = 'none'; b.title = anchor.id === 'fmt-hl' ? 'No highlight' : 'Default color'; }
    keepFocus(b);
    b.addEventListener('click', () => { pop.classList.add('hidden'); onPick(c); });
    pop.append(b);
  }
  const host = $('#editor-scroll').getBoundingClientRect();
  const r = anchor.getBoundingClientRect();
  pop.style.left = `${Math.max(0, Math.min(r.left - host.left, host.width - 250))}px`;
  pop.style.top = `${r.bottom - host.top + $('#editor-scroll').scrollTop + 4}px`;
  pop.classList.remove('hidden');
}
keepFocus($('#fmt-color'));
keepFocus($('#fmt-hl'));
$('#fmt-color').addEventListener('click', () => openPalette($('#fmt-color'), TEXT_COLORS, (c) => { if (c) lastColor = c; body.format('c', c); }));
$('#fmt-hl').addEventListener('click', () => openPalette($('#fmt-hl'), HIGHLIGHTS, (c) => {
  if (c) { lastHighlight = c; $('#fmt-hl-bar').style.background = c; }
  body.format('h', c);
}));
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#fmt-pop, #fmt-color, #fmt-hl')) $('#fmt-pop').classList.add('hidden');
});

const editor = {
  saveTimer: null,
  dirty: false,
  busy() {
    return this.dirty || ink.current || ink.erasing || canvasItems.busy() ||
      body.focused() || document.activeElement === $('#note-title');
  },
  load(id) {
    const n = getNote(id);
    if (!n) return;
    const d = n.data;
    $('#note-title').value = d.title || '';
    body.load(BodyEditor.blocksForNote(d));
    $('#note-folder').value = d.folder && state.records.get(keyOf('folder', d.folder)) ? d.folder : '';
    showPinButton(!!d.pinned);
    showImportant(!!d.important);
    $('#editor').style.setProperty('--c', noteColor(d.color));
    document.querySelectorAll('#note-colors .swatch').forEach((s) => s.classList.toggle('active', s.dataset.color === (d.color || 'yellow')));
    ink.load(d.ink);
    $('#editor').classList.remove('chrome-hidden', 'show-colors');
    showRemindChip(d.remind);
    showLockButton(!!d.locked);
    applyPaper(d.bg);
    renderBacklinks();
    setMode(!(d.text || '').trim() && ((d.ink?.strokes?.length || 0) + (d.ink?.items?.length || 0)) ? 'write' : 'type');
    if (!d.page) migrateToPage(id);
    if (isPopout) document.title = d.title || 'Note';
  },
  collect() {
    const n = getNote(state.openId);
    const blocks = body.blocks();
    return {
      ...n.data,
      title: $('#note-title').value,
      blocks,
      text: BodyEditor.textFromBlocks(blocks),
      folder: $('#note-folder').value || null,
      ink: ink.data(),
    };
  },
  queueSave(delay = 700) {
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), delay);
  },
  async flush() {
    clearTimeout(this.saveTimer);
    if (!this.dirty || !state.openId) return;
    this.dirty = false;
    const id = state.openId;
    const data = this.collect();
    if (state.draft && state.draft.id === id) state.draft = null; // first edit makes it real
    await save('note', id, data, false);
    if (isPopout) document.title = data.title || 'Note';
    renderSidebar();
    renderList();
  },
};
ink.onChange = () => editor.queueSave(600);

// List type drop-down. pointerdown + preventDefault keeps the keyboard open on phones.
$('#list-menu-btn').addEventListener('pointerdown', (e) => e.preventDefault());
$('#list-menu-btn').addEventListener('click', () => {
  const pop = $('#list-pop');
  if (!pop.classList.contains('hidden')) { pop.classList.add('hidden'); return; }
  const cur = body.currentType ? body.currentType() : null;
  pop.querySelectorAll('[data-line]').forEach((b) => b.classList.toggle('on', b.dataset.line === cur));
  pop.classList.remove('hidden');
  const r = $('#list-menu-btn').getBoundingClientRect(), pr = pop.getBoundingClientRect();
  pop.style.left = `${Math.max(6, Math.min(r.left, innerWidth - pr.width - 6))}px`;
  pop.style.top = `${r.bottom + 4}px`;
});
document.querySelectorAll('#list-pop [data-line]').forEach((b) => {
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    $('#list-pop').classList.add('hidden');
    const cur = body.currentType ? body.currentType() : null;
    if (b.dataset.line === 'p') { if (cur && cur !== 'p') body.setType(cur); }   // choosing the current type again turns it off
    else if (b.dataset.line !== cur) body.setType(b.dataset.line);
  });
});
$('#list-pop [data-insert="hr"]').addEventListener('pointerdown', (e) => e.preventDefault());
$('#list-pop [data-insert="hr"]').addEventListener('click', () => {
  $('#list-pop').classList.add('hidden');
  setMode('type');
  body.insertObject({ t: 'hr' });
  editor.queueSave(0);
});
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#list-pop, #list-menu-btn')) $('#list-pop').classList.add('hidden');
});
for (const [sel, fn] of [['#line-indent', () => body.indent()], ['#line-outdent', () => body.outdent()]]) {
  $(sel).addEventListener('pointerdown', (e) => e.preventDefault());
  $(sel).addEventListener('click', fn);
}
for (const [sel, fn] of [['#text-undo', () => body.undo()], ['#text-redo', () => body.redo()]]) {
  $(sel).addEventListener('pointerdown', (e) => e.preventDefault());
  $(sel).addEventListener('click', fn);
}
$('#clear-done').addEventListener('pointerdown', (e) => e.preventDefault());
$('#clear-done').addEventListener('click', () => body.clearDone());
$('#note-title').addEventListener('input', () => editor.queueSave());
// Picking "+ New folder…" asks for a name, makes the folder and files the note in it.
let noteFolderBefore = '';
$('#note-folder').addEventListener('focus', () => { noteFolderBefore = $('#note-folder').value; });
$('#note-folder').addEventListener('pointerdown', () => { noteFolderBefore = $('#note-folder').value; });
$('#note-folder').addEventListener('change', async () => {
  const sel = $('#note-folder');
  if (sel.value !== NEW_FOLDER) { noteFolderBefore = sel.value; editor.queueSave(0); return; }
  const name = (prompt('New folder name') || '').trim();
  if (!name) { sel.value = noteFolderBefore; return; }
  const existing = folders().find((f) => f.data.name.trim().toLowerCase() === name.toLowerCase());
  const id = existing ? existing.id : uuid();
  if (!existing) await save('folder', id, { name });
  renderSidebar();
  sel.value = id;
  noteFolderBefore = id;
  editor.queueSave(0);
});
$('#note-pin').addEventListener('click', () => {
  const n = getNote(state.openId);
  n.data = { ...n.data, pinned: !n.data.pinned };
  showPinButton(n.data.pinned);
  editor.queueSave(0);
});
// The pin button says what tapping it will do: "Pin" when the note isn't pinned, "Unpin" (crossed-out pin) when it is.
const PIN_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l-1 6 4 4v2h-5v6l-1 1-1-1v-6H6v-2l4-4z" fill="currentColor"/></svg>';
const UNPIN_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l-1 6 4 4v2h-5v6l-1 1-1-1v-6H6v-2l4-4z" fill="currentColor" opacity=".55"/><path d="M4 4l16 16" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
function showPinButton(pinned) {
  const b = $('#note-pin');
  b.classList.toggle('on', pinned);
  b.innerHTML = pinned ? UNPIN_ICON : PIN_ICON;
  b.title = pinned ? 'Unpin this note' : 'Pin this note to the top';
  b.setAttribute('aria-pressed', String(pinned));
}
(function buildNoteColors() {
  const wrap = $('#note-colors');
  Object.entries(NOTE_COLORS).forEach(([name, hex]) => {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.dataset.color = name;
    b.style.setProperty('--sw-light', hex);
    b.style.setProperty('--sw-dark', NOTE_COLORS_STRONG[name]);
    b.title = name;
    b.addEventListener('click', () => {
      const n = getNote(state.openId);
      n.data = { ...n.data, color: name };
      $('#editor').style.setProperty('--c', noteColor(name));
      wrap.querySelectorAll('.swatch').forEach((s) => s.classList.toggle('active', s === b));
      editor.queueSave(0);
    });
    wrap.append(b);
  });
})();

$('#note-delete').addEventListener('click', async () => {
  const id = state.openId;
  if (!id) return;
  if (state.draft && state.draft.id === id) { closeEditor(); return; }
  await editor.flush();
  const n = getNote(id);
  await save('note', id, n.data, true);
  if (isPopout) { window.close(); return; }
  closeEditor();
  renderSidebar(); renderList();
});

$('#note-popout').addEventListener('click', async () => {
  const id = state.openId;
  await editor.flush();
  if (state.draft && state.draft.id === id) { await save('note', id, editor.collect()); state.draft = null; }
  window.open(`/?popout=1&note=${encodeURIComponent(id)}`, `note-${id}`, 'width=440,height=600');
  closeEditor();
});

$('#back').addEventListener('click', () => leaveNote(false));
window.addEventListener('popstate', () => {
  // Back while the picture viewer is open (or the viewer closing itself) only closes the viewer.
  if (document.body.classList.contains('viewing') || viewer.popping) { viewer.popping = false; return; }
  if (state.openId && !history.state?.note) leaveNote(true);
});

// Leaving a note with nothing in it (no title, text, handwriting, pictures or files) asks whether to
// save or delete it.
function noteIsEmpty() {
  if (!state.openId) return false;
  const d = editor.collect();
  return !(d.title || '').trim() && !(d.text || '').trim() && !(d.ink?.strokes?.length) && !(d.ink?.items?.length);
}
let emptyLeave = null;   // { fromPopstate }
function leaveNote(fromPopstate) {
  if (state.openId && !isPopout && noteIsEmpty()) {
    emptyLeave = { fromPopstate };
    $('#empty-pop').classList.remove('hidden');
    return;
  }
  finishLeaving(fromPopstate);
}
function finishLeaving(fromPopstate) {
  if (fromPopstate) { closeEditor(true); return; }
  if (history.state?.note) { closeEditor(); history.back(); }    // (the note is already closed when popstate arrives)
  else closeEditor();
}
async function answerEmpty(choice) {
  const leave = emptyLeave;
  emptyLeave = null;
  $('#empty-pop').classList.add('hidden');
  if (!leave) return;
  const id = state.openId;
  if (choice === 'edit') {
    if (leave.fromPopstate) history.pushState({ note: id }, '');    // back was already used; stay on the note
    return;
  }
  if (choice === 'delete') {
    if (state.draft && state.draft.id === id) state.draft = null;       // never saved: just drop it
    else { await editor.flush(); const n = getNote(id); if (n) await save('note', id, n.data, true); }
  } else if (state.draft && state.draft.id === id) {
    await save('note', id, editor.collect());
    state.draft = null;
  }
  finishLeaving(leave.fromPopstate);
  renderSidebar(); renderList();
  if (choice === 'delete') toast('Empty note deleted');
}
$('#empty-delete').addEventListener('click', () => answerEmpty('delete'));
$('#empty-save').addEventListener('click', () => answerEmpty('save'));
$('#empty-keep-editing').addEventListener('click', () => answerEmpty('edit'));

function openNote(id, opts = {}) {
  const n = getNote(id);
  if (n?.data.locked && !unlocked.has(id)) {
    unlockNote(n).then((ok) => { if (ok) { unlocked.add(id); openNoteNow(id, opts); } });
    return;
  }
  openNoteNow(id, opts);
}
// When each note was last opened, kept as a small synced record (the note itself isn't changed, so its
// "edited" date stays the same).
function lastSeen(id) { const r = state.records.get(keyOf('seen', id)); return r && !r.deleted ? r.data.at || 0 : 0; }
function markSeen(id) {
  if (!id || Date.now() - lastSeen(id) < 60000) return;      // at most once a minute per note
  save('seen', id, { at: Date.now() }).then(() => { if (state.sort === 'viewed') renderList(); }).catch(() => {});
}
function openNoteNow(id, { pushHistory = true, focus } = {}) {
  markSeen(id);
  if (state.openId && state.openId !== id) editor.flush();
  state.openId = id;
  $('#editor').classList.remove('hidden');
  editor.load(id);
  if (pushHistory && !isPopout && !history.state?.note) history.pushState({ note: id }, '');
  else if (pushHistory && !isPopout) history.replaceState({ note: id }, '');
  renderList();
  if (focus === 'text') body.focusEnd();
}

function closeEditor(fromPopstate = false) {
  editor.flush();
  if (state.openId) unlocked.delete(state.openId);     // leaving a locked note locks it again
  if (state.draft && state.draft.id === state.openId) state.draft = null;
  state.openId = null;
  $('#editor').classList.add('hidden');
  if (!fromPopstate && history.state?.note) history.replaceState(null, '');
  renderList();
}

function newNote(mode = 'text') {
  const folder = !['all', 'inbox', 'trash'].includes(state.view) ? state.view : null;
  const id = uuid();
  state.draft = {
    key: keyOf('note', id), kind: 'note', id, updated_at: Date.now(), deleted: false,
    data: { title: '', text: '', folder, color: 'yellow', pinned: false, ink: { h: DEFAULT_INK_H, strokes: [] }, created: Date.now(), page: 1 },
  };
  openNote(id, { focus: mode === 'text' && !ink.penSeen ? 'text' : null });
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && state.openId && document.activeElement?.tagName !== 'INPUT' && !body.focused()) {
    e.preventDefault(); ink.undoLast();
  }
  if (e.key === 'Escape' && state.openId && !isPopout && !e.defaultPrevented && $('#ctx-menu').classList.contains('hidden')) {
    if (!$('#empty-pop').classList.contains('hidden')) answerEmpty('edit');
    else leaveNote(false);
  }
});

// ---------------------------------------------------------------- device name (shown in version history)
function deviceLabel() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return /Mobile/i.test(ua) ? 'Android phone' : 'Android tablet';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Linux/i.test(ua)) return 'Linux PC';
  return 'Browser';
}

// ---------------------------------------------------------------- note menu: history, print
$('#note-more').addEventListener('click', (e) => { e.stopPropagation(); $('#note-menu').classList.toggle('hidden'); });
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('#note-menu, #note-more')) $('#note-menu').classList.add('hidden'); });

const REASONS = {
  'other-device': 'Before an edit from another device',
  periodic: 'Earlier copy',
  'before-delete': 'Before it was deleted',
  'before-restore': 'Before an older version was restored',
  conflict: 'An edit that arrived late and was replaced by a newer one',
};
function whenText(t) {
  const d = new Date(t);
  return d.toLocaleString([], { month: 'short', day: 'numeric', year: d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined, hour: 'numeric', minute: '2-digit' });
}
async function apiGet(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` }, cache: 'no-store' });
  if (!res.ok) throw Object.assign(new Error(res.status === 401 ? 'Not signed in' : `Server error (${res.status})`), { status: res.status });
  return res.json();
}
$('#open-history').addEventListener('click', async () => {
  $('#note-menu').classList.add('hidden');
  const id = state.openId;
  if (!id) return;
  await editor.flush();
  await sync();
  const list = $('#history-list');
  list.textContent = 'Loading…';
  $('#history').classList.remove('hidden');
  try {
    const { current, versions } = await apiGet(`/api/versions?id=${encodeURIComponent(id)}`);
    list.textContent = '';
    const card = (v, isCurrent) => {
      const el = document.createElement('div');
      el.className = `hv${isCurrent ? ' current' : ''}`;
      const top = document.createElement('div'); top.className = 'hv-top';
      const when = document.createElement('span'); when.className = 'hv-when'; when.textContent = isCurrent ? `Current — ${whenText(v.updated_at)}` : whenText(v.updated_at);
      const why = document.createElement('span'); why.className = `hv-why${v.reason === 'conflict' ? ' conflict' : ''}`;
      why.textContent = [isCurrent ? '' : (REASONS[v.reason] || ''), v.device ? `from ${v.device}` : ''].filter(Boolean).join(' · ');
      top.append(when, why);
      const txt = document.createElement('div'); txt.className = 'hv-text';
      txt.textContent = [v.title, (v.text || '').replace(/^\[image\]$/gm, '🖼')].filter(Boolean).join('\n') || '(no text)';
      if (v.ink) txt.textContent += `\n✏️ drawing / ${v.ink} item(s)`;
      el.append(top, txt);
      if (!isCurrent) {
        const b = document.createElement('button');
        b.textContent = 'Restore this version';
        b.addEventListener('click', () => restoreVersion(v.vid));
        el.append(b);
      }
      list.append(el);
    };
    if (current) card(current, true);
    versions.forEach((v) => card(v, false));
    if (!versions.length) { const p = document.createElement('p'); p.className = 'history-help'; p.textContent = 'No earlier versions yet. They appear as the note is edited over time or on other devices.'; list.append(p); }
  } catch (err) {
    list.textContent = err.status ? err.message : 'Version history needs a connection to the server.';
  }
});
$('#history-close').addEventListener('click', () => $('#history').classList.add('hidden'));
async function restoreVersion(vid) {
  if (!confirm('Replace the current note with this version? The current note will be kept in the history.')) return;
  try {
    const v = await apiGet(`/api/versions/${vid}`);
    await save('note', v.id, v.data, false, { restore: true });
    await sync();
    $('#history').classList.add('hidden');
    editor.load(v.id);
    renderSidebar(); renderList();
  } catch (err) { alert(`Couldn't restore: ${err.message}`); }
}

// Keep on top: Chrome/Edge can show one small window that stays above all other windows.
if (!('documentPictureInPicture' in window)) $('#pip-note').classList.add('hidden');
$('#pip-note').addEventListener('click', async () => {
  $('#note-menu').classList.add('hidden');
  const id = state.openId;
  if (!id) return;
  await editor.flush();
  if (state.draft && state.draft.id === id) { await save('note', id, editor.collect()); state.draft = null; }
  try {
    const pip = await documentPictureInPicture.requestWindow({ width: 400, height: 520 });
    pip.document.title = getNote(id)?.data.title || 'Note';
    pip.document.body.style.cssText = 'margin:0;height:100vh;overflow:hidden';
    const frame = pip.document.createElement('iframe');
    frame.src = `/?popout=1&note=${encodeURIComponent(id)}`;
    frame.style.cssText = 'border:0;width:100%;height:100%;display:block';
    pip.document.body.append(frame);
    closeEditor();
  } catch (err) {
    alert(`Couldn't open an always-on-top window: ${err.message}`);
  }
});

// Print / Save as PDF: hide empty drawing space, trim the drawing to what's on it.
$('#print-note').addEventListener('click', () => {
  $('#note-menu').classList.add('hidden');
  if (!android) { window.print(); return; }
  // The app prints through Android's print service (printer or Save as PDF).
  window.dispatchEvent(new Event('beforeprint'));
  window.androidPrintDone = () => { window.androidPrintDone = null; window.dispatchEvent(new Event('afterprint')); };
  setTimeout(() => android.print($('#note-title').value || 'Note'), 200);
});
let printedDark = false;
window.addEventListener('beforeprint', () => {
  if (!state.openId) return;
  printedDark = isDark();
  if (printedDark) { document.documentElement.classList.remove('dark'); editor.load(state.openId); }
  const wrap = $('#ink-wrap'), page = $('#page');
  const used = Math.max(ink.strokes.reduce((m, st) => { for (let i = 1; i < st.p.length; i += 3) m = Math.max(m, st.p[i]); return m; }, 0), canvasItems.lowestPoint());
  // Print the page at a fixed size, trimmed to what's on it.
  printK = 1.4;
  layoutPage();
  const h = Math.max(used ? (used + 30) * ink.scale() : 0, $('#note-body').offsetHeight + 10);
  page.style.height = `${h}px`; page.style.minHeight = `${h}px`; page.style.overflow = 'hidden';
  if (!used) { wrap.classList.add('print-empty'); return; }
  // Browsers print canvases on a solid white background, which would hide photos underneath,
  // so print a transparent snapshot of the ink instead.
  const snap = document.createElement('img');
  snap.id = 'ink-print';
  snap.src = ink.canvas.toDataURL('image/png');
  snap.style.cssText = `position:absolute;left:0;top:0;width:${ink.canvas.clientWidth}px;height:${ink.canvas.clientHeight}px;z-index:2;pointer-events:none`;
  wrap.append(snap);
});
window.addEventListener('afterprint', () => {
  const wrap = $('#ink-wrap');
  wrap.classList.remove('print-empty');
  const page = $('#page');
  page.style.height = ''; page.style.overflow = '';
  printK = null;
  $('#ink-print')?.remove();
  if (printedDark) { document.documentElement.classList.add('dark'); printedDark = false; if (state.openId) editor.load(state.openId); return; }
  if (state.openId) layoutPage();
});

// ---------------------------------------------------------------- export / import
$('#export-btn').addEventListener('click', async () => {
  const withImages = confirm('Include images in the export file?\n\nOK = include images (bigger file)\nCancel = text and drawings only');
  try {
    await sync();
    const res = await fetch(`/api/export${withImages ? '?images=1' : ''}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!res.ok) throw new Error(`server error ${res.status}`);
    const blob = await res.blob();
    const name = `notes-export-${new Date().toISOString().slice(0, 10)}.json`;
    if (android) { android.saveFile(name, 'application/json', await blobToBase64(blob)); return; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `notes-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (err) { alert(`Export needs a connection to the server (${err.message}).`); }
});
$('#import-btn').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      const doc = JSON.parse(await file.text());
      if (doc.app !== 'notes' || !Array.isArray(doc.records)) throw new Error('this isn\'t a notes export file');
      const result = await importRecords(doc);
      alert(`Imported ${result.added} note(s) and ${result.folders} folder(s).${result.skipped ? ` ${result.skipped} were already up to date.` : ''}${result.images ? ` ${result.images} image(s).` : ''}`);
    } catch (err) { alert(`Couldn't import: ${err.message}`); }
  };
  input.click();
});
// Records keep their original dates; ones already here and newer are left alone.
async function importRecords(doc) {
  const r = { added: 0, folders: 0, skipped: 0, images: 0 };
  for (const f of doc.files || []) {
    if (!f.id || !f.data || await idb.get('files', f.id)) continue;
    const bin = Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0));
    await files.put(f.id, new Blob([bin], { type: f.type || 'image/jpeg' }));
    r.images++;
  }
  // Folders with the same name as one you already have are merged into it.
  const byName = new Map(folders().map((f) => [f.data.name.trim().toLowerCase(), f.id]));
  const remap = new Map();
  for (const x of doc.records) {
    if (x.kind !== 'folder' || !x.data?.name) continue;
    const existing = byName.get(x.data.name.trim().toLowerCase());
    if (existing && existing !== x.id) remap.set(x.id, existing);
  }
  const recs = [];
  for (const x0 of doc.records) {
    if (x0.kind === 'folder' && remap.has(x0.id)) continue;
    const x = x0.kind === 'note' && remap.has(x0.data?.folder) ? { ...x0, data: { ...x0.data, folder: remap.get(x0.data.folder) } } : x0;
    if (!['note', 'folder'].includes(x.kind) || typeof x.id !== 'string' || !x.data || x.data.purged) continue;
    const key = keyOf(x.kind, x.id);
    const local = state.records.get(key);
    if (local && local.updated_at >= x.updated_at) { r.skipped++; continue; }
    const rec = { key, kind: x.kind, id: x.id, data: x.data, updated_at: Number(x.updated_at) || Date.now(), deleted: !!x.deleted };
    state.records.set(key, rec);
    recs.push(rec);
    if (x.kind === 'note') r.added++; else r.folders++;
  }
  await idb.tx(['records', 'outbox'], 'readwrite', ([rs, o]) => { recs.forEach((rec) => { rs.put(rec); o.put(rec); }); });
  renderSidebar(); renderList();
  await sync();
  return r;
}

// Remove cached images on this device that no note uses any more (once a day).
async function pruneLocalFiles() {
  const last = await meta.get('lastPrune', 0);
  if (Date.now() - last < 24 * 60 * 60 * 1000) return;
  const used = new Set();
  for (const rec of state.records.values()) {
    for (const it of rec.data?.ink?.items || []) if (it.file) used.add(it.file);
    for (const b of rec.data?.blocks || []) if (b.file) used.add(b.file);
  }
  const all = await idb.all('files');
  for (const f of all) if (!f.pending && !used.has(f.id)) await idb.del('files', f.id);
  await meta.set('lastPrune', Date.now());
}

// ---------------------------------------------------------------- appearance (light / dark)
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  const t = localStorage.getItem('theme') || 'auto';
  const dark = t === 'dark' || (t === 'auto' && darkQuery.matches);
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? '#24231f' : '#f5c84c';
  if (android) setTimeout(() => android.setBars(dark ? '#24231f' : '#f5f3ee', dark), 0);
  $('#theme').value = t;
  renderList();
  if (state.openId) { editor.load(state.openId); }
}
$('#theme').addEventListener('change', (e) => { localStorage.setItem('theme', e.target.value); applyTheme(); bc?.postMessage({ type: 'theme' }); });
darkQuery.addEventListener('change', applyTheme);
bc?.addEventListener('message', (e) => { if (e.data?.type === 'theme') applyTheme(); });

// ---------------------------------------------------------------- startup
function renderAll() { renderSidebar(); renderList(); renderSyncStatus(); }

async function init() {
  if (isPopout) document.body.classList.add('popout');
  await idb.open();
  for (const r of await idb.all('records')) state.records.set(r.key, r);
  state.token = await meta.get('token');
  state.pending = (await idb.all('outbox')).length;

  const savedTool = localStorage.getItem('inkTool');
  if (savedTool) document.querySelector(`.ink-tools [data-tool="${savedTool}"]`)?.click();

  $('#theme').value = localStorage.getItem('theme') || 'auto';
  if (!state.token) { showLogin(); return; }
  showApp();
  renderAll();

  if (isPopout && params.get('note')) openNote(params.get('note'), { pushHistory: false });
  else if (params.has('new')) { history.replaceState(null, '', '/'); newNote(params.get('new')); }
  else if (params.has('open') && getNote(params.get('open'))) { history.replaceState(null, '', '/'); openNote(params.get('open')); }
  // A note made elsewhere (e.g. saved by the Chrome extension) may only arrive with this first sync.
  const openLater = params.has('open') && !getNote(params.get('open')) ? params.get('open') : null;
  if (openLater) history.replaceState(null, '', '/');

  if (android) window.androidOpen();
  sync().then(() => {
    refreshPushover();
    if (openLater && !state.openId && getNote(openLater)) openNote(openLater);
    return pruneLocalFiles();
  }).catch(() => {});
  checkForUpdate();
  setInterval(() => { sync(); checkForUpdate(); }, SYNC_INTERVAL);
}

// Tell the user when the server is running a newer version than this window.
async function checkForUpdate() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    const { version } = await res.json();
    if (version && version !== APP_VERSION) $('#update-banner').classList.remove('hidden');
  } catch { /* offline */ }
}
$('#update-reload').addEventListener('click', async () => {
  await editor.flush();
  const reg = await navigator.serviceWorker?.getRegistration();
  await reg?.update().catch(() => {});
  location.reload();
});

bc?.addEventListener('message', (e) => { if (e.data?.type === 'changed') reloadKeys(e.data.keys); });
window.addEventListener('online', () => { state.online = true; sync(); });
window.addEventListener('offline', () => { state.online = false; renderSyncStatus(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') editor.flush();
  else sync();
});
window.addEventListener('pagehide', () => editor.flush());

// ---------------------------------------------------------------- Android app extras
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
function base64ToFile(b64, name, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], name || 'picture', { type: type || 'image/jpeg' });
}
if (android) {
  document.documentElement.classList.add('in-app');
  $('#version').textContent = `Version ${APP_VERSION} · App ${android.appVersion()}`;
  $('#app-server').addEventListener('click', () => android.settings());
  $('#app-update').addEventListener('click', () => android.checkUpdate());
  setTimeout(() => { const d = document.documentElement.classList.contains('dark'); android.setBars(d ? '#24231f' : '#f5f3ee', d); }, 0);
}

// Recent notes for the home screen widget.
var recentTimer = null;  // var: renderList can run before this line
function pushRecentSoon() {
  clearTimeout(recentTimer);
  recentTimer = setTimeout(() => {
    const hidden = hiddenFolderIds();
    const list = notes().filter((n) => !n.deleted && !hidden.has(n.data.folder))
      .sort((a, b) => (Number(!!b.data.pinned) - Number(!!a.data.pinned)) || (b.updated_at - a.updated_at))
      .slice(0, 5)
      .map((n) => {
        const lines = n.data.locked ? [] : (n.data.text || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const title = (n.data.title || '').trim() || lines.shift() || ((n.data.ink?.strokes?.length) ? 'Handwritten note' : 'Untitled');
        return { id: n.id, title: title.slice(0, 60), snip: (lines[0] || '').slice(0, 80) };
      });
    try { android.updateRecent(JSON.stringify(list)); } catch { /* ignore */ }
  }, 800);
}

// Widget buttons, the Quick Settings tile and sharing from other apps.
window.androidOpen = () => {
  if (!android || !state.token) return;
  let a = null;
  try { a = JSON.parse(android.takeAction() || 'null'); } catch { /* ignore */ }
  if (!a) return;
  if (a.kind === 'new') newNote('text');
  else if (a.kind === 'write') { newNote('draw'); setMode('write'); }
  else if (a.kind === 'open' && a.id && getNote(a.id)) openNote(a.id);
  else if (a.kind === 'home' && state.openId) closeEditor();
  else if (a.kind === 'share') openShared();
};
async function openShared() {
  let s = null;
  try { s = JSON.parse(android.takeShared() || 'null'); } catch { /* ignore */ }
  if (!s) return;
  // A shared document (Word, text file) becomes a note; a shared PDF can be either.
  if (s.doc) { await importDocuments([base64ToFile(s.doc, s.docName || 'document', s.docType || '')]); return; }
  if (s.pdf) {
    const f = base64ToFile(s.pdf, s.pdfName || 'shared.pdf', 'application/pdf');
    showMenu(innerWidth / 2 - 130, innerHeight / 3, [
      ['📄 Make a note from the PDF\'s text', () => importDocuments([f])],
      ['✍️ Write on the PDF pages', () => { newNote('text'); importPdf(f); }],
    ]);
    return;
  }
  // A shared web link (Chrome → Share → Notes): save it as a web clip.
  const link = !s.images?.length && sharedLink(s.text);
  if (link) {
    showMenu(innerWidth / 2 - 140, innerHeight / 3, [
      ['🔗 Save the link', () => clipLink(link, s, 'link')],
      ['📄 Save the link and the page\'s text', () => clipLink(link, s, 'page')],
      ['📝 Plain note with the link', () => plainShared(s)],
    ]);
    return;
  }
  await plainShared(s);
}

// The shared text is just a web address (maybe with the page title in front of it, as some apps send).
function sharedLink(text) {
  const t = String(text || '').trim();
  const m = /(https?:\/\/[^\s<>"]+)$/.exec(t);
  if (!m) return null;
  const before = t.slice(0, m.index).trim();
  if (before.length > 300 || /https?:\/\//.test(before)) return null;
  return m[1];
}

async function clipLink(url, s, mode) {
  const folder = !['all', 'inbox', 'trash'].includes(state.view) ? state.view : null;
  toast(mode === 'page' ? 'Getting the page…' : 'Saving the link…');
  let res;
  try {
    res = await api('/api/clip', {
      url, mode, fetch: true, folder, title: (s.title || '').trim(),
      savedOn: new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }),
    });
  } catch (e) {
    // Offline or the server couldn't help: keep the link anyway.
    toast(e.status === 401 ? 'Not signed in, so saved the link only.' : 'Couldn\'t reach your Notes server, so saved the link only.');
    await plainShared(s);
    return;
  }
  const id = uuid();
  await save('note', id, { ...res.data, created: Date.now() });
  renderAll();
  openNote(id);
  if (res.warning) toast(res.warning);
}

async function plainShared(s) {
  newNote('text');
  if (s.title) { $('#note-title').value = s.title.slice(0, 200); }
  if (s.text) body.appendText(s.text);
  editor.queueSave(0);
  if (s.images?.length) {
    setMode('write');
    await new Promise((r) => setTimeout(r, 100));
    await addCanvasImages(s.images.map((im) => base64ToFile(im.data, im.name, im.type)));
  }
}

// Android back button: close whatever is open, one step at a time.
window.androidBack = () => {
  const open = (sel) => { const el = $(sel); return el && !el.classList.contains('hidden'); };
  if (open('#unlock-pop')) { finishUnlock(false); return true; }
  if (open('#pictext-pop')) { $('#pictext-pop').classList.add('hidden'); return true; }
  if (open('#viewer')) { closeViewer(); return true; }
  if (open('#empty-pop')) { answerEmpty('edit'); return true; }
  if (open('#convert-pop')) { closeConvert(); return true; }
  if (open('#remind-pop')) { $('#remind-pop').classList.add('hidden'); return true; }
  if (open('#pictext-pop')) { $('#pictext-pop').classList.add('hidden'); return true; }
  if (open('#ctx-menu')) { $('#ctx-menu').classList.add('hidden'); return true; }
  if (rec.mr) { rec.cancelled = true; rec.mr.stop(); return true; }
  if (open('#pick-menu')) { $('#pick-menu').classList.add('hidden'); return true; }
  if (open('#note-menu')) { $('#note-menu').classList.add('hidden'); return true; }
  if (open('#history')) { $('#history').classList.add('hidden'); return true; }
  if (state.openId && ink.sel.length) { ink.clearSelection(); return true; }
  if (state.openId) { $('#back').click(); return true; }
  if ($('#sidebar').classList.contains('open')) { setDrawer(false); return true; }
  if (state.selecting) { stopSelecting(); return true; }
  if ($('#search').value) { $('#search').value = ''; $('#search').dispatchEvent(new Event('input')); return true; }
  return false;
};

// ---- search for handwriting ----
// The Android app reads the handwriting in each note in the background (on the device, with ML Kit) and
// saves the words as a separate "inktext" record, so every device can search them. The note itself isn't
// touched, so its date and sort order don't change.
function inkText(noteId) { const r = state.records.get(keyOf('inktext', noteId)); return r && !r.deleted ? r.data.text || '' : ''; }
function inkSignature(strokes) {
  let pts = 0;
  for (const st of strokes) pts += st.p.length;
  return `${strokes.length}:${pts}`;
}
const inkIndex = { running: false, timer: null, failedUntil: 0 };
function scheduleInkIndex(ms = 8000) {
  if (!android) return;
  clearTimeout(inkIndex.timer);
  inkIndex.timer = setTimeout(runInkIndex, ms);
}
function notesNeedingInkText() {
  return notes().filter((n) => {
    if (n.deleted) return false;
    const strokes = (n.data.ink?.strokes || []).filter((st) => st.t !== 'highlighter');
    const have = state.records.get(keyOf('inktext', n.id));
    if (!strokes.length) return !!(have && !have.deleted && have.data.text);   // handwriting was erased: clear it
    return !have || have.deleted || have.data.sig !== inkSignature(strokes);
  }).sort((a, b) => b.updated_at - a.updated_at);
}
async function runInkIndex() {
  if (!android || inkIndex.running || !state.token || Date.now() < inkIndex.failedUntil) return;
  inkIndex.running = true;
  try {
    for (;;) {
      // Leave the note being written in alone until it has been still for a while.
      const todo = notesNeedingInkText().filter((n) => n.id !== state.openId || Date.now() - n.updated_at > 20000);
      showInkIndexStatus(todo.length);
      if (!todo.length) break;
      const n = todo[0];
      const strokes = (n.data.ink?.strokes || []).filter((st) => st.t !== 'highlighter').slice(0, 4000);
      if (!strokes.length) { await save('inktext', n.id, { text: '', sig: '' }); continue; }
      const lines = strokeLines(strokes).map((l) => l.items.map((b) => { const f = []; for (let i = 0; i < b.st.p.length; i += 3) f.push(b.st.p[i], b.st.p[i + 1]); return f; }));
      const res = await new Promise((resolve) => {
        const id = `index-${n.id}`;
        const t = setTimeout(() => { androidHandlers.delete(id); resolve({ error: 'timed out' }); }, 120000);
        androidHandlers.set(id, (r) => {
          if (r.status) { showInkIndexStatus(todo.length, r.status); return; }
          clearTimeout(t); androidHandlers.delete(id); resolve(r);
        });
        android.recognize(JSON.stringify(lines), id);
      });
      if (res.error) { inkIndex.failedUntil = Date.now() + 10 * 60 * 1000; showInkIndexStatus(0); break; }
      const text = (res.lines || []).map((l) => l.text).filter(Boolean).join('\n');
      await save('inktext', n.id, { text, sig: inkSignature(strokes) });
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    inkIndex.running = false;
  }
}
function showInkIndexStatus(left, status) {
  const el = $('#ink-index-status');
  if (!el) return;
  el.textContent = status === 'downloading' ? 'Downloading the handwriting reader (one time)…'
    : left > 3 ? `Reading handwriting for search: ${left} notes left` : '';
}

// ---- handwriting to text (Android app: Google ML Kit on the device) ----
// Group the selected strokes into lines of writing, top to bottom; keep writing order within a line.
function strokeLines(strokes) {
  const boxes = strokes.map((st, order) => {
    let y1 = Infinity, y2 = -Infinity;
    for (let i = 1; i < st.p.length; i += 3) { y1 = Math.min(y1, st.p[i]); y2 = Math.max(y2, st.p[i]); }
    return { st, order, y1, y2, cy: (y1 + y2) / 2 };
  }).filter((b) => b.st.t !== 'highlighter');
  const lines = [];
  for (const b of boxes.slice().sort((a, c) => a.cy - c.cy)) {
    const line = lines.find((l) => b.cy >= l.y1 && b.cy <= l.y2 || (Math.min(b.y2, l.y2) - Math.max(b.y1, l.y1)) > 0.5 * Math.min(b.y2 - b.y1 || 1, l.y2 - l.y1 || 1));
    if (line) { line.items.push(b); line.y1 = Math.min(line.y1, b.y1); line.y2 = Math.max(line.y2, b.y2); }
    else lines.push({ y1: b.y1, y2: b.y2, items: [b] });
  }
  lines.sort((a, c) => a.y1 - c.y1);
  return lines.map((l) => ({ ...l, items: l.items.sort((a, c) => a.order - c.order) }));
}
let convertJob = null;
function closeConvert() { $('#convert-pop').classList.add('hidden'); convertJob = null; }
// Read handwriting (the given strokes) and show it as printed text to check, then replace / add / copy.
function startConvert(sel, whole) {
  const lines = strokeLines(sel);
  if (!lines.length) return;
  // where each line starts on the page, so "Replace" can put each line's text back in the same spot
  for (const l of lines) {
    let x = Infinity;
    for (const b of l.items) for (let i = 0; i < b.st.p.length; i += 3) x = Math.min(x, b.st.p[i]);
    l.x1 = x;
  }
  convertJob = { id: String(Date.now()), sel, lines, whole, box: [Math.min(...lines.map((l) => l.x1)), lines[0].y1] };
  $('#convert-status').textContent = 'Reading your handwriting…';
  $('#convert-text').value = '';
  $('#convert-alts').textContent = '';
  $('#convert-label').classList.remove('hidden');
  $('#convert-body').classList.remove('hidden');
  $('#convert-pop').classList.remove('hidden');
  const payload = lines.map((l) => l.items.map((b) => { const f = []; for (let i = 0; i < b.st.p.length; i += 3) f.push(b.st.p[i], b.st.p[i + 1]); return f; }));
  android.recognize(JSON.stringify(payload), 'convert');
}
$('#lasso-text').addEventListener('click', () => {
  if (!android || !ink.sel.length) return;
  startConvert(ink.sel.slice(), false);
});
// ⋯ → Handwriting to text: all the handwriting in the note. On a laptop (no handwriting reader) it shows
// the text the Android app has already read for search.
$('#ink-to-text').addEventListener('click', () => {
  $('#note-menu').classList.add('hidden');
  const strokes = ink.strokes.filter((st) => st.t !== 'highlighter');
  if (!strokes.length) { toast('There\'s no handwriting in this note'); return; }
  if (android) { setMode('write'); ink.clearSelection(); startConvert(strokes, true); return; }
  const text = inkText(state.openId);
  convertJob = null;
  $('#convert-text').value = text;
  $('#convert-alts').textContent = '';
  $('#convert-label').classList.add('hidden');
  $('#convert-body').classList.toggle('hidden', !text);
  $('#convert-status').textContent = text
    ? 'Read by the Android app. Open this note there to convert the handwriting itself.'
    : 'Handwriting is read by the Android app. Open this note there once and the text will show here too.';
  $('#convert-pop').classList.remove('hidden');
});
// Answers from the app arrive here and go to whoever asked.
const androidHandlers = new Map();
window.__androidCb = (id, res) => { androidHandlers.get(id)?.(res); };
androidHandlers.set('convert', (res) => {
  if (!convertJob) return;
  if (res.status === 'downloading') { $('#convert-status').textContent = 'Downloading the handwriting model (one time, about 20 MB)…'; return; }
  if (res.error) { $('#convert-status').textContent = res.error; return; }
  const lines = res.lines || [];
  $('#convert-text').value = lines.map((l) => l.text).join('\n');
  $('#convert-status').textContent = lines.length ? 'Check the text, fix anything that\'s wrong, then choose what to do with it.' : 'No writing found.';
  const alts = $('#convert-alts');
  alts.textContent = '';
  if (lines.length === 1) {
    for (const t of lines[0].alts || []) {
      const b = document.createElement('button');
      b.textContent = t;
      b.addEventListener('click', () => { $('#convert-text').value = t; });
      alts.append(b);
    }
  }
});
function removeConverted() {
  const gone = new Set(convertJob.sel);
  ink.pushUndo(true);    // undo brings the handwriting back and removes the printed text
  ink.strokes = ink.strokes.filter((st) => !gone.has(st));
  ink.sel = []; ink.selBox = null; showLassoBar();
  ink.renderBase(); ink.onChange?.();
}
$('#convert-label').addEventListener('click', () => {
  const text = $('#convert-text').value.trim();
  if (!convertJob || !text) return;
  const { box, lines } = convertJob;
  const size = (h) => Math.max(24, Math.min(72, h * 0.7));
  const out = $('#convert-text').value.split('\n');
  removeConverted();
  if (out.length === lines.length) {
    // one printed line where each handwritten line was
    lines.forEach((l, k) => { if (out[k].trim()) canvasItems.addText(l.x1, l.y1, out[k].trim(), size(l.y2 - l.y1)); });
  } else {
    const lineH = lines.reduce((s, l) => s + (l.y2 - l.y1), 0) / lines.length;
    canvasItems.addText(box[0], box[1], text, size(lineH));
  }
  canvasItems.select(null);
  closeConvert();
});
$('#convert-copy').addEventListener('click', async () => { if (await writeClipboard($('#convert-text').value)) toast('Copied'); });
$('#convert-body').addEventListener('click', () => {
  const text = $('#convert-text').value.trim();
  if (!text) return;
  if (convertJob) removeConverted();     // (on a laptop the handwriting stays; only the text is added)
  closeConvert();
  setMode('type');
  body.appendText(text);
  editor.queueSave(0);
});
$('#convert-cancel').addEventListener('click', closeConvert);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
init();
