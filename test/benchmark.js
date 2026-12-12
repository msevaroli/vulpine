'use strict';
// Live benchmark of the Firefox bridge against the user's REAL Firefox.
//
//   node test/benchmark.js              run the benchmark (needs Firefox open, add-on ON)
//   node test/benchmark.js --serve      only serve the local bench page (for running the
//                                       same tasks by hand in another browser)
//   node test/benchmark.js --repeat 5   repeats per task (default 3, median reported)
//   node test/benchmark.js --no-public  skip the public sites
//   node test/benchmark.js --headless <extension dir> [--label x]
//                                       run in a throwaway headless Firefox with that add-on
//                                       folder (e.g. an unpacked older .xpi) instead of the
//                                       real one: an A/B between releases on the same pages.
//                                       Also measures page loads in a "user" tab (opened over
//                                       WebDriver BiDi, not by Claude) with and without Claude
//                                       tabs open, for the add-on's cost on the user's browsing.
//
// It opens its own tabs with tabs_create (they land in Claude's window), never
// reads or touches other tabs (no tabs_list), and closes its tabs at the end.
// Results: test/bench-results/firefox-<timestamp>.json plus a markdown table on stdout.
//
// Token estimates: text ~ chars/4. Images follow the Claude API rule for
// Opus 4.7+/Sonnet 5+ (long edge <= 2576 px, <= 3.75 MP, tokens = w*h/750, max 4784)
// and, for reference, the older rule (long edge <= 1568 px, <= 1.15 MP, ~1600 max).

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const SERVE_ONLY = args.includes('--serve');
const NO_PUBLIC = args.includes('--no-public');
const REPEAT = Number((args[args.indexOf('--repeat') + 1]) || 0) > 0 && args.includes('--repeat') ? Number(args[args.indexOf('--repeat') + 1]) : 3;
const argVal = name => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const HEADLESS_EXT = argVal('--headless') && path.resolve(argVal('--headless'));
const USER_LOAD_ONLY = args.includes('--user-load-only'); // headless: only the user-tab load cost
const LABEL = argVal('--label') || (HEADLESS_EXT ? path.basename(HEADLESS_EXT) : 'firefox');
const FIREFOX = process.env.FIREFOX || 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
const BIDI_PORT = 9334; // e2e.js uses 9333
// Headless runs talk over a private pipe, never to the user's real Firefox,
// with their own token file. Run from Claude Desktop (an MSIX app), a host
// that writes the default %LOCALAPPDATA% token lands in the app's private
// copy of AppData, which then hides the real token from every MCP server
// Claude starts ("Wrong bridge token"), as the 0.1.16 live check found.
const PIPE_ENV = HEADLESS_EXT ? { FIREFOX_BRIDGE_PIPE: '\\\\.\\pipe\\firefox-claude-bridge-bench-' + process.pid, FIREFOX_BRIDGE_TOKEN_FILE: path.join(require('os').tmpdir(), `fcb-bench-token-${process.pid}`, 'pipe-token'), FIREFOX_BRIDGE_ACTIVITY_LOG: path.join(require('os').tmpdir(), 'fcb-bench-activity.jsonl'), MOZ_HEADLESS_WIDTH: '1920', MOZ_HEADLESS_HEIGHT: '1200' } : {};
const PUBLIC_SITES = [
  { name: 'example.com', url: 'https://example.com/', find: 'domain' },
  { name: 'wikipedia', url: 'https://en.wikipedia.org/wiki/Web_browser', find: 'Firefox' },
  { name: 'github', url: 'https://github.com/', find: 'GitHub' },
];

