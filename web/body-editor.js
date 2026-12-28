// Line-based note body: each line is plain text, a bullet, a numbered item or a checklist item,
// optionally indented (sub-lists), with formatted text runs.
// Stored as blocks: [{ t: 'p'|'ul'|'ol'|'todo', s: 'plain text', d: done, i: indent 0-4, r: runs? }]
// Runs: [{ s: 'text', b, i, u, x (strike), c: color, h: highlight, f: font }]
'use strict';

const BodyEditor = (() => {
  const TYPES = ['p', 'ul', 'ol', 'todo', 'img', 'audio', 'table', 'file', 'hr'];
  // Lines that are objects (picture, voice memo, table) rather than editable text.
  const OBJ = new Set(['img', 'audio', 'table', 'file', 'hr']);
  const HR_RE = /^\s*(-{3,}|_{3,}|—{2,}|={3,})\s*$/;   // typing --- (or ___ ——) on its own line makes a line across
  const isObj = (b) => !!b && OBJ.has(b.t);
  const fmtDur = (sec) => { sec = Math.round(sec || 0); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };
  const IMG_SIZES = { s: 33, m: 66, l: 100 };
  const MAX_INDENT = 4;
  const BULLETS = ['•', '◦', '▪', '•', '◦'];
  const STYLE_KEYS = ['b', 'i', 'u', 'x', 'c', 'h', 'f'];
  const FONTS = ['serif', 'mono', 'hand', 'round'];
  const ZW = '​';

  // ---------------------------------------------------------------- numbering
  function roman(n) {
    const map = [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let out = '';
    for (const [v, r] of map) while (n >= v) { out += r; n -= v; }
    return out;
  }
  function letter(n) {
    let s = '';
    while (n > 0) { n--; s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26); }
    return s;
  }
  function numberLabel(n, level) {
    const style = level % 3;
    return `${style === 0 ? n : style === 1 ? letter(n) : roman(n)}.`;
  }
  function labels(blocks) {
    const counters = [];
    return blocks.map((b) => {
      const lv = b.i || 0;
      counters.length = Math.min(counters.length, lv + 1);
      if (b.t === 'ol') { counters[lv] = (counters[lv] || 0) + 1; return numberLabel(counters[lv], lv); }
      counters[lv] = 0;
      if (b.t === 'ul') return BULLETS[lv] || '•';
      if (b.t === 'todo') return b.d ? '☑' : '☐';
      return '';
    });
  }

  // ---------------------------------------------------------------- runs (formatted text)
  const styleOf = (r) => { const o = {}; for (const k of STYLE_KEYS) if (r[k]) o[k] = r[k]; return o; };
  const sameStyle = (a, b) => STYLE_KEYS.every((k) => (a[k] || null) === (b[k] || null));
  const runsText = (runs) => runs.map((r) => r.s).join('');

  function normRuns(runs) {
    const out = [];
    for (const r of runs) {
      if (!r.s) continue;
      const last = out[out.length - 1];
      if (last && sameStyle(last, r)) last.s += r.s;
      else out.push({ s: r.s, ...styleOf(r) });
    }
    return out;
  }
  function sliceRuns(runs, start, end = Infinity) {
    const out = [];
    let pos = 0;
    for (const r of runs) {
      const a = pos, b = pos + r.s.length;
      pos = b;
      const s = Math.max(start, a), e = Math.min(end, b);
      if (e > s) out.push({ ...r, s: r.s.slice(s - a, e - a) });
    }
    return out;
  }
  function runsOf(b) { return b.r && b.r.length ? b.r : (b.s ? [{ s: b.s }] : []); }
  function setRuns(b, runs) {
    const n = normRuns(runs);
    b.s = runsText(n);
    b.r = n.some((r) => Object.keys(styleOf(r)).length) ? n : null;
  }
  function styleAt(runs, offset) {
    let pos = 0;
    for (const r of runs) {
      if (offset > pos && offset <= pos + r.s.length) return styleOf(r);
      pos += r.s.length;
    }
    return runs.length && offset === 0 ? styleOf(runs[0]) : {};
  }
  function applyStyle(runs, start, end, key, value) {
    const mid = sliceRuns(runs, start, end).map((r) => {
      const n = { ...r };
      if (value) n[key] = value; else delete n[key];
      return n;
    });
    return normRuns([...sliceRuns(runs, 0, start), ...mid, ...sliceRuns(runs, end)]);
  }
  function rangeHas(runs, start, end, key, value) {
    const mid = sliceRuns(runs, start, end);
    return mid.length > 0 && mid.every((r) => r[key] === value);
  }

  // Apply a run's style to an element (also used for labels on drawings).
  function styleElement(el, st) {
    el.style.fontWeight = st.b ? '700' : '';
    el.style.fontStyle = st.i ? 'italic' : '';
    const deco = [st.u && 'underline', st.x && 'line-through'].filter(Boolean).join(' ');
    el.style.textDecoration = deco;
    el.style.color = st.c ? (window.inkColor ? window.inkColor(st.c) : st.c) : '';
    el.style.backgroundColor = st.h || '';
    el.className = st.f && FONTS.includes(st.f) ? `f-${st.f}` : '';
  }

  // ---------------------------------------------------------------- text conversion
  function textFromBlocks(blocks) {
    const lab = labels(blocks);
    return blocks.map((b, k) => {
      const pad = '  '.repeat(b.i || 0);
      if (b.t === 'img') return '[image]';
      if (b.t === 'audio') return `[voice memo ${fmtDur(b.dur)}]`;
      if (b.t === 'file') return `[📎 ${b.name}]`;
      if (b.t === 'hr') return '---';
      if (b.t === 'table') return [b.cols, ...b.rows].map((r) => r.join(' | ')).join('\n');
      return b.t === 'p' ? pad + b.s : `${pad}${lab[k]} ${b.s}`;
    }).join('\n').replace(/\s+$/, '');
  }
  function parseLine(line) {
    const indent = Math.min(MAX_INDENT, Math.floor((/^ */.exec(line)[0].length) / 2));
    const rest = line.replace(/^\s+/, '');
    if (line === '---') return { t: 'hr', s: '', d: false, i: 0, r: null };
    let m;
    if ((m = /^[•◦▪\-*]\s+(.*)$/.exec(rest))) return { t: 'ul', s: m[1], d: false, i: indent, r: null };
    if ((m = /^\d+[.)]\s+(.*)$/.exec(rest))) return { t: 'ol', s: m[1], d: false, i: indent, r: null };
    if (indent > 0 && (m = /^[a-z]{1,4}[.)]\s+(.*)$/.exec(rest))) return { t: 'ol', s: m[1], d: false, i: indent, r: null };
    if ((m = /^(☐|☑|\[ ?\]|\[[xX]\])\s*(.*)$/.exec(rest))) return { t: 'todo', s: m[2], d: m[1] === '☑' || /x/i.test(m[1]), i: indent, r: null };
    return { t: 'p', s: line, d: false, i: 0, r: null };
  }
  function listLike(s) {
    let m;
    if ((m = /^\s*\d+[.)]\s*(?!\d)(\S.*)$/.exec(s))) return { t: 'ol', s: m[1] };
    if ((m = /^\s*\*\s*(\S.*)$/.exec(s))) return { t: 'ul', s: m[1] };
    if ((m = /^\s*[-•]\s+(\S.*)$/.exec(s))) return { t: 'ul', s: m[1] };
    return null;
  }
  function blocksFromText(text) { return (text || '').split('\n').map(parseLine); }
  function clean(b) {
    const out = { t: TYPES.includes(b.t) ? b.t : 'p', s: String(b.s || ''), d: !!b.d, i: Math.max(0, Math.min(MAX_INDENT, b.i | 0)), r: null };
    if (Array.isArray(b.r) && runsText(b.r) === out.s) out.r = normRuns(b.r.map((r) => ({ s: String(r.s || ''), ...styleOf(r) })));
    if (out.t === 'img') {
      if (typeof b.file !== 'string' || !b.file) return { t: 'p', s: '', d: false, i: 0, r: null };
      Object.assign(out, { s: '', r: null, i: 0, file: b.file, z: IMG_SIZES[b.z] ? b.z : 'l' });
    }
    if (out.t === 'audio') {
      if (typeof b.file !== 'string' || !b.file) return { t: 'p', s: '', d: false, i: 0, r: null };
      Object.assign(out, { s: '', r: null, i: 0, file: b.file, dur: Number(b.dur) || 0 });
    }
    if (out.t === 'file') {
      if (typeof b.file !== 'string' || !b.file) return { t: 'p', s: '', d: false, i: 0, r: null };
      Object.assign(out, { s: '', r: null, i: 0, file: b.file, name: String(b.name || 'file').slice(0, 200),
        size: Number(b.size) || 0, type: typeof b.type === 'string' ? b.type.slice(0, 120) : 'application/octet-stream' });
    }
    if (out.t === 'hr') Object.assign(out, { s: '', r: null, i: 0, d: false });
    if (out.t === 'table') {
      const cols = Array.isArray(b.cols) && b.cols.length ? b.cols.slice(0, 8).map((c) => String(c ?? '')) : ['', ''];
      const rows = (Array.isArray(b.rows) ? b.rows : []).slice(0, 2000)
        .map((r) => cols.map((_, k) => String((Array.isArray(r) ? r[k] : '') ?? '').replace(/\n/g, ' ')));
      Object.assign(out, { s: '', r: null, i: 0, cols, rows: rows.length ? rows : [cols.map(() => '')], kind: typeof b.kind === 'string' ? b.kind : '' });
    }
    return out;
  }
  function blocksForNote(data) {
    if (Array.isArray(data.blocks) && data.blocks.length) {
      const blocks = data.blocks.map(clean);
      if (textFromBlocks(blocks) === (data.text || '').replace(/\s+$/, '')) return blocks;
    }
    return blocksFromText(data.text || '');
  }

  // ---------------------------------------------------------------- caret helpers
  function offsetIn(el, node, off) {
    const pre = document.createRange();
    pre.selectNodeContents(el);
    try { pre.setEnd(node, off); } catch { return 0; }
    return pre.toString().replaceAll(ZW, '').length;
  }
  function caretOffset(el) {
    const sel = getSelection();
    if (!sel.rangeCount || !el.contains(sel.anchorNode)) return null;
    const r = sel.getRangeAt(0);
    return { start: offsetIn(el, r.startContainer, r.startOffset), collapsed: r.collapsed };
  }
  function locate(el, offset) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node, left = offset, last = null;
    while ((node = walker.nextNode())) {
      last = node;
      const len = node.data.replaceAll(ZW, '').length;
      if (left <= len) {
        // map offset ignoring zero-width chars
        let i = 0, seen = 0;
        while (i < node.data.length && (seen < left || node.data[i] === ZW)) { if (node.data[i] !== ZW) seen++; i++; }
        return { node, offset: i };
      }
      left -= len;
    }
    return last ? { node: last, offset: last.data.length } : { node: el, offset: el.childNodes.length };
  }
  function setCaret(el, offset) {
    el.focus();
    const p = locate(el, offset);
    const r = document.createRange();
    r.setStart(p.node, p.offset);
    r.collapse(true);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  // Read formatted runs back from the DOM (our spans carry data-* style attributes).
  function readRuns(el) {
    const out = [];
    const walk = (node, st) => {
      if (node.nodeType === 3) { const s = node.data.replaceAll(ZW, '').replace(/\n/g, ' '); if (s) out.push({ s, ...st }); return; }
      if (node.nodeType !== 1) return;
      if (node.tagName === 'BR') return;
      const n = { ...st };
      const ds = node.dataset || {};
      for (const k of STYLE_KEYS) if (ds[k] !== undefined) n[k] = ds[k] === '1' ? 1 : ds[k];
      if (/^(B|STRONG)$/.test(node.tagName)) n.b = 1;
      if (/^(I|EM)$/.test(node.tagName)) n.i = 1;
      if (node.tagName === 'U') n.u = 1;
      if (/^(S|STRIKE|DEL)$/.test(node.tagName)) n.x = 1;
      node.childNodes.forEach((c) => walk(c, n));
    };
    el.childNodes.forEach((c) => walk(c, {}));
    return normRuns(out);
  }
  // ---- web links: text that looks like a web address is shown as a link ----
  const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
  function hrefOf(text) { return /^www\./i.test(text) ? `https://${text}` : text; }
  function linkify(el) {
    el.querySelectorAll('a.lnk, a.tag, a.nlink').forEach((a) => a.replaceWith(...a.childNodes));
    el.normalize();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const text = node.data;
      URL_RE.lastIndex = 0;
      let m, last = 0;
      const parts = [];
      while ((m = URL_RE.exec(text))) {
        let url = m[0].replace(/[.,;:!?)\]]+$/, '');   // leave trailing punctuation out of the link
        if (url.length < 5) continue;
        parts.push(text.slice(last, m.index));
        const a = document.createElement('a');
        a.className = 'lnk';
        a.href = hrefOf(url);
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = url;
        parts.push(a);
        last = m.index + url.length;
      }
      if (!parts.length) continue;
      parts.push(text.slice(last));
      node.replaceWith(...parts.filter((p) => p !== ''));
    }
    // #tags and [[links to other notes]] (not inside web links)
    const w2 = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes2 = [];
    while (w2.nextNode()) if (!w2.currentNode.parentElement.closest('a.lnk')) nodes2.push(w2.currentNode);
    const RE = /\[\[([^\[\]\n]{1,80})\]\]|(^|[^\w&#/])#([A-Za-z][\w-]{1,39})(?=$|[\s.,;!?)])/g;
    for (const node of nodes2) {
      const text = node.data;
      RE.lastIndex = 0;
      let m, last = 0;
      const parts = [];
      while ((m = RE.exec(text))) {
        const start = m[1] !== undefined ? m.index : m.index + m[2].length;
        parts.push(text.slice(last, start));
        const a = document.createElement('a');
        if (m[1] !== undefined) { a.className = 'nlink'; a.dataset.title = m[1].trim(); a.textContent = m[0]; }
        else { a.className = 'tag'; a.dataset.tag = m[3].toLowerCase(); a.textContent = `#${m[3]}`; }
        a.href = '#';
        parts.push(a);
        last = start + a.textContent.length;
      }
      if (!parts.length) continue;
      parts.push(text.slice(last));
      node.replaceWith(...parts.filter((p) => p !== ''));
    }
  }
  function renderRuns(el, runs) {
    el.textContent = '';
    for (const r of runs) {
      const st = styleOf(r);
      if (!Object.keys(st).length) { el.append(document.createTextNode(r.s)); continue; }
      const span = document.createElement('span');
      for (const [k, v] of Object.entries(st)) span.dataset[k] = v === 1 ? '1' : v;
      styleElement(span, st);
      span.textContent = r.s;
      el.append(span);
    }
  }

  // ---------------------------------------------------------------- the editor
  function create(root, { onChange, onSelectionStyle, onPick, fileURL, onTag, onNoteLink, onLinkQuery, checkedToBottom, onFile, onImageView, onTranscribe, placeholder = 'Type here…' } = {}) {
    let blocks = [clean({ t: 'p', s: '' })];
    let lastIndex = 0;
    let lastSel = null;   // {a:{line,off}, f:{line,off}} — kept so toolbar controls work after focus moves

    const lineEls = () => [...root.querySelectorAll('.line')];
    const textEl = (i) => lineEls()[i]?.querySelector('.txt');
    const indexOf = (el) => lineEls().indexOf(el.closest('.line'));
    // ---- undo / redo: snapshots of the whole body; bursts of typing are grouped ----
    let hist = [], hpos = -1, lastPush = 0, applying = false;
    const snapshot = () => ({ blocks: JSON.stringify(blocks), sel: liveSelection() || lastSel });
    function record(kind) {
      if (applying) return;
      const snap = snapshot();
      if (hpos >= 0 && hist[hpos].blocks === snap.blocks) { hist[hpos].sel = snap.sel; return; }
      const now = Date.now();
      if (kind === 'typing' && hpos > 0 && hist[hpos].kind === 'typing' && now - lastPush < 1000) {
        hist[hpos] = { ...snap, kind };
      } else {
        hist = hist.slice(0, hpos + 1);
        hist.push({ ...snap, kind });
        if (hist.length > 200) hist.shift();
        hpos = hist.length - 1;
      }
      lastPush = now;
    }
    function restoreState(st) {
      applying = true;
      blocks = JSON.parse(st.blocks).map(clean);
      render();
      try { if (st.sel) restoreSelection(st.sel); } catch { /* lines changed */ }
      applying = false;
      onChange && onChange();
    }
    function undo() { if (hpos > 0) { hpos--; restoreState(hist[hpos]); } }
    function redo() { if (hpos < hist.length - 1) { hpos++; restoreState(hist[hpos]); } }
    const changed = (kind = 'edit') => { readAll(); record(kind); onChange && onChange(); };

    function render() {
      root.textContent = '';
      const lab = labels(blocks);
      blocks.forEach((b, i) => {
        if (b.t === 'img') { root.append(renderImage(b, i)); return; }
        if (b.t === 'audio') { root.append(renderAudio(b, i)); return; }
        if (b.t === 'table') { root.append(renderTable(b, i)); return; }
        if (b.t === 'file') { root.append(renderFile(b, i)); return; }
        if (b.t === 'hr') { root.append(renderRule(b, i)); return; }
        const line = document.createElement('div');
        line.className = `line t-${b.t}${b.t === 'todo' && b.d ? ' done' : ''}`;
        line.style.paddingLeft = `${(b.i || 0) * 1.6}em`;
        const marker = document.createElement('span');
        marker.className = 'marker';
        marker.contentEditable = 'false';
        if (b.t === 'ul' || b.t === 'ol') marker.textContent = lab[i];
        else if (b.t === 'todo') {
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = b.d;
          cb.setAttribute('aria-label', 'Done');
          cb.addEventListener('change', () => {
            readAll();
            blocks[i].d = cb.checked;
            line.classList.toggle('done', cb.checked);
            if (checkedToBottom && checkedToBottom()) { if (sortChecked(i)) { render(); changed(); return; } }
            changed();
          });
          marker.append(cb);
        }
        if (b.t !== 'p') {
          const grip = document.createElement('span');
          grip.className = 'grip';
          grip.contentEditable = 'false';
          grip.title = 'Drag to move';
          grip.textContent = '⠿';
          grip.addEventListener('pointerdown', (e) => startDrag(e, i));
          line.append(grip);
        }
        const txt = document.createElement('div');
        txt.className = 'txt';
        txt.contentEditable = 'true';
        txt.spellcheck = true;
        renderRuns(txt, runsOf(b));
        linkify(txt);
        if (blocks.length === 1 && b.t === 'p') txt.dataset.placeholder = placeholder;
        line.append(marker, txt);
        root.append(line);
      });
    }

    // ---- voice memo line ----
    function removeObject(i) {
      readAll();
      blocks.splice(i, 1);
      if (!blocks.length) blocks.push(clean({ t: 'p', s: '' }));
      render();
      const target = textLine(Math.min(i, blocks.length - 1), -1);
      if (target >= 0) focusLine(target, 'end');
      changed();
    }
    function renderAudio(b, i) {
      const line = document.createElement('div');
      line.className = 'line t-audio';
      line.contentEditable = 'false';
      const box = document.createElement('div');
      box.className = 'body-audio';
      const label = document.createElement('span');
      label.className = 'audio-label';
      label.textContent = `🎙 Voice memo · ${fmtDur(b.dur)}`;
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      if (fileURL) fileURL(b.file).then((u) => { if (u) audio.src = u; else label.textContent += ' (not downloaded yet)'; });
      const del = document.createElement('button');
      del.className = 'audio-del';
      del.title = 'Delete this voice memo';
      del.textContent = '🗑';
      del.addEventListener('click', (e) => { e.stopPropagation(); if (confirm('Delete this voice memo?')) removeObject(i); });
      box.append(label, audio);
      if (onTranscribe && onTranscribe.available()) {
        const tr = document.createElement('button');
        tr.className = 'audio-tr';
        tr.title = 'Turn this recording into text';
        tr.dataset.file = b.file;
        const busy = onTranscribe.busy(b.file);
        tr.textContent = busy ? '⏳ Working…' : '📝 Text';
        tr.disabled = busy;
        tr.addEventListener('click', (e) => { e.stopPropagation(); onTranscribe.run(b.file, tr); });
        box.append(tr);
      }
      box.append(del);
      line.append(box);
      return line;
    }

    // ---- attached file ----
    function fileIcon(b) {
      const n = (b.name || '').toLowerCase(), t = b.type || '';
      if (t === 'application/pdf' || n.endsWith('.pdf')) return '📕';
      if (/word|\.docx?$|\.odt$|\.rtf$/.test(t + n)) return '📝';
      if (/sheet|excel|\.xlsx?$|\.csv$|\.ods$/.test(t + n)) return '📊';
      if (/presentation|powerpoint|\.pptx?$/.test(t + n)) return '📽';
      if (/zip|compressed|\.7z$|\.rar$|\.tar|\.gz$/.test(t + n)) return '🗜';
      if (t.startsWith('image/')) return '🖼';
      if (t.startsWith('audio/')) return '🎵';
      if (t.startsWith('video/')) return '🎬';
      if (t.startsWith('text/')) return '📄';
      return '📎';
    }
    function fmtSize(n) {
      if (!n) return '';
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
      return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
    }
    // A horizontal line across the note. ✕ (or Backspace on the line below) removes it.
    function renderRule(b, i) {
      const line = document.createElement('div');
      line.className = 'line t-hr';
      line.contentEditable = 'false';
      const hr = document.createElement('hr');
      const del = document.createElement('button');
      del.className = 'hr-del';
      del.title = 'Remove this line';
      del.setAttribute('aria-label', 'Remove this line');
      del.textContent = '✕';
      del.addEventListener('click', (e) => { e.stopPropagation(); removeObject(i); });
      line.append(hr, del);
      return line;
    }
    function renderFile(b, i) {
      const line = document.createElement('div');
      line.className = 'line t-file';
      line.contentEditable = 'false';
      const box = document.createElement('div');
      box.className = 'body-file';
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.textContent = fileIcon(b);
      const info = document.createElement('button');
      info.className = 'file-info';
      info.title = 'Open';
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = b.name;
      const size = document.createElement('span');
      size.className = 'file-size';
      size.textContent = fmtSize(b.size);
      info.append(name, size);
      info.addEventListener('click', () => onFile && onFile(b, 'open'));
      const save = document.createElement('button');
      save.className = 'file-btn';
      save.title = 'Save a copy';
      save.textContent = '⤓';
      save.addEventListener('click', () => onFile && onFile(b, 'save'));
      const del = document.createElement('button');
      del.className = 'file-btn';
      del.title = 'Remove this file from the note';
      del.textContent = '🗑';
      del.addEventListener('click', () => { if (confirm(`Remove "${b.name}" from this note?`)) removeObject(i); });
      box.append(icon, info, save, del);
      line.append(box);
      return line;
    }

    // ---- table (used by the activity tracker and maintenance log templates) ----
    function renderTable(b, i) {
      const line = document.createElement('div');
      line.className = 'line t-table';
      line.contentEditable = 'false';
      const wrap = document.createElement('div');
      wrap.className = 'body-table';
      const table = document.createElement('table');
      const cell = (tag, text, r, c) => {
        const el = document.createElement(tag);
        el.className = 'cell';
        el.contentEditable = 'plaintext-only';
        el.textContent = text;
        el.dataset.r = r; el.dataset.c = c;
        return el;
      };
      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      b.cols.forEach((t, c) => hr.append(cell('th', t, -1, c)));
      hr.append(document.createElement('th'));
      thead.append(hr);
      const tbody = document.createElement('tbody');
      b.rows.forEach((row, r) => {
        const tr = document.createElement('tr');
        row.forEach((t, c) => tr.append(cell('td', t, r, c)));
        const x = document.createElement('td');
        x.className = 'row-del';
        const xb = document.createElement('button');
        xb.textContent = '✕';
        xb.title = 'Delete this row';
        xb.addEventListener('click', () => {
          blocks[i].rows.splice(r, 1);
          if (!blocks[i].rows.length) blocks[i].rows.push(blocks[i].cols.map(() => ''));
          render(); changed();
        });
        x.append(xb);
        tr.append(x);
        tbody.append(tr);
      });
      table.append(thead, tbody);
      table.addEventListener('input', (e) => {
        const el = e.target.closest('.cell');
        if (!el) return;
        const r = +el.dataset.r, c = +el.dataset.c;
        const v = el.textContent.replace(/\n/g, ' ');
        if (r < 0) blocks[i].cols[c] = v; else blocks[i].rows[r][c] = v;
        changed('typing');
      });
      // A cell holds one line: pasted line breaks become spaces.
      table.addEventListener('paste', (e) => {
        const el = e.target.closest('.cell');
        if (!el) return;
        const text = e.clipboardData.getData('text/plain');
        if (!text) return;
        e.preventDefault();
        document.execCommand('insertText', false, /[\r\n]/.test(text) ? text.replace(/\s*[\r\n]+\s*/g, ' ').trim() : text);
      });
      table.addEventListener('keydown', (e) => {
        const el = e.target.closest('.cell');
        if (!el) return;
        const r = +el.dataset.r, c = +el.dataset.c;
        const go = (rr, cc) => { const t = table.querySelector(`.cell[data-r="${rr}"][data-c="${cc}"]`); if (t) { setCaret(t, t.textContent.length); return true; } return false; };
        if (e.key === 'Enter') {
          e.preventDefault();
          if (!go(r + 1, c)) { addRow(i, false); go(r + 1, 0); }
        } else if (e.key === 'Tab') {
          e.preventDefault();
          const n = b.cols.length;
          if (e.shiftKey) { if (!go(r, c - 1)) go(r - 1, n - 1); }
          else if (!go(r, c + 1) && !go(r + 1, 0)) { addRow(i, false); go(r + 1, 0); }
        }
      });
      wrap.append(table);
      const bar = document.createElement('div');
      bar.className = 'table-tools';
      const add = document.createElement('button');
      const stamp = b.cols.some((c) => /^(date|time)$/i.test(c.trim()));
      add.textContent = stamp ? '＋ Add entry (now)' : '＋ Add row';
      add.title = stamp ? 'Add a row with today\'s date and the time filled in' : 'Add a row';
      add.addEventListener('click', () => {
        const r = addRow(i, stamp);
        const target = table.ownerDocument && root.querySelectorAll('.line')[i]?.querySelector(`.cell[data-r="${r}"][data-c="${b.cols.findIndex((c) => !/^(date|time)$/i.test(c.trim()))}"]`);
        if (target) setCaret(target, target.textContent.length);
      });
      const del = document.createElement('button');
      del.textContent = '🗑 Table';
      del.className = 'danger';
      del.title = 'Delete the whole table';
      del.addEventListener('click', () => { if (confirm('Delete this table?')) removeObject(i); });
      bar.append(add, del);
      wrap.append(bar);
      line.append(wrap);
      return line;
    }
    // Add a row to a table; with stamp the Date/Time columns are filled with now. Returns the row index.
    function addRow(i, stamp) {
      const b = blocks[i];
      const now = new Date();
      const row = b.cols.map((c) => {
        if (!stamp) return '';
        if (/^date$/i.test(c.trim())) return now.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        if (/^time$/i.test(c.trim())) return now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        return '';
      });
      // Fill an empty last row instead of adding another.
      const last = b.rows[b.rows.length - 1];
      let r;
      if (last && last.every((v) => !v.trim())) { b.rows[b.rows.length - 1] = row; r = b.rows.length - 1; }
      else { b.rows.push(row); r = b.rows.length - 1; }
      render();
      changed();
      return r;
    }

    // ---- reordering list / checklist items by dragging the ⠿ handle ----
    // An item moves together with its sub-items (the lines after it that are indented further).
    function subtreeEnd(i) {
      let j = i + 1;
      while (j < blocks.length && !isObj(blocks[j]) && (blocks[j].i || 0) > (blocks[i].i || 0) && blocks[j].t !== 'p') j++;
      return j;
    }
    function moveBlocks(from, to) {     // move blocks[from .. subtreeEnd) so it starts at index `to` (in the original numbering)
      const end = subtreeEnd(from);
      if (to >= from && to <= end) return false;
      const chunk = blocks.splice(from, end - from);
      const at = to > from ? to - chunk.length : to;
      blocks.splice(at, 0, ...chunk);
      return at;
    }
    function startDrag(e, i) {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      readAll();
      const lines = [...root.querySelectorAll('.line')];
      const src = lines[i];
      src.classList.add('dragging');
      const marker = document.createElement('div');
      marker.className = 'drop-marker';
      root.append(marker);
      let target = null;
      const move = (ev) => {
        const y = ev.clientY;
        let best = blocks.length;
        for (let k = 0; k < lines.length; k++) {
          const r = lines[k].getBoundingClientRect();
          if (y < r.top + r.height / 2) { best = k; break; }
        }
        target = best;
        const rootR = root.getBoundingClientRect();
        const ref = lines[best] ? lines[best].getBoundingClientRect().top : lines[lines.length - 1].getBoundingClientRect().bottom;
        marker.style.top = `${ref - rootR.top - 1}px`;
        // scroll near the edges
        const sc = root.closest('#editor-scroll');
        if (sc) { const sr = sc.getBoundingClientRect(); if (y < sr.top + 60) sc.scrollTop -= 12; else if (y > sr.bottom - 60) sc.scrollTop += 12; }
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        marker.remove();
        src.classList.remove('dragging');
        if (target === null) return;
        const at = moveBlocks(i, target);
        if (at === false) return;
        // The moved item takes the indent level of its new neighbourhood (never deeper than the line above allows).
        const prev = blocks[at - 1];
        const maxIndent = !prev || isObj(prev) ? 0 : Math.min(MAX_INDENT, (prev.i || 0) + (prev.t === 'p' ? 0 : 1));
        const shift = Math.min(0, maxIndent - (blocks[at].i || 0));
        if (shift) { const end = subtreeEnd(at); for (let k = at; k < end; k++) blocks[k].i = Math.max(0, (blocks[k].i || 0) + shift); }
        structural(at, 'end');
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    }
    // Move a just-checked item to the bottom of its checklist (or an unchecked one back above the checked ones).
    function sortChecked(i) {
      const lvl = blocks[i].i || 0;
      let a = i, z = i;
      const sameList = (k) => blocks[k] && blocks[k].t === 'todo' && (blocks[k].i || 0) >= lvl;
      while (a - 1 >= 0 && sameList(a - 1)) a--;
      while (z + 1 < blocks.length && sameList(z + 1)) z++;
      const sibs = [];
      for (let k = a; k <= z; k++) if ((blocks[k].i || 0) === lvl) sibs.push(k);
      const end = z + 1;
      if (blocks[i].d) {
        const lastSib = sibs[sibs.length - 1];
        if (lastSib === i) return false;
        return moveBlocks(i, end) !== false;
      }
      const firstDone = sibs.find((k) => k !== i && blocks[k].d);
      if (firstDone === undefined || firstDone > i) return false;
      return moveBlocks(i, firstDone) !== false;
    }

    function renderImage(b, i) {
      const line = document.createElement('div');
      line.className = 'line t-img';
      line.contentEditable = 'false';
      const fig = document.createElement('div');
      fig.className = 'body-img';
      fig.style.width = `${IMG_SIZES[b.z] || 100}%`;
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      fig.append(img);
      if (fileURL) fileURL(b.file).then((u) => { if (u) img.src = u; else fig.classList.add('missing'); });
      const tools = document.createElement('div');
      tools.className = 'img-tools';
      const view = document.createElement('button');
      view.textContent = '⤢ View';
      view.title = 'View full screen';
      view.addEventListener('click', (e) => { e.stopPropagation(); fig.classList.remove('show'); onImageView && onImageView(b.file); });
      tools.append(view);
      for (const [z, label] of [['s', 'Small'], ['m', 'Medium'], ['l', 'Full width']]) {
        const btn = document.createElement('button');
        btn.textContent = label;
        btn.className = b.z === z ? 'on' : '';
        btn.addEventListener('click', (e) => { e.stopPropagation(); readAll(); blocks[i].z = z; render(); changed(); });
        tools.append(btn);
      }
      const del = document.createElement('button');
      del.textContent = '🗑 Remove';
      del.className = 'danger';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        readAll();
        blocks.splice(i, 1);
        if (!blocks.length) blocks.push(clean({ t: 'p', s: '' }));
        render();
        const target = Math.min(i, blocks.length - 1);
        if (!isObj(blocks[target])) focusLine(target, 0);
        changed();
      });
      tools.append(del);
      fig.append(tools);
      fig.addEventListener('click', () => {
        root.querySelectorAll('.body-img.show').forEach((x) => { if (x !== fig) x.classList.remove('show'); });
        fig.classList.toggle('show');
      });
      img.addEventListener('dblclick', (e) => { e.stopPropagation(); fig.classList.remove('show'); onImageView && onImageView(b.file); });
      line.append(fig);
      return line;
    }
    // nearest text line in a direction (skips image lines)
    function textLine(i, dir) {
      for (let j = i; j >= 0 && j < blocks.length; j += dir) if (!isObj(blocks[j])) return j;
      return -1;
    }

    function focusLine(i, offset) {
      const el = textEl(i);
      if (!el) return;
      lastIndex = i;
      setCaret(el, offset === 'end' ? blocks[i].s.length : offset);
    }
    function readLine(i) {
      if (!blocks[i] || isObj(blocks[i])) return;
      const el = textEl(i);
      if (el) setRuns(blocks[i], readRuns(el));
    }
    function readAll() { blocks.forEach((_, i) => readLine(i)); }
    function structural(i, offset) { render(); focusLine(i, offset); changed(); }

    function promoteToList(i) {
      const b = blocks[i], prev = blocks[i - 1];
      if (b.t !== 'p' || !prev) return null;
      const cur = listLike(b.s);
      if (!cur) return null;
      const prevLike = prev.t === 'p' ? listLike(prev.s) : null;
      if (prev.t === 'p' && !(prevLike && prevLike.t === cur.t)) return null;
      if (prev.t !== 'p' && prev.t !== cur.t) return null;
      if (prev.t === 'p') { const cut = prev.s.length - prevLike.s.length; setRuns(prev, sliceRuns(runsOf(prev), cut)); prev.t = cur.t; prev.d = false; }
      const removed = b.s.length - cur.s.length;
      setRuns(b, sliceRuns(runsOf(b), removed));
      Object.assign(b, { t: cur.t, d: false, i: prev.i || 0 });
      return removed;
    }

    function splitAt(i) {
      readLine(i);
      const el = textEl(i);
      let pos = caretOffset(el)?.start ?? blocks[i].s.length;
      const b = blocks[i];
      if (b.t !== 'p' && b.s === '') { if (b.i > 0) b.i--; else b.t = 'p'; return structural(i, 0); }
      if (b.t === 'p' && HR_RE.test(b.s)) {
        blocks.splice(i, 1, clean({ t: 'hr' }), clean({ t: 'p', s: '' }));
        return structural(i + 1, 0);
      }
      const removed = promoteToList(i);
      if (removed !== null) pos = Math.max(0, pos - removed);
      const runs = runsOf(b);
      const nb = { t: b.t, s: '', d: false, i: b.i || 0, r: null };
      setRuns(nb, sliceRuns(runs, pos));
      setRuns(b, sliceRuns(runs, 0, pos));
      blocks.splice(i + 1, 0, nb);
      structural(i + 1, 0);
    }

    function backspaceAtStart(i) {
      readLine(i);
      const b = blocks[i];
      if (b.i > 0) { b.i--; return structural(i, 0); }
      if (b.t !== 'p') { b.t = 'p'; b.d = false; return structural(i, 0); }
      if (i === 0) return;
      if (blocks[i - 1].t === 'hr') { blocks.splice(i - 1, 1); return structural(i - 1, 0); }
      if (isObj(blocks[i - 1])) {
        // an empty line right after a picture is removed; otherwise just hop above the picture
        if (!b.s) { blocks.splice(i, 1); render(); const up = textLine(i - 1, -1); if (up >= 0) focusLine(up, 'end'); changed(); }
        else { const up = textLine(i - 1, -1); if (up >= 0) focusLine(up, 'end'); }
        return;
      }
      readLine(i - 1);
      const prev = blocks[i - 1];
      const len = prev.s.length;
      setRuns(prev, [...runsOf(prev), ...runsOf(b)]);
      blocks.splice(i, 1);
      structural(i - 1, len);
    }

    function deleteAtEnd(i) {
      if (i >= blocks.length - 1 || isObj(blocks[i + 1])) return;
      readLine(i); readLine(i + 1);
      const len = blocks[i].s.length;
      setRuns(blocks[i], [...runsOf(blocks[i]), ...runsOf(blocks[i + 1])]);
      blocks.splice(i + 1, 1);
      structural(i, len);
    }

    function indent(i, delta) {
      readLine(i);
      const el = textEl(i);
      const pos = (el && caretOffset(el)?.start) ?? blocks[i].s.length;
      const b = blocks[i];
      const maxHere = i === 0 || isObj(blocks[i - 1]) ? 0 : Math.min(MAX_INDENT, (blocks[i - 1].i || 0) + 1);
      const next = Math.max(0, Math.min(maxHere, (b.i || 0) + delta));
      if (next === b.i) return;
      b.i = next;
      structural(i, pos);
    }

    function insertLines(i, text) {
      readLine(i);
      const el = textEl(i);
      const pos = caretOffset(el)?.start ?? blocks[i].s.length;
      const b = blocks[i];
      const runs = runsOf(b);
      const before = sliceRuns(runs, 0, pos), after = sliceRuns(runs, pos);
      const parsed = text.replace(/\r\n?/g, '\n').split('\n').map(parseLine);
      if (pos === 0 && parsed[0].t !== 'p') Object.assign(b, { t: parsed[0].t, d: parsed[0].d, i: parsed[0].i });
      setRuns(b, [...before, { s: parsed[0].s }]);
      const rest = parsed.slice(1);
      blocks.splice(i + 1, 0, ...rest);
      const last = i + rest.length;
      const lastLen = blocks[last].s.length;
      setRuns(blocks[last], [...runsOf(blocks[last]), ...after]);
      structural(last, lastLen);
    }

    function autoFormat(i) {
      const b = blocks[i];
      if (b.t !== 'p') return false;
      const m = /^(\[ ?\]|\[[xX]\])\s(.*)$/.exec(b.s);
      if (!m) return false;
      setRuns(b, sliceRuns(runsOf(b), b.s.length - m[2].length));
      Object.assign(b, { t: 'todo', d: /x/i.test(m[1]) });
      structural(i, 0);
      return true;
    }

    // ---- selection tracking & formatting ----
    function liveSelection() {
      const sel = getSelection();
      if (!sel.rangeCount) return null;
      const r = sel.getRangeAt(0);
      const aEl = (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement)?.closest?.('.txt');
      const fEl = (r.endContainer.nodeType === 1 ? r.endContainer : r.endContainer.parentElement)?.closest?.('.txt');
      if (!aEl || !fEl || !root.contains(aEl) || !root.contains(fEl)) return null;
      return {
        a: { line: indexOf(aEl), off: offsetIn(aEl, r.startContainer, r.startOffset) },
        f: { line: indexOf(fEl), off: offsetIn(fEl, r.endContainer, r.endOffset) },
      };
    }
    function restoreSelection(s) {
      const aEl = textEl(s.a.line), fEl = textEl(s.f.line);
      if (!aEl || !fEl) return;
      aEl.focus();
      const a = locate(aEl, s.a.off), f = locate(fEl, s.f.off);
      const r = document.createRange();
      r.setStart(a.node, a.offset);
      r.setEnd(f.node, f.offset);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }
    function currentStyle() {
      const s = liveSelection() || lastSel;
      if (!s) return {};
      readLine(s.a.line);
      const runs = runsOf(blocks[s.a.line]);
      const collapsed = s.a.line === s.f.line && s.a.off === s.f.off;
      if (collapsed) {
        // a pending style span at the caret wins
        const sel = getSelection();
        const node = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
        const span = node?.closest?.('span[data-b],span[data-i],span[data-u],span[data-x],span[data-c],span[data-h],span[data-f]');
        if (span && root.contains(span)) { const st = {}; for (const k of STYLE_KEYS) if (span.dataset[k]) st[k] = span.dataset[k] === '1' ? 1 : span.dataset[k]; return st; }
        return styleAt(runs, s.a.off);
      }
      return styleAt(runs, s.a.off + 1);
    }

    root.addEventListener('focusout', (e) => {
      const el = e.target.closest?.('.txt');
      if (el) linkify(el);
    });
    root.addEventListener('click', (e) => {
      const a = e.target.closest?.('a.lnk, a.tag, a.nlink');
      if (!a) return;
      e.preventDefault();
      if (!(e.ctrlKey || e.metaKey)) return;
      if (a.classList.contains('tag')) onTag && onTag(a.dataset.tag);
      else if (a.classList.contains('nlink')) onNoteLink && onNoteLink(a.dataset.title);
      else window.open(a.href, '_blank', 'noopener');
    });
    // A small "Open link" button appears when the cursor is in a link.
    const linkTip = document.createElement('a');
    linkTip.className = 'link-tip hidden';
    linkTip.target = '_blank';
    linkTip.rel = 'noopener';
    linkTip.addEventListener('pointerdown', (e) => e.preventDefault());
    linkTip.addEventListener('click', (e) => {
      linkTip.classList.add('hidden');
      if (linkTip.dataset.kind === 'tag') { e.preventDefault(); onTag && onTag(linkTip.dataset.value); }
      else if (linkTip.dataset.kind === 'note') { e.preventDefault(); onNoteLink && onNoteLink(linkTip.dataset.value); }
    });
    document.body.append(linkTip);
    const hideTip = () => linkTip.classList.add('hidden');
    document.addEventListener('selectionchange', () => {
      const sel = getSelection();
      const n = sel.rangeCount ? sel.anchorNode : null;
      const a = n && (n.nodeType === 1 ? n : n.parentElement)?.closest?.('a.lnk, a.tag, a.nlink');
      if (!a || !root.contains(a)) { hideTip(); return; }
      if (a.classList.contains('tag')) {
        linkTip.dataset.kind = 'tag'; linkTip.dataset.value = a.dataset.tag; linkTip.removeAttribute('href'); linkTip.href = '#';
        linkTip.textContent = `# Show notes tagged #${a.dataset.tag}`;
      } else if (a.classList.contains('nlink')) {
        linkTip.dataset.kind = 'note'; linkTip.dataset.value = a.dataset.title; linkTip.href = '#';
        linkTip.textContent = `↗ Open note “${a.dataset.title}”`;
      } else {
        linkTip.dataset.kind = 'web';
        linkTip.href = a.href;
        let host = a.href;
        try { host = new URL(a.href).hostname; } catch { /* keep the full address */ }
        linkTip.textContent = `↗ Open ${host}`;
      }
      linkTip.classList.remove('hidden');
      const r = a.getBoundingClientRect();
      const w = linkTip.offsetWidth;
      linkTip.style.left = `${Math.max(6, Math.min(r.left, innerWidth - w - 6))}px`;
      linkTip.style.top = `${r.bottom + 6 + w * 0}px`;
    });
    root.closest('#editor-scroll')?.addEventListener('scroll', hideTip);
    document.addEventListener('selectionchange', () => {
      const s = liveSelection();
      if (s) { lastSel = s; lastIndex = s.f.line; onSelectionStyle && onSelectionStyle(currentStyle()); }
    });

    // key: b/i/u/x toggle (value ignored) or c/h/f set (value null = default)
    function format(key, value) {
      const s = liveSelection() || lastSel;
      if (!s) return;
      const toggle = ['b', 'i', 'u', 'x'].includes(key);
      const collapsed = s.a.line === s.f.line && s.a.off === s.f.off;
      readAll();
      if (collapsed) {
        // Nothing selected: style what you type next.
        const el = textEl(s.a.line);
        restoreSelection(s);
        const st = currentStyle();
        if (toggle) { if (st[key]) delete st[key]; else st[key] = 1; } else if (value) st[key] = value; else delete st[key];
        const span = document.createElement('span');
        for (const [k, v] of Object.entries(st)) span.dataset[k] = v === 1 ? '1' : v;
        styleElement(span, st);
        span.textContent = ZW;
        const sel = getSelection();
        const r = sel.getRangeAt(0);
        // don't nest inside an existing styled span: split out of it
        const host = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
        if (host !== el && host.tagName === 'SPAN') {
          const pos = s.a.off;
          readLine(s.a.line);
          renderRuns(el, runsOf(blocks[s.a.line]));
          linkify(el);
          const p = locate(el, pos);
          const rr = document.createRange();
          rr.setStart(p.node, p.offset);
          // place the new span after the text node split point
          if (p.node.nodeType === 3 && p.node.parentElement !== el) {
            const parentSpan = p.node.parentElement;
            const tail = p.node.splitText(p.offset);
            const tailSpan = parentSpan.cloneNode(false);
            tailSpan.append(tail, ...[...parentSpan.childNodes].slice([...parentSpan.childNodes].indexOf(tail) + 1));
            parentSpan.after(span, tailSpan);
          } else rr.insertNode(span);
        } else r.insertNode(span);
        const nr = document.createRange();
        nr.setStart(span.firstChild, 1);
        nr.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nr);
        onSelectionStyle && onSelectionStyle(st);
        return;
      }
      let a = s.a, f = s.f;
      if (a.line > f.line || (a.line === f.line && a.off > f.off)) [a, f] = [f, a];
      const span = (line) => [line === a.line ? a.off : 0, line === f.line ? f.off : blocks[line].s.length];
      let v = value;
      if (toggle) {
        let all = true;
        for (let l = a.line; l <= f.line; l++) { const [x, y] = span(l); if (y > x && !rangeHas(runsOf(blocks[l]), x, y, key, 1)) all = false; }
        v = all ? null : 1;
      }
      for (let l = a.line; l <= f.line; l++) {
        const [x, y] = span(l);
        if (y > x) setRuns(blocks[l], applyStyle(runsOf(blocks[l]), x, y, key, v));
      }
      render();
      restoreSelection({ a, f });
      lastSel = { a, f };
      changed();
      onSelectionStyle && onSelectionStyle(currentStyle());
    }

    root.addEventListener('focusin', (e) => { const i = indexOf(e.target); if (i >= 0) lastIndex = i; });

    // ---- selecting text across lines ----
    // Each line is edited on its own, and a browser selection can't cross from one line into the next. So
    // when a mouse drag (or Shift+click) reaches another line, the selection is tracked here instead: from
    // a point in one line to a point in another, painted with the CSS highlight API. Ctrl+A / Select all
    // picks everything. Copy, cut, delete, paste and typing all work on it.
    let picked = null;   // { a: {line, off}, b: {line, off} }  (a before b)
    let anchor = null;   // where a drag / Shift+click started
    let dragging = false;
    const lineLen = (i) => (blocks[i] && !isObj(blocks[i]) ? (blocks[i].s || '').length : 0);
    function lineOf(node) {
      let n = node && (node.nodeType === 1 ? node : node.parentElement);
      while (n && n.parentElement !== root) n = n.parentElement;
      return n ? [...root.children].indexOf(n) : null;
    }
    const before = (p, q) => p.line < q.line || (p.line === q.line && p.off < q.off);
    // The line and character offset under a screen point.
    function pointFromXY(x, y) {
      const els = [...root.children];
      if (!els.length) return { line: 0, off: 0 };
      let line = lineOf(document.elementFromPoint(x, y));
      if (line == null || line < 0) {
        // between lines or beside the text: the nearest line
        line = els.length - 1;
        for (let k = 0; k < els.length; k++) { const r = els[k].getBoundingClientRect(); if (y < r.bottom) { line = k; break; } }
      }
      const txt = textEl(line);
      if (!txt || isObj(blocks[line])) return { line, off: 0 };
      const r = txt.getBoundingClientRect();
      if (y < r.top) return { line, off: 0 };
      if (y > r.bottom) return { line, off: lineLen(line) };
      let node = null, off = 0;
      if (document.caretPositionFromPoint) { const c = document.caretPositionFromPoint(x, y); if (c) { node = c.offsetNode; off = c.offset; } }
      else if (document.caretRangeFromPoint) { const c = document.caretRangeFromPoint(x, y); if (c) { node = c.startContainer; off = c.startOffset; } }
      if (node && txt.contains(node)) return { line, off: Math.min(lineLen(line), offsetIn(txt, node, off)) };
      return { line, off: x > r.left + r.width / 2 ? lineLen(line) : 0 };
    }
    function showPicked() {
      const lines = picked ? picked.b.line - picked.a.line + 1 : 0;
      const hl = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined';
      [...root.children].forEach((el, k) => {
        const inside = !!picked && k >= picked.a.line && k <= picked.b.line;
        // objects (pictures, tables…) and, without the highlight API, whole lines get a tinted background
        el.classList.toggle('picked', inside && (!hl || isObj(blocks[k])));
      });
      if (hl) {
        if (!picked) CSS.highlights.delete('note-pick');
        else {
          const ranges = [];
          for (let k = picked.a.line; k <= picked.b.line; k++) {
            const el = textEl(k);
            if (!el || isObj(blocks[k])) continue;
            const s0 = k === picked.a.line ? picked.a.off : 0, s1 = k === picked.b.line ? picked.b.off : lineLen(k);
            if (s1 <= s0 && lineLen(k)) continue;
            const r = document.createRange();
            const p0 = locate(el, s0), p1 = locate(el, s1);
            r.setStart(p0.node, p0.offset); r.setEnd(p1.node, p1.offset);
            ranges.push(r);
          }
          CSS.highlights.set('note-pick', new Highlight(...ranges));
        }
      }
      onPick && onPick(lines);
    }
    function pickRange(p, q) {
      if (!p || !q || (p.line === q.line && p.off === q.off)) { picked = null; showPicked(); return; }
      picked = before(p, q) ? { a: p, b: q } : { a: q, b: p };
      getSelection().removeAllRanges();
      // keep the keyboard on a line in the note so keys and copy/cut reach the editor
      const host = textEl(picked.a.line) || textEl(textLine(picked.a.line, 1));
      if (host && document.activeElement !== host) host.focus({ preventScroll: true });
      getSelection().removeAllRanges();
      showPicked();
    }
    function pick(a, b) {       // whole lines a..b (or clear with a == null)
      if (a == null) { picked = null; anchor = null; showPicked(); return; }
      readAll();
      const lo = Math.min(a, b), hi = Math.max(a, b);
      picked = { a: { line: lo, off: 0 }, b: { line: hi, off: lineLen(hi) } };
      getSelection().removeAllRanges();
      showPicked();
    }
    function pickedText() {
      if (!picked) return '';
      readAll();
      const out = [];
      for (let k = picked.a.line; k <= picked.b.line; k++) {
        const b = blocks[k];
        if (!b || ['img', 'audio', 'file', 'hr'].includes(b.t)) continue;
        if (b.t === 'table') { out.push(b); continue; }
        const s0 = k === picked.a.line ? picked.a.off : 0, s1 = k === picked.b.line ? picked.b.off : lineLen(k);
        const piece = { ...b, r: null };
        setRuns(piece, sliceRuns(runsOf(b), s0, s1));
        if (s0 > 0) { piece.t = 'p'; piece.i = 0; }          // starts mid-line: no bullet / number
        out.push(piece);
      }
      return textFromBlocks(out);
    }
    // Delete the selection. With keepLine (typing / pasting over it) a line is left for the cursor.
    // Returns the line the cursor ends up on.
    function deletePicked(keepLine) {
      if (!picked) return -1;
      readAll();
      const { a, b } = picked;
      picked = null;
      const wholeLines = a.off === 0 && b.off >= lineLen(b.line);
      let at = a.line, off = a.off;
      if (wholeLines || isObj(blocks[a.line])) {
        blocks.splice(a.line, b.line - a.line + 1, ...(keepLine ? [clean({ t: 'p', s: '' })] : []));
        if (!blocks.length) blocks = [clean({ t: 'p', s: '' })];
        at = Math.min(a.line, blocks.length - 1);
        off = 0;
        if (isObj(blocks[at])) { at = Math.max(0, textLine(at, -1)); off = 'end'; }
      } else {
        const first = blocks[a.line], last = blocks[b.line];
        const tail = !isObj(last) ? sliceRuns(runsOf(last), b.line === a.line ? b.off : b.off) : [];
        setRuns(first, [...sliceRuns(runsOf(first), 0, a.off), ...(b.line === a.line ? sliceRuns(runsOf(first), b.off) : tail)]);
        if (b.line > a.line) blocks.splice(a.line + 1, b.line - a.line);
      }
      structural(at, off);
      showPicked();
      return at;
    }
    root.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;          // right-click keeps the selection (for its menu)
      // Table cells (and other boxes with their own text) use the browser's normal selection, so
      // copy, cut and paste work inside them; the line-to-line highlighting stays out of the way.
      if (!e.target.closest?.('.txt')) { if (picked) pick(null); anchor = null; dragging = false; return; }
      if (e.pointerType !== 'mouse') { if (picked) pick(null); return; }
      readAll();
      const p = pointFromXY(e.clientX, e.clientY);
      if (e.shiftKey) {
        // extend from where the cursor (or the current selection) is
        let from = anchor;
        if (!from) { const el = textEl(lastIndex); const c = el && caretOffset(el); from = { line: lastIndex, off: c ? c.start : 0 }; }
        if (from.line !== p.line || picked) { e.preventDefault(); anchor = from; pickRange(from, p); return; }
      }
      if (picked) { picked = null; showPicked(); }
      anchor = p;
      dragging = true;
    });
    document.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      if (!(e.buttons & 1)) { dragging = false; return; }
      const p = pointFromXY(e.clientX, e.clientY);
      if (p.line !== anchor.line) pickRange(anchor, p);
      else if (picked) { picked = null; showPicked(); }     // back on the starting line: the normal selection takes over
    });
    document.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      if (picked) getSelection().removeAllRanges();
    });
    root.addEventListener('copy', (e) => {
      if (!picked) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', pickedText());
    });
    root.addEventListener('cut', (e) => {
      if (!picked) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', pickedText());
      deletePicked(false);
    });

    root.addEventListener('keydown', (e) => {
      const el = e.target.closest?.('.txt');
      if (!el) return;
      const modKey = (e.ctrlKey || e.metaKey) && !e.altKey;
      if (modKey && e.key.toLowerCase() === 'a') { e.preventDefault(); pick(0, blocks.length - 1); return; }
      if (picked) {
        const k = e.key.toLowerCase();
        if (modKey && (k === 'c' || k === 'x' || k === 'v')) return;     // copy / cut / paste events handle these
        if (e.key === 'Delete' && e.shiftKey) { e.preventDefault(); document.execCommand('cut'); return; }   // Shift+Delete = cut
        if (e.key === 'Insert' && (e.ctrlKey || e.shiftKey)) return;      // Ctrl+Insert copy, Shift+Insert paste
        if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); deletePicked(false); return; }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); pick(null); return; }
        if (e.key.length === 1 && !modKey) {      // typing replaces the picked lines
          e.preventDefault();
          deletePicked(true);
          document.execCommand('insertText', false, e.key);
          return;
        }
        if (['Shift', 'Control', 'Meta', 'Alt'].includes(e.key)) return;
        pick(null);
      }
      const i = indexOf(el);
      const c = caretOffset(el);
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
        if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); return; }
        if (k === 'b' || k === 'i' || k === 'u') { e.preventDefault(); format(k, 1); return; }
        if (e.shiftKey && k === 'x') { e.preventDefault(); format('x', 1); return; }
      }
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); splitAt(i); return; }
      if (e.key === 'Tab') { e.preventDefault(); indent(i, e.shiftKey ? -1 : 1); return; }
      if (e.key === 'Backspace' && c && c.collapsed && c.start === 0) { e.preventDefault(); backspaceAtStart(i); return; }
      if (e.key === 'Delete' && c && c.collapsed && c.start === blocks[i].s.length && el.textContent.replaceAll(ZW, '').length === c.start) { e.preventDefault(); deleteAtEnd(i); return; }
      if (e.key === 'ArrowUp' && i > 0) {
        const r = getSelection().getRangeAt(0).getBoundingClientRect();
        const top = el.getBoundingClientRect().top;
        const j = textLine(i - 1, -1);
        if (j >= 0 && (!r.height || r.top - top < 6)) { e.preventDefault(); readLine(j); focusLine(j, Math.min(c?.start ?? 0, blocks[j].s.length)); }
      }
      if (e.key === 'ArrowDown' && i < blocks.length - 1) {
        const r = getSelection().getRangeAt(0).getBoundingClientRect();
        const bottom = el.getBoundingClientRect().bottom;
        const j = textLine(i + 1, 1);
        if (j >= 0 && (!r.height || bottom - r.bottom < 6)) { e.preventDefault(); readLine(j); focusLine(j, Math.min(c?.start ?? 0, blocks[j].s.length)); }
      }
    });

    root.addEventListener('beforeinput', (e) => {
      const el = e.target.closest?.('.txt');
      if (!el) return;
      const i = indexOf(el);
      if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') { e.preventDefault(); splitAt(i); return; }
      if (e.inputType === 'insertFromDrop' || e.inputType.startsWith('format')) { e.preventDefault(); return; }
      if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); return; }
      if (e.inputType === 'historyRedo') { e.preventDefault(); redo(); return; }
      if (e.inputType === 'deleteContentBackward') {
        const c = caretOffset(el);
        if (c && c.collapsed && c.start === 0) { e.preventDefault(); backspaceAtStart(i); }
      }
    });

    function pasteText(i, text) {
      if (text.includes('\n')) insertLines(i, text);
      else document.execCommand('insertText', false, text);
    }
    root.addEventListener('paste', (e) => {
      const el = e.target.closest?.('.txt');
      if (!el) return;
      const text = e.clipboardData.getData('text/plain');
      if (!text) return;      // e.g. a picture: the app adds it to the drawing
      e.preventDefault();
      if (picked) { pasteText(deletePicked(true), text); return; }
      pasteText(indexOf(el), text);
    });

    root.addEventListener('input', (e) => {
      const el = e.target.closest?.('.txt');
      if (!el) return;
      const i = indexOf(el);
      readLine(i);
      if (el.dataset.placeholder && blocks[i].s) delete el.dataset.placeholder;
      if (!autoFormat(i)) changed('typing');
      // "[[" starts a link to another note: offer matching titles.
      if (onLinkQuery) {
        const off = caretOffset(el)?.start ?? 0;
        const m = /\[\[([^\[\]\n]{0,40})$/.exec(blocks[i]?.s.slice(0, off) || '');
        const sel = getSelection();
        const rect = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : el.getBoundingClientRect();
        onLinkQuery(m ? m[1] : null, rect);
      }
    });

    return {
      pickAll() { readAll(); pick(0, blocks.length - 1); },
      clearPick() { if (picked) pick(null); },
      pickedCount() { return picked ? picked.b.line - picked.a.line + 1 : 0; },
      pickedText,
      deletePicked() { deletePicked(false); },
      // Paste text at the cursor (or over picked lines).
      pasteText(text) {
        if (!text) return;
        if (picked) { pasteText(deletePicked(true), text); return; }
        let i = lastIndex;
        if (!root.contains(document.activeElement)) { const j = textLine(blocks.length - 1, -1); focusLine(j, 'end'); i = j; }
        pasteText(i, text);
      },
      load(newBlocks) {
        blocks = newBlocks && newBlocks.length ? newBlocks.map(clean) : [clean({ t: 'p', s: '' })];
        lastIndex = 0;
        if (picked) { picked = null; anchor = null; showPicked(); }
        lastSel = null;
        render();
        hist = [{ ...snapshot(), kind: 'load' }];
        hpos = 0;
      },
      undo, redo,
      canUndo() { return hpos > 0; },
      canRedo() { return hpos < hist.length - 1; },
      blocks() { readAll(); return blocks.map((b) => ({ ...b, r: b.r ? b.r.map((r) => ({ ...r })) : null })); },
      imageCount() { return blocks.filter((b) => b.t === 'img').length; },
      focused() { return root.contains(document.activeElement); },
      focusEnd() { const j = textLine(blocks.length - 1, -1); if (j >= 0) focusLine(j, 'end'); },
      // Screen position of the bottom of the last line that has something in it (null if the note is empty).
      contentBottom() {
        readAll();
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i];
          if (b.t === 'p' && !b.s) continue;
          return root.children[i]?.getBoundingClientRect().bottom ?? null;
        }
        return null;
      },
      // Add lines of text at the end of the note.
      appendText(text) {
        readAll();
        const add = String(text).split('\n').map((s) => clean({ t: 'p', s }));
        while (blocks.length > 1 && blocks[blocks.length - 1].t === 'p' && !blocks[blocks.length - 1].s) blocks.pop();
        if (blocks.length === 1 && blocks[0].t === 'p' && !blocks[0].s) blocks = add;
        else blocks = blocks.concat(add);
        structural(blocks.length - 1, 'end');
      },
      // Make the note end with exactly n empty lines after the last real content and put the cursor on the last one.
      blankLinesAtEnd(n) {
        readAll();
        while (blocks.length > 1 && blocks[blocks.length - 1].t === 'p' && !blocks[blocks.length - 1].s) blocks.pop();
        const onlyEmpty = blocks.length === 1 && blocks[0].t === 'p' && !blocks[0].s;
        for (let k = onlyEmpty ? 1 : 0; k < n; k++) blocks.push(clean({ t: 'p', s: '' }));
        structural(blocks.length - 1, 0);
      },
      // Insert a picture after the line being edited, with a text line after it to keep typing.
      insertImage(file) {
        readAll();
        const i = Math.min(lastIndex, blocks.length - 1);
        const at = blocks.length === 1 && blocks[0].t === 'p' && !blocks[0].s ? 0 : i + 1;
        const img = clean({ t: 'img', file, z: 'l' });
        if (at === 0) blocks.splice(0, 0, img); else blocks.splice(at, 0, img);
        const next = at + 1;
        if (!blocks[next] || isObj(blocks[next])) blocks.splice(next, 0, clean({ t: 'p', s: '' }));
        structural(next, 0);
      },
      // Insert a voice memo, table, etc. after the line being edited, with a text line after it.
      insertObject(obj) {
        readAll();
        const list = (Array.isArray(obj) ? obj : [obj]).map(clean);
        const i = Math.min(lastIndex, blocks.length - 1);
        const at = blocks.length === 1 && blocks[0].t === 'p' && !blocks[0].s ? 0 : i + 1;
        blocks.splice(at, 0, ...list);
        const next = at + list.length;
        if (!blocks[next] || isObj(blocks[next])) blocks.splice(next, 0, clean({ t: 'p', s: '' }));
        structural(next, 0);
      },
      // Put lines of text right after a voice memo (its transcript); at the end if the memo is gone.
      addTextAfterFile(file, text) {
        readAll();
        const add = String(text).split('\n').map((s) => clean({ t: 'p', s }));
        let at = blocks.findIndex((b) => b.file === file);
        if (at < 0) { this.appendText(text); return; }
        at++;
        // Use the empty line that usually follows the memo rather than pushing it down.
        if (blocks[at] && blocks[at].t === 'p' && !blocks[at].s) blocks.splice(at, 1);
        blocks.splice(at, 0, ...add);
        const next = at + add.length;
        if (!blocks[next] || isObj(blocks[next]) || blocks[next].s) blocks.splice(next, 0, clean({ t: 'p', s: '' }));
        structural(next, 0);
      },
      // Replace the "[[query" just typed with "[[Title]]".
      completeLink(title, queryLen) {
        const i = lastIndex;
        const el = textEl(i);
        if (!el) return;
        const off = caretOffset(el)?.start ?? 0;
        restoreSelection({ a: { line: i, off: Math.max(0, off - queryLen - 2) }, f: { line: i, off } });
        document.execCommand('insertText', false, `[[${title}]] `);
      },
      current() { return Math.min(lastIndex, blocks.length - 1); },
      currentType() { const i = this.current(); return blocks[i] ? blocks[i].t : 'p'; },
      setType(type) {
        const i = this.current();
        readLine(i);
        const el = textEl(i);
        const pos = (el && caretOffset(el)?.start) ?? blocks[i].s.length;
        blocks[i].t = blocks[i].t === type ? 'p' : type;
        if (blocks[i].t !== 'todo') blocks[i].d = false;
        structural(i, pos);
      },
      indent() { indent(this.current(), 1); },
      outdent() { indent(this.current(), -1); },
      format,
      currentStyle,
      clearDone() {
        readAll();
        const kept = blocks.filter((b) => !(b.t === 'todo' && b.d));
        if (kept.length === blocks.length) return false;
        blocks = kept.length ? kept : [clean({ t: 'p', s: '' })];
        render();
        changed();
        return true;
      },
    };
  }

  return { create, textFromBlocks, blocksFromText, blocksForNote, styleElement, FONTS };
})();
