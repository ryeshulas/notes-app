'use strict';
const $ = (s) => document.querySelector(s);

function status(text, kind = '') { const el = $('#status'); el.className = `status ${kind}`; el.textContent = text; }

async function show() {
  const s = await Clipper.settings();
  const on = !!(s.server && s.token);
  $('#connect').classList.toggle('hidden', on);
  $('#connected').classList.toggle('hidden', !on);
  $('#where').textContent = s.server;
  if (s.server) $('#server').value = s.server;
}

$('#connect').addEventListener('submit', (e) => {
  e.preventDefault();
  let server;
  try { server = Clipper.cleanServer($('#server').value); } catch (err) { status(err.message || 'That address does not look right.', 'bad'); return; }
  // Chrome asks once to let the extension talk to this one address (and nothing else).
  chrome.permissions.request({ origins: [`${server}/*`] }, async (granted) => {
    if (!granted) { status('Chrome needs your OK to reach your Notes app. Try again and choose Allow.', 'bad'); return; }
    status('Connecting…');
    try {
      await Clipper.connect(server, $('#password').value);
      $('#password').value = '';
      status('Connected ✓', 'ok');
      show();
    } catch (err) { status(err.message, 'bad'); }
  });
});

$('#disconnect').addEventListener('click', async () => {
  const s = await Clipper.settings();
  try { await Clipper.api('/api/logout', { method: 'POST' }); } catch { /* signed out anyway */ }
  await chrome.storage.local.remove(['token', 'folder']);
  if (s.server) chrome.permissions.remove({ origins: [`${s.server}/*`] }).catch(() => {});
  status('Disconnected.');
  show();
});

show();
