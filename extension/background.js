'use strict';
// Vulpine - background page.
// Talks to the native host (host/bridge.js) over native messaging and runs
// commands that the MCP server (mcp/server.js) forwards through that host.

const HOST = 'firefox_claude_bridge';
const RETRY_MS = 10000;

let port = null;
let connected = false;
let enabled = true;
let retryTimer = null;
let lastError = '';
const claudeTabs = new Set();      // tabs opened by Claude
const claudeGroups = new Map();    // windowId -> Map(session key -> tab group id); key '' = no session
const tabOwner = new Map();        // tabId -> session id of the Claude session that opened it
const sessions = new Map();        // session id -> { label, color, lastSeen }
const uploads = new Map();         // uploadId -> { chunks: [base64...], timer }

// ---------------------------------------------------------------- connection

function connect() {
  clearTimeout(retryTimer);
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (e) {
    port = null;
    lastError = String(e && e.message || e);
    scheduleRetry();
    return;
  }
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(p => {
    lastError = (p && p.error && p.error.message) || 'disconnected';
    console.warn('[claude-bridge] native host disconnected:', lastError);
    port = null;
    connected = false;
    updateBadge();
    scheduleRetry();
  });
  port.postMessage({ type: 'hello', version: browser.runtime.getManifest().version });
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connect, RETRY_MS);
}

function updateBadge() {
  let text, color, title;
  if (!enabled) {
    text = 'OFF'; color = '#777'; title = 'Vulpine: paused (click to resume)';
  } else if (!connected) {
    text = '!'; color = '#c0392b'; title = 'Vulpine: native host not connected (' + lastError + '). Run install.ps1.';
  } else {
    text = 'ON'; color = '#2e8b57'; title = 'Vulpine: Claude can control Firefox (click to pause)';
  }
  browser.browserAction.setBadgeText({ text });
  browser.browserAction.setBadgeBackgroundColor({ color });
  browser.browserAction.setTitle({ title });
}

browser.browserAction.onClicked.addListener(async () => {
  // While Claude waits for the user (request_user), the button hands back.
  if (typeof handoverDone === 'function' && handoverDone()) return;
  enabled = !enabled;
  await browser.storage.local.set({ enabled });
  updateBadge();
});

browser.tabs.onRemoved.addListener(id => {
  const was = claudeTabs.delete(id);
  tabOwner.delete(id);
  netLogs.delete(id);
  hookSites.delete(id);
  if (was) syncHooks();
});

// ---------------------------------------------------------------- sessions
// Each MCP server (one per Claude Code session) introduces itself to the native
// host, which tags its commands with { id, label }. Tabs a session opens belong
// to it: other live sessions may read them but not act on them, each session's
// tabs get a tab group of their own in Claude's window, and idle cleanup counts
// each session's own activity. Commands without a session (an older MCP server)
// keep the old behaviour: no owner, one shared "Claude" group.
const GROUP_COLORS = ['orange', 'blue', 'green', 'purple', 'cyan', 'pink', 'yellow', 'red'];
const ACTING = new Set(['tabs_close', 'navigate', 'click', 'hover', 'type', 'key', 'scroll', 'form_input', 'file_upload', 'javascript_exec']);

function touchSession(s) {
  if (!s || !s.id) return null;
  const id = String(s.id);
  let e = sessions.get(id);
  if (!e) {
    const base = String(s.label || 'session').slice(0, 24);
    const used = new Set([...sessions.values()].filter(x => sessionAlive(x)).map(x => x.label));
    let label = base;
    for (let n = 2; used.has(label); n++) label = `${base} ${n}`;
    e = { label, color: GROUP_COLORS[sessions.size % GROUP_COLORS.length], lastSeen: Date.now() };
    sessions.set(id, e);
  }
  e.lastSeen = Date.now();
  return id;
}

function sessionAlive(e) {
  return !!e && Date.now() - e.lastSeen < idleCloseMs;
}

function ownerText(tabId, sessionId) {
  const owner = tabOwner.get(tabId);
  if (!owner) return 'claude';
  if (owner === sessionId) return 'claude, yours';
  const e = sessions.get(owner);
  return `claude, other session${e ? ' "' + e.label + '"' : ''}`;
}

// Refuses to act on a tab that another live Claude session opened.
async function checkOwner(method, params, sessionId) {
  if (!sessionId || !ACTING.has(method)) return;
  let id = params.tabId;
  if (id == null || id === '') {
    const [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    id = t && t.id;
  }
  const owner = tabOwner.get(Number(id));
  if (!owner || owner === sessionId) return;
  const e = sessions.get(owner);
  if (!sessionAlive(e)) return;
  throw new Error(`Tab ${id} belongs to another Claude session ("${e.label}"), which is still working in it. You can read it (read_page, get_page_text, screenshot), but open your own tab with tabs_create to act.`);
}

function groupTitle(sessionId) {
  const e = sessionId && sessions.get(sessionId);
  return e ? `Claude · ${e.label}` : 'Claude';
}

// ---------------------------------------------------------------- network log
// Requests of Claude's own tabs (never the user's), for read_network and the
// "failed requests" line of action replies. Method, URL, type, status, timing
// and size only: no headers or bodies. URL parameters that look like secrets
// are replaced by REDACTED before anything is stored.
const NET_MAX = 300;               // entries kept per tab
const netLogs = new Map();         // tabId -> { entries: [...], pending: Map(requestId -> entry), dropped }
// Parameter names that hold secrets: anywhere in the name, or as a whole word
// ("key", "code"), so "keyword" or "zipcode" stay readable.
const SECRET_ANY = /token|secret|passw|credential|jwt|bearer|signature|apikey|api_key|session/i;
const SECRET_WORD = /(^|[_\-.])(key|code|sig|sid|auth|pwd|pass|otp)($|[_\-.])/i;
const isSecretParam = k => SECRET_ANY.test(k) || SECRET_WORD.test(k);

function redactUrl(url) {
  try {
    const u = new URL(url);
    if (u.username || u.password) { u.username = u.username ? 'REDACTED' : ''; u.password = u.password ? 'REDACTED' : ''; }
    for (const k of [...u.searchParams.keys()]) if (isSecretParam(k)) u.searchParams.set(k, 'REDACTED');
    let s = u.href;
    // OAuth-style fragments: #access_token=...&state=...
    if (u.hash && /=/.test(u.hash) && u.hash.slice(1).split('&').some(p => isSecretParam(p.split('=')[0]))) s = s.slice(0, s.indexOf('#')) + '#REDACTED';
    return s.length > 300 ? s.slice(0, 299) + '…' : s;
  } catch (e) {
    return String(url).slice(0, 300);
  }
}

function netLog(tabId) {
  let log = netLogs.get(tabId);
  if (!log) netLogs.set(tabId, log = { entries: [], pending: new Map(), dropped: 0 });
  return log;
}

function netDrop(d) {
  const log = netLogs.get(d.tabId);
  const e = log && log.pending.get(d.requestId);
  if (!e) return;
  log.pending.delete(d.requestId);
  const i = log.entries.lastIndexOf(e);
  if (i >= 0) log.entries.splice(i, 1);
}

// Writes the page still has running (the Send or Save a click started):
// leaving the page cancels them. A navigate right after "Enviar" left the
// mail in Drafts (Hostinger Mail, 2026-12-08 real use). Long-polls and
// beacons are left out: a long-poll never ends, a beacon survives the load.
const WRITE_HOLD_MS = 5000;
// The network log alone is not enough: in a tab whose listener was only just
// added, a request can reach it up to ~300 ms late (a tab opened, a POST
// started and the tab closed in one batch: closed at once, 2 of 2, 0.1.44 live
// check). hooks.js also counts the page's own fetch/XHR writes still running;
// asking it costs a few ms and no wait. (javascript_exec's own fetch runs in
// the add-on's sandbox and is in neither.)
async function pageWrites(tabId) {
  try {
    const [n] = await browser.tabs.executeScript(tabId, { frameId: 0, code: '(window.__fcbHooks && window.__fcbHooks.active && window.__fcbHooks.writes) || 0' });
    return Number(n) || 0;
  } catch (e) { return 0; } // not scriptable, or gone
}
function pendingWrites(tabId) {
  const log = netLogs.get(tabId);
  if (!log) return [];
  const now = Date.now();
  return [...log.pending.values()].filter(e => e.method && !/^(GET|HEAD|OPTIONS)$/i.test(e.method) &&
    !/^(beacon|ping|websocket|csp_report)$/.test(e.type) && now - e.t < 30000);
}
// Waits up to 5 s for them; '' when there were none, else a line for the reply.
async function holdForWrites(tabId, leaving) {
  let left = pendingWrites(tabId);
  let inPage = left.length ? 0 : await pageWrites(tabId);
  if (!left.length && !inPage) return '';
  const t0 = Date.now();
  let first = left[0];
  while ((left.length || inPage) && Date.now() - t0 < WRITE_HOLD_MS) {
    await sleep(100);
    left = pendingWrites(tabId);
    if (!first && left.length) first = left[0];
    inPage = left.length ? 0 : await pageWrites(tabId);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const where = u => { try { const x = new URL(u); return x.host + x.pathname; } catch (e) { return String(u).slice(0, 80); } };
  const what = e => (e ? `${e.method} to ${where(e.url)}` : 'POST or other write');
  if (!left.length && !inPage) return `Before ${leaving}: waited ${secs} s for a ${what(first)} the page still had running (leaving would have cancelled it).`;
  return `Before ${leaving}: a ${what(left[0] || first)} was still running after ${secs} s and was cut off: if it was a send or a save, check that it went through.`;
}

function netDone(d, fields) {
  const log = netLogs.get(d.tabId);
  const e = log && log.pending.get(d.requestId);
  if (!e) return;
  log.pending.delete(d.requestId);
  Object.assign(e, fields, { ms: Math.round(d.timeStamp - e.t) });
}

// Each Claude tab gets listeners of its own, filtered to that tab, so Firefox
// never sends the user's requests to the add-on: an <all_urls> listener that
// returned at once for them still slowed the user's page loads (+20 ms, ~13%,
// on a page with 170 requests) while Claude had a tab open.
const netListeners = [
  [browser.webRequest.onBeforeRequest, d => {
    if (d.tabId < 0 || !claudeTabs.has(d.tabId)) return;
    if ((d.type === 'main_frame' || d.type === 'sub_frame') && noteHookSite(d.tabId, d.url)) syncHooks();
    const log = netLog(d.tabId);
    const e = { t: Math.round(d.timeStamp), method: d.method, url: redactUrl(d.url), type: d.type === 'xmlhttprequest' ? 'xhr' : d.type, status: null, doc: hostOf(d.documentUrl || d.originUrl || '') };
    log.entries.push(e);
    log.pending.set(d.requestId, e);
    while (log.entries.length > NET_MAX) { log.entries.shift(); log.dropped++; }
    if (log.pending.size > NET_MAX) log.pending.delete(log.pending.keys().next().value);
  }],
  [browser.webRequest.onBeforeRedirect, d => {
    // A Service Worker that leaves a request to the network shows up as a
    // status-0 "redirect" to the same URL, then the real request: keep one.
    if (!d.statusCode && d.redirectUrl === d.url) return netDrop(d);
    netDone(d, { status: d.statusCode, redirect: redactUrl(d.redirectUrl) });
  }],
  [browser.webRequest.onCompleted, d => netDone(d, { status: d.statusCode, fromCache: !!d.fromCache, size: d.responseSize > 0 ? d.responseSize : null })], // Firefox often reports 0: leave it out
  [browser.webRequest.onErrorOccurred, d => netDone(d, { error: String(d.error || 'failed').replace(/^NS_ERROR_/, '') })],
];
const netTabListeners = new Map(); // tabId -> [[event, listener], ...]

// A page load in one of Claude's tabs whose response is a file, not a page
// (an attachment, a PDF, a CSV, a zip): Firefox would save it, and in a profile
// set to ask where (the user's), its Save-As dialog opens on the user's screen
// before any download exists to catch (0.1.22 live check). So the response is
// cancelled here, at its headers, and the file goes the way page files go:
// fetched again with the user's cookies, refused if it is a program, and saved
// by the MCP server in Downloads\Claude downloads. GET only (a POST cannot be
// repeated safely); PDFs included (the PDF viewer cannot be read anyway).
const SHOWN_TYPES = /^(text\/(html|plain|xml|css|javascript)|application\/(json|xml|xhtml\+xml|javascript|rss\+xml|atom\+xml|ld\+json|manifest\+json)|image\/|video\/|audio\/|multipart\/x-mixed-replace)/i;
const mainFrameFiles = new Map(); // tabId -> [{ href, name, type }]
// Security: only a file Claude asked for is saved. A file load counts as
// asked for while a command on that tab runs or within ACT_WINDOW_MS after it
// (a click on a download link, a navigate, a redirect it causes). A page that
// sends Claude's tab to a file on its own, later (a drive-by download), is
// cancelled the same way but nothing is saved; the next reply says so.
const ACT_WINDOW_MS = 30000;
let actWindowMs = ACT_WINDOW_MS;
const tabActed = new Map();     // tabId -> time of the last command on it that can start a download
// Not wait_for: a wait with a condition needs no approval, and it kept the
// window open for a page that drops a file later (2026-12-07 security review,
// run-2). A wait for a download after a click still works: the click opened it.
const FILE_ACTIONS = new Set(['navigate', 'click', 'key', 'type', 'form_input', 'drag', 'javascript_exec', 'download']);
const blockedFiles = new Map(); // tabId -> [{ href, type }] not saved
// A wait for a download begun in time after such a command keeps the tab's files
// asked for until it ends, and one window more (to wait again): an export that
// took longer than ACT_WINDOW_MS was dropped while Claude waited for it. A wait
// alone never opens the window: it needs no approval.
const fileAskedUntil = new Map(); // tabId -> time
browser.tabs.onRemoved.addListener(id => { fileAskedUntil.delete(id); });
function fileAskedFor(tabId) {
  const now = Date.now();
  return now - (tabActed.get(tabId) || 0) <= actWindowMs || now <= (fileAskedUntil.get(tabId) || 0);
}
const unaskedPageFiles = new Set(); // tabs whose page handed over a file on its own
const lastActStart = new Map(); // tabId -> when the last such command began (for its failed requests)
browser.tabs.onRemoved.addListener(id => { lastActStart.delete(id); });

// Files handed over inside frames. A trading site's "Download CSV" sat in a frame
// of another site: hooks.js took the file there and nobody asked for it, so it
// was lost, 2 of 2 (2026-12-21/22). A frame's file is kept only when the last
// action ran in that frame, or the frame is of the same origin as the page or
// as that frame: an ad's frame must not get files saved because Claude clicked
// something else on the page.
const actingFrame = new Map();       // tabId -> frame the last action was sent to
const fileFrames = new Map();        // tabId -> Set(frameId) with files to collect
const droppedFrameFiles = new Map(); // tabId -> Set(origin), for the next reply
browser.tabs.onRemoved.addListener(id => { actingFrame.delete(id); fileFrames.delete(id); droppedFrameFiles.delete(id); });
async function noteFrameFile(tab, frameId, origin) {
  const real = o => /^https?:/i.test(String(o || ''));
  const originOf = u => { try { return new URL(u).origin; } catch (e) { return ''; } };
  const acting = actingFrame.get(tab.id) || 0;
  let mine = frameId === acting || (real(origin) && origin === originOf(tab.url));
  if (!mine && acting && real(origin)) {
    const r = await inFrame(tab, 'frameSite', {}, acting);
    mine = !!r && r.origin === origin;
  }
  if (!mine) {
    inFrame(tab, 'pageFiles', {}, frameId); // taken out of the frame, not written
    droppedFrameFiles.set(tab.id, (droppedFrameFiles.get(tab.id) || new Set()).add(real(origin) ? origin : 'no site of its own'));
    return;
  }
  fileFrames.set(tab.id, (fileFrames.get(tab.id) || new Set()).add(frameId));
  pageFileTabs.add(tab.id);
  if (!fileAskedFor(tab.id)) unaskedPageFiles.add(tab.id);
}
const fileWaiters = new Map();    // tabId -> fn(file), set by loadWaiter
function onFileHeaders(d) {
  if (d.type !== 'main_frame' || d.method !== 'GET' || !claudeTabs.has(d.tabId) || !(d.statusCode >= 200 && d.statusCode < 300)) return {};
  const header = n => { const h = (d.responseHeaders || []).find(x => x.name.toLowerCase() === n); return h ? String(h.value || '') : ''; };
  const disposition = header('content-disposition');
  const type = header('content-type').split(';')[0].trim().toLowerCase();
  if (!/^\s*attachment/i.test(disposition) && (!type || SHOWN_TYPES.test(type))) return {};
  const file = { href: d.url, name: dispositionName(disposition), type };
  if (!fileWaiters.has(d.tabId) && !fileAskedFor(d.tabId)) {
    blockedFiles.set(d.tabId, [...(blockedFiles.get(d.tabId) || []), file].slice(-5));
    return { cancel: true };
  }
  mainFrameFiles.set(d.tabId, [...(mainFrameFiles.get(d.tabId) || []), file]);
  pageFileTabs.add(d.tabId);
  const w = fileWaiters.get(d.tabId);
  if (w) w(file);
  return { cancel: true };
}
function syncNet() {
  for (const id of claudeTabs) {
    if (netTabListeners.has(id)) continue;
    // A function of its own per tab: adding the same one again would only change its filter.
    const list = netListeners.map(([ev, fn]) => [ev, d => fn(d)]);
    for (const [ev, fn] of list) ev.addListener(fn, { urls: ['<all_urls>'], tabId: id });
    // A page or frame of a site the hooks registration lacks is held until
    // the registration covers it (a few ms, once per site), so hooks.js runs
    // before the page's first script even when a click or the page itself
    // went there. Only Claude's tabs, only documents, never longer than 1 s.
    const gate = d => {
      if (!claudeTabs.has(d.tabId) || !noteHookSite(d.tabId, d.url)) return undefined;
      return Promise.race([syncHooks(), sleep(1000)]).then(() => ({}));
    };
    try {
      browser.webRequest.onBeforeRequest.addListener(gate, { urls: ['<all_urls>'], tabId: id, types: ['main_frame', 'sub_frame'] }, ['blocking']);
      list.push([browser.webRequest.onBeforeRequest, gate]);
      const files = d => onFileHeaders(d);
      browser.webRequest.onHeadersReceived.addListener(files, { urls: ['<all_urls>'], tabId: id, types: ['main_frame'] }, ['blocking', 'responseHeaders']);
      list.push([browser.webRequest.onHeadersReceived, files]);
    } catch (e) { /* no webRequestBlocking: the non-blocking path below still registers, usually in time */ }
    netTabListeners.set(id, list);
  }
  for (const [id, list] of netTabListeners) {
    if (claudeTabs.has(id)) continue;
    for (const [ev, fn] of list) ev.removeListener(fn);
    netTabListeners.delete(id);
  }
}

// ---------------------------------------------------------------- page hooks
// hooks.js (dialog answers, console capture) must run before a page's own
// scripts, which only a registered document_start content script guarantees.
// It asks here whether its tab is one of Claude's; in any other tab it removes
// itself at once. inPage() injects (and switches on) the hooks in a Claude tab
// where they are missing.
// A registered script also runs in every matching frame of the user's own tabs,
// and that injection alone slowed their page loads (+20% on a page with 20
// frames). So the registration only covers the sites Claude's tabs load: each
// site is added before tabs_create/navigate load it, or from the request of a
// page or frame a click opened (usually in time; if not, inPage() catches up).
const hookSites = new Map(); // tabId -> Set of match patterns ("*://host/*")
function sitePattern(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return `*://${u.hostname}/*`;
    if (u.protocol === 'file:') return 'file:///*';
  } catch (e) { /* not a URL */ }
  return null;
}
// Records url's site for a Claude tab; true when the registration lacks it.
function noteHookSite(tabId, url) {
  const p = sitePattern(url);
  if (!p) return false;
  let set = hookSites.get(tabId);
  if (!set) hookSites.set(tabId, set = new Set());
  set.add(p);
  return !hooksMatches.includes(p);
}

let hooksReg = null;      // current registration
let hooksMatches = [];    // its match patterns
let hooksChain = Promise.resolve();
// Brings the registration (and the network listeners) in line with Claude's
// tabs. Calls run one after another; await it before loading a page that
// should have the hooks from its first script on.
function syncHooks() {
  syncNet();
  hooksChain = hooksChain.then(async () => {
    const want = new Set();
    for (const id of claudeTabs) for (const p of hookSites.get(id) || []) want.add(p);
    const matches = [...want].sort();
    if (matches.join(' ') === hooksMatches.join(' ')) return;
    const old = hooksReg;
    hooksReg = null;
    hooksMatches = [];
    if (matches.length) {
      try {
        hooksReg = await browser.contentScripts.register({
          matches, js: [{ file: '/hooks.js' }], runAt: 'document_start', allFrames: true, matchAboutBlank: true,
        });
        hooksMatches = matches;
      } catch (e) {
        console.warn('[claude-bridge] could not register hooks:', e);
      }
    }
    // The new registration is in place before the old one goes, so no page loads without hooks meanwhile.
    if (old) try { await old.unregister(); } catch (e) { /* gone */ }
  }).catch(e => console.warn('[claude-bridge] hooks sync failed:', e));
  return hooksChain;
}

// A Claude tab that moves on to another site without a request (history API,
// cache, about:blank) or before the request listener saw it.
browser.tabs.onUpdated.addListener((id, info) => {
  if (info.url && claudeTabs.has(id) && noteHookSite(id, info.url)) syncHooks();
}, { properties: ['url'] });

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'fcb-hooks') return Promise.resolve({ claude: !!(sender.tab && claudeTabs.has(sender.tab.id)) });
  if (msg && msg.type === 'fcb-file' && sender.tab && claudeTabs.has(sender.tab.id)) {
    if (sender.frameId) { noteFrameFile(sender.tab, sender.frameId, msg.origin); return undefined; }
    pageFileTabs.add(sender.tab.id);
    // Handed over with no command of Claude's on that tab in the window: the
    // page made it on its own, so it is dropped, not saved (see onFileHeaders).
    if (!fileAskedFor(sender.tab.id)) unaskedPageFiles.add(sender.tab.id);
  }
  return undefined;
});

