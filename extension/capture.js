'use strict';
// capture_responses: keeps the bodies of the responses one of Claude's tabs
// receives whose URL contains a given text, e.g. the candle data a charting app
// loads for itself. The page keeps doing its own requests with its own login;
// nothing here reads cookies, tokens or storage, and the bodies only reach
// Claude when it asks (as files with save_to, or short previews).
//
// Loaded after background.js (same global scope): uses handlers, claudeTabs,
// redactUrl. webRequest.filterResponseData needs the webRequestBlocking
// permission. Listeners exist only while a capture runs, and only for that tab.

const CAP_MAX_BYTES = 64 * 1024 * 1024;   // kept per tab before older bodies are dropped
const CAP_MAX_ENTRIES = 500;
const CAP_PREVIEW = 300;                   // chars per body in a reply without save_to
// Login and token endpoints are never captured, whatever the filter says.
const CAP_AUTH_URL = /securetoken\.googleapis|identitytoolkit|\/oauth|\/o\/oauth2|\/token(\b|[?#/])|\/auth(\/|\?|$)|\/login|\/signin|\/session(s)?(\/|\?|$)|accounts\.google|\/saml|\/sso/i;

const captures = new Map(); // tabId -> { filter, entries: [], bytes, dropped, skipped, listeners, open: Map(requestId -> pending) }

function capStop(tabId) {
  const c = captures.get(tabId);
  if (!c) return null;
  for (const [ev, fn] of c.listeners) ev.removeListener(fn);
  c.listeners = [];
  for (const p of c.open.values()) { try { p.filter.disconnect(); } catch (e) { /* done */ } }
  c.open.clear();
  return c;
}

function capStore(c, entry) {
  c.entries.push(entry);
  c.bytes += entry.size;
  while (c.entries.length > CAP_MAX_ENTRIES || (c.bytes > CAP_MAX_BYTES && c.entries.length > 1)) {
    const old = c.entries.shift();
    c.bytes -= old.size;
    c.dropped++;
  }
}

function capConcat(chunks) {
  let n = 0;
  for (const b of chunks) n += b.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const b of chunks) { out.set(new Uint8Array(b), o); o += b.byteLength; }
  return out;
}

function capBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const capIsText = type => !type || /^text\/|json|javascript|xml|csv|x-www-form-urlencoded/i.test(type);

function capStart(tabId, filter) {
  capStop(tabId);
  // metaByUrl: status and type by URL as well. On a site with a Service
  // Worker, Firefox reports each request twice: the page's request, which ends
  // in a "ServiceWorker fallback redirection" with the headers but no body,
  // then the worker's own request with the body but often no header event.
  // The first one is not stored (swMerged counts it); its headers go to the second.
  const c = { filter, entries: [], bytes: 0, dropped: 0, skipped: 0, swMerged: 0, listeners: [], open: new Map(), meta: new Map(), metaByUrl: new Map(), started: Date.now() };
  captures.set(tabId, c);
  const onBefore = d => {
    if (!String(d.url).includes(filter)) return;
    if (CAP_AUTH_URL.test(d.url)) { c.skipped++; return; }
    let f;
    try { f = browser.webRequest.filterResponseData(d.requestId); } catch (e) { return; }
    const p = { filter: f, chunks: [], url: d.url, method: d.method, type: d.type, t: Math.round(d.timeStamp), status: null, contentType: '' };
    c.open.set(d.requestId, p);
    f.ondata = e => { p.chunks.push(e.data); f.write(e.data); };
    const finish = error => {
      c.open.delete(d.requestId);
      const bytes = capConcat(p.chunks);
      p.chunks = null;
      if (!bytes.length && error && /serviceworker/i.test(error)) { c.swMerged++; return; } // the body follows in the worker's request
      capStore(c, { requestId: d.requestId, rawUrl: p.url, url: redactUrl(p.url), method: p.method, type: p.type === 'xmlhttprequest' ? 'xhr' : p.type, t: p.t, size: bytes.length, bytes, error });
    };
    f.onstop = () => { try { f.close(); } catch (e) { /* closed */ } finish(null); };
    f.onerror = () => finish(String(f.error || 'failed'));
  };
  // Header events reach the add-on asynchronously, sometimes after the body has
  // ended, so status and type are kept apart and joined at read time.
  const onHeaders = d => {
    if (!String(d.url).includes(filter)) return;
    const h = (d.responseHeaders || []).find(x => x.name.toLowerCase() === 'content-type');
    const m = { status: d.statusCode, contentType: h ? String(h.value).split(';')[0].trim() : '' };
    c.meta.set(d.requestId, m);
    if (c.meta.size > CAP_MAX_ENTRIES * 2) c.meta.delete(c.meta.keys().next().value);
    c.metaByUrl.delete(d.url); // most recent last
    c.metaByUrl.set(d.url, m);
    if (c.metaByUrl.size > CAP_MAX_ENTRIES * 2) c.metaByUrl.delete(c.metaByUrl.keys().next().value);
  };
  const opts = { urls: ['<all_urls>'], tabId };
  browser.webRequest.onBeforeRequest.addListener(onBefore, opts, ['blocking']);
  browser.webRequest.onHeadersReceived.addListener(onHeaders, opts, ['responseHeaders']);
  browser.webRequest.onCompleted.addListener(onHeaders, opts, ['responseHeaders']);
  c.listeners = [[browser.webRequest.onBeforeRequest, onBefore], [browser.webRequest.onHeadersReceived, onHeaders], [browser.webRequest.onCompleted, onHeaders]];
  return c;
}

// Status and content type for stored entries (see onHeaders). An entry read
// before its headers arrived keeps status null.
function capMeta(c, entries) {
  for (const e of entries) {
    const m = c.meta.get(e.requestId) || c.metaByUrl.get(e.rawUrl);
    if (m) { e.status = m.status; e.contentType = m.contentType; c.meta.delete(e.requestId); }
    else { e.status = e.status ?? null; e.contentType = e.contentType || ''; }
    if (!e.contentType && e.size) e.contentType = capSniff(e.bytes);
    // No body and no status: the page's Service Worker (or its cache) answered
    // it, so nothing passed through the network for filterResponseData to see.
    if (!e.size && e.status == null) e.uncaptured = 'answered by the page\'s Service Worker or cache, so the body never crossed the network and could not be captured';
  }
  return entries;
}

// A content type from the first bytes, for bodies whose headers never came.
function capSniff(b) {
  let i = 0;
  while (i < b.length && i < 64 && (b[i] === 0x20 || b[i] === 0x0a || b[i] === 0x0d || b[i] === 0x09 || b[i] === 0xef || b[i] === 0xbb || b[i] === 0xbf)) i++;
  if (b[i] === 0x7b || b[i] === 0x5b) return 'application/json';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57) return 'image/webp';
  if (b[i] === 0x3c) return 'text/html';
  return '';
}

