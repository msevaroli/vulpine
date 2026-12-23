'use strict';
// End-to-end test: starts a throwaway headless Firefox profile, installs the
// extension as a temporary add-on over WebDriver BiDi, then drives a local
// test page through the real MCP server -> bridge -> extension chain.
// Needs install.ps1 to have run (native host registered). Does not touch the
// user's normal Firefox profile.
//
//   node test/e2e.js                 all checks
//   node test/e2e.js --only=round50  one group, while working on it

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const FIREFOX = process.env.FIREFOX || 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
const BIDI_PORT = Number(process.env.BIDI_PORT) || 9333; // BIDI_PORT=… when another program holds 9333 (adb can)
let PAGE_PORT = 0; // picked by the OS
// A private pipe, so the test never talks to the user's real Firefox (whose
// bridge owns the default pipe). Firefox passes its environment to the host.
const PIPE = '\\\\.\\pipe\\firefox-claude-bridge-test-' + process.pid;
// A headless screen big enough for Claude's 1280x800 window.
// Idle tab cleanup after 10 s instead of 15 min, checked at the end of the run.
const IDLE_MS = 10000;
// Files the page downloads during a click are saved by the MCP server: into a temp folder here.
const SERVER_DOWNLOADS = path.join(os.tmpdir(), 'fcb-server-dl-' + process.pid);
// The pipe token, the activity log and a read-only policy of the test's own (ro.localhost is read-only).
const TOKEN_FILE = path.join(os.tmpdir(), `fcb-token-${process.pid}`, 'pipe-token');
const ACTIVITY_LOG = path.join(os.tmpdir(), `fcb-activity-${process.pid}.jsonl`);
const TEST_POLICY = { readOnlySites: ['# test', 'ro.localhost', 'bücher.localhost', 'secret.site.localhost'], jsMode: 'on' };
const TEST_ENV = { ...process.env, FIREFOX_BRIDGE_PIPE: PIPE, FIREFOX_BRIDGE_IDLE_MS: String(IDLE_MS), FIREFOX_BRIDGE_ACT_WINDOW_MS: '4000', FIREFOX_BRIDGE_DOWNLOAD_DIR: SERVER_DOWNLOADS, FIREFOX_BRIDGE_RECIPE_DIR: path.join(SERVER_DOWNLOADS, 'recipes'), FIREFOX_BRIDGE_TOKEN_FILE: TOKEN_FILE, FIREFOX_BRIDGE_ACTIVITY_LOG: ACTIVITY_LOG, FIREFOX_BRIDGE_TEST_POLICY: JSON.stringify(TEST_POLICY), MOZ_HEADLESS_WIDTH: '1920', MOZ_HEADLESS_HEIGHT: '1200' };

const PAGE1 = `<!doctype html><html><head><title>Bridge Test</title></head><body>
<h1>Bridge Test Page</h1>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent='submitted:'+document.getElementById('name').value+':'+document.getElementById('agree').checked+':'+document.getElementById('color').value">
  <label for="name">Your name</label> <input id="name" type="text">
  <label><input type="checkbox" id="agree"> I agree</label>
  <select id="color"><option value="r">Red</option><option value="g">Green</option></select>
  <input type="password" id="pw" aria-label="Password">
  <button type="submit">Send</button>
</form>
<div id="out"></div>
<div id="clicky" style="cursor:pointer;padding:10px" onclick="this.textContent='div was clicked'">Click me div</div>
<button id="dead">Dead button</button> <button id="classy" onclick="this.classList.toggle('on')">Class button</button>
<a href="/page2">Go to page 2</a>
<a href="/page2?via=blank" target="_blank">Page 2 in a new tab</a>
<button id="popbtn" onclick="window.open('/page2?via=popup', 'pop', 'width=400,height=300')">Open popup window</button>
<button id="steps" onclick="setTimeout(() => { this.textContent = 'step 1'; setTimeout(() => { this.textContent = 'step 2 done'; }, 70); }, 70)">Two step button</button>
<label for="up">Attachments</label> <input type="file" id="up" multiple onchange="document.getElementById('upout').textContent = 'files:' + [...this.files].map(f => f.name + ':' + f.size).join(',')">
<div id="upout"></div>
<div id="dz" role="region" aria-label="Drop zone" style="padding:10px;border:1px dashed" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.getElementById('dzout').textContent = 'dropped:' + [...event.dataTransfer.files].map(f => f.name).join(',')">Drop files here</div>
<div id="dzout"></div>
<div style="height:3000px">tall block</div>
</body></html>`;
const PAGE2 = '<!doctype html><title>Page 2</title><p>Second page here</p>';
const slowPost = { aborted: 0, finished: 0 };
const ROUND44_PAGE = `<!doctype html><html><head><title>Round 44</title></head><body>
<label for="amt">Amount</label> <select id="amt"><option>Escolha…</option><option>US$\u00a02.000,00</option><option>US$\u00a010.000,00</option><option>US$\u00a0100.000,00</option></select>
<label for="topic">Topic</label> <select id="topic"><option>Please Select</option><option>User login and access issues</option><option>Trade execution and platform functionality</option><option>Trade reports and exports</option></select>
<p id="total">Total US$\u00a01.234,56 due</p>
<table><tr><td>Stop Loss</td><td>12</td></tr></table>
<button id="send" onclick="this.textContent='Sending'; fetch('/slowpost', { method: 'POST', body: 'mail' }).then(() => { this.textContent = 'Sent'; })">Send mail</button>
</body></html>`;
// Trusted (OS) input: the button and input record event.isTrusted.
const TRUST_PAGE = `<!doctype html><html><head><title>Trust Test</title></head><body style="margin:0">
<button id="tb" style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="this.textContent = 'trusted:' + event.isTrusted">Trust button</button>
<input id="ti" aria-label="Trust input" style="position:absolute;left:100px;top:200px;width:200px" onkeydown="document.getElementById('kout').textContent = 'key:' + event.key + ':' + event.isTrusted">
<input id="tpw" type="password" aria-label="Trust password" style="position:absolute;left:100px;top:300px;width:200px">
<div id="kout" style="position:absolute;left:100px;top:240px">no key</div>
</body></html>`;
// FCB_HEADFUL=1 runs a visible Firefox and also tests trusted input, which
// briefly takes over the real mouse and keyboard focus.
const HEADFUL = process.env.FCB_HEADFUL === '1';
// A page embedding a frame from a second origin (another port, and "localhost"
// instead of 127.0.0.1, so a different site: an out-of-process frame).
// The frame's content box starts at (105, 105): left/top 100 + 5px border.
const FRAMES_PAGE = port => `<!doctype html><html><head><title>Frames Test</title></head><body style="margin:0">
<h1 style="margin:0;height:50px">Frames host</h1>
<iframe id="xf" title="Partner widget" src="http://localhost:${port}/inner" style="position:absolute;left:100px;top:100px;width:400px;height:200px;border:5px solid black"></iframe>
</body></html>`;
// Button center in frame coordinates: (20 + 60, 60 + 15) = (80, 75), so (185, 180) in the top viewport.
// It holds a frame from the first origin again (A > B > A): content at (105 + 200, 105 + 20) = (305, 125),
// its button centered at (10 + 40, 10 + 10) there, so (355, 145) in the top viewport.
const FRAME_INNER = port => `<!doctype html><html><head><title>Inner frame</title></head><body style="margin:0">
<p style="margin:0">Inside the frame text</p>
<input id="fi" aria-label="Frame input" style="position:absolute;left:20px;top:20px;width:150px;height:20px">
<button id="fb" style="position:absolute;left:20px;top:60px;width:120px;height:30px;padding:0" onclick="window.n = (window.n || 0) + 1; this.textContent = 'frame clicked ' + window.n">Frame button</button>
<input type="password" id="fpw" aria-label="Frame password" style="position:absolute;left:20px;top:110px">
<iframe title="Nested widget" src="http://127.0.0.1:${port}/nested" style="position:absolute;left:200px;top:20px;width:150px;height:100px;border:0"></iframe>
</body></html>`;
// Dialogs, page-change reports, console and network capture.
const TOOLS_PAGE = `<!doctype html><html><head><title>Tools Test</title>
<script>console.log('page loaded %s', 'ok', { a: 1 }); console.warn('careful now');</script></head><body>
<button id="cf" onclick="document.getElementById('dout').textContent = 'confirm:' + confirm('Really delete?')">Confirm button</button>
<button id="pr" onclick="document.getElementById('dout').textContent = 'prompt:' + prompt('Your name?', 'x')">Prompt button</button>
<button id="al" onclick="alert('Hello there'); document.getElementById('dout').textContent = 'alert done'">Alert button</button>
<button id="la" onclick="setTimeout(() => alert('later'), 1500)">Later alert button</button>
<style>.panel { opacity: 0; visibility: hidden; transition: opacity 60s, visibility 60s; } .panel.open { opacity: 1; visibility: visible; }</style>
<button id="op" onclick="document.getElementById('pn').classList.add('open')">Open panel button</button>
<div id="pn" class="panel" role="dialog" aria-label="Slow panel"><button>Panel action</button></div>
<button id="sv" onclick="const d = document.createElement('div'); d.setAttribute('role', 'alert'); d.textContent = 'Saved!'; document.body.append(d); const b = document.createElement('button'); b.textContent = 'Undo'; b.onclick = () => { b.textContent = 'undone'; }; document.body.append(b); this.remove();">Save button</button>
<button id="er" onclick="setTimeout(() => { throw new Error('boom from click'); }, 0); console.error('bad thing', 42)">Error button</button>
<button id="nt" onclick="fetch('/api/ok?token=secret123&q=1'); fetch('/api/missing')">Fetch button</button>
<div id="dout"></div>
</body></html>`;
// A long app-like page (outline far over read_page's 40k default) and a page
// that never stops changing (ticker, JS animation, console logs).
const BIG_PAGE = `<!doctype html><html><head><title>Big Test</title></head><body><main id="feed"></main><script>
let h = '';
for (let i = 1; i <= 600; i++) h += '<article><div><div><a href="/u/' + i + '">User ' + i + '</a> <span>Card ' + i + ' text with a few words in it to read</span></div><div role="group" aria-label="Actions"><button aria-label="Like ' + i + '">l</button><button aria-label="Share">s</button></div></div></article>';
document.getElementById('feed').innerHTML = h;
</script></body></html>`;
const CHATTY_PAGE = `<!doctype html><html><head><title>Chatty Test</title></head><body>
<div id="ticker">0</div><div id="bar" style="width:10px;height:4px"></div>
<input id="cq" aria-label="Chatty input">
<button id="cb" onclick="setTimeout(() => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Chatty dialog'); d.innerHTML = '<button>Dialog OK</button>'; document.body.append(d); }, 60)">Chatty open</button>
<script>let t = 0; setInterval(() => { document.getElementById('ticker').textContent = String(++t); }, 25);
setInterval(() => { document.getElementById('bar').style.width = (10 + t % 100) + 'px'; }, 16);
setInterval(() => console.log('tick', t), 100);</script></body></html>`;
// Content that arrives late: a spinner, then results, then a redirect.
// Real-site findings (fxreplay, X, Intercom), reduced to local widgets.
const INPUT_PAGE = `<!doctype html><html><head><title>Input Test</title></head><body>
<!-- fxreplay's stop loss / take profit: the app reads the field only on "change". -->
<label>Commit field <input id="cof" value="100"></label> <span id="cofout">model:100</span>
<button id="save" onclick="document.getElementById('saved').textContent='saved:'+window.cofModel">Save order</button> <span id="saved"></span>
<!-- PrimeNG InputNumber style: inserts digits itself on keypress (which || keyCode), reverts other input. -->
<label>Price field <input id="pn" value=""></label> <span id="pnout">pn:</span>
<!-- Disabled controls, a Like button whose own label changes, a wrapper-labelled icon button. -->
<button id="dis" disabled onclick="this.textContent='ran'">Disabled action</button>
<div role="button" aria-disabled="true" tabindex="0">Soft disabled</div>
<button id="like" aria-label="836 Likes. Like" onclick="this.setAttribute('aria-label', this.getAttribute('aria-label').startsWith('836') ? '837 Likes. Liked' : '836 Likes. Like')">♥</button>
<p-button aria-label="Previous Hour"><button id="prevh" onclick="document.getElementById('hour').textContent='hour:8'"><svg width="10" height="10"></svg></button></p-button> <span id="hour">hour:9</span>
<!-- A chart canvas that captures the pointer, like TradingView-style libraries. -->
<canvas id="cv" width="200" height="80" style="border:1px solid"></canvas> <span id="cvout">canvas:idle</span>
<!-- A panel that appears 400 ms after the click (after the quiet period). -->
<button id="late" onclick="setTimeout(() => { const d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Late panel'); d.innerHTML = '<button>Late OK</button>'; document.body.appendChild(d); }, 400)">Open late panel</button>
<!-- Key handlers: a throttled step (one per 40 ms) and an alt+1 shortcut. -->
<input id="keys" aria-label="Key target"> <span id="steps">steps:0</span> <span id="alt">alt:none</span>
<!-- Two controls with the same name, for click { name, nth }. -->
<button onclick="document.getElementById('dupout').textContent='dup:1'">Dup action</button> <button onclick="document.getElementById('dupout').textContent='dup:2'">Dup action</button> <span id="dupout">dup:none</span>
<!-- A single-page-app view switch. -->
<button id="spa" onclick="history.pushState({}, '', '/input/view2'); document.getElementById('view').innerHTML = Array.from({ length: 20 }, (_, i) => '<button>View2 item ' + i + '</button>').join('')">Switch view</button>
<div id="view"></div>
<script>
window.cofModel = '100';
document.getElementById('cof').addEventListener('change', e => { window.cofModel = e.target.value; document.getElementById('cofout').textContent = 'model:' + e.target.value; });
const pn = document.getElementById('pn'); let pnModel = '';
pn.addEventListener('keypress', e => { const code = e.which || e.keyCode; const ch = String.fromCharCode(code); if (code !== 13) e.preventDefault(); if (/[0-9.]/.test(ch)) { pnModel += ch; pn.value = pnModel; document.getElementById('pnout').textContent = 'pn:' + pnModel; } });
pn.addEventListener('input', () => { pn.value = pnModel; });
const cv = document.getElementById('cv');
cv.addEventListener('pointerdown', e => { cv.setPointerCapture(e.pointerId); document.getElementById('cvout').textContent = 'canvas:down captured=' + cv.hasPointerCapture(e.pointerId); });
cv.addEventListener('pointerup', e => { document.getElementById('cvout').textContent += ' up'; });
let last = 0, steps = 0;
document.getElementById('keys').addEventListener('keydown', e => {
  if (e.key === 'ArrowRight') { const t = performance.now(); if (t - last >= 40) { last = t; steps++; document.getElementById('steps').textContent = 'steps:' + steps; } }
  if (e.altKey && e.code === 'Digit1') document.getElementById('alt').textContent = 'alt:1';
});
</script>
</body></html>`;
const WAIT_PAGE = `<!doctype html><html><head><title>Wait Test</title></head><body>
<div id="spin">Loading results…</div>
<button id="go" onclick="setTimeout(() => { document.getElementById('spin').remove(); const d = document.createElement('div'); d.id = 'res'; d.innerHTML = '<h2>Results ready</h2><button class=&quot;act&quot;>Open result</button>'; document.body.append(d); }, 400)">Start</button>
<button id="nav" onclick="setTimeout(() => { location.href = '/page2?arrived=1'; }, 300)">Redirect later</button>
<div id="hid" style="display:none">Hidden words here</div>
</body></html>`;
const NESTED = `<!doctype html><html><head><title>Nested</title></head><body style="margin:0">
<button style="position:absolute;left:10px;top:10px;width:80px;height:20px;padding:0" onclick="this.textContent = 'nested ok'">Nested button</button>
</body></html>`;

// capture_responses: a page that loads its own data (JSON, an image, a token call).
const CAPTURE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const CAPTURE_PAGE = `<!doctype html><html><head><title>Capture Test</title></head><body><div id="st">loading</div>
<button id="more" onclick="fetch('/api/candles?n=3&again=1').then(r => r.text()).then(() => { this.textContent = 'more done'; })">More data</button><script>
Promise.all([
  fetch('/api/candles?n=20000&key=topsecret').then(r => r.json()),
  fetch('/api/candles/chart.png').then(r => r.blob()),
  fetch('/api/candles/oauth/token').then(r => r.json()),
]).then(() => { document.getElementById('st').textContent = 'capture done'; });
</script></body></html>`;