// ---------------------------------------------------------------- bench pages
function benchPage(framePort) {
  const items = Array.from({ length: 40 }, (_, i) => `<li>List item number ${i + 1} with some filler text to read</li>`).join('');
  return `<!doctype html><html><head><title>Bench Page</title></head><body>
<h1>Bridge Bench Page</h1>
<p id="wd"></p>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted:' + document.getElementById('q').value">
  <label for="q">Search</label> <input id="q" name="q" type="text">
  <button type="submit">Go</button>
</form>
<div id="out"></div>
<p>Probes: <button id="trust" onclick="this.dataset.trusted = String(event.isTrusted); document.getElementById('probe').textContent = 'click isTrusted=' + event.isTrusted">Trusted click probe</button>
<button id="pop" onclick="const w = window.open('/popup', 'benchpop', 'width=420,height=300'); document.getElementById('probe').textContent = 'popup ' + (w ? 'opened' : 'blocked'); if (w) setTimeout(() => w.close(), 800)">Open popup</button>
<label for="file">Upload</label> <input type="file" id="file" onchange="document.getElementById('probe').textContent = 'files: ' + [...this.files].map(f => f.name + ':' + f.size).join(',')"></p>
<p id="probe">no probe yet</p>
<iframe id="xo" src="http://127.0.0.1:${framePort}/frame" width="420" height="90"></iframe>
<iframe id="so" srcdoc="<p>Same-origin frame text</p><button>Same-origin frame button</button>" width="420" height="90"></iframe>
<a href="/page2">Next page</a>
<ul>${items}</ul>
<div style="height:2500px">tall block</div>
<script>
document.getElementById('wd').textContent = 'navigator.webdriver=' + navigator.webdriver;
document.getElementById('q').addEventListener('keydown', e => { document.body.dataset.keyTrusted = String(e.isTrusted); });
</script>
</body></html>`;
}
const PAGE2 = '<!doctype html><title>Bench Page 2</title><p>Second bench page</p>';

// An app-like page (a feed of nested cards, like X, Gmail or a dashboard list):
// about 14,000 elements and an outline of ~400k chars, ten times read_page's default cap.
const BIG = `<!doctype html><html><head><title>Big Feed</title></head><body>
<nav aria-label="Main"><a href="/">Home</a> <a href="/big">Feed</a> <input aria-label="Search feed"></nav>
<main><h1>Feed</h1><div id="feed"></div></main>
<script>
const words = 'lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore'.split(' ');
let html = '';
for (let i = 1; i <= 1200; i++) {
  const text = Array.from({ length: 18 }, (_, k) => words[(i * 7 + k) % words.length]).join(' ');
  html += '<article class="card"><div class="w1"><div class="w2"><div class="hdr"><a href="/u/' + i + '">User ' + i + '</a> <span>· ' + (i % 23) + 'h</span></div>' +
    '<div class="body"><span>Post ' + i + ': ' + text + '</span></div>' +
    '<div class="actions" role="group" aria-label="Actions"><button aria-label="Reply">r</button><button aria-label="Like">l</button><button aria-label="Share">s</button></div></div></div></article>';
}
document.getElementById('feed').innerHTML = html;
</script></body></html>`;

// A page that never stops changing (a ticker, a JS animation, console logs), like
// live dashboards, chat apps and timelines: action replies wait for a quiet DOM.
const CHATTY = `<!doctype html><html><head><title>Chatty Page</title></head><body>
<h1>Chatty page</h1>
<div id="ticker">0</div><div id="bar" style="width:10px;height:4px;background:#888"></div>
<input id="q" aria-label="Chatty search">
<select id="s" aria-label="Chatty select"><option>alpha</option><option>beta</option></select>
<button id="b" onclick="this.textContent = 'clicked ' + (++window.n)">Chatty button</button>
<button id="hm" onmouseenter="document.getElementById('tip').hidden = false">Hover me</button><div id="tip" role="tooltip" hidden>Tip text</div>
<script>
window.n = 0;
let t = 0;
setInterval(() => { document.getElementById('ticker').textContent = String(++t); }, 30);
setInterval(() => { document.getElementById('bar').style.width = (10 + (t % 200)) + 'px'; }, 16);
setInterval(() => console.log('tick', t, { t }), 100);
</script></body></html>`;

// Change reports, console and network capture. logLoop measures console calls
// in this (hooked) frame; the data: frame runs the same loop without hooks.
const LOOP_SRC = 'function logLoop(n, level) { const t0 = performance.now(); for (let i = 0; i < n; i++) console[level]("loop message", i, { i }); return (performance.now() - t0) / n * 1000; }';
const TOOLS = `<!doctype html><html><head><title>Bench Tools</title></head><body>
<h1>Bench tools</h1>
<button id="plain" onclick="this.textContent = 'plain ' + (++window.p)">Plain button</button>
<button id="menu" aria-expanded="false" onclick="const m = document.createElement('div'); m.setAttribute('role', 'menu'); for (let i = 1; i <= 30; i++) { const b = document.createElement('div'); b.setAttribute('role', 'menuitem'); b.tabIndex = 0; b.textContent = 'Menu entry ' + i; m.append(b); } document.body.append(m); this.setAttribute('aria-expanded', 'true')">Open menu</button>
<button id="save" onclick="const d = document.createElement('div'); d.setAttribute('role', 'alert'); d.textContent = 'Saved!'; document.body.append(d); const u = document.createElement('button'); u.textContent = 'Undo'; document.body.append(u); this.remove()">Save button</button>
<button id="cf" onclick="document.title = 'confirm ' + confirm('Sure?')">Confirm button</button>
<iframe id="nat" src="data:text/html,${encodeURIComponent(`<script>${LOOP_SRC}; onmessage = e => parent.postMessage({ native: logLoop(e.data.n, e.data.level), level: e.data.level }, '*');</script>`)}" width="10" height="10"></iframe>
<script>
window.p = 0;
${LOOP_SRC}
window.nativeLoop = (n, level) => new Promise(r => { onmessage = e => { if (e.data && e.data.level === level) r(e.data.native); }; document.getElementById('nat').contentWindow.postMessage({ n, level }, '*'); });
window.runNative = (n, level) => { nativeLoop(n, level).then(v => { document.body.dataset['n' + level] = v; }); };
window.fetchMany = n => Promise.all(Array.from({ length: n }, (_, i) => fetch('/api/item?i=' + i + (i % 10 === 9 ? '&missing=1' : '')).then(r => r.status)));
for (let i = 0; i < 200; i++) console.log('load message', i);
</script></body></html>`;

