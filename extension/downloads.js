'use strict';
// download: saves a file Claude points at (a URL, or the link, image or video
// of a ref/name) with the user's logins, WITHOUT Firefox's download manager:
// a download there pops the downloads panel open in the user's active window.
// The add-on fetches the bytes itself (cross-origin allowed, browser cookies);
// if that is refused, it fetches them as the page (same-origin session). The
// MCP server writes the file. Programs and scripts are refused.
//
// watchDownloads(): downloads a click or key starts on the page (an "Export
// CSV" button) still go through Firefox; the action's reply says where the
// file was saved, so Claude can read it.
//
// Loaded after background.js and capture.js (same global scope).

const DL_MAX_BYTES = 50 * 1024 * 1024;
// The 2026-12-07 security review found .py, .pyw, .chm, .xll, .msp, .sct,
// .wsc, .docm, .xlsm, .mht, .ps1xml, .vsto and .cer saved: scripts, Office
// macro and add-in files, help files and installers Windows runs or opens
// with a click.
const DL_REFUSED = /\.(exe|msi|msix|msixbundle|appx|appxbundle|bat|cmd|com|scr|pif|cpl|ps1|psm1|psd1|ps1xml|ps2|ps2xml|psc1|psc2|vbs|vbe|vb|vbp|bas|js|jse|wsf|wsh|ws|wsc|sct|hta|jar|jnlp|lnk|url|website|reg|dll|ocx|sys|drv|inf|ins|isp|its|iso|img|vhd|vhdx|application|appref-ms|settingcontent-ms|library-ms|search-ms|searchconnector-ms|gadget|msc|scf|msp|mst|msu|diagcab|py|pyw|pyz|pyzw|pyc|pyo|chm|hlp|xll|xla|xlam|docm|dotm|xlsm|xltm|xlsb|pptm|potm|ppam|ppsm|sldm|mht|mhtml|vsto|xbap|cer|crt|der|p7b|mde|mda|accde|ade|adp|prf|shb|shs|xnk|crx)$/i;

// The add-on's own fetch: browser cookies, no CORS limits (host permission).
async function dlFetch(url, { credentials = 'include' } = {}) {
  const r = await fetch(url, { credentials, redirect: 'follow' });
  const len = Number(r.headers.get('content-length') || 0);
  if (len > DL_MAX_BYTES) throw new Error(`The file is ${Math.round(len / 1048576)} MB, over the ${DL_MAX_BYTES / 1048576} MB limit.`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > DL_MAX_BYTES) throw new Error(`The file is ${Math.round(bytes.length / 1048576)} MB, over the ${DL_MAX_BYTES / 1048576} MB limit.`);
  return {
    status: r.status,
    contentType: (r.headers.get('content-type') || '').split(';')[0].trim(),
    disposition: r.headers.get('content-disposition') || '',
    size: bytes.length,
    data: capBase64(bytes),
    finalUrl: r.url || url,
  };
}

const DL_EXT = { 'application/json': '.json', 'text/csv': '.csv', 'text/plain': '.txt', 'text/html': '.html', 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3', 'application/zip': '.zip', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx' };

function dispositionName(disposition) {
  if (!disposition) return '';
  const m = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(disposition) || /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
  if (!m) return '';
  try { return decodeURIComponent(m[1].trim()); } catch (e) { return m[1].trim(); }
}
function urlName(url) {
  if (!url || /^(data|blob):/i.test(url)) return '';
  try { return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || ''); } catch (e) { return ''; }
}

// Why a file must not be saved, or ''. Every name it could have (the URL's,
// the server's, the one asked for), its content type and its first bytes:
// a requested name like "notes.txt" must not let an .exe through.
const DL_BAD_TYPES = /^application\/(x-msdownload|x-msdos-program|vnd\.microsoft\.portable-executable|x-dosexec|x-msi|x-ms-installer|x-ms-shortcut|x-sh|x-csh|x-bat|java-archive|x-java-archive|hta)$/i;
function dlRefusal({ url, disposition, filename, contentType, data }) {
  for (const n of [filename, dispositionName(disposition), urlName(url)]) {
    if (n && DL_REFUSED.test(String(n).trim())) return `"${n}" is a program or script`;
  }
  if (contentType && DL_BAD_TYPES.test(contentType)) return `its type is ${contentType}, a program`;
  if (data) {
    let head = '';
    try { head = atob(String(data).slice(0, 8)); } catch (e) { /* not base64 */ }
    if (head.startsWith('MZ')) return 'it is a Windows program (it starts with "MZ")';
    if (head.startsWith('#!')) return 'it is a script (it starts with "#!")';
  }
  return '';
}