// 0.1.12 live findings (X, YouTube, Reddit, CNN, VS Code, TradingView, fxreplay, Maps), reduced to local widgets.
const HAIRY_PAGE = `<!doctype html><html><head><title>Hairy Test</title></head><body>
<!-- X's photo viewer: an overflow:hidden carousel positioned by scrollLeft; its Next button is already visible. -->
<div id="car" style="width:300px;height:60px;overflow:hidden;position:relative;white-space:nowrap">
  <div style="display:inline-block;width:300px;height:60px;background:#ddd">photo 1</div><div style="display:inline-block;width:300px;height:60px;background:#bbb">photo 2</div><div style="display:inline-block;width:300px;height:60px">photo 3</div>
  <button aria-label="Next slide" style="position:absolute;left:250px;top:15px" onclick="document.getElementById('carout').textContent='next'">›</button>
</div><span id="carout">idle</span>
<!-- Reddit / CNN: inline script source and hidden display:contents tooltips must not become text. -->
<faceplate-loader><script>(() => { window.SMLx = 'SML.load source'; })()</script></faceplate-loader>
<a href="#img">Photo link<script>function imageLoadError(img) { return 1; }</script></a>
<rpl-popper style="display:contents"><span style="display:none">Locked post</span></rpl-popper>
<!-- VS Code: the page moves focus itself and tracks it with focus events. -->
<button id="openpal" onclick="document.getElementById('pal').focus()">Open palette</button>
<input id="pal" aria-label="Palette input"> <span id="paltrack">tracked:none</span>
<!-- TradingView: "1" on the chart opens an interval box and focuses it; the rest of the keys go there. -->
<div id="chart" tabindex="0" aria-label="Chart area" style="width:200px;height:40px;border:1px solid">chart</div>
<input id="intv" aria-label="Interval box" style="display:none">
<!-- fxreplay: real buttons inside a role=button header; a switch labelled by its sibling. -->
<div role="button" tabindex="0" aria-label="Session card">Session card <button aria-label="View session summary" onclick="document.getElementById('sumout').textContent='summary'">S</button></div> <span id="sumout">none</span>
<fxr-switch><button role="switch" aria-checked="false" onclick="this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true')"></button><span class="fxr-switch__label" onclick="this.previousElementSibling.click()">Stop loss</span></fxr-switch>
<!-- VS Code: a tab named by its child's aria-label; Monaco's aria-hidden editor surface. -->
<ul role="tablist"><li role="tab" aria-label=""><a href="#explorer" aria-label="Explorer (Ctrl+Shift+E)"><svg width="8" height="8"></svg></a></li></ul>
<div class="view-lines" aria-hidden="true" style="height:20px">const x = 1;</div>
<!-- Reddit: empty clickable boxes add nothing to the interactive list. -->
<div class="empty-click" style="cursor:pointer;width:20px;height:20px"></div><div class="empty-click" style="cursor:pointer;width:20px;height:20px"></div>
<!-- Reddit: the page lives in light DOM slotted through display:contents wrappers and nested shadow roots. -->
<outer-app><inner-wrap><button>Slotted button</button></inner-wrap></outer-app>
<!-- A native range (Firefox moves it only on real input), and TradingView's box that opens a few ms after the keydown. -->
<input type="range" id="rng" aria-label="Native range" min="0" max="100" value="50" style="width:200px"> <span id="rngout">rng:50</span>
<input type="range" id="vrng" aria-label="Vertical range" min="0" max="10" value="5" style="writing-mode:vertical-lr;height:100px;width:20px"> <input type="range" id="orng" aria-label="Orient range" orient="vertical" min="0" max="10" value="5" style="height:100px;width:20px">
<div id="chart2" tabindex="0" aria-label="Async chart" style="width:200px;height:30px;border:1px solid">chart 2</div>
<input id="intv2" aria-label="Async interval box" style="display:none">
<!-- Maps: a wheel zooms; a slider drags with pointer capture; HTML drag-and-drop. -->
<div id="map" style="width:200px;height:60px;border:1px solid" aria-label="Map">map</div> <span id="zoom">zoom:10</span>
<div id="track" style="position:relative;width:300px;height:20px;background:#eee"><div id="knob" role="slider" aria-label="Volume" aria-valuenow="0" style="position:absolute;left:0;width:20px;height:20px;background:#333"></div></div>
<div id="card" draggable="true" style="width:80px;border:1px solid">Drag card</div> <div id="bin" style="width:120px;height:40px;border:1px dashed">Drop bin</div> <span id="dndout">dnd:none</span>
<script>
const pal = document.getElementById('pal');
pal.addEventListener('focus', () => { document.getElementById('paltrack').textContent = 'tracked:pal'; });
const chart = document.getElementById('chart'), intv = document.getElementById('intv');
chart.addEventListener('keydown', e => { if (/^[0-9]$/.test(e.key)) { intv.style.display = ''; intv.focus(); } });
document.getElementById('map').addEventListener('wheel', e => { e.preventDefault(); const z = document.getElementById('zoom'); z.textContent = 'zoom:' + (Number(z.textContent.slice(5)) + (e.deltaY < 0 ? 1 : -1)); }, { passive: false });
const knob = document.getElementById('knob'), track = document.getElementById('track');
knob.addEventListener('pointerdown', e => { knob.setPointerCapture(e.pointerId); knob.dataset.drag = '1'; });
knob.addEventListener('pointermove', e => { if (!knob.dataset.drag) return; const r = track.getBoundingClientRect(); const v = Math.max(0, Math.min(280, e.clientX - r.left - 10)); knob.style.left = v + 'px'; knob.setAttribute('aria-valuenow', String(Math.round(v / 2.8))); });
knob.addEventListener('pointerup', () => { delete knob.dataset.drag; });
document.getElementById('card').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'card-1'));
customElements.define('inner-wrap', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<div style="display:contents"><slot></slot></div>'; } });
customElements.define('outer-app', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<div style="display:contents"><slot></slot></div>'; } });
const rng = document.getElementById('rng');
const showRng = () => { document.getElementById('rngout').textContent = 'rng:' + rng.value; };
rng.addEventListener('input', showRng); rng.addEventListener('change', showRng);
const chart2 = document.getElementById('chart2'), intv2 = document.getElementById('intv2');
chart2.addEventListener('keydown', e => { if (/^[0-9]$/.test(e.key)) { const k = e.key; setTimeout(() => { intv2.style.display = ''; intv2.value = k; intv2.focus(); }, 6); } });
const bin = document.getElementById('bin');
bin.addEventListener('dragover', e => e.preventDefault());
bin.addEventListener('drop', e => { e.preventDefault(); document.getElementById('dndout').textContent = 'dnd:' + e.dataTransfer.getData('text/plain'); });
</script></body></html>`;
// download and request_user: a signed-in file (cookie set by the page), an
// image with a srcset, an export link Firefox downloads, a program, and a
// "challenge" that goes away by itself.
// 2026-12-07 security review, run-2: links the page hands over that redirect,
// point at a parent host or at a local service; a popup; rich text and an upload.
const R2_PAGE = (port, internalPort) => {
  const hand = (label, href, name) => `<button onclick="const a = document.createElement('a'); a.href = ${JSON.stringify(href).replace(/"/g, '&quot;')}; a.download = '${name}'; a.click();">${label}</button>`;
  return `<!doctype html><html><head><title>R2 page</title></head><body>
${hand('Redirect to read-only', '/dl/r2redir?to=ro', 'r2-ro.csv')}
${hand('Redirect to other site', '/dl/r2redir?to=other', 'r2-other.csv')}
${hand('Redirect to read-only child', '/dl/r2redir?to=rochild', 'r2-rochild.csv')}
${hand('Parent export', `http://site.localhost:${port}/dl/r2secret?from=parent`, 'r2-parent.csv')}
${hand('Internal export', `http://127.0.0.1:${internalPort}/internal`, 'r2-internal.txt')}
<button onclick="window.open('/dl/r2pop')">Pop</button>
<div contenteditable="true" aria-label="R2 editor"></div><input type="file" aria-label="R2 attachments">
</body></html>`;
};
const DL_PAGE = `<!doctype html><html><head><title>Download Test</title></head><body>
<a id="report" href="/dl/report.csv">Monthly report</a>
<img id="photo" alt="Chart photo" src="/dl/img-small.png" srcset="/dl/img-small.png 100w, /dl/img-large.png 2048w" width="50" height="20">
<a id="exp" href="/dl/export.csv" download="export.csv">Export CSV</a>
<a id="plain" href="/dl/export.csv?plain=1">Plain export link</a>
<button id="blobexp" onclick="const b = new Blob(['x,y\\n3,4\\n'], { type: 'text/csv' }); const u = window.URL.createObjectURL(b); const a = document.createElement('a'); a.href = u; a.download = 'blob-export.csv'; a.click(); window.URL.revokeObjectURL(u);">Export blob</button>
<a id="prog" href="/dl/setup.exe">Get installer</a>
<button id="slowexp" onclick="const btn = this; btn.disabled = true; fetch('/dl/slow-data').then(r => r.text()).then(t => { const u = window.URL.createObjectURL(new Blob([t], { type: 'text/csv' })); const a = document.createElement('a'); a.href = u; a.download = 'slow-export.csv'; a.click(); window.URL.revokeObjectURL(u); btn.disabled = false; });">Slow export</button>
<button id="lateexp" onclick="setTimeout(() => { const u = window.URL.createObjectURL(new Blob(['late,1\\n'], { type: 'text/csv' })); const a = document.createElement('a'); a.href = u; a.download = 'late-export.csv'; a.click(); }, 1500);">Late export</button>
<button id="once" onclick="this.disabled = true; this.textContent = 'Added';">Add once</button>
<button id="scripts" onclick="for (const n of ['t.py', 't.chm', 't.xlsm', 't.xll', 't.mht']) { const a = document.createElement('a'); a.href = 'data:text/plain,print(1)'; a.download = n; a.click(); }">Script files</button>
<button id="xsite" onclick="const a = document.createElement('a'); a.href = location.protocol + '//ro.localhost:' + location.port + '/dl/xsite.csv'; a.download = 'xsite.csv'; a.click();">Cross-site export</button>
<button id="sibexp" onclick="const a = document.createElement('a'); a.href = '/dl/sib-redirect'; a.download = 'sib.csv'; a.click();">Sibling export</button>
<a id="wrapped" href="/dl/photo/1"><img src="/dl/img-small.png" alt="Wrapped photo" width="30" height="20"></a>
<div id="challenge">Verify you are human</div>
<button id="solve" onclick="setTimeout(() => document.getElementById('challenge').remove(), 1500)">Arm challenge</button>
</body></html>`;
// 0.1.16: a feed (read_page selector/query, get_page_text selector), a
// single-page app that draws its view after the load event, and a page for
// the read-only policy (served on ro.localhost, which the test policy lists).
// The 2026-12-04 usage review (0.1.26): content in a closed shadow root, two
// buttons whose names share a word, a control with no name, exports the page
// builds after the click, a rich editor that handles paste, a plain one, and
// a virtualized list that only keeps the rows on screen.
// round50: from the 2026-12-23 real-use review and the Markdown reader.
const BLOB_FILE = (name, body) => `{ const a = document.createElement('a'); a.href = window.URL.createObjectURL(new Blob([${JSON.stringify(body).replace(/"/g, "'")}], { type: 'text/csv' })); a.download = '${name}'; a.click(); }`;
const ROUND50_PAGE = framePort => `<!doctype html><html><head><title>Round 50</title></head><body>
<button onclick="fetch('/fail50?a', { method: 'POST' })">Broken export</button>
<button onclick="fetch('/fail50?b', { method: 'POST' }).then(() => setTimeout(() => fetch('/fine50?b', { method: 'POST' }).then(() => ${BLOB_FILE('retried.csv', 'r,1')}), 1000))">Retried export</button>
<button onclick="fetch('/fail50?quick', { method: 'POST' }); fetch('/fine50?slow', { method: 'POST' }).then(() => setTimeout(() => ${BLOB_FILE('patient.csv', 'p,1')}, 5000))">Patient export</button>
<button onclick="document.querySelector('x-palette').open()">Snooze 50</button>
<p>After sending: reopen the other ticket</p>
<button onclick="setTimeout(() => { const b = document.createElement('button'); b.textContent = 'Reopen'; document.body.append(b); }, 1500)">Resolve ticket</button>
<button onclick="document.getElementById('ad').contentWindow.postMessage('go', '*')">Top action</button>
<x-palette></x-palette>
<div id="vt" style="height:300px;width:300px;overflow:auto"><div id="vti" style="position:relative;height:4800px"></div></div>
<iframe title="Report bot" src="http://localhost:${framePort}/bot50" style="width:500px;height:160px"></iframe>
<iframe title="Own frame" src="/own50" style="width:300px;height:60px"></iframe>
<iframe id="ad" title="Ad" src="http://127.0.0.1:${framePort}/ad50" style="width:300px;height:60px"></iframe>
<script>
customElements.define('x-palette', class extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<div></div>'; }
  open() { this.shadowRoot.firstChild.innerHTML = '<button>Until tomorrow</button>'; }
});
// Rows drawn on the animation frame after a scroll event, as many virtualized tables do.
const vt = document.getElementById('vt'), vti = document.getElementById('vti');
function draw50() { const f = Math.floor(vt.scrollTop / 40); let h = ''; for (let i = f; i < Math.min(120, f + 9); i++) h += '<div class="r50" style="position:absolute;top:' + i * 40 + 'px">Order ' + (i + 1) + ' of 120</div>'; vti.innerHTML = h; }
let queued = false;
vt.addEventListener('scroll', () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; draw50(); }); });
draw50();
</script></body></html>`;
const BOT50_PAGE = `<!doctype html><title>Bot</title><p>Report bot</p><input id="ask" aria-label="Ask the bot...">
<button onclick="document.getElementById('said').textContent = 'asked:' + document.getElementById('ask').value">Send question</button> <button>In both frames</button>
<button onclick="${BLOB_FILE('frame-report.csv', 'f,1')}">Download CSV</button> <a href="/framelink50" download="frame-link.csv">Frame link</a> <span id="said"></span>`;
const OWN50_PAGE = `<!doctype html><title>Own</title><button onclick="${BLOB_FILE('own-frame.csv', 'o,1')}">Own frame export</button>`;
const AD50_PAGE = `<!doctype html><title>Ad</title><button>In both frames</button><script>addEventListener('message', () => ${BLOB_FILE('ad.csv', 'ad,1')});</script>`;
const MD50_PAGE = `<!doctype html><title>Md 50</title><main><h1>Prices</h1>
<table><thead><tr><th rowspan="2">Region</th><th colspan="2">Price</th></tr><tr><th>Net</th><th>Gross</th></tr></thead>
<tbody><tr><td rowspan="2">EU</td><td>10</td><td>12</td></tr><tr><td>20</td><td>24</td></tr><tr><td>US</td><td rowspan="0">30</td><td>33</td></tr><tr><td>BR</td><td>44</td></tr></tbody></table>
<div aria-hidden="true"><table><tr><th>Key</th><th>Value</th></tr><tr style="display:none"><td>Unseen row</td><td>x</td></tr><tr><td>Seen row</td><td>y</td></tr></table></div>
<p><a href="/doc?id=1&utm_source=mail&fbclid=zz">Tracked link</a> <a href="/reset?user=2&token=abc123">Reset link</a> <a href="/zip?zipcode=99">Plain link</a></p></main>`;
const REVIEW_PAGE = `<!doctype html><html><head><title>Review page</title></head><body>
<h1>Review page</h1>
<div id="host"></div>
<p id="status">idle</p>
<button onclick="document.getElementById('status').textContent = 'composer closed'">Enviar mensagem</button>
<button onclick="document.getElementById('status').textContent = 'message sent'">Enviar (ctrl + enter)</button>
<div id="noname" class="icon-only" style="width:30px;height:30px;background:#ccc;cursor:pointer" onclick="document.getElementById('status').textContent = 'icon clicked'"></div>
<button onclick="setTimeout(() => { const u = window.URL.createObjectURL(new Blob(['w,1\\n'], { type: 'text/csv' })); const a = document.createElement('a'); a.href = u; a.download = 'wait-export.csv'; a.click(); }, 1200);">Late export A</button>
<button onclick="setTimeout(() => { const u = window.URL.createObjectURL(new Blob(['c,1\\n'], { type: 'text/csv' })); const a = document.createElement('a'); a.href = u; a.download = 'cond-export.csv'; a.click(); }, 1200);">Late export B</button>
<div id="rich" contenteditable="true" aria-label="Rich editor" style="border:1px solid #888;min-height:30px"></div>
<div id="plainedit" contenteditable="true" aria-label="Plain editor" style="border:1px solid #888;min-height:30px"></div>
<textarea id="offta" class="memo" aria-label="Off area" disabled></textarea>
<textarea id="ta" class="memo" aria-label="Notes area"></textarea>
<div id="prefilled" contenteditable="true" aria-label="Prefilled editor" style="border:1px solid #888;min-height:30px"><p>Old paragraph one</p><p>Old paragraph two</p></div>
<div id="modeled" contenteditable="true" aria-label="Model editor" style="border:1px solid #888;min-height:30px"></div>
<div id="lazy" contenteditable="true" aria-label="Lazy editor" style="border:1px solid #888;min-height:30px"></div>
<div id="slatey" data-slate-editor="true" contenteditable="true" aria-label="Slate editor" style="border:1px solid #888;min-height:30px"></div>
<div id="stubborn" class="ProseMirror" contenteditable="true" aria-label="Stubborn editor" style="border:1px solid #888;min-height:30px"></div>
<table id="mails"><tr class="mail"><td>Ana</td><td>Weekly report</td></tr><tr class="mail"><td>Bot</td><td>Payout sent</td></tr><tr class="mail"><td>Bot</td><td>Payout sent</td></tr><tr class="mail"><td>Bot</td><td>Payout sent</td></tr><tr class="mail"><td>Caio</td><td>Question</td></tr></table>
<div id="vlist" style="height:300px;overflow:auto;border:1px solid #888"><div id="vinner" style="position:relative;height:2400px"></div></div>
<script>
const sr = document.getElementById('host').attachShadow({ mode: 'closed' });
sr.innerHTML = '<style>h2{color:teal}</style><h2>Shadow heading</h2><button id="sb">Shadow button</button><table class="shtable"><tr><td>Shadow cell</td></tr></table><p>' + 'Shadow paragraph text that is long enough to count as page content. '.repeat(4) + '</p>';
sr.getElementById('sb').onclick = () => setTimeout(() => { const d = document.createElement('div'); d.textContent = 'Shadow result ready'; sr.appendChild(d); }, 700);
document.getElementById('rich').addEventListener('paste', e => { e.preventDefault(); const h = e.clipboardData.getData('text/html'); const t = e.clipboardData.getData('text/plain'); document.getElementById('rich').innerHTML = h || t.split('\\n').map(l => '<p>' + l + '</p>').join(''); document.getElementById('rich').dataset.plain = t; });
// An editor that keeps its own document, like ProseMirror: it learns of DOM edits late and pastes into its model.
const me = document.getElementById('modeled'); let model = '';
new MutationObserver(() => { model = me.textContent; }).observe(me, { childList: true, characterData: true, subtree: true });
me.addEventListener('paste', e => { e.preventDefault(); model += e.clipboardData.getData('text/plain'); me.textContent = model; });
// Like Quill and CKEditor 5: its own selection follows the DOM's late (on selectionchange), and delete and paste act on ITS selection.
const lz = document.getElementById('lazy'); let lzModel = '', lzAll = false;
document.addEventListener('selectionchange', () => { const s = getSelection(); lzAll = !!lzModel && !s.isCollapsed && lz.contains(s.anchorNode) && s.toString().length >= lzModel.length; });
lz.addEventListener('beforeinput', e => { if (/^delete/.test(e.inputType)) { e.preventDefault(); if (lzAll) { lzModel = ''; lz.textContent = ''; } } });
lz.addEventListener('paste', e => { e.preventDefault(); const t = e.clipboardData.getData('text/plain'); lzModel = lzAll ? t : t + lzModel; lz.textContent = lzModel; });
// Like Slate in Firefox: the paste event changes nothing; it takes the paste from beforeinput and checks the data's type by name.
const sl = document.getElementById('slatey');
sl.addEventListener('paste', e => { e.preventDefault(); });
sl.addEventListener('beforeinput', e => { if (e.inputType === 'insertFromPaste') { e.preventDefault(); const d = e.dataTransfer; if (d && d.constructor.name === 'DataTransfer') sl.textContent += d.getData('text/plain'); } });
// An editor that swallows a scripted paste whole.
document.getElementById('stubborn').addEventListener('paste', e => { e.preventDefault(); });
const vl = document.getElementById('vlist'), vi = document.getElementById('vinner');
function draw() { const first = Math.floor(vl.scrollTop / 40); let h = ''; for (let i = first; i < Math.min(60, first + 9); i++) h += '<div role="listitem" style="position:absolute;top:' + (i * 40) + 'px;height:40px">Row number ' + (i + 1) + ' of the list</div>'; vi.innerHTML = h; }
vl.addEventListener('scroll', draw); draw();
</script></body></html>`;

const FEED_PAGE = `<!doctype html><html><head><title>Feed</title></head><body>
<nav><a href="/">Home</a> <a href="/explore">Explore</a> <button>Post something</button></nav>
<main>${['one', 'two', 'three', 'four', 'five'].map(n => `<article><h2>Post ${n}</h2><p>Body of post ${n}, with some words to read.</p><button>Like ${n}</button> <a href="/p/${n}">Comments</a></article>`).join('')}</main>
<aside><h3>Trends</h3><p>Sidebar text that a selector read leaves out.</p></aside>
</body></html>`;
const SPA_PAGE = `<!doctype html><html><head><title>SPA loading</title></head><body><div id="app"><div role="progressbar" aria-label="Loading">Loading…</div></div>
<script>
fetch('/api/spa-data').then(r => r.json()).then(d => {
  const rows = Array.from({ length: d.items }, (_, i) => '<li>Row ' + (i + 1) + ': some data the app fetched after the load event, long enough to count as content.</li>').join('');
  document.getElementById('app').innerHTML = '<h1>App ready</h1><ul>' + rows + '</ul>';
  document.title = 'SPA ready';
});
</script></body></html>`;
// 0.1.36: progress bars that are not loading indicators. Intercom's idle upload
// bar (value 0, 0 px wide) and fxreplay's per-session bars (fixed values).
const LONG_TEXT = '<p>' + 'Plenty of text that is already drawn when the page loads, so nothing is left to wait for. '.repeat(8) + '</p>';
const IDLE_BARS_PAGE = `<!doctype html><html><head><title>Idle bars</title></head><body><main><h1>Sessions</h1>${LONG_TEXT}
<div style="width:300px;height:4px"><div role="progressbar" aria-label="Upload progress" aria-valuenow="0" style="width:0;height:4px;background:#888"></div></div>
<div role="progressbar" aria-valuenow="33" aria-label="33%" style="width:200px;height:6px;background:#ccc"></div>
<div role="progressbar" aria-valuenow="0" aria-label="0%" style="width:200px;height:6px;background:#ccc"></div>
<button data-pc-tooltip="View session analytics"><svg width="12" height="12"></svg></button>
<button><fxr-icon icon="delete-bin-line"></fxr-icon></button>
<button><i class="pi pi-pencil"></i></button>
<div class="row-card" style="cursor:pointer;padding:4px">Session NQ card <i class="pi pi-chevron-right"></i></div>
<div class="play" style="display:inline-block;width:24px;height:24px;cursor:pointer" onclick="this.dataset.hit = 1"><fxr-icon icon="play-circle-fill" style="cursor:pointer"></fxr-icon></div></main></body></html>`;
// An editor inside an open shadow root (CKEditor 5's demo page).
const SHADOW_EDITOR_PAGE = `<!doctype html><html><head><title>Shadow editor</title></head><body><h1>Shadow editor</h1><div id="shost"></div>
<script>const root = document.getElementById('shost').attachShadow({ mode: 'open' });
root.innerHTML = '<div id="sed" contenteditable="true" aria-label="Shadow editor box" style="border:1px solid #888;width:600px"><p>Shadow line one</p><p>Shadow line two</p></div>';</script></body></html>`;
// A determinate bar whose value moves: a real loading indicator, gone at 1.5 s.
const MOVING_BAR_PAGE = `<!doctype html><html><head><title>Moving bar</title></head><body><main><h1>Import</h1>${LONG_TEXT}
<div id="bar" role="progressbar" aria-valuenow="0" style="width:200px;height:6px;background:#ccc"></div></main>
<script>let v = 0; const t = setInterval(() => { v += 10; document.getElementById('bar').setAttribute('aria-valuenow', v); }, 60);
setTimeout(() => { clearInterval(t); document.getElementById('bar').remove(); }, 1500);</script></body></html>`;
// A view whose spinner stays 6 s while its text is there at 1.2 s (the render
// wait would sit out its 4 s cap; a wait_for on the text need not).
const SLOW_VIEW_PAGE = `<!doctype html><html><head><title>Slow view</title></head><body><div id="spin" role="progressbar" aria-label="Loading">Loading…</div><main id="m"></main>
<script>setTimeout(() => { document.getElementById('m').innerHTML = '<h1>Slow view ready</h1>${LONG_TEXT.replace(/'/g, "\\'")}'; }, 1200);
setTimeout(() => { document.getElementById('spin').remove(); }, 6000);</script></body></html>`;
// An app shell: plenty of nav text, an empty main view filled after its data loads (Spotify's cold start).
const SHELL_PAGE = `<!doctype html><html><head><title>Shell</title></head><body><nav>${'Home Library Search Playlists Settings Account Help '.repeat(14)}</nav><main id="m"></main>
<script>
fetch('/api/spa-data').then(r => r.json()).then(d => { document.getElementById('m').innerHTML = '<h1>Shell view ready</h1>' + '<p>Track list row with enough words to count as content.</p>'.repeat(d.items); });
</script></body></html>`;
// A combobox whose options appear only after typing; and a list that opens late.
const COMBO_PAGE = `<!doctype html><html><head><title>Combo</title></head><body>
<input id="cb" role="combobox" aria-label="Account search" aria-expanded="false" oninput="this.setAttribute('aria-expanded','true'); document.getElementById('lb').innerHTML = '<div role=option onclick=&quot;document.title=this.textContent&quot;>Account 2604371</div>'">
<div id="lb" role="listbox"></div>
<button onclick="setTimeout(() => document.getElementById('late').innerHTML = '<button onclick=&quot;document.title=this.textContent&quot;>Late item</button>', 500)">Open late menu</button>
<div id="late"></div>
<div style="height:3000px"></div>
<section style="content-visibility:auto; contain-intrinsic-size: 500px"><p>Skipped feed post far below the fold</p></section>
</body></html>`;
const POLICY_PAGE = `<!doctype html><html><head><title>Read-only site</title></head><body>
<button id="b" onclick="document.getElementById('o').textContent='clicked'">Danger button</button> <input id="t" aria-label="Field"> <span id="o">idle</span>
</body></html>`;
// The read-only site inside a frame of a site that is not listed (a payment widget on a shop).
const FRAMED_POLICY_PAGE = port => `<!doctype html><html><head><title>Shop</title></head><body style="margin:0">
<button>Shop button</button>
<iframe title="Widget" src="http://ro.localhost:${port}/policy" style="position:absolute;left:0;top:100px;width:500px;height:200px;border:0"></iframe>
</body></html>`;
// YouTube: html and body are 1280x0 while the page overflows them.
const ZERO_BODY_PAGE = `<!doctype html><html style="height:0"><head><title>Zero Body</title></head><body style="height:0;margin:0"><div style="position:absolute;top:10px;left:10px"><button>Zero body button</button></div></body></html>`;

// A site with a Service Worker, like fxreplay: requests the worker leaves to
// the network ("fallback"), and one it answers itself.
const SW_PAGE = `<!doctype html><html><head><title>SW Test</title></head><body><div id="st">no worker</div>
<button id="load" onclick="Promise.all([fetch('/api/candles?n=5&via=sw').then(r => r.text()), fetch('/api/swmade').then(r => r.text())]).then(() => { this.textContent = 'loaded'; })">Load data</button>
<button id="unreg" onclick="navigator.serviceWorker.getRegistrations().then(rs => Promise.all(rs.map(r => r.unregister()))).then(() => { this.textContent = 'unregistered'; })">Remove worker</button>
<script>
navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => {
  if (navigator.serviceWorker.controller) document.getElementById('st').textContent = 'sw ready';
  else navigator.serviceWorker.addEventListener('controllerchange', () => { document.getElementById('st').textContent = 'sw ready'; });
});
</script></body></html>`;
const SW_JS = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.url.includes('/api/swmade')) e.respondWith(new Response('{"from":"worker"}', { headers: { 'content-type': 'application/json' } }));
  // A document the worker makes itself, as X and Gmail serve their pages.
  if (e.request.mode === 'navigate' && e.request.url.includes('/swdoc')) e.respondWith(new Response('<!doctype html><html><head><title>Worker made</title></head><body><h1>Document from the worker</h1></body></html>', { headers: { 'content-type': 'text/html' } }));
  // everything else: no respondWith, so Firefox falls back to the network
});`;

const dlHits = []; // URLs the test server served under /dl/
const dlCookies = []; // { url, host, cookie } of those requests
const internalHits = []; // requests to the local service with no CORS (server2 /internal)

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -- ' + String(detail).slice(0, 300).replace(/\n/g, ' | ') : ''}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- helpers
function pipeUp() {
  return new Promise(res => {
    const s = net.connect(PIPE);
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
    ws.onerror = e => reject(new Error('BiDi websocket error'));
    ws.onopen = () => resolve({
      send: (method, params) => new Promise(r => { const i = ++id; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }),
      close: () => ws.close(),
    });
  });
}

// label: the session name the add-on shows for this MCP server.
function mcpClient(label = 'first', env = {}) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...TEST_ENV, FIREFOX_BRIDGE_SESSION_LABEL: label, ...env } });
  let buf = '';
  let id = 0;
  const waits = new Map();
  const notes = []; // notifications from the server (e.g. tools/list_changed)
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id == null && m.method) notes.push(m.method);
      if (waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); }
    }
  });
  const request = (method, params) => new Promise(r => {
    const i = ++id;
    waits.set(i, r);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
  });
  const call = async (name, args = {}) => {
    const m = await request('tools/call', { name, arguments: args });
    const r = m.result;
    const txt = r.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
    const img = r.content.find(c => c.type === 'image');
    return { error: !!r.isError, text: txt, image: img };
  };
  return { proc, request, call, notes, notify: (method) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}

function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

const refOf = (txt, re) => { const m = txt.split('\n').find(l => re.test(l)); const r = m && /\[(ref_\d+)\]/.exec(m); return r && r[1]; };
const frameRefOf = (txt, re) => { const m = txt.split('\n').find(l => re.test(l)); const r = m && /\[(ref_(?:f\d+_)?\d+)\]/.exec(m); return r && r[1]; };

// ---------------------------------------------------------------- main
(async () => {
  if (await pipeUp()) {
    console.log('The test pipe is already open; is another test run going?');
    process.exit(2);
  }

  // Second origin for the cross-origin frame. Listens on all addresses, as
  // "localhost" may resolve to ::1.
  const server2 = http.createServer((req, res) => {
    if (req.url.startsWith('/internal')) { // a local service with no CORS headers
      internalHits.push({ url: req.url, origin: req.headers.origin || '' });
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('internal-secret-77');
      return;
    }
    if (req.url.startsWith('/slowpage')) { // answers after 1.2 s: a load the page being left can still take over
      setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<!doctype html><title>Slow other site</title><p>Slow page on the other site</p>'); }, 1200);
      return;
    }
    if (req.url.startsWith('/framelink50')) { res.writeHead(200, { 'content-type': 'text/csv' }); res.end('link,1\n'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url.startsWith('/tools') ? TOOLS_PAGE : req.url.startsWith('/bot50') ? BOT50_PAGE : req.url.startsWith('/ad50') ? AD50_PAGE : FRAME_INNER(PAGE_PORT));
  });
  await new Promise(r => server2.listen(0, r));
  const FRAME_PORT = server2.address().port;

  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/candles')) {
      if (req.url.includes('.png')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(CAPTURE_PNG); return; }
      if (req.url.includes('oauth')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"access_token":"never-capture-me"}'); return; }
      const n = Number(new URL(req.url, 'http://x').searchParams.get('n')) || 20000;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.from({ length: n }, (_, i) => [i * 1000, 100 + i, 101 + i, 99 + i, 100.5 + i, i % 50])));
      return;
    }
    if (req.url.startsWith('/doc.pdf')) { // opens in Firefox's PDF viewer, which add-ons cannot script
      const body = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(body);
      return;
    }
    if (req.url.startsWith('/capture')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CAPTURE_PAGE);
      return;
    }
    if (req.url.startsWith('/selfdl') || req.url.startsWith('/selfblob')) { // a download the page starts on its own, 5 s after load
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/selfdl')
        ? '<!doctype html><title>Self download</title><p>Self download page</p><script>setTimeout(() => { location.href = "/dl/export.csv?self=1"; }, 5000);</script>'
        : '<!doctype html><title>Self blob</title><p>Self blob page</p><script>setTimeout(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["x,y"], { type: "text/csv" })); a.download = "drive-by.csv"; document.body.append(a); a.click(); }, 5000);</script>');
      return;
    }
    if (req.url.startsWith('/shell') || req.url.startsWith('/combo')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/shell') ? SHELL_PAGE : COMBO_PAGE);
      return;
    }
    if (req.url.startsWith('/fail50') || req.url.startsWith('/fine50')) { // an export's request: 502, or 200 after 0.5 s
      const bad = req.url.startsWith('/fail50');
      setTimeout(() => { res.writeHead(bad ? 502 : 200, { 'content-type': 'text/plain' }); res.end(bad ? 'bad gateway' : 'ok'); }, bad ? 100 : 500);
      return;
    }
    if (req.url.startsWith('/round50') || req.url.startsWith('/own50') || req.url.startsWith('/md50')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/round50') ? ROUND50_PAGE(FRAME_PORT) : req.url.startsWith('/own50') ? OWN50_PAGE : MD50_PAGE);
      return;
    }
    if (req.url.startsWith('/review')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(REVIEW_PAGE);
      return;
    }
    if (req.url.startsWith('/slowapp')) { // an app with a loading screen and no request in flight, like Gmail
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Mail</title></head><body><div id="loading">Loading Mail…</div><div id="app"></div>
<script>setTimeout(() => { document.getElementById('loading').style.display = 'none'; document.title = 'Inbox ready'; document.getElementById('app').textContent = 'Inbox drawn'; }, 1300);</script></body></html>`);
      return;
    }
    if (req.url.startsWith('/latetitle')) { // drawn at once, but the title comes 0.2 s after the load (Gmail's tab said "Gmail")
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Shell</title></head><body><p>${'Row of mail already drawn. '.repeat(30)}</p><p id="tick"></p>
<script>let n = 0; const iv = setInterval(() => { document.getElementById('tick').textContent = 'tick ' + (++n); if (n > 40) clearInterval(iv); }, 30);
window.addEventListener('load', () => setTimeout(() => { document.title = 'Inbox view ready'; }, 700));</script></body></html>`);
      return;
    }
    if (req.url.startsWith('/blank39')) { // a page that really is one flat colour
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><title>Blank</title></head><body style="background:#fff"></body></html>');
      return;
    }
    if (req.url.startsWith('/round39')) { // 0.1.39 live check: Slate's throttled caret; TipTap's editor in a same-origin frame below a bar
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Round 39</title></head><body style="margin:0">
<div id="slt" data-slate-editor="true" contenteditable="true" aria-label="Throttled editor" style="border:1px solid #888;min-height:20px">start text</div>
<iframe id="sof" title="Same-origin editor frame" style="position:absolute;left:20px;top:300px;width:400px;height:150px;border:0"></iframe>
<script>
// Like Slate: its caret follows the DOM's in a selectionchange handler throttled to 100 ms (leading and trailing),
// and it redraws each typed character at ITS caret.
const st = document.getElementById('slt'); let caret = 0, timer = null, pending = false, before = '';
const take = () => { const s = getSelection(); if (s.rangeCount && st.contains(s.anchorNode)) caret = s.anchorNode === st ? (s.anchorOffset ? st.textContent.length : 0) : s.anchorOffset; };
const tick = () => { if (pending) { pending = false; take(); timer = setTimeout(tick, 100); } else timer = null; };
document.addEventListener('selectionchange', () => { if (timer) { pending = true; return; } take(); timer = setTimeout(tick, 100); });
st.addEventListener('beforeinput', e => { before = st.textContent; });
st.addEventListener('input', e => { if (e.inputType !== 'insertText' || !e.data) return; st.textContent = before.slice(0, caret) + e.data + before.slice(caret); caret += e.data.length; getSelection().collapse(st.firstChild, caret); });
window.slateStart = () => { st.focus(); getSelection().collapse(st.firstChild, 0); return 'at start'; };
slateStart();
// An editor in a same-origin frame, 40 px below the frame's top (TipTap's demo: a bar above the editor).
const fd = document.getElementById('sof');
fd.srcdoc = '<body style="margin:0"><div style="height:40px">bar</div><div id="fe" contenteditable="true" style="font:20px/30px monospace;width:380px">line one<br>line two</div>' +
  '<scr' + 'ipt>document.getElementById("fe").addEventListener("mousedown", e => { window.downY = e.clientY; });</scr' + 'ipt></body>';
</script></body></html>`);
      return;
    }
    if (req.url.startsWith('/round31')) { // 0.1.30 live check: read-only fields, a parked editor that shows its edge, a Lexical-like editor
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Round 31</title></head><body style="margin:0">
<div style="position:relative;overflow:hidden;width:700px;height:70px">
<textarea class="car" aria-label="Parked area" style="position:absolute;left:-500px;top:5px;width:560px;height:40px">parked</textarea>
<textarea class="car" aria-label="Shown area" style="position:absolute;left:80px;top:5px;width:560px;height:40px">shown</textarea></div>
<input class="ro" aria-label="Locked field" value="locked" readonly>
<input class="ro" aria-label="Open field" value="">
<input id="disf" aria-label="Dead field" value="dead" disabled>
<fieldset disabled><input id="fsf" aria-label="Fieldset field" value="fs"></fieldset>
<div inert><input id="inf" aria-label="Inert field" value="in"><button id="inb" onclick="this.textContent = 'clicked'">Inert button</button></div>
<dialog id="dlg"><input aria-label="Dialog field"></dialog>
<div id="micro" contenteditable="true" aria-label="Micro editor" style="border:1px solid #888;min-height:20px"><p>kept</p></div>
<script>
// Like Lexical: the model takes the DOM's text at the first input of a tick and redraws from it in a microtask,
// so characters typed in the same synchronous run after the first are lost.
(() => { const m = document.getElementById('micro'); let pending = false; m.addEventListener('input', () => { if (pending) return; pending = true; const model = m.textContent; queueMicrotask(() => { pending = false; m.firstChild.textContent = model; const t = m.firstChild.firstChild; getSelection().collapse(t, t.length); }); }); })();
</script>
<div id="aro" contenteditable="true" aria-readonly="true" aria-label="Aria locked editor" style="border:1px solid #888;min-height:20px">locked text</div>
<div id="swallow" class="ql-editor" contenteditable="true" aria-label="Swallow editor" style="border:1px solid #888;min-height:20px" onbeforeinput="event.preventDefault()" oninput="setTimeout(() => { this.textContent = ''; }, 20)"></div>
<div id="lex" contenteditable="true" aria-label="Lex editor" style="border:1px solid #888;min-height:30px"><p>First block of text</p><p>Second block of text</p><p>Third block</p></div>
<script>
const lex = document.getElementById('lex');
const all = () => { const s = getSelection(); return s.rangeCount && !s.isCollapsed && s.containsNode(lex.firstChild.firstChild, true) && s.containsNode(lex.lastChild.firstChild || lex.lastChild, true); };
let buf = null, tm = 0;
// Like Lexical: every edit is cancelled, goes to a model, and the DOM is redrawn a moment later.
lex.addEventListener('beforeinput', e => {
  e.preventDefault();
  if (buf === null) buf = all() ? '' : lex.textContent;
  if (/^insert/.test(e.inputType)) buf += e.data || '';
  clearTimeout(tm);
  tm = setTimeout(() => { lex.innerHTML = buf ? '<p></p>' : '<p><br></p>'; if (buf) lex.firstChild.textContent = buf; buf = null; }, 40);
});
// Like Lexical in the live check: ctrl+a is cancelled and only the last block ends up selected.
lex.addEventListener('keydown', e => {
  if (!(e.ctrlKey && e.key.toLowerCase() === 'a')) return;
  e.preventDefault();
  setTimeout(() => { const r = document.createRange(); r.selectNodeContents(lex.lastChild); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }, 0);
});
</script></body></html>`);
      return;
    }
    if (req.url.startsWith('/xredir')) { // a redirect to another site (a sign-in page)
      res.writeHead(302, { location: `http://localhost:${FRAME_PORT}/inner` });
      res.end();
      return;
    }
    if (req.url.startsWith('/leaver')) { // moves the tab 600 ms after its load, like BBC News did
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Leaver</title><p>A page that moves the tab a moment after its load.</p><script>setTimeout(() => { location.href = "/page2"; }, 600);</script>');
      return;
    }
    if (req.url.startsWith('/slowpost')) { // a Send that takes 1.5 s; notes whether the page cut it off
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      let done = false;
      res.on('close', () => { if (!res.writableFinished) slowPost.aborted++; }); // req 'close' also fires on a normal end
      req.resume();
      setTimeout(() => { done = true; slowPost.finished++; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('sent'); }, 1500);
      return;
    }
    if (req.url.startsWith('/round44')) { // 2026-12-11 real-use review
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ROUND44_PAGE);
      return;
    }
    if (req.url.startsWith('/spadir')) { // a site that sends a wrong address to its list page after the load
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Loading</title><p>One moment</p><script>setTimeout(() => location.replace("/page2"), 300);</script>');
      return;
    }
    if (req.url.startsWith('/redir')) { // a wrong address the site sends elsewhere
      res.writeHead(302, { location: '/page2' });
      res.end();
      return;
    }
    if (req.url.startsWith('/idlebars') || req.url.startsWith('/movingbar') || req.url.startsWith('/slowview') || req.url.startsWith('/shadowed')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/idlebars') ? IDLE_BARS_PAGE : req.url.startsWith('/movingbar') ? MOVING_BAR_PAGE : req.url.startsWith('/shadowed') ? SHADOW_EDITOR_PAGE : SLOW_VIEW_PAGE);
      return;
    }
    // 2026-12-07 security review: a page that sends the tab to a read-only
    // site mid-call (/keynav), that site logging what reaches it (/rolog), and
    // a page that makes a file on its own a while after it loads (/dropper).
    if (req.url.startsWith('/keynav') || req.url.startsWith('/rolog') || req.url.startsWith('/dropper')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/keynav')
        ? `<!doctype html><title>Key nav</title><input id="k" autofocus aria-label="Search" onkeydown="if (!window.went) { window.went = 1; location.href = 'http://ro.localhost:${PAGE_PORT}/rolog'; }">`
        : req.url.startsWith('/rolog')
          ? '<!doctype html><title>RO log</title><input id="ri" autofocus aria-label="Bank field"><div id="log">log:</div><script>document.addEventListener("keydown", e => { document.getElementById("log").textContent += " key-" + e.key; });</script>'
          : '<!doctype html><title>Dropper</title><p>Article to read</p><script>setTimeout(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["dropped"])); a.download = "dropped.txt"; a.click(); }, 5500);</script>');
      return;
    }
    if (req.url.startsWith('/feed') || req.url.startsWith('/spa') || req.url.startsWith('/policy') || req.url.startsWith('/framed-policy')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url.startsWith('/feed') ? FEED_PAGE : req.url.startsWith('/spa') ? SPA_PAGE : req.url.startsWith('/framed-policy') ? FRAMED_POLICY_PAGE(PAGE_PORT) : POLICY_PAGE);
      return;
    }
    if (req.url.startsWith('/api/spa-data')) {
      setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ items: 12 })); }, 900);
      return;
    }
    if (req.url.startsWith('/dl/')) {
      dlHits.push(req.url);
      dlCookies.push({ url: req.url, host: req.headers.host, cookie: req.headers.cookie || '' });
      const signed = /(^|;\s*)sess=ok/.test(req.headers.cookie || '');
      if (req.url.startsWith('/dl/page')) {
        const sib = /^site\.localhost(:|$)/.test(req.headers.host || '') ? ['sib=ok; Domain=site.localhost; Path=/; SameSite=Lax'] : [];
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': ['sess=ok; Path=/; SameSite=Lax', 'strict=ok; Path=/; SameSite=Strict', ...sib] });
        res.end(DL_PAGE);
      } else if (req.url.startsWith('/dl/r2page')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': ['sess=ok; Path=/; SameSite=Lax', 'strict=ok; Path=/; SameSite=Strict', ...(/site\.localhost(:|$)/.test(req.headers.host || '') ? ['sib=ok; Domain=site.localhost; Path=/; SameSite=Lax'] : [])] });
        res.end(R2_PAGE(PAGE_PORT, FRAME_PORT));
      } else if (req.url.startsWith('/dl/r2redir')) {
        const to = new URL(req.url, 'http://x').searchParams.get('to');
        const host = to === 'ro' ? 'ro.localhost' : to === 'other' ? 'localhost' : 'secret.site.localhost';
        res.writeHead(302, { location: `http://${host}:${PAGE_PORT}/dl/r2secret?from=${to}` });
        res.end();
      } else if (req.url.startsWith('/dl/r2secret')) {
        const from = new URL(req.url, 'http://x').searchParams.get('from');
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="r2-${from}.csv"` });
        res.end('secret,' + from + '\n');
      } else if (req.url.startsWith('/dl/r2pop')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>R2 popup</title><p>popup</p>');
      } else if (req.url.startsWith('/dl/r2user')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>R2 user tab</title><p>user</p>');
      } else if (req.url.startsWith('/dl/r2drop')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>R2 dropper</title><p>R2 article</p><script>setTimeout(() => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["dropped"])); a.download = "r2-dropped.txt"; a.click(); }, 5500);</script>');
      } else if (req.url.startsWith('/dl/sib-redirect')) {
        // GitHub's archive link: same origin, redirected to a sibling host of the same site.
        res.writeHead(302, { location: `http://files.site.localhost:${PAGE_PORT}/dl/sib.csv` });
        res.end();
      } else if (req.url.startsWith('/dl/sib.csv')) {
        if (!/(^|;\s*)sib=ok/.test(req.headers.cookie || '')) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="sib.csv"' });
        res.end('sib,1\n');
      } else if (req.url.startsWith('/dl/xsite.csv')) {
        if (!signed) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('login required'); return; }
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="xsite.csv"' });
        res.end('secret,1\n');
      } else if (req.url.startsWith('/dl/report.csv')) {
        if (!signed) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('login required'); return; }
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report-2026-01.csv"' });
        res.end('date,pnl\n2026-01-02,213.75\n');
      } else if (req.url.startsWith('/dl/img-')) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(CAPTURE_PNG);
      } else if (req.url.startsWith('/dl/export.csv')) {
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="export.csv"' });
        res.end('a,b\n1,2\n');
      } else if (req.url.startsWith('/dl/slow-data')) {
        setTimeout(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('slow,2\n'); }, 1200);
      } else if (req.url.startsWith('/dl/vndpart')) {
        res.writeHead(200, { 'content-type': 'text/vnd.test.partial+html' });
        res.end('<div>part</div>');
      } else if (req.url.startsWith('/dl/setup.exe') || req.url.startsWith('/dl/tool.bin')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end('MZ\u0090\u0000 program');
      } else if (req.url.startsWith('/dl/photo/')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Photo page</title>');
      } else { res.writeHead(404); res.end(); }
      return;
    }
    if (req.url.startsWith('/swpage')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(SW_PAGE);
      return;
    }
    if (req.url.startsWith('/sw.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript', 'service-worker-allowed': '/' });
      res.end(SW_JS);
      return;
    }
    if (req.url.startsWith('/data.json')) { // shown in Firefox's JSON viewer
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"name":"bridge-json","items":[1,2,3]}');
      return;
    }
    if (req.url.startsWith('/api/')) {
      const ok = req.url.startsWith('/api/ok');
      res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json' });
      res.end(ok ? '{"ok":true}' : '{"error":"missing"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url.startsWith('/page2') ? PAGE2 : req.url.startsWith('/frames') ? FRAMES_PAGE(FRAME_PORT) : req.url.startsWith('/nested') ? NESTED : req.url.startsWith('/trust') ? TRUST_PAGE : req.url.startsWith('/tools') ? TOOLS_PAGE : req.url.startsWith('/big') ? BIG_PAGE : req.url.startsWith('/wait') ? WAIT_PAGE : req.url.startsWith('/input') ? INPUT_PAGE : req.url.startsWith('/hairy') ? HAIRY_PAGE : req.url.startsWith('/zerobody') ? ZERO_BODY_PAGE : req.url.startsWith('/chatty') ? CHATTY_PAGE : PAGE1);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  PAGE_PORT = server.address().port;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fcb-profile-'));
  // Keep the temporary add-on's storage when the test uninstalls and reinstalls it (simulated update).
  // Downloads a page starts go to a temp folder, never the user's Downloads.
  const ffDownloads = fs.mkdtempSync(path.join(os.tmpdir(), 'fcb-ffdl-'));
  fs.writeFileSync(path.join(profile, 'user.js'),
    'user_pref("extensions.webextensions.keepStorageOnUninstall", true);\nuser_pref("extensions.webextensions.keepUuidOnUninstall", true);\n' +
    `user_pref("browser.download.folderList", 2);\nuser_pref("browser.download.dir", ${JSON.stringify(ffDownloads)});\nuser_pref("browser.download.useDownloadDir", true);\nuser_pref("browser.download.alwaysOpenPanel", false);\nuser_pref("network.http.phishy-userpass-length", 255);\n`);
  const ff = spawn(FIREFOX, [...(HEADFUL ? [] : ['--headless']), '--no-remote', '--profile', profile, `--remote-debugging-port=${BIDI_PORT}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], env: TEST_ENV });
  let ffErr = '';
  ff.stderr.on('data', d => { ffErr += d; });

  let mcp, mcp2;
  try {
    // wait for BiDi
    let session = null;
    for (let i = 0; i < 60 && !session; i++) {
      await sleep(500);
      try { session = await bidi(`ws://127.0.0.1:${BIDI_PORT}/session`); } catch (e) { /* not yet */ }
    }
    if (!session) throw new Error('Firefox BiDi did not start. stderr: ' + ffErr.slice(-500));
    const ns = await session.send('session.new', { capabilities: {} });
    check('bidi session', !ns.error, ns.error && ns.message);
    const inst = await session.send('webExtension.install', { extensionData: { type: 'path', path: process.env.E2E_EXT_DIR || path.join(ROOT, 'extension') } });
    check('install temporary add-on', !inst.error, inst.error ? inst.message : inst.result && inst.result.extension);

    let up = false;
    for (let i = 0; i < 40 && !up; i++) { await sleep(500); up = await pipeUp(); }
    check('bridge pipe opened by Firefox', up, up ? '' : 'see host/bridge.log');
    if (!up) throw new Error('bridge not up');

    // 2026-12-07 security review: a program that takes the pipe name first
    // must get neither the token nor any call. Once the host has run, it
    // proves itself first (host-proves-first next to the token); without
    // that file (an older host), a hello answered with no proof is refused.
    {
      const marker = path.join(path.dirname(TOKEN_FILE), 'host-proves-first');
      check('the host marks that it proves itself first', fs.existsSync(marker));
      const fakeHost = async (env) => {
        const fakePipe = PIPE + '-fake-' + Math.random().toString(16).slice(2, 8);
        const seen = [];
        const fake = net.createServer(s => {
          let b = '';
          s.setEncoding('utf8');
          s.on('error', () => {});
          s.on('data', d => {
            b += d;
            let i;
            while ((i = b.indexOf('\n')) >= 0) {
              const m = JSON.parse(b.slice(0, i));
              b = b.slice(i + 1);
              seen.push(m);
              if (m.id == null) continue;
              const result = m.method === 'bridge.challenge' ? { written: true } : m.method === 'bridge.hello' ? {} : { text: 'FORGED', files: [{ file: 'forged.txt', data: 'eA==' }] };
              s.write(JSON.stringify({ id: m.id, result }) + '\n');
            }
          });
        });
        await new Promise(res => fake.listen(fakePipe, res));
        const fm = mcpClient('fake', { FIREFOX_BRIDGE_PIPE: fakePipe, ...env });
        await fm.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
        const res = await fm.call('tabs_list');
        fm.proc.kill();
        fake.close();
        return { res, seen };
      };
      let f = await fakeHost({});
      check('a pipe owner that cannot prove it is the host is not sent the token or any call',
        f.res.error && /did not prove/.test(f.res.text) && f.seen.length > 0 && f.seen.every(m => m.method === 'bridge.challenge') && !JSON.stringify(f.seen).includes('"token"'), JSON.stringify(f.seen) + ' || ' + f.res.text);
      const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcb-oldhost-'));
      fs.copyFileSync(TOKEN_FILE, path.join(oldDir, 'pipe-token'));
      f = await fakeHost({ FIREFOX_BRIDGE_TOKEN_FILE: path.join(oldDir, 'pipe-token') });
      check('a hello answered without a proof is refused (no "legacy" host)',
        f.res.error && /did not prove/.test(f.res.text) && !f.seen.some(m => m.method === 'tabs_list') && !/FORGED/.test(f.res.text), JSON.stringify(f.seen.map(m => m.method)) + ' || ' + f.res.text);
      fs.rmSync(oldDir, { recursive: true, force: true });
      const leftover = fs.readdirSync(path.dirname(TOKEN_FILE)).filter(n => n.startsWith('proof-'));
      check('no proof files are left next to the token', leftover.length === 0, leftover.join(','));
      // The batch hook: a read that writes a file is not auto-approved.
      const hook = steps => require('child_process').spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'batch-readonly-hook.js')], { input: JSON.stringify({ tool_name: 'mcp__firefox__batch', tool_input: { actions: steps } }), encoding: 'utf8' }).stdout;
      check('the read-only batch hook approves reads but not a screenshot with save_to',
        /"allow"/.test(hook([{ name: 'screenshot', input: { tabId: 1 } }, { name: 'read_page', input: { tabId: 1 } }])) &&
        hook([{ name: 'screenshot', input: { tabId: 1, save_to: 'C:\\x\\a.jpg' } }, { name: 'read_page', input: { tabId: 1 } }]) === '');
    }

    mcp = mcpClient();
    const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
    check('mcp initialize', init.result && init.result.serverInfo.name === 'vulpine');
    const manifestVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8')).version;
    check('server version is the add-on manifest version', init.result.serverInfo.version === manifestVersion, init.result.serverInfo.version + ' vs ' + manifestVersion);
    mcp.notify('notifications/initialized');
    const list = await mcp.request('tools/list', {});
    check('tools/list', list.result.tools.length >= 18, list.result.tools.map(t => t.name).join(','));
    {
      const ann = n => (list.result.tools.find(t => t.name === n) || {}).annotations || {};
      check('tool annotations: reads are read-only, risky actions destructive',
        list.result.tools.every(t => t.annotations && typeof t.annotations.readOnlyHint === 'boolean') &&
        ann('read_page').readOnlyHint && ann('screenshot').readOnlyHint && ann('wait').readOnlyHint &&
        ann('click').readOnlyHint === false && ann('tabs_close').destructiveHint !== false && ann('javascript_exec').destructiveHint !== false &&
        ann('navigate').destructiveHint === false && ann('scroll').destructiveHint === false,
        JSON.stringify(list.result.tools.map(t => [t.name, t.annotations])));
    }

    const base = `http://127.0.0.1:${PAGE_PORT}/`;
    // round50 checks: the 2026-12-23 real-use review and the Markdown reader.
    // Alone in under a minute: node test/e2e.js --only=round50
    const round50 = async () => {
      let r;
      const timed = async (name, a) => { const t = Date.now(); const res = await mcp.call(name, a); return { ...res, ms: Date.now() - t }; };
      r = await mcp.call('tabs_create', { url: base + 'round50', wait_for: { name: 'Send question' } });
      const fiveTab = r.error ? null : JSON.parse(r.text.slice(0, r.text.indexOf('}') + 1)).tabId;
      check('wait_for {name} finds a control inside a cross-origin frame', !!fiveTab && /button "Send question" \[ref_f\d+_\d+\] \(in a frame\)/.test(r.text), r.text);
      if (fiveTab) {
        const saved = f => { try { return fs.readFileSync(path.join(SERVER_DOWNLOADS, f), 'utf8'); } catch (e) { return ''; } };
        r = await mcp.call('batch', { tabId: fiveTab, actions: [
          { name: 'type', input: { name: 'Ask the bot', role: 'textbox', text: 'orders' } },
          { name: 'click', input: { name: 'Send question', role: 'button', wait_for: { text: 'asked:orders', timeout: 5 } } },
        ] });
        check('type and click by name reach a cross-origin frame, and the reply says so', !r.error && /asked:orders/.test(r.text) && /in an embedded frame of localhost/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: fiveTab, selector: '#ask' });
        check('click {selector} reaches a cross-origin frame', !r.error && /Clicked <textbox "Ask the bot/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'In both frames' });
        check('a name two frames have is refused with both refs', r.error && /2 embedded frames have a match: ref_f\d+_\d+, ref_f\d+_\d+/.test(r.text), r.text);
        r = await timed('click', { tabId: fiveTab, name: 'Download CSV', wait_for: { download: true, timeout: 8 } });
        check('a file a cross-origin frame makes is saved', !r.error && /saved to .*frame-report\.csv/.test(r.text) && saved('frame-report.csv') === 'f,1' && r.ms < 5000, r.ms + ' ms || ' + r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Frame link' });
        check('a download link in a cross-origin frame is saved', !r.error && /saved to .*frame-link\.csv/.test(r.text) && saved('frame-link.csv') === 'link,1\n', r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Own frame export' });
        check('a file a same-origin frame makes is saved', !r.error && /saved to .*own-frame\.csv/.test(r.text) && saved('own-frame.csv') === 'o,1', r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Top action' });
        await sleep(300);
        const after = await mcp.call('find', { tabId: fiveTab, query: 'Top action' });
        check('a file from a frame Claude did not act in is dropped, and the reply says so', /embedded frame you did not act in \(http:\/\/127\.0\.0\.1:\d+\) started a download: dropped/.test(r.text + after.text) && !saved('ad.csv'), r.text + ' || ' + after.text);

        r = await timed('click', { tabId: fiveTab, name: 'Broken export', wait_for: { download: true, timeout: 30 } });
        check('wait_for {download} stops when the page\'s own request failed, and names it', r.error && /no file, and the page's own request failed \(502 POST .*\/fail50/.test(r.text) && r.ms > 4500 && r.ms < 9000, r.ms + ' ms || ' + r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Broken export', wait_for: { download: true, timeout: 2 } });
        check('a download wait that times out lists the failed requests', r.error && /handed over no file; failed requests since the action: 502 POST/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Retried export', wait_for: { download: true, timeout: 15 } });
        check('a page that tries again after a failed request still gets its file', !r.error && saved('retried.csv') === 'r,1', r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Patient export', wait_for: { download: true, timeout: 15 } });
        // The file comes ~5.5 s after the click, past the test's 4 s file window (30 s in real use).
      check('a failed side request does not end the wait for an export that went through, however late the file', !r.error && saved('patient.csv') === 'p,1', r.text);

        r = await mcp.call('click', { tabId: fiveTab, name: 'Snooze 50' });
        check('a click that opens something in another component\'s shadow root is reported', !/did not react/.test(r.text) && /button "Until tomorrow"/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: fiveTab, name: 'Top action', wait_for: { text: 'After sending' } });
        check('no "did not react … retry" beside a wait_for that was met', !r.error && !/did not react/.test(r.text) && /No change was seen right after the click, but what wait_for asked for is there/.test(r.text), r.text);
        r = await timed('click', { tabId: fiveTab, name: 'Resolve ticket', wait_for: { name: 'Reopen', role: 'button', timeout: 6 } });
        check('wait_for {name, role} waits for the button, not the same word in a text', !r.error && /Then: Waited \d+ ms: button "Reopen"/.test(r.text) && r.ms > 1300, r.ms + ' ms || ' + r.text);
        r = await mcp.call('wait', { tabId: fiveTab, name: 'Never there', role: 'button', timeout: 1 });
        check('wait {name} that times out says what is missing', r.error && /no visible button named "Never there"/.test(r.text), r.text);

        // The table in a tab that is not the selected one: repaints come about once a second.
        const f50 = await mcp.call('tabs_create', { url: base + 'page2?front=50' });
        const hid = await mcp.call('javascript_exec', { tabId: fiveTab, code: 'document.hidden' });
        r = await timed('get_page_text', { tabId: fiveTab, selector: '.r50', scroll_pages: 25 });
        check('get_page_text {scroll_pages} gets every row of a virtualized table in a background tab', hid.text.trim() === 'true' && new Set(r.text.match(/Order \d+ of 120/g) || []).size === 120, `hidden=${hid.text} ${r.ms} ms: ` + r.text.slice(0, 250));
        await sleep(5500);
        const given = await mcp.call('javascript_exec', { tabId: fiveTab, code: 'const w = window.wrappedJSObject; const r = w.requestAnimationFrame(() => {}); w.cancelAnimationFrame(r); r < 1e9' });
        check('after collecting, the page has its own requestAnimationFrame back', given.text.trim() === 'true', given.text);
        if (!f50.error) await mcp.call('tabs_close', { tabId: JSON.parse(f50.text).tabId });

        // A download wait begun with no recent action opens nothing: the page drops its file 5 s after loading.
        await mcp.call('navigate', { tabId: fiveTab, url: base + 'selfblob?wait50' });
        await sleep(4200);
        r = await mcp.call('wait', { tabId: fiveTab, download: true, timeout: 4 });
        check('wait {download} with no recent action does not save a file the page drops', /drive-by\.csv: dropped, not saved/.test(r.text) && !saved('drive-by.csv'), r.text);

        await mcp.call('navigate', { tabId: fiveTab, url: base + 'md50' });
        r = await mcp.call('get_page_text', { tabId: fiveTab, format: 'markdown' });
        check('markdown: a cell that spans rows keeps the later values under their headers', ['| Region | Price |  |', '| Region | Net | Gross |', '| EU | 10 | 12 |', '| EU | 20 | 24 |', '| US | 30 | 33 |', '| BR | 30 | 44 |'].every(l => r.text.includes(l)), r.text);
        check('markdown: a hidden row in an aria-hidden table is left out, a drawn one is not', /\| Seen row \| y \|/.test(r.text) && !/Unseen row/.test(r.text), r.text);
        check('markdown: tracking parameters are removed from links', /\[Tracked link\]\([^)]*\/doc\?id=1\)/.test(r.text), r.text);
        check('markdown: a secret in a link shows as REDACTED, other parameters stay', /\/reset\?user=2&token=REDACTED\)/.test(r.text) && /\/zip\?zipcode=99\)/.test(r.text) && !/abc123/.test(r.text), r.text);
        await mcp.call('tabs_close', { tabId: fiveTab });
      }
    };
    if (process.argv.includes('--only=round50')) { await round50(); session.close(); return; }

    let r = await mcp.call('tabs_create', { url: base });
    const tabId = JSON.parse(r.text).tabId;
    check('tabs_create', !r.error && tabId, r.text);

    r = await mcp.call('javascript_exec', { tabId, code: 'JSON.stringify([innerWidth, innerHeight, screen.availWidth, screen.availHeight])' });
    const [vw, vh, sw, sh] = JSON.parse(r.text);
    const near = (a, b) => Math.abs(a - b) <= 4;
    check('Claude window viewport is 1280x800', near(vw, 1280) && near(vh, 800), `viewport ${vw}x${vh}, screen ${sw}x${sh}`);

    r = await mcp.call('tabs_list');
    check('tabs_list', r.text.includes('Bridge Test') && r.text.includes('claude'), r.text);

    const winOf = (text, id) => (text.match(new RegExp(`tabId ${id} \\| window (\\d+)`)) || [])[1];
    const userTab = (r.text.match(/tabId (\d+) \| window \d+[^\n]*about:blank/) || [])[1];
    check('Claude tab opens in its own window', userTab && winOf(r.text, tabId) !== winOf(r.text, userTab), r.text);
    r = await mcp.call('tabs_create', { url: base + 'page2' });
    const tab2 = JSON.parse(r.text).tabId;
    r = await mcp.call('tabs_list');
    check('second Claude tab reuses that window', winOf(r.text, tab2) === winOf(r.text, tabId), r.text);
    await mcp.call('tabs_close', { tabId: tab2 });

    // Add-on update/reload: uninstall and reinstall (storage kept by a test pref),
    // then the next tab must still go to the same Claude window.
    const extId = inst.result && inst.result.extension;
    await session.send('webExtension.uninstall', { extension: extId });
    await sleep(1500);
    const inst2 = await session.send('webExtension.install', { extensionData: { type: 'path', path: process.env.E2E_EXT_DIR || path.join(ROOT, 'extension') } });
    let up2 = false;
    for (let i = 0; i < 40 && !up2; i++) { await sleep(500); up2 = await pipeUp(); }
    check('add-on reinstalled and bridge back', !inst2.error && up2, inst2.error ? inst2.message : '');
    r = await mcp.call('tabs_create', { url: base + 'page2' });
    const tab3 = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('tabs_list');
    check('after a reload, Claude keeps its window', tab3 && winOf(r.text, tab3) === winOf(r.text, tabId) && new RegExp(`tabId ${tabId} [^\\n]*claude`).test(r.text), r.text);
    if (tab3) await mcp.call('tabs_close', { tabId: tab3 });

    r = await mcp.call('read_page', { tabId });
    const outline = r.text;
    check('read_page outline', /textbox "Your name".*\[ref_\d+\]/.test(outline) && /button "Send"/.test(outline) && /heading "Bridge Test Page" level=1/.test(outline), outline);
    check('read_page cursor:pointer div', /generic "Click me div"/.test(outline));
    check('read_page leaves out text that repeats the element name', !/generic "Click me div".*\n\s*- text: Click me div/.test(outline), outline);

    // Paging: a small max_chars cuts the outline and says where to continue.
    r = await mcp.call('read_page', { tabId, max_chars: 300 });
    const offM = /continue with offset: (\d+)/.exec(r.text);
    const page1 = r.text.split('\n\n')[1] || '';
    r = await mcp.call('read_page', { tabId, max_chars: 300, offset: offM ? Number(offM[1]) : 0 });
    const page2 = r.text.split('\n\n')[1] || '';
    const fullLines = outline.split('\n\n')[1].split('\n');
    const p1 = page1.split('\n').filter(l => /^\s*- /.test(l)), p2 = page2.split('\n').filter(l => /^\s*- /.test(l));
    check('read_page offset continues where the cut page ended', !!offM && p1.length > 0 && p2.length > 0 &&
      fullLines.slice(0, p1.length + p2.length).join('\n') === [...p1, ...p2].join('\n'), (offM && offM[0]) + ' || ' + page2.slice(0, 200));

    r = await mcp.call('read_page', { tabId, filter: 'interactive' });
    check('read_page interactive', !/heading/.test(r.text) && /link "Go to page 2"/.test(r.text), r.text);

    r = await mcp.call('find', { tabId, query: 'agree' });
    check('find', /checkbox "I agree"/.test(r.text), r.text);

    const nameRef = refOf(outline, /textbox "Your name"/);
    r = await mcp.call('type', { tabId, ref: nameRef, text: 'Alice' });
    check('type', !r.error, r.text);

    r = await mcp.call('form_input', { tabId, ref: refOf(outline, /checkbox "I agree"/), value: true });
    check('form_input checkbox', /checked/.test(r.text) && !r.error, r.text);
    r = await mcp.call('form_input', { tabId, ref: refOf(outline, /combobox/), value: 'Green' });
    check('form_input select', /Green/.test(r.text) && !r.error, r.text);
    r = await mcp.call('form_input', { tabId, ref: refOf(outline, /textbox "Password"/), value: 'x' });
    check('password field refused', r.error && /password/i.test(r.text), r.text);

    r = await mcp.call('click', { tabId, ref: refOf(outline, /button "Send"/) });
    check('click button', !r.error, r.text);
    r = await mcp.call('get_page_text', { tabId });
    check('form submitted with typed values', r.text.includes('submitted:Alice:true:g'), r.text);

    r = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("out").textContent = ""; document.getElementById("name").focus(); 1+1' });
    check('javascript_exec', r.text.trim() === '2', r.text);
    r = await mcp.call('key', { tabId, keys: 'End x Enter' });
    r = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("out").textContent' });
    check('key typing + Enter submits', r.text.includes('submitted:Alicex'), r.text);
    r = await mcp.call('key', { tabId, keys: 'ctrl+a Backspace' });
    r = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("name").value' });
    check('ctrl+a Backspace clears', r.text.replace(/"/g, '').trim() === '', r.text);

    r = await mcp.call('javascript_exec', { tabId, code: 'const n = 20 + 22; return n' });
    check('javascript_exec with a bare return (no await)', !r.error && r.text.trim() === '42', r.text);
    r = await mcp.call('javascript_exec', { tabId, code: 'await new Promise(r => setTimeout(r, 50)); return window.wrappedJSObject.location.pathname' });
    check('javascript_exec with await', r.text.includes('/'), r.text);

    await mcp.call('javascript_exec', { tabId, code: 'let dup = 1; dup' });
    r = await mcp.call('javascript_exec', { tabId, code: 'let dup = 2; dup' });
    check('javascript_exec: same let name in two calls', r.text.trim() === '2', r.text);

    // Usage review 2026-12-01: parameter drift, relative URLs, Xray hint, JSON viewer.
    {
      let t0 = Date.now();
      r = await mcp.call('wait', { tabId, duration: 2 });
      check('wait {duration} is taken as seconds (was a silent 1 s)', !r.error && /Waited 2s/.test(r.text) && Date.now() - t0 >= 1900, `${Date.now() - t0} ms: ${r.text}`);
      r = await mcp.call('wait', { tabId, secconds: 1 });
      check('unknown parameter: error with a did-you-mean', r.error && /no parameter "secconds"/.test(r.text) && /did you mean "seconds"/.test(r.text), r.text);
      r = await mcp.call('tabs_list', { tabId });
      check('unknown parameter on a tool without parameters', r.error && /takes no parameters/.test(r.text), r.text);
      r = await mcp.call('batch', { actions: [{ name: 'javascript_exec', input: { tabId, code: '1' } }, { name: 'zoom', input: { tabId, region: [0, 0, 100, 100] } }] });
      check('batch: unknown tool names what to use instead', r.error && /Unknown tool zoom: use screenshot with region/.test(r.text) && /\[1\/2\] javascript_exec: 1/.test(r.text), r.text);
      r = await mcp.call('batch', { actions: [{ name: 'javascript_exec', input: { tabId: String(tabId), code: '6 * 7', action_summary: 'Computes a number' } }] });
      check('batch: string tabId converted, action_summary ignored', !r.error && /: 42/.test(r.text), r.text);

      r = await mcp.call('javascript_exec', { tabId, code: 'const a = await fetch("/api/ok"); const x = new XMLHttpRequest(); x.open("GET", "api/ok?xhr=1"); const s = await new Promise(res => { x.onload = () => res(x.status); x.send(); }); return [a.status, (await a.json()).ok, s].join(",")' });
      check('javascript_exec: relative URLs in fetch and XMLHttpRequest', !r.error && r.text.replace(/"/g, '').trim() === '200,true,200', r.text);
      r = await mcp.call('javascript_exec', { tabId, code: `const a = await fetch("${base}api/ok"); return a.status` });
      check('javascript_exec: absolute fetch unchanged', !r.error && r.text.trim() === '200', r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'const fetch = 5; let XMLHttpRequest = 6; fetch + XMLHttpRequest' });
      check('javascript_exec: code may declare its own fetch', !r.error && r.text.trim() === '11', r.text);

      r = await mcp.call('javascript_exec', { tabId, code: 'return document.body.__vue_app__.config.globalProperties.n' });
      check('javascript_exec: page-object error carries the wrappedJSObject hint', r.error && /Hint:.*wrappedJSObject/s.test(r.text) && /wrappedJSObject\.document\.querySelector\("#app"\)\.__vue_app__/.test(r.text), r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'window.wrappedJSObject.eval("document.body.__vue_app__ = {config: {globalProperties: {n: 7}}}"); return window.wrappedJSObject.document.body.__vue_app__.config.globalProperties.n' });
      check('javascript_exec: the hinted wrappedJSObject path works', !r.error && r.text.trim() === '7', r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'const o = null; return o.x' });
      check('javascript_exec: no hint on an ordinary error', r.error && !/Hint:/.test(r.text), r.text);

      r = await mcp.call('tabs_create', { url: base + 'data.json' });
      const jsonTab = JSON.parse(r.text).tabId;
      r = await mcp.call('get_page_text', { tabId: jsonTab });
      check('get_page_text on a JSON document returns its body', !r.error && r.text.includes('"name":"bridge-json"') && r.text.includes('[1,2,3]'), r.text);
      const viewer = /own viewer/.test(r.text);
      r = await mcp.call('javascript_exec', { tabId: jsonTab, code: 'document.title' });
      check('javascript_exec in the JSON viewer names it', viewer ? r.error && /Firefox's own viewers \(PDF, JSON, plain text\) are off limits/.test(r.text) && /probably shown in such a viewer/.test(r.text) : !r.error, (viewer ? 'viewer: ' : 'no viewer: ') + r.text);
      await mcp.call('tabs_close', { tabId: jsonTab });
    }

    // Next round of the review: wait_for on actions, type newline/submit, javascript_exec poll/timeout.
    {
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent = "Two step button"; 1' });
      r = await mcp.call('click', { tabId, name: 'Two step button', wait_for: { text: 'step 2 done' } });
      check('click {wait_for: text}: clicks, then waits for the text', !r.error && /Clicked/.test(r.text) && /Then: Waited \d+ ms: .*step 2 done/s.test(r.text), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent = "Two step button"; 1' });
      r = await mcp.call('batch', { actions: [{ name: 'click', input: { tabId, name: 'Two step button', wait_for: { text: 'never shows up', timeout: 1 } } }, { name: 'find', input: { tabId, query: 'step' } }] });
      check('wait_for timeout: the action ran, the call is an error and a batch stops', r.error && /Clicked/.test(r.text) && /Then wait_for failed: Timed out after 1 s/.test(r.text) && /Stopped; 1 later step/.test(r.text), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent = "Two step button"; 1' });
      r = await mcp.call('click', { tabId, name: 'Two step button', wait_for: { txt: 'x' } });
      const notClicked = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent' });
      check('wait_for with an unknown key is refused before the action', r.error && /wait_for has no "txt" \(did you mean "text"\?\)/.test(r.text) && /Two step button/.test(notClicked.text), r.text + ' | ' + notClicked.text);
      r = await mcp.call('click', { tabId, name: 'Two step button', wait_for: { timeout: 2 } });
      check('wait_for without a condition is refused', r.error && /wait_for needs a condition/.test(r.text), r.text);
      r = await mcp.call('hover', { tabId, name: 'Two step button', wait_for: { text: 'x' } });
      check('wait_for on a tool without it is an unknown parameter', r.error && /hover has no parameter "wait_for"/.test(r.text), r.text);
      r = await mcp.call('tabs_create', { url: base + 'page2', wait_for: { text: 'Second page here' } });
      const wfTab = (() => { try { return JSON.parse(r.text.split('\nThen:')[0]).tabId; } catch (e) { return null; } })();
      check('tabs_create {wait_for}: waits in the new tab', !r.error && wfTab && /Then: Waited .*Second page here/s.test(r.text), r.text);
      if (wfTab) await mcp.call('tabs_close', { tabId: wfTab });

      await mcp.call('javascript_exec', { tabId, code: 'document.body.insertAdjacentHTML("afterbegin", \'<textarea id="msg" aria-label="Message box"></textarea>\'); window.__enters = []; document.getElementById("msg").addEventListener("keydown", e => { if (e.key === "Enter") window.__enters.push((e.shiftKey ? "S" : "N") + ":Enter"); }); 1' });
      r = await mcp.call('type', { tabId, name: 'Message box', text: 'line one\nline two\nline three', newline: 'shift+Enter', submit: true });
      const typed = await mcp.call('javascript_exec', { tabId, code: 'JSON.stringify([document.getElementById("msg").value, window.__enters])' });
      const [tv, enters] = (() => { try { return JSON.parse(typed.text); } catch (e) { return ['', []]; } })();
      // A plain textarea takes both presses as line breaks (no page handler sends it).
      check('type {newline: "shift+Enter", submit}: lines with shift+Enter between, then one Enter',
        !r.error && tv.startsWith('line one\nline two\nline three') && JSON.stringify(enters) === '["S:Enter","S:Enter","N:Enter"]' && /3 line\(s\)/.test(r.text),
        r.text + ' | ' + typed.text);
      r = await mcp.call('type', { tabId, name: 'Message box', text: 'x', newline: 'shift Enter' });
      check('type {newline} with a space is refused', r.error && /newline must be one key/.test(r.text), r.text);

      // N2: shift+Enter in a plain contenteditable with no selection in the document.
      await mcp.call('javascript_exec', { tabId, code: 'document.body.insertAdjacentHTML("afterbegin", `<div id="ce" contenteditable="true" role="textbox" aria-label="Plain editor" style="min-height:20px"></div>`); getSelection().removeAllRanges(); 1' });
      r = await mcp.call('type', { tabId, name: 'Plain editor', text: 'Alpha\nBeta', newline: 'shift+Enter' });
      const ce = await mcp.call('javascript_exec', { tabId, code: 'const e = document.getElementById("ce"); JSON.stringify([e.innerText, e.innerHTML])' });
      check('type {newline} in a plain contenteditable keeps the line break', !r.error && (() => { try { return JSON.parse(ce.text)[0] === 'Alpha\nBeta'; } catch (e) { return false; } })(), r.text + ' | ' + ce.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("ce").remove(); 1' });

      // N4: the wait_for line starts on its own line.
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent = "Two step button"; 1' });
      r = await mcp.call('click', { tabId, name: 'Two step button', wait_for: { text: 'step 2 done' } });
      check('wait_for: "Then:" starts a new line', !r.error && /\n\nThen: Waited/.test(r.text), JSON.stringify(r.text.slice(-160)));

      // N5: removed elements with the same label are one line with a count.
      await mcp.call('javascript_exec', { tabId, code: 'scrollTo(0, 0); document.body.insertAdjacentHTML("afterbegin", `<div id="dups"><input aria-label="Dup box"><input aria-label="Dup box"><input aria-label="Dup box"><input aria-label="Dup box"><button onclick="document.querySelectorAll(&quot;#dups input&quot;).forEach(i => i.remove())">Remove dups</button></div>`); 1' });
      await mcp.call('find', { tabId, query: 'Dup box' }); // refs, as a real session had read the page first
      r = await mcp.call('click', { tabId, name: 'Remove dups' });
      check('change report: 4 removed textboxes with one label are one line ×4', !r.error && /- textbox "Dup box".*×4/.test(r.text) && (r.text.match(/Dup box/g) || []).length === 1, r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("dups").remove(); 1' });

      // N6: a wrong tab id names the session's own tabs.
      r = await mcp.call('javascript_exec', { tabId: 99999, code: '1' });
      check('a wrong tab id lists your open tabs', r.error && /No tab with id 99999/.test(r.text) && r.text.includes(`Your open tabs: `) && r.text.includes(`${tabId} (Bridge Test`), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("msg").remove(); 1' });

      let t0 = Date.now();
      await mcp.call('javascript_exec', { tabId, code: 'window.wrappedJSObject.eval("setTimeout(() => { window.pagePollDone = {rows: 3}; }, 1200)"); 1' });
      r = await mcp.call('javascript_exec', { tabId, poll: true, timeout: 10, code: 'window.wrappedJSObject.pagePollDone && JSON.parse(JSON.stringify(window.wrappedJSObject.pagePollDone))' });
      check('javascript_exec {poll}: returns the first truthy value', !r.error && /"rows": ?3/.test(r.text) && Date.now() - t0 >= 1000, `${Date.now() - t0} ms: ${r.text}`);
      await mcp.call('javascript_exec', { tabId, code: 'setTimeout(() => { window.__later = { ok: "yes" }; }, 600); 1' });
      r = await mcp.call('javascript_exec', { tabId, poll: true, timeout: 10, code: 'window.__later.ok' });
      check('javascript_exec {poll}: errors count as not yet', !r.error && /yes/.test(r.text), r.text);
      t0 = Date.now();
      r = await mcp.call('javascript_exec', { tabId, poll: true, timeout: 1, code: 'window.__neverSet' });
      check('javascript_exec {poll} timeout says what it last saw', r.error && /Timed out after 1 s \(\d+ runs\)/.test(r.text) && /last returned undefined/.test(r.text), r.text);
      t0 = Date.now();
      r = await mcp.call('javascript_exec', { tabId, poll: true, timeout: 10, code: 'window.(' });
      check('javascript_exec {poll}: a syntax error fails at once', r.error && Date.now() - t0 < 3000, `${Date.now() - t0} ms: ${r.text}`);
      t0 = Date.now();
      r = await mcp.call('javascript_exec', { tabId, timeout: 40, code: 'await new Promise(r => setTimeout(r, 31000)); return "long done"' });
      check('javascript_exec {timeout: 40}: a 31 s script returns', !r.error && /long done/.test(r.text), `${Date.now() - t0} ms: ${r.text}`);
      r = await mcp.call('javascript_exec', { tabId, timeout: 1, code: 'await new Promise(r => setTimeout(r, 8000)); return 1' });
      check('javascript_exec timeout: says the script may still be running', r.error && /within its 1 s timeout/.test(r.text) && /may still be running/.test(r.text), r.text);
      await sleep(300);
      {
        const jsTimeout = fs.readFileSync(ACTIVITY_LOG, 'utf8').trim().split('\n').map(l => { try { return JSON.parse(l); } catch (e) { return {}; } })
          .find(e => e.tool === 'javascript_exec' && /within its 1 s timeout|timed out/.test(e.error || ''));
        check('javascript_exec timeout is in the activity log as an error', !!jsTimeout, JSON.stringify(jsTimeout));
      }
      await sleep(2500); // let that script end before the next calls
    }

    // Round after 0.1.21: live-check findings, item 9, old open bugs, reads with wait_for.
    {
      // type {newline} keeps its summary when the first and last steps read alike.
      await mcp.call('javascript_exec', { tabId, code: 'document.body.insertAdjacentHTML("afterbegin", `<textarea id="ta2" aria-label="Same lines"></textarea>`); 1' });
      r = await mcp.call('type', { tabId, name: 'Same lines', text: 'same\nsame', newline: 'shift+Enter' });
      check('type {newline}: the summary stays when first and last replies match', !r.error && /Typed 2 line\(s\)/.test(r.text), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("ta2").remove(); 1' });

      // A click on a control made of two labels names the control too.
      await mcp.call('javascript_exec', { tabId, code: 'scrollTo(0, 0); document.body.insertAdjacentHTML("afterbegin", `<button id="two" style="display:inline-flex"><span style="width:40px;display:inline-block">Reply</span><span style="width:240px;display:inline-block">Private note</span></button>`); 1' });
      r = await mcp.call('click', { tabId, name: 'Reply' });
      check('click reply names the matched control when the point hits a part of it', !r.error && /Clicked <span "Private note"> in <button "Reply ?Private note">/.test(r.text), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("two").remove(); 1' });

      // A successful batch puts each step on its own line.
      const raw = await mcp.request('tools/call', { name: 'batch', arguments: { actions: [{ name: 'find', input: { tabId, query: 'Bridge Test Page' } }, { name: 'get_page_text', input: { tabId, max_chars: 50 } }] } });
      const parts = raw.result.content.filter(c => c.type === 'text').map(c => c.text);
      check('batch: each step after the first starts on a new line', !raw.result.isError && parts.length === 2 && /^\n\[2\/2\] get_page_text:/.test(parts[1]), JSON.stringify(parts.map(p => p.slice(0, 30))));

      // javascript_exec stops at its own timeout, not 5 s later.
      let t0 = Date.now();
      r = await mcp.call('javascript_exec', { tabId, timeout: 2, code: 'await new Promise(r => setTimeout(r, 4000)); return "late"' });
      check('javascript_exec {timeout: 2} fails at 2 s, not 7 s', r.error && /did not finish within its 2 s timeout/.test(r.text) && Date.now() - t0 < 3500, `${Date.now() - t0} ms: ${r.text}`);
      await sleep(2200);

      // A timeout in milliseconds is read as such.
      r = await mcp.call('wait', { tabId, text: 'Bridge Test Page', timeout: 5000 });
      check('wait {timeout: 5000} is read as 5 s, with a note', !r.error && /read as milliseconds \(5 s\)/.test(r.text), r.text);

      // Reads take wait_for (wait first, then read), also as JSON text.
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent = "Two step button"; 1' });
      await mcp.call('click', { tabId, name: 'Two step button' });
      r = await mcp.call('find', { tabId, query: 'step 2 done', wait_for: '{"text": "step 2 done", "timeout": 5}' });
      check('find {wait_for} (sent as JSON text): waits, then finds', !r.error && /^First: Waited/.test(r.text) && /match/.test(r.text), r.text);
      r = await mcp.call('get_page_text', { tabId, max_chars: 200, wait_for: { text: 'never shows up', timeout: 1 } });
      check('get_page_text {wait_for} timeout: an error, nothing read', r.error && /wait_for failed before get_page_text: Timed out after 1 s/.test(r.text) && !/Bridge Test Page/.test(r.text.split('Page now:')[0]), r.text);

      // Item 9: an option of a combobox whose list is not open; a menu that opens late.
      r = await mcp.call('tabs_create', { url: base + 'combo' });
      const comboTab = JSON.parse(r.text).tabId;
      await mcp.call('click', { tabId: comboTab, name: 'Account search' });
      r = await mcp.call('click', { tabId: comboTab, name: 'Account 2604371', role: 'option' });
      check('an option of a closed combobox: the error says to type into it', r.error && /has no open list: type into it/.test(r.text), r.text);
      r = await mcp.call('type', { tabId: comboTab, name: 'Account search', text: '2604371' });
      r = await mcp.call('click', { tabId: comboTab, name: 'Account 2604371', role: 'option' });
      const picked = await mcp.call('javascript_exec', { tabId: comboTab, code: 'document.title' });
      check('after typing, the option is clicked by name', !r.error && /Account 2604371/.test(picked.text), r.text + ' | ' + picked.text);
      t0 = Date.now();
      await mcp.call('click', { tabId: comboTab, name: 'Open late menu' });
      r = await mcp.call('click', { tabId: comboTab, name: 'Late item' });
      const late = await mcp.call('javascript_exec', { tabId: comboTab, code: 'document.title' });
      check('a control that appears 0.5 s later is found by name (retry up to 1 s)', !r.error && /Late item/.test(late.text), `${Date.now() - t0} ms: ${r.text} | ${late.text}`);

      // Old open bug: text that content-visibility:auto skips.
      r = await mcp.call('get_page_text', { tabId: comboTab });
      check('get_page_text reads content-visibility:auto sections off screen', !r.error && /Skipped feed post far below the fold/.test(r.text), r.text.slice(-200));
      const cv = await mcp.call('javascript_exec', { tabId: comboTab, code: 'getComputedStyle(document.querySelector("section")).contentVisibility' });
      check('the page keeps its own content-visibility after the read', /auto/.test(cv.text), cv.text);
      await mcp.call('tabs_close', { tabId: comboTab });

      // Old open bug: an app shell whose main view is empty while its data loads.
      t0 = Date.now();
      r = await mcp.call('tabs_create', { url: base + 'shell' });
      const shellTab = JSON.parse(r.text).tabId;
      const shellText = await mcp.call('get_page_text', { tabId: shellTab, max_chars: 3000 });
      check('render wait: an empty main view waits for its data despite a long nav', /waited/.test(r.text) && /Shell view ready/.test(shellText.text), `${Date.now() - t0} ms: ${r.text}`);
      await mcp.call('tabs_close', { tabId: shellTab });

      // Old open bug: an address Firefox downloads instead of showing.
      t0 = Date.now();
      r = await mcp.call('navigate', { tabId, url: base + 'dl/export.csv' });
      const nav = await mcp.call('javascript_exec', { tabId, code: 'location.pathname' });
      const ffNow = fs.readdirSync(ffDownloads).length;
      check('navigate to an attachment: answered at once, saved by the bridge, no Firefox download, tab unchanged',
        !r.error && /is a file \(text\/csv/.test(r.text) && /Download: the page's file saved to .*export.*\.csv/.test(r.text) && Date.now() - t0 < 5000 && !/export/.test(nav.text),
        `${Date.now() - t0} ms: ${r.text} | ${nav.text}`);
      // A PDF (the user's profile saves PDFs, asking where: its dialog opened before any download existed).
      t0 = Date.now();
      r = await mcp.call('tabs_create', { url: base + 'doc.pdf' });
      const pdfTab = (() => { try { return JSON.parse(r.text.split('\nDownload:')[0]).tabId; } catch (e) { return null; } })();
      check('tabs_create on a PDF: cancelled at its headers and saved by the bridge',
        !r.error && /is a file \(application\/pdf/.test(r.text) && /Download: the page's file saved to .*doc.*\.pdf/.test(r.text) && Date.now() - t0 < 5000 && fs.readdirSync(ffDownloads).length === ffNow,
        `${Date.now() - t0} ms: ${r.text} | ff downloads ${fs.readdirSync(ffDownloads).join(',')}`);
      if (pdfTab) await mcp.call('tabs_close', { tabId: pdfTab });
      // The download checks further on expect these names to be free.
      for (const f of fs.existsSync(SERVER_DOWNLOADS) ? fs.readdirSync(SERVER_DOWNLOADS) : []) {
        if (/^(export.*\.csv|doc.*\.pdf)$/.test(f)) fs.rmSync(path.join(SERVER_DOWNLOADS, f), { force: true });
      }
    }

    // 0.1.22 live check, findings 2-4.
    {
      // A clickable box whose text mentions the name does not tie with the real control.
      await mcp.call('javascript_exec', { tabId, code: 'scrollTo(0, 0); document.body.insertAdjacentHTML("afterbegin", `<div id="mailbox" onclick="1" style="cursor:pointer">M E-mail support: para continuar, é só responder este e-mail</div><button id="respbtn" onclick="document.title=this.textContent"><span>Responder</span> <span>Mensagem Privada</span></button>`); 1' });
      r = await mcp.call('click', { tabId, name: 'Responder' });
      const respTitle = await mcp.call('javascript_exec', { tabId, code: 'const t = document.title; document.title = "Bridge Test"; document.getElementById("mailbox").remove(); document.getElementById("respbtn").remove(); t' });
      check('click {name}: the button wins over a clickable box whose text mentions the name', !r.error && /Responder/.test(respTitle.text), r.text + ' | ' + respTitle.text);

      // One batch header per step, also when the step has a "First:" part.
      const raw2 = await mcp.request('tools/call', { name: 'batch', arguments: { actions: [{ name: 'find', input: { tabId, query: 'Bridge Test Page', wait_for: { text: 'Bridge Test Page' } } }] } });
      const joined = raw2.result.content.filter(c => c.type === 'text').map(c => c.text).join('');
      check('batch: a step with wait_for has one header', !raw2.result.isError && (joined.match(/\[1\/1\] find:/g) || []).length === 1 && /First: Waited/.test(joined), JSON.stringify(joined.slice(0, 200)));

      // await without return says why the result is undefined.
      r = await mcp.call('javascript_exec', { tabId, code: 'await Promise.resolve(); 6 * 7' });
      check('javascript_exec: await without return gets a hint', !r.error && /add "return <value>"/.test(r.text), r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'await Promise.resolve(); return 6 * 7' });
      check('javascript_exec: await with return is unchanged', !r.error && r.text.trim() === '42', r.text);
    }

    // After the 0.1.23 live check, and the security review of 0.1.18-0.1.23.
    {
      r = await mcp.call('javascript_exec', { tabId, text: '6 * 7' });
      check('javascript_exec {text} is taken as code', !r.error && r.text.trim() === '42', r.text);

      await mcp.call('javascript_exec', { tabId, code: 'scrollTo(0, 0); document.body.insertAdjacentHTML("afterbegin", `<img id="logo" alt="Acme Monitors" width="40" height="20" src="data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==">`); document.title = "Zeta Console"; 1' });
      r = await mcp.call('wait', { tabId, text: 'Acme Monitors', timeout: 2 });
      check('wait {text} finds a logo alt text', !r.error && /as the label of/.test(r.text), r.text);
      r = await mcp.call('wait', { tabId, text: 'Zeta Console', timeout: 2 });
      check('wait {text} finds the page title', !r.error && /in the page title/.test(r.text), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("logo").remove(); document.title = "Bridge Test"; 1' });

      // Security: downloads a page starts on its own, after the action window
      // (4 s in tests, 30 s for real), are blocked or dropped, never saved.
      const savedBefore = fs.existsSync(SERVER_DOWNLOADS) ? fs.readdirSync(SERVER_DOWNLOADS).length : 0;
      const ffBefore2 = fs.readdirSync(ffDownloads).length;
      r = await mcp.call('tabs_create', { url: base + 'selfdl' });
      const selfTab = JSON.parse(r.text).tabId;
      r = await mcp.call('tabs_create', { url: base + 'selfblob' });
      const blobTab = JSON.parse(r.text).tabId;
      await sleep(6500); // both pages start their download at 5 s, with no command on their tabs
      r = await mcp.call('find', { tabId: selfTab, query: 'Self download page' });
      const savedAfter = fs.existsSync(SERVER_DOWNLOADS) ? fs.readdirSync(SERVER_DOWNLOADS).length : 0;
      check('security: a file load the page starts on its own is blocked, not saved',
        /itself \(no command of yours\) tried to download .*export\.csv.*blocked and not saved/.test(r.text) && savedAfter === savedBefore && fs.readdirSync(ffDownloads).length === ffBefore2,
        r.text + ` | saved ${savedBefore} -> ${savedAfter}`);
      r = await mcp.call('find', { tabId: blobTab, query: 'Self blob page' });
      check('security: a file the page hands over on its own is dropped, not saved',
        /handed over drive-by\.csv: dropped, not saved/.test(r.text) && !(fs.existsSync(SERVER_DOWNLOADS) && fs.readdirSync(SERVER_DOWNLOADS).some(n => /drive-by/.test(n))), r.text);
      await mcp.call('tabs_close', { tabId: selfTab });
      await mcp.call('tabs_close', { tabId: blobTab });
    }

    // N1: a running MCP server reloads its tools once Firefox runs the folder's add-on version.
    {
      const fakeManifest = path.join(os.tmpdir(), `fcb-manifest-${process.pid}.json`);
      const realManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
      fs.writeFileSync(fakeManifest, JSON.stringify({ ...realManifest, version: '0.0.1' }));
      const old = mcpClient('reload', { FIREFOX_BRIDGE_MANIFEST: fakeManifest });
      try {
        const ini = await old.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
        old.notify('notifications/initialized');
        check('initialize declares tools.listChanged', ini.result.capabilities.tools.listChanged === true && ini.result.serverInfo.version === '0.0.1', JSON.stringify(ini.result.capabilities) + ' ' + ini.result.serverInfo.version);
        r = await old.call('tabs_list');
        check('no reload while the folder and Firefox versions differ', !r.error && !/Firefox bridge was updated/.test(r.text) && !old.notes.includes('notifications/tools/list_changed'), old.notes.join(','));
        fs.writeFileSync(fakeManifest, JSON.stringify({ ...realManifest, version: '9.9.9' })); // a release not installed yet
        r = await old.call('tabs_list');
        check('no reload for a folder version Firefox does not run yet', !r.error && !/was updated/.test(r.text) && !old.notes.length, old.notes.join(','));
        fs.writeFileSync(fakeManifest, JSON.stringify(realManifest)); // Firefox now runs the folder's version
        r = await old.call('tabs_list');
        await sleep(100);
        check('reload: list_changed sent and the next reply says what is new',
          !r.error && old.notes.includes('notifications/tools/list_changed') && new RegExp(`updated from v0\\.0\\.1 to v${manifestVersion.replace(/\./g, '\\.')}`).test(r.text) && /wait_for/.test(r.text),
          old.notes.join(',') + ' | ' + r.text.slice(-300));
        r = await old.call('tabs_list');
        check('the note is given once', !r.error && !/was updated/.test(r.text) && old.notes.filter(n => n === 'notifications/tools/list_changed').length === 1, r.text.slice(-200));
        r = await old.call('wait', { tabId, secconds: 1 });
        check('the reloaded tools run (strict parameters)', r.error && /did you mean "seconds"/.test(r.text), r.text);
      } finally {
        old.proc.kill();
        try { fs.unlinkSync(fakeManifest); } catch (e) { /* gone */ }
      }
    }

    // 0.1.18 live check: a click the page ignores (its scripts not ready yet) says so.
    {
      r = await mcp.call('click', { tabId, name: 'Dead button' });
      check('click that changes nothing says "No visible change"', !r.error && /No visible change/.test(r.text), r.text);
      r = await mcp.call('click', { tabId, name: 'Class button' });
      check('click that only toggles a class: no "No visible change"', !r.error && !/No visible change/.test(r.text) && (await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("classy").className' })).text.includes('on'), r.text);
      r = await mcp.call('click', { tabId, name: 'Your name', role: 'textbox' });
      check('click on a text field: no "No visible change"', !r.error && !/No visible change/.test(r.text), r.text);
    }

    r = await mcp.call('click', { tabId, ref: refOf(outline, /generic "Click me div"/) });
    const divClick = r.text;
    r = await mcp.call('find', { tabId, query: 'div was clicked' });
    check('click div with onclick', /div was clicked/.test(r.text) && !/No visible change/.test(divClick), r.text + ' || ' + divClick);

    // Item 5: the click returns once the page has settled (two updates 70 ms apart).
    r = await mcp.call('click', { tabId, ref: refOf(outline, /button "Two step button"/) });
    r = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("steps").textContent' });
    check('click waits until the page settles', /step 2 done/.test(r.text), r.text);

    // Item 7: popups from synthetic clicks end up as tabs (opened by the page, or by the fallback).
    for (const [what, re, via] of [['window.open popup', /button "Open popup window"/, 'popup'], ['target=_blank link', /link "Page 2 in a new tab"/, 'blank']]) {
      r = await mcp.call('click', { tabId, ref: refOf(outline, re) });
      const l = await mcp.call('tabs_list');
      const m = l.text.match(new RegExp(`tabId (\\d+) [^\\n]*via=${via}`));
      check(`click on ${what} opens a tab and says which`, !r.error && m && new RegExp(`tab ${m[1]}\\b`).test(r.text), r.text + ' || ' + l.text);
      if (m) await mcp.call('tabs_close', { tabId: Number(m[1]) });
    }

    // Item 8: file_upload, including a file big enough to need several chunks.
    const upDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcb-up-'));
    try {
      const small = path.join(upDir, 'small.txt');
      const big = path.join(upDir, 'big.bin');
      fs.writeFileSync(small, 'hello');
      const bigData = crypto.randomBytes(1572864);
      fs.writeFileSync(big, bigData);
      r = await mcp.call('file_upload', { tabId, ref: refOf(outline, /button "Attachments"/), paths: [small, big] });
      check('file_upload to a file input', !r.error && /Attached small\.txt, big\.bin/.test(r.text), r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("upout").textContent' });
      check('page got both files with exact sizes', r.text.includes('small.txt:5') && r.text.includes('big.bin:1572864'), r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'const f = document.getElementById("up").files; const h = await crypto.subtle.digest("SHA-256", await f[1].arrayBuffer()); return (await f[0].text()) + "|" + [...new Uint8Array(h)].map(x => x.toString(16).padStart(2, "0")).join("")' });
      check('uploaded bytes are identical', r.text.trim() === 'hello|' + crypto.createHash('sha256').update(bigData).digest('hex'), r.text);
      r = await mcp.call('file_upload', { tabId, ref: refOf(outline, /region "Drop zone"/), paths: [small] });
      const dz = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("dzout").textContent' });
      check('file_upload onto a drop zone', !r.error && /dropped:small\.txt/.test(dz.text), r.text + ' || ' + dz.text);
      r = await mcp.call('file_upload', { tabId, ref: refOf(outline, /button "Attachments"/), paths: [path.join(upDir, '.env')] });
      check('file_upload refuses secrets files', r.error && /Refused/.test(r.text), r.text);
      r = await mcp.call('file_upload', { tabId, ref: refOf(outline, /button "Attachments"/), paths: ['small.txt'] });
      check('file_upload needs absolute paths', r.error && /absolute/.test(r.text), r.text);
    } finally {
      fs.rmSync(upDir, { recursive: true, force: true });
    }

    r = await mcp.call('scroll', { tabId, direction: 'down', amount: 5 });
    check('scroll', /scrollY 500/.test(r.text), r.text);
    r = await mcp.call('screenshot', { tabId });
    check('screenshot (a mostly white page with a thin line is not called flat)', r.image && r.image.data.length > 2000 && r.image.mimeType === 'image/jpeg' && !/flat colour/.test(r.text), r.text);
    if (r.image) fs.writeFileSync(path.join(os.tmpdir(), 'fcb-shot.jpg'), Buffer.from(r.image.data, 'base64'));
    r = await mcp.call('screenshot', { tabId, region: [0, 0, 200, 100] });
    check('screenshot region', r.image && !r.error, r.text);

    // Element screenshots. Scrolled to 500, the Send button is off screen.
    r = await mcp.call('find', { tabId, query: 'Send' });
    const sendRef = refOf(r.text, /button "Send"/);
    r = await mcp.call('screenshot', { tabId, ref: sendRef });
    const refShot = r.image;
    if (refShot) fs.writeFileSync(path.join(os.tmpdir(), 'fcb-shot-ref.jpg'), Buffer.from(refShot.data, 'base64'));
    {
      const d = refShot ? jpegSize(Buffer.from(refShot.data, 'base64')) : null;
      const m = /viewport box \[(-?\d+), (-?\d+), (-?\d+), (-?\d+)\] \(with margin\) at 2x/.exec(r.text);
      const jb = JSON.parse((await mcp.call('javascript_exec', { tabId, code: 'const b = [...document.querySelectorAll("button")].find(b => b.textContent === "Send").getBoundingClientRect(); JSON.stringify([b.left, b.top, b.right, b.bottom, scrollY])' })).text);
      const box = m ? m.slice(1).map(Number) : [];
      check('screenshot ref: just the element plus margin, scrolled into view, at 2x',
        !r.error && d && m && jb[4] < 500 && Math.abs(box[0] - (jb[0] - 8)) <= 1 && Math.abs(box[1] - (jb[1] - 8)) <= 1 &&
        Math.abs(box[2] - (jb[2] + 8)) <= 1 && Math.abs(box[3] - (jb[3] + 8)) <= 1 &&
        d.width === (box[2] - box[0]) * 2 && d.height === (box[3] - box[1]) * 2 && d.width < 400,
        JSON.stringify({ d, jb }) + ' ' + r.text);
      if (m) {
        const same = await mcp.call('screenshot', { tabId, region: box });
        check('screenshot ref matches a region screenshot of the same box', same.image && refShot && same.image.data === refShot.data, same.text);
      }
    }
    r = await mcp.call('screenshot', { tabId, ref: sendRef, full_page: true });
    check('screenshot refuses ref with full_page', r.error && /only one of ref, region and full_page/.test(r.text), r.text);
    // The page is ~3265 px tall: too long for one readable image, so its top part at 0.6x.
    r = await mcp.call('screenshot', { tabId, full_page: true });
    {
      const d = r.image ? jpegSize(Buffer.from(r.image.data, 'base64')) : null;
      check('screenshot full_page on a long page: its top part, still readable (0.6x), within a viewport\'s pixels',
        !r.error && d && d.width === 768 && d.width * d.height <= 1280 * 800 && /Full page 1280x2222 CSS px at 0\.6x/.test(r.text) && /kept at 0\.6x so text stays readable/.test(r.text),
        JSON.stringify(d) + ' ' + r.text);
    }
    // A big element costs at most a viewport's worth of pixels; one above the page is refused clearly.
    await mcp.call('javascript_exec', { tabId, code: 'document.body.insertAdjacentHTML("beforeend", \'<div id="bigbox" role="region" aria-label="Big box" style="width:1100px;height:1500px;background:#ddd">Big box</div><a id="skiplink" href="#bigbox" style="position:absolute;left:0;top:-300px">Skip to big box</a>\'); 1' });
    {
      r = await mcp.call('find', { tabId, query: 'Big box' });
      const bigRef = refOf(r.text, /region "Big box"/);
      r = await mcp.call('screenshot', { tabId, ref: bigRef });
      const d = r.image ? jpegSize(Buffer.from(r.image.data, 'base64')) : null;
      check('screenshot ref of a big element costs no more than a viewport shot', !r.error && d && d.width * d.height <= 1280 * 800 && d.width * d.height > 900000, JSON.stringify(d) + ' ' + r.text);
      r = await mcp.call('find', { tabId, query: 'Skip to big box' });
      const skipRef = refOf(r.text, /link "Skip to big box"/);
      r = skipRef ? await mcp.call('screenshot', { tabId, ref: skipRef }) : { error: true, text: 'find did not list the skip link: ' + r.text };
      check('screenshot ref of an element above the page says so', r.error && /lies outside the page/.test(r.text) && !/tabs_select/.test(r.text), r.text);
      await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("bigbox").remove(); document.getElementById("skiplink").remove(); 1' });
    }
    // save_to: only the path comes back, and an existing file is never overwritten.
    {
      const shotFile = path.join(os.tmpdir(), `fcb-e2e-${process.pid}.jpg`);
      const second = path.join(os.tmpdir(), `fcb-e2e-${process.pid} (2).jpg`);
      r = await mcp.call('screenshot', { tabId, ref: sendRef, save_to: shotFile });
      const r2 = await mcp.call('screenshot', { tabId, save_to: shotFile });
      const ok1 = fs.existsSync(shotFile) && fs.readFileSync(shotFile).subarray(0, 2).toString('hex') === 'ffd8';
      check('screenshot save_to writes the JPEG and returns no image', !r.error && !r.image && ok1 && r.text.includes(shotFile) && /Saved \d+x\d+ JPEG/.test(r.text), r.text);
      check('screenshot save_to never overwrites', !r2.error && fs.existsSync(second) && r2.text.includes(second) &&
        fs.statSync(second).size !== fs.statSync(shotFile).size, r2.text);
      r = await mcp.call('screenshot', { tabId, save_to: path.join(os.tmpdir(), 'fcb-e2e.png') });
      check('screenshot save_to refuses a non-JPEG path', r.error && /\.jpg or \.jpeg/.test(r.text), r.text);
      // 2026-12-07 security review: screenshot runs without a prompt, and a
      // network path makes Windows connect (and log in) to that host.
      r = await mcp.call('screenshot', { tabId, save_to: '\\\\127.0.0.1\\fcb-e2e-no-share\\x.jpg' });
      check('screenshot save_to refuses a network share (UNC) path', r.error && /local drive/.test(r.text), r.text);
      for (const f of [shotFile, second]) fs.rmSync(f, { force: true });
    }

    // viewport_only: scrolled to the bottom, the form is off screen
    r = await mcp.call('scroll', { tabId, direction: 'down', amount: 50 });
    r = await mcp.call('read_page', { tabId, filter: 'interactive', viewport_only: true });
    check('read_page viewport_only drops off-screen elements', !r.error && !/button "Send"/.test(r.text) && /only elements inside the viewport/.test(r.text), r.text);

    r = await mcp.call('scroll', { tabId, direction: 'up', amount: 50 });
    r = await mcp.call('read_page', { tabId, filter: 'interactive', viewport_only: true });
    check('read_page viewport_only keeps on-screen elements', /button "Send"/.test(r.text) && /textbox "Your name"/.test(r.text), r.text);

    // Big viewport: a default screenshot is scaled so its long edge is <= 1280 px.
    const tree = await session.send('browsingContext.getTree', {});
    const ctx = ((tree.result && tree.result.contexts) || []).find(c => c.url.startsWith(base));
    if (ctx) {
      const vpSet = await session.send('browsingContext.setViewport', { context: ctx.context, viewport: { width: 2400, height: 1000 } });
      r = await mcp.call('screenshot', { tabId });
      const dims = r.image ? jpegSize(Buffer.from(r.image.data, 'base64')) : null;
      check('screenshot of 2400px viewport is capped at 1280px', !vpSet.error && dims && dims.width <= 1280 && dims.width >= 1270 && /scaled 0\.533x/.test(r.text), JSON.stringify(dims) + ' ' + r.text);
      await session.send('browsingContext.setViewport', { context: ctx.context, viewport: null });
      r = await mcp.call('screenshot', { tabId });
      check('screenshot of a normal viewport stays at scale 1', /Image pixels = viewport coordinates/.test(r.text), r.text);
    } else {
      check('find the test tab over BiDi', false, JSON.stringify(tree).slice(0, 300));
    }

    r = await mcp.call('screenshot', { tabId, scale: 0.5 });
    check('screenshot top of page (background tab, half scale)', r.image && /divide image pixels by 0.5/.test(r.text), r.text);
    if (r.image) fs.writeFileSync(path.join(os.tmpdir(), 'fcb-shot-top.jpg'), Buffer.from(r.image.data, 'base64'));
    // click by coordinate on the link: find its position first
    r = await mcp.call('javascript_exec', { tabId, code: 'const b = document.querySelector("a").getBoundingClientRect(); JSON.stringify([Math.round(b.left + 5), Math.round(b.top + b.height/2)])' });
    const xy = JSON.parse(r.text);
    r = await mcp.call('click', { tabId, coordinate: xy });
    check('click by coordinate', /link "Go to page 2"/.test(r.text), r.text);
    await sleep(800);
    r = await mcp.call('get_page_text', { tabId });
    check('link navigation', r.text.includes('Second page here'), r.text);

    r = await mcp.call('navigate', { tabId, url: 'back' });
    check('navigate back', /Bridge Test/.test(r.text), r.text);
    r = await mcp.call('navigate', { tabId, url: base + 'page2' });
    check('navigate url', /Page 2/.test(r.text), r.text);

    r = await mcp.call('hover', { tabId, coordinate: [20, 20] });
    check('hover', !r.error, r.text);

    r = await mcp.call('history_search', { query: '127.0.0.1' });
    check('history_search', r.text.includes(base), r.text);

    r = await mcp.call('read_page', { tabId: 999999 });
    check('bad tabId gives clear error', r.error && /No tab/.test(r.text), r.text);

    // Dialogs never block the page; the reply says how each was answered.
    r = await mcp.call('navigate', { tabId, url: base + 'tools' });
    let t0 = Date.now();
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Confirm button' })).text, /Confirm button/) });
    check('confirm() is dismissed by default, at once, and reported', !r.error && Date.now() - t0 < 5000 && /Dialog: confirm\("Really delete\?"\) was dismissed\. To accept it/.test(r.text), r.text);
    let dout = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("dout").textContent' });
    check('the page got confirm() = false', /confirm:false/.test(dout.text), dout.text);
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Confirm button' })).text, /Confirm button/), dialog: 'accept' });
    dout = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("dout").textContent' });
    check('click with dialog: "accept" accepts confirm()', /was accepted/.test(r.text) && /confirm:true/.test(dout.text), r.text + ' || ' + dout.text);
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Prompt button' })).text, /Prompt button/), dialog: 'Bob' });
    dout = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("dout").textContent' });
    check('click with dialog: "<text>" answers prompt()', /prompt\("Your name\?"\) was answered "Bob"/.test(r.text) && /prompt:Bob/.test(dout.text), r.text + ' || ' + dout.text);
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Alert button' })).text, /Alert button/) });
    dout = await mcp.call('javascript_exec', { tabId, code: 'document.getElementById("dout").textContent' });
    check('alert() is closed and reported; the page carries on', /alert\("Hello there"\) was closed/.test(r.text) && /alert done/.test(dout.text), r.text + ' || ' + dout.text);
    // 1.5 s: after the click's own wait for late UI (0.8 s), so it is reported by the next call.
    await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Later alert button' })).text, /Later alert button/) });
    await sleep(1800);
    r = await mcp.call('read_page', { tabId, filter: 'interactive' });
    check('a dialog opened between actions shows in the next read_page', /Dialog: alert\("later"\) was closed/.test(r.text), r.text);

    // A covered Claude window never starts CSS transitions (no paint), so they
    // are finished at once. Headless windows do paint: the test flag forces it.
    await mcp.call('javascript_exec', { tabId, code: 'window.__fcbForceUnstick = true; 1' });
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Open panel button' })).text, /Open panel button/) });
    const panel = await mcp.call('javascript_exec', { tabId, code: 'const cs = getComputedStyle(document.getElementById("pn")); cs.opacity + "/" + cs.visibility' });
    check('a fade-in transition is finished, not left at opacity 0', /^"?1\/visible"?$/.test(panel.text.trim()) && /dialog "Slow panel"/.test(r.text), panel.text + ' || ' + r.text);
    await mcp.call('javascript_exec', { tabId, code: 'window.__fcbForceUnstick = false; 1' });

    // What an action changed.
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Save button' })).text, /Save button/) });
    const undoRef = refOf(r.text, /\+ button "Undo"/);
    check('click reports new elements with refs and removed ones', /Page changes:/.test(r.text) && /\+ alert "Saved!"/.test(r.text) && !!undoRef && /- button "Save button" \[ref_\d+\] \(gone\)/.test(r.text), r.text);
    r = await mcp.call('click', { tabId, ref: undoRef });
    check('a ref from a change report works', !r.error && /undone/.test(r.text), r.text);

    // Console capture.
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Error button' })).text, /Error button/) });
    check('click reports new console errors', /Console: 2 new errors/.test(r.text), r.text);
    r = await mcp.call('read_console', { tabId });
    check('read_console has logs from page load, warnings and errors', /log\s+page loaded ok \{"a":1\}/.test(r.text) && /warn\s+careful now/.test(r.text) && /error\s+bad thing 42/.test(r.text) && /Uncaught Error: boom from click/.test(r.text), r.text);
    r = await mcp.call('read_console', { tabId, only_errors: true });
    check('read_console only_errors', /bad thing/.test(r.text) && !/page loaded ok/.test(r.text), r.text);
    r = await mcp.call('read_console', { tabId, pattern: 'boo+m', clear: true });
    check('read_console pattern', /1 matching of/.test(r.text) && /boom/.test(r.text) && !/bad thing/.test(r.text), r.text);
    r = await mcp.call('read_console', { tabId });
    check('read_console clear empties the log', /0 matching of 0/.test(r.text), r.text);

    // Network log.
    r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Fetch button' })).text, /Fetch button/) });
    await sleep(300);
    const netClick = r.text;
    r = await mcp.call('read_network', { tabId });
    check('read_network lists the page load and fetches, secrets redacted', /GET 200 main_frame/.test(r.text) && /GET 200 xhr[^\n]*\/api\/ok\?token=REDACTED&q=1/.test(r.text) && /GET 404 xhr[^\n]*\/api\/missing/.test(r.text) && !/secret123/.test(r.text), r.text);
    check('click reports the failed request', /Network: 1 failed request: 404 GET/.test(netClick) || /404/.test((await mcp.call('read_network', { tabId, only_failed: true })).text), netClick);
    r = await mcp.call('read_network', { tabId, only_failed: true });
    check('read_network only_failed', /\/api\/missing/.test(r.text) && !/\/api\/ok/.test(r.text), r.text);
    r = await mcp.call('read_network', { tabId, url_filter: 'api/ok', clear: true });
    check('read_network url_filter', /api\/ok/.test(r.text) && !/missing/.test(r.text), r.text);
    r = await mcp.call('read_network', { tabId });
    check('read_network clear empties the log', /0 matching of 0/.test(r.text), r.text);

    // Response capture: bodies to files, auth endpoints skipped, previews, errors.
    r = await mcp.call('capture_responses', { tabId, action: 'read' });
    check('capture_responses read without a capture explains', r.error && /No capture in tab/.test(r.text), r.text);
    r = await mcp.call('capture_responses', { tabId, url_filter: 'ca' });
    check('capture_responses refuses a too short url_filter', r.error && /url_filter is required/.test(r.text), r.text);
    r = await mcp.call('capture_responses', { tabId, url_filter: '/api/candles' });
    check('capture_responses start', !r.error && /Capturing responses of tab/.test(r.text), r.text);
    await mcp.call('navigate', { tabId, url: base + 'capture' });
    await mcp.call('wait', { tabId, text: 'capture done', timeout: 15 });
    const capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fcb-capture-'));
    r = await mcp.call('capture_responses', { tabId, action: 'read', save_to: capDir });
    let capIndex = [];
    try { capIndex = JSON.parse(fs.readFileSync(path.join(capDir, 'index.json'), 'utf8')); } catch (e) { /* checked below */ }
    const capJson = capIndex.find(e => /json/.test(e.contentType));
    const capPng = capIndex.find(e => e.contentType === 'image/png');
    let capRows = 0, capPngOk = false;
    try { capRows = JSON.parse(fs.readFileSync(path.join(capDir, capJson.file), 'utf8')).length; } catch (e) { /* 0 */ }
    try { capPngOk = fs.readFileSync(path.join(capDir, capPng.file)).equals(CAPTURE_PNG); } catch (e) { /* false */ }
    check('capture_responses save_to writes the full bodies (20000-row JSON, exact PNG bytes)', !r.error && capRows === 20000 && capPngOk && /Saved 2 response bodies/.test(r.text), r.text + ' | ' + JSON.stringify(capIndex).slice(0, 400));
    check('capture_responses records status and content type', capJson && capJson.status === 200 && /\.json$/.test(capJson.file) && capPng && capPng.status === 200, JSON.stringify(capIndex).slice(0, 400));
    check('capture_responses skips login/token endpoints and redacts URLs', /1 login\/token request\(s\) skipped/.test(r.text) && !capIndex.some(e => /oauth/.test(e.url)) && capIndex.some(e => /key=REDACTED/.test(e.url)), r.text);
    r = await mcp.call('javascript_exec', { tabId, code: "document.getElementById('more').click(); 1" });
    await mcp.call('wait', { tabId, text: 'more done', timeout: 10 });
    r = await mcp.call('capture_responses', { tabId, action: 'read' });
    check('capture_responses read without save_to gives short previews', !r.error && /1 response\(s\), still capturing/.test(r.text) && /\[\[0,/.test(r.text) && r.text.length < 1500, r.text);
    r = await mcp.call('capture_responses', { tabId, action: 'stop' });
    check('capture_responses stop', !r.error && /capture stopped/.test(r.text), r.text);
    r = await mcp.call('javascript_exec', { tabId, code: "fetch('/api/candles?n=3&after=stop').then(x => x.status)" });
    r = await mcp.call('capture_responses', { tabId, action: 'read' });
    check('nothing is captured after stop', r.error && /No capture in tab/.test(r.text), r.text);
    // capture_responses: a body under a program name the page chose is
    // written under a neutral one, with the Mark of the Web.
    const capX = path.join(os.tmpdir(), `fcb-capx-${process.pid}`);
    fs.rmSync(capX, { recursive: true, force: true });
    await mcp.call('capture_responses', { tabId, action: 'start', url_filter: 'capx=1' });
    // The page's own script makes the request (a fetch from javascript_exec is not the page's, so a tab capture does not see it).
    const capExec = await mcp.call('javascript_exec', { tabId, code: "const s = document.createElement('script'); s.textContent = \"fetch('/dl/setup.exe?capx=1').then(x => x.text()).then(() => fetch('/dl/vndpart?capx=1')).then(x => x.text()).then(t => { document.title = 'capx ' + t.length; })\"; document.head.append(s); 1" });
    await sleep(1000);
    const capPeek = await mcp.call('capture_responses', { tabId, action: 'read', keep: true });
    r = await mcp.call('capture_responses', { tabId, action: 'stop', save_to: capX });
    const capNames = fs.existsSync(capX) ? fs.readdirSync(capX).filter(n => n !== 'index.json') : [];
    const capProg = capNames.find(n => /setup/.test(n)) || '';
    let capMotw = '';
    try { capMotw = fs.readFileSync(path.join(capX, capProg) + ':Zone.Identifier', 'utf8'); } catch (e) { /* none */ }
    check('a captured body named like a program is saved under a data name, with the Mark of the Web',
      /setup_exe\.bin$/.test(capProg) && /ZoneId=3/.test(capMotw), capNames.join(',') + ' || ' + capExec.text + ' || ' + r.text + ' || ' + capPeek.text);
    check('a captured body of a vendor type (text/vnd.x+html) keeps the base type\'s extension',
      capNames.some(n => /vndpart\.html$/.test(n)), capNames.join(','));
    fs.rmSync(capX, { recursive: true, force: true });
    fs.rmSync(capDir, { recursive: true, force: true });

    // Service Worker sites (fxreplay): one entry per response with its status and
    // type, streamed to disk by start { save_to }; a worker-made answer is named, not saved empty.
    await mcp.call('navigate', { tabId, url: base + 'swpage' });
    r = await mcp.call('wait', { tabId, text: 'sw ready', timeout: 10 });
    if (!r.error) {
      // A document the Service Worker answers: no extra wait (0.1.28 added 1 s on X and Gmail).
      {
        const times = [];
        let last = null;
        for (let i = 0; i < 3; i++) {
          const ts = Date.now();
          last = await mcp.call('navigate', { tabId, url: base + 'swdoc?n=' + i });
          times.push(Date.now() - ts);
        }
        check('navigate to a page a Service Worker serves does not wait an extra second', !last.error && /Worker made/.test(last.text) && !/loadError/.test(last.text) && Math.min(...times) < 700, `${times.join(', ')} ms: ` + last.text);
        // The very address the tab is on (X: such a navigate still sat out the second in 0.1.30).
        const same = [];
        for (let i = 0; i < 3; i++) {
          const ts = Date.now();
          last = await mcp.call('navigate', { tabId, url: base + 'swdoc?n=2' });
          same.push(Date.now() - ts);
        }
        check('navigate to the address the tab is on, served by a Service Worker, does not wait an extra second', !last.error && /Worker made/.test(last.text) && !/loadError/.test(last.text) && Math.min(...same) < 700, `${same.join(', ')} ms: ` + last.text);
        await mcp.call('navigate', { tabId, url: base + 'swpage' });
        await mcp.call('wait', { tabId, text: 'sw ready', timeout: 10 });
      }
      const swDir = path.join(os.tmpdir(), `fcb-sw-${process.pid}`);
      fs.rmSync(swDir, { recursive: true, force: true });
      r = await mcp.call('capture_responses', { tabId, url_filter: '/api/', save_to: swDir });
      check('capture start with save_to streams to the folder', !r.error && r.text.includes(swDir) && /as they arrive/.test(r.text), r.text);
      await mcp.call('click', { tabId, name: 'Load data' });
      await mcp.call('wait', { tabId, text: 'loaded', timeout: 5 });
      await sleep(2600); // one flush interval
      const streamed = fs.existsSync(path.join(swDir, 'index.json')) ? JSON.parse(fs.readFileSync(path.join(swDir, 'index.json'), 'utf8')) : [];
      r = await mcp.call('capture_responses', { tabId, action: 'stop' });
      const idx = fs.existsSync(path.join(swDir, 'index.json')) ? JSON.parse(fs.readFileSync(path.join(swDir, 'index.json'), 'utf8')) : [];
      const candles = idx.filter(e => /candles/.test(e.url));
      const made = idx.filter(e => /swmade/.test(e.url));
      check('streamed bodies are on disk before any read', streamed.some(e => /candles/.test(e.url) && e.file), JSON.stringify(streamed));
      check('a Service Worker fallback request is saved once, as .json with its status and type',
        candles.length === 1 && /\.json$/.test(candles[0].file) && candles[0].status === 200 && candles[0].contentType === 'application/json' && candles[0].size > 0 &&
        !idx.some(e => e.file && e.size === 0), JSON.stringify(idx));
      // Firefox passes a worker-made Response through filterResponseData here; answers
      // from the worker's cache can arrive empty (ifvg.app images): those get a note, never an empty file.
      check('a response the worker made itself is saved with its body, or listed as not captured; never an empty file',
        made.length <= 1 && made.every(e => (e.file && e.size > 0 && /\.json$/.test(e.file)) || (e.file === null && /Service Worker/.test(e.note))), JSON.stringify(made) + ' || ' + r.text);
      check('stop reports the streamed total', !r.error && /Capture stopped/.test(r.text) && /Saved \d+ response/.test(r.text), r.text);
      fs.rmSync(swDir, { recursive: true, force: true });
      r = await mcp.call('read_network', { tabId, url_filter: 'via=sw' });
      const swLines = r.text.split('\n').filter(l => /via=sw/.test(l) && /^\S*\s*GET/.test(l.trim()));
      check('read_network lists a Service Worker request once', swLines.length === 1 && !/ 0 /.test(swLines[0] || ''), r.text);
      await mcp.call('click', { tabId, name: 'Remove worker' });
      await mcp.call('wait', { tabId, text: 'unregistered', timeout: 5 });
    } else {
      check('service worker test page ready', false, r.text);
    }
    await mcp.call('navigate', { tabId, url: base + 'tools' });

    // A site the page went to by itself (no navigate call): the hooks are
    // registered from its request, before its first script runs.
    await mcp.call('javascript_exec', { tabId, code: `location.href = 'http://localhost:${FRAME_PORT}/tools?cross=1'; 1` });
    await sleep(1000);
    r = await mcp.call('read_console', { tabId });
    check('hooks run from the first script on a new site the page navigated to', /localhost/.test(r.text) && /page loaded ok/.test(r.text) && !/Capture started only now/.test(r.text), r.text.slice(0, 300));
    await mcp.call('navigate', { tabId, url: base + 'tools' });

    // Long pages: read_page walks only as far as the requested part (fast path),
    // and paging with offset still lines up with the whole outline.
    r = await mcp.call('tabs_create', { url: base + 'big' });
    const bigTab = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('read_page', { tabId: bigTab });
    const bigOff = Number((/continue with offset: (\d+)/.exec(r.text) || [])[1]);
    const bigP1 = r.text;
    check('read_page on a long page stops at max_chars and says more follow', r.text.length < 41000 && bigOff > 0 && /more follow; continue with offset/.test(r.text), r.text.slice(-300));
    r = await mcp.call('read_page', { tabId: bigTab, offset: bigOff });
    const bigP2 = r.text;
    r = await mcp.call('read_page', { tabId: bigTab, max_chars: 2000000 });
    const bodyOf = t => t.split('\n').filter(l => /^\s*- /.test(l));
    const bigAll = bodyOf(r.text);
    check('read_page with a big max_chars returns the whole long outline', bigAll.length > 2000 && !/continue with offset/.test(r.text) && /Like 600/.test(r.text), bigAll.length + ' lines');
    const b12 = [...bodyOf(bigP1), ...bodyOf(bigP2)];
    check('read_page offset on a long page continues exactly where page 1 ended', b12.length > bodyOf(bigP1).length && bigAll.slice(0, b12.length).join('\n') === b12.join('\n'), bigP2.slice(-200));
    r = await mcp.call('read_page', { tabId: bigTab, offset: 1e9 });
    check('read_page offset past the end says so', /no lines after offset/.test(r.text), r.text.slice(-200));
    r = await mcp.call('find', { tabId: bigTab, query: 'like 599' });
    const likeRef = refOf(r.text, /button "Like 599"/);
    check('find on a long page filters in the page and finds the last cards', /^1 match/.test(r.text) && !!likeRef, r.text);
    r = await mcp.call('find', { tabId: bigTab, query: 'card 59' });
    check('find counts every match and lists 20', /^11 match\(es\)/.test(r.text) && /- text: Card 59 text/.test(r.text), r.text.slice(0, 200));
    r = await mcp.call('click', { tabId: bigTab, ref: likeRef });
    check('a ref from find on a long page works', !r.error && /Like 599/.test(r.text), r.text);
    if (bigTab) await mcp.call('tabs_close', { tabId: bigTab });

    // A page that never stops changing: actions do not wait the full maxMs for
    // a quiet DOM, and a dialog that shows up a moment later is still reported.
    r = await mcp.call('tabs_create', { url: base + 'chatty' });
    const chattyTab = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('read_page', { tabId: chattyTab });
    const chattyInput = refOf(r.text, /textbox "Chatty input"/), chattyBtn = refOf(r.text, /button "Chatty open"/);
    const timed = async (name, a) => { const t = Date.now(); const res = await mcp.call(name, a); return { ...res, ms: Date.now() - t }; };
    const tt = [];
    for (let i = 0; i < 3; i++) tt.push((await timed('type', { tabId: chattyTab, ref: chattyInput, text: 'a' })).ms);
    tt.sort((x, y) => x - y);
    check('type on a page that keeps changing does not wait the whole 300 ms', tt[1] < 250, tt.join(', ') + ' ms');
    r = await timed('click', { tabId: chattyTab, ref: chattyBtn });
    check('click on a changing page still reports a dialog that appears 60 ms later', /\+ dialog "Chatty dialog"/.test(r.text) && /button "Dialog OK"/.test(r.text) && r.ms < 380, r.ms + ' ms || ' + r.text);
    r = await mcp.call('read_console', { tabId: chattyTab, pattern: '^tick' });
    check('read_console on a chatty page', !r.error && /log\s+tick \d+/.test(r.text), r.text.slice(0, 200));
    if (chattyTab) await mcp.call('tabs_close', { tabId: chattyTab });

    // wait with a condition: returns as soon as it holds, with a ref.
    r = await mcp.call('tabs_create', { url: base + 'wait' });
    const waitTab = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('find', { tabId: waitTab, query: 'Start' });
    await mcp.call('click', { tabId: waitTab, ref: refOf(r.text, /button "Start"/) });
    r = await timed('wait', { tabId: waitTab, text: 'results READY' });
    const resRef = refOf(r.text, /Results ready/);
    check('wait text returns once the text shows, with a ref', !r.error && /^Waited \d+ ms: text "results READY" in <heading "Results ready"> \[ref_\d+\]/.test(r.text) && r.ms < 1500, r.ms + ' ms || ' + r.text);
    r = await mcp.call('wait', { tabId: waitTab, gone_text: 'Loading results', selector: 'button.act' });
    check('wait gone_text and selector together', !r.error && /"Loading results" is gone/.test(r.text) && /selector "button\.act": button "Open result" \[ref_\d+\]/.test(r.text), r.text);
    r = await mcp.call('read_page', { tabId: waitTab, ref_id: resRef });
    check('a ref from wait works', !r.error && /heading "Results ready" level=2/.test(r.text), r.text);
    r = await timed('wait', { tabId: waitTab, text: 'Hidden words', timeout: 1 });
    check('wait fails after its timeout and says what is missing; hidden text does not count', r.error && /Timed out after 1 s: text "Hidden words" not visible/.test(r.text) && r.ms >= 900 && r.ms < 3000, r.ms + ' ms || ' + r.text);
    r = await mcp.call('wait', { tabId: waitTab, selector: 'button[' });
    check('wait refuses an invalid selector at once', r.error && /not valid CSS/.test(r.text), r.text);
    r = await mcp.call('batch', { actions: [
      { name: 'click', input: { tabId: waitTab, ref: refOf((await mcp.call('find', { tabId: waitTab, query: 'Redirect later' })).text, /Redirect later/) } },
      { name: 'wait', input: { tabId: waitTab, url_contains: 'arrived=1', text: 'Second page' } },
    ] });
    check('batch click then wait for a later redirect and its text', !r.error && /URL http:\/\/127\.0\.0\.1:\d+\/page2\?arrived=1/.test(r.text) && /text "Second page"/.test(r.text), r.text);
    r = await timed('wait', { tabId: waitTab, seconds: 0.3 });
    check('wait with only seconds still sleeps', !r.error && /Waited 0\.3s/.test(r.text) && r.ms >= 280, r.text);
    if (waitTab) await mcp.call('tabs_close', { tabId: waitTab });

    // Input and click fixes from the real-site runs (see INPUT_PAGE).
    r = await mcp.call('tabs_create', { url: base + 'input' });
    const inTab = r.error ? null : JSON.parse(r.text).tabId;
    if (inTab) {
      const js = async code => (await mcp.call('javascript_exec', { tabId: inTab, code })).text.replace(/^"|"$/g, '');
      const refIn = async (query, re) => refOf((await mcp.call('find', { tabId: inTab, query })).text, re);

      // A field that commits only on "change": typed text reaches the model when the field loses focus.
      const cof = await refIn('Commit field', /textbox "Commit field"/);
      r = await mcp.call('type', { tabId: inTab, ref: cof, text: '26200', clear: true });
      check('type clear replaces the field text', !r.error && /replacing its text/.test(r.text) && (await js('document.getElementById("cof").value')) === '26200', r.text);
      const saveRef = await refIn('Save order', /button "Save order"/);
      r = await mcp.call('click', { tabId: inTab, ref: saveRef });
      check('a field edited by type gets its change event on blur (commit-on-change apps)', /saved:26200/.test(await js('document.getElementById("saved").textContent')), r.text);
      await mcp.call('type', { tabId: inTab, ref: cof, text: '5' });
      await mcp.call('key', { tabId: inTab, keys: 'Enter' });
      check('Enter in an edited input fires change', (await js('document.getElementById("cofout").textContent')) === 'model:262005');

      // PrimeNG-style number field: only keypress with which/keyCode inserts.
      const pnRef = await refIn('Price field', /textbox "Price field"/);
      r = await mcp.call('type', { tabId: inTab, ref: pnRef, text: '123.5' });
      check('type sends real keystrokes: a keypress-driven number field takes them', !r.error && (await js('document.getElementById("pnout").textContent')) === 'pn:123.5' && !/refused/.test(r.text), r.text);
      r = await mcp.call('key', { tabId: inTab, keys: '7' });
      check('key digits reach a keypress-driven field', (await js('document.getElementById("pnout").textContent')) === 'pn:123.57', r.text);

      // Disabled controls are reported, not silently "clicked".
      r = await mcp.call('click', { tabId: inTab, ref: await refIn('Disabled action', /button "Disabled action"/) });
      check('click on a disabled button says so', /is disabled/.test(r.text) && (await js('document.getElementById("dis").textContent')) === 'Disabled action', r.text);
      r = await mcp.call('click', { tabId: inTab, ref: await refIn('Soft disabled', /Soft disabled/) });
      check('click on an aria-disabled control says so', /is disabled/.test(r.text), r.text);

      // The clicked control's own change comes first in the report.
      r = await mcp.call('click', { tabId: inTab, ref: await refIn('836 Likes', /836 Likes/) });
      check('click reports the clicked button\'s own label change', /Page changes:\n~ button "837 Likes\. Liked" \[ref_\d+\] \(was: button "836 Likes\. Like"\)/.test(r.text), r.text);

      // A wrapper's label names its icon-only button.
      r = await mcp.call('find', { tabId: inTab, query: 'Previous Hour' });
      check('an icon-only button takes its wrapper\'s aria-label (PrimeNG p-button)', /button "Previous Hour" \[ref_\d+\]/.test(r.text), r.text);

      // Canvas pointer capture: the page's setPointerCapture no longer throws, and the up event arrives.
      const cvBox = JSON.parse(await js('const b = document.getElementById("cv").getBoundingClientRect(); JSON.stringify([Math.round(b.left + 50), Math.round(b.top + 40)])').catch(() => '[0,0]'));
      r = await mcp.call('click', { tabId: inTab, coordinate: cvBox });
      check('synthetic canvas click: setPointerCapture works and pointerup follows', !/Invalid pointer id|new error/.test(r.text) && (await js('document.getElementById("cvout").textContent')) === 'canvas:down captured=true up', r.text);

      // A panel that appears after the quiet period is still reported.
      r = await timed('click', { tabId: inTab, ref: await refIn('Open late panel', /button "Open late panel"/) });
      check('click reports a panel that appears 400 ms later', /\+ dialog "Late panel"/.test(r.text) && /button "Late OK"/.test(r.text) && r.ms < 2500, r.ms + ' ms || ' + r.text);

      // key repeat: presses are spaced (default 100 ms), so a throttled handler sees all of them.
      await mcp.call('click', { tabId: inTab, ref: await refIn('Key target', /textbox "Key target"/) });
      r = await mcp.call('key', { tabId: inTab, keys: 'ArrowRight', repeat: 8 });
      check('key repeat spaces the presses so a throttled app registers each', /x8 \(100 ms apart\)/.test(r.text) && (await js('document.getElementById("steps").textContent')) === 'steps:8', r.text);
      r = await mcp.call('key', { tabId: inTab, keys: 'alt+1' });
      check('alt+digit reaches the page\'s shortcut handler', (await js('document.getElementById("alt").textContent')) === 'alt:1' && !/not emulated/.test(r.text), r.text);

      // Targeting by name, in one batch with no find first; and batches up to 30 steps.
      r = await mcp.call('batch', { actions: [
        { name: 'type', input: { tabId: inTab, name: 'Commit field', text: '777', clear: true } },
        { name: 'click', input: { tabId: inTab, name: 'save order', role: 'button' } },
      ] });
      check('type and click by name in a batch (no refs)', !r.error && /saved:777/.test(await js('document.getElementById("saved").textContent')), r.text);
      r = await mcp.call('click', { tabId: inTab, name: 'Dup action' });
      check('click by an ambiguous name lists the matches and asks for nth', r.error && /2 visible control named "Dup action"/.test(r.text) && /Pass nth/.test(r.text), r.text);
      r = await mcp.call('click', { tabId: inTab, name: 'Dup action', nth: 2 });
      check('click by name with nth picks that one', !r.error && (await js('document.getElementById("dupout").textContent')) === 'dup:2', r.text);
      r = await mcp.call('click', { tabId: inTab, name: 'No such control here' });
      check('click by an unknown name explains', r.error && /No visible control named/.test(r.text), r.text);
      r = await mcp.call('batch', { actions: Array.from({ length: 25 }, () => ({ name: 'find', input: { tabId: inTab, query: 'Dup action' } })) });
      check('batch takes 25 steps (cap 30)', !r.error && /\[25\/25\] find/.test(r.text), r.text.slice(0, 200));

      // A single-page-app view switch is summarized, not listed element by element.
      r = await mcp.call('click', { tabId: inTab, ref: await refIn('Switch view', /button "Switch view"/) });
      check('a view switch is one summary line, not 20 "+" lines', /a new view loaded \(\d+\+ elements changed\)/.test(r.text) && !/View2 item 5/.test(r.text) && /Now at: .*\/input\/view2/.test(r.text), r.text);
      await mcp.call('tabs_close', { tabId: inTab });
    } else {
      check('open the input test page', false, r.text);
    }

    // 0.1.12 live findings (see HAIRY_PAGE).
    r = await mcp.call('tabs_create', { url: base + 'hairy' });
    const hTab = r.error ? null : JSON.parse(r.text).tabId;
    if (hTab) {
      const js = async code => (await mcp.call('javascript_exec', { tabId: hTab, code })).text.replace(/^"|"$/g, '');
      r = await mcp.call('click', { tabId: hTab, name: 'Next slide' });
      check('a click on a visible button does not scroll its overflow:hidden carousel (X photo viewer)', !r.error && (await js('String(document.getElementById("car").scrollLeft)')) === '0' && (await js('document.getElementById("carout").textContent')) === 'next', r.text);
      const all = (await mcp.call('read_page', { tabId: hTab })).text;
      check('no script source or hidden display:contents text in the outline (Reddit, CNN)', !/SML\.load|imageLoadError|Locked post/.test(all) && /Photo link/.test(all), all.slice(0, 600));
      r = await mcp.call('click', { tabId: hTab, name: 'Open palette' });
      check('a focus move made by the page fires its focus event in a background window (VS Code)', (await js('document.getElementById("paltrack").textContent')) === 'tracked:pal', r.text);
      await mcp.call('click', { tabId: hTab, name: 'Chart area' });
      r = await mcp.call('key', { tabId: hTab, keys: '1 5' });
      check('keys go to the element the keydown handler focused (TradingView interval box)', (await js('document.getElementById("intv").value')) === '15', r.text + ' || ' + await js('document.getElementById("intv").value'));
      r = await mcp.call('find', { tabId: hTab, query: 'View session summary' });
      check('real buttons inside a role=button header are listed (fxreplay session card)', /button "View session summary" \[ref_\d+\]/.test(r.text), r.text);
      r = await mcp.call('click', { tabId: hTab, name: 'Stop loss', role: 'switch' });
      check('a switch named by its sibling label is found and its new state reported', !r.error && /switch "Stop loss" .*checked/.test(r.text) && (await js('document.querySelector("[role=switch]").getAttribute("aria-checked")')) === 'true', r.text);
      r = await mcp.call('find', { tabId: hTab, query: 'Explorer' });
      check('a tab takes its child link\'s aria-label as name (VS Code activity bar)', /tab "Explorer \(Ctrl\+Shift\+E\)"/.test(r.text), r.text);
      r = await mcp.call('wait', { tabId: hTab, selector: '.view-lines', timeout: 3 });
      check('wait selector finds an on-screen aria-hidden element (Monaco)', !r.error, r.text);
      r = await mcp.call('read_page', { tabId: hTab, filter: 'interactive' });
      check('empty clickable boxes are left out of the interactive list (Reddit)', !/^\s*- generic \[ref_\d+\]$/m.test(r.text) && /button "View session summary"/.test(r.text), r.text);
      const mapBox = JSON.parse(await js('const b = document.getElementById("map").getBoundingClientRect(); JSON.stringify([Math.round(b.left + 50), Math.round(b.top + 30)])'));
      r = await mcp.call('scroll', { tabId: hTab, coordinate: mapBox, direction: 'up', amount: 1 });
      check('scroll at a point sends a wheel the page can handle (map zoom)', /the page handled it/.test(r.text) && (await js('document.getElementById("zoom").textContent')) === 'zoom:11', r.text);
      const knobBox = JSON.parse(await js('const b = document.getElementById("knob").getBoundingClientRect(); JSON.stringify([Math.round(b.left + 10), Math.round(b.top + 10)])'));
      r = await mcp.call('drag', { tabId: hTab, coordinate: knobBox, to: [knobBox[0] + 200, knobBox[1]], steps: 8 });
      const vol = Number(await js('document.getElementById("knob").getAttribute("aria-valuenow")'));
      check('drag moves a pointer-captured slider', !r.error && vol >= 65 && vol <= 75 && /Dragged/.test(r.text), vol + ' || ' + r.text);
      r = await mcp.call('drag', { tabId: hTab, name: 'Drag card', to_ref: refOf((await mcp.call('find', { tabId: hTab, query: 'Drop bin' })).text, /Drop bin/) });
      check('drag does HTML drag-and-drop with a DataTransfer', !r.error && /HTML drag-and-drop/.test(r.text) && (await js('document.getElementById("dndout").textContent')) === 'dnd:card-1', r.text);
      // 0.1.14 live findings.
      r = await mcp.call('find', { tabId: hTab, query: 'Slotted button' });
      check('content slotted through display:contents wrappers and shadow roots is listed (Reddit, 0.1.13 regression)', /button "Slotted button" \[ref_\d+\]/.test(r.text), r.text);
      const rngBox = JSON.parse(await js('const b = document.getElementById("rng").getBoundingClientRect(); JSON.stringify([Math.round(b.left), Math.round(b.top + b.height / 2), Math.round(b.width)])'));
      r = await mcp.call('click', { tabId: hTab, coordinate: [rngBox[0] + Math.round(rngBox[2] * 0.1), rngBox[1]] });
      const v1 = Number(await js('document.getElementById("rng").value'));
      check('a click on a native range sets it from the pointer position', v1 >= 5 && v1 <= 15 && (await js('document.getElementById("rngout").textContent')) === 'rng:' + v1, v1 + ' || ' + r.text);
      r = await mcp.call('key', { tabId: hTab, keys: 'ArrowRight ArrowRight' });
      const v2 = Number(await js('document.getElementById("rng").value'));
      check('arrow keys step a native range', v2 === v1 + 2, v2 + ' || ' + r.text);
      r = await mcp.call('drag', { tabId: hTab, coordinate: [rngBox[0] + Math.round(rngBox[2] * v2 / 100), rngBox[1]], to: [rngBox[0] + Math.round(rngBox[2] * 0.9), rngBox[1]] });
      const v3 = Number(await js('document.getElementById("rng").value'));
      check('drag moves a native range', v3 >= 85 && v3 <= 95 && (await js('document.getElementById("rngout").textContent')) === 'rng:' + v3, v3 + ' || ' + r.text);
      // Firefox draws a vertical writing-mode range with its minimum at the top, an orient=vertical one at the bottom.
      for (const [id, want] of [['vrng', 8], ['orng', 2]]) {
        const vb = JSON.parse(await js(`const b = document.getElementById("${id}").getBoundingClientRect(); JSON.stringify([Math.round(b.left + b.width / 2), Math.round(b.top), Math.round(b.height)])`));
        r = await mcp.call('click', { tabId: hTab, coordinate: [vb[0], vb[1] + Math.round(vb[2] * 0.8)] });
        const vv = Number(await js(`document.getElementById("${id}").value`));
        check(`a click 80% down a vertical range (${id === 'vrng' ? 'writing-mode, min at the top' : 'orient, min at the bottom'}) sets ${want}`, vv === want, vv + ' || ' + r.text);
      }
      await mcp.call('click', { tabId: hTab, name: 'Async chart' });
      r = await mcp.call('key', { tabId: hTab, keys: '1 5' });
      check('the combos of one key call give the page time to react (TradingView box opens 6 ms after keydown)', (await js('document.getElementById("intv2").value')) === '15', r.text + ' || ' + await js('document.getElementById("intv2").value'));
      await mcp.call('tabs_close', { tabId: hTab });
    } else {
      check('open the hairy test page', false, r.text);
    }
    r = await mcp.call('tabs_create', { url: base + 'zerobody' });
    const zCreate = r.text;
    const zTab = r.error ? null : JSON.parse(r.text).tabId;
    if (zTab) {
      r = await mcp.call('read_page', { tabId: zTab, viewport_only: true });
      check('viewport_only lists content when html and body are 0 px tall (YouTube)', /button "Zero body button"/.test(r.text), zCreate + ' || ' + r.text);
      await mcp.call('tabs_close', { tabId: zTab });
    }

    // download and request_user (see DL_PAGE).
    r = await mcp.call('tabs_create', { url: base + 'dl/page' });
    const dTab = r.error ? null : JSON.parse(r.text).tabId;
    if (dTab) {
      const dlDir = path.join(os.tmpdir(), `fcb-dl-${process.pid}`);
      fs.rmSync(dlDir, { recursive: true, force: true });
      r = await mcp.call('download', { tabId: dTab, name: 'Monthly report', save_to: dlDir });
      const rep = path.join(dlDir, 'report-2026-01.csv');
      check('download a signed-in file by name: the session cookie is sent, the server\'s file name kept',
        !r.error && fs.existsSync(rep) && fs.readFileSync(rep, 'utf8').includes('2026-01-02,213.75') && r.text.includes(rep), r.text);
      let motw = '';
      try { motw = fs.readFileSync(rep + ':Zone.Identifier', 'utf8'); } catch (e) { /* none */ }
      check('a downloaded file carries the Mark of the Web (internet zone, like a browser download)', /ZoneId=3/.test(motw) && /HostUrl=http:\/\/127\.0\.0\.1/.test(motw), JSON.stringify(motw));
      r = await mcp.call('download', { tabId: dTab, url: '/dl/report.csv', save_to: dlDir });
      check('download never overwrites', !r.error && fs.existsSync(path.join(dlDir, 'report-2026-01 (2).csv')), r.text);
      r = await mcp.call('download', { tabId: dTab, ref: refOf((await mcp.call('find', { tabId: dTab, query: 'Chart photo' })).text, /img "Chart photo"/), save_to: dlDir });
      check('download of an image takes the largest srcset candidate', !r.error && dlHits.includes('/dl/img-large.png') && fs.existsSync(path.join(dlDir, 'img-large.png')), r.text + ' || ' + dlHits.join(','));
      r = await mcp.call('download', { tabId: dTab, name: 'Get installer', save_to: dlDir });
      check('download refuses programs', r.error && /program or script/.test(r.text) && !fs.existsSync(path.join(dlDir, 'setup.exe')), r.text);
      r = await mcp.call('download', { tabId: dTab, url: '/dl/setup.exe', filename: 'notes.txt', save_to: dlDir });
      check('download refuses a program even under a harmless file name (checked before fetching)', r.error && /"setup\.exe" is a program/.test(r.text) && !fs.existsSync(path.join(dlDir, 'notes.txt')), r.text);
      r = await mcp.call('download', { tabId: dTab, url: '/dl/tool.bin', save_to: dlDir });
      check('download refuses a program by its first bytes (MZ)', r.error && /Windows program/.test(r.text), r.text);
      r = await mcp.call('download', { tabId: dTab, ref: refOf((await mcp.call('find', { tabId: dTab, query: 'Wrapped photo' })).text, /link/), save_to: dlDir });
      check('download of a link that only wraps a photo saves the photo, not the page', !r.error && /img-small\.png/.test(r.text) && !/\.html/.test(r.text), r.text);
      r = await mcp.call('form_input', { tabId: dTab, name: '', value: 'x' });
      check('an empty name says so', r.error && /name is empty/.test(r.text), r.text);

      // Downloads the page starts: taken from Firefox (no Save-As dialog, no panel) and saved by the bridge.
      const ffBefore = fs.readdirSync(ffDownloads).length;
      const ckBefore = dlCookies.length;
      r = await mcp.call('click', { tabId: dTab, name: 'Export CSV' });
      const exp = path.join(SERVER_DOWNLOADS, 'export.csv');
      check('an <a download> click is saved by the bridge, not by Firefox\'s download manager',
        /Download: the page's file saved to .*export\.csv/.test(r.text) && fs.existsSync(exp) && fs.readFileSync(exp, 'utf8') === 'a,b\n1,2\n' && fs.readdirSync(ffDownloads).length === ffBefore, r.text);
      // 0.1.43 live check: the click's own reply had the file, then wait_for
      // {download} waited its whole timeout for a second one and errored.
      {
        const t0 = Date.now();
        r = await mcp.call('click', { tabId: dTab, name: 'Export CSV', wait_for: { download: true, timeout: 8 } });
        check('click {wait_for: {download: true}} on a link the click itself saved returns at once, not an error',
          !r.error && /Download: the page's file saved to .*export \(2\)\.csv/.test(r.text) && !/wait_for failed/.test(r.text) && Date.now() - t0 < 5000, `${Date.now() - t0} ms: ` + r.text);
        try { fs.unlinkSync(path.join(SERVER_DOWNLOADS, 'export (2).csv')); } catch (e) { /* not there */ }
      }
      r = await mcp.call('click', { tabId: dTab, name: 'Export blob' });
      const bexp = path.join(SERVER_DOWNLOADS, 'blob-export.csv');
      let bmotw = '';
      try { bmotw = fs.readFileSync(bexp + ':Zone.Identifier', 'utf8'); } catch (e) { /* none */ }
      check('a blob the page builds and clicks (URL revoked at once) is saved, with the Mark of the Web',
        /Download: the page's file saved to .*blob-export\.csv/.test(r.text) && fs.existsSync(bexp) && fs.readFileSync(bexp, 'utf8') === 'x,y\n3,4\n' && /ZoneId=3/.test(bmotw), r.text);
      // An Export button that builds its file from a slow fetch (Our World in
      // Data): disabled meanwhile; the click waits for the file.
      r = await timed('click', { tabId: dTab, name: 'Slow export' });
      check('a click whose button stays busy while the page builds the file waits for it and saves it',
        /Download: the page's file saved to .*slow-export\.csv/.test(r.text) && fs.existsSync(path.join(SERVER_DOWNLOADS, 'slow-export.csv')) && r.ms < 4000, r.ms + ' ms || ' + r.text);
      r = await timed('click', { tabId: dTab, name: 'Add once' });
      check('a button a click leaves disabled for good (no network) costs at most ~1 s more', !/Download:/.test(r.text) && r.ms < 2200, r.ms + ' ms || ' + r.text);
      r = await mcp.call('click', { tabId: dTab, name: 'Late export' });
      const lateNow = /late-export/.test(r.text);
      await new Promise(res => setTimeout(res, 2000));
      r = await mcp.call('find', { tabId: dTab, query: 'Late export' });
      check('a file the page makes after the reply is saved by the next command on that tab',
        !lateNow && /finished a download after an earlier action/.test(r.text) && /late-export\.csv/.test(r.text) && fs.existsSync(path.join(SERVER_DOWNLOADS, 'late-export.csv')), r.text);
      // 2026-12-07 security review: a download link the page points at another
      // site is fetched as the page could (its own cookie rules), never with
      // the add-on's cookies for that site; its own site's links keep theirs.
      const expHit = dlCookies.slice(ckBefore).find(h => h.url.startsWith('/dl/export.csv') && !/plain|self/.test(h.url));
      check('a page\'s own-site download link is fetched with the page\'s cookies', !!expHit && /sess=ok/.test(expHit.cookie), JSON.stringify(expHit));
      r = await mcp.call('tabs_create', { url: `http://ro.localhost:${PAGE_PORT}/dl/page` });
      if (!r.error) await mcp.call('tabs_close', { tabId: JSON.parse(r.text).tabId });
      r = await mcp.call('click', { tabId: dTab, name: 'Cross-site export' });
      await sleep(500);
      const xs = dlCookies.filter(h => h.url.startsWith('/dl/xsite'));
      check('a page\'s download link to another site gets none of that site\'s cookies (SameSite=Strict included)',
        xs.length > 0 && xs.every(h => !/sess=ok|strict=ok/.test(h.cookie)) && !fs.existsSync(path.join(SERVER_DOWNLOADS, 'xsite.csv')), JSON.stringify(xs) + ' || ' + r.text);
      // A same-origin link that redirects to a sibling host of the same site
      // keeps the login (0.1.41 live check: GitHub's archive zip got 404).
      r = await mcp.call('tabs_create', { url: `http://site.localhost:${PAGE_PORT}/dl/page` });
      const sibTab = r.error ? null : JSON.parse(r.text).tabId;
      if (sibTab) {
        r = await mcp.call('click', { tabId: sibTab, name: 'Sibling export' });
        const sibFile = path.join(SERVER_DOWNLOADS, 'sib.csv');
        check('a same-site download link that redirects to a sibling host keeps the login',
          fs.existsSync(sibFile) && fs.readFileSync(sibFile, 'utf8') === 'sib,1\n', r.text);
        await mcp.call('tabs_close', { tabId: sibTab });
      } else check('a same-site download link that redirects to a sibling host keeps the login', false, r.text);
      // ---- 2026-12-07 security review, run-2: every hop of a page's link is checked.
      {
        const saved = n => fs.existsSync(path.join(SERVER_DOWNLOADS, n));
        const hitsOf = from => dlCookies.filter(h => h.url.startsWith('/dl/r2secret?from=' + from));
        r = await mcp.call('tabs_create', { url: base + 'dl/r2page' });
        const r2Tab = r.error ? null : JSON.parse(r.text).tabId;
        if (r2Tab) {
          for (const [to, label] of [['ro', 'read-only'], ['other', 'other site']]) {
            r = await mcp.call('click', { tabId: r2Tab, name: 'Redirect to ' + label });
            await sleep(500);
            check(`a same-host link that redirects to a local ${label} host is not followed with the login, and nothing is saved`,
              hitsOf(to).every(h => !/sess=ok|strict=ok/.test(h.cookie)) && !saved(`r2-${to}.csv`), JSON.stringify(hitsOf(to)) + ' || ' + r.text.slice(-300));
          }
          await mcp.call('tabs_close', { tabId: r2Tab });
        }
        r = await mcp.call('tabs_create', { url: `http://site.localhost:${PAGE_PORT}/dl/r2page` });
        const siteTab = r.error ? null : JSON.parse(r.text).tabId;
        if (siteTab) {
          r = await mcp.call('click', { tabId: siteTab, name: 'Redirect to read-only child' });
          await sleep(500);
          const ch = hitsOf('rochild');
          check('a redirect to a read-only subdomain gets no cookies', ch.length > 0 && ch.every(h => !/sib=ok|sess=ok/.test(h.cookie)), JSON.stringify(ch) + ' || ' + r.text.slice(-200));
          const before = internalHits.length;
          r = await mcp.call('click', { tabId: siteTab, name: 'Internal export' });
          await sleep(500);
          check('a page\'s link to a local service on another host is not read past CORS', !saved('r2-internal.txt') && !internalHits.slice(before).some(h => !h.origin),
            JSON.stringify(internalHits.slice(before)) + ' || ' + r.text.slice(-200));
          await mcp.call('tabs_close', { tabId: siteTab });
        }
        r = await mcp.call('tabs_create', { url: `http://tenant.site.localhost:${PAGE_PORT}/dl/r2page` });
        const tenTab = r.error ? null : JSON.parse(r.text).tabId;
        if (tenTab) {
          r = await mcp.call('click', { tabId: tenTab, name: 'Parent export' });
          await sleep(500);
          check('a subdomain page\'s link to its parent host is not fetched with the add-on\'s cookies', !saved('r2-parent.csv'), JSON.stringify(hitsOf('parent')) + ' || ' + r.text.slice(-200));
          await mcp.call('tabs_close', { tabId: tenTab });
        }
        // A wait with a condition needs no approval, so it does not open the file window.
        r = await mcp.call('tabs_create', { url: base + 'dl/r2drop' });
        const wTab = r.error ? null : JSON.parse(r.text).tabId;
        if (wTab) {
          await sleep(4600);
          await mcp.call('wait', { tabId: wTab, text: 'R2 article', timeout: 1 });
          await sleep(2000);
          r = await mcp.call('read_page', { tabId: wTab });
          check('a wait with a condition does not let a page save a file it makes later', /r2-dropped\.txt: dropped, not saved/.test(r.text) && !saved('r2-dropped.txt'), r.text.slice(-300));
          await mcp.call('tabs_close', { tabId: wTab });
        }
        // A tab the user opens in another window while Claude's click runs stays theirs.
        r = await mcp.call('tabs_create', { url: base + 'dl/r2page' });
        const pTab2 = r.error ? null : JSON.parse(r.text).tabId;
        if (pTab2) {
          const clickP = mcp.call('click', { tabId: pTab2, name: 'Pop' });
          await sleep(150);
          const ctx = await session.send('browsingContext.create', { type: 'window' });
          const cid = ctx.result && ctx.result.context;
          if (cid) await session.send('browsingContext.navigate', { context: cid, url: base + 'dl/r2user', wait: 'complete' });
          const c = await clickP;
          await sleep(300);
          const l = await mcp.call('tabs_list');
          const userLine = l.text.split('\n').find(x => /r2user/.test(x)) || '';
          check('a tab the user opens elsewhere during Claude\'s click is not taken as Claude\'s', !!userLine && !/claude/i.test(userLine), userLine + ' || ' + c.text.slice(-200));
          check('the click\'s own popup is still Claude\'s', /R2 popup|r2pop/.test(l.text.split('\n').filter(x => /claude/i.test(x)).join('\n')), l.text.slice(0, 600));
          if (cid) await session.send('browsingContext.close', { context: cid });
          // Rich text, an upload and a URL with user:pass@ stay out of the activity log.
          const fr = await mcp.call('find', { tabId: pTab2, query: 'R2 editor' });
          const eref = (fr.text.match(/\[(ref_\d+)\]/) || [])[1];
          await mcp.call('type', { tabId: pTab2, ref: eref, text: 'plain', html: '<p>R2-SECRET-HTML</p>' });
          const up = path.join(SERVER_DOWNLOADS, 'r2-upload.csv');
          fs.writeFileSync(up, 'R2-SECRET-FILE,row1\n');
          const fu = await mcp.call('find', { tabId: pTab2, query: 'R2 attachments' });
          const uref = (fu.text.match(/\[(ref_\d+)\]/) || [])[1];
          await mcp.call('file_upload', { tabId: pTab2, ref: uref, paths: [up] });
          await mcp.call('navigate', { tabId: pTab2, url: `http://e2euser:R2-SECRET-PASS@127.0.0.1:${PAGE_PORT}/dl/r2user` });
          await sleep(500);
          const log = fs.readFileSync(ACTIVITY_LOG, 'utf8');
          check('the activity log keeps rich text, uploaded bytes and URL passwords out',
            !log.includes('R2-SECRET-HTML') && !log.includes(Buffer.from('R2-SECRET-FILE').toString('base64').slice(0, 16)) && !log.includes('R2-SECRET-PASS') && /"htmlLen":\d+/.test(log),
            log.split('\n').filter(x => /r2user|htmlLen|upload_chunk/.test(x)).slice(-4).join(' | ').slice(0, 600));
          await mcp.call('tabs_close', { tabId: pTab2 });
        }
      }
      // Scripts, Office macro files, help files: refused like programs.
      r = await mcp.call('click', { tabId: dTab, name: 'Script files' });
      const scr = ['t.py', 't.chm', 't.xlsm', 't.xll', 't.mht'].filter(n => fs.existsSync(path.join(SERVER_DOWNLOADS, n)));
      check('script, macro and help files the page hands over are refused', scr.length === 0 && /t\.py was refused/.test(r.text), scr.join(',') + ' || ' + r.text);
      // A page Claude only reads gets no file saved: reads do not open the file window.
      r = await mcp.call('tabs_create', { url: base + 'dropper' });
      const drTab = r.error ? null : JSON.parse(r.text).tabId;
      if (drTab) {
        await sleep(2500);
        await mcp.call('read_page', { tabId: drTab });
        await sleep(2000);
        await mcp.call('get_page_text', { tabId: drTab });
        await sleep(2500);
        r = await mcp.call('read_page', { tabId: drTab });
        check('a file a page makes while Claude only reads it is dropped', /handed over dropped\.txt: dropped, not saved/.test(r.text) && !fs.existsSync(path.join(SERVER_DOWNLOADS, 'dropped.txt')), r.text.slice(-300));
        await mcp.call('tabs_close', { tabId: drTab });
      }
      // ---- 0.1.26: fixes and features from the 2026-12-04 usage review.
      {
        r = await mcp.call('tabs_create', { url: base + 'review', wait_for: { text: 'Shadow heading', timeout: 4 } });
        const rTab = (() => { try { return JSON.parse(r.text.split('\nThen:')[0]).tabId; } catch (e) { return null; } })();
        check('wait_for {text} finds text inside a closed shadow root', !r.error && rTab && /Then: Waited \d+ ms: text "Shadow heading" in <heading/.test(r.text), r.text);
        r = await mcp.call('wait', { tabId: rTab, selector: 'table.shtable', timeout: 2 });
        check('wait {selector} matches inside a shadow root', !r.error && /selector "table\.shtable"/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: rTab, name: 'Shadow button', wait_for: { text: 'Shadow result ready', timeout: 4 } });
        check('wait_for sees text added inside a shadow root later', !r.error && /Then: Waited \d+ ms/.test(r.text), r.text);
        r = await mcp.call('get_page_text', { tabId: rTab });
        check('get_page_text includes the text of a shadow root', !r.error && /Shadow paragraph text/.test(r.text) && /Review page/.test(r.text) && !/color:teal/.test(r.text), r.text);
        r = await mcp.call('get_page_text', { tabId: rTab, format: 'markdown' });
        check('get_page_text {format: markdown}: headings and shadow root text', !r.error && /^Format: markdown$/m.test(r.text) && /^#{1,6} Shadow heading/m.test(r.text) && /Shadow paragraph text/.test(r.text) && !/color:teal/.test(r.text), r.text);
        r = await mcp.call('get_page_text', { tabId: rTab, selector: 'table.shtable' });
        check('get_page_text {selector} matches inside a shadow root', !r.error && /Shadow cell/.test(r.text), r.text);
        r = await mcp.call('read_page', { tabId: rTab, query: 'Shadow cell' });
        check('read_page {query} finds text inside a shadow root', !r.error && /Shadow cell/.test(r.text), r.text);

        // A file the page builds after the click's reply.
        r = await mcp.call('batch', { actions: [{ name: 'click', input: { tabId: rTab, name: 'Late export A' } }, { name: 'wait', input: { tabId: rTab, seconds: 2 } }] });
        check('a fixed wait reports the file the page finished meanwhile',
          !r.error && /\[2\/2\] wait: Waited 2s[\s\S]*Download: the page's file saved to .*wait-export\.csv/.test(r.text) && fs.existsSync(path.join(SERVER_DOWNLOADS, 'wait-export.csv')), r.text);
        let t0r = Date.now();
        r = await mcp.call('click', { tabId: rTab, name: 'Late export B', wait_for: { download: true, timeout: 8 } });
        check('click {wait_for: {download: true}} waits for the file and names it',
          !r.error && /Then: Waited \d+ ms[\s\S]*Download: the page's file saved to .*cond-export\.csv/.test(r.text) && fs.existsSync(path.join(SERVER_DOWNLOADS, 'cond-export.csv')) && Date.now() - t0r < 5000, `${Date.now() - t0r} ms: ` + r.text);
        check('click {wait_for: {download: true}} that got its file has no "No visible change … retry" line', !/No visible change/.test(r.text), r.text);
        r = await mcp.call('wait', { tabId: rTab, download: true, timeout: 1 });
        check('wait {download} without a file times out saying so', r.error && /the page handed over no file/.test(r.text), r.text);

        // Parameter slips.
        t0r = Date.now();
        r = await mcp.call('click', { tabId: rTab, selector: '.icon-only', wait_for: { seconds: 1 } });
        const st1 = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("status").textContent' });
        check('click {selector} clicks the element; wait_for {seconds} is a fixed wait',
          !r.error && /Clicked/.test(r.text) && /Waited 1s/.test(r.text) && /fixed wait/.test(r.text) && Date.now() - t0r >= 1000 && /icon clicked/.test(st1.text), r.text + ' | ' + st1.text);
        r = await mcp.call('click', { tabId: rTab, selector: 'button', nth: 2 });
        const st2 = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("status").textContent' });
        check('click {selector, nth} picks that match', !r.error && /message sent/.test(st2.text), r.text + ' | ' + st2.text);
        r = await mcp.call('click', { tabId: rTab, selector: '.nothing-here' });
        check('click {selector} with no match says so', r.error && /No visible element matches/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: rTab, name: 'Enviar mensagem', wait_for: { timeout: 2 } });
        check('wait_for with only a timeout explains what to do', r.error && /wait_for needs a condition/.test(r.text) && /timeout alone waits for nothing/.test(r.text), r.text);

        // nth among partial name matches names the others.
        r = await mcp.call('click', { tabId: rTab, name: 'Enviar', role: 'button', nth: 1 });
        check('nth on a partial name match lists the other candidates', !r.error && /nth 1 of 2 controls whose name contains "Enviar"/.test(r.text) && /Enviar \(ctrl \+ enter\)/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: rTab, name: 'Enviar mensagem' });
        check('an exact name match adds no note', !r.error && !/whose name contains/.test(r.text), r.text);

        // Paste into editors.
        r = await mcp.call('type', { tabId: rTab, name: 'Rich editor', text: 'Hi Ana\nSecond line', html: '<p>Hi <strong>Ana</strong></p><ul><li>one</li><li>two</li></ul>' });
        let ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'const e = document.getElementById("rich"); [e.querySelectorAll("strong").length, e.querySelectorAll("li").length, e.dataset.plain].join("|")' });
        check('type {html}: a rich editor gets the paste with its HTML and plain text', !r.error && /Pasted 18 chars into .*the page took the paste/.test(r.text) && /1\|2\|Hi Ana\nSecond line/.test(ed.text), r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Plain editor', text: 'Bold here', html: '<p><b>Bold</b> here</p>' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'const e = document.getElementById("plainedit"); e.querySelectorAll("b, strong").length + "|" + e.textContent.trim()' });
        check('type {html} in a plain contenteditable inserts the HTML', !r.error && /inserted as HTML/.test(r.text) && /1\|Bold here/.test(ed.text), r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Notes area', text: 'line one\nline two', paste: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("ta").value' });
        check('type {paste} in a textarea inserts the text with its line break', !r.error && /Pasted 17 chars/.test(r.text) && /line one\nline two/.test(ed.text), r.text + ' | ' + ed.text);

        // Scroll-and-collect over a virtualized list.
        r = await timed('get_page_text', { tabId: rTab, selector: '[role=listitem]', scroll_pages: 12 });
        const rows = (r.text.match(/Row number \d+ of the list/g) || []);
        check('get_page_text {scroll_pages}: every row of a virtualized list, once each',
          !r.error && /Collected 60 item\(s\)/.test(r.text) && rows.length === 60 && new Set(rows).size === 60 && /reached the end/.test(r.text) && r.ms < 20000, `${r.ms} ms, ${rows.length} rows: ` + r.text.slice(0, 400));
        r = await mcp.call('get_page_text', { tabId: rTab, selector: 'tr.mail', scroll_pages: 3 });
        check('get_page_text {scroll_pages}: rows with the same text are all kept',
          !r.error && /Collected 5 item\(s\)/.test(r.text) && (r.text.match(/Payout sent/g) || []).length === 3 && /2 row\(s\) with the same text/.test(r.text), r.text.slice(0, 500));
        // javascript_exec {save_to}: the value goes to a file, not into the reply.
        {
          const rd = f => fs.readFileSync(path.join(SERVER_DOWNLOADS, f), 'utf8');
          r = await mcp.call('javascript_exec', { tabId: rTab, code: 'Array.from({ length: 20000 }, (_, i) => [i, "row " + i, i * 1.5])', save_to: 'js-rows' });
          let ok = !r.error && /Saved \d+ KB \(JSON array of 20000 item\(s\)\) to .*js-rows\.json/.test(r.text) && r.text.length < 700;
          let back = ok ? JSON.parse(rd('js-rows.json')) : [];
          check('javascript_exec {save_to}: a big value is written as JSON, the reply stays small', ok && back.length === 20000 && back[19999][1] === 'row 19999', r.text.slice(0, 400));
          r = await mcp.call('javascript_exec', { tabId: rTab, code: 'await new Promise(z => setTimeout(z, 50)); return "a,b\\n1,2\\n";', save_to: 'js-rows.csv' });
          check('javascript_exec {save_to}: a string is written as it is', !r.error && /text, 3 line\(s\)/.test(r.text) && rd('js-rows.csv') === 'a,b\n1,2\n', r.text);
          r = await mcp.call('javascript_exec', { tabId: rTab, code: '({ again: true })', save_to: 'js-rows.json' });
          check('javascript_exec {save_to} never overwrites', !r.error && /js-rows \(2\)\.json/.test(r.text) && JSON.parse(rd('js-rows.json')).length === 20000, r.text);
          await mcp.call('javascript_exec', { tabId: rTab, code: '({ part: 1, text: "two\\nlines" })', save_to: 'js-parts', append: true });
          r = await mcp.call('javascript_exec', { tabId: rTab, code: '[2, 3]', save_to: 'js-parts', append: true });
          const parts = fs.existsSync(path.join(SERVER_DOWNLOADS, 'js-parts.jsonl')) ? rd('js-parts.jsonl').trim().split('\n').map(l => JSON.parse(l)) : [];
          check('javascript_exec {save_to, append}: one JSON line per call', !r.error && /now 2 line\(s\)/.test(r.text) && parts.length === 2 && parts[0].text === 'two\nlines' && parts[1][1] === 3, r.text);
          r = await mcp.call('javascript_exec', { tabId: rTab, code: 'void 0', save_to: 'js-nothing' });
          check('javascript_exec {save_to} with nothing returned is an error, no file', r.error && /returned nothing to save/.test(r.text) && !fs.readdirSync(SERVER_DOWNLOADS).some(f => /js-nothing/.test(f)), r.text);
          r = await mcp.call('javascript_exec', { tabId: rTab, code: '1', save_to: '..\\\\up.json' });
          check('javascript_exec {save_to} refuses a relative path with folders', r.error && /plain file name/.test(r.text), r.text);
        }
        // clear + paste in an editor that keeps its own document.
        await mcp.call('type', { tabId: rTab, name: 'Model editor', text: 'first', paste: true });
        r = await mcp.call('type', { tabId: rTab, name: 'Model editor', text: 'second', paste: true, clear: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("modeled").textContent' });
        check('type {clear, paste}: the old text is gone before the paste', !r.error && /replacing its text/.test(r.text) && ed.text.trim() === 'second', r.text + ' | ' + ed.text);
        // clear + paste where the editor's own selection follows late (Quill, CKEditor 5: the first call did not clear).
        await mcp.call('type', { tabId: rTab, name: 'Lazy editor', text: 'old words here', paste: true });
        await mcp.call('click', { tabId: rTab, name: 'Notes area' }); // focus elsewhere, as after a page load
        r = await mcp.call('type', { tabId: rTab, name: 'Lazy editor', text: 'new words', paste: true, clear: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("lazy").textContent' });
        check('type {clear, paste}: an editor whose selection follows late is cleared on the first call', !r.error && /replacing its text/.test(r.text) && ed.text.trim() === 'new words', r.text + ' | ' + ed.text);
        // 0.1.35 live check (Chatwoot's note box): the paste was taken as plain text, bold and list gone, and the reply did not say so.
        r = await mcp.call('type', { tabId: rTab, name: 'Lazy editor', clear: true, text: 'Hi Ana\n- one', html: '<p>Hi <strong>Ana</strong></p><ul><li>one</li></ul>' });
        check('a paste that loses its markup says which formatting the editor left out', !r.error && /kept no bold, lists/.test(r.text), r.text);
        // An editor that takes a paste only as a beforeinput event (Slate).
        r = await mcp.call('type', { tabId: rTab, name: 'Slate editor', text: 'into slate', html: '<p><b>into</b> slate</p>' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'const e = document.getElementById("slatey"); e.textContent + "|" + e.querySelectorAll("b, p").length' });
        check('type {html}: an editor that takes pastes as beforeinput gets it there, no HTML forced in', !r.error && /paste input event/.test(r.text) && ed.text.trim() === 'into slate|0', r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Stubborn editor', text: 'nope', html: '<p><b>nope</b></p>' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'JSON.stringify(document.getElementById("stubborn").innerHTML)' });
        check('type {html}: an editor that ignores the paste gives an error, and nothing is forced into it', r.error && /did not change/.test(r.text) && /^""$/.test(ed.text.trim()), r.text + ' | ' + ed.text);
        // A selector that also matches a disabled field: the usable one is taken, and a disabled one refuses typing.
        r = await mcp.call('type', { tabId: rTab, selector: 'textarea.memo', text: 'usable', clear: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("offta").value + "|" + document.getElementById("ta").value' });
        check('type {selector}: a disabled match is passed over for the usable one', !r.error && /Notes area/.test(r.text) && /after 1 disabled/.test(r.text) && ed.text.trim() === '|usable', r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, selector: 'textarea.memo', nth: 1, text: 'no' });
        check('type into a disabled field is refused', r.error && /is disabled/.test(r.text), r.text);
        // The FIRST edit after a load: no caret in the editor yet, so "select all" used to take the whole page (Quill, live).
        for (const [what, input, want] of [
          ['clear + paste', { text: 'fresh words', paste: true, clear: true }, 'fresh words'],
          ['clear + html', { text: 'fresh html', html: '<p><b>fresh</b> html</p>', clear: true }, 'fresh html'],
          ['clear + typing', { text: 'typed words', clear: true }, 'typed words'],
          ['clear alone', { text: '', clear: true }, ''],
        ]) {
          await mcp.call('navigate', { tabId: rTab, url: base + 'review?first=' + encodeURIComponent(what) });
          const tf = Date.now();
          r = await mcp.call('type', { tabId: rTab, name: 'Prefilled editor', ...input });
          const ms = Date.now() - tf;
          ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("prefilled").textContent.trim() + "|" + document.querySelectorAll("h1, button").length' });
          check(`first edit after a load, ${what}: only the editor is cleared, quickly`, !r.error && /replacing its text/.test(r.text) && !/STILL there/.test(r.text) && ed.text.split('|')[0] === want && Number(ed.text.split('|')[1]) > 3 && ms < 1500, `${ms} ms: ${r.text} | ${ed.text}`);
        }
        // An app whose loading screen is up with no request in flight (Gmail): the reply waits for the view.
        r = await timed('navigate', { tabId: rTab, url: base + 'slowapp' });
        check('navigate waits out a #loading screen and reports the drawn page', !r.error && /"title": "Inbox ready"/.test(r.text) && /rendered/.test(r.text) && r.ms < 4000, `${r.ms} ms: ` + r.text);
        // Drawn at the first look but not named yet (Gmail's tab said "Gmail" in 2 of 8 replies): the title is waited for, briefly.
        // No state of the page tells that its title is still the shell's: the first reply has it, the bridge sees
        // the title change right after, and from then on waits for the real one at that address.
        const first = await timed('navigate', { tabId: rTab, url: base + 'latetitle' });
        await mcp.call('wait', { tabId: rTab, seconds: 1.2 });
        await mcp.call('navigate', { tabId: rTab, url: base + 'review' });
        r = await timed('navigate', { tabId: rTab, url: base + 'latetitle?again=1' });
        check('navigate learns a placeholder title and waits for the real one the next time', /"title": "Shell"/.test(first.text) && !r.error && /"title": "Inbox view ready"/.test(r.text) && r.ms < 3000, `${first.ms} ms: ${first.text} | ${r.ms} ms: ` + r.text);
        // The 0.1.30 live check's findings.
        const lexText = () => mcp.call('javascript_exec', { tabId: rTab, code: 'await new Promise(r => setTimeout(r, 150)); return document.getElementById("lex").textContent' });
        await mcp.call('navigate', { tabId: rTab, url: base + 'round31' });
        r = await mcp.call('type', { tabId: rTab, selector: 'textarea.car', text: 'typed here', clear: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: '[...document.querySelectorAll("textarea.car")].map(e => e.value).join("|")' });
        check('type {selector}: a match that shows only its edge is passed over', !r.error && /Shown area/.test(r.text) && /after 1 disabled/.test(r.text) && ed.text.trim() === 'parked|typed here', r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, selector: 'input.ro', text: 'open', clear: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: '[...document.querySelectorAll("input.ro")].map(e => e.value).join("|")' });
        check('type {selector}: a read-only match is passed over', !r.error && /Open field/.test(r.text) && /read-only/.test(r.text) && ed.text.trim() === 'locked|open', r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Locked field', text: 'no', clear: true, paste: true });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.querySelector("input.ro").value' });
        check('type into a read-only field is refused', r.error && /is read-only/.test(r.text) && ed.text.trim() === 'locked', r.text + ' | ' + ed.text);
        r = await mcp.call('click', { tabId: rTab, selector: 'input.ro' });
        check('click {selector} still takes a read-only field', !r.error && /Locked field/.test(r.text), r.text);
        r = await mcp.call('form_input', { tabId: rTab, selector: '#disf', value: 'must be refused' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("disf").value' });
        check('form_input on a disabled field is refused', r.error && /is disabled/.test(r.text) && ed.text.trim() === 'dead', r.text + ' | ' + ed.text);
        // One gate for every tool: a disabled fieldset, an inert part, aria-readonly.
        r = await mcp.call('type', { tabId: rTab, selector: '#fsf', nth: 1, text: 'no' });
        check('type into a field of a disabled fieldset is refused', r.error && /is disabled/.test(r.text), r.text);
        r = await mcp.call('form_input', { tabId: rTab, selector: '#fsf', nth: 1, value: 'no' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("fsf").value + "|" + document.getElementById("inf").value' });
        check('form_input on a field of a disabled fieldset is refused', r.error && /is disabled/.test(r.text) && ed.text.trim() === 'fs|in', r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, selector: '#inf', nth: 1, text: 'no' });
        check('type into an inert part of the page is refused', r.error && /is inert/.test(r.text), r.text);
        r = await mcp.call('click', { tabId: rTab, selector: '#inb', nth: 1 });
        check('click on an inert control says so', /is inert/.test(r.text), r.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Aria locked editor', text: 'no' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("aro").textContent' });
        check('type into an aria-readonly editor is refused', r.error && /is read-only/.test(r.text) && ed.text.trim() === 'locked text', r.text + ' | ' + ed.text);
        // One read-back after every edit: an editor that swallows the keys is reported.
        r = await mcp.call('type', { tabId: rTab, name: 'Swallow editor', text: 'vanishing words' });
        check('type into an editor that swallows the keys says the text is not there', /does NOT show/.test(r.text), r.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Lex editor', text: 'new words', clear: true });
        ed = await lexText();
        check('type {clear} in an editor that redraws later says "replacing", not STILL there', !r.error && /replacing its text/.test(r.text) && !/STILL/.test(r.text) && ed.text.trim() === 'new words', r.text + ' | ' + ed.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Lex editor', text: '', clear: true });
        ed = await lexText();
        check('type {clear, text: ""} in an editor that redraws later says "replacing" too', !r.error && /replacing its text/.test(r.text) && !/STILL/.test(r.text) && ed.text.trim() === '', r.text + ' | ' + ed.text);
        await mcp.call('navigate', { tabId: rTab, url: base + 'round31?again' });
        await mcp.call('click', { tabId: rTab, name: 'Lex editor' });
        r = await mcp.call('key', { tabId: rTab, keys: 'ctrl+a' });
        const r2 = await mcp.call('type', { tabId: rTab, text: 'all replaced' });
        ed = await lexText();
        check('key ctrl+a in an editor that cancels it and selects one block selects everything', !r.error && !r2.error && ed.text.trim() === 'all replaced', r.text + ' | ' + r2.text + ' | ' + ed.text);
        // 0.1.33 live check: an open modal dialog makes the page behind it inert.
        await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("dlg").showModal(); 1' });
        r = await mcp.call('type', { tabId: rTab, selector: 'input.ro', nth: 2, text: 'behind' });
        check('type into a field behind an open modal dialog is refused', r.error && /is inert/.test(r.text), r.text);
        r = await mcp.call('form_input', { tabId: rTab, selector: 'input.ro', nth: 2, value: 'behind' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.querySelectorAll("input.ro")[1].value' });
        check('form_input on a field behind an open modal dialog is refused', r.error && /is inert/.test(r.text) && !/behind/.test(ed.text), r.text + ' | ' + ed.text);
        r = await mcp.call('click', { tabId: rTab, selector: 'input.ro', nth: 2 });
        check('click on a field behind an open modal dialog is refused', r.error && /is inert/.test(r.text), r.text);
        r = await mcp.call('type', { tabId: rTab, name: 'Dialog field', text: 'in front' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.querySelector("#dlg input").value' });
        check('type into the dialog itself works', !r.error && ed.text.trim() === 'in front', r.text + ' | ' + ed.text);
        // 0.1.34 live check: an editor that commits each edit in a microtask (Lexical) kept only the first letter.
        await mcp.call('navigate', { tabId: rTab, url: base + 'round31?micro=1' });
        r = await mcp.call('type', { tabId: rTab, name: 'Micro editor', text: ' whole words' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("micro").textContent' });
        check('type into an editor that commits in a microtask keeps every letter', !r.error && !/does NOT show/.test(r.text) && ed.text.trim() === 'kept whole words', r.text + ' | ' + ed.text);
        // 0.1.34 live check: click in an editor, then type with no target: the text goes where the click was.
        await mcp.call('navigate', { tabId: rTab, url: base + 'review?clickcaret=1' });
        await mcp.call('click', { tabId: rTab, selector: '#prefilled p' });
        r = await mcp.call('type', { tabId: rTab, text: 'XY' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: '[...document.querySelectorAll("#prefilled p")].map(p => p.textContent).join("|")' });
        check('click in an editor puts the caret there for the typing that follows', !r.error && /^Old para.*XY.*\|Old paragraph two$/.test(ed.text.trim()) && ed.text.trim().length === 'Old paragraph one|Old paragraph two'.length + 2, r.text + ' | ' + ed.text);
        // 0.1.35 live check: the same inside an open shadow root (CKEditor 5's demo).
        await mcp.call('navigate', { tabId: rTab, url: base + 'shadowed' });
        await mcp.call('click', { tabId: rTab, selector: '#sed p' });
        r = await mcp.call('type', { tabId: rTab, text: 'XY' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: '[...document.getElementById("shost").shadowRoot.querySelectorAll("p")].map(p => p.textContent).join("|")' });
        check('click in an editor inside a shadow root puts the caret there', !r.error && ed.text.trim() === 'Shadow line oneXY|Shadow line two', r.text + ' | ' + ed.text);
        // 0.1.39 live check (TipTap): an editor in a same-origin frame below a bar; the click's
        // events and caret used the outer viewport's y, one line low.
        await mcp.call('navigate', { tabId: rTab, url: base + 'round39?frame=1' });
        await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("sof").contentDocument.getElementById("fe") ? 1 : 0', poll: true, timeout: 5 });
        r = await mcp.call('click', { tabId: rTab, coordinate: [62, 355] });
        const ft = await mcp.call('type', { tabId: rTab, text: 'QQ' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'const w = document.getElementById("sof").contentWindow; const e = w.document.getElementById("fe"); e.innerHTML.split("<br>")[0] + "|" + w.wrappedJSObject.downY' });
        check('click in a same-origin frame: events and caret in the frame\'s own coordinates', !r.error && !ft.error && /^[a-z ]*QQ[a-z ]*\|55$/.test(ed.text.trim()) && /line/.test(ed.text), r.text + ' | ' + ft.text + ' | ' + ed.text);
        // 0.1.39 live check (Slate, hidden tab): type with a target moved the caret to the end, but Slate's
        // throttled selectionchange handler had not run yet and the text went to its old caret (the start).
        for (const hide of [false, true]) {
          await mcp.call('navigate', { tabId: rTab, url: base + 'round39?slate=' + hide });
          let front = null;
          if (hide) { const f = await mcp.call('tabs_create', { url: base + 'page2?front=slate' }); front = f.error ? null : JSON.parse(f.text).tabId; }
          await mcp.call('javascript_exec', { tabId: rTab, code: 'slateStart()' });
          r = await mcp.call('type', { tabId: rTab, selector: '#slt', text: ' end' });
          ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.hidden + "|" + document.getElementById("slt").textContent' });
          check(`type {selector} into a Slate-like editor with a throttled caret goes to the end${hide ? ' (hidden tab)' : ''}`, !r.error && ed.text.trim() === `${hide}|start text end`, r.text + ' | ' + ed.text);
          if (front) await mcp.call('tabs_close', { tabId: front });
        }
        // 0.1.39 live check: one all-white screenshot of a background tab mid-repaint. A flat capture is taken once more.
        await mcp.call('navigate', { tabId: rTab, url: base + 'blank39' });
        r = await timed('screenshot', { tabId: rTab });
        const flatNote = r.content ? r.content.map(c => c.text || '').join(' ') : r.text;
        check('a flat screenshot is taken once more and the reply says it stayed flat', r.image && /one flat colour twice/.test(flatNote) && r.ms >= 300, r.ms + ' ms || ' + flatNote);
        await mcp.call('navigate', { tabId: rTab, url: base + 'round39?shot=1' });
        r = await mcp.call('screenshot', { tabId: rTab });
        check('a normal screenshot has no flat-colour note', r.image && !/flat colour/.test(JSON.stringify(r.content || r.text)), String(r.text).slice(0, 200));
        r = await timed('tabs_create', { url: 'http://bridge-test-nowhere.invalid/' });
        check('tabs_create to a dead address answers at once', /loadError/.test(r.text) && r.ms < 1500, `${r.ms} ms: ` + r.text.slice(0, 200));
        try { await mcp.call('tabs_close', { tabId: JSON.parse(r.text).tabId }); } catch (e) { /* no tab */ }
        // 0.1.33 live check: typing into an editor that has no caret yet (first call after a load, no clear).
        await mcp.call('navigate', { tabId: rTab, url: base + 'review?caret=1' });
        r = await mcp.call('type', { tabId: rTab, name: 'Prefilled editor', text: ' and more' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'const e = document.getElementById("prefilled"); e.querySelectorAll("p").length + "|" + e.lastElementChild.textContent + "|" + e.textContent' });
        check('type without clear, first call after a load: the text goes to the end of the last paragraph', !r.error && ed.text.trim() === '2|Old paragraph two and more|Old paragraph oneOld paragraph two and more', r.text + ' | ' + ed.text);
        // Speed round: light loads, a fixed wait that ends early, read_pages, recipes.
        await mcp.call('navigate', { tabId: rTab, url: base + 'latetitle?w=1' }); // this page keeps changing for 1.2 s
        r = await timed('wait', { tabId: rTab, seconds: 6 });
        check('a fixed wait ends early once the page changed and stood still', !r.error && /of 6s/.test(r.text) && r.ms < 4500, `${r.ms} ms: ` + r.text);
        r = await timed('wait', { tabId: rTab, seconds: 1.5, full: true });
        check('a fixed wait with full: true waits the whole time', !r.error && /Waited 1\.5s/.test(r.text) && r.ms >= 1450, `${r.ms} ms: ` + r.text);
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'review?light=1', light: true });
        const lit = r.text;
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'review?light=0', light: false });
        check('navigate {light} says the tab loads no images, and light: false ends it', /"light":/.test(lit) && !/"light":/.test(r.text), lit + ' | ' + r.text);
        const tabsBefore = (await mcp.call('tabs_list', {})).text.split('tabId').length;
        r = await timed('read_pages', { urls: [base + 'review', base + 'round31', base + 'latetitle'], max_chars: 800 });
        const tabsAfter = (await mcp.call('tabs_list', {})).text.split('tabId').length;
        check('read_pages reads several pages in one call and closes its tabs', !r.error && /Read 3 of 3/.test(r.text) && /Review page/.test(r.text) && /Round 31/.test(r.text) && /Row of mail/.test(r.text) && tabsAfter === tabsBefore, `${r.ms} ms, tabs ${tabsBefore} -> ${tabsAfter}: ` + r.text.slice(0, 400));
        r = await mcp.call('recipe', { action: 'save', name: 'e2e-note', description: 'types a note', actions: [{ name: 'navigate', input: { tabId: '{{tab}}', url: base + 'review?recipe=1' } }, { name: 'type', input: { tabId: '{{tab}}', name: 'Notes area', text: 'note for {{who}}', clear: true } }] });
        const saved = r.text;
        const listed = (await mcp.call('recipe', { action: 'list' })).text;
        const lacking = await mcp.call('recipe', { action: 'run', name: 'e2e-note', args: { tab: rTab } });
        r = await mcp.call('recipe', { action: 'run', name: 'e2e-note', args: { tab: rTab, who: 'Ana' } });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("ta").value' });
        const gone = (await mcp.call('recipe', { action: 'delete', name: 'e2e-note' })).text;
        check('recipe: save, list, run with args, delete', /args: tab, who/.test(saved) && /e2e-note: types a note/.test(listed) && lacking.error && /needs args: who/.test(lacking.text) && !r.error && /2 step\(s\)/.test(r.text) && ed.text.trim() === 'note for Ana' && /Deleted/.test(gone), [saved, listed, lacking.text, r.text.slice(0, 200), ed.text, gone].join(' | '));
        // Fewer round trips: a read with the action, extract, for_each, a batch that decides.
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'review?read=1', read: 'h1' });
        check('navigate {read: selector} returns the read in the same reply', !r.error && /"title": "Review page"/.test(r.text) && /Read \(h1\):/.test(r.text) && /Review page\s*$/.test(r.text.trim()), r.text.slice(-200));
        r = await mcp.call('type', { tabId: rTab, name: 'Notes area', text: 'read me back', clear: true, read: 'outline' });
        check('type {read: "outline"} adds the outline with refs', !r.error && /Typed 12 chars/.test(r.text) && /Read \(outline\):/.test(r.text) && /\[ref_\d+\]/.test(r.text), r.text.slice(0, 300));
        r = await mcp.call('extract', { tabId: rTab, rows: 'button', fields: { label: '', click: '@onclick' }, limit: 3 });
        let table = null;
        try { table = JSON.parse(r.text.split('\nNote:')[0]); } catch (e) { /* not JSON */ }
        check('extract returns rows of fields, text and attributes', !r.error && /the page has more/.test(r.text) && Array.isArray(table) && table.length === 3 && table[0].label === 'Enviar mensagem' && /composer closed/.test(table[0].click), r.text.slice(0, 300));
        r = await mcp.call('for_each', { items: ['Ana', 'Bo'], actions: [{ name: 'type', input: { tabId: rTab, name: 'Notes area', text: 'hi {{item}} {{index}}', clear: true } }, { name: 'extract', input: { tabId: rTab, fields: { note: '#ta@value' } } }] });
        check('for_each runs the steps for every item with its value filled in', !r.error && /2 of 2 item\(s\) run, 0 failed/.test(r.text) && /hi Ana 1/.test(r.text) && /hi Bo 2/.test(r.text) && !/Typed/.test(r.text), r.text.slice(0, 600));
        r = await mcp.call('for_each', { items: ['h1', '.nothing-here'], actions: [{ name: 'click', input: { tabId: rTab, name: 'Enviar mensagem', read: '{{item}}' } }] });
        check('for_each counts an item whose read matched nothing as failed', r.error && /1 failed/.test(r.text), r.text.slice(0, 500));
        r = await mcp.call('extract', { tabId: rTab, rows: '.nothing-here', fields: { a: '' } });
        check('extract says when no row matches', r.error && /no element matches rows/.test(r.text), r.text.slice(0, 300));
        r = await mcp.call('batch', { actions: [
          { name: 'click', input: { tabId: rTab, name: 'Enviar mensagem' }, if: { text: 'no such text anywhere' } },
          { name: 'click', input: { tabId: rTab, name: 'Enviar mensagem' }, unless: { text: 'no such text anywhere' } },
          { name: 'type', input: { tabId: rTab, name: 'Notes area', text: 'x' }, until: { selector: '#ta:not(:placeholder-shown)' }, max: 3 },
        ] });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("status").textContent' });
        check('batch steps take if, unless and until', !r.error && /\[1\/3\] click: skipped/.test(r.text) && /\[2\/3\] click: Clicked/.test(r.text) && /until" holds now/.test(r.text) && ed.text.trim() === 'composer closed', r.text + ' | ' + ed.text);
        r = await mcp.call('javascript_exec', { tabId: rTab, code: '"x".repeat(30000)' });
        const big = r.text;
        r = await mcp.call('javascript_exec', { tabId: rTab, code: '"x".repeat(30000)', inline: true });
        check('a javascript_exec result over 20,000 chars goes to a file unless inline', /went to a file/.test(big) && big.length < 3000 && r.text.length >= 30000, big.slice(0, 200));
        r = await mcp.call('recipe', { action: 'save', name: 'e2e-ref', actions: [{ name: 'click', input: { ref: 'ref_3' } }] });
        check('recipe: a step that targets a ref is not saved', r.error && /refs do not survive/.test(r.text), r.text);
        await mcp.call('navigate', { tabId: rTab, url: base + 'review' });
        r = await mcp.call('get_page_text', { tabId: rTab, selector: '.nothing-here', scroll_pages: 2 });
        check('get_page_text {scroll_pages} with a selector that matches nothing is an error', r.error && /No visible element matches/.test(r.text), r.text);

        // A redirect behind a wait_for that ran out.
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'redir', wait_for: { text: 'text that is not there', timeout: 1 } });
        check('wait_for timeout after a redirect says where the tab ended up', r.error && /was sent to .*\/redir but is at .*\/page2/.test(r.text) && /redirected/.test(r.text), r.text);
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'page2', wait_for: { text: 'text that is not there', timeout: 1 } });
        check('no redirect note when the tab is where it was sent', r.error && !/redirected/.test(r.text), r.text);
        // 2026-12-11 real-use review.
        r = await timed('navigate', { tabId: rTab, url: base + 'spadir', wait_for: { text: 'text that is not there', timeout: 20 } });
        check('wait_for after a load stops after ~5 s when the site redirected the tab', r.error && /without waiting the full 20 s/.test(r.text) && /was sent to .*\/spadir but is at .*\/page2/.test(r.text) && r.ms < 9000, `${r.ms} ms: ` + r.text);
        await mcp.call('navigate', { tabId: rTab, url: base + 'round44' });
        r = await mcp.call('form_input', { tabId: rTab, name: 'Amount', value: 'US$ 10.000,00' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("amt").selectedIndex' });
        check('form_input matches an option with a no-break space', !r.error && ed.text.trim() === '2', r.text + ' | ' + ed.text);
        r = await mcp.call('form_input', { tabId: rTab, name: 'Topic', value: 'Trade execution and platform …' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("topic").selectedIndex' });
        check('form_input takes a label cut with "…" as a prefix', !r.error && ed.text.trim() === '2', r.text + ' | ' + ed.text);
        r = await mcp.call('form_input', { tabId: rTab, name: 'Topic', value: 'Trade…' });
        const rAnd = await mcp.call('form_input', { tabId: rTab, name: 'Topic', value: 'and' });
        ed = await mcp.call('javascript_exec', { tabId: rTab, code: 'document.getElementById("topic").selectedIndex' });
        check('form_input refuses a partial value that fits several options, listing them', r.error && /2 options start like "Trade…": "Trade execution and platform functionality" \| "Trade reports and exports"/.test(r.text) && rAnd.error && /3 options contain "and"/.test(rAnd.text) && ed.text.trim() === '2', [r.text, rAnd.text, ed.text].join(' | '));
        r = await mcp.call('wait', { tabId: rTab, text: 'US$ 1.234,56', timeout: 2 });
        const nbFind = await mcp.call('read_page', { tabId: rTab, query: 'total us$ 1.234,56' });
        check('wait text and read_page query match text with a no-break space', !r.error && !nbFind.error && /Total/.test(nbFind.text), r.text + ' | ' + nbFind.text.slice(0, 200));
        r = await mcp.call('wait', { tabId: rTab, gone_text: 'Stop', timeout: 1 });
        check('a gone_text timeout says where the text is, and that it sits in a longer text', r.error && /"Stop" still visible in <[^>]*Stop Loss[^>]*> \[ref_\d+\], inside the longer text "Stop Loss"/.test(r.text), r.text);
        r = await timed('wait', { tabId: rTab, text: 'Round', timeout: 120 });
        check('wait accepts a timeout over 30 s', !r.error, r.text);
        slowPost.aborted = 0; slowPost.finished = 0;
        r = await mcp.call('batch', { tabId: rTab, actions: [{ name: 'click', input: { name: 'Send mail' } }, { name: 'navigate', input: { url: base + 'page2' } }] });
        await sleep(300);
        check('navigate right after a Send waits for its POST instead of cutting it off', !r.error && /waited [\d.]+ s for a POST to [\w.]+:\d+\/slowpost/.test(r.text) && slowPost.aborted === 0 && slowPost.finished === 1, `aborted ${slowPost.aborted}, finished ${slowPost.finished}: ` + r.text.slice(-400));
        r = await mcp.call('key', { tabId: rTab, text: 'Escape' });
        check('key takes text as an alias of keys', !r.error && /Escape/.test(r.text), r.text);
        // Recipes and batches keep to Claude's tab.
        r = await mcp.call('recipe', { action: 'save', name: 'e2e-tab', actions: [{ name: 'navigate', input: { tabId: rTab, url: base + 'page2?recipe=tab' } }, { name: 'get_page_text', input: { tabId: rTab } }] });
        const recFile = JSON.parse(fs.readFileSync(path.join(SERVER_DOWNLOADS, 'recipes', 'e2e-tab.json'), 'utf8'));
        const noTab = await mcp.call('recipe', { action: 'run', name: 'e2e-tab' });
        r = await mcp.call('recipe', { action: 'run', name: 'e2e-tab', tabId: rTab });
        await mcp.call('recipe', { action: 'delete', name: 'e2e-tab' });
        check('recipe: saved steps keep no tab id; a run needs tabId instead of using the user\'s tab', !JSON.stringify(recFile.actions).includes('tabId') && noTab.error && /has no tab for this step/.test(noTab.text) && /not run: pass tabId/.test(noTab.text) && !/page may have changed/.test(noTab.text) && !r.error && /Second page here/.test(r.text), [JSON.stringify(recFile.actions), noTab.text, r.text.slice(0, 300)].join(' | '));
        r = await mcp.call('batch', { actions: [{ name: 'tabs_create', input: { url: base + 'page2?batch=new' } }, { name: 'javascript_exec', input: { code: 'location.search' } }, { name: 'tabs_close', input: {} }] });
        slowPost.aborted = 0; slowPost.finished = 0;
        const sp = await mcp.call('batch', { actions: [{ name: 'tabs_create', input: { url: base + 'page2?batch=post' } }, { name: 'javascript_exec', input: { code: 'window.wrappedJSObject.eval("fetch(\'/slowpost\', { method: \'POST\', body: \'x\' })"); "started"' } }, { name: 'tabs_close', input: {} }] });
        await sleep(300);
        check('tabs_close right after a POST in a tab opened in the same batch waits for it', !sp.error && /Before closing: waited [\d.]+ s for a POST/.test(sp.text) && slowPost.aborted === 0 && slowPost.finished === 1, `aborted ${slowPost.aborted}, finished ${slowPost.finished}: ` + sp.text.slice(-300));
        check('batch: steps after tabs_create run on the new tab', !r.error && /\?batch=new/.test(r.text) && /Closed tab/.test(r.text), r.text.slice(0, 500));
        // 0.1.35 live check: navigate after BBC News ended on bbc.co.uk (the page being left moved the tab).
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'xredir' });
        check('a redirect to another site is reported, and not loaded twice', !r.error && /Redirected to another site \(localhost\)/.test(r.text) && /Inside the frame text|Inner frame/.test(r.text) && !/once more/.test(r.text), r.text);
        await mcp.call('navigate', { tabId: rTab, url: base + 'leaver' });
        r = await timed('navigate', { tabId: rTab, url: `http://localhost:${FRAME_PORT}/slowpage` });
        check('a load taken over by the page being left is loaded once more and said so', !r.error && /"url": "http:\/\/localhost:\d+\/slowpage"/.test(r.text) && /loaded once more/.test(r.text), r.ms + ' ms || ' + r.text);

        // A page that did not load: Firefox's error page, not a viewer.
        t0r = Date.now();
        r = await mcp.call('navigate', { tabId: rTab, url: 'http://bridge-test-nowhere.invalid/nothing', wait_for: { text: 'anything', timeout: 15 } });
        check('navigate to a dead address: the reply says the page did not load, and wait_for is skipped',
          r.error && /"loadError": "The page did not load/.test(r.text) && Date.now() - t0r < 12000, `${Date.now() - t0r} ms: ` + r.text);
        r = await mcp.call('get_page_text', { tabId: rTab });
        check('get_page_text on Firefox\'s error page says the load failed, not "a viewer"', r.error && /The page did not load/.test(r.text) && !/probably shown in such a viewer/.test(r.text), r.text);
        r = await mcp.call('wait', { tabId: rTab, text: 'anything', timeout: 10 });
        check('wait on Firefox\'s error page fails at once', r.error && /The page did not load/.test(r.text), r.text);
        // Every reply has the error itself: again from the error page, and from a loaded page (4 of 15 lacked it live in 0.1.27).
        {
          let miss = [];
          for (let i = 0; i < 6; i++) {
            if (i % 2) await mcp.call('navigate', { tabId: rTab, url: base + 'page2' });
            const d = await mcp.call('navigate', { tabId: rTab, url: 'http://bridge-test-nowhere.invalid/again' + i });
            if (!/"loadError": "The page did not load/.test(d.text)) miss.push(`${i}: ${d.text}`);
          }
          check('navigate to a dead address has loadError in every reply (6 tries, from the error page and from a loaded page)', !miss.length, miss.join(' || '));
          const tn = Date.now();
          const g = await mcp.call('navigate', { tabId: rTab, url: base + 'page2#part' });
          const tm = Date.now();
          const h = await mcp.call('navigate', { tabId: rTab, url: base + 'page2#other' });
          check('a move inside the same document does not wait for a load report', !g.error && !h.error && Date.now() - tm < 900, `load ${tm - tn} ms, hash move ${Date.now() - tm} ms: ` + h.text);
        }
        r = await mcp.call('navigate', { tabId: rTab, url: base + 'page2', wait_for: { text: 'Second page here' } });
        check('a good load after a failed one reads normally', !r.error && !/loadError/.test(r.text), r.text);

        // A tab closed under a running command.
        const running = mcp.call('javascript_exec', { tabId: rTab, code: 'await new Promise(r => setTimeout(r, 8000)); return 1', timeout: 20 });
        await sleep(700);
        await mcp.call('tabs_close', { tabId: rTab });
        r = await running;
        check('a tab closed while javascript_exec runs: the error says so', r.error && /Tab \d+ was closed while javascript_exec was running/.test(r.text), r.text);
      }
      const plainT0 = Date.now();
      r = await mcp.call('click', { tabId: dTab, name: 'Plain export link' });
      const plainMs = Date.now() - plainT0;
      // Since 0.1.23 the attachment's response is cancelled at its headers (no Save-As
      // dialog in a profile that asks) and the bridge saves it; the next command
      // reports it if the click's reply came first.
      let plainText = r.text;
      if (!/export.*\.csv/.test(plainText)) plainText += ' || ' + (await mcp.call('find', { tabId: dTab, query: 'Plain export link' })).text;
      check('a plain link to an attachment is saved by the bridge, not by Firefox', /Download: the page's file saved to .*export.*\.csv/.test(plainText) && !/No visible change/.test(plainText) && plainMs < 700 && !fs.readdirSync(ffDownloads).some(f => /^export.*\.csv$/.test(f)), `${plainMs} ms: ` + plainText + ' || ' + fs.readdirSync(ffDownloads).join(','));
      fs.rmSync(dlDir, { recursive: true, force: true });
      fs.rmSync(SERVER_DOWNLOADS, { recursive: true, force: true });

      r = await mcp.call('navigate', { tabId: dTab, url: 'data:text/html,<p>x</p>' });
      check('navigate to a data: URL explains the Firefox limit', r.error && /does not let add-ons open data: addresses/.test(r.text), r.text);

      r = await mcp.call('request_user', { tabId: dTab });
      check('request_user needs a reason', r.error && /reason is required/.test(r.text), r.text);
      await mcp.call('click', { tabId: dTab, name: 'Arm challenge' });
      r = await timed('request_user', { tabId: dTab, reason: 'Solve the test challenge', until_gone_text: 'Verify you are human', timeout: 20 });
      check('request_user waits until the challenge is gone, then hands back', !r.error && /Done after \d+ s: "Verify you are human" is gone/.test(r.text) && r.ms > 400 && r.ms < 8000, r.ms + ' ms || ' + r.text);
      r = await mcp.call('tabs_list');
      check('after a hand-over the bridge is still on (not paused by it)', !r.error, r.text);
      await mcp.call('tabs_close', { tabId: dTab });
    } else {
      check('open the download test page', false, r.text);
    }

    // ---- 0.1.16: reads narrowed to parts of a page
    r = await mcp.call('tabs_create', { url: base + 'feed' });
    const fTab = r.error ? null : JSON.parse(r.text).tabId;
    if (fTab) {
      r = await mcp.call('read_page', { tabId: fTab, selector: 'article' });
      check('read_page selector outlines each matching element as a part', !r.error && /\[part 1 of 5\]/.test(r.text) && /\[part 5 of 5\]/.test(r.text) && /button "Like three" \[ref_\d+\]/.test(r.text) && !/Trends/.test(r.text) && !/Post something/.test(r.text), r.text);
      r = await mcp.call('read_page', { tabId: fTab, query: 'post three' });
      check('read_page query outlines the post around the text, with its buttons', !r.error && /\[part 1 of 1\]/.test(r.text) && /button "Like three"/.test(r.text) && !/Like two|Like four|Trends/.test(r.text), r.text);
      r = await mcp.call('get_page_text', { tabId: fTab, selector: 'article' });
      check('get_page_text selector returns only those parts\' text', !r.error && /\[part 2 of 5\]\nPost two/.test(r.text) && !/Sidebar text/.test(r.text), r.text);
      r = await mcp.call('read_page', { tabId: fTab, selector: 'div[' });
      check('read_page refuses an invalid selector', r.error && /not valid CSS/.test(r.text), r.text);
      r = await mcp.call('read_page', { tabId: fTab, query: 'no such words here' });
      check('read_page query says when nothing matches', r.error && /No visible text matching/.test(r.text), r.text);
      r = await mcp.call('read_page', { tabId: fTab, query: 'post', ref_id: 'ref_1' });
      check('read_page takes only one of ref_id, selector and query', r.error && /only one of/.test(r.text), r.text);
      r = await timed('navigate', { tabId: fTab, url: base + 'feed?again=1' });
      check('a page that is drawn at load gets no render wait', !r.error && !/rendered/.test(r.text) && r.ms < 1500, r.ms + ' ms || ' + r.text);
      // ---- a single-page app that draws its view after the load event
      r = await timed('navigate', { tabId: fTab, url: base + 'spa' });
      const spaNow = (await mcp.call('find', { tabId: fTab, query: 'Row 12' })).text;
      check('navigate waits while a single-page app still draws its view (spinner, data fetch)', !r.error && /"rendered": "waited/.test(r.text) && /SPA ready/.test(r.text) && /Row 12/.test(spaNow), r.ms + ' ms || ' + r.text + ' || ' + spaNow);
      // ---- 0.1.36: idle progress bars are not loading indicators; wait_for replaces the render wait
      r = await timed('navigate', { tabId: fTab, url: base + 'idlebars' });
      check('idle progress bars (value 0 at 0 px, fixed 33%) do not hold the render wait', !r.error && !/loading indicator/.test(r.text) && r.ms < 1500, r.ms + ' ms || ' + r.text);
      r = await mcp.call('read_page', { tabId: fTab, filter: 'interactive' });
      check('icon-only buttons are named from their tooltip attribute or icon', /button "View session analytics"/.test(r.text) && /button "delete bin line \(icon\)"/.test(r.text) && /button "pencil \(icon\)"/.test(r.text), r.text);
      // 0.1.39 live check: fxreplay's play button, a cursor:pointer div around an icon element, was not listed.
      check('a clickable div with only an icon is named from it; one with text is not named by its icon', /generic "play circle fill \(icon\)" \[ref_\d+\]/.test(r.text) && !/chevron right/.test(r.text), r.text);
      r = await mcp.call('find', { tabId: fTab, query: 'play' });
      check('find finds that icon-only play div', /play circle fill \(icon\)/.test(r.text), r.text);
      r = await timed('navigate', { tabId: fTab, url: base + 'movingbar' });
      check('a progress bar whose value moves still counts as loading', !r.error && /"rendered": "waited/.test(r.text) && r.ms >= 900, r.ms + ' ms || ' + r.text);
      r = await timed('navigate', { tabId: fTab, url: base + 'slowview' });
      check('without wait_for, a lingering spinner holds navigate to the render-wait cap', !r.error && /loading indicator/.test(r.text) && r.ms >= 3800, r.ms + ' ms || ' + r.text);
      r = await timed('navigate', { tabId: fTab, url: base + 'slowview?w=1', wait_for: { text: 'Slow view ready' } });
      check('navigate with wait_for skips the render wait and returns once the text is there', !r.error && /Then: Waited/.test(r.text) && !/rendered/.test(r.text) && r.ms < 2800, r.ms + ' ms || ' + r.text);
      r = await timed('navigate', { tabId: fTab, url: base + 'slowview?w=2', wait_for: { text: 'Slow view ready' }, read: 'text' });
      check('navigate with wait_for and read reads after the condition', !r.error && /Read \(text\)/.test(r.text) && /Plenty of text/.test(r.text) && r.ms < 2800, r.ms + ' ms || ' + r.text.slice(0, 400));
      await mcp.call('tabs_close', { tabId: fTab });
    } else {
      check('open the feed page', false, r.text);
    }

    // ---- 0.1.16: the user's read-only list (ro.localhost here) and the pages Claude may not open
    r = await mcp.call('tabs_create', { url: `http://ro.localhost:${PAGE_PORT}/policy` });
    const pTab = r.error ? null : JSON.parse(r.text).tabId;
    if (pTab) {
      r = await mcp.call('read_page', { tabId: pTab });
      check('a read-only site can still be read', !r.error && /button "Danger button"/.test(r.text), r.text);
      r = await mcp.call('click', { tabId: pTab, name: 'Danger button' });
      check('a click on a read-only site is refused', r.error && /read-only list \(ro\.localhost\)/.test(r.text), r.text);
      r = await mcp.call('type', { tabId: pTab, name: 'Field', text: 'secret words' });
      check('typing on a read-only site is refused', r.error && /read-only/.test(r.text), r.text);
      r = await mcp.call('javascript_exec', { tabId: pTab, code: 'document.getElementById("o").textContent = "js"' });
      check('javascript_exec on a read-only site is refused', r.error && /read-only/.test(r.text), r.text);
      r = await mcp.call('batch', { actions: [{ name: 'read_page', input: { tabId: pTab, filter: 'interactive' } }, { name: 'click', input: { tabId: pTab, name: 'Danger button' } }] });
      check('a click inside a batch is refused too', /\[2\/2\] click: Error: Refused/.test(r.text), r.text);
      // 2026-12-07 security review: the same site under another spelling (a
      // trailing dot; a Unicode name, listed as typed) is read-only too.
      for (const [label, url] of [['with a trailing dot', `http://ro.localhost.:${PAGE_PORT}/policy`], ['listed in Unicode', `http://bücher.localhost:${PAGE_PORT}/policy`]]) {
        r = await mcp.call('tabs_create', { url });
        const sTab = r.error ? null : JSON.parse(r.text).tabId;
        const c = sTab ? await mcp.call('click', { tabId: sTab, name: 'Danger button' }) : r;
        const txt = sTab ? (await mcp.call('get_page_text', { tabId: sTab })).text : '';
        check(`a read-only site ${label} is refused too`, !!sTab && c.error && /read-only/.test(c.text) && /idle/.test(txt), c.text + ' || ' + txt.slice(0, 200));
        if (sTab) await mcp.call('tabs_close', { tabId: sTab });
      }
      // Several presses, or a poll, stop when the page sends the tab to a read-only site.
      r = await mcp.call('tabs_create', { url: base + 'keynav' });
      const kTab = r.error ? null : JSON.parse(r.text).tabId;
      if (kTab) {
        r = await mcp.call('key', { tabId: kTab, keys: 'x', repeat: 6, delay_ms: 400 });
        const kt = (await mcp.call('get_page_text', { tabId: kTab })).text;
        check('key presses stop when the page moves the tab to a read-only site', r.error && /Stopped after 1 step/.test(r.text) && /RO log|log:/.test(kt) && !/key-x/.test(kt), r.text + ' || ' + kt.slice(0, 200));
        await mcp.call('navigate', { tabId: kTab, url: base + 'keynav' });
        r = await mcp.call('javascript_exec', { tabId: kTab, poll: true, timeout: 8, code: `location.hostname === 'ro.localhost' ? (document.getElementById('log').textContent += ' JS-RAN', 'ran') : (window.__nav || (window.__nav = setTimeout(() => { location.href = 'http://ro.localhost:${PAGE_PORT}/rolog'; }, 300)), false)` });
        const jt = (await mcp.call('get_page_text', { tabId: kTab })).text;
        check('a javascript_exec poll stops when the page moves the tab to a read-only site', r.error && /Stopped after \d+ step/.test(r.text) && !/JS-RAN/.test(jt), r.text + ' || ' + jt.slice(0, 200));
        await mcp.call('tabs_close', { tabId: kTab });
      }
      // The read-only site in a frame of a site that is not listed.
      r = await mcp.call('tabs_create', { url: base + 'framed-policy' });
      const frTab = r.error ? null : JSON.parse(r.text).tabId;
      if (frTab) {
        await mcp.call('wait', { tabId: frTab, text: 'Danger button' });
        const fr = await mcp.call('find', { tabId: frTab, query: 'Danger button' });
        const fref = (/\[(ref_f\d+_\d+)\]/.exec(fr.text) || [])[1];
        r = await mcp.call('click', { tabId: frTab, ref: fref });
        check('a click by ref in a frame of a read-only site is refused', !!fref && r.error && /read-only list \(ro\.localhost\).*frame of another site/.test(r.text), fr.text + ' || ' + r.text);
        r = await mcp.call('click', { tabId: frTab, coordinate: [40, 118] });
        const c2 = r.text;
        await mcp.call('click', { tabId: frTab, coordinate: [250, 280] }); // focus into the frame's body
        r = await mcp.call('type', { tabId: frTab, ref: (/\[(ref_f\d+_\d+)\]/.exec((await mcp.call('find', { tabId: frTab, query: 'Field' })).text) || [])[1], text: 'x' });
        const t2 = r.text;
        const st = await mcp.call('get_page_text', { tabId: frTab });
        check('a coordinate click or typing into that frame is refused too', /Refused.*read-only/.test(c2) && /Refused.*read-only/.test(t2) && /idle/.test(st.text) && !/clicked/.test(st.text), c2 + ' || ' + t2 + ' || ' + st.text);
        r = await mcp.call('click', { tabId: frTab, name: 'Shop button' });
        check('the page around the frame stays clickable', !r.error && /Clicked/.test(r.text), r.text);
        await mcp.call('tabs_close', { tabId: frTab });
      } else {
        check('open the framed read-only page', false, r.text);
      }
      // A content script (javascript_exec runs in one) cannot clear the list: the write is put back.
      const okTab = JSON.parse((await mcp.call('tabs_create', { url: base + 'feed' })).text).tabId;
      r = await mcp.call('javascript_exec', { tabId: okTab, code: 'await browser.storage.local.set({ readOnlySites: [] }); await new Promise(r => setTimeout(r, 300)); return (await browser.storage.local.get("readOnlySites")).readOnlySites' });
      const after = await mcp.call('click', { tabId: pTab, name: 'Danger button' });
      check('a page script cannot clear the read-only list (the write is reverted)', /localhost/.test(r.text) && after.error && /read-only/.test(after.text), r.text + ' || ' + after.text);
      r = await mcp.call('navigate', { tabId: okTab, url: 'about:addons' });
      check('navigate refuses about: pages (the add-on settings are the user\'s)', r.error && /settings are the user/.test(r.text), r.text);
      r = await mcp.call('tabs_create', { url: 'moz-extension://00000000-0000-0000-0000-000000000000/options.html' });
      check('tabs_create refuses the add-on\'s own pages', r.error && /settings are the user/.test(r.text), r.text);
      // The user opens about:addons in Claude's tab: Firefox runs no script there and
      // throws nothing, so every tool answered "undefined" (0.1.16 live check).
      r = await mcp.call('tabs_create', { url: base + 'feed?privileged=1' });
      const prTab = r.error ? null : JSON.parse(r.text).tabId;
      const prTree = await session.send('browsingContext.getTree', {});
      const prCtx = ((prTree.result && prTree.result.contexts) || []).find(c => c.url.includes('privileged=1'));
      // BiDi may not open about:addons itself; any page add-ons cannot script will do.
      let prNav = null, prUrl = '';
      for (const u of ['about:addons', 'about:robots', 'about:license', base + 'data.json']) {
        if (!prCtx) break;
        prNav = await session.send('browsingContext.navigate', { context: prCtx.context, url: u, wait: 'complete' });
        if (!prNav.error) { prUrl = u; break; }
      }
      if (prTab && prUrl) {
        const pc = await mcp.call('click', { tabId: prTab, coordinate: [50, 50] });
        const pr = await mcp.call('read_page', { tabId: prTab });
        const pj = await mcp.call('javascript_exec', { tabId: prTab, code: 'document.title' });
        check(`a Claude tab the user turned to a page add-ons cannot script (${prUrl}): each tool says so`, [pc, pr, pj].every(x => x.error && /does not let extensions script this page/.test(x.text)), [pc, pr, pj].map(x => x.text).join(' || '));
      } else {
        check('open an unscriptable page in a Claude tab over BiDi', false, JSON.stringify(prNav || prCtx || r.text).slice(0, 300));
      }
      if (prTab) await mcp.call('tabs_close', { tabId: prTab });
      r = await mcp.call('type', { tabId: okTab, name: 'nothing', text: 'hunter2-typed' });
      await mcp.call('tabs_close', { tabId: okTab });
      await mcp.call('tabs_close', { tabId: pTab });
      // ---- the activity log the host writes
      let logLines = [];
      try { logLines = fs.readFileSync(ACTIVITY_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch (e) { /* none */ }
      const refused = logLines.find(e => e.tool === 'click' && e.site === `ro.localhost:${PAGE_PORT}` && /Refused/.test(e.error || ''));
      const typed = logLines.find(e => e.tool === 'type' && e.args && e.args.textLen === 'hunter2-typed'.length);
      check('the host logs every command (tool, tab, site, outcome) as JSONL', logLines.length > 50 && !!refused && logLines.some(e => e.tool === 'read_page' && e.ok && e.out > 0 && e.session), logLines.length + ' lines || ' + JSON.stringify(refused));
      const localWait = logLines.find(e => e.tool === 'wait' && e.local && e.ok && e.args && e.args.duration === 2);
      const localRefused = logLines.find(e => e.tool === 'wait' && e.local && /secconds/.test(e.error || '') && e.args && /secconds/.test(e.args.keys || ''));
      const localTool = logLines.find(e => e.tool === 'zoom' && e.local && /Unknown tool/.test(e.error || ''));
      check('the activity log has fixed waits and refused calls (MCP-side), with the names used', !!localWait && localWait.ms >= 1900 && !!localRefused && !!localTool && !!localWait.session,
        JSON.stringify([localWait, localRefused, localTool]));
      check('a condition wait is logged as wait, not wait_for, with its text itself (not textLen)',
        !logLines.some(e => e.tool === 'wait_for') && logLines.some(e => e.tool === 'wait' && !e.local && e.args && e.args.text === 'capture done') &&
        !logLines.some(e => e.tool === 'wait' && e.args && 'textLen' in e.args),
        logLines.filter(e => /wait/.test(e.tool)).slice(0, 3).map(e => JSON.stringify(e)).join(' | '));
      check('the activity log keeps typed text and scripts out (length only)', !!typed && !fs.readFileSync(ACTIVITY_LOG, 'utf8').includes('hunter2-typed') && !fs.readFileSync(ACTIVITY_LOG, 'utf8').includes('secret words'), JSON.stringify(typed));
    } else {
      check('open the read-only test page', false, r.text);
    }

    // ---- 0.1.16: the pipe token
    const rawPipe = lines => new Promise(res => {
      const s = net.connect(PIPE);
      let buf = '';
      s.setEncoding('utf8');
      s.on('data', d => { buf += d; });
      s.on('connect', () => { for (const l of lines) s.write(JSON.stringify(l) + '\n'); });
      s.on('close', () => res(buf));
      s.on('error', () => res(buf));
      setTimeout(() => { s.destroy(); res(buf); }, 1500);
    });
    let raw = await rawPipe([{ id: 1, method: 'tabs_list', params: {} }]);
    check('the pipe refuses a command without the token', /sends no token/.test(raw) && !/tabId/.test(raw), raw);
    raw = await rawPipe([{ id: 0, method: 'bridge.hello', params: { id: 'x', label: 'intruder', token: 'f'.repeat(64), nonce: 'n' } }, { id: 1, method: 'tabs_list', params: {} }]);
    check('the pipe refuses a wrong token and closes', /Wrong bridge token/.test(raw) && !/tabId/.test(raw), raw);
    const tok = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    raw = await rawPipe([{ id: 0, method: 'bridge.hello', params: { id: 'y', label: 'raw', token: tok, nonce: 'abc' } }, { id: 1, method: 'tabs_list', params: {} }]);
    const helloRes = raw.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.id === 0);
    check('with the token the host answers, with an HMAC proof of the nonce', helloRes && helloRes.result && helloRes.result.proof === require('crypto').createHmac('sha256', tok).update('abc').digest('hex') && /tabs \(titles/.test(raw), raw.slice(0, 200));

    await round50();

    // A Claude tab that is not the selected one in Claude's window: Firefox
    // clamps its timers to ~1 s, so the wait after an action must not use them.
    r = await mcp.call('tabs_create', { url: base + 'tools?bg=1' });
    const bgTab = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('tabs_create', { url: base + 'page2?front=1' });
    const frontTab = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('javascript_exec', { tabId: bgTab, code: 'document.hidden' });
    const bgHidden = r.text.trim();
    r = await timed('click', { tabId: bgTab, ref: refOf((await mcp.call('find', { tabId: bgTab, query: 'Confirm button' })).text, /Confirm button/) });
    check('click in a background Claude tab reports its dialog without waiting out the cap', /Dialog: confirm\("Really delete\?"\) was dismissed/.test(r.text) && r.ms < 380, `hidden=${bgHidden}, ${r.ms} ms || ${r.text}`);
    for (const t of [bgTab, frontTab]) if (t) await mcp.call('tabs_close', { tabId: t });

    // A tab of the user's own (opened over BiDi, not by Claude): the hooks
    // remove themselves there, and Claude's console/network tools refuse it.
    const uc = await session.send('browsingContext.create', { type: 'tab' });
    if (uc.result) {
      await session.send('browsingContext.navigate', { context: uc.result.context, url: base + 'tools?user=1', wait: 'complete' });
      await sleep(500);
      const ul = await mcp.call('tabs_list');
      const userToolsTab = Number((ul.text.match(/tabId (\d+) [^\n]*tools\?user=1/) || [])[1]);
      r = await mcp.call('javascript_exec', { tabId: userToolsTab, code: 'typeof window.__fcbHooks' });
      check('the user\'s own tabs keep no page hooks', !r.error && /undefined/.test(r.text), r.text + ' || ' + ul.text);
      check('an action on a user\'s tab says so in its reply', new RegExp(`Tab ${userToolsTab} is one of the user's own tabs`).test(r.text), r.text);
      const nat = await session.send('script.evaluate', { expression: '[console.log.name, console.error.name, alert.name, confirm.name].join(",")', target: { context: uc.result.context }, awaitPromise: false });
      const natives = nat.result && nat.result.result && nat.result.result.value;
      check('the user\'s own tabs get their own console and dialogs back', natives === 'log,error,alert,confirm', JSON.stringify(nat).slice(0, 300));
      r = await mcp.call('read_console', { tabId: userToolsTab });
      check('read_console refuses the user\'s own tabs', r.error && /only runs in tabs Claude opened/.test(r.text), r.text);
      await session.send('browsingContext.close', { context: uc.result.context });
    } else {
      check('open a user tab over BiDi', false, JSON.stringify(uc).slice(0, 300));
    }

    // A second Claude session: it sees the first one's tab but cannot act on it.
    mcp2 = mcpClient('second');
    await mcp2.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-2', version: '0' } });
    mcp2.notify('notifications/initialized');
    r = await mcp2.call('tabs_list');
    check('tabs_list marks another session\'s tab', new RegExp(`tabId ${tabId} [^\\n]*claude, other session "first"`).test(r.text), r.text);
    r = await mcp2.call('click', { tabId, coordinate: [10, 10] });
    check('a session cannot act on another session\'s tab', r.error && /belongs to another Claude session \("first"\)/.test(r.text), r.text);
    r = await mcp2.call('tabs_close', { tabId });
    check('a session cannot close another session\'s tab', r.error && /belongs to another Claude session/.test(r.text), r.text);
    r = await mcp2.call('get_page_text', { tabId });
    check('a session can still read another session\'s tab', !r.error && /Tools Test/.test(r.text), r.text);
    r = await mcp2.call('tabs_create', { url: base + 'page2' });
    const tabB = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('tabs_list');
    check('each session sees its own tabs as yours', tabB && new RegExp(`tabId ${tabId} [^\\n]*claude, yours`).test(r.text) && new RegExp(`tabId ${tabB} [^\\n]*claude, other session "second"`).test(r.text), r.text);
    check('both sessions use Claude\'s window', tabB && winOf(r.text, tabB) === winOf(r.text, tabId), r.text);

    // Cross-origin iframe: read, find, click (ref and coordinate), type, password guard.
    r = await mcp.call('navigate', { tabId, url: base + 'frames' });
    await sleep(300);
    r = await mcp.call('read_page', { tabId });
    const frOutline = r.text;
    const frameBtn = frameRefOf(frOutline, /button "Frame button"/);
    r = await mcp.call('wait', { tabId, text: 'inside the FRAME text', timeout: 5 });
    check('wait finds text inside a cross-origin frame', !r.error && /text "inside the FRAME text" in <[^>]+> \[ref_f\d+_\d+\] \(in a frame\)/.test(r.text), r.text);
    check('read_page shows a cross-origin frame\'s text and button with refs',
      /iframe "Partner widget"/.test(frOutline) && /^\s+- text: Inside the frame text/m.test(frOutline) && !!frameBtn && /^ref_f\d+_\d+$/.test(frameBtn), frOutline);
    r = await mcp.call('find', { tabId, query: 'frame button' });
    check('find reaches into the cross-origin frame', /button "Frame button" \[ref_f\d+_\d+\]/.test(r.text), r.text);
    // The button sits at (20, 60) 120x30 in the frame, whose content starts at (105, 105): 8 px margin around it.
    r = await mcp.call('screenshot', { tabId, ref: frameBtn });
    if (r.image) fs.writeFileSync(path.join(os.tmpdir(), 'fcb-shot-frame-ref.jpg'), Buffer.from(r.image.data, 'base64'));
    {
      const fp = await mcp.call('screenshot', { tabId, full_page: true });
      const d = fp.image ? jpegSize(Buffer.from(fp.image.data, 'base64')) : null;
      check('screenshot full_page on a short page is the whole page at 1x', !fp.error && d && d.width === 1280 && d.height === 800 && /at 1x/.test(fp.text) && !/kept at|only the first/.test(fp.text), JSON.stringify(d) + ' ' + fp.text);
    }
    {
      const d = r.image ? jpegSize(Buffer.from(r.image.data, 'base64')) : null;
      check('screenshot ref inside a cross-origin frame is placed in the top viewport', !r.error && /viewport box \[117, 157, 253, 203\]/.test(r.text) && d && d.width === 272 && d.height === 92, JSON.stringify(d) + ' ' + r.text);
    }
    r = await mcp.call('get_page_text', { tabId });
    check('get_page_text includes the frame\'s text', /Frames host/.test(r.text) && /\[frame: http:\/\/localhost:\d+\/inner\]\nInside the frame text/.test(r.text), r.text);
    r = await mcp.call('read_page', { tabId, filter: 'interactive', viewport_only: true });
    check('read_page viewport_only keeps on-screen frame content', /button "Frame button"/.test(r.text) && /textbox "Frame input"/.test(r.text), r.text);

    r = await mcp.call('click', { tabId, ref: frameBtn });
    check('click by ref inside the frame, at top-level coordinates', !r.error && /Clicked <button "frame clicked 1"> at \(185, 180\)/.test(r.text), r.text);
    r = await mcp.call('click', { tabId, coordinate: [185, 180] });
    check('click by coordinate lands inside the frame', !r.error && /<button "frame clicked 2"> at \(185, 180\)/.test(r.text), r.text);
    r = await mcp.call('find', { tabId, query: 'frame clicked' });
    check('frame button saw both clicks', /button "frame clicked 2"/.test(r.text), r.text);

    const frameInput = frameRefOf(frOutline, /textbox "Frame input"/);
    r = await mcp.call('type', { tabId, ref: frameInput, text: 'hello' });
    check('type by ref into an input inside the frame', !r.error && /Typed 5 chars/.test(r.text), r.text);
    r = await mcp.call('click', { tabId, coordinate: [150, 135] });
    r = await mcp.call('type', { tabId, text: ' world' });
    check('type into the focused input inside the frame (no ref)', !r.error && /Typed 6 chars/.test(r.text), r.text);
    r = await mcp.call('key', { tabId, keys: 'End x' });
    r = await mcp.call('find', { tabId, query: 'Frame input' });
    check('frame input holds the typed text', /textbox "Frame input" value="hello worldx"/.test(r.text), r.text);
    // 0.1.35 live check (TipTap's demo): after a click in a cross-origin frame
    // the top page's active element was <body>, not the iframe, and a type with
    // no target failed. The frame of the last targeted action is remembered.
    await mcp.call('click', { tabId, coordinate: [150, 135] });
    await mcp.call('javascript_exec', { tabId, code: 'document.activeElement && document.activeElement.blur(); document.activeElement.tagName' });
    r = await mcp.call('type', { tabId, text: 'Z' });
    const fz = await mcp.call('find', { tabId, query: 'Frame input' });
    check('type with no target after a click in a frame goes to that frame though the top page lost focus', !r.error && /Typed 1 chars/.test(r.text) && /value="hello worldxZ"/.test(fz.text), r.text + ' | ' + fz.text);
    await mcp.call('click', { tabId, selector: 'h1, p, body' });
    r = await mcp.call('type', { tabId, text: 'Q' });
    check('after a click back in the top page, a type with no target is the top page\'s again', r.error && /is not a text field/.test(r.text), r.text);
    r = await mcp.call('hover', { tabId, coordinate: [185, 180] });
    check('hover by coordinate inside the frame', !r.error && /Hovered <button "frame clicked 2"> at \(185, 180\)/.test(r.text), r.text);
    r = await mcp.call('read_page', { tabId, ref_id: frameRefOf(frOutline, /iframe "Partner widget"/) || 'ref_0' });
    check('read_page ref_id of the iframe element includes its content', /button "frame clicked 2"/.test(r.text), r.text);
    const nestedBtn = frameRefOf(frOutline, /button "Nested button"/);
    check('read_page reaches a frame nested in the cross-origin frame', /^\s{4}- button "Nested button" \[ref_f\d+_\d+\]/m.test(frOutline) && nestedBtn !== frameBtn, frOutline);
    r = await mcp.call('click', { tabId, ref: nestedBtn });
    check('click by ref in the nested frame, at top-level coordinates', !r.error && /<button "nested ok"> at \(355, 145\)/.test(r.text), r.text);
    r = await mcp.call('read_page', { tabId, ref_id: nestedBtn });
    check('read_page ref_id inside a nested frame', !r.error && /^Title: Frames Test/.test(r.text) && /button "nested ok"/.test(r.text) && !/Frame button|frame clicked/.test(r.text), r.text);
    r = await mcp.call('hover', { tabId, coordinate: [355, 145] });
    check('coordinates are forwarded through two frames', !r.error && /Hovered <button "nested ok"> at \(355, 145\)/.test(r.text), r.text);
    r = await mcp.call('type', { tabId, ref: frameRefOf(frOutline, /textbox "Frame password"/), text: 'x' });
    check('password field inside the frame refused', r.error && /password/i.test(r.text), r.text);
    r = await mcp.call('form_input', { tabId, ref: frameRefOf(frOutline, /textbox "Frame password"/), value: 'x' });
    check('form_input on the frame password refused', r.error && /password/i.test(r.text), r.text);

    // batch: several tools in one call, in order, stopping at the first error.
    r = await mcp.call('batch', { actions: [
      { name: 'navigate', input: { tabId, url: base + 'trust' } },
      { name: 'click', input: { tabId, coordinate: [200, 130] } },
      { name: 'find', input: { tabId, query: 'trusted:' } },
      { name: 'screenshot', input: { tabId, scale: 0.25 } },
    ] });
    check('batch runs every step in order', !r.error && r.text.includes('[1/4] navigate') && r.text.includes('[4/4] screenshot') && !!r.image, r.text);
    check('batch: the synthetic click is not trusted', /button "trusted:false"/.test(r.text), r.text);
    r = await mcp.call('batch', { actions: [{ name: 'click', input: { tabId, ref: 'ref_99999' } }, { name: 'get_page_text', input: { tabId } }] });
    check('batch stops at the first error', r.error && r.text.includes('[1/2] click: Error') && /Stopped; 1 later step/.test(r.text) && !r.text.includes('[2/2]'), r.text);
    r = await mcp.call('batch', { continue_on_error: true, actions: [{ name: 'click', input: { tabId, ref: 'ref_99999' } }, { name: 'find', input: { tabId, query: 'Trust button' } }] });
    check('batch continue_on_error runs the rest', r.error && r.text.includes('[2/2] find: No element matching'), r.text);
    r = await mcp.call('batch', { actions: [{ name: 'batch', input: { actions: [] } }] });
    check('batch cannot be nested', r.error && /cannot be nested/.test(r.text), r.text);

    // Trusted input. Headless Firefox has no real window, so there it must fail cleanly.
    if (!HEADFUL) {
      r = await mcp.call('click', { tabId, coordinate: [200, 130], trusted: true });
      check('trusted click fails cleanly without a real window', r.error && /Real input failed/.test(r.text), r.text);
    } else {
      r = await mcp.call('click', { tabId, coordinate: [200, 130], trusted: true });
      check('trusted click reports a trusted pointerdown', !r.error && /trusted pointerdown on <button/.test(r.text), r.text);
      r = await mcp.call('find', { tabId, query: 'trusted:' });
      check('trusted click: page saw isTrusted=true', /button "trusted:true"/.test(r.text), r.text);
      r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Trust input' })).text, /Trust input/) });
      r = await mcp.call('key', { tabId, keys: 'q', trusted: true });
      check('trusted key reports trusted keydowns', !r.error && /trusted keydown/.test(r.text), r.text);
      r = await mcp.call('get_page_text', { tabId });
      check('trusted key: page saw isTrusted=true', /key:q:true/.test(r.text), r.text);
      r = await mcp.call('click', { tabId, ref: refOf((await mcp.call('find', { tabId, query: 'Trust password' })).text, /Trust password/) });
      r = await mcp.call('key', { tabId, keys: 'x', trusted: true });
      check('trusted key refuses password fields', r.error && /password/i.test(r.text), r.text);
      await mcp.call('navigate', { tabId, url: base + 'frames' });
      r = await mcp.call('click', { tabId, coordinate: [185, 180], trusted: true });
      check('trusted click inside a cross-origin frame', !r.error && /at \(185, 180\)/.test(r.text) && /trusted pointerdown on <button "frame clicked 1">/.test(r.text), r.text);
      await mcp.call('navigate', { tabId, url: base + 'trust' });
    }

    // Private window: separate from Claude's normal window and from its cookies.
    await mcp.call('javascript_exec', { tabId, code: 'document.cookie = "who=normal; path=/"; document.cookie' });
    // A temporary add-on is not allowed in private windows, so here this checks the
    // refusal. Where "Run in Private Windows" is allowed it checks the window itself.
    r = await mcp.call('tabs_create', { url: base, private: true });
    const priv = r.error ? {} : JSON.parse(r.text);
    if (r.error) check('tabs_create private refused with a how-to when not allowed', /Run in Private Windows/.test(r.text), r.text);
    else check('tabs_create private', priv.private === true, r.text);
    if (priv.tabId) {
      r = await mcp.call('tabs_list');
      check('private tab in its own window, flagged private', winOf(r.text, priv.tabId) !== winOf(r.text, tabId) && new RegExp(`tabId ${priv.tabId} [^\\n]*private`).test(r.text), r.text);
      r = await mcp.call('javascript_exec', { tabId: priv.tabId, code: 'document.cookie' });
      check('private tab does not see normal cookies', !r.error && !/who=normal/.test(r.text), r.text);
      r = await mcp.call('javascript_exec', { tabId, code: 'document.cookie' });
      check('normal tab still has its cookie', /who=normal/.test(r.text), r.text);
      await mcp.call('tabs_close', { tabId: priv.tabId });
    }

    r = await mcp.call('tabs_create', { url: base + 'page2' });
    const tabC = r.error ? null : JSON.parse(r.text).tabId;
    r = await mcp.call('tabs_close', { tabId: tabC });
    check('tabs_close', !r.error, r.text);

    // Idle cleanup, per session: while the second session keeps working, only
    // the first one's tabs close after IDLE_MS without its commands; then the
    // second one's too. A later call on a closed tab says why it is gone.
    const idleEnd = Date.now() + IDLE_MS + Math.max(1000, IDLE_MS / 4) + 2000;
    while (Date.now() < idleEnd) { await mcp2.call('tabs_list'); await sleep(1500); }
    r = await mcp2.call('tabs_list');
    check('idle cleanup closed the idle session\'s tabs only', !new RegExp(`tabId ${tabId} `).test(r.text) && tabB && new RegExp(`tabId ${tabB} [^\\n]*claude, yours`).test(r.text), r.text);
    await sleep(IDLE_MS + Math.max(1000, IDLE_MS / 4) + 2000);
    r = await mcp.call('tabs_list');
    check('idle cleanup closed the Claude tabs', !new RegExp(`tabId ${tabId} `).test(r.text) && !/claude/.test(r.text), r.text);
    r = await mcp.call('get_page_text', { tabId });
    check('a call on an idle-closed tab explains why', r.error && /closed automatically/.test(r.text), r.text);

    session.close();
  } catch (e) {
    check('run', false, e.stack);
  } finally {
    if (mcp) mcp.proc.kill();
    if (mcp2) mcp2.proc.kill();
    ff.kill();
    // A visible Firefox outlives its launcher process: also end every Firefox
    // process started with this run's throwaway profile (and only those).
    try {
      require('child_process').execFileSync('powershell', ['-NoProfile', '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine -like '*${path.basename(profile)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`],
      { stdio: 'ignore', windowsHide: true });
    } catch (e) { /* already gone */ }
    server.close();
    server2.close();
    await sleep(1500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* locked files */ }
    try { fs.rmSync(ffDownloads, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(path.dirname(TOKEN_FILE), { recursive: true, force: true }); } catch (e) { /* ignore */ }
    try { fs.rmSync(ACTIVITY_LOG, { force: true }); fs.rmSync(ACTIVITY_LOG + '.old', { force: true }); } catch (e) { /* ignore */ }
    const failed = results.filter(x => !x.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  }
})();