async function onMessage(msg) {
  if (!msg) return;
  if (msg.type === 'hello-ack') {
    connected = true;
    lastError = '';
    updateBadge();
    // Tests shorten the idle cleanup through the host (FIREFOX_BRIDGE_IDLE_MS).
    if (Number(msg.idleCloseMs) > 0) { idleCloseMs = Number(msg.idleCloseMs); scheduleIdleCheck(); }
    // Tests shorten the file window; it can only get shorter (stricter), never longer.
    if (Number(msg.actWindowMs) > 0) actWindowMs = Math.min(ACT_WINDOW_MS, Number(msg.actWindowMs));
    // Where the host writes the activity log, shown on the options page.
    if (msg.activityLog) browser.storage.local.set({ activityLog: String(msg.activityLog) }).catch(() => {});
    if (msg.testPolicy) testPolicy(msg.testPolicy);
    return;
  }
  if (msg.type === 'input-result') { onInputResult(msg); return; }
  if (msg.id == null || !msg.method) return;
  let reply;
  let sessionId = null;
  inFlight++;
  lastActivity = Date.now();
  try {
    if (!enabled) {
      throw new Error('Firefox control is paused by the user (the Vulpine toolbar button shows OFF). Ask them to click it to resume.');
    }
    const fn = handlers[msg.method];
    if (!fn) throw new Error('Unknown method: ' + msg.method);
    const params = msg.params || {};
    sessionId = touchSession(msg.session);
    await checkOwner(msg.method, params, sessionId);
    await checkPolicy(msg.method, params);
    // Only a command that can start a download, and that was not refused,
    // opens the file window: reads (read_page, find, screenshot, which need
    // no approval) and refused commands opened it too, so a page Claude only
    // read got its files saved (2026-12-07 security review).
    const opensFiles = params.tabId != null && params.tabId !== '' && FILE_ACTIONS.has(msg.method);
    if (opensFiles) { tabActed.set(Number(params.tabId), Date.now()); lastActStart.set(Number(params.tabId), Date.now()); }
    let result = await fn(params, sessionId);
    if (opensFiles) tabActed.set(Number(params.tabId), Date.now());
    if (typeof result === 'string' && params.tabId != null && blockedFiles.has(Number(params.tabId))) {
      const list = blockedFiles.get(Number(params.tabId));
      blockedFiles.delete(Number(params.tabId));
      result += `
The page itself (no command of yours) tried to download ${list.map(f => `${redactUrl(f.href)} (${f.type || 'unknown type'})`).join(', ')}: blocked and not saved. If the file is wanted, use download with its url.`;
    }
    // An action on a tab Claude did not open (a guessed id can be one of the
    // user's own tabs): say so in the reply, so a mistake is caught at once.
    if (ACTING.has(msg.method) && msg.method !== 'tabs_close' && params.tabId != null && params.tabId !== '' && !claudeTabs.has(Number(params.tabId)) && typeof result === 'string') {
      result += `\n(Tab ${params.tabId} is one of the user's own tabs, not one you opened.)`;
    }
    // A file the page handed over after an earlier action's reply was sent
    // (click and key save their own): this reply carries it.
    if (typeof result === 'string' && params.tabId != null && droppedFrameFiles.has(Number(params.tabId))) {
      const from = [...droppedFrameFiles.get(Number(params.tabId))];
      droppedFrameFiles.delete(Number(params.tabId));
      result += `\nAn embedded frame you did not act in (${from.join(', ')}) started a download: dropped, not saved.`;
    }
    if (typeof result === 'string' && pageFileTabs.size && params.tabId != null && pageFileTabs.has(Number(params.tabId))) {
      result = await lateFiles(Number(params.tabId), result);
    }
    reply = { id: msg.id, result };
    touchSession(msg.session);
  } catch (e) {
    let m = String(e && e.message || e);
    // A guessed or mistyped tab id (seen in real use: 964 for 968): name the
    // session's own tabs, so no tabs_list call is needed.
    if (/^No tab with id /.test(m)) m += await ownTabsLine(sessionId);
    // Firefox's own words when the tab or its page goes away under a running
    // command (seen in real use: a 192 s javascript_exec ended with only "An
    // unexpected error occurred", and the tab was gone): say which it was.
    const tid = msg.params && msg.params.tabId != null && msg.params.tabId !== '' ? Number(msg.params.tabId) : null;
    if (tid != null && /^(Error: )?(An unexpected error occurred|Message manager disconnected|Script execution was interrupted|No matching message handler)\b/i.test(m)) {
      let t = null;
      try { t = await browser.tabs.get(tid); } catch (e2) { /* closed */ }
      if (!t) {
        m = `Tab ${tid} was closed while ${msg.method} was running (not by this command), so the command was cut off. Open a new tab with tabs_create.` + await ownTabsLine(sessionId);
      } else {
        m = `The page in tab ${tid} went away while ${msg.method} was running (it navigated, reloaded or its process crashed), so the command was cut off. The tab now shows: ${t.title} | ${redactUrl(t.url)}. Run the command again.`;
      }
    }
    reply = { id: msg.id, error: m };
  } finally {
    inFlight--;
    lastActivity = Date.now();
  }
  // For the host's activity log only (the host does not pass it on): the site the command ran on.
  try {
    const p = msg.params || {};
    const tid = p.tabId != null && p.tabId !== '' ? Number(p.tabId) : (reply.result && reply.result.tabId);
    if (tid != null) {
      const u = new URL((await browser.tabs.get(tid)).url);
      if (/^https?:$/.test(u.protocol)) reply.site = u.host;
    }
  } catch (e) { /* closed tab, about: page */ }
  if (port) port.postMessage(reply);
}

// ---------------------------------------------------------------- the user's policy
// Set on the options page (about:addons > Vulpine > Options),
// which only the user can open: navigate and tabs_create refuse the add-on's
// own pages. Checked here, before any handler, so no tool gets around it.
// Content scripts (javascript_exec runs in one) can write storage.local too,
// so the policy is changed only through a message from the options page
// itself; any other write to it is put back at once.
let policy = { readOnlySites: [], jsMode: 'on' };
let policyWrites = 0; // our own writes in flight
const WRITE_METHODS = new Set(['click', 'type', 'key', 'form_input', 'drag', 'file_upload', 'javascript_exec']);
function cleanPolicy(p) {
  const sites = Array.isArray(p && p.readOnlySites) ? p.readOnlySites.map(s => String(s).trim().slice(0, 200)).filter(Boolean).slice(0, 500) : [];
  const js = ['on', 'localhost', 'off'].includes(p && p.jsMode) ? p.jsMode : 'on';
  return { readOnlySites: sites, jsMode: js };
}
async function savePolicy(p) {
  policy = cleanPolicy(p);
  policyWrites++;
  try { await browser.storage.local.set(policy); } finally { setTimeout(() => { policyWrites--; }, 0); }
}
const policyLoaded = browser.storage.local.get(['readOnlySites', 'jsMode']).then(s => { policy = cleanPolicy(s); }, () => {});
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !(changes.readOnlySites || changes.jsMode) || policyWrites) return;
  // Not the options page: put the user's settings back.
  policyWrites++;
  browser.storage.local.set(policy).finally(() => setTimeout(() => { policyWrites--; }, 0));
});
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || (msg.type !== 'fcb-set-policy' && msg.type !== 'fcb-get-policy')) return undefined;
  const own = sender && sender.id === browser.runtime.id && String(sender.url || '').startsWith(browser.runtime.getURL('options.html'));
  if (!own) return Promise.reject(new Error('Only the add-on\'s options page changes these settings.'));
  if (msg.type === 'fcb-get-policy') return policyLoaded.then(() => ({ ...policy }));
  return savePolicy(msg.policy).then(() => ({ ...policy }));
});
// Tests only: the host passes a policy in its hello, taken only by an add-on
// loaded temporarily (about:debugging, the e2e), never by the signed install.
async function testPolicy(p) {
  try {
    const self = await browser.management.getSelf();
    if (self.installType === 'development') await savePolicy(p);
  } catch (e) { /* no management API: ignore */ }
}
// "example.com", "https://example.com/x" or "*.example.com" -> "example.com".
// Written the way a tab's URL spells it (2026-12-07 security review: the
// raw text never matched "bank.com." in the tab, a Unicode name, whose tab
// host is punycode, or an IPv6 address): through the URL parser, without a
// trailing dot.
function siteOf(entry) {
  let s = String(entry || '').trim().toLowerCase();
  if (!s || s.startsWith('#')) return '';
  s = s.replace(/^\*\./, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = 'http://' + ((s.match(/:/g) || []).length >= 2 && !s.startsWith('[') ? `[${s}]` : s);
  try { s = new URL(s).hostname; } catch (e) { return ''; }
  return s.replace(/\.+$/, '').replace(/^www\./, '');
}
function readOnlyEntry(host) {
  const h = String(host || '').toLowerCase().replace(/\.+$/, '').replace(/^www\./, '');
  for (const e of policy.readOnlySites) {
    const s = siteOf(e);
    if (s && (h === s || h.endsWith('.' + s))) return s;
  }
  return '';
}
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost|.+\.test)$/i;
async function checkPolicy(method, params) {
  await policyLoaded;
  if (method === 'navigate' || method === 'tabs_create') {
    const u = String(params.url || '').trim();
    if (/^(moz-extension|about):/i.test(u) && !/^about:blank$/i.test(u)) {
      throw new Error('Claude does not open the add-on\'s pages or about: pages; its settings are the user\'s to change.');
    }
    return;
  }
  const needsCheck = (WRITE_METHODS.has(method) && policy.readOnlySites.length) || (method === 'javascript_exec' && policy.jsMode !== 'on');
  if (!needsCheck) return;
  let host = '';
  try {
    const tab = await resolveTab(params.tabId);
    const u = new URL(tab.url);
    host = u.hostname;
  } catch (e) { return; } // the handler reports a bad tab itself
  if (method === 'javascript_exec' && policy.jsMode === 'off') {
    throw new Error('javascript_exec is off in the add-on\'s settings (set by the user). Use read_page, find or get_page_text, or ask the user.');
  }
  if (method === 'javascript_exec' && policy.jsMode === 'localhost' && !LOCAL_HOST.test(host)) {
    throw new Error(`javascript_exec is allowed only on local development sites in the add-on's settings (set by the user), not on ${host}. Use read_page, find or get_page_text, or ask the user.`);
  }
  const ro = WRITE_METHODS.has(method) ? readOnlyEntry(host) : '';
  if (ro) throw readOnlyError(host, ro, method === 'javascript_exec' ? 'run scripts' : 'click, type or fill in forms');
}
// A call that acts more than once (key repeats, a javascript_exec poll)
// checks again before each later step: the page may have sent the tab to a
// read-only site meanwhile, and the keys and code went on there (2026-12-07
// security review).
async function recheckPolicy(tab, method, done) {
  try {
    await checkPolicy(method, { tabId: tab.id });
  } catch (e) {
    throw new Error(`Stopped after ${done} step(s), because the tab moved on: ${e.message}`);
  }
}
function readOnlyError(host, ro, what, where = '') {
  return new Error(`Refused: ${host} is on the user's read-only list (${ro}), so Claude may read it but not ${what} there${where}. Ask the user to do this step, or to remove the site from the list in the add-on's options.`);
}
// checkPolicy looks at the tab's own site. A listed site can also sit in a
// frame of another site (a payment or sign-in widget), so every frame an
// action reaches (by ref, or forwarded there by a coordinate or the focus)
// is checked too. Costs one message per frame, only while the list is not empty.
const FRAME_WRITE = new Set(['click', 'type', 'key', 'formInput', 'drag', 'fileUpload', 'screenPoint', 'focusInfo']);
async function checkFramePolicy(tab, method, frameId) {
  if (!frameId || !policy.readOnlySites.length || !FRAME_WRITE.has(method)) return;
  let site;
  try { site = await inPage(tab, 'frameSite', {}, frameId); } catch (e) { return; } // the action itself reports an unreachable frame
  const host = site && site.host;
  const ro = host ? readOnlyEntry(host) : '';
  if (ro) throw readOnlyError(host, ro, 'click, type or fill in forms', ', not even in a frame of another site');
}

// ---------------------------------------------------------------- helpers

// " Your tabs: 968 (TakeCap FT · Central de Ajuda), …" for an error reply, or ''.
async function ownTabsLine(sessionId) {
  const mine = [];
  for (const [id, owner] of tabOwner) {
    if (owner !== sessionId) continue;
    try { const t = await browser.tabs.get(id); mine.push(`${id} (${String(t.title || t.url).slice(0, 50)})`); } catch (e) { /* closed */ }
    if (mine.length >= 8) break;
  }
  return mine.length ? ` Your open tabs: ${mine.join(', ')}.` : ' You have no open tabs: open one with tabs_create.';
}

async function resolveTab(tabId) {
  if (tabId != null && tabId !== '') {
    try {
      return await browser.tabs.get(Number(tabId));
    } catch (e) {
      if (autoClosed.has(Number(tabId))) {
        throw new Error(`Tab ${tabId} was closed automatically after ${Math.round(idleCloseMs / 60000) || '<1'} min without bridge activity. Open a new one with tabs_create.`);
      }
      throw new Error(`No tab with id ${tabId}. Call tabs_list to see open tabs.`);
    }
  }
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('No active tab found.');
  return tab;
}

