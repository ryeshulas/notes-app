'use strict';
const $ = (s) => document.querySelector(s);
let tab = null;
let server = '';

function status(text, kind = '') {
  const el = $('#status');
  el.className = `status ${kind}`;
  el.textContent = text;
  return el;
}

async function init() {
  const s = await Clipper.settings();
  server = s.server;
  $('#settings').onclick = (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
  $('#open-notes').onclick = (e) => { e.preventDefault(); if (server) chrome.tabs.create({ url: server }); else chrome.runtime.openOptionsPage(); };
  if (!s.server || !s.token) {
    $('#setup').classList.remove('hidden');
    $('#open-setup').onclick = () => chrome.runtime.openOptionsPage();
    return;
  }
  $('#main').classList.remove('hidden');
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  $('#title').value = tab?.title || '';

  // What's on the page: a better title, and whether text is selected.
  Clipper.readTab(tab, 'link').then((info) => {
    if (info.title && !$('#title').dataset.edited) $('#title').value = info.title;
    if (info.selection?.text?.trim()) {
      $('#save-selection').disabled = false;
      const words = info.selection.text.trim().split(/\s+/).length;
      $('#sel-hint').textContent = `${words} word${words === 1 ? '' : 's'} selected`;
    }
    if (info.restricted) {
      $('#save-screenshot').disabled = !/^https?:/.test(tab.url || '');
      $('#save-page').querySelector('small').textContent = 'Read by your Notes app';
    }
  });
  $('#title').addEventListener('input', () => { $('#title').dataset.edited = '1'; });

  // Folders, remembering the last one used.
  try {
    const { folders } = await Clipper.api('/api/folders');
    for (const f of folders) {
      const o = document.createElement('option');
      o.value = f.id; o.textContent = f.name;
      $('#folder').appendChild(o);
    }
    if (folders.some((f) => f.id === s.folder)) $('#folder').value = s.folder;
  } catch (e) {
    status(e.message, 'bad');
    if (e.setup) { $('#main').classList.add('hidden'); $('#setup').classList.remove('hidden'); $('#open-setup').onclick = () => chrome.runtime.openOptionsPage(); }
  }
  $('#folder').addEventListener('change', () => Clipper.set({ folder: $('#folder').value }));

  for (const b of document.querySelectorAll('.buttons button')) b.addEventListener('click', () => save(b.dataset.mode));
}

async function save(mode) {
  for (const b of document.querySelectorAll('.buttons button')) b.dataset.was = b.disabled, b.disabled = true;
  status(mode === 'page' ? 'Saving the page…' : 'Saving…');
  const title = $('#title').dataset.edited ? $('#title').value.trim() : '';
  const res = await chrome.runtime.sendMessage({
    type: 'save', tabId: tab.id, mode,
    extra: { title, comment: $('#comment').value, folder: $('#folder').value },
  });
  if (res?.ok) {
    const el = status(res.warning ? `Saved. ${res.warning} ` : 'Saved to Notes ✓ ', res.warning ? '' : 'ok');
    const a = document.createElement('a');
    a.href = '#'; a.textContent = 'Open the note';
    a.onclick = (e) => { e.preventDefault(); chrome.tabs.create({ url: `${res.server}/?open=${encodeURIComponent(res.id)}` }); };
    el.appendChild(a);
    $('#comment').value = '';
  } else {
    status(res?.error || 'Not saved.', 'bad');
    if (res?.setup) { $('#main').classList.add('hidden'); $('#setup').classList.remove('hidden'); $('#open-setup').onclick = () => chrome.runtime.openOptionsPage(); }
  }
  for (const b of document.querySelectorAll('.buttons button')) b.disabled = b.dataset.was === 'true';
}

init();
