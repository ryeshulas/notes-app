// Web clipping: turns a web page (or a link, a text selection or a screenshot of one) into a note.
// Used by the Chrome extension and by the Android app's "Share → Notes" for links.
// Page text is cleaned up with Mozilla's Readability (vendored, Apache 2.0) so ads and menus are left out.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Readability = require('./vendor/Readability.js');
const { parseHTML } = require('./vendor/linkedom.js');

const MAX_PAGE = 4 * 1024 * 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const MAX_IMAGES = 12;
const FETCH_MS = 12000;
const GRAY = '#757575';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 NotesClipper';
const IMAGE_OK = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

// The note body helpers live in the web app; they don't need a browser, so the server reuses them.
let BodyEditor = null;
function bodyEditor(webDir) {
  if (!BodyEditor) {
    const src = fs.readFileSync(path.join(webDir, 'body-editor.js'), 'utf8');
    BodyEditor = new Function(`${src}\nreturn BodyEditor;`)();
  }
  return BodyEditor;
}

// ---------------------------------------------------------------- fetching
function httpUrl(s) {
  try { const u = new URL(String(s)); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; }
}

async function readLimited(resp, max) {
  const reader = resp.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new Error('too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function fetchPage(url) {
  const resp = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'en-US,en;q=0.8' },
    redirect: 'follow', signal: AbortSignal.timeout(FETCH_MS),
  });
  if (!resp.ok) throw new Error(`The site answered ${resp.status}`);
  const type = (resp.headers.get('content-type') || '').toLowerCase();
  if (type && !/html|xml/.test(type)) throw new Error('That link is not a web page');
  const buf = await readLimited(resp, MAX_PAGE);
  const cs = /charset=([\w-]+)/.exec(type)?.[1] || /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1] || 'utf-8';
  let html;
  try { html = new TextDecoder(cs).decode(buf); } catch { html = buf.toString('utf8'); }
  return { html, finalUrl: resp.url || url };
}

// ---------------------------------------------------------------- parsing
function parseDoc(html, url) {
  // Scripts, styles and comments are never needed and only slow parsing down.
  const cleaned = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, '');
  try {
    const { document } = parseHTML(cleaned);
    return document;
  } catch { return null; }
}

// The parser already turns &amp; and friends into characters; this only tidies odd spaces.
const decode = (s) => String(s || '').replace(/\u00a0/g, ' ');

function metaOf(doc, url) {
  const out = {};
  if (!doc) return out;
  const metas = [...doc.querySelectorAll('meta')];
  const pick = {};
  for (const m of metas) {
    const key = (m.getAttribute('property') || m.getAttribute('name') || '').toLowerCase();
    const val = m.getAttribute('content');
    if (key && val && !(key in pick)) pick[key] = decode(val).trim();
  }
  out.title = pick['og:title'] || pick['twitter:title'] || decode(doc.querySelector('title')?.textContent || '').trim();
  out.description = pick['og:description'] || pick.description || pick['twitter:description'] || '';
  out.site = pick['og:site_name'] || '';
  const img = pick['og:image'] || pick['og:image:url'] || pick['twitter:image'] || pick['twitter:image:src'];
  if (img) { try { out.image = new URL(img, url).href; } catch { /* ignore */ } }
  return out;
}

function readable(doc) {
  if (!doc) return null;
  try {
    const art = new Readability(doc, { charThreshold: 300 }).parse();
    return art && art.content && (art.textContent || '').trim().length > 80 ? art : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- HTML → note lines
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'button', 'form', 'input', 'select', 'textarea', 'nav', 'video', 'audio', 'canvas', 'object', 'embed']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'figure', 'figcaption', 'blockquote',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'dl', 'dd', 'dt', 'address', 'details', 'summary', 'center', 'hr']);
const STYLE_TAGS = { b: 'b', strong: 'b', i: 'i', em: 'i', cite: 'i', u: 'u', ins: 'u', s: 'x', del: 'x', strike: 'x' };