// Page loads that failed in one of the tabs (DNS, refused, timed out): the tab
// then shows Firefox's own error page under the address that failed, which
// extensions cannot script. Told apart from a viewer page here, since "this is
// probably a JSON or PDF viewer" sent real sessions the wrong way 3 times.
const loadErrors = new Map(); // tabId -> { url, error }
// Tabs whose last main-frame request got an answer: with neither that nor an
// error yet, a navigate reply would be built too early. A cancelled request
// is NOT an answer: Firefox cancels an http:// request to try https://, and
// that second request is the one that fails (0.1.28 live check).
const loadAnswered = new Set();
const noHash = u => String(u || '').replace(/#.*$/, '');
browser.webRequest.onErrorOccurred.addListener(d => {
  if (d.tabId < 0 || /ABORTED|BINDING_/.test(String(d.error))) return; // cancelled (a file taken over, a newer navigation, http tried as https)
  loadErrors.set(d.tabId, { url: noHash(d.url), error: String(d.error || 'failed').replace(/^NS_ERROR_/, '') });
}, { urls: ['<all_urls>'], types: ['main_frame'] });
browser.webRequest.onResponseStarted.addListener(d => { loadErrors.delete(d.tabId); if (d.tabId >= 0) loadAnswered.add(d.tabId); }, { urls: ['<all_urls>'], types: ['main_frame'] });
browser.tabs.onRemoved.addListener(id => { loadErrors.delete(id); loadAnswered.delete(id); });
// The sentence for a tab that shows Firefox's error page, or ''.
// target: the address just asked for; right after a failed load the tab can
// still report about:blank for a moment.
function loadErrorText(tab, target = null) {
  const le = tab && loadErrors.get(tab.id);
  // Without the scheme: Firefox tries http:// as https://, so the error is
  // booked for https:// while the tab is still on about:blank and the address
  // asked for says http:// (4 of 12 replies had no loadError, 0.1.29 live check).
  const bare = u => noHash(u).replace(/^https?:\/\//i, '');
  if (!le || (bare(le.url) !== bare(tab.url) && !(target && bare(le.url) === bare(target)))) return '';
  return `The page did not load: Firefox shows its own error page for ${redactUrl(le.url)} (${le.error}). There is nothing to read or script on it. Check the address, or try again with navigate (url "reload"); a site that keeps failing may be down or blocking this network.`;
}

function friendlyScriptError(e, tab) {
  const m = String(e && e.message || e);
  if (/Missing host permission|cannot be scripted|Cannot access|privileged|about:/i.test(m)) {
    const failed = loadErrorText(tab);
    if (failed) return new Error(failed);
    const viewer = viewerPage(tab) ? ` This one is probably shown in such a viewer (get_page_text still returns a JSON or text body), or it is Firefox's own error or blocked page for a load that failed (the tab's title is "${String(tab.title || '').slice(0, 60)}"): then try navigate again.` : '';
    return new Error(`Firefox does not let extensions script this page (${tab.url}). Pages like about:*, the new-tab page, addons.mozilla.org and Firefox's own viewers (PDF, JSON, plain text) are off limits.${viewer}`);
  }
  return new Error(m);
}

// An ordinary web address that Firefox still refused to script: one of its own
// viewers (JSON, plain text, PDF) is showing the document.
const MOZ_RESTRICTED = /(^|\.)(addons\.mozilla\.org|accounts\.firefox\.com|content\.cdn\.mozilla\.net|testpilot\.firefox\.com|install\.mozilla\.org)$/i;
// Pages Firefox never lets an extension script, whatever executeScript returns.
function privilegedPage(url) {
  if (/^(about|moz-extension|resource|chrome|view-source|jar):/i.test(String(url || '')) && !/^about:blank$/i.test(String(url))) return true;
  try { return MOZ_RESTRICTED.test(new URL(url).hostname); } catch (e) { return false; }
}

function viewerPage(tab) {
  try {
    const u = new URL(tab.url);
    return /^https?:$/.test(u.protocol) && !MOZ_RESTRICTED.test(u.hostname);
  } catch (e) { return false; }
}

// get_page_text on a page Firefox shows in its JSON or plain-text viewer
// (e.g. a site's search.json), which extensions cannot script: the body,
// fetched again from the same URL with the user's cookies. null when this is
// not such a page, so the caller keeps its error.
async function viewerText(tab, e, limit, selector) {
  if (!/does not let extensions script/.test(String(e && e.message)) || !viewerPage(tab)) return null;
  if (tab.incognito) return null; // the background page would use the normal profile's cookies
  let r;
  try {
    r = await fetch(tab.url, { credentials: 'include', cache: 'force-cache' });
  } catch (e2) { return null; }
  const type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!/json|^text\/(plain|csv|xml)|\/xml$|javascript/.test(type)) return null;
  const body = await r.text();
  const cut = body.length > limit;
  return `Title: ${tab.title}\nURL: ${tab.url}\n` +
    `Firefox shows this ${type} in its own viewer, which extensions cannot script, so this is the body fetched again from the same URL (HTTP ${r.status})` +
    `${selector ? '; selector does not apply' : ''}. read_page, find and javascript_exec do not work here.\n\n` +
    (cut ? body.slice(0, limit) + `\n… (truncated at ${limit} of ${body.length} chars)` : body);
}

// javascript_exec runs in the content-script sandbox, where a bare fetch or
// XMLHttpRequest does not resolve "/api/..." against the page (it failed on 5
// sites in real use). These shadow them for the code with versions that do;
// absolute URLs go through unchanged. One line, so error line numbers keep.
const JS_PRELUDE = 'const fetch = ((f) => (u, o) => f(typeof u === "string" || u instanceof URL ? new URL(u, document.baseURI).href : u, o))(globalThis.fetch); ' +
  'const XMLHttpRequest = class extends globalThis.XMLHttpRequest { open(m, u, ...a) { return super.open(m, typeof u === "string" || u instanceof URL ? new URL(u, document.baseURI).href : u, ...a); } }; ';

// One run of javascript_exec's code in the top frame of the tab.
async function runPageCode(tab, src) {
  // On about:addons Firefox runs nothing and returns [undefined], which read as
  // a script that returned undefined.
  if (privilegedPage(tab.url)) throw friendlyScriptError(new Error('privileged'), tab);
  // Each call gets its own scope: content scripts share one global, so a bare
  // top-level `let x` would clash with the previous call's `x`. A block keeps
  // the last expression as the result.
  // The code's own block sits inside one that shadows fetch and XMLHttpRequest
  // (so the code may still declare its own), and the completion value of the
  // inner block is the script's result.
  const wrapped = /\bawait\b/.test(src) ? `(async () => {${JS_PRELUDE}{\n${src}\n}})()` : `{${JS_PRELUDE}{\n${src}\n}}`;
  let res;
  try {
    [res] = await scriptIn(tab.id, { frameId: 0, code: wrapped });
  } catch (e) {
    // A bare `return` without await (a common habit): run the code as a function body.
    if (!/return not in function/.test(String(e && e.message))) throw jsError(e, tab, src);
    try {
      [res] = await scriptIn(tab.id, { frameId: 0, code: `(() => {${JS_PRELUDE}{\n${src}\n}})()` });
    } catch (e2) {
      throw jsError(e2, tab, src);
    }
  }
  if (res === undefined) return 'undefined';
  return res;
}

// Errors of javascript_exec, with a hint for the content-script sandbox's
// Xray wrappers: page objects (framework stores, app globals) are invisible or
// refused unless read through window.wrappedJSObject.
function jsError(e, tab, src) {
  const err = friendlyScriptError(e, tab);
  // Page-made properties (__vue_app__, React fibers, app globals) read without
  // wrappedJSObject come back undefined or null, so the error is any TypeError.
  const pageProps = /__vue_app__|__vue__|__reactFiber|__reactProps|_reactRootContainer|__NEXT_DATA__|__NUXT__/.test(src) && !/wrappedJSObject/.test(src);
  if (/Permission denied to access|can't access dead object|XrayWrapper|Not allowed to define cross-origin object/i.test(err.message) ||
      (pageProps && /undefined|null|not a function|not an object/i.test(err.message))) {
    err.message += '\nHint: the code runs in the add-on\'s sandbox, which sees the page\'s DOM but not its JavaScript objects. ' +
      'Read page globals and framework objects through window.wrappedJSObject (e.g. window.wrappedJSObject.document.querySelector("#app").__vue_app__ or window.wrappedJSObject.myGlobal), ' +
      'copy values out with JSON.parse(JSON.stringify(x)) before returning them, and pass objects or functions into the page with cloneInto(obj, window) or exportFunction(fn, window).';
  }
  return err;
}

// executeScript, but an empty result list is an error: on a privileged page
// (about:addons, which the user may open in Claude's tab) Firefox runs
// nothing and throws nothing, so every tool used to answer "undefined".
async function scriptIn(tabId, opts) {
  const out = await browser.tabs.executeScript(tabId, opts);
  if (!Array.isArray(out) || !out.length) throw new Error('This page cannot be scripted (Firefox ran nothing in it).');
  return out;
}

// Runs one of the functions defined in content.js inside one frame of the tab
// (0 = top frame), injecting content.js there first if needed.
async function inPage(tab, method, params, frameId = 0) {
  const opts = { frameId, runAt: 'document_end' };
  let res;
  try {
    const [state] = await scriptIn(tab.id, { ...opts, code: '[typeof window.__fcb === "object", typeof window.__fcbHooks === "object"]' });
    // about:addons answers [undefined] instead of refusing: nothing ran there.
    if (!Array.isArray(state)) throw new Error('This page cannot be scripted (Firefox ran nothing in it).');
    if (claudeTabs.has(tab.id) && !(state && state[1])) {
      await browser.tabs.executeScript(tab.id, { ...opts, file: '/hooks.js' });
      // On at once: waiting for its own question to be answered could let a
      // dialog from this very call open as a real (blocking) one.
      await browser.tabs.executeScript(tab.id, { ...opts, code: 'window.__fcbHooks && window.__fcbHooks.activate()' });
    }
    if (!(state && state[0])) await browser.tabs.executeScript(tab.id, { ...opts, file: '/content.js' });
    [res] = await scriptIn(tab.id, {
      ...opts,
      code: `window.__fcb.call(${JSON.stringify(method)}, ${JSON.stringify(params || {})}, ${frameNum(tab.id, frameId)})`,
    });
  } catch (e) {
    if (frameId) throw Object.assign(new Error(String(e && e.message || e)), { frameUnreachable: true });
    throw friendlyScriptError(e, tab);
  }
  if (res && typeof res === 'object' && res.__error) throw new Error(res.__error);
  return res;
}

// ---------------------------------------------------------------- frames
// Cross-origin frames get content.js of their own. Their refs look like
// ref_f<frameId>_<n>, so actions by ref go straight to that frame.

const FRAME_TIMEOUT_MS = 3000; // a frame that does not answer is skipped
const MAX_FRAMES = 30;         // per read, against pages full of ad frames
const MAX_FRAME_DEPTH = 5;
const frameParents = new Map(); // tabId -> Map(frameId -> parent frameId)
// Frame ids of out-of-process frames are huge (e.g. 17179869187), so refs carry
// a short per-tab number instead: tabId -> { num: Map(frameId -> n), id: Map(n -> frameId) }.
const frameNums = new Map();

browser.tabs.onRemoved.addListener(id => { frameParents.delete(id); frameNums.delete(id); });

function frameNum(tabId, frameId) {
  if (!frameId) return 0;
  let t = frameNums.get(tabId);
  if (!t) frameNums.set(tabId, t = { num: new Map(), id: new Map() });
  let n = t.num.get(frameId);
  if (n == null) {
    n = t.num.size + 1;
    t.num.set(frameId, n);
    t.id.set(n, frameId);
  }
  return n;
}

// The frame that owns a ref (0 = top frame).
function frameOfRef(tabId, ref) {
  const m = /^ref_f(\d+)_\d+$/.exec(String(ref || ''));
  if (!m) return 0;
  const t = frameNums.get(tabId);
  const id = t && t.id.get(Number(m[1]));
  if (id == null) throw new Error(`Element ${ref} is gone (the page changed or reloaded). Call read_page or find again.`);
  return id;
}

function noteParent(tabId, frameId, parentId) {
  if (!frameParents.has(tabId)) frameParents.set(tabId, new Map());
  frameParents.get(tabId).set(frameId, parentId);
}

function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => { throw new Error('frame did not answer'); })]);
}

// inPage in a child frame, for reads: gives up on frames that are slow or
// can't be scripted (about:, Mozilla sites) and returns null.
async function inFrame(tab, method, params, frameId) {
  try { return await withTimeout(inPage(tab, method, params, frameId), FRAME_TIMEOUT_MS); } catch (e) { return null; }
}

// Path of frame ids from the top frame down to frameId, or null. Rebuilds the
// parent map by asking each frame for its children when it is missing a link.
async function framePath(tab, frameId) {
  const walkUp = () => {
    const parents = frameParents.get(tab.id);
    const path = [frameId];
    for (let f = frameId; f !== 0; ) {
      f = parents && parents.get(f);
      if (f == null || path.length > MAX_FRAME_DEPTH + 1) return null;
      path.unshift(f);
    }
    return path;
  };
  let path = walkUp();
  if (path) return path;
  const queue = [0];
  for (let seen = 0; queue.length && seen < MAX_FRAMES; seen++) {
    const f = queue.shift();
    const kids = (await inFrame(tab, 'childFrames', {}, f)) || [];
    for (const k of kids) { noteParent(tab.id, k.frameId, f); queue.push(k.frameId); }
    if (kids.some(k => k.frameId === frameId)) break;
  }
  return walkUp();
}

// Where frameId's viewport starts in the top viewport, or null if unknown.
async function frameOrigin(tab, frameId) {
  const path = await framePath(tab, frameId);
  if (!path) return null;
  const o = { x: 0, y: 0 };
  for (let i = 0; i + 1 < path.length; i++) {
    const r = await inFrame(tab, 'revealFrame', { frameId: path[i + 1] }, path[i]);
    if (!r) return null;
    o.x += r.x;
    o.y += r.y;
  }
  return o;
}

// Runs an action in the frame that owns params.ref (top frame without a ref).
// When a frame answers { __forward } (a coordinate or the focus lies inside a
// cross-origin child frame), repeats the call there with the coordinate
// translated. Returns the result, the frame that ran it, and that frame's
// origin in the top viewport when known from forwarding.
// The one visible cross-origin frame (nested ones too) where method finds a
// match: { ref, note }, or null when none does. Asked only once the top page has
// no match: "Type your message" and "Send" of an AI chat in a frame failed by
// name although find listed them (seen 7 times, 2026-12-21/22).
async function inFramesToo(tab, method, params) {
  const kidsOf = async id => ((await inFrame(tab, 'childFrames', {}, id)) || []).filter(f => f.visible).map(f => ({ id: f.frameId, parent: id }));
  const hits = [];
  let err = null, seen = 0;
  // Level by level, each level's frames at once: one that hangs costs its timeout only.
  for (let level = await kidsOf(0), depth = 1; level.length && depth <= MAX_FRAME_DEPTH && seen < MAX_FRAMES; depth++) {
    level = level.slice(0, MAX_FRAMES - seen);
    seen += level.length;
    level = (await Promise.all(level.map(async f => {
      noteParent(tab.id, f.id, f.parent);
      try {
        const hit = await withTimeout(inPage(tab, method, params, f.id), FRAME_TIMEOUT_MS);
        hits.push({ ...hit, id: f.id });
      } catch (e) {
        // Several matches there, or nth out of range: worth saying if no frame has one.
        if (/Pass nth|is out of range/.test(e.message || '')) err = err || e;
      }
      return kidsOf(f.id);
    }))).flat();
  }
  if (hits.length > 1) throw new Error(`Not on the page itself, but ${hits.length} embedded frames have a match: ${hits.map(h => h.ref).join(', ')}. Use find to tell them apart, then pass the ref.`);
  if (!hits.length && err) throw err;
  if (!hits.length) return null;
  // Which site's frame: an ad's "Close" is not the page's.
  const site = await inFrame(tab, 'frameSite', {}, hits[0].id);
  return { ref: hits[0].ref, note: `${hits[0].note || ''}\n(Not on the page itself: this one is in an embedded frame${site && site.host ? ' of ' + site.host : ''}.)` };
}

// click/hover/type/form_input by { name, role, nth } instead of a ref: the top
// page (with its same-origin frames) resolves it to a ref first, then the
// cross-origin frames.
// Returns a note for the reply ('' mostly): which of several matches was taken.
async function refByName(tab, p, edit = false) {
  const bySel = p.selector != null && p.selector !== '';
  if (p.ref || p.coordinate) { delete p.selector; return ''; }
  if (bySel) {
    const q = { selector: p.selector, nth: p.nth, edit };
    let r;
    try {
      r = await inPage(tab, 'bySelector', q, 0);
    } catch (e) {
      if (!/^No visible /.test(e.message)) throw e;
      r = await inFramesToo(tab, 'bySelector', q);
      if (!r) throw e;
    }
    p.ref = r.ref;
    delete p.selector;
    return r.note || '';
  }
  if (p.name == null) return '';
  if (String(p.name).trim() === '') throw new Error('name is empty: pass the control\'s accessible name, or a ref.');
  // A control that appears a moment later (a menu or list still opening after
  // the previous step) is looked for again for up to 1 s, on this page's timers.
  const start = Date.now();
  for (;;) {
    try {
      const r = await inPage(tab, 'byName', { name: p.name, role: p.role, nth: p.nth }, 0);
      p.ref = r.ref;
      return r.note || '';
    } catch (e) {
      if (!/^No visible /.test(e.message)) throw e;
      const r = await inFramesToo(tab, 'byName', { name: p.name, role: p.role, nth: p.nth });
      if (r) { p.ref = r.ref; return r.note; }
      if (Date.now() - start > 1000) throw e;
      await sleep(150);
    }
  }
}

// The frame the last targeted action (a ref, coordinate, name or selector)
// ran in, per tab. A scripted click in a cross-origin frame does not make that
// frame the top page's active element, so "click, then type with no target"
// on TipTap's demo (editor in a cross-origin frame) typed into the top page's
// body and failed (0.1.35 live check). A target-less type or key starts there.
const lastActFrame = new Map(); // tabId -> frameId

// Main-frame redirects per tab since the last navigate, to tell a real
// redirect (a sign-in page on another site) from a late navigation by the page
// being left: navigate to example.com straight after BBC News ended on
// bbc.co.uk 9 of 10 times in one run, with no warning (0.1.35 live check).
const mainRedirects = new Map(); // tabId -> [{ from, to }]
browser.webRequest.onBeforeRedirect.addListener(d => {
  const l = mainRedirects.get(d.tabId);
  if (l && d.redirectUrl && d.redirectUrl !== d.url) l.push({ from: d.url, to: d.redirectUrl });
}, { urls: ['<all_urls>'], types: ['main_frame'] });
browser.tabs.onRemoved.addListener(id => { mainRedirects.delete(id); });
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
const sameSite = (a, b) => !!a && !!b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));
// Whether the redirects seen lead from the address asked for to the one reached.
function redirectedTo(tabId, asked, reached) {
  const chain = mainRedirects.get(tabId) || [];
  // host without www + path without a trailing slash: http -> https and
  // www hops count as the same address.
  const key = u => { try { const x = new URL(u); return x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/$/, ''); } catch (e) { return String(u); } };
  let at = asked;
  for (let i = 0; i < 20; i++) {
    const hop = chain.find(r => key(r.from) === key(at));
    if (!hop) break;
    at = hop.to;
    if (sameSite(hostOf(at), hostOf(reached))) return true;
  }
  return false;
}
browser.tabs.onUpdated.addListener((id, info) => { if (info.status === 'loading') { lastActFrame.delete(id); actingFrame.delete(id); } }, { properties: ['status'] });
browser.tabs.onRemoved.addListener(id => { lastActFrame.delete(id); });