browser.tabs.onRemoved.addListener(id => { if (capStop(id)) captures.delete(id); });

handlers.capture_responses = async ({ tabId, action = 'start', url_filter, save_to, keep }, sessionId) => {
  const tab = await resolveTab(tabId);
  const id = tab.id;
  if (!claudeTabs.has(id)) throw new Error('capture_responses works only in your own tabs (open one with tabs_create).');
  const owner = tabOwner.get(id);
  if (sessionId && owner && owner !== sessionId && sessionAlive(sessions.get(owner))) throw new Error(`Tab ${id} belongs to another Claude session; open your own tab with tabs_create.`);
  const c = captures.get(id);
  if (action === 'start') {
    const filter = String(url_filter || '').trim();
    if (filter.length < 3) throw new Error('url_filter is required (at least 3 characters of the URLs to keep, e.g. "/api/v1/candles").');
    capStart(id, filter);
    return `Capturing responses of tab ${id} whose URL contains "${filter}". Now load or use the page (navigate, scroll, click), then call capture_responses with action "read" (save_to to write the bodies to files). Login and token endpoints are never captured.`;
  }
  if (!c) throw new Error(`No capture in tab ${id}. Start one with action "start" and a url_filter.`);
  if (action !== 'read' && action !== 'stop') throw new Error('action is "start", "read" or "stop".');
  if (c.open.size) await new Promise(r => setTimeout(r, 300)); // let finishing bodies land
  else await new Promise(r => setTimeout(r, 50)); // and late header events
  if (action === 'stop') { capStop(id); captures.delete(id); }
  const entries = capMeta(c, c.entries).map(({ requestId, rawUrl, ...e }) => e);
  const pending = c.open.size;
  if (!(keep === true || keep === 'true') || action === 'stop') { c.entries = []; c.bytes = 0; }
  // Counts since the last read, so a later reply doesn't repeat an old loss.
  const head = { tabId: id, filter: c.filter, capturing: action !== 'stop', pending, dropped: c.dropped, skipped: c.skipped, swMerged: c.swMerged, count: entries.length };
  c.dropped = 0;
  c.skipped = 0;
  c.swMerged = 0;
  if (save_to != null && save_to !== '' && save_to !== false) {
    // The MCP server writes the files; bodies travel as base64.
    return { ...head, save_to, bodies: entries.map(e => ({ ...e, bytes: undefined, data: capBase64(e.bytes) })) };
  }
  const dec = new TextDecoder('utf-8');
  return {
    ...head,
    entries: entries.map(e => ({
      ...e, bytes: undefined,
      preview: e.uncaptured ? `(not captured: ${e.uncaptured})`
        : capIsText(e.contentType) ? dec.decode(e.bytes.subarray(0, CAP_PREVIEW * 4)).slice(0, CAP_PREVIEW) : `(binary, ${e.contentType || 'unknown type'})`,
    })),
  };
};