function htmlToBlocks(html, baseUrl) {
  const doc = parseDoc(`<!DOCTYPE html><html><head></head><body>${html}</body></html>`, baseUrl);
  const body = doc && doc.body;
  const blocks = [];
  const images = [];
  if (!body) return { blocks, images };
  let runs = [];
  let lineType = 'p';
  let lineIndent = 0;
  const style = {};
  const lists = [];
  let pre = 0;

  const flush = () => {
    let text = runs.map((r) => r.s).join('');
    const lead = text.length - text.replace(/^\s+/, '').length;
    const trail = text.length - text.replace(/\s+$/, '').length;
    if (text.trim()) {
      // Trim the outer spaces off the first and last runs.
      let cut = lead;
      const rs = runs.map((r) => ({ ...r }));
      while (cut > 0 && rs.length) { const n = Math.min(cut, rs[0].s.length); rs[0].s = rs[0].s.slice(n); cut -= n; if (!rs[0].s) rs.shift(); }
      cut = trail;
      while (cut > 0 && rs.length) { const l = rs[rs.length - 1]; const n = Math.min(cut, l.s.length); l.s = l.s.slice(0, l.s.length - n); cut -= n; if (!l.s) rs.pop(); }
      text = rs.map((r) => r.s).join('');
      const styled = rs.some((r) => Object.keys(r).length > 1);
      blocks.push({ t: lineType, s: text, d: false, i: lineType === 'p' ? 0 : lineIndent, r: styled ? rs : null, gap: lineType === 'p' && !pre });
    }
    runs = [];
    lineType = 'p';
    lineIndent = 0;
  };
  const addText = (s) => {
    if (!s) return;
    const r = { s, ...style };
    const last = runs[runs.length - 1];
    if (last && Object.keys(last).length === Object.keys(r).length && Object.keys(r).every((k) => k === 's' || last[k] === r[k])) last.s += s;
    else runs.push(r);
  };
  const tableBlock = (el) => {
    const rows = [];
    const walkRows = (n) => {
      for (const c of n.childNodes || []) {
        const tag = (c.localName || c.nodeName || '').toLowerCase();
        if (tag === 'tr') {
          const cells = [];
          for (const td of c.childNodes || []) {
            const t = (td.localName || td.nodeName || '').toLowerCase();
            if (t === 'td' || t === 'th') cells.push(decode(td.textContent).replace(/\s+/g, ' ').trim());
          }
          if (cells.some(Boolean)) rows.push(cells);
        } else if (c.nodeType === 1) walkRows(c);
      }
    };
    walkRows(el);
    if (!rows.length) return;
    if (rows.every((r) => r.length <= 1)) { for (const r of rows) { addText(r[0] || ''); flush(); } return; }
    const width = Math.min(8, Math.max(...rows.map((r) => r.length)));
    const [head, ...rest] = rows;
    const cols = Array.from({ length: width }, (_, k) => head[k] || '');
    blocks.push({ t: 'table', cols, rows: rest.length ? rest.map((r) => cols.map((_, k) => r[k] || '')) : [cols.map(() => '')], gap: true });
  };

  const walk = (node) => {
    if (node.nodeType === 3) {
      const t = decode(node.textContent);
      if (pre) {
        const parts = t.split('\n');
        parts.forEach((p, k) => { if (k) flush(); addText(p.replace(/\t/g, '    ')); });
      } else addText(t.replace(/\s+/g, ' '));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.localName || node.nodeName || '').toLowerCase();
    if (SKIP.has(tag)) return;
    if (node.getAttribute && (node.getAttribute('hidden') !== null && node.getAttribute('hidden') !== undefined)) return;
    if (tag === 'br') { flush(); return; }
    if (tag === 'img') {
      const src = node.getAttribute('src') || node.getAttribute('data-src') || '';
      let abs = null;
      try { abs = src && !src.startsWith('data:') ? new URL(src, baseUrl).href : null; } catch { /* ignore */ }
      if (abs && images.length < MAX_IMAGES) {
        flush();
        blocks.push({ t: 'img', src: abs, gap: true });
        images.push(abs);
      }
      return;
    }
    if (tag === 'table') { flush(); tableBlock(node); return; }
    if (tag === 'ul' || tag === 'ol') {
      flush();
      lists.push(tag);
      for (const c of node.childNodes || []) walk(c);
      lists.pop();
      flush();
      return;
    }
    if (tag === 'li') {
      flush();
      const kind = lists[lists.length - 1] === 'ol' ? 'ol' : 'ul';
      const depth = Math.max(0, Math.min(4, lists.length - 1));
      const start = () => { lineType = kind; lineIndent = depth; };
      start();
      for (const c of node.childNodes || []) {
        const ct = (c.localName || c.nodeName || '').toLowerCase();
        if (ct === 'ul' || ct === 'ol' || ct === 'p' || ct === 'div') {
          if (ct === 'p' || ct === 'div') { walk(c); if (lineType === 'p' && !runs.length) start(); continue; }
          flush(); walk(c); continue;
        }
        if (lineType === 'p' && !runs.length) start();
        walk(c);
      }
      flush();
      return;
    }
    const block = BLOCK.has(tag);
    const heading = /^h[1-6]$/.test(tag);
    if (block) flush();
    if (tag === 'hr') { blocks.push({ t: 'hr', s: '', d: false, i: 0, r: null, gap: true }); return; }
    const added = [];
    const setStyle = (k, v) => { if (!(k in style)) { style[k] = v; added.push(k); } };
    if (heading || tag === 'dt') setStyle('b', true);
    if (tag === 'blockquote' || tag === 'figcaption') setStyle('i', true);
    if (STYLE_TAGS[tag]) setStyle(STYLE_TAGS[tag], true);
    if (tag === 'mark') setStyle('h', '#fff59d');
    if (tag === 'pre') { pre++; setStyle('f', 'mono'); }
    if (tag === 'code' || tag === 'kbd' || tag === 'samp') setStyle('f', 'mono');
    for (const c of node.childNodes || []) walk(c);
    for (const k of added) delete style[k];
    if (block) flush();
    if (tag === 'pre') pre--;
    if (heading && blocks.length) blocks[blocks.length - 1].heading = true;
  };
  walk(body);
  flush();
  return { blocks, images };
}