// For the user-tab load cost: many subresources (webRequest) and frames (hooks.js).
const HEAVY = `<!doctype html><html><head><title>Heavy Load</title></head><body>
${Array.from({ length: 150 }, (_, i) => `<img src="/img?i=${i}" width="4" height="4">`).join('')}
${Array.from({ length: 20 }, (_, i) => `<iframe src="/page2?f=${i}" width="20" height="20"></iframe>`).join('')}
<script>for (let i = 0; i < 300; i++) console.log('heavy', i);</script>
</body></html>`;
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const FRAME = '<!doctype html><body style="margin:4px"><p>Cross-origin frame text</p><button onclick="this.textContent=\'frame clicked\'">Inside frame button</button></body>';
const POPUP = '<!doctype html><title>Bench Popup</title><p>popup window</p>';

function listen(handler) {
  const s = http.createServer(handler);
  return new Promise(r => s.listen(0, '127.0.0.1', () => r(s)));
}

async function startServers() {
  const frame = await listen((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FRAME); });
  const framePort = frame.address().port;
  const main = await listen((req, res) => {
    if (req.url.startsWith('/api/')) {
      const bad = req.url.includes('missing');
      res.writeHead(bad ? 404 : 200, { 'content-type': 'application/json' });
      res.end(bad ? '{"error":1}' : '{"ok":1}');
      return;
    }
    if (req.url.startsWith('/img')) { res.writeHead(200, { 'content-type': 'image/gif' }); res.end(GIF); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url.startsWith('/page2')) res.end(PAGE2);
    else if (req.url.startsWith('/popup')) res.end(POPUP);
    else if (req.url.startsWith('/big')) res.end(BIG);
    else if (req.url.startsWith('/chatty')) res.end(CHATTY);
    else if (req.url.startsWith('/tools')) res.end(TOOLS);
    else if (req.url.startsWith('/heavy')) res.end(HEAVY);
    else res.end(benchPage(framePort));
  });
  return { main, frame, base: `http://127.0.0.1:${main.address().port}/` };
}

// ---------------------------------------------------------------- image math
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}
function pngSize(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
function imageSize(b64) {
  const buf = Buffer.from(b64, 'base64');
  return { bytes: buf.length, ...(pngSize(buf) || jpegSize(buf) || { width: 0, height: 0 }) };
}
// Downscale to fit the model's limits, then w*h/750.
function imageTokens(w, h, { maxEdge, maxPx, cap }) {
  let s = Math.min(1, maxEdge / Math.max(w, h));
  if (w * h * s * s > maxPx) s = Math.sqrt(maxPx / (w * h));
  const W = Math.round(w * s), H = Math.round(h * s);
  return { tokens: Math.min(cap, Math.ceil(W * H / 750)), sentWidth: W, sentHeight: H };
}
const NEW_RULE = { maxEdge: 2576, maxPx: 3.75e6, cap: 4784 };
const OLD_RULE = { maxEdge: 1568, maxPx: 1.15e6, cap: 1600 };

// ---------------------------------------------------------------- MCP client
function mcpClient() {
  const proc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...PIPE_ENV, FIREFOX_BRIDGE_SESSION_LABEL: 'bench' } });
  let buf = '';
  let id = 0;
  const waits = new Map();
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); }
    }
  });
  const request = (method, params) => new Promise(r => {
    const i = ++id;
    waits.set(i, r);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
  });
  const call = async (name, a = {}) => {
    const t0 = process.hrtime.bigint();
    const m = await request('tools/call', { name, arguments: a });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const r = m.result;
    const text = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
    const img = r.content.find(c => c.type === 'image');
    return { ms, error: !!r.isError, text, image: img };
  };
  return { proc, request, call };
}