// A file name: the one asked for, else Content-Disposition, else the URL's
// last path part, with an extension from the content type when it has none.
function dlName(url, disposition, wanted, type) {
  let n = String(wanted || '').trim();
  if (!n) n = dispositionName(disposition);
  if (!n) n = urlName(url);
  n = n.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'download';
  if (!/\.[A-Za-z0-9]{1,8}$/.test(n) && DL_EXT[type]) n += DL_EXT[type];
  // X-style names ("abc.jpg:large", "?format=jpg&name=orig" already gone with the path)
  n = n.replace(/:(large|orig|small|medium)$/i, '');
  return n;
}

handlers.download = async ({ tabId, url, ref, name, role, nth, filename }) => {
  const tab = await resolveTab(tabId);
  const p = { ref, name, role, nth };
  await refByName(tab, p);
  let suggested = '';
  if (!url) {
    if (!p.ref) throw new Error('Pass url, or the ref (or name) of a link, image or video.');
    const m = await inPage(tab, 'mediaUrl', { ref: p.ref }, frameOfRef(tab.id, p.ref));
    url = m.url;
    suggested = m.name;
  } else {
    try { url = new URL(String(url), tab.url).href; } catch (e) { throw new Error(`Not a valid URL: ${String(url).slice(0, 80)}`); }
  }
  if (!/^(https?|data):/i.test(url)) throw new Error(`Only http(s) and data: URLs can be downloaded (got "${url.slice(0, 40)}").`);
  // Refused before anything is fetched when the URL or the name already says so.
  const early = dlRefusal({ url, filename });
  if (early) throw new Error(`Refused: ${early}. Programs and scripts are downloaded by the user, not by Claude.`);
  let res = null;
  let err = '';
  // A private tab's logins are not in the add-on's cookie jar: fetch from the
  // tab there (its content script sends the private window's cookies).
  if (!tab.incognito) {
    try { res = await dlFetch(url); } catch (e) { err = e.message; }
  }
  if (!res || res.status === 401 || res.status === 403) {
    try {
      const pr = await inPage(tab, 'pageFetch', { url, maxBytes: DL_MAX_BYTES }, 0);
      if (!res || pr.status < 400) res = pr;
    } catch (e) { err = err || e.message; }
  }
  if (!res) throw new Error(`Could not download ${redactUrl(url)}: ${err}`);
  if (res.status >= 400) throw new Error(`The server answered ${res.status} for ${redactUrl(url)} (not logged in there, or the link expired).`);
  const file = dlName(url, res.disposition, filename || suggested, res.contentType);
  const why = dlRefusal({ url, disposition: res.disposition, filename: file, contentType: res.contentType, data: res.data });
  if (why) throw new Error(`Refused: ${why}. Programs and scripts are downloaded by the user, not by Claude.`);
  return { download: true, data: res.data, file, size: res.size, contentType: res.contentType, url: redactUrl(url), status: res.status };
};