async function routed(tab, method, params) {
  let frameId = frameOfRef(tab.id, params.ref);
  const targeted = params.ref != null || params.coordinate != null;
  let fromLast = false;
  if (!targeted && (method === 'type' || method === 'key') && lastActFrame.get(tab.id)) {
    frameId = lastActFrame.get(tab.id);
    fromLast = true;
  }
  let origin = frameId ? null : { x: 0, y: 0 };
  for (let hop = 0; hop <= MAX_FRAME_DEPTH; hop++) {
    let res;
    await checkFramePolicy(tab, method, frameId);
    if (method !== 'hover' && method !== 'scroll') actingFrame.set(tab.id, frameId); // before it runs: its file may come first
    try {
      res = await inPage(tab, method, params, frameId);
    } catch (e) {
      // The remembered frame is gone, or has no field in focus any more: the
      // top page decides, as before.
      if (fromLast && hop === 0 && (e.frameUnreachable || /is not a text field/.test(e.message || ''))) {
        fromLast = false;
        lastActFrame.delete(tab.id);
        frameId = 0;
        origin = { x: 0, y: 0 };
        hop = -1;
        continue;
      }
      if (e.frameUnreachable) {
        throw new Error(`${params.ref ? 'Element ' + params.ref + ' is gone' : 'Could not reach the frame there'} (its frame changed, closed or cannot be scripted). Call read_page or find again.`);
      }
      throw e;
    }
    const fw = res && typeof res === 'object' && res.__forward;
    if (!fw) {
      if (targeted) lastActFrame.set(tab.id, frameId);
      return { res, frameId, origin };
    }
    noteParent(tab.id, fw.frameId, frameId);
    if (origin) origin = { x: origin.x + (fw.ox || 0), y: origin.y + (fw.oy || 0) };
    frameId = fw.frameId;
    if (fw.coordinate) params = { ...params, coordinate: fw.coordinate };
  }
  throw new Error('Too many nested frames.');
}

// Text of a click/hover result, with frame-local coordinates turned into
// top-level ones.
async function actionText(tab, r) {
  const { res, frameId } = r;
  if (!res || typeof res !== 'object') return String(res);
  let text = res.text;
  if (frameId && Array.isArray(res.pos)) {
    const o = r.origin || await frameOrigin(tab, frameId);
    const [x, y] = res.pos;
    const local = `at (${Math.round(x)}, ${Math.round(y)})`;
    text = o ? text.replace(local, `at (${Math.round(x + o.x)}, ${Math.round(y + o.y)})`) : text.replace(local, local + ' inside a frame');
  }
  return text;
}

// Outline of frameId (from ref_id when given), with every cross-origin frame
// in it replaced by that frame's own outline. clip: see content.js offscreen().
async function fullOutline(tab, params, frameId, clip, budget) {
  const res = frameId === 0
    ? await inPage(tab, 'outline', params, 0)
    : await inFrame(tab, 'outline', { ...params, clip }, frameId);
  if (!res) return { lines: [], truncated: false };
  if (budget.vw == null) { budget.vw = res.vw; budget.vh = res.vh; }
  const lines = [];
  let truncated = res.truncated;
  for (const line of res.lines) {
    const i = line.indexOf('\u0000');
    if (i < 0) { lines.push(line); continue; }
    const child = Number(line.slice(i + 1));
    noteParent(tab.id, child, frameId);
    if (budget.frames-- <= 0 || budget.depth <= 0) continue;
    const f = res.frames[child];
    const sub = { ...budget, depth: budget.depth - 1 };
    const inner = await fullOutline(tab, { ...params, ref_id: undefined, selector: undefined, match: undefined, withHeader: false }, child,
      { x: (clip ? clip.x : 0) + f.x, y: (clip ? clip.y : 0) + f.y, w: budget.vw, h: budget.vh }, sub);
    budget.frames = sub.frames;
    const indent = line.slice(0, i);
    for (const l of inner.lines) lines.push(indent + l);
    truncated = truncated || inner.truncated;
  }
  return { lines, truncated, head: res.head, vw: res.vw, vh: res.vh };
}

// read_page and find: the outline of the page (or of ref_id) across frames,
// from line offset, as much as fits in max_chars. total: the outline's line
// count, or null when the walk stopped early (more lines follow).
// Fast path: the top frame alone is walked only as far as this part needs, so
// a 400k-char page costs what 40k chars cost. A cross-origin frame stops it
// (its lines are spliced in here, which shifts the numbering): then the whole
// outline is built across frames (up to FULL_OUTLINE_CHARS) and sliced.
const FULL_OUTLINE_CHARS = 2000000;
async function pageOutline(tab, { filter, ref_id, max_chars, viewport_only, textRefs, offset, query, selector, match }) {
  const params = { filter, ref_id, max_chars: FULL_OUTLINE_CHARS, viewport_only, textRefs, query, selector, match, withHeader: true };
  const frameId = frameOfRef(tab.id, ref_id);
  const limit = Number(max_chars) || 40000;
  const budget = { frames: MAX_FRAMES, depth: MAX_FRAME_DEPTH };
  let res, head;
  if (!frameId) {
    const from = Math.max(0, Math.floor(Number(offset) || 0));
    const fast = await inPage(tab, 'outline', { ...params, max_chars: limit, skip: from, abortOnFrame: true }, 0);
    if (!fast.aborted) {
      return { head: fast.head, lines: fast.lines, truncated: fast.truncated, from: fast.total == null ? from : Math.min(from, fast.total), total: fast.total };
    }
    res = await fullOutline(tab, params, 0, null, budget);
    head = fast.head; // the first call already reported (drained) the page's dialogs
  } else {
    // ref_id inside a frame: the header (and viewport) still describe the tab.
    const top = await inPage(tab, 'header', {}, 0);
    const o = (await frameOrigin(tab, frameId)) || { x: 0, y: 0 };
    Object.assign(budget, { vw: top.vw, vh: top.vh });
    res = await fullOutline(tab, params, frameId, { x: o.x, y: o.y, w: top.vw, h: top.vh }, budget);
    if (!res.head) throw new Error(`Element ${ref_id} is gone (its frame changed or closed). Call read_page or find again.`);
    head = top.head;
  }
  const total = res.lines.length;
  const from = Math.min(Math.max(0, Math.floor(Number(offset) || 0)), total);
  let size = 0, end = total;
  for (let i = from; i < total; i++) {
    size += res.lines[i].length + 1;
    if (size > limit) { end = Math.max(i, from + 1); break; } // at least one line, so paging always moves on
  }
  return { head, lines: res.lines.slice(from, end), truncated: res.truncated || end < total, from, total };
}

// Starts watching a tab for a page load; resolves when it finishes or times out.
// notBlank: a page other than about:blank is on its way, so a "complete"
// while the tab still shows about:blank does not count.
// watchUrl: the address being opened. If Firefox downloads it instead of
// showing it (a PDF set to "save" in the user's profile, an attachment), the
// download is cancelled and erased, so no Save-As dialog opens on the user's
// screen, and the wait ends at once with { download } instead of running into
// the timeout on about:blank.
function loadWaiter(tabId, timeoutMs = 20000, notBlank = false, watchUrl = null) {
  return new Promise(resolve => {
    const start = Date.now();
    let sawLoading = false;
    let done = false;
    let download = null;
    const finish = () => {
      if (done) return;
      done = true;
      browser.tabs.onUpdated.removeListener(listener);
      if (watchUrl && browser.downloads) browser.downloads.onCreated.removeListener(onDownload);
      if (watchUrl && fileWaiters.get(tabId) === onFile) fileWaiters.delete(tabId);
      clearInterval(poll);
      clearTimeout(timer);
      resolve(download ? { download } : undefined);
    };
    const onDownload = item => {
      if (done || !watchUrl || (item.url !== watchUrl && item.finalUrl !== watchUrl)) return;
      download = { url: item.url, mime: item.mime || '', name: String(item.filename || '').split(/[\\/]/).pop() };
      browser.downloads.cancel(item.id).then(() => browser.downloads.erase({ id: item.id })).catch(() => {});
      finish();
    };
    if (watchUrl && browser.downloads) browser.downloads.onCreated.addListener(onDownload);
    // The usual case: onFileHeaders cancelled the response before Firefox
    // decided anything, and the file waits in mainFrameFiles to be saved.
    const onFile = f => {
      if (done) return;
      download = { url: f.href, mime: f.type, name: f.name, taken: true };
      finish();
    };
    if (watchUrl) fileWaiters.set(tabId, onFile);
    const blank = t => notBlank && t && /^about:blank$/i.test(t.url || '');
    const listener = (id, info, tab) => {
      if (id !== tabId) return;
      if (blank(tab)) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && (sawLoading || Date.now() - start > 300)) finish();
    };
    browser.tabs.onUpdated.addListener(listener);
    const poll = setInterval(async () => {
      try {
        if (loadErrors.has(tabId)) { finish(); return; } // no page is coming
        const t = await browser.tabs.get(tabId);
        if (blank(t)) return;
        if (t.status === 'loading') sawLoading = true;
        const elapsed = Date.now() - start;
        if (t.status === 'complete' && ((sawLoading && elapsed > 300) || elapsed > 2500)) finish();
      } catch (e) {
        finish();
      }
    }, 300);
    const timer = setTimeout(finish, timeoutMs);
  });
}

// The reply note when an address turned out to be a file Firefox downloads.
function fileNote(d) {
  const what = `${redactUrl(d.url)} is a file (${d.mime || 'unknown type'}${d.name ? ', ' + d.name : ''}), not a page, so the tab did not change. `;
  return d.taken
    ? what + "Firefox's download and its Save-As dialog were skipped; the bridge saved the file itself (see the Download line)."
    : what + "Firefox's own download was cancelled (no Save-As dialog). To get the file, use download with this url; it is saved to Downloads\\Claude downloads.";
}

// navigate/tabs_create reply for an address that was a file: the tab summary,
// the note, and (when onFileHeaders took it) the file itself for the server.
async function fileReply(tab, d) {
  const text = JSON.stringify({ ...tabSummary(tab), note: fileNote(d) }, null, 1);
  return d.taken ? withPageFiles(tab, text) : text;
}

// Puts one of Claude's tabs into its session's tab group ("Claude · <session>",
// or plain "Claude" without a session) in Claude's window.
async function addToClaudeGroup(tab, sessionId) {
  if (!browser.tabs.group) return;
  if (!Object.values(claudeWindowIds).includes(tab.windowId)) return; // never group inside the user's windows
  const key = sessionId || '';
  try {
    // A new group goes into the *current* window unless windowId is given,
    // which would drag Claude's tab into the user's window.
    const fresh = { tabIds: [tab.id], createProperties: { windowId: tab.windowId } };
    if (!claudeGroups.has(tab.windowId)) claudeGroups.set(tab.windowId, new Map());
    const groups = claudeGroups.get(tab.windowId);
    let groupId = groups.get(key);
    try {
      groupId = await browser.tabs.group(groupId != null ? { tabIds: [tab.id], groupId } : fresh);
    } catch (e) {
      groupId = await browser.tabs.group(fresh);
    }
    const isNew = groups.get(key) !== groupId;
    groups.set(key, groupId);
    if (browser.tabGroups && browser.tabGroups.update) {
      const e = sessionId && sessions.get(sessionId);
      await browser.tabGroups.update(groupId, { title: groupTitle(sessionId), color: e ? e.color : 'orange' });
    }
    if (isNew) await saveClaudeWindows();
  } catch (e) {
    console.warn('[claude-bridge] tab grouping failed:', e);
  }
}

// Claude works in windows of its own (one normal, one private), so the user can
// keep using theirs. They get a fixed page viewport instead of copying the size
// of the user's window: a 2880 px wide viewport made every screenshot and page
// outline several times bigger, and pages laid out unlike a usual desktop.
const VIEWPORT = { width: 1280, height: 800 };
const claudeWindowIds = { normal: null, private: null };
const fitted = new Set(); // windows already resized to VIEWPORT

browser.windows.onRemoved.addListener(id => {
  for (const k of Object.keys(claudeWindowIds)) if (claudeWindowIds[k] === id) claudeWindowIds[k] = null;
  claudeGroups.delete(id);
  fitted.delete(id);
});

async function claudeWindow(kind) {
  const id = claudeWindowIds[kind];
  if (id == null) return adoptSavedWindow(kind);
  try {
    return await browser.windows.get(id);
  } catch (e) {
    claudeWindowIds[kind] = null;
    return null;
  }
}

// ---------------------------------------------------------------- idle cleanup
// Claude's tabs close by themselves once the bridge has had no command for
// idleCloseMs, so a session that forgot to close them (or was cut off) does
// not leave its window behind; the window closes with its last tab. Only tabs
// Claude opened that are still in Claude's windows are closed, never the tab
// the user is looking at (the active tab of the focused window), and nothing
// is closed while the bridge is paused or a command is running.
const IDLE_CLOSE_MS = 15 * 60 * 1000;
let idleCloseMs = IDLE_CLOSE_MS;
let lastActivity = Date.now();
let inFlight = 0;
let idleTimer = null;
const autoClosed = new Set(); // tab ids closed here, for a clearer error later

function scheduleIdleCheck() {
  clearInterval(idleTimer);
  idleTimer = setInterval(closeIdleTabs, Math.min(60000, Math.max(1000, Math.round(idleCloseMs / 4))));
}

// Idle time of the activity a tab belongs to: its session's last command, or
// any command for tabs without a session (also while a session that owned the
// tab has not reconnected since an add-on reload).
function idleFor(tabId, now) {
  const e = sessions.get(tabOwner.get(tabId));
  return now - (e ? e.lastSeen : lastActivity);
}

async function closeIdleTabs() {
  if (!enabled || inFlight > 0) return;
  const now = Date.now();
  const ids = [];
  for (const kind of Object.keys(claudeWindowIds)) {
    const win = await claudeWindow(kind); // also re-adopts a saved window after an add-on reload
    if (!win) continue;
    for (const t of await browser.tabs.query({ windowId: win.id })) {
      if (claudeTabs.has(t.id) && !(win.focused && t.active) && idleFor(t.id, now) >= idleCloseMs) ids.push(t.id);
    }
  }
  if (!ids.length || inFlight > 0) return;
  for (const id of ids) autoClosed.add(id);
  while (autoClosed.size > 500) autoClosed.delete(autoClosed.values().next().value);
  try {
    await browser.tabs.remove(ids);
  } catch (e) {
    console.warn('[claude-bridge] idle cleanup failed:', e);
  }
}

// Claude's window ids are saved so that an add-on update or reload keeps using
// the same window instead of opening another one.
async function saveClaudeWindows() {
  const data = {};
  for (const [kind, windowId] of Object.entries(claudeWindowIds)) {
    const groups = windowId != null && claudeGroups.get(windowId);
    if (!groups || !groups.size) continue;
    // groupId: any one group, to recognize the window; groups: every session's group.
    const all = {};
    for (const [key, gid] of groups) all[gid] = key ? { session: key, label: (sessions.get(key) || {}).label || '' } : { session: '' };
    data[kind] = { windowId, groupId: groups.values().next().value, groups: all };
  }
  try { await browser.storage.local.set({ claudeWindows: data }); } catch (e) { /* storage unavailable */ }
}

// Re-adopts the saved window, once per add-on start. Window and group ids are
// reused after a browser restart, so it only trusts the saved window if that
// window still holds the saved group, titled "Claude", and is of the right kind.
const adoptTried = new Set();
async function adoptSavedWindow(kind) {
  if (adoptTried.has(kind) || !browser.tabGroups || !browser.tabGroups.get) return null;
  adoptTried.add(kind);
  try {
    const { claudeWindows } = await browser.storage.local.get('claudeWindows');
    const saved = claudeWindows && claudeWindows[kind];
    if (!saved) return null;
    const isClaude = g => g && g.windowId === saved.windowId && /^Claude( · |$)/.test(g.title || '');
    const [win, group] = await Promise.all([browser.windows.get(saved.windowId), browser.tabGroups.get(saved.groupId)]);
    if (!isClaude(group) || !!win.incognito !== (kind === 'private')) return null;
    claudeWindowIds[kind] = win.id;
    const groups = new Map();
    const owners = new Map(); // group id -> session id
    const savedGroups = saved.groups || { [saved.groupId]: { session: '' } };
    for (const [gid, info] of Object.entries(savedGroups)) {
      let g = null;
      try { g = await browser.tabGroups.get(Number(gid)); } catch (e) { /* closed */ }
      if (!isClaude(g)) continue;
      const key = (info && info.session) || '';
      groups.set(key, g.id);
      owners.set(g.id, key);
      // The session comes back with its next command; until then its tabs keep
      // its label and count as idle from now.
      if (key && !sessions.has(key)) sessions.set(key, { label: info.label || 'session', color: GROUP_COLORS[sessions.size % GROUP_COLORS.length], lastSeen: Date.now() });
    }
    claudeGroups.set(win.id, groups);
    for (const t of await browser.tabs.query({ windowId: win.id })) {
      if (!owners.has(t.groupId)) continue;
      claudeTabs.add(t.id);
      noteHookSite(t.id, t.url);
      if (owners.get(t.groupId)) tabOwner.set(t.id, owners.get(t.groupId));
    }
    syncHooks();
    return win;
  } catch (e) {
    return null; // window or group gone
  }
}

function fitScreen(width, height) {
  const sw = screen.availWidth, sh = screen.availHeight;
  return {
    width: Math.round(sw > 0 ? Math.min(width, sw) : width),
    height: Math.round(sh > 0 ? Math.min(height, sh) : height),
  };
}

// Opens Claude's window behind the user's current one (unless focus is asked
// for) and returns its first tab. kind is 'normal' or 'private'.
async function openClaudeWindow(url, focus, kind) {
  let prev = null;
  try { prev = await browser.windows.getLastFocused(); } catch (e) { /* none */ }
  // A first guess at the outer size (toolbars ~110 px); fitViewport() measures and corrects it.
  const opts = { url: url || 'about:blank', type: 'normal', ...fitScreen(VIEWPORT.width + 16, VIEWPORT.height + 110) };
  if (kind === 'private') opts.incognito = true;
  let win;
  try {
    win = await browser.windows.create({ ...opts, focused: focus });
  } catch (e) {
    win = await browser.windows.create(opts); // older Firefox rejects focused:false
  }
  claudeWindowIds[kind] = win.id;
  if (!focus && prev && prev.id !== win.id) {
    try { await browser.windows.update(prev.id, { focused: true }); } catch (e) { /* closed */ }
  }
  const [tab] = win.tabs && win.tabs.length ? win.tabs : await browser.tabs.query({ windowId: win.id });
  return tab;
}

// Resizes one of Claude's windows once, so its page viewport is VIEWPORT. Toolbar
// height, borders and page zoom differ per setup, so it measures a loaded page.
async function fitViewport(tab) {
  if (fitted.has(tab.windowId) || !Object.values(claudeWindowIds).includes(tab.windowId)) return;
  let vp;
  try { vp = await inPage(tab, 'viewport', {}); } catch (e) { return; } // not scriptable: retry on a later page
  fitted.add(tab.windowId);
  let zoom = 1;
  try { zoom = await browser.tabs.getZoom(tab.id); } catch (e) { /* keep 1 */ }
  // Two passes: on a visible window the first resize can land a few px off
  // (toolbars reflow, the size arrives in steps), so measure and correct once more.
  for (let pass = 0; pass < 2; pass++) {
    const dw = (VIEWPORT.width - vp.width) * zoom, dh = (VIEWPORT.height - vp.height) * zoom;
    if (Math.abs(dw) < 4 && Math.abs(dh) < 4) return;
    try {
      const win = await browser.windows.get(tab.windowId);
      if (win.state !== 'normal') return; // the user maximized it: leave it alone
      await browser.windows.update(win.id, fitScreen(win.width + dw, win.height + dh));
      // The resize lands a little after update() resolves: wait until the size
      // stops changing, so the caller (and the next pass) sees the final one.
      let last = vp;
      for (let i = 0, still = 0; i < 30 && still < 3; i++) {
        await sleep(50);
        const now = await inPage(tab, 'viewport', {});
        still = now.width === last.width && now.height === last.height && (now.width !== vp.width || now.height !== vp.height) ? still + 1 : 0;
        last = now;
      }
      vp = last;
    } catch (e) { return; /* window closed meanwhile */ }
  }
}

