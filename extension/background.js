// Right-click menu items and the "save page" keyboard shortcut.
'use strict';
importScripts('clipper.js');

const MENUS = [
  { id: 'page', title: 'Save page to Notes', contexts: ['page'] },
  { id: 'link-of-page', title: 'Save page link to Notes', contexts: ['page'] },
  { id: 'selection', title: 'Save selection to Notes', contexts: ['selection'] },
  { id: 'link', title: 'Save link to Notes', contexts: ['link'] },
  { id: 'screenshot', title: 'Save screenshot to Notes', contexts: ['page'] },
];

chrome.runtime.onInstalled.addListener(async (details) => {
  await chrome.contextMenus.removeAll();
  for (const m of MENUS) chrome.contextMenus.create(m);
  if (details.reason === 'install') chrome.runtime.openOptionsPage?.();
});

function badge(tabId, text, color, title) {
  chrome.action.setBadgeBackgroundColor({ color, tabId }).catch(() => {});
  chrome.action.setBadgeText({ text, tabId }).catch(() => {});
  if (title) chrome.action.setTitle({ title, tabId }).catch(() => {});
  setTimeout(() => {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
    chrome.action.setTitle({ title: 'Save to Notes', tabId }).catch(() => {});
  }, text === '✓' && !String(title).startsWith('Saved, but') ? 3000 : 8000);
}

async function run(tab, mode, extra = {}) {
  if (!tab) return;
  badge(tab.id, '…', '#757575');
  try {
    await Clipper.save(tab, mode, extra);
    badge(tab.id, '✓', '#2e7d32', 'Saved to Notes');
  } catch (e) {
    badge(tab.id, '!', '#d32f2f', `Not saved: ${e.message}`);
    if (e.setup) chrome.runtime.openOptionsPage?.();
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'page') run(tab, 'page');
  else if (info.menuItemId === 'link-of-page') run(tab, 'link');
  else if (info.menuItemId === 'screenshot') run(tab, 'screenshot');
  else if (info.menuItemId === 'selection') run(tab, 'selection', { selectionText: info.selectionText });
  else if (info.menuItemId === 'link') run(tab, 'link', { linkUrl: info.linkUrl, linkText: info.selectionText || '' });
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'save-page') run(tab, 'page');
});

// The popup hands the save to this worker so it finishes even if the popup closes.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type !== 'save') return false;
  badge(msg.tabId, '…', '#757575');
  chrome.tabs.get(msg.tabId).then((tab) => Clipper.save(tab, msg.mode, msg.extra || {}))
    .then((res) => {
      if (res.warning) badge(msg.tabId, '✓', '#e67700', `Saved, but: ${res.warning}`);
      else badge(msg.tabId, '✓', '#2e7d32', 'Saved to Notes');
      try { reply({ ok: true, id: res.id, server: res.server, warning: res.warning }); } catch { /* popup closed */ }
    })
    .catch((e) => {
      badge(msg.tabId, '!', '#d32f2f', `Not saved: ${e.message}`);
      if (e.setup) chrome.runtime.openOptionsPage?.();
      try { reply({ ok: false, error: e.message, setup: !!e.setup }); } catch { /* popup closed */ }
    });
  return true;
});
