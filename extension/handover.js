'use strict';
// request_user: hands one of Claude's tabs to the user for a step Claude must
// not do itself (a CAPTCHA, a 2FA code, a sign-in, a payment confirmation),
// then waits, inside the same tool call, until they hand it back.
//
// Nothing takes the user's focus: the tab is selected inside Claude's own
// window, the toolbar badge blinks, and a Windows notification says what is
// needed. Clicking the notification brings Claude's window up; clicking the
// Vulpine toolbar button hands back (instead of pausing while a hand-over
// waits). It also ends by itself when an optional page condition holds (the
// challenge text is gone, a URL is reached), or after the timeout.
//
// Loaded after background.js (same global scope): uses handlers, claudeTabs,
// resolveTab, inPage, updateBadge, sleep.

let handover = null; // { tabId, windowId, reason, finish(how) }
const HANDOVER_NOTE = 'fcb-handover';

// Called by the toolbar button: true when it ended a hand-over (so the click
// does not also pause the bridge).
function handoverDone() {
  if (!handover) return false;
  handover.finish('button');
  return true;
}

if (browser.notifications && browser.notifications.onClicked) {
  browser.notifications.onClicked.addListener(async id => {
    if (id !== HANDOVER_NOTE || !handover) return;
    // The user asked to see it: now Claude's window may come to the front.
    try {
      await browser.tabs.update(handover.tabId, { active: true });
      await browser.windows.update(handover.windowId, { focused: true, drawAttention: false });
    } catch (e) { /* tab gone */ }
  });
}

handlers.request_user = async ({ tabId, reason, until_gone_text, until_text, until_url_contains, timeout }) => {
  const tab = await resolveTab(tabId);
  if (!claudeTabs.has(tab.id)) throw new Error('request_user works on your own tabs (opened with tabs_create).');
  if (handover) throw new Error('Another hand-over is already waiting for the user; wait for it to end first.');
  const why = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (!why) throw new Error('reason is required: say in a few words what the user should do, e.g. "Solve the CAPTCHA on x.com".');
  const limitS = Math.max(10, Math.min(Number(timeout) || 300, 900));
  const started = Date.now();

  // Show the right tab in Claude's window (its own window: the user's stay as they are).
  try { await browser.tabs.update(tab.id, { active: true }); } catch (e) { /* ignore */ }
  // Visible without taking focus: the taskbar button flashes, and the window
  // title (taskbar, Alt+Tab) says so. The toolbar badge alone was missed in
  // the live test: an unpinned button sits in the puzzle-piece menu.
  const attention = on => browser.windows.update(tab.windowId, on
    ? { drawAttention: true, titlePreface: '⏳ Claude needs you: ' }
    : { drawAttention: false, titlePreface: '' }).catch(() => {});
  await attention(true);

  let blink = null;
  const result = await new Promise(resolve => {
    let done = false;
    const finish = (how, detail = '') => {
      if (done) return;
      done = true;
      resolve({ how, detail });
    };
    handover = { tabId: tab.id, windowId: tab.windowId, reason: why, finish };

    // Badge: blinking "YOU", and a title saying what to do.
    let on = false;
    const paint = () => {
      on = !on;
      browser.browserAction.setBadgeText({ text: 'YOU' });
      browser.browserAction.setBadgeBackgroundColor({ color: on ? '#e67e22' : '#c0392b' });
    };
    paint();
    browser.browserAction.setTitle({ title: `Claude needs you: ${why}. Click this button when you are done.` });
    blink = setInterval(paint, 700);

    try {
      browser.notifications.create(HANDOVER_NOTE, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('icons/icon.svg'),
        title: 'Claude needs you in Firefox',
        message: `${why}\nClick here to open Claude's window. When done, click the Vulpine toolbar button (if it isn't on the toolbar, it's in the puzzle-piece menu).`,
      }).catch(() => {});
    } catch (e) { /* no notifications permission or support */ }

    // Optional end condition on the page, checked every second.
    const conds = { text: until_text || '', gone_text: until_gone_text || '' };
    const urlPart = until_url_contains ? String(until_url_contains) : '';
    const hasCond = conds.text || conds.gone_text || urlPart;
    const poll = async () => {
      while (!done) {
        await sleep(1000);
        if (done) return;
        if (Date.now() - started > limitS * 1000) { finish('timeout'); return; }
        if (!hasCond) continue;
        try {
          const t = await browser.tabs.get(tab.id);
          if (urlPart && !String(t.url).includes(urlPart)) continue;
          if (conds.text || conds.gone_text) {
            const r = await inPage(t, 'waitCheck', conds, 0);
            if (r.missing && r.missing.length) continue;
          }
          finish('condition', [conds.text && `text "${conds.text}" shows`, conds.gone_text && `"${conds.gone_text}" is gone`, urlPart && `the URL contains "${urlPart}"`].filter(Boolean).join(', '));
        } catch (e) {
          // The page is navigating (the challenge often reloads it) or the tab closed.
          try { await browser.tabs.get(tab.id); } catch (e2) { finish('closed'); }
        }
      }
    };
    poll();
  });

  clearInterval(blink);
  await attention(false);
  handover = null;
  try { await browser.notifications.clear(HANDOVER_NOTE); } catch (e) { /* ignore */ }
  try { await inPage(await browser.tabs.get(tab.id), 'waitEnd', {}, 0); } catch (e) { /* ignore */ }
  updateBadge();

  const secs = Math.round((Date.now() - started) / 1000);
  let now = null;
  try { now = await browser.tabs.get(tab.id); } catch (e) { /* closed */ }
  const page = now ? ` Page now: ${now.title} | ${now.url}` : '';
  if (result.how === 'button') return `The user handed the tab back after ${secs} s (they clicked the Vulpine button).${page}`;
  if (result.how === 'condition') return `Done after ${secs} s: ${result.detail}.${page}`;
  if (result.how === 'closed') throw new Error(`The tab was closed during the hand-over (after ${secs} s).`);
  throw new Error(`No hand-back after ${limitS} s. The user may be away, or in a fullscreen app (Windows holds notifications back then), or not see the Vulpine button (unpinned, it is in Firefox's puzzle-piece menu). Tell them in chat what is needed and where, then call request_user again.${page}`);
};