function tabSummary(t) {
  const s = { tabId: t.id, title: t.title, url: t.url };
  if (t.incognito) s.private = true;
  return s;
}

// After the load event a single-page app often still draws its view (X shows
// a spinner, then the timeline): the first read_page saw a skeleton. Waits
// while a loading indicator is in the viewport, or while the page shows
// little text and still loads data or changes its DOM, up to RENDER_MAX_MS.
// A finished page costs one quick check.
const RENDER_MAX_MS = 4000;
const RENDER_TEXT = 400;      // chars of text: past this the view is drawn
const RENDER_QUIET_MS = 300;  // DOM quiet this long: done drawing
// quick: one look only, for the title. The caller waits for its own condition
// (wait_for) instead: on three app sites (Intercom, fxreplay, an admin dashboard) the render wait ran
// into its 4 s cap first and the condition after it (0.1.35 live check).
async function settleRender(tab, quick = false) {
  const start = Date.now();
  let waited = false;
  let s = null;
  for (;;) {
    try { s = await inPage(tab, 'renderState', {}, 0); } catch (e) { return null; } // not scriptable (about:, PDF viewer)
    if (!s) return null;
    const log = netLogs.get(tab.id);
    const loading = !!(log && log.pending && [...log.pending.values()].some(e => e.type !== 'main_frame' && e.type !== 'beacon' && e.type !== 'ping' && e.type !== 'websocket'));
    const quiet = s.quietMs == null || s.quietMs >= RENDER_QUIET_MS;
    let done;
    if (s.busy) done = false;
    else if (s.text >= RENDER_TEXT) done = !waited || quiet; // drawn; once waiting, let it finish
    // An app's main region still (nearly) empty: its data request may not be
    // in flight yet at the first look, so look again after a quiet period.
    else if (s.mainEmpty) done = waited && !loading && (quiet || Date.now() - start > 1000); // a ticker never goes quiet: at most ~1 s more
    else done = !loading && (quiet || !waited); // a small static page (example.com) needs no wait
    if (done) break;
    if (quick) return { titleOnly: true, title: s.title, skipped: true };
    if (Date.now() - start >= RENDER_MAX_MS) {
      return { waitedMs: Date.now() - start, note: `The page was still ${s.busy ? 'showing a loading indicator' : 'loading'} after ${RENDER_MAX_MS / 1000} s; wait for text or a selector before reading it.` };
    }
    waited = true;
    await sleep(100);
  }
  // Always with the title as the page has it: page state is read in the page,
  // Firefox's copy on the tab is a moment behind.
  return waited ? { waitedMs: Date.now() - start, title: s.title } : { titleOnly: true, title: s.title };
}

// Titles a page shows before it names its view, learned by watching: Gmail is
// drawn and quiet with the title "Gmail", and sets the inbox's title about
// 1.2 s after the start of the load, whenever the load itself ended. Fast
// loads answered before that (4 of 12 replies, 0.1.32 live check), and no
// state of the page told the two apart. So: when a tab's title changes within
// 3 s of a reply that gave another one for the same address, the replied title
// is that address's placeholder, and the next reply that meets it waits for
// the real one (up to 1.5 s). A placeholder that then stays is forgotten.
const placeholders = new Map(); // origin + path -> title
const lastReply = new Map();    // tabId -> { key, title, at }
const titleKey = u => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin + x.pathname : ''; } catch (e) { return ''; } };
browser.storage.local.get('placeholders').then(v => {
  for (const [k, t] of Object.entries((v && v.placeholders) || {})) if (!placeholders.has(k)) placeholders.set(k, t);
}, () => {});
const savePlaceholders = () => browser.storage.local.set({ placeholders: Object.fromEntries([...placeholders].slice(-200)) }).catch(() => {});
browser.tabs.onUpdated.addListener((id, info, tab) => {
  const l = lastReply.get(id);
  if (!l) return;
  // A new load changes the tab's title too (to the address, then the new
  // page's): only a change inside the document that was answered for counts.
  if (info.status === 'loading' || info.url) { lastReply.delete(id); return; }
  if (!info.title || tab.status !== 'complete') return;
  if (Date.now() - l.at > 3000 || titleKey(tab.url) !== l.key) { lastReply.delete(id); return; }
  if (info.title !== l.title) { placeholders.set(l.key, l.title); lastReply.delete(id); savePlaceholders(); }
}, { properties: ['title', 'status', 'url'] });
browser.tabs.onRemoved.addListener(id => { lastReply.delete(id); });
async function realTitle(tabId, url, s) {
  const key = titleKey(url);
  if (!key || !s.title) return;
  if (placeholders.get(key) === s.title) {
    let now = s.title;
    for (let i = 0; i < 30 && now === s.title; i++) {
      await sleep(50);
      try { [now] = await browser.tabs.executeScript(tabId, { frameId: 0, runAt: 'document_start', code: 'document.title' }); } catch (e) { break; }
    }
    if (now && now !== s.title) s.title = now;
    else { placeholders.delete(key); savePlaceholders(); }
  }
  lastReply.set(tabId, { key, title: s.title, at: Date.now() });
}

// tabSummary plus the render wait, for tabs_create and navigate.
async function loadedSummary(tabId, target = null, from = null, fromOrigin = null, quick = false) {
  let t = await browser.tabs.get(tabId);
  // A load that fails at once (no such host) leaves the tab on about:blank for
  // a moment, before Firefox reports the error and shows its error page.
  if (target && /^about:blank$/i.test(t.url || '') && !/^about:blank/i.test(target)) {
    for (let i = 0; i < 10 && !loadErrors.has(tabId); i++) {
      await sleep(100);
      t = await browser.tabs.get(tabId);
      if (!/^about:blank$/i.test(t.url || '')) break;
    }
  }
  const r = /^https?:/i.test(t.url || '') ? await settleRender(t, quick) : null;
  if (r) t = await browser.tabs.get(tabId);
  const s = tabSummary(t);
  // The page's own title, read in the page, and past a learned placeholder.
  if (r && r.title) s.title = r.title;
  if (r) await realTitle(tabId, t.url, s);
  if (r && !r.titleOnly) {
    s.rendered = `waited ${(r.waitedMs / 1000).toFixed(1)} s for the page to finish drawing`;
    if (r.note) s.note = r.note;
  }
  // Firefox can end the load (and show its error page) a moment BEFORE it
  // reports the error: 4 of 15 navigate replies to a dead address had no
  // loadError (0.1.27 live check), with the error page's title or still the
  // old page's. So a reply waits, up to 1 s, until the address either got an
  // answer or an error. A move inside the same document asks for nothing.
  const sameDoc = from && noHash(from) === noHash(target) && /#/.test(target);
  if (target && /^https?:/i.test(target) && !sameDoc && !loadErrors.has(tabId) && !loadAnswered.has(tabId)) {
    for (let i = 0; i < 20 && !loadErrors.has(tabId) && !loadAnswered.has(tabId); i++) {
      // A document a Service Worker answers reports no response (X, Gmail:
      // every navigate sat out the full second in 0.1.28). So the page is
      // asked itself: one that runs scripts and is not the page the tab came
      // from has loaded. Firefox's error page runs none.
      try {
        const cur = await browser.tabs.get(tabId);
        if (cur.status === 'complete' && /^https?:/i.test(cur.url || '')) {
          // fromOrigin: the old document's time origin, for a load of the
          // very address the tab is on (X: such a navigate sat out the second).
          const [[uri, origin]] = await browser.tabs.executeScript(tabId, { frameId: 0, runAt: 'document_start', code: '[document.documentURI, performance.timeOrigin]' });
          if (/^https?:/i.test(String(uri)) && (!from || noHash(uri) !== noHash(from) || (fromOrigin != null && origin !== fromOrigin))) break;
        }
      } catch (e) { /* the error page, or a page between two documents */ }
      await sleep(50);
    }
    t = await browser.tabs.get(tabId);
  }
  const failed = loadErrorText(t, target);
  if (failed) s.loadError = failed;
  return s;
}

function normalizeUrl(url) {
  url = String(url || '').trim();
  if (!url) throw new Error('url is required');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
  if (/^(data|file|javascript|chrome|resource):/i.test(url)) {
    throw new Error(`Firefox does not let add-ons open ${url.split(':')[0]}: addresses in a tab. Serve a local page over http instead (for example: python -m http.server in its folder, then http://127.0.0.1:8000/).`);
  }
  return url;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// A sleep for a hidden tab's content script, whose own timers Firefox
// stretches to 1 s (content.js nap).
browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'fcb-nap' || !sender.tab) return undefined;
  return sleep(Math.min(Math.max(Number(msg.ms) || 0, 0), 2000)).then(() => true);
});

// light: a Claude tab that does not load images, fonts or media (tabs_create
// and navigate {light}; read_pages by default). Page loads are 9% of the time
// real sessions spend in the bridge, and text is what most of them read.
const lightTabs = new Map(); // tabId -> listener
function setLight(tabId, on) {
  const had = lightTabs.get(tabId);
  if (on && !had) {
    const stop = () => ({ cancel: true });
    browser.webRequest.onBeforeRequest.addListener(stop, { urls: ['<all_urls>'], tabId, types: ['image', 'imageset', 'media', 'font'] }, ['blocking']);
    lightTabs.set(tabId, stop);
  } else if (!on && had) {
    browser.webRequest.onBeforeRequest.removeListener(had);
    lightTabs.delete(tabId);
  }
}
browser.tabs.onRemoved.addListener(id => setLight(id, false));
const lightNote = (tabId, s) => { if (s && typeof s === 'object' && lightTabs.has(tabId)) s.light = 'images, fonts and media are not loaded in this tab (light: false loads them again)'; return s; };

// After a click or key press: wait until the page stops changing (no DOM
// mutations for a moment, at most maxMs) instead of a fixed sleep, and if the
// action started a page load, wait for that load.
// Returns what the action changed in that frame (content.js watchReport), or
// null when the page went away (navigated) or did not answer.
// lateMs: when the DOM went quiet but nothing notable changed yet, keep
// watching up to this long (panels that animate in, toasts and tables that
// wait for a server reply), then settle again once something shows up.
const LATE_MS = 800;
// Default pause between the presses of key { repeat } (delay_ms overrides it).
const KEY_REPEAT_DELAY = 100;
// Pause between the combos of one key call, so the page can react (open a box, move focus).
const COMBO_GAP_MS = 20;
async function afterAction(tab, maxMs, quietMs, frameId = 0, lateMs = 0) {
  // The wait runs on this page's timers, not the tab's: Firefox clamps timers
  // in a tab that is not selected in its window to ~1 s, which made every
  // action there wait maxMs + 300 ms and lose its report (0.1.8). The page only
  // says how long its DOM has been quiet. If the action navigates, the page
  // goes away and the calls fail or find no __fcb: the report is then null.
  let rep = null;
  const start = Date.now();
  const n = frameNum(tab.id, frameId);
  const quick = async method => {
    const [r] = await browser.tabs.executeScript(tab.id, { frameId, code: `window.__fcb ? window.__fcb.call(${JSON.stringify(method)}, {}, ${n}) : null` });
    return r;
  };
  try {
    if (await quick('settleStart')) {
      // Sleep until the DOM would have been quiet long enough, then check.
      for (let wait = quietMs; ;) {
        const left = maxMs - (Date.now() - start);
        if (left <= 0) break;
        await sleep(Math.min(wait, left));
        const p = await quick('settlePoll');
        if (!p || p.__error || p.quietMs >= quietMs) break;
        wait = Math.max(10, quietMs - p.quietMs);
      }
      // A file the action produced (a download link) is its result: no need to
      // wait for a late panel (it cost a download click ~0.8 s, 0.1.24 check).
      const tookFile = () => mainFrameFiles.has(tab.id) || pageFileTabs.has(tab.id) || blockedFiles.has(tab.id);
      if (lateMs && !tookFile() && await quick('lateWanted')) {
        const until = Date.now() + lateMs;
        while (Date.now() < until) {
          await sleep(100);
          if (tookFile()) break;
          if (await quick('watchPending')) {
            // Something appeared: give it the normal quiet period to finish.
            for (let i = 0; i < 10; i++) {
              const p = await quick('settlePoll');
              if (!p || p.__error || p.quietMs >= quietMs) break;
              await sleep(Math.max(10, quietMs - p.quietMs));
            }
            break;
          }
        }
      }
      rep = await quick('settleEnd');
    }
  } catch (e) { /* the page navigated away mid-wait */ }
  try {
    const t = await browser.tabs.get(tab.id);
    if (t.status === 'loading') await loadWaiter(tab.id, 15000);
  } catch (e) { /* tab closed */ }
  return rep && typeof rep === 'object' && !rep.__error ? rep : null;
}

// The lines added to an action's reply: dialogs, page changes, new console
// errors and failed requests during the action, and a navigation.
async function changeText(tab, rep, started) {
  const out = [];
  let now = null;
  try { now = await browser.tabs.get(tab.id); } catch (e) { /* tab closed */ }
  const moved = now && now.url !== tab.url;
  if (rep) {
    for (const d of rep.dialogs || []) {
      out.push(`Dialog: ${d.type}(${JSON.stringify(d.message)}) was ${d.answer}.` +
        (d.type !== 'alert' && d.answer === 'dismissed' ? ` To ${d.type === 'prompt' ? 'answer it, repeat the action with dialog: "<text>"' : 'accept it, repeat the action with dialog: "accept"'}.` : ''));
    }
    // Removed elements with the same label (a desk reply box re-rendered: the
    // same textbox gone 4 times) collapse into one line with a count; their refs
    // are dead anyway. Added lines keep their refs, so they stay apart.
    const lines = [];
    const gone = new Map(); // label -> index in lines
    for (const l of rep.lines || []) {
      if (!l.startsWith('- ')) { lines.push(l); continue; }
      const key = l.replace(/\s*\[ref_(?:f\d+_)?\d+\]/g, '');
      if (gone.has(key)) { const i = gone.get(key); lines[i] = { key, n: (lines[i].n || 1) + 1 }; continue; }
      gone.set(key, lines.length);
      lines.push(l);
    }
    for (let i = 0; i < lines.length; i++) if (typeof lines[i] === 'object') lines[i] = `${lines[i].key} ×${lines[i].n}`;
    // X reports a route change as removed links only: that is a view switch too.
    if (moved && (lines.length > 6 || (lines.length >= 3 && lines.every(l => l.startsWith('- '))))) {
      // A single-page app switched views: the whole new view is "new", which
      // says nothing useful line by line.
      out.push(`Page changes: a new view loaded (${lines.length}+ elements changed); read_page or find to see it.`);
    } else if (lines.length) out.push('Page changes:\n' + lines.join('\n'));
    if (rep.errors) out.push(`Console: ${rep.errors} new error${rep.errors > 1 ? 's' : ''}: ${rep.lastError} (read_console for more)`);
  }
  const log = netLogs.get(tab.id);
  // Requests Firefox's tracking protection blocked, or the page aborted, are not the page failing.
  const failed = log ? log.entries.filter(e => e.t >= started && ((e.error && !/ABORT|TRACKING|BLOCKED/i.test(e.error)) || e.status >= 400)) : [];
  if (failed.length) {
    out.push(`Network: ${failed.length} failed request${failed.length > 1 ? 's' : ''}: ` +
      failed.slice(0, 2).map(e => `${e.status || e.error} ${e.method} ${e.url.slice(0, 120)}`).join('; ') +
      `${failed.length > 2 ? '; …' : ''} (read_network for more)`);
  }
  if (moved) out.push(`Now at: ${now.title} | ${now.url}`);
  return out.length ? '\n' + out.join('\n') : '';
}

// ---------------------------------------------------------------- failed exports
// A click asked for a file and the site answered 502 after 21 s; the wait ran
// its 200 s out and never said so (2026-12-21).
const NET_FAILED = e => (e.error && !/ABORT|TRACKING|BLOCKED/i.test(e.error)) || e.status >= 400;
const failLine = e => `${e.status || e.error} ${e.method} ${e.url.slice(0, 120)}`;
// The registrable part of a host, roughly: app.example.com and
// api.example.com are one site here, example.co.uk stays whole.
function baseHost(h) {
  const l = String(h || '').split('.');
  return /^[\d.]+$/.test(h) || l.length < 3 ? h : l.slice(l[l.length - 1].length === 2 && l[l.length - 2].length <= 3 ? -3 : -2).join('.');
}
// fetch/XHR calls the page (or a frame) made to its own site since the last action.
function ownCalls(tabId) {
  const log = netLogs.get(tabId), since = lastActStart.get(tabId);
  if (!log || !since) return { since: 0, list: [] };
  return { since, list: log.entries.filter(e => e.t >= since - 5 && e.type === 'xhr' && e.method !== 'OPTIONS' && e.doc && baseHost(hostOf(e.url)) === baseHost(e.doc)) };
}
const FAIL_NEAR_MS = 3000;  // a request this soon after the action is taken as its own
const FAIL_GRACE_MS = 5000; // time for the page to try again
// The failed request that means no file will come, or ''. Careful on purpose:
// it began right after the action, nothing begun with it is still running, the
// page did not ask the same address again, and no call of that moment that
// went through looks more like the export: any at all for a GET (it may be an
// avatar), and for a POST (it may be telemetry) one that began first or took longer.
function exportFailure(tabId) {
  const { since, list } = ownCalls(tabId);
  const near = list.filter(e => e.t - since <= FAIL_NEAR_MS);
  if (near.some(e => e.ms == null)) return '';
  const isGet = e => /^(GET|HEAD)$/i.test(e.method);
  const fine = near.filter(e => !NET_FAILED(e));
  const bad = near.filter(e => NET_FAILED(e) && (isGet(e) ? !fine.length : !fine.some(o => !isGet(o) && (o.t < e.t || o.ms > e.ms))));
  const e = bad[bad.length - 1];
  if (!e || Date.now() - (e.t + e.ms) < FAIL_GRACE_MS) return '';
  if (list.some(o => o !== e && o.url === e.url && o.t >= e.t + e.ms)) return '';
  return failLine(e);
}
function failedSinceAct(tabId) {
  const bad = ownCalls(tabId).list.filter(NET_FAILED);
  return bad.length ? `; failed requests since the action: ${bad.slice(-3).map(failLine).join('; ')}` : '';
}