// Plain text (a selection or page text without markup) → lines.
function textToBlocks(text) {
  return String(text || '').replace(/\r/g, '').split('\n').map((s) => s.replace(/\s+$/, ''))
    .map((s) => ({ t: 'p', s, d: false, i: 0, r: null }));
}

// Blank lines between paragraphs, pictures and tables (not between list items); no runs of blanks.
function space(blocks) {
  const out = [];
  const blank = () => ({ t: 'p', s: '', d: false, i: 0, r: null });
  for (const b of blocks) {
    const prev = out[out.length - 1];
    const list = (x) => x && (x.t === 'ul' || x.t === 'ol');
    if (prev && !(list(prev) && list(b)) && !(prev.t === 'p' && !prev.s) && (b.gap || prev.gap || list(prev) !== list(b))) out.push(blank());
    const { gap, heading, ...clean } = b;
    out.push(clean);
  }
  while (out.length && out[out.length - 1].t === 'p' && !out[out.length - 1].s) out.pop();
  return out;
}

// ---------------------------------------------------------------- pictures
async function storeImage(ctx, buf, type) {
  if (!IMAGE_OK.has(type) || !buf.length || buf.length > MAX_IMAGE) return null;
  const id = crypto.randomUUID();
  await ctx.saveFile(id, type, buf);
  return id;
}

async function downloadImage(ctx, url) {
  try {
    const resp = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'image/*' }, redirect: 'follow', signal: AbortSignal.timeout(FETCH_MS) });
    if (!resp.ok) return null;
    const type = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_OK.has(type)) { try { await resp.body?.cancel(); } catch { /* ignore */ } return null; }
    const buf = await readLimited(resp, MAX_IMAGE);
    if (buf.length < 2000) return null; // tracking pixels and spacers
    return await storeImage(ctx, buf, type);
  } catch { return null; }
}

async function resolveImages(ctx, blocks) {
  const out = [];
  const seen = new Map();
  for (const b of blocks) {
    if (b.t !== 'img' || b.file) { out.push(b); continue; }
    let id = seen.get(b.src);
    if (id === undefined) { id = await downloadImage(ctx, b.src); seen.set(b.src, id); }
    if (id) out.push({ t: 'img', file: id, z: b.z || 'l', s: '', d: false, i: 0, r: null, gap: true });
  }
  return out;
}

function dataUrlImage(s) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(s || ''));
  return m ? { type: m[1], buf: Buffer.from(m[2], 'base64') } : null;
}

// ---------------------------------------------------------------- the note
const line = (s, r = null) => ({ t: 'p', s, d: false, i: 0, r });