// An <a download> link the page chose: fetched as the page itself could
// (its own cookies and CORS rules), else with no cookies at all (a signed
// storage link). Never with the add-on's own cookie jar: that sent even the
// SameSite=Strict cookies of any site the page named, read-only sites too,
// and saved the answer (2026-12-07 security review).
// A link on the tab's own host keeps the user's login as in 0.1.40: GitHub's
// archive link redirects to codeload.github.com, which the page's fetch may
// not read, so it got 404 (0.1.41 live check).
//
// Every hop is checked, not just the link (2026-12-07 security review, run-2):
// - the add-on's cookies go only to the tab's own host and its subdomains
//   (same scheme and port), never to a read-only host: a same-host link that
//   redirected elsewhere took the cookies along, and a "same site" suffix
//   match let tenant.platform.com get platform.com's files;
// - a page never makes the add-on read a loopback or private-network address
//   it is not on itself: the cookieless fetch has no CORS limits, so a page
//   read a local service's answer through it.
function linkOrigin(u) {
  try {
    const x = new URL(u);
    return { scheme: x.protocol, host: x.hostname.toLowerCase().replace(/\.+$/, '').replace(/^www\./, ''), port: x.port };
  } catch (e) { return null; }
}
// Loopback, private, link-local and intranet names and addresses.
function privateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  if (h.includes(':')) return h === '::' || h === '::1' || /^(fc|fd|fe[89ab])/.test(h) || h.startsWith('::ffff:');
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return !h.includes('.') || /\.(localhost|local|internal|intranet|lan|home\.arpa|corp|test)$/.test(h);
}
// May the add-on send its cookies for this hop of a link on this tab?
function cookieHop(tabUrl, url) {
  const t = linkOrigin(tabUrl), u = linkOrigin(url);
  if (!t || !u || !t.host || t.scheme !== u.scheme || t.port !== u.port) return false;
  if (readOnlyEntry(u.host)) return false;
  return u.host === t.host || u.host.endsWith('.' + t.host);
}
// May a link on this tab reach this hop at all?
function reachableHop(tabUrl, url) {
  const t = linkOrigin(tabUrl), u = linkOrigin(url);
  if (!u) return false;
  if (!privateHost(u.host)) return true;
  if (!t || t.scheme !== u.scheme || t.port !== u.port) return false;
  return u.host === t.host || u.host.endsWith('.' + t.host);
}

// linkFetch's own requests, followed through webRequest: a hop that may not
// be reached is cancelled, and a hop that may not get the cookies has its
// Cookie header removed (redirects keep the request id).
const linkGuardsByUrl = new Map(); // url -> [guard]
const linkGuardsById = new Map();  // requestId -> guard
const guardKey = u => { try { const x = new URL(u); x.hash = ''; return x.href; } catch (e) { return String(u); } };
try {
  browser.webRequest.onBeforeRequest.addListener(d => {
    let g = linkGuardsById.get(d.requestId);
    if (!g) {
      const l = linkGuardsByUrl.get(guardKey(d.url));
      if (!l || !l.length) return {};
      g = l.shift();
      if (!l.length) linkGuardsByUrl.delete(guardKey(d.url));
      g.ids.push(d.requestId);
      linkGuardsById.set(d.requestId, g);
    }
    if (!reachableHop(g.tabUrl, d.url)) { g.refused = d.url; return { cancel: true }; }
    return {};
  }, { urls: ['<all_urls>'], tabId: -1 }, ['blocking']);
  browser.webRequest.onBeforeSendHeaders.addListener(d => {
    const g = linkGuardsById.get(d.requestId);
    if (!g || (g.cookies && cookieHop(g.tabUrl, d.url))) return {};
    if (g.cookies) g.stripped = true;
    return { requestHeaders: (d.requestHeaders || []).filter(h => h.name.toLowerCase() !== 'cookie') };
  }, { urls: ['<all_urls>'], tabId: -1 }, ['blocking', 'requestHeaders']);
} catch (e) { console.warn('[claude-bridge] link guard not set up:', e); }

async function guardedFetch(tabUrl, href, cookies) {
  const g = { tabUrl, cookies, ids: [], refused: '' };
  const k = guardKey(href);
  linkGuardsByUrl.set(k, [...(linkGuardsByUrl.get(k) || []), g]);
  try {
    let res;
    try {
      res = await dlFetch(href, { credentials: cookies ? 'include' : 'omit' });
    } catch (e) {
      if (g.refused) throw new Error(`it redirected to ${hostOf(g.refused) || 'a local address'}, a local or private-network address the page is not on`);
      throw e;
    }
    // A second check on where it ended, in case the guard did not see the request.
    if (!reachableHop(tabUrl, res.finalUrl || href)) throw new Error(`it ended on ${hostOf(res.finalUrl)}, a local or private-network address the page is not on`);
    if (cookies && !g.ids.length && res.finalUrl && !cookieHop(tabUrl, res.finalUrl)) throw new Error(`it redirected to ${hostOf(res.finalUrl)}, another site, with the login`);
    return res;
  } finally {
    const l = linkGuardsByUrl.get(k);
    if (l) { const i = l.indexOf(g); if (i >= 0) l.splice(i, 1); if (!l.length) linkGuardsByUrl.delete(k); }
    for (const id of g.ids) linkGuardsById.delete(id);
  }
}