// ---------------------------------------------------------------- trusted (OS) input
// click/key with trusted: true. The native host's helper (host/input.cs) sends
// real input with SendInput, so pages see isTrusted=true. The helper finds the
// window by a one-off token that is put in its title for the duration.

const hostInputs = new Map(); // rid -> { resolve, reject, timer }
let nextRid = 0;

function hostInput(line) {
  if (!port || !connected) return Promise.reject(new Error('The native bridge is not connected.'));
  const rid = ++nextRid;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { hostInputs.delete(rid); reject(new Error('Real input timed out.')); }, 25000);
    hostInputs.set(rid, { resolve, reject, timer });
    port.postMessage({ type: 'input', rid, line });
  });
}

function onInputResult(msg) {
  const w = hostInputs.get(msg.rid);
  if (!w) return;
  hostInputs.delete(msg.rid);
  clearTimeout(w.timer);
  if (msg.error != null) w.reject(new Error('Real input failed: ' + msg.error));
  else w.resolve(msg.result);
}

async function withWindowToken(windowId, fn) {
  const token = 'fcb' + Math.random().toString(36).slice(2, 10);
  await browser.windows.update(windowId, { titlePreface: `[${token}] ` });
  try {
    await sleep(120); // the OS window title follows a moment later
    return await fn(token);
  } finally {
    try { await browser.windows.update(windowId, { titlePreface: '' }); } catch (e) { /* window closed */ }
  }
}

const MOD_VK = { ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, option: 0x12, meta: 0x5b, cmd: 0x5b, win: 0x5b, super: 0x5b };
const KEY_VK = {
  enter: 13, return: 13, tab: 9, escape: 27, esc: 27, backspace: 8, delete: 46, del: 46, insert: 45, space: 32,
  arrowup: 38, up: 38, arrowdown: 40, down: 40, arrowleft: 37, left: 37, arrowright: 39, right: 39,
  home: 36, end: 35, pageup: 33, pagedown: 34,
};
for (let i = 1; i <= 12; i++) KEY_VK['f' + i] = 111 + i;
const hex = n => n.toString(16);

// "ctrl+a Backspace" -> helper steps (d = VK down, u = VK up, c = unicode char).
function keySteps(keys, repeat) {
  const combos = String(keys || '').trim().split(/\s+/).filter(Boolean);
  if (!combos.length) throw new Error('keys is required, e.g. "Enter" or "ctrl+a Backspace"');
  const n = Math.max(1, Math.min(Number(repeat) || 1, 100));
  const one = [];
  let printable = false;
  for (const combo of combos) {
    const parts = combo.split('+');
    const raw = parts.pop() || '+';
    const mods = parts.map(m => MOD_VK[m.toLowerCase()]);
    if (mods.some(m => m == null)) throw new Error(`Unknown modifier in "${combo}".`);
    const chord = mods.filter(m => m !== 0x10).length > 0; // ctrl/alt/meta: a shortcut, not text
    let main;
    if (KEY_VK[raw.toLowerCase()] != null) {
      main = ['d' + hex(KEY_VK[raw.toLowerCase()])];
      if (raw.toLowerCase() === 'space') printable = true;
    } else if ([...raw].length === 1) {
      const up = raw.toUpperCase();
      if (chord && /[A-Z0-9]/.test(up)) main = ['d' + hex(up.charCodeAt(0))];
      else {
        const ch = mods.includes(0x10) ? up : raw;
        main = [...ch].map(c => 'c' + hex(c.codePointAt(0)));
        if (ch.codePointAt(0) > 0xffff) throw new Error(`"${raw}" is outside the basic plane; use the type tool for it.`);
        printable = true;
      }
    } else {
      throw new Error(`Unknown key "${raw}".`);
    }
    const ups = main.filter(s => s[0] === 'd').map(s => 'u' + s.slice(1));
    one.push(...mods.map(m => 'd' + hex(m)), ...main, ...ups, ...mods.slice().reverse().map(m => 'u' + hex(m)));
  }
  const steps = [];
  for (let i = 0; i < n; i++) steps.push(...one);
  return { steps: steps.join(','), printable };
}

function modsArg(modifiers) {
  const s = String(modifiers || '').toLowerCase();
  const m = [];
  if (/ctrl|control/.test(s)) m.push('ctrl');
  if (/shift/.test(s)) m.push('shift');
  if (/alt|option/.test(s)) m.push('alt');
  if (/meta|cmd|win|super/.test(s)) m.push('meta');
  return m.length ? m.join('+') : '-';
}

async function trustedReport(tab, frameId) {
  try { return await withTimeout(inPage(tab, 'trustedReport', {}, frameId), 2000); } catch (e) { return null; }
}

async function trustedClick(tab, p, sessionId) {
  await browser.tabs.update(tab.id, { active: true });
  const r = await routed(tab, 'screenPoint', p);
  let [x, y] = r.res.pos;
  if (r.frameId) {
    const o = r.origin || await frameOrigin(tab, r.frameId);
    if (!o) throw new Error('Could not work out where that frame is on the page; try a coordinate click instead.');
    x += o.x;
    y += o.y;
  }
  const so = await inPage(tab, 'screenOrigin', {}, 0);
  const sx = Math.round((so.mx + x) * so.dpr), sy = Math.round((so.my + y) * so.dpr);
  const button = p.button || 'left';
  const btn = button === 'right' || button === 'middle' ? button : 'left';
  const count = button === 'double' ? 2 : button === 'triple' ? 3 : 1;
  const created = [];
  const onCreated = t => created.push(t);
  browser.tabs.onCreated.addListener(onCreated);
  const started = Date.now();
  let rep = null;
  try {
    await withWindowToken(tab.windowId, token => hostInput(`click ${token} ${sx} ${sy} ${btn} ${count} ${modsArg(p.modifiers)}`));
    rep = await afterAction(tab, 400, 120, r.frameId);
  } finally {
    browser.tabs.onCreated.removeListener(onCreated);
  }
  let text = await actionText(tab, { ...r, res: { text: `Clicked with real input ${r.res.text}${button !== 'left' ? ' [' + button + ']' : ''}`, pos: r.res.pos } });
  const tr = await trustedReport(tab, r.frameId);
  if (tr && tr.pointer) text += `. The page got a trusted pointerdown on ${tr.pointer.text}.`;
  else if (tr) text += '. Warning: the page reported no trusted pointerdown, so the click may have landed elsewhere; check with a screenshot.';
  else text += '. The page changed or navigated after the click.';
  const opened = await clickOpened(tab, created, []);
  for (const t of opened) adoptTab(t.id, sessionId);
  if (opened.length) text += `\nThe click opened ${opened.map(t => 'tab ' + t.id).join(', ')}.`;
  return text + await changeText(tab, rep, started);
}

// The tabs a click opened, out of every tab created while it ran: one whose
// opener is the clicked tab; else, with no opener, a popup window, or (when
// the page asked window.open for it) a tab in Claude's window or at the URL
// asked for. Any tab created anywhere was taken, so a tab the user or another
// session opened meanwhile became Claude's (2026-12-07 security review, run-2).
async function clickOpened(tab, created, requested) {
  const key = u => { try { return new URL(u).href.split('#')[0]; } catch (e) { return ''; } };
  const asked = new Set(requested.map(key).filter(Boolean));
  const out = [];
  for (const t of created) {
    if (t.openerTabId === tab.id) { out.push(t); continue; }
    if (t.openerTabId != null) continue;
    let cur = t, win = null;
    try { cur = await browser.tabs.get(t.id); win = await browser.windows.get(cur.windowId); } catch (e) { continue; }
    if ((win && win.type === 'popup') || (asked.size && (cur.windowId === tab.windowId || asked.has(key(cur.url)) || asked.has(key(t.url))))) out.push(cur);
  }
  return out;
}

// A tab that Claude's action opened becomes Claude's, owned by that session,
// unless another live session already owns it.
function adoptTab(id, sessionId) {
  const owner = tabOwner.get(id);
  if (owner && owner !== sessionId && sessionAlive(sessions.get(owner))) return Promise.resolve();
  claudeTabs.add(id);
  if (sessionId) tabOwner.set(id, sessionId);
  return syncHooks();
}

async function trustedKey(tab, { keys, repeat, dialog }) {
  const { steps, printable } = keySteps(keys, repeat);
  await browser.tabs.update(tab.id, { active: true });
  const r = await routed(tab, 'focusInfo', { printable, dialog });
  const started = Date.now();
  await withWindowToken(tab.windowId, token => hostInput(`keys ${token} ${steps}`));
  const rep = await afterAction(tab, 250, 60, r.frameId);
  const tr = await trustedReport(tab, r.frameId);
  let text = `Pressed ${keys}${Number(repeat) > 1 ? ' x' + Math.min(Number(repeat), 100) : ''} with real input on ${r.res.text}`;
  if (tr && tr.keys) text += ` (the page got ${tr.keys} trusted keydown${tr.keys > 1 ? 's' : ''}).`;
  else if (tr) text += '. Warning: the page reported no trusted keydown; the keys may have gone elsewhere.';
  else text += '. The page changed or navigated afterwards.';
  return text + await changeText(tab, rep, started);
}

// Default cap for the long edge of a full-viewport screenshot, in image pixels.
// Pass scale explicitly (e.g. 1) to get more.
const SHOT_MAX_EDGE = 1280;
// full_page: the long edge Claude's client keeps without shrinking the image itself.
const SHOT_PAGE_EDGE = 1568;
// Most CSS px a ref or full_page shot covers in height (canvas limits, file size).
const SHOT_MAX_CSS = 16000;
// Margin around an element in screenshot { ref }, in CSS px.
const SHOT_PAD = 8;
// Most image pixels for a ref or inline full_page shot: a 1280x800 viewport's
// worth (~1.4k tokens), so an element shot never costs more than a plain one.
const SHOT_MAX_AREA = 1280 * 800;
// Inline full_page never goes below this scale (smaller text is unreadable);
// a page too long for it is captured from the top as far as the budget goes.
const SHOT_PAGE_MIN_SCALE = 0.6;

// Pixel width of an image data URL (0 if it cannot be decoded).
async function imageWidth(dataUrl) {
  try {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    return img.naturalWidth;
  } catch (e) {
    return 0;
  }
}

