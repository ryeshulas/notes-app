// Shared by the popup and the background worker: settings, talking to the Notes server,
// and reading the page in a tab.
'use strict';

const Clipper = (() => {
  const get = (keys) => chrome.storage.local.get(keys);
  const set = (obj) => chrome.storage.local.set(obj);

  async function settings() {
    const s = await get(['server', 'token', 'folder']);
    return { server: s.server || '', token: s.token || '', folder: s.folder || '' };
  }

  function originOf(server) {
    const u = new URL(server);
    return `${u.protocol}//${u.host}`;
  }

  function cleanServer(input) {
    let s = String(input || '').trim();
    if (!s) throw new Error('Enter the address of your Notes app.');
    if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
    const u = new URL(s);
    // Cloudflare and most hosts redirect http to https, which breaks signing in; only addresses on the
    // home network (an IP address, localhost or a name without dots) stay on plain http.
    const local = /^(localhost|\d+\.\d+\.\d+\.\d+|\[.*\]|[^.]+)$/.test(u.hostname) || /\.(local|lan|home|internal)$/.test(u.hostname);
    if (u.protocol === 'http:' && !local) u.protocol = 'https:';
    return `${u.protocol}//${u.host}`;
  }

  async function api(path, { method = 'GET', body } = {}) {
    const { server, token } = await settings();
    if (!server || !token) throw Object.assign(new Error('Not connected to your Notes app yet.'), { setup: true });
    let resp;
    try {
      resp = await fetch(server + path, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error('Could not reach your Notes app. Check that it is online.');
    }
    // A redirect (e.g. http → https) makes Chrome drop the sign-in, so the server answers "not signed in".
    // Say where the address goes instead of signing out.
    if (resp.redirected && new URL(resp.url).origin !== server) {
      throw Object.assign(new Error(`Your address forwards to ${new URL(resp.url).origin}. Open Settings, disconnect, and connect with that address.`), { setup: true });
    }
    if (resp.status === 401) {
      await chrome.storage.local.remove('token');
      throw Object.assign(new Error('Signed out of your Notes app. Connect again.'), { setup: true });
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `Your Notes app answered ${resp.status}.`);
    return data;
  }

  async function connect(serverInput, password) {
    const server = cleanServer(serverInput);
    let resp;
    try {
      resp = await fetch(`${server}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, device: 'Chrome extension' }),
      });
    } catch {
      throw new Error('Could not reach that address. Check it, and that your Notes app is online.');
    }
    const data = await resp.json().catch(() => ({}));
    if (resp.redirected && new URL(resp.url).origin !== server) {
      throw new Error(`That address forwards to ${new URL(resp.url).origin}. Enter that address instead.`);
    }
    if (!resp.ok || !data.token) throw new Error(data.error || `That address answered ${resp.status}. Is it your Notes app?`);
    await set({ server, token: data.token });
    return server;
  }

  // Runs inside the web page: gathers what the note needs. Must be self-contained.
  function extract(mode) {
    const pick = (sel) => document.querySelector(sel)?.getAttribute('content') || '';
    const meta = {
      description: pick('meta[property="og:description"]') || pick('meta[name="description"]') || pick('meta[name="twitter:description"]'),
      image: pick('meta[property="og:image"]') || pick('meta[name="twitter:image"]'),
      site: pick('meta[property="og:site_name"]'),
      title: pick('meta[property="og:title"]'),
    };
    if (meta.image) { try { meta.image = new URL(meta.image, location.href).href; } catch { meta.image = ''; } }
    const out = { url: location.href, title: document.title || meta.title || '', meta };
    const sel = window.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      const box = document.createElement('div');
      for (let k = 0; k < sel.rangeCount; k++) {
        const range = sel.getRangeAt(k);
        const frag = range.cloneContents();
        // Picking only list items drops the list around them; put it back so bullets and numbers survive.
        const anc = range.commonAncestorContainer;
        const list = (anc.nodeType === 1 ? anc : anc.parentElement)?.closest('ul,ol');
        if (list && frag.firstElementChild?.tagName === 'LI') {
          const wrap = document.createElement(list.tagName);
          wrap.appendChild(frag);
          box.appendChild(wrap);
        } else box.appendChild(frag);
      }
      out.selection = { html: box.innerHTML.slice(0, 2000000), text: sel.toString().slice(0, 200000) };
    }
    if (mode === 'page') {
      try {
        // eslint-disable-next-line no-undef
        const art = new Readability(document.cloneNode(true), { charThreshold: 300 }).parse();
        if (art && art.content && (art.textContent || '').trim().length > 80) {
          out.article = { title: art.title, content: art.content, byline: art.byline, excerpt: art.excerpt, siteName: art.siteName };
        }
      } catch { /* fall back to the page text */ }
      if (!out.article) out.text = (document.body?.innerText || '').slice(0, 200000);
    }
    return out;
  }

  const canScript = (url) => /^https?:\/\//.test(url || '') && !/^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/.test(url);

  async function readTab(tab, mode) {
    if (!canScript(tab.url)) return { url: tab.url, title: tab.title || '', meta: {}, restricted: true };
    try {
      if (mode === 'page') await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['Readability.js'] });
      const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extract, args: [mode] });
      return res?.result || { url: tab.url, title: tab.title || '', meta: {} };
    } catch {
      return { url: tab.url, title: tab.title || '', meta: {}, restricted: true };
    }
  }

  const today = () => new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

  // mode: 'link' | 'page' | 'selection' | 'screenshot'
  async function save(tab, mode, { title, comment, folder, linkUrl, linkText, selectionText } = {}) {
    const s = await settings();
    const body = { mode, create: true, savedOn: today(), folder: folder ?? s.folder ?? '', comment: comment || '' };
    if (linkUrl) {
      // A link on the page (right-click → Save link): the server reads the linked page for its title.
      Object.assign(body, { url: linkUrl, title: title || '', fetch: true, mode: 'link' });
      if (!body.title && linkText && linkText.length < 200) body.title = linkText;
      const res = await api('/api/clip', { method: 'POST', body });
      return { ...res, server: s.server };
    }
    const info = await readTab(tab, mode === 'screenshot' ? 'link' : mode);
    Object.assign(body, { url: info.url, title: title || (mode === 'page' && info.article?.title) || info.title, meta: info.meta });
    if (mode === 'page') {
      if (info.article) body.article = info.article;
      else if (info.restricted) body.fetch = true;
      else body.text = info.text;
    }
    if (mode === 'selection') {
      const selection = info.selection || (selectionText ? { text: selectionText } : null);
      if (!selection) throw new Error('Select some text on the page first.');
      body.selection = selection;
    }
    if (mode === 'screenshot') {
      body.screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 85 });
    }
    const res = await api('/api/clip', { method: 'POST', body });
    return { ...res, server: s.server };
  }

  return { settings, set, connect, api, save, originOf, cleanServer, readTab, canScript };
})();

if (typeof self !== 'undefined') self.Clipper = Clipper;