// frame: the cross-origin frame that chose the link ({ id, origin }): fetched as
// that frame, whose own site's logins it may use, never the tab's.
async function linkFetch(tab, href, frame = null) {
  if (!/^https?:/i.test(href)) throw new Error('only http(s) links are fetched');
  const tabUrl = frame ? frame.origin : tab.url || '';
  if (cookieHop(tabUrl, href)) return guardedFetch(tabUrl, href, true);
  try {
    const r = await inPage(tab, 'pageOwnFetch', { url: href, maxBytes: DL_MAX_BYTES }, frame ? frame.id : 0);
    if (r && r.status < 400) return r;
  } catch (e) {
    if (/limit/.test(String(e && e.message))) throw e;
  }
  // The page could not read it itself; the add-on reads it only if it is not
  // a local or private-network address (that read has no CORS limits).
  if (!reachableHop(tabUrl, href)) throw new Error(`${hostOf(href) || 'it'} is a local or private-network address the page is not on`);
  return guardedFetch(tabUrl, href, false);
}

// Files the page tried to download during an action (hooks.js took them
// from <a download> clicks instead of Firefox's download manager). Returns
// { files: [...] for the MCP server to write, lines: reply text }.
async function takePageFiles(tab) {
  // Page loads that were files (onFileHeaders in background.js cancelled them
  // before Firefox's Save-As dialog), then what the page handed over itself.
  const loads = (mainFrameFiles.get(tab.id) || []).map(f => ({ href: f.href, name: f.name, load: true }));
  mainFrameFiles.delete(tab.id);
  let list = [];
  try { list = (await inPage(tab, 'pageFiles', {}, 0)) || []; } catch (e) { list = []; }
  // The frame the last action ran in, and frames that said they have one (see
  // noteFrameFile in background.js).
  const inFrames = new Set(fileFrames.get(tab.id) || []);
  if (actingFrame.get(tab.id)) inFrames.add(actingFrame.get(tab.id));
  fileFrames.delete(tab.id);
  const refused = [];
  let top = '';
  try { top = new URL(tab.url).origin; } catch (e) { /* none */ }
  for (const id of inFrames) {
    for (const f of (await inFrame(tab, 'pageFiles', {}, id)) || []) {
      if (f.host && readOnlyEntry(f.host)) { refused.push(`\nThe download of ${f.name || urlName(f.href) || 'a file'} in a frame of ${f.host} was not saved: that site is on the user's read-only list.`); continue; }
      list.push(f.origin === top ? f : { ...f, frame: { id, origin: f.origin } });
    }
  }
  let dropped = '';
  if (unaskedPageFiles.has(tab.id)) {
    // Made by the page with no command of Claude's (a drive-by download):
    // taken out of the page and dropped, never written.
    unaskedPageFiles.delete(tab.id);
    const names = list.map(f => f.name || urlName(f.href) || 'a file');
    if (names.length) dropped = `\nThe page itself (no command of yours) handed over ${names.join(', ')}: dropped, not saved.`;
    list = [];
  }
  list = [...loads, ...list];
  const files = [];
  const lines = refused;
  for (const f of list) {
    const label = f.name || urlName(f.href) || 'a file';
    try {
      let res;
      if (f.dataUrl) {
        const m = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,/i.exec(f.dataUrl);
        const body = f.dataUrl.slice(f.dataUrl.indexOf(',') + 1);
        const data = m && m[3] ? body : btoa(unescape(encodeURIComponent(decodeURIComponent(body))));
        res = { status: 200, contentType: (m && m[1]) || '', disposition: '', data, size: Math.floor(data.length * 3 / 4) };
      } else if (f.href && f.load) {
        // The tab itself went to this file (a click on an export link): the
        // browser had already sent that request with the user's cookies.
        res = await dlFetch(f.href);
      } else if (f.href) {
        res = await linkFetch(tab, f.href, f.frame);
      } else {
        lines.push(`\nThe page started a download of ${label}, but it could not be read (${f.error || 'unknown'}).`);
        continue;
      }
      if (res.size > DL_MAX_BYTES) { lines.push(`\nThe page's download of ${label} is over ${DL_MAX_BYTES / 1048576} MB: not saved.`); continue; }
      if (res.status >= 400) { lines.push(`\nThe page's download of ${label} failed: the server answered ${res.status}.`); continue; }
      const file = dlName(f.href || '', res.disposition, f.name, res.contentType);
      const why = dlRefusal({ url: f.href, disposition: res.disposition, filename: file, contentType: res.contentType, data: res.data });
      if (why) { lines.push(`\nThe page's download of ${file} was refused: ${why}.`); continue; }
      files.push({ file, data: res.data, size: res.size, contentType: res.contentType, url: f.href ? redactUrl(f.href) : '(made by the page)' });
    } catch (e) {
      lines.push(`\nThe page's download of ${label} failed: ${e.message || e}.`);
    }
  }
  return { files, lines: lines.join('') + dropped };
}