// ---------------------------------------------------------------- headless Firefox
const sleep = ms => new Promise(r => setTimeout(r, ms));
function pipeUp() {
  return new Promise(res => {
    const s = require('net').connect(PIPE_ENV.FIREFOX_BRIDGE_PIPE);
    s.once('connect', () => { s.end(); res(true); });
    s.once('error', () => res(false));
  });
}
function bidi(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const waits = new Map();
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); }
  };
  return new Promise((resolve, reject) => {
    ws.onerror = () => reject(new Error('BiDi websocket error'));
    ws.onopen = () => resolve({
      send: (method, params) => new Promise(r => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }),
      close: () => ws.close(),
    });
  });
}
// Throwaway profile, headless, extension installed as a temporary add-on.
async function startHeadless(extDir) {
  const os = require('os');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fcb-bench-'));
  const ff = spawn(FIREFOX, ['--headless', '--no-remote', '--profile', profile, `--remote-debugging-port=${BIDI_PORT}`, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, ...PIPE_ENV } });
  let session = null;
  for (let i = 0; i < 60 && !session; i++) {
    await sleep(500);
    try { session = await bidi(`ws://127.0.0.1:${BIDI_PORT}/session`); } catch (e) { /* not yet */ }
  }
  if (!session) throw new Error('headless Firefox did not start');
  await session.send('session.new', { capabilities: {} });
  const inst = await session.send('webExtension.install', { extensionData: { type: 'path', path: extDir } });
  if (inst.error) throw new Error('install failed: ' + inst.message);
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await sleep(500); up = await pipeUp(); }
  if (!up) throw new Error('bridge pipe did not open (is the native host registered? run install.ps1)');
  const stop = async () => {
    try { session.close(); } catch (e) { /* closed */ }
    ff.kill();
    await sleep(1500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* locked */ }
    try { fs.rmSync(path.dirname(PIPE_ENV.FIREFOX_BRIDGE_TOKEN_FILE), { recursive: true, force: true }); } catch (e) { /* ignore */ }
  };
  return { session, stop };
}

// Load time of a page in a tab that is NOT Claude's (opened over BiDi): what
// the add-on costs the user's own browsing. Median of n loads, in ms, from the
// page's own navigation timing.
async function userTabLoad(session, url, n = 5) {
  const ctx = (await session.send('browsingContext.create', { type: 'tab' })).result.context;
  const times = [];
  for (let i = 0; i < n; i++) {
    await session.send('browsingContext.navigate', { context: ctx, url: url + (url.includes('?') ? '&' : '?') + 'n=' + i + '-' + Date.now(), wait: 'complete' });
    const r = await session.send('script.evaluate', {
      expression: 'JSON.stringify((() => { const e = performance.getEntriesByType("navigation")[0]; return [e.domContentLoadedEventEnd - e.startTime, e.loadEventEnd - e.startTime]; })())',
      target: { context: ctx }, awaitPromise: false,
    });
    try { times.push(JSON.parse(r.result.result.value)); } catch (e) { /* skip */ }
  }
  const hooked = await session.send('script.evaluate', { expression: 'String(typeof console.log)', target: { context: ctx }, awaitPromise: false });
  await session.send('browsingContext.close', { context: ctx });
  return {
    dcl: Math.round(median(times.map(t => t[0]))), load: Math.round(median(times.map(t => t[1]))),
    all: times.map(t => Math.round(t[1])), ok: !!(hooked.result && hooked.result.result),
  };
}

// ---------------------------------------------------------------- run
const rows = [];
const median = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

