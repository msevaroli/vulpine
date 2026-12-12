'use strict';
// Settings page (about:addons > Vulpine > Options). Only the
// user changes these: the bridge refuses to open the add-on's own pages, and
// background.js takes changes only from this page.

const $ = id => document.getElementById(id);

async function load() {
  const p = await browser.runtime.sendMessage({ type: 'fcb-get-policy' });
  $('sites').value = (p.readOnlySites || []).join('\n');
  $('js').value = p.jsMode || 'on';
  const s = await browser.storage.local.get('activityLog');
  if (s.activityLog) $('log').textContent += ` File: ${s.activityLog}`;
}

$('save').addEventListener('click', async () => {
  const readOnlySites = $('sites').value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  try {
    await browser.runtime.sendMessage({ type: 'fcb-set-policy', policy: { readOnlySites, jsMode: $('js').value } });
    $('status').textContent = 'Saved.';
  } catch (e) {
    $('status').textContent = 'Not saved: ' + (e && e.message || e);
  }
  setTimeout(() => { $('status').textContent = ''; }, 3000);
});

load();