// Claude tabs whose page handed over a file (hooks.js tells us) not yet saved.
const pageFileTabs = new Set();
// How long a click waits for the file while the clicked control stays busy.
const BUSY_FILE_MS = 5000;
const BUSY_IDLE_MS = 1000;

// An action's reply plus the page's files, in the shape the MCP server writes.
// busy: the action left the clicked control disabled or aria-busy, as an
// Export button that builds its file first: wait for the file while it stays
// so (it ends at once when the control comes back or the page moves on).
async function withPageFiles(tab, text, busy = false) {
  if (busy) {
    const end = Date.now() + BUSY_FILE_MS;
    const started = Date.now();
    let waited = false;
    while (Date.now() < end) {
      // Past 1 s only while the page still waits for the network: a control
      // a click leaves disabled for good ("Added") must not cost 5 s.
      const log = netLogs.get(tab.id);
      if (Date.now() - started > BUSY_IDLE_MS && !(log && log.pending && log.pending.size)) break;
      let s = null;
      try { s = await inPage(tab, 'busyState', {}, actingFrame.get(tab.id) || 0); } catch (e) { break; }
      if (!s || s.files || !s.busy) break;
      waited = true;
      await sleep(100);
    }
    if (waited) text += `\n(Waited ${((Date.now() - started) / 1000).toFixed(1)} s while the clicked control was busy.)`;
  }
  pageFileTabs.delete(tab.id);
  const pf = await takePageFiles(tab);
  const t = text + pf.lines;
  return pf.files.length ? { text: t, files: pf.files } : t;
}

// Any later command on that tab: saves what the page handed over since.
async function lateFiles(tabId, text) {
  let tab;
  try { tab = await browser.tabs.get(tabId); } catch (e) { pageFileTabs.delete(tabId); return text; }
  const r = await withPageFiles(tab, '');
  if (typeof r === 'string') return text + r;
  return { text: text + '\nThe page finished a download after an earlier action:' + r.text, files: r.files };
}

// Downloads Firefox starts while an action runs (no tab id on download items,
// so: any download created meanwhile). stop() waits up to waitMs for them to
// finish and returns reply lines.
function watchDownloads() {
  if (!browser.downloads || !browser.downloads.onCreated) return { stop: async () => '' };
  const ids = [];
  const on = item => ids.push(item.id);
  browser.downloads.onCreated.addListener(on);
  return {
    async stop(waitMs = 3000) {
      browser.downloads.onCreated.removeListener(on);
      if (!ids.length) return '';
      const end = Date.now() + waitMs;
      let items = [];
      for (;;) {
        items = (await Promise.all(ids.map(id => browser.downloads.search({ id }).then(r => r[0]).catch(() => null)))).filter(Boolean);
        if (items.every(i => i.state !== 'in_progress') || Date.now() > end) break;
        await sleep(200);
      }
      return items.map(i => {
        const sz = i.fileSize > 0 ? i.fileSize : i.totalBytes;
        const kb = sz > 0 ? (sz < 10240 ? `${sz} B` : `${Math.round(sz / 1024)} KB`) : 'size unknown';
        if (i.state === 'complete') return `\nDownload: saved ${i.filename} (${kb}${i.mime ? ', ' + i.mime : ''}).`;
        if (i.state === 'interrupted') return `\nDownload of ${redactUrl(i.url)} failed: ${i.error || 'interrupted'}.`;
        const pct = i.totalBytes > 0 ? `, ${Math.round(100 * i.bytesReceived / i.totalBytes)}%` : '';
        return `\nDownload started: ${i.filename || redactUrl(i.url)} (still running${pct}; Firefox saves it to its download folder).`;
      }).join('');
    },
  };
}