async function measure(mcp, site, task, name, argsFn, { repeat = REPEAT, before, after } = {}) {
  const times = [];
  let last;
  for (let i = 0; i < repeat; i++) {
    if (before) await before();
    last = await mcp.call(name, typeof argsFn === 'function' ? argsFn() : argsFn);
    if (after) after(last);
    times.push(last.ms);
    if (last.error) break;
  }
  const row = {
    site, task, tool: name,
    ms: Math.round(median(times)), msAll: times.map(Math.round),
    error: last.error ? last.text.slice(0, 200) : null,
    textChars: last.text.length,
    textTokens: Math.ceil(last.text.length / 4),
  };
  if (last.image) {
    const sz = imageSize(last.image.data);
    const nw = imageTokens(sz.width, sz.height, NEW_RULE);
    const od = imageTokens(sz.width, sz.height, OLD_RULE);
    Object.assign(row, {
      imgBytes: sz.bytes, imgWidth: sz.width, imgHeight: sz.height,
      imgTokens: nw.tokens, imgSentAs: `${nw.sentWidth}x${nw.sentHeight}`,
      imgTokensOldModels: od.tokens,
    });
  }
  row.totalTokens = row.textTokens + (row.imgTokens || 0);
  rows.push(row);
  console.error(`${site.padEnd(28)} ${task.padEnd(30)} ${String(row.ms).padStart(6)} ms  ${String(row.textChars).padStart(6)} ch` +
    (row.imgBytes ? `  img ${row.imgWidth}x${row.imgHeight} ${(row.imgBytes / 1024).toFixed(0)} KB ~${row.imgTokens} tok` : '') +
    (row.error ? '  ERROR ' + row.error : ''));
  return last;
}

const refOf = (txt, re) => { const m = txt.split('\n').find(l => re.test(l)); const r = m && /\[(ref_\d+)\]/.exec(m); return r && r[1]; };