// body: { url, title, mode: 'link'|'page'|'selection'|'screenshot', fetch?, html?, article?: {title, content, byline, excerpt, siteName},
//         meta?: {description, image, site}, selection?: {html, text}, screenshot?: dataURL, comment?, folder?, savedOn? }
// ctx: { webDir, saveFile(id, type, buf) }
async function buildClip(body, ctx) {
  const BE = bodyEditor(ctx.webDir);
  const mode = ['link', 'page', 'selection', 'screenshot'].includes(body.mode) ? body.mode : 'link';
  const u = httpUrl(body.url);
  if (!u && mode !== 'selection') throw Object.assign(new Error('That is not a web link'), { status: 400 });
  let url = u ? u.href : String(body.url || '');
  let meta = { ...(body.meta || {}) };
  let article = body.article && typeof body.article.content === 'string' ? body.article : null;
  let warning = '';

  // Phone shares only send the link, so the server reads the page itself.
  if (body.fetch && u) {
    try {
      const { html, finalUrl } = await fetchPage(url);
      const doc = parseDoc(html, finalUrl);
      meta = { ...metaOf(doc, finalUrl), ...Object.fromEntries(Object.entries(meta).filter(([, v]) => v)) };
      if (mode === 'page' && !article) article = readable(parseDoc(html, finalUrl));
      if (mode === 'page' && !article) warning = 'Could not find the article text on that page, so only the link was saved.';
    } catch (e) {
      warning = `Could not read the page (${e.name === 'TimeoutError' ? 'it took too long' : e.message}), so only the link was saved.`;
    }
  } else if (mode === 'page' && !article && body.html) {
    const doc = parseDoc(String(body.html).slice(0, MAX_PAGE), url);
    meta = { ...metaOf(doc, url), ...Object.fromEntries(Object.entries(meta).filter(([, v]) => v)) };
    article = readable(parseDoc(String(body.html).slice(0, MAX_PAGE), url));
  }

  let title = String(body.title || article?.title || meta.title || '').replace(/\s+/g, ' ').trim();
  if (!title) title = u ? u.hostname.replace(/^www\./, '') : 'Web clip';
  const site = (meta.site || article?.siteName || (u ? u.hostname.replace(/^www\./, '') : '')).trim();
  const savedOn = String(body.savedOn || new Date().toISOString().slice(0, 10)).slice(0, 60);

  const head = [];
  const comment = String(body.comment || '').trim();
  if (comment) head.push(...textToBlocks(comment), line(''));
  if (u) head.push(line(url));
  const savedLine = `Saved from ${site || 'the web'} on ${savedOn}`;
  head.push(line(savedLine, [{ s: savedLine, i: true, c: GRAY }]));

  let content = [];
  if (mode === 'link' || (mode === 'page' && !article)) {
    if (meta.description) content.push({ ...line(decode(meta.description).replace(/\s+/g, ' ').trim()), gap: true });
    if (meta.image) content.push({ t: 'img', src: meta.image, z: 'm', gap: true });
    if (mode === 'page' && !article && body.text && !warning) {
      content.push(...textToBlocks(String(body.text).slice(0, 200000)).map((b) => ({ ...b, gap: false })));
    }
  } else if (mode === 'page') {
    if (article.byline) { const by = String(article.byline).replace(/\s+/g, ' ').trim().slice(0, 200); content.push({ ...line(by, [{ s: by, i: true }]), gap: true }); }
    const blocks = htmlToBlocks(article.content, url).blocks;
    if (article.byline && blocks[0]?.s === content[0]?.s) blocks.shift();
    content.push(...blocks);
  } else if (mode === 'selection') {
    const sel = body.selection || {};
    const fromHtml = sel.html ? htmlToBlocks(String(sel.html).slice(0, MAX_PAGE), url).blocks : [];
    content = fromHtml.length ? fromHtml : textToBlocks(String(sel.text || '').slice(0, 200000));
  } else if (mode === 'screenshot') {
    const shot = dataUrlImage(body.screenshot);
    const id = shot ? await storeImage(ctx, shot.buf, shot.type) : null;
    if (!id) throw Object.assign(new Error('The screenshot could not be saved'), { status: 400 });
    content.push({ t: 'img', file: id, z: 'l', s: '', d: false, i: 0, r: null, gap: true });
  }
  content = await resolveImages(ctx, content);

  let blocks = space([...head.map((b) => ({ ...b, gap: false })), { ...line(''), gap: false }, ...content]);
  // Normalise through the editor's own rules so the note opens exactly as stored.
  const text = BE.textFromBlocks(blocks);
  blocks = BE.blocksForNote({ blocks, text });
  const now = Date.now();
  const data = {
    title: title.slice(0, 200), text: BE.textFromBlocks(blocks), blocks,
    folder: typeof body.folder === 'string' && body.folder ? body.folder : null,
    color: 'yellow', pinned: false, ink: { h: 900, strokes: [] }, created: now, page: 1,
    source: { url, at: now, mode },
  };
  return { data, warning };
}

module.exports = { buildClip, htmlToBlocks, httpUrl };