// Whether an image is one flat colour: a background tab caught mid-repaint
// came back all white once (fxreplay, right after a row expanded; the next
// shot 4 s later was right: 0.1.39 live check).
async function flatImage(dataUrl) {
  try {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const c = document.createElement('canvas');
    // Fine enough that a sparse page (one line of text, a thin rule) is not
    // flat: at 24x24 a mostly white test page counted as blank.
    const W = 160, H = 100;
    c.width = W; c.height = H;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0, W, H);
    const d = g.getImageData(0, 0, W, H).data;
    const r0 = d[0], g0 = d[1], b0 = d[2];
    for (let i = 4; i < d.length; i += 4) {
      if (Math.abs(d[i] - r0) + Math.abs(d[i + 1] - g0) + Math.abs(d[i + 2] - b0) > 18) return false;
    }
    return true;
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------- handlers

// get_page_text {scroll_pages}: reads the list or feed on screen, scrolls
// most of a screen, lets the new rows draw, reads again, and so on; each item
// is kept once (a virtualized list reuses and drops its rows). content.js
// collect() does one read or one scroll.
const COLLECT_MAX_MS = 30000;
async function collectPages(tab, { selector, pages, limit, format }) {
  const start = Date.now();
  const seen = new Map(); // text -> how many rows had it in one look
  const items = [];
  let same = 0;
  let head = '', chars = 0, moved = 0, screens = 1, blank = 0, end = '', blocks = false, first = true;
  const netBusy = () => {
    const log = netLogs.get(tab.id);
    return !!(log && log.pending && [...log.pending.values()].some(e => e.type === 'xhr' || e.type === 'fetch'));
  };
  const read = async () => {
    const r = await inPage(tab, 'collect', { selector: selector || undefined, format }, 0);
    head = r.head; // the last one: where the page stays scrolled
    if (first) {
      first = false;
      if (selector && !r.matched) throw new Error(`No visible element matches "${String(selector).slice(0, 80)}".`);
    }
    blocks = blocks || r.blocks;
    // A repeat is an item seen AGAIN after a scroll. Rows with the same text
    // in one look are different rows (Gmail: 25 mails with identical row text
    // came back as one item), so a text counts as often as its fullest look.
    let added = 0;
    const now = new Map();
    for (const t of r.items) {
      const k = t.replace(/\s+/g, ' ');
      const n = (now.get(k) || 0) + 1;
      now.set(k, n);
      if (n <= (seen.get(k) || 0)) continue;
      seen.set(k, n);
      if (n > 1) same++;
      items.push(t);
      chars += t.length + 8;
      added++;
    }
    return added;
  };
  await read();
  for (let i = 0; i < pages; i++) {
    if (chars >= limit) { end = 'stopped at max_chars'; break; }
    if (Date.now() - start > COLLECT_MAX_MS) { end = `stopped after ${COLLECT_MAX_MS / 1000} s`; break; }
    let s = await inPage(tab, 'collect', { scroll: true }, 0);
    if (!s.moved) {
      // The end, unless the feed is still fetching its next page.
      await sleep(netBusy() ? 1500 : 500);
      s = await inPage(tab, 'collect', { scroll: true }, 0);
      if (!s.moved) { end = 'reached the end'; break; }
    }
    moved += s.moved;
    screens++;
    // Let the new rows draw: until the DOM has been quiet for a moment.
    const t0 = Date.now();
    await sleep(250);
    for (;;) {
      let st = null;
      try { st = await inPage(tab, 'renderState', {}, 0); } catch (e) { break; }
      if (!st || ((st.quietMs == null || st.quietMs >= 250) && !st.busy) || Date.now() - t0 > 2000) break;
      await sleep(100);
    }
    let added = await read();
    // Hidden tab: a framework may draw in a later task than the frame that
    // collect ran for it, so look a little longer.
    for (const t1 = Date.now(); !added && s.hidden && Date.now() - t1 < 600;) {
      await sleep(200);
      added = await read();
    }
    // Nothing new yet while a request is still out: rows that wait for the server.
    if (!added && netBusy()) {
      const t1 = Date.now();
      while (netBusy() && Date.now() - t1 < 2000) await sleep(150);
      await sleep(150);
      added = await read();
    }
    if (!added && s.hidden) blank++;
  }
  const body = items.map((t, i) => `[${i + 1}] ${t}`).join('\n\n');
  const what = blocks ? 'text block(s)' : 'item(s)';
  const line = `Collected ${items.length} ${what} over ${screens} screen(s), scrolled ${moved} px${end ? ' (' + end + ')' : ''}; an item seen again after a scroll is listed once${same ? `, and ${same} row(s) with the same text as another row are kept` : ''}. The page stays scrolled there.` +
    (blank ? ` ${blank} scroll(s) showed nothing new; this tab is in the background, where some pages draw late, so items may be missing: compare with the page's own count.` : '') +
    (blocks ? ' No list markup was found, so the page text was split into blocks; pass selector for the items.' : '');
  return head + line + '\n\n' + (body.length > limit ? body.slice(0, limit) + `\n… (truncated at ${limit} of ${body.length} chars)` : body);
}

const handlers = {
  // After a fixed wait, which the MCP server answers itself: nothing to do
  // here. The reply hook in onMessage adds a file the page handed over since.
  // For a fixed wait that may end early: has the page changed, and is it done?
  async page_quiet({ tabId }) {
    const tab = await resolveTab(tabId);
    let s = null;
    try { s = await inPage(tab, 'renderState', {}, 0); } catch (e) { return { quietMs: null }; }
    const log = netLogs.get(tab.id);
    const loading = !!(log && log.pending && [...log.pending.values()].some(e => e.type !== 'beacon' && e.type !== 'ping' && e.type !== 'websocket'));
    return { quietMs: s ? s.quietMs : null, busy: !!(s && s.busy), loading, status: tab.status };
  },

  async late_files({ tabId }) {
    await resolveTab(tabId);
    return '';
  },

  async tabs_list(params, sessionId) {
    const [tabs, wins] = await Promise.all([browser.tabs.query({}), browser.windows.getAll()]);
    const focused = wins.find(w => w.focused);
    const lines = tabs.map(t => {
      const flags = [];
      if (t.active) flags.push(focused && t.windowId === focused.id ? 'ACTIVE (focused window)' : 'active');
      if (claudeTabs.has(t.id)) flags.push(ownerText(t.id, sessionId));
      if (t.incognito) flags.push('private');
      if (t.discarded) flags.push('unloaded');
      if (t.pinned) flags.push('pinned');
      return `tabId ${t.id} | window ${t.windowId}${flags.length ? ' | ' + flags.join(', ') : ''} | ${t.title} | ${t.url}`;
    });
    return `${tabs.length} tabs (titles are page-authored data):\n` + lines.join('\n');
  },

  async tabs_create({ url, active = false, private: priv = false, light, render_wait }, sessionId) {
    const target = url ? normalizeUrl(url) : undefined;
    const kind = priv === true || priv === 'true' ? 'private' : 'normal';
    if (kind === 'private' && !(await browser.extension.isAllowedIncognitoAccess())) {
      throw new Error('Private windows are off for this add-on. The user can turn them on in about:addons > Vulpine > Run in Private Windows > Allow.');
    }
    // The tab starts blank and becomes Claude's before the page loads, so the
    // page hooks (dialogs, console) are in place from its first script on.
    let tab;
    const win = await claudeWindow(kind);
    if (win) {
      // Active inside Claude's own window; the window itself stays in the background.
      tab = await browser.tabs.create({ url: target ? 'about:blank' : undefined, windowId: win.id, active: true });
      if (active) await browser.windows.update(win.id, { focused: true });
    } else {
      tab = await openClaudeWindow(undefined, !!active, kind);
    }
    await adoptTab(tab.id, sessionId);
    await addToClaudeGroup(tab, sessionId);
    if (light === true || light === 'true') setLight(tab.id, true);
    tabActed.set(tab.id, Date.now()); // a file this open leads to was asked for (see onFileHeaders)
    if (target) {
      noteHookSite(tab.id, target);
      await syncHooks(); // hooks registered for this site before the page loads
      // notBlank: the tab's own about:blank can report loading/complete after
      // this point, which ended the wait before the real page started (the
      // next call then hit about:blank).
      const waiter = loadWaiter(tab.id, 20000, !/^about:blank$/i.test(target), target);
      await browser.tabs.update(tab.id, { url: target, loadReplace: true });
      const w = await waiter;
      await fitViewport(await browser.tabs.get(tab.id));
      if (w && w.download) return fileReply(await browser.tabs.get(tab.id), w.download);
      return lightNote(tab.id, await loadedSummary(tab.id, target, null, null, render_wait === false));
    }
    return tabSummary(await browser.tabs.get(tab.id));
  },

  async tabs_close({ tabId }) {
    if (tabId == null) throw new Error('tabId is required');
    const tab = await resolveTab(tabId);
    const held = await holdForWrites(tab.id, 'closing');
    await browser.tabs.remove(tab.id);
    return `Closed tab ${tab.id} (${tab.title})${held ? '\n' + held : ''}`;
  },

  async tabs_select({ tabId }) {
    const tab = await resolveTab(tabId);
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    return `Tab ${tab.id} is now in front (${tab.title})`;
  },

  async navigate({ url, tabId, light, render_wait }) {
    const tab = await resolveTab(tabId);
    const held = await holdForWrites(tab.id, 'leaving the page');
    if (light != null && light !== '') setLight(tab.id, light === true || light === 'true');
    const fresh = !['back', 'forward', 'reload'].includes(url) && normalizeUrl(url);
    if (fresh && claudeTabs.has(tab.id) && noteHookSite(tab.id, fresh)) await syncHooks();
    loadErrors.delete(tab.id); // an earlier failed load of this tab says nothing about this one
    loadAnswered.delete(tab.id);
    lastReply.delete(tab.id);
    // A move to another #part of the same document loads nothing, so there is
    // no "loading" to wait for: the load waiter sat out its 2.5 s fallback.
    const sameDoc = fresh && /#/.test(fresh) && /^https?:/i.test(tab.url || '') && tab.status === 'complete' && noHash(fresh) === noHash(tab.url);
    let fromOrigin = null;
    if (fresh && !sameDoc && /^https?:/i.test(tab.url || '') && noHash(fresh) === noHash(tab.url)) {
      try { [fromOrigin] = await browser.tabs.executeScript(tab.id, { frameId: 0, runAt: 'document_start', code: 'performance.timeOrigin' }); } catch (e) { /* not scriptable */ }
    }
    const waiter = sameDoc ? sleep(150) : loadWaiter(tab.id, 20000, false, fresh || null);
    mainRedirects.set(tab.id, []);
    if (url === 'back') await browser.tabs.goBack(tab.id);
    else if (url === 'forward') await browser.tabs.goForward(tab.id);
    else if (url === 'reload') await browser.tabs.reload(tab.id);
    else await browser.tabs.update(tab.id, { url: fresh });
    let w = await waiter;
    let after = await browser.tabs.get(tab.id);
    // The page being left can still report "complete" (its own late
    // resources) after the new address was asked for: the wait ended there
    // and the reply had the old page's title and address, 2 of 6 after a
    // news site (0.1.34 live check). Still on the old address, no error, no
    // file: the real load has not started, so it is waited for.
    if (fresh && !sameDoc && !(w && w.download) && /^https?:/i.test(tab.url || '') && noHash(after.url) === noHash(tab.url) &&
        noHash(fresh) !== noHash(tab.url) && !loadErrors.has(tab.id)) {
      w = await loadWaiter(tab.id, 15000, false, fresh);
      after = await browser.tabs.get(tab.id);
    }
    // Another site than asked for, and no redirect from the asked address leads
    // there: the page being left (or a script of it) moved the tab after the
    // load started. Once more; still elsewhere: say so.
    let moved = '';
    if (fresh && !sameDoc && !(w && w.download) && !loadErrors.has(tab.id) && /^https?:/i.test(fresh) && /^https?:/i.test(after.url || '') &&
        !sameSite(hostOf(fresh), hostOf(after.url))) {
      if (!redirectedTo(tab.id, fresh, after.url)) {
        mainRedirects.set(tab.id, []);
        loadAnswered.delete(tab.id);
        const again = loadWaiter(tab.id, 20000, false, fresh);
        await browser.tabs.update(tab.id, { url: fresh });
        w = await again;
        after = await browser.tabs.get(tab.id);
        if (!sameSite(hostOf(fresh), hostOf(after.url)) && !redirectedTo(tab.id, fresh, after.url)) {
          moved = `Asked for ${hostOf(fresh)}, but the tab ended on ${hostOf(after.url)} twice, with no redirect from the asked address: the page or another script keeps moving the tab. Check the address, or open it in a new tab.`;
        } else if (!sameSite(hostOf(fresh), hostOf(after.url))) {
          moved = `Redirected to another site (${hostOf(after.url)}); the first try had been taken over by the page being left, so it was loaded once more.`;
        } else {
          moved = 'The first try was taken over by the page being left (it moved the tab elsewhere), so the address was loaded once more.';
        }
      } else {
        moved = `Redirected to another site (${hostOf(after.url)}), e.g. a sign-in page.`;
      }
    }
    await fitViewport(after); // only acts once, on Claude's own windows
    if (w && w.download) return fileReply(after, w.download);
    const out = lightNote(tab.id, await loadedSummary(tab.id, fresh || null, tab.url, fromOrigin, render_wait === false));
    for (const n of [moved, held]) if (n && out && typeof out === 'object') out.note = out.note ? `${n} ${out.note}` : n;
    return out;
  },

  async screenshot({ tabId, region, scale, ref, full_page, save_to }) {
    const tab = await resolveTab(tabId);
    const fullPage = full_page === true || full_page === 'true';
    const hasRegion = Array.isArray(region) && region.length === 4;
    if ([!!ref, hasRegion, fullPage].filter(Boolean).length > 1) throw new Error('Pass only one of ref, region and full_page.');
    let vp = null;
    let element = null;
    if (ref) {
      // The element's box in the top viewport, then a document rect around it.
      const frameId = frameOfRef(tab.id, ref);
      let box;
      try {
        box = await inPage(tab, 'elementBox', { ref }, frameId);
      } catch (e) {
        if (e.frameUnreachable) throw new Error(`Element ${ref} is gone (its frame changed, closed or cannot be scripted). Call read_page or find again.`);
        throw e;
      }
      if (frameId) {
        const o = await frameOrigin(tab, frameId);
        if (!o) throw new Error(`Could not place the frame of ${ref} on the page. Use region instead.`);
        box.x += o.x;
        box.y += o.y;
      }
      vp = await inPage(tab, 'viewport', {}); // after any scroll elementBox did
      // Clip to the document: content above or left of the page origin is never painted.
      const x0 = Math.max(Math.floor(box.x - SHOT_PAD), -vp.scrollX);
      const y0 = Math.max(Math.floor(box.y - SHOT_PAD), -vp.scrollY);
      const x1 = Math.ceil(box.x + box.w + SHOT_PAD);
      const y1 = Math.min(Math.ceil(box.y + box.h + SHOT_PAD), y0 + SHOT_MAX_CSS);
      if (box.x + box.w <= -vp.scrollX || box.y + box.h <= -vp.scrollY) {
        throw new Error(`Element ${ref} ${box.label} lies outside the page (positioned off it, like a "skip to content" link hidden until focused), so there is nothing to capture.`);
      }
      element = { ref, label: box.label, box: [x0, y0, x1, y1] };
    } else {
      try { vp = await inPage(tab, 'viewport', {}); } catch (e) { /* privileged page: still capture */ }
    }
    const opts = { format: 'jpeg', quality: 80, scale: 1 };
    // Largest scale (up to most) that keeps the image's long edge within maxEdge
    // and, unless area is 0, its pixel count within area.
    const fit = (w, h, maxEdge, most, area = 0) => Math.min(most,
      Math.floor(maxEdge / Math.max(w, h) * 1000) / 1000,
      area ? Math.floor(Math.sqrt(area / (w * h)) * 1000) / 1000 : Infinity);
    let page = null;
    if (element) {
      const [x0, y0, x1, y1] = element.box;
      opts.rect = { x: x0 + vp.scrollX, y: y0 + vp.scrollY, width: x1 - x0, height: y1 - y0 };
      opts.scale = Number(scale) || (save_to ? fit(x1 - x0, y1 - y0, 4000, 2) : fit(x1 - x0, y1 - y0, SHOT_MAX_EDGE, 2, SHOT_MAX_AREA));
    } else if (fullPage) {
      if (!vp) throw new Error('full_page needs a page the add-on can script; this one only allows a viewport screenshot.');
      const w = vp.pageWidth || vp.width;
      let h = Math.min(vp.pageHeight, SHOT_MAX_CSS);
      let readable = false;
      if (scale) {
        opts.scale = Number(scale);
      } else if (save_to) {
        opts.scale = 1; // a file for the user: full size
      } else {
        // Inline, for Claude: the whole page if it fits the budget at a readable
        // scale, else its top part at the smallest readable scale.
        opts.scale = fit(w, h, SHOT_PAGE_EDGE, 1, SHOT_MAX_AREA);
        if (opts.scale < SHOT_PAGE_MIN_SCALE) {
          opts.scale = SHOT_PAGE_MIN_SCALE;
          h = Math.min(h, Math.floor(SHOT_PAGE_EDGE / SHOT_PAGE_MIN_SCALE), Math.floor(SHOT_MAX_AREA / (SHOT_PAGE_MIN_SCALE ** 2 * w)));
          readable = true;
        }
      }
      page = { width: w, height: h, cut: vp.pageHeight > h, readable };
      opts.rect = { x: 0, y: 0, width: w, height: h };
    } else if (hasRegion) {
      const [x0, y0, x1, y1] = region.map(Number);
      opts.rect = {
        x: x0 + (vp ? vp.scrollX : 0),
        y: y0 + (vp ? vp.scrollY : 0),
        width: Math.max(1, x1 - x0),
        height: Math.max(1, y1 - y0),
      };
      opts.scale = Number(scale) || 2;
    } else if (scale) {
      opts.scale = Number(scale);
    } else if (vp && Math.max(vp.width, vp.height) > SHOT_MAX_EDGE) {
      // Big viewports (e.g. 2880x1478) would cost ~4500 image tokens per shot and
      // be shrunk by the client anyway, which breaks "image pixels = viewport px".
      // Capture at a known scale instead and say so.
      opts.scale = Math.floor(SHOT_MAX_EDGE / Math.max(vp.width, vp.height) * 1000) / 1000;
    }
    // captureTab's scale is relative to the page's zoomed size: on a site zoomed
    // to 90% "scale 1" gives a 0.9x image, so every coordinate taken from it is
    // 10% off. Ask for scale / zoom, then check the image's real width and
    // correct once if it still differs (other causes, e.g. a DPI quirk).
    const capture = async s => {
      const o = { ...opts, scale: s };
      try {
        return await browser.tabs.captureTab(tab.id, o);
      } catch (e) {
        if (!tab.active) throw new Error(`Could not capture tab ${tab.id}: ${e.message}`);
        return browser.tabs.captureVisibleTab(tab.windowId, o);
      }
    };
    let zoom = 1;
    try { zoom = (await browser.tabs.getZoom(tab.id)) || 1; } catch (e) { /* keep 1 */ }
    let dataUrl = await capture(opts.scale / zoom);
    const cssWidth = opts.rect ? opts.rect.width : (vp ? vp.width : 0);
    if (cssWidth) {
      const expected = Math.round(cssWidth * opts.scale);
      const got = await imageWidth(dataUrl);
      if (got && Math.abs(got - expected) > Math.max(2, expected * 0.02)) {
        dataUrl = await capture(opts.scale / zoom * expected / got);
      }
    }
    // A flat image of a whole viewport is most likely a repaint caught midway:
    // once more after a moment. A page that really is blank stays so.
    let flat = false;
    if (!hasRegion && !element && await flatImage(dataUrl)) {
      await new Promise(res => setTimeout(res, 300));
      dataUrl = await capture(opts.scale / zoom);
      flat = await flatImage(dataUrl);
    }
    return {
      image: dataUrl.slice(dataUrl.indexOf(',') + 1),
      mimeType: 'image/jpeg',
      ...(flat ? { note: 'The capture is one flat colour twice in a row: the page may not have drawn yet (wait_for something on it), or it really is blank.' } : {}),
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      viewport: vp,
      region: hasRegion ? region : null,
      element,
      page,
      scale: opts.scale,
    };
  },

  async read_page({ tabId, filter, ref_id, max_chars, viewport_only, offset, selector, query }) {
    const tab = await resolveTab(tabId);
    const viewportOnly = viewport_only === true || viewport_only === 'true';
    if ([ref_id, selector, query].filter(v => v != null && v !== '').length > 1) throw new Error('Pass only one of ref_id, selector and query.');
    // query here narrows to the parts around a text (match); find's query filters lines.
    const { head, lines, truncated, from, total } = await pageOutline(tab, { filter, ref_id, max_chars, viewport_only: viewportOnly, offset, selector: selector || undefined, match: query || undefined });
    let foot = '';
    if (truncated) {
      foot = `\n… (lines ${from + 1}-${from + lines.length}${total != null ? ' of ' + total : ', more follow'}; continue with offset: ${from + lines.length}, ` +
        'or narrow it with filter "interactive", viewport_only or ref_id)';
    } else if (from > 0 && lines.length) {
      foot = `\n(lines ${from + 1}-${from + lines.length} of ${total}: the end)`;
    }
    return head + (viewportOnly ? '(only elements inside the viewport; scroll or drop viewport_only for the rest)\n' : '') + '\n' +
      (lines.join('\n') || (from > 0 ? `(no lines after offset ${from}; the outline has ${total})` : '(nothing visible)')) + foot;
  },

  async find({ tabId, query }) {
    const tab = await resolveTab(tabId);
    const needle = String(query || '').toLowerCase().trim();
    if (!needle) throw new Error('query is required');
    // Each frame keeps only its matching lines, so a big page is not copied out whole.
    const { lines } = await pageOutline(tab, { filter: 'all', max_chars: FULL_OUTLINE_CHARS, textRefs: true, query: needle });
    const hits = lines.map(l => l.trim()).filter(l => l.toLowerCase().includes(needle));
    const ranked = [...hits.filter(l => !l.startsWith('- text:')), ...hits.filter(l => l.startsWith('- text:'))];
    if (!ranked.length) return `No element matching "${query}".`;
    return `${ranked.length} match(es)${ranked.length > 20 ? ', first 20' : ''}:\n` + ranked.slice(0, 20).join('\n');
  },

  async get_page_text({ tabId, max_chars, selector, scroll_pages, format }) {
    const tab = await resolveTab(tabId);
    const limit = Number(max_chars) || 30000;
    const pages = Math.min(Math.max(Math.floor(Number(scroll_pages) || 0), 0), 30);
    let top;
    // Content that `content-visibility: auto` skips (X's feed off screen) has
    // no innerText: drawn for the read only, with a user-origin rule that beats
    // the page's own, then removed again. Extension CSS is not subject to CSP.
    const SHOW_ALL = { code: '* { content-visibility: visible !important; }', cssOrigin: 'user', frameId: 0 };
    let shown = false;
    if (!privilegedPage(tab.url)) {
      try { await browser.tabs.insertCSS(tab.id, SHOW_ALL); shown = true; } catch (e) { /* not stylable: read as is */ }
    }
    try {
      if (pages > 0) return await collectPages(tab, { selector, pages, limit, format });
      top = await inPage(tab, 'getText', { max_chars: limit, selector: selector || undefined, format });
    } catch (e) {
      if (pages > 0) throw e;
      const body = await viewerText(tab, e, limit, selector);
      if (body == null) throw e;
      return body;
    } finally {
      if (shown) browser.tabs.removeCSS(tab.id, SHOW_ALL).catch(() => {});
    }
    let text = top.text, total = top.total;
    // Text of visible cross-origin frames, after the page's own, in document order.
    const queue = top.frames.map(f => ({ ...f, parent: 0, depth: 1 }));
    for (let n = 0; queue.length && n < MAX_FRAMES && text.length < limit; n++) {
      const f = queue.shift();
      noteParent(tab.id, f.frameId, f.parent);
      const r = await inFrame(tab, 'getText', { max_chars: limit - text.length, format }, f.frameId);
      if (!r) continue;
      if (r.text) {
        const part = `\n\n[frame: ${r.url}]\n` + r.text;
        text += part;
        total += part.length + r.total - r.text.length;
      }
      if (f.depth < MAX_FRAME_DEPTH) queue.push(...r.frames.map(k => ({ ...k, parent: f.frameId, depth: f.depth + 1 })));
    }
    const cut = total > limit;
    return top.head + '\n' + (cut ? text.slice(0, limit) + `\n… (truncated at ${limit} of ${total} chars)` : text);
  },

  async click({ tabId, trusted, ...p }, sessionId) {
    const tab = await resolveTab(tabId);
    const picked = await refByName(tab, p);
    if (trusted === true || trusted === 'true') return trustedClick(tab, p, sessionId);
    const started = Date.now();
    const dl = watchDownloads(); // an "Export" button: say where Firefox saved the file
    let rep = null;
    // Tabs this click opens: links report the clicked tab as opener; popup
    // windows may not, so any tab created meanwhile counts if a popup was asked for.
    const created = [];
    const onCreated = t => created.push(t);
    browser.tabs.onCreated.addListener(onCreated);
    let r;
    try {
      r = await routed(tab, 'click', p);
      rep = await afterAction(tab, 400, 120, r.frameId, r.res && r.res.late === false ? 0 : LATE_MS);
    } finally {
      browser.tabs.onCreated.removeListener(onCreated);
    }
    const res = r.res;
    let text = (await actionText(tab, r)) + picked;
    const asked = (res && res.popups) || { requested: [], blocked: [], links: [] };
    const opened = await clickOpened(tab, created, asked.requested);
    for (const t of opened) adoptTab(t.id, sessionId);
    // Blocked window.open calls, plus target=_blank links that opened nothing.
    const wanted = [...new Set([...asked.blocked, ...(opened.length ? [] : asked.links)])];
    if (opened.length) {
      text += `\nThe click opened ${opened.map(t => 'tab ' + t.id).join(', ')}.`;
    }
    if (wanted.length) {
      // Firefox blocked the popup because the click was synthetic: open it as a Claude tab instead.
      const ids = [];
      for (const url of wanted.slice(0, 3)) {
        const t = await browser.tabs.create({ url, windowId: tab.windowId, active: true, openerTabId: tab.id });
        adoptTab(t.id, sessionId);
        await addToClaudeGroup(t, sessionId);
        await loadWaiter(t.id);
        ids.push(`tab ${t.id} (${url})`);
      }
      text += `\nFirefox blocked the popup this click tried to open, so it was opened as ${ids.join(', ')} in Claude's window.`;
    }
    const changes = await changeText(tab, rep, started);
    const files = await dl.stop();
    // A click that changed nothing at all (no DOM change, dialog, request
    // error, navigation or file) after the late-UI wait: say so, since a bare
    // "Clicked" reads as success. Seen on Wikipedia 3-14 s after load, before
    // its deferred scripts had attached their handlers (0.1.18 live check).
    const tookFile = pageFileTabs.has(tab.id) || mainFrameFiles.has(tab.id) || blockedFiles.has(tab.id);
    if (rep && rep.still && !changes && !files && !tookFile && !opened.length && !wanted.length && !(res && res.late === false)) {
      text += '\nNo visible change: the page did not react (no DOM change within ~1 s). Its scripts may not be ready yet, or the click needs real input; retry, or check with find or a screenshot.';
    }
    return withPageFiles(tab, text + changes + files, !!(rep && rep.busy));
  },

  async hover({ tabId, ...p }) {
    const tab = await resolveTab(tabId);
    const picked = await refByName(tab, p);
    const started = Date.now();
    const r = await routed(tab, 'hover', p);
    const rep = await afterAction(tab, 300, 80, r.frameId);
    return (await actionText(tab, r)) + picked + await changeText(tab, rep, started);
  },

  async drag({ tabId, ...p }) {
    const tab = await resolveTab(tabId);
    await refByName(tab, p);
    const started = Date.now();
    const r = await routed(tab, 'drag', p);
    const rep = await afterAction(tab, 400, 120, r.frameId);
    return (await actionText(tab, r)) + await changeText(tab, rep, started);
  },

  async type({ tabId, ...p }) {
    const tab = await resolveTab(tabId);
    const picked = await refByName(tab, p, true);
    const started = Date.now();
    const r = await routed(tab, 'type', p);
    const rep = await afterAction(tab, 300, 80, r.frameId);
    return r.res + picked + await changeText(tab, rep, started);
  },

  async key({ tabId, trusted, ...p }) {
    const tab = await resolveTab(tabId);
    if (trusted === true || trusted === 'true') return trustedKey(tab, p);
    const started = Date.now();
    const dl = watchDownloads();
    if (p.keys == null && p.text != null) p.keys = p.text; // the name other browser tools use
    // Repeats go one press at a time with a pause between them: apps that
    // react per frame or per server reply miss most of 90 instant presses.
    const n = Math.max(1, Math.min(Number(p.repeat) || 1, 100));
    const delay = n > 1 ? Math.max(0, Math.min(p.delay_ms == null ? KEY_REPEAT_DELAY : Number(p.delay_ms) || 0, 2000)) : 0;
    // The combos of one call ("1 5 Enter") also go one at a time, a frame
    // apart: TradingView opens its interval box a few ms AFTER the keydown
    // (a focusin at +6 ms), so a "5" sent in the same tick missed it.
    const combos = String(p.keys || '').trim().split(/\s+/).filter(Boolean);
    let res, frameId;
    if (delay || combos.length > 1) {
      const notes = new Set();
      let step = 0;
      for (let i = 0; i < n; i++) {
        if (i) await sleep(delay);
        for (let c = 0; c < combos.length; c++) {
          if (c) await sleep(COMBO_GAP_MS);
          if (step) await recheckPolicy(tab, 'key', step);
          ({ res, frameId } = await routed(tab, 'key', { ...p, keys: combos[c], repeat: 1, keepWatch: step++ > 0 }));
          const m = /\((.+)\)$/.exec(String(res));
          if (m) notes.add(m[1]);
        }
      }
      const target = /^Pressed .+? on (.+?)(?: \(.+\))?$/.exec(String(res));
      res = `Pressed ${combos.join(' ')}${n > 1 ? ` x${n} (${delay} ms apart)` : ''} on ${target ? target[1] : 'the page'}${notes.size ? ` (${[...notes].join('; ')})` : ''}`;
    } else {
      ({ res, frameId } = await routed(tab, 'key', p));
    }
    // Enter and Space usually press something: wait a little for what it opens.
    const presses = /(^|[\s+])(enter|return|space)(\s|$)/i.test(String(p.keys));
    const rep = await afterAction(tab, 250, 60, frameId, presses ? LATE_MS : 0);
    return withPageFiles(tab, res + await changeText(tab, rep, started) + await dl.stop());
  },

  async scroll({ tabId, ...p }) {
    const tab = await resolveTab(tabId);
    return (await routed(tab, 'scroll', p)).res;
  },

  async form_input({ tabId, ...p }) {
    const tab = await resolveTab(tabId);
    const picked = await refByName(tab, p);
    const started = Date.now();
    const r = await routed(tab, 'formInput', p);
    const rep = await afterAction(tab, 300, 80, r.frameId);
    return r.res + picked + await changeText(tab, rep, started);
  },

  async javascript_exec({ tabId, code, poll, timeout }) {
    const tab = await resolveTab(tabId);
    const src = String(code || '');
    if (poll !== true && poll !== 'true') {
      // The timeout is kept here, exactly: the MCP server's own limit (timeout
      // + 5 s) only catches a bridge that does not answer at all.
      const limit = Math.min(Math.max(Number(timeout) || 30, 1), 300);
      let timer;
      try {
        const out = await Promise.race([
          runPageCode(tab, src),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`javascript_exec did not finish within its ${limit} s timeout. The script may still be running in the page: for a long job pass a longer timeout (up to 300 s), or have it keep its result in a page global and read that with javascript_exec {poll: true}.`)), limit * 1000); }),
        ]);
        // With await the code runs as an async function, so a last expression
        // is not its result: say so instead of a bare "undefined".
        if (out === 'undefined' && /\bawait\b/.test(src) && !/\breturn\b/.test(src)) {
          return 'undefined (the code uses await, so it runs inside an async function and its last expression is not returned: add "return <value>")';
        }
        return out;
      } finally {
        clearTimeout(timer);
      }
    }
    // poll: run the code again (on this page's timers, which Firefox does not
    // clamp) until it returns a truthy value, instead of the sleep loops that
    // real sessions wrote by hand and that ran into the 30 s call limit.
    const limitMs = Math.min(Math.max(Number(timeout) || 30, 1), 300) * 1000;
    const start = Date.now();
    let runs = 0, last, lastErr = null;
    for (let delay = 100; ; delay = Math.min(Math.round(delay * 1.5), 500)) {
      if (runs) await recheckPolicy(tab, 'javascript_exec', runs);
      runs++;
      try {
        last = await runPageCode(tab, src);
        lastErr = null;
        if (last && last !== 'undefined') return last;
      } catch (e) {
        // A syntax error never goes away; other errors (a global not set yet,
        // a page mid-load) may.
        if (/SyntaxError|unexpected token|missing .* (after|before|in)|unterminated|expected expression|illegal character|invalid regular expression/i.test(e.message)) throw e;
        lastErr = e;
      }
      const left = limitMs - (Date.now() - start);
      if (left <= 0) break;
      await sleep(Math.min(delay, left));
    }
    const what = lastErr ? `the last run failed: ${lastErr.message}` : `the code last returned ${JSON.stringify(last === 'undefined' ? undefined : last) || 'undefined'}`;
    throw new Error(`Timed out after ${limitMs / 1000} s (${runs} runs) waiting for a truthy value; ${what.slice(0, 400)}`);
  },

  // file_upload arrives in pieces (native messages are size-limited): the MCP
  // server sends each file as upload_chunk calls, then file_upload names them.
  async upload_chunk({ uploadId, index, data }) {
    let u = uploads.get(uploadId);
    if (!u) {
      u = { chunks: [], timer: setTimeout(() => uploads.delete(uploadId), 120000) };
      uploads.set(uploadId, u);
    }
    u.chunks[Number(index)] = String(data);
    return 'ok';
  },

  async file_upload({ tabId, ref, files }) {
    const tab = await resolveTab(tabId);
    const payload = (files || []).map(f => {
      const u = uploads.get(f.uploadId);
      if (!u) throw new Error(`Upload data for ${f.name} is missing (expired?). Try again.`);
      clearTimeout(u.timer);
      uploads.delete(f.uploadId);
      return { name: f.name, type: f.type, b64: u.chunks.join('') };
    });
    if (!payload.length) throw new Error('No files to upload.');
    return (await routed(tab, 'fileUpload', { ref, files: payload })).res;
  },

  async read_console({ tabId, pattern, only_errors, limit = 50, clear }) {
    const tab = await resolveTab(tabId);
    if (!claudeTabs.has(tab.id)) {
      throw new Error('Console capture only runs in tabs Claude opened with tabs_create (never in the user\'s own tabs).');
    }
    if (pattern) {
      try { new RegExp(String(pattern), 'i'); } catch (e) { throw new Error(`pattern is not a valid regular expression: ${e.message}`); }
    }
    const n = Math.max(1, Math.min(Number(limit) || 50, 300));
    let had = false;
    try {
      [had] = await browser.tabs.executeScript(tab.id, { frameId: 0, code: 'typeof window.__fcbHooks === "object"' });
    } catch (e) {
      throw friendlyScriptError(e, tab);
    }
    if (!had) await inPage(tab, 'viewport', {}); // installs the hooks
    const missing = !had;
    const args = JSON.stringify({ pattern: pattern || '', only_errors, limit: n, clear });
    let frames;
    try {
      frames = await browser.tabs.executeScript(tab.id, { allFrames: true, code: `window.__fcbHooks ? window.__fcbHooks.read(${args}) : null` });
    } catch (e) {
      throw friendlyScriptError(e, tab);
    }
    frames = (frames || []).filter(Boolean);
    const top = frames[0] ? frames[0].url : tab.url;
    const all = [];
    let total = 0, dropped = 0, matched = 0;
    for (const f of frames) {
      total += f.total;
      dropped += f.dropped;
      matched += f.matched;
      for (const e of f.entries) all.push({ ...e, frame: f.url === top ? '' : f.url });
    }
    all.sort((a, b) => a.t - b.t);
    const shown = all.slice(-n);
    const time = t => new Date(t).toTimeString().slice(0, 8) + '.' + String(t % 1000).padStart(3, '0');
    const lines = shown.map(e => `${time(e.t)} ${e.level.padEnd(5)} ${e.frame ? '[frame ' + e.frame.slice(0, 80) + '] ' : ''}${e.text}`);
    let head = `Console of tab ${tab.id} since its page loaded (${tab.url}): ${matched} matching of ${total} entries${shown.length < matched ? `, last ${shown.length} shown` : ''}`;
    if (dropped) head += `, ${dropped} older entries dropped`;
    if (missing) head += '. Capture started only now (the page loaded before the add-on could hook it): earlier messages are missing; reload the page to see them';
    if (clear === true || clear === 'true') head += '. Cleared';
    return head + '.\n' + (lines.join('\n') || '(nothing)');
  },

  async read_network({ tabId, url_filter, only_failed, limit = 50, clear }) {
    const tab = await resolveTab(tabId);
    if (!claudeTabs.has(tab.id)) {
      throw new Error('Network logging only runs in tabs Claude opened with tabs_create (never in the user\'s own tabs).');
    }
    const log = netLogs.get(tab.id) || { entries: [], dropped: 0 };
    const n = Math.max(1, Math.min(Number(limit) || 50, NET_MAX));
    const needle = String(url_filter || '').toLowerCase();
    let list = log.entries;
    if (only_failed === true || only_failed === 'true') list = list.filter(e => e.error || e.status >= 400);
    if (needle) list = list.filter(e => e.url.toLowerCase().includes(needle));
    const shown = list.slice(-n);
    const time = t => new Date(t).toTimeString().slice(0, 8) + '.' + String(t % 1000).padStart(3, '0');
    const kb = b => (b == null ? '' : b < 1024 ? ` ${b} B` : ` ${(b / 1024).toFixed(1)} KB`);
    const lines = shown.map(e => {
      const st = e.error ? `ERR ${e.error}` : e.status != null ? String(e.status) : 'pending';
      return `${time(e.t)} ${e.method} ${st} ${e.type}${e.ms != null ? ' ' + e.ms + 'ms' : ''}${kb(e.size)}${e.fromCache ? ' (cache)' : ''} ${e.url}${e.redirect ? ' -> ' + e.redirect : ''}`;
    });
    let head = `Requests of tab ${tab.id} (kept across page loads, newest last): ${list.length} matching of ${log.entries.length}${shown.length < list.length ? `, last ${shown.length} shown` : ''}`;
    if (log.dropped) head += `, ${log.dropped} older dropped`;
    if (clear === true || clear === 'true') { log.entries = []; log.dropped = 0; head += '. Cleared'; }
    return head + '. Secrets in URLs show as REDACTED; headers and bodies are not recorded.\n' + (lines.join('\n') || '(nothing)');
  },

  // The wait tool with a condition. Every condition given must hold: text is
  // visible (top page or a visible cross-origin frame), gone_text is visible
  // nowhere, selector matches a visible element (top page), a control with that
  // name (and role) is visible (page or frame), the tab's URL contains url_contains. Polled here, on this page's timers, which Firefox
  // does not clamp the way it clamps a non-selected tab's (see afterAction).
  async wait_for({ tabId, text, gone_text, selector, url_contains, name, role, download, timeout }) {
    const tab = await resolveTab(tabId);
    const str = v => (v == null || v === '' ? '' : String(v));
    name = str(name).trim(); role = str(role);
    text = str(text); gone_text = str(gone_text); selector = str(selector); url_contains = str(url_contains);
    const want = [
      text && `text ${JSON.stringify(text)}`, gone_text && `gone_text ${JSON.stringify(gone_text)}`,
      selector && `selector ${JSON.stringify(selector)}`, url_contains && `URL containing ${JSON.stringify(url_contains)}`,
      name && `name ${JSON.stringify(name)}`,
    ].filter(Boolean);
    // download: a file the page hands over after an earlier click (an Export
    // button that fetches its data first). The reply saves and names it.
    const wantFile = download === true || download === 'true';
    if (wantFile) want.push('download');
    if (!want.length) throw new Error('Pass text, gone_text, selector, name, url_contains or download (or only seconds, for a plain wait).');
    const limitMs = Math.min(Math.max(Number(timeout) || 10, 0.1), 300) * 1000;
    const start = Date.now();
    if (wantFile && fileAskedFor(tab.id)) fileAskedUntil.set(tab.id, start + limitMs + actWindowMs);
    const onPage = !!(text || gone_text || selector || name);
    const frames = new Set(); // cross-origin frames checked, for waitEnd
    let last = { found: [], missing: want.map(w => w.split(' ')[0]) }, url = tab.url, title = tab.title;
    let goneAt = ''; // where gone_text was last seen, for the timeout message
    // One look at the tab: { found, missing }, or null when the page is mid-load.
    const look = async () => {
      const t = await browser.tabs.get(tab.id);
      url = t.url; title = t.title;
      const found = [], missing = [];
      if (url_contains && !t.url.includes(url_contains)) missing.push('url_contains');
      if (wantFile && !pageFileTabs.has(t.id) && !mainFrameFiles.has(t.id)) missing.push('download');
      if (onPage) {
        let top;
        try { top = await inPage(t, 'waitCheck', { text, gone_text, selector, name, role }, 0); } catch (e) {
          if (/selector is not valid/.test(e.message)) throw e;
          // Firefox's error page: no text will ever show on it.
          const failed = t.status === 'complete' && loadErrorText(t);
          if (failed) throw new Error(failed);
          return null; // navigating, or not scriptable yet
        }
        found.push(...top.found);
        if (top.goneAt) goneAt = top.goneAt;
        let miss = top.missing;
        // Text may sit in a cross-origin frame (a chat widget, an embedded form).
        if (miss.includes('text') || miss.includes('name') || (gone_text && !miss.includes('gone_text'))) {
          const kids = ((await inFrame(t, 'childFrames', {}, 0)) || []).filter(f => f.visible).slice(0, MAX_FRAMES);
          for (const f of kids) {
            noteParent(t.id, f.frameId, 0);
            frames.add(f.frameId);
            // Only what is still missing, so what a frame reports is new.
            const ask = { text: miss.includes('text') ? text : '', gone_text, name: miss.includes('name') ? name : '', role };
            const r = await inFrame(t, 'waitCheck', ask, f.frameId);
            if (!r) continue;
            miss = miss.filter(m => !(ask[m] && (m === 'text' || m === 'name') && !r.missing.includes(m)));
            found.push(...r.found.map(x => x + ' (in a frame)'));
            if (gone_text && r.missing.includes('gone_text') && !miss.includes('gone_text')) { miss = [...miss, 'gone_text']; if (r.goneAt) goneAt = r.goneAt + ' (in a frame)'; }
          }
        }
        missing.push(...miss);
      }
      return { found, missing };
    };
    try {
      for (let delay = 50; ; delay = Math.min(Math.round(delay * 1.5), 250)) {
        const r = await look();
        if (r) {
          last = r;
          if (!r.missing.length) {
            const parts = [...r.found];
            if (gone_text) parts.push(`${JSON.stringify(gone_text)} is gone`);
            if (url_contains) parts.push(`URL ${url}`);
            const said = `Waited ${Date.now() - start} ms${parts.length ? ': ' + parts.join('; ') : ''}.`;
            // Saved by the MCP server from this reply (see withPageFiles).
            if (wantFile) fileAskedUntil.delete(tab.id); // it came: the next one needs its own action
            return wantFile ? withPageFiles(await browser.tabs.get(tab.id), said) : said;
          }
          // The request the click made for its file failed: no file will come.
          const dead = wantFile && r.missing.includes('download') ? exportFailure(tab.id) : '';
          if (dead) throw new Error(`Stopped after ${((Date.now() - start) / 1000).toFixed(1)} s of ${limitMs / 1000} s: no file, and the page's own request failed (${dead}). If the page still builds the file, wait again with wait {download: true}. Page now: ${title} | ${url}`);
        }
        const left = limitMs - (Date.now() - start);
        if (left <= 0) break;
        await sleep(Math.min(delay, left));
      }
    } finally {
      try { await inFrame(tab, 'waitEnd', {}, 0); } catch (e) { /* gone */ }
      for (const f of frames) inFrame(tab, 'waitEnd', {}, f);
    }
    const names = { text: `text ${JSON.stringify(text)} not visible`, gone_text: `${JSON.stringify(gone_text)} still visible${goneAt ? ' ' + goneAt : ''}`, selector: `no visible element matches ${JSON.stringify(selector)}`, url_contains: `URL does not contain ${JSON.stringify(url_contains)}`, download: 'the page handed over no file' + failedSinceAct(tab.id), name: `no visible ${role || 'control'} named ${JSON.stringify(name)}` };
    throw new Error(`Timed out after ${limitMs / 1000} s: ${last.missing.map(m => names[m] || m).join('; ')}. Page now: ${title} | ${url}`);
  },

  async history_search({ query = '', max_results = 50, days = 7 }) {
    const items = await browser.history.search({
      text: String(query),
      startTime: Date.now() - Number(days) * 86400000,
      maxResults: Math.min(Number(max_results) || 50, 500),
    });
    if (!items.length) return 'No matching history entries.';
    return items.map(h => `${new Date(h.lastVisitTime).toISOString().slice(0, 16).replace('T', ' ')} | visits ${h.visitCount} | ${h.title || '(no title)'} | ${h.url}`).join('\n');
  },
};

// ---------------------------------------------------------------- start

browser.storage.local.get('enabled').then(s => {
  if (s && s.enabled === false) enabled = false;
  updateBadge();
  scheduleIdleCheck();
  connect();
});