(async () => {
  const servers = await startServers();
  if (SERVE_ONLY) {
    console.log(`Bench page: ${servers.base}  (cross-origin frame on port ${servers.frame.address().port}). Ctrl+C to stop.`);
    return;
  }
  const headless = HEADLESS_EXT ? await startHeadless(HEADLESS_EXT) : null;
  const mcp = mcpClient();
  const myTabs = new Set();
  const extra = {};
  try {
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '0' } });
    const base = servers.base;
    const L = 'local bench page';

    // Size of the tool definitions Claude Code loads into every conversation.
    const tl = (await mcp.request('tools/list', {})).result.tools;
    const defs = JSON.stringify(tl);
    extra.toolDefs = { tools: tl.length, chars: defs.length, tokens: Math.ceil(defs.length / 4),
      perTool: Object.fromEntries(tl.map(t => [t.name, JSON.stringify(t).length])) };
    console.error(`tool definitions: ${tl.length} tools, ${defs.length} chars (~${extra.toolDefs.tokens} tokens)`);

    // The user's own browsing before Claude has any tab (no hooks registered).
    if (headless) {
      await userTabLoad(headless.session, base + 'heavy', 2); // warm up caches
      extra.userTabNoClaude = await userTabLoad(headless.session, base + 'heavy', USER_LOAD_ONLY ? 15 : 7);
      console.error('user tab load, no Claude tabs:', extra.userTabNoClaude);
    }
    if (headless && USER_LOAD_ONLY) {
      // Claude's tab on another site (localhost vs 127.0.0.1), then on the user's site.
      const t = JSON.parse((await mcp.call('tabs_create', { url: base.replace('127.0.0.1', 'localhost') + 'page2' })).text).tabId;
      myTabs.add(t);
      await userTabLoad(headless.session, base + 'heavy', 2);
      extra.userTabWithClaude = await userTabLoad(headless.session, base + 'heavy', 15);
      await mcp.call('navigate', { tabId: t, url: base + 'page2' });
      extra.userTabWithClaudeSameSite = await userTabLoad(headless.session, base + 'heavy', 15);
      await mcp.call('tabs_close', { tabId: t });
      myTabs.delete(t);
      await sleep(500);
      extra.userTabAfterClaude = await userTabLoad(headless.session, base + 'heavy', 15);
      console.log(JSON.stringify({ label: LABEL, ...extra, toolDefs: undefined }));
      return;
    }

    // tabs_create: open + close each time, so every sample is a fresh tab.
    let tabId;
    const created = await measure(mcp, L, 'tabs_create (new tab + load)', 'tabs_create', { url: base }, {
      before: async () => { if (tabId) { await mcp.call('tabs_close', { tabId }); myTabs.delete(tabId); tabId = null; } },
      after: r => { if (!r.error) { tabId = JSON.parse(r.text).tabId; myTabs.add(tabId); } },
    });
    if (created.error || !tabId) throw new Error('tabs_create failed: ' + created.text);

    const page = await measure(mcp, L, 'read_page (all)', 'read_page', { tabId });
    await measure(mcp, L, 'read_page (interactive)', 'read_page', { tabId, filter: 'interactive' });
    await measure(mcp, L, 'find "Search"', 'find', { tabId, query: 'Search' });
    await measure(mcp, L, 'get_page_text', 'get_page_text', { tabId });
    const qRef = refOf(page.text, /textbox "Search"/);
    await measure(mcp, L, 'click (ref)', 'click', { tabId, ref: qRef });
    await measure(mcp, L, 'type "hello"', 'type', { tabId, ref: qRef, text: 'hello' }, { repeat: 1 });
    await measure(mcp, L, 'key Enter (submit)', 'key', { tabId, keys: 'Enter' }, { repeat: 1 });
    const sub = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("out").textContent' });
    await measure(mcp, L, 'scroll down 5', 'scroll', { tabId, direction: 'down', amount: 5 });
    await mcp.call('scroll', { tabId, direction: 'up', amount: 100 });
    await measure(mcp, L, 'screenshot (default scale 1)', 'screenshot', { tabId });
    await measure(mcp, L, 'screenshot scale 0.5', 'screenshot', { tabId, scale: 0.5 });
    await measure(mcp, L, 'screenshot scale 0.25', 'screenshot', { tabId, scale: 0.25 });
    await measure(mcp, L, 'screenshot region 800x400 (2x)', 'screenshot', { tabId, region: [0, 0, 800, 400] });
    await measure(mcp, L, 'navigate (url)', 'navigate', { tabId, url: base + 'page2' }, {
      before: async () => { await mcp.call('navigate', { tabId, url: base }); },
    });
    await measure(mcp, L, 'navigate back', 'navigate', { tabId, url: 'back' }, {
      before: async () => { await mcp.call('navigate', { tabId, url: base + 'page2' }); },
    });
    await measure(mcp, L, 'javascript_exec (tiny)', 'javascript_exec', { tabId, code: '1+1' });

    // ---- capability probes (on the local page only)
    const probes = {};
    probes.submitResult = sub.text;
    await mcp.call('navigate', { tabId, url: base });
    let p = await mcp.call('read_page', { tabId });
    await mcp.call('click', { tabId, ref: refOf(p.text, /button "Trusted click probe"/) });
    probes.clickIsTrusted = (await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("trust").dataset.trusted' })).text;
    await mcp.call('type', { tabId, ref: refOf(p.text, /textbox "Search"/), text: 'x' });
    await mcp.call('key', { tabId, keys: 'a' });
    probes.keyIsTrusted = (await mcp.call('javascript_exec', { tabId, code: 'document.body.dataset.keyTrusted' })).text;
    const pop = await mcp.call('click', { tabId, ref: refOf(p.text, /button "Open popup"/) });
    // A blocked popup comes back as a new (selected) Claude tab: close it, so the
    // bench tab is the selected one again, as in the 0.1.7 runs.
    for (const m of pop.text.matchAll(/tab (\d+)/g)) if (Number(m[1]) !== tabId) { await mcp.call('tabs_close', { tabId: Number(m[1]) }); }
    probes.popupFromClick = (await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("probe").textContent' })).text;
    probes.webdriver = (await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("wd").textContent' })).text;
    probes.crossOriginFrameInReadPage = /Cross-origin frame text|Inside frame button/.test(p.text);
    probes.sameOriginFrameInReadPage = /Same-origin frame text/.test(p.text);
    probes.crossOriginFind = (await mcp.call('find', { tabId, query: 'Inside frame button' })).text.slice(0, 200);
    probes.fileInputListed = /Upload/.test(p.text);
    probes.viewport = (/Viewport: (\d+x\d+)/.exec(p.text) || [])[1];
    console.error('probes', probes);

    // ---- actions the first list missed, on the same static page
    await mcp.call('navigate', { tabId, url: base });
    p = await mcp.call('read_page', { tabId });
    await measure(mcp, L, 'hover (ref)', 'hover', { tabId, ref: refOf(p.text, /link "Next page"/) });
    await measure(mcp, L, 'form_input (text)', 'form_input', { tabId, ref: refOf(p.text, /textbox "Search"/), value: 'abc' });
    await measure(mcp, L, 'type (ref) x3', 'type', { tabId, ref: refOf(p.text, /textbox "Search"/), text: 'xyz' });

    // ---- a big app-like page: read_page builds the whole outline since 0.1.8
    const B = 'big feed (14k elements)';
    await measure(mcp, B, 'navigate (url)', 'navigate', { tabId, url: base + 'big' }, { repeat: 1 });
    const bigPage = await measure(mcp, B, 'read_page (all)', 'read_page', { tabId });
    const off = Number((/continue with offset: (\d+)/.exec(bigPage.text) || [])[1]) || 0;
    await measure(mcp, B, 'read_page offset (page 2)', 'read_page', { tabId, offset: off });
    await measure(mcp, B, 'read_page (interactive)', 'read_page', { tabId, filter: 'interactive' });
    await measure(mcp, B, 'read_page viewport_only', 'read_page', { tabId, viewport_only: true });
    await measure(mcp, B, 'read_page ref_id (one card)', 'read_page', { tabId, ref_id: refOf(bigPage.text, /article/) || 'ref_1' });
    await measure(mcp, B, 'find "Post 1100:"', 'find', { tabId, query: 'Post 1100:' });
    await measure(mcp, B, 'get_page_text', 'get_page_text', { tabId });
    await measure(mcp, B, 'click (ref)', 'click', { tabId, ref: refOf(bigPage.text, /button "Like"/) });
    // The outline alone, inside the page: cut at 40k chars (0.1.7) vs built in full (0.1.8).
    extra.bigOutline = {};
    for (const mc of [40000, 2000000]) {
      const r = await measure(mcp, B, `in-page outline, max_chars ${mc}`, 'javascript_exec', { tabId, code:
        `const t0 = performance.now(); const r = window.__fcb.call('outline', { max_chars: ${mc} }, 0); ` +
        `JSON.stringify({ ms: Math.round(performance.now() - t0), lines: r.lines.length, chars: r.lines.join('\\n').length })` });
      try { extra.bigOutline[mc] = JSON.parse(r.text); } catch (e) { extra.bigOutline[mc] = r.text.slice(0, 200); }
    }
    console.error('in-page outline', extra.bigOutline);

    // ---- a page that never stops changing: actions wait for a quiet DOM
    const C = 'chatty page';
    await mcp.call('navigate', { tabId, url: base + 'chatty' });
    const cp = await mcp.call('read_page', { tabId });
    await measure(mcp, C, 'read_page (all)', 'read_page', { tabId });
    await measure(mcp, C, 'click (ref)', 'click', { tabId, ref: refOf(cp.text, /button "Chatty button"/) });
    await measure(mcp, C, 'type "hello"', 'type', { tabId, ref: refOf(cp.text, /textbox "Chatty search"/), text: 'hello' });
    await measure(mcp, C, 'key Tab', 'key', { tabId, keys: 'Tab' });
    await measure(mcp, C, 'hover (ref)', 'hover', { tabId, ref: refOf(cp.text, /button "Hover me"/) });
    await measure(mcp, C, 'form_input (select)', 'form_input', { tabId, ref: refOf(cp.text, /combobox "Chatty select"/), value: 'beta' });
    await measure(mcp, C, 'scroll down 3', 'scroll', { tabId, direction: 'down' });
    await measure(mcp, C, 'read_console (default 50)', 'read_console', { tabId });

    // ---- change reports, dialogs, console and network
    const T = 'tools page';
    const toolsTab = async () => { await mcp.call('navigate', { tabId, url: base + 'tools' }); return mcp.call('read_page', { tabId }); };
    let tp = await toolsTab();
    await measure(mcp, T, 'click, nothing notable changes', 'click', { tabId, ref: refOf(tp.text, /button "Plain button"/) });
    await measure(mcp, T, 'click opens a 30-item menu', 'click', { tabId, ref: refOf(tp.text, /button "Open menu"/) }, { repeat: 1 });
    await measure(mcp, T, 'click: alert + new button', 'click', { tabId, ref: refOf(tp.text, /button "Save button"/) }, { repeat: 1 });
    await measure(mcp, T, 'click: confirm() dialog', 'click', { tabId, ref: refOf(tp.text, /button "Confirm button"/) }, { repeat: 1 });
    tp = await toolsTab();
    await measure(mcp, T, 'read_console (200 load logs)', 'read_console', { tabId });
    await measure(mcp, T, 'read_console only_errors', 'read_console', { tabId, only_errors: true });
    // Cost of one console call in the hooked frame vs the same loop in the
    // data: frame (no hooks there), in microseconds.
    const loop = await mcp.call('javascript_exec', { tabId, code:
      'const P = window.wrappedJSObject; const out = {}; ' +
      'for (const lv of ["log", "error"]) { out[lv] = Math.round(P.logLoop(2000, lv) * 100) / 100; ' +
      'P.runNative(2000, lv); ' +
      'for (let i = 0; i < 100 && document.body.dataset["n" + lv] == null; i++) await new Promise(r => setTimeout(r, 50)); ' +
      'out[lv + "_unhooked"] = Math.round(Number(document.body.dataset["n" + lv]) * 100) / 100; } return JSON.stringify(out);' });
    try { extra.consoleCallMicros = JSON.parse(loop.text); } catch (e) { extra.consoleCallMicros = loop.text.slice(0, 200); }
    console.error('console call cost (µs):', extra.consoleCallMicros);
    await mcp.call('javascript_exec', { tabId, code: 'window.wrappedJSObject.fetchMany(100); 1' });
    await sleep(1500);
    await measure(mcp, T, 'read_network (default 50)', 'read_network', { tabId });
    await measure(mcp, T, 'read_network only_failed', 'read_network', { tabId, only_failed: true });
    await measure(mcp, T, 'read_network limit 300', 'read_network', { tabId, limit: 300 });

    // A Claude tab that is not the selected one in Claude's window (another
    // tab was opened after it): Firefox clamps its page timers to ~1 s.
    const G = 'background Claude tab';
    tp = await toolsTab();
    const front = JSON.parse((await mcp.call('tabs_create', { url: base + 'page2' })).text).tabId;
    myTabs.add(front);
    const hid = await mcp.call('javascript_exec', { tabId, code: 'document.hidden' });
    probes.backgroundTabHidden = hid.text.trim();
    await measure(mcp, G, 'click: confirm() dialog', 'click', { tabId, ref: refOf(tp.text, /button "Confirm button"/) });
    await measure(mcp, G, 'click, nothing notable changes', 'click', { tabId, ref: refOf(tp.text, /button "Plain button"/) });
    await mcp.call('tabs_close', { tabId: front });
    myTabs.delete(front);

    // The user's own browsing while Claude has a tab open (hooks registered).
    if (headless) {
      extra.userTabWithClaude = await userTabLoad(headless.session, base + 'heavy', 7);
      console.error('user tab load, Claude tab open:', extra.userTabWithClaude);
    }

    // ---- public sites
    if (!NO_PUBLIC) {
      for (const s of PUBLIC_SITES) {
        await measure(mcp, s.name, 'navigate (url)', 'navigate', { tabId, url: s.url }, { repeat: 1 });
        await measure(mcp, s.name, 'read_page (all)', 'read_page', { tabId });
        await measure(mcp, s.name, 'read_page (interactive)', 'read_page', { tabId, filter: 'interactive' });
        await measure(mcp, s.name, 'find', 'find', { tabId, query: s.find });
        await measure(mcp, s.name, 'get_page_text', 'get_page_text', { tabId });
        await measure(mcp, s.name, 'screenshot (default scale 1)', 'screenshot', { tabId });
        await measure(mcp, s.name, 'screenshot scale 0.5', 'screenshot', { tabId, scale: 0.5 });
        const t = await mcp.call('javascript_exec', { tabId, code: 'document.title + " | webdriver=" + navigator.webdriver' });
        probes['title:' + s.name] = t.text.slice(0, 120);
      }
    }

    let version = '?';
    try { version = JSON.parse(fs.readFileSync(path.join(HEADLESS_EXT || path.join(ROOT, 'extension'), 'manifest.json'), 'utf8')).version; } catch (e) { /* unknown */ }
    const out = { when: new Date().toISOString(), label: LABEL, headless: !!headless, addon: version, repeat: REPEAT, probes, extra, rows };
    const dir = path.join(__dirname, 'bench-results');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${headless ? 'headless-' : ''}${LABEL}-${out.when.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 1));
    console.log(`| site | task | median ms | text chars | ~text tok | image | img KB | ~img tok (Opus 4.7+) | ~img tok (older) |`);
    console.log('|---|---|---:|---:|---:|---|---:|---:|---:|');
    for (const r of rows) {
      console.log(`| ${r.site} | ${r.task} | ${r.ms} | ${r.textChars} | ${r.textTokens} | ${r.imgWidth ? r.imgWidth + 'x' + r.imgHeight : ''} | ${r.imgBytes ? (r.imgBytes / 1024).toFixed(0) : ''} | ${r.imgTokens || ''} | ${r.imgTokensOldModels || ''} |`);
    }
    console.log('\nSaved ' + file);
  } catch (e) {
    console.error('benchmark failed:', e.stack || e);
    process.exitCode = 1;
  } finally {
    for (const id of myTabs) { try { await mcp.call('tabs_close', { tabId: id }); } catch (e) { /* gone */ } }
    mcp.proc.kill();
    if (headless) await headless.stop();
    servers.main.close();
    servers.frame.close();
  }
})();
