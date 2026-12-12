'use strict';
// Native messaging host. Firefox starts this (through bridge.bat) when the
// extension connects. It relays newline-delimited JSON from MCP servers on a
// Windows named pipe to the extension, and the replies back.
//
//   Claude Code --stdio--> mcp/server.js --pipe--> host/bridge.js --native msg--> Firefox extension

const net = require('net');
const fs = require('fs');
const path = require('path');

const crypto = require('crypto');
const os = require('os');

const PIPE = process.env.FIREFOX_BRIDGE_PIPE || '\\\\.\\pipe\\firefox-claude-bridge'; // override for tests
const LOG = path.join(__dirname, 'bridge.log');

// ---------------------------------------------------------------- pipe token
// A secret in %LOCALAPPDATA% (readable only by this Windows user): an MCP
// server must send it in its hello before any command, and the host proves
// it knows it too (an HMAC of the server's nonce), so a program that took the
// pipe name first cannot pose as the host. It keeps out sandboxed or
// low-privilege local code; a program running as the user can read it.
// Folder: %LOCALAPPDATA%\Vulpine. Before the rename it was "Claude Browser
// Bridge"; where that folder exists it stays in use, so MCP servers started
// before the rename and this host keep agreeing on the token.
const LOCAL_DIR = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const TOKEN_FILE = process.env.FIREFOX_BRIDGE_TOKEN_FILE ||
  [path.join(LOCAL_DIR, 'Claude Browser Bridge', 'pipe-token'), path.join(LOCAL_DIR, 'Vulpine', 'pipe-token')].find(f => fs.existsSync(f)) ||
  path.join(LOCAL_DIR, 'Vulpine', 'pipe-token');
function loadToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(t)) return t;
  } catch (e) { /* create it */ }
  const t = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
    fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  } catch (e) { log('could not write the pipe token', e.message); }
  return t;
}
const TOKEN = loadToken();
function tokenOk(t) {
  const a = Buffer.from(String(t || '')), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- activity log
// One JSON line per command, written here (outside Firefox, so no page can
// turn it off): time, session, tool, tab, site, the arguments that say what
// was done, and the outcome. Typed text, form values, prompt answers and
// scripts are logged by length only; URLs without their query string.
const ACTIVITY = process.env.FIREFOX_BRIDGE_ACTIVITY_LOG || path.join(__dirname, 'activity.jsonl');
// Only arguments known to say what was done (which control, which key, which
// condition) are logged as they are; any other string or object is logged by
// length. A list of secret names missed type's html, upload_chunk's data (the
// whole uploaded file) and passwords in URLs (2026-12-07 security review, run-2).
const PLAIN_ARGS = new Set(['ref', 'ref_id', 'name', 'role', 'selector', 'nth', 'key', 'keys', 'button', 'direction',
  'scroll_direction', 'action', 'action_summary', 'filter', 'query', 'url_filter', 'url_contains', 'gone_text',
  'until_gone_text', 'until_url_contains', 'filename', 'uploadId', 'reason', 'format', 'mode']);
const PLAIN_OBJECTS = new Set(['coordinate', 'region', 'to', 'modifiers']);
function logUrl(v) {
  try {
    const u = new URL(String(v));
    if (/^https?:$|^file:$/.test(u.protocol)) return (u.protocol + '//' + u.host + u.pathname).slice(0, 200);
    return u.protocol + '(' + String(v).length + ' chars)';
  } catch (e) {
    // A local path (save_to) or a relative URL: no query, no user:pass@.
    return String(v).replace(/[?#].*$/, '').replace(/^[^/\\]*@/, '').slice(0, 200);
  }
}
function argSummary(method, p) {
  const out = {};
  for (const [k, v] of Object.entries(p || {})) {
    if (v == null || k === 'tabId' || k === 'actions') continue;
    if (typeof v === 'number' || typeof v === 'boolean') { out[k] = v; continue; }
    if (k === 'url' || k === 'save_to') { out[k] = logUrl(v); continue; }
    if (k === 'paths' && Array.isArray(v)) { out.files = v.map(f => path.basename(String(f))).slice(0, 10); continue; }
    if (k === 'files' && Array.isArray(v)) { out.files = v.map(f => String((f && f.name) || '').slice(0, 80)).slice(0, 10); continue; }
    if (method === 'wait' && k === 'text') { out[k] = String(v).slice(0, 120); continue; }
    if (PLAIN_OBJECTS.has(k) && typeof v === 'object') { out[k] = JSON.stringify(v).slice(0, 80); continue; }
    if (PLAIN_ARGS.has(k) && typeof v === 'string') { out[k] = v.slice(0, 120); continue; }
    if (PLAIN_ARGS.has(k) && Array.isArray(v) && v.every(x => typeof x === 'string')) { out[k] = JSON.stringify(v).slice(0, 80); continue; }
    out[k + 'Len'] = typeof v === 'string' ? v.length : JSON.stringify(v).length;
  }
  return out;
}
function activity(entry) {
  try {
    if (fs.existsSync(ACTIVITY) && fs.statSync(ACTIVITY).size > 5e6) fs.renameSync(ACTIVITY, ACTIVITY + '.old');
    fs.appendFileSync(ACTIVITY, JSON.stringify(entry) + '\n');
  } catch (e) { /* the log must never break the bridge */ }
}
function resultSize(r) {
  if (r == null) return 0;
  if (typeof r === 'string') return r.length;
  if (typeof r === 'object' && typeof r.text === 'string') return r.text.length;
  try { return JSON.stringify(r).length; } catch (e) { return 0; }
}

function log(...args) {
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 1e6) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, `${new Date().toISOString()} [${process.pid}] ${args.join(' ')}\n`);
  } catch (e) { /* logging must never break the bridge */ }
}

// ---------------------------------------------------------------- Firefox side (stdin/stdout)

let inBuf = Buffer.alloc(0);
let extVersion = null;

process.stdin.on('data', chunk => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    if (inBuf.length < 4 + len) break;
    const body = inBuf.subarray(4, 4 + len).toString('utf8');
    inBuf = inBuf.subarray(4 + len);
    let msg;
    try { msg = JSON.parse(body); } catch (e) { log('bad message from extension', e.message); continue; }
    onExtensionMessage(msg);
  }
});

process.stdin.on('end', () => {
  log('Firefox closed the connection; exiting');
  process.exit(0);
});

function sendToExtension(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}

// ---------------------------------------------------------------- MCP side (named pipe)

const pending = new Map(); // bridge id -> { sock, id }
let nextId = 0;

function reply(sock, obj) {
  if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
}

function onClientLine(sock, line) {
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (msg.method === 'bridge.status') {
    reply(sock, { id: msg.id, result: { extensionVersion: extVersion, pid: process.pid } });
    return;
  }
  // Each MCP server introduces its Claude session once per connection, with
  // the token; its commands then carry that session, so the add-on knows
  // whose tabs are whose.
  // An MCP server that has seen this host version (host-proves-first) first
  // asks it to prove itself, before it sends the token. Knowing the token is
  // not enough (Low-integrity code and some other accounts can read it): the
  // proof is written into the token's folder, which they cannot write to.
  // The connection is not authenticated by this.
  if (msg.method === 'bridge.challenge') {
    const nonce = String((msg.params || {}).nonce || '');
    if (!/^[0-9a-f]{32}$/.test(nonce)) { reply(sock, { id: msg.id, error: 'bad challenge' }); return; }
    try {
      fs.writeFileSync(path.join(path.dirname(TOKEN_FILE), 'proof-' + nonce), crypto.createHmac('sha256', TOKEN).update('host-first:' + nonce).digest('hex'), { flag: 'wx' });
    } catch (e) {
      reply(sock, { id: msg.id, error: 'could not write the proof: ' + e.message });
      return;
    }
    reply(sock, { id: msg.id, result: { written: true, extensionVersion: extVersion } });
    return;
  }
  if (msg.method === 'bridge.hello') {
    const p = msg.params || {};
    if (!tokenOk(p.token)) {
      log('refused a hello with', p.token ? 'a wrong token' : 'no token');
      reply(sock, { id: msg.id, error: p.token
        ? 'Wrong bridge token. Restart Claude Code (or reconnect the "firefox" MCP server with /mcp) so it reads the current one.'
        : 'This MCP server is older than the Firefox bridge host and sends no token. Reconnect the "firefox" MCP server (/mcp in Claude Code) or restart Claude Code.' });
      sock.end();
      return;
    }
    sock.authed = true;
    if (p.id) sock.session = { id: String(p.id).slice(0, 80), label: String(p.label || '').slice(0, 40) };
    const proof = p.nonce ? crypto.createHmac('sha256', TOKEN).update(String(p.nonce)).digest('hex') : undefined;
    // features: what this host takes beyond commands (bridge.log since 0.1.19).
    if (msg.id != null) reply(sock, { id: msg.id, result: { extensionVersion: extVersion, proof, features: ['log'] } });
    return;
  }
  if (!sock.authed) {
    reply(sock, { id: msg.id, error: 'This MCP server is older than the Firefox bridge host and sends no token. Reconnect the "firefox" MCP server (/mcp in Claude Code) or restart Claude Code.' });
    return;
  }
  // Calls the MCP server answered itself (a fixed wait, a refused parameter
  // or tool): logged like the others, never sent to Firefox, no reply.
  if (msg.method === 'bridge.log') {
    const p = msg.params || {};
    const s = sock.session || {};
    const t0 = Number(p.t) || Date.now();
    const entry = { t: new Date(t0).toISOString(), ms: Math.max(0, Number(p.ms) || 0), session: s.label || '', tool: String(p.tool || '').slice(0, 60), local: true };
    if (p.tabId != null) entry.tab = p.tabId;
    const args = p.args && typeof p.args === 'object' ? argSummary(entry.tool, p.args) : {};
    if (p.keys) args.keys = String(p.keys).slice(0, 200);
    if (Object.keys(args).length) entry.args = args;
    if (p.error != null) entry.error = String(p.error).slice(0, 200);
    else entry.ok = true;
    activity(entry);
    return;
  }
  const id = ++nextId;
  pending.set(id, { sock, id: msg.id, method: msg.method, params: msg.params || {}, t0: Date.now() });
  sendToExtension({ id, method: msg.method, params: msg.params || {}, session: sock.session || null });
}

// ---------------------------------------------------------------- real input (input.cs)
// The add-on asks for trusted clicks and keys with { type: 'input', rid, line };
// they are run by host/input.exe, compiled from input.cs on first use with the
// C# compiler that ships with Windows (.NET Framework 4).

const { spawn, execFile } = require('child_process');
const INPUT_SRC = path.join(__dirname, 'input.cs');
const INPUT_EXE = path.join(__dirname, 'input.exe');
let helper = null;          // { proc, queue: [{ resolve, reject, timer }], buf }
let building = null;

function buildHelper() {
  try {
    if (fs.existsSync(INPUT_EXE) && fs.statSync(INPUT_EXE).mtimeMs >= fs.statSync(INPUT_SRC).mtimeMs) return Promise.resolve();
  } catch (e) { /* build it */ }
  const win = process.env.WINDIR || 'C:\\Windows';
  const csc = [path.join(win, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), path.join(win, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')].find(p => fs.existsSync(p));
  if (!csc) return Promise.reject(new Error('the C# compiler of .NET Framework 4 (csc.exe) was not found, so real input is unavailable.'));
  return new Promise((resolve, reject) => {
    execFile(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${INPUT_EXE}`, INPUT_SRC], { windowsHide: true }, (err, stdout) => {
      if (err) { log('input.cs build failed', stdout); reject(new Error('building the input helper failed: ' + String(stdout || err.message).slice(0, 300))); }
      else { log('built', INPUT_EXE); resolve(); }
    });
  });
}

async function startHelper() {
  if (helper && !helper.proc.killed && helper.proc.exitCode === null) return helper;
  if (!building) building = buildHelper().finally(() => { building = null; });
  await building;
  const proc = spawn(INPUT_EXE, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const h = { proc, queue: [], buf: '' };
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    h.buf += d;
    let i;
    while ((i = h.buf.indexOf('\n')) >= 0) {
      const line = h.buf.slice(0, i).trim();
      h.buf = h.buf.slice(i + 1);
      const w = h.queue.shift();
      if (!w) continue;
      clearTimeout(w.timer);
      if (line.startsWith('ok')) w.resolve(line.slice(3));
      else w.reject(new Error(line.replace(/^err\s*/, '')));
    }
  });
  const fail = () => {
    if (helper === h) helper = null;
    for (const w of h.queue.splice(0)) { clearTimeout(w.timer); w.reject(new Error('the input helper stopped.')); }
  };
  proc.on('exit', fail);
  proc.on('error', e => { log('input helper error', e.message); fail(); });
  helper = h;
  return h;
}

async function runInput(line) {
  const h = await startHelper();
  return new Promise((resolve, reject) => {
    const w = { resolve, reject };
    w.timer = setTimeout(() => {
      reject(new Error('the input helper did not answer within 10 s.'));
      try { h.proc.kill(); } catch (e) { /* gone */ }
    }, 10000);
    h.queue.push(w);
    h.proc.stdin.write(line.replace(/[\r\n]/g, ' ') + '\n');
  });
}

function onExtensionMessage(msg) {
  if (msg.type === 'input') {
    runInput(String(msg.line || '')).then(
      r => sendToExtension({ type: 'input-result', rid: msg.rid, result: r }),
      e => sendToExtension({ type: 'input-result', rid: msg.rid, error: String(e.message || e) }));
    return;
  }
  if (msg.type === 'hello') {
    extVersion = msg.version;
    log('extension connected, version', msg.version);
    // FIREFOX_BRIDGE_IDLE_MS (tests only) shortens the add-on's 15 min idle tab cleanup.
    const idle = Number(process.env.FIREFOX_BRIDGE_IDLE_MS);
    const ack = { type: 'hello-ack', activityLog: ACTIVITY };
    if (idle > 0) ack.idleCloseMs = idle;
    // FIREFOX_BRIDGE_ACT_WINDOW_MS (tests only) shortens the window in which a file load counts as asked for.
    const actWindow = Number(process.env.FIREFOX_BRIDGE_ACT_WINDOW_MS);
    if (actWindow > 0) ack.actWindowMs = actWindow;
    // Tests only (taken only by a temporarily loaded add-on): a read-only policy.
    if (process.env.FIREFOX_BRIDGE_TEST_POLICY) {
      try { ack.testPolicy = JSON.parse(process.env.FIREFOX_BRIDGE_TEST_POLICY); } catch (e) { /* ignore */ }
    }
    sendToExtension(ack);
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  const s = p.sock.session || {};
  // wait with a condition reaches the add-on as wait_for: logged by the tool's name.
  const entry = { t: new Date(p.t0).toISOString(), ms: Date.now() - p.t0, session: s.label || '', tool: p.method === 'wait_for' ? 'wait' : p.method };
  if (p.params.tabId != null) entry.tab = p.params.tabId;
  if (msg.site) entry.site = msg.site;
  const args = argSummary(entry.tool, p.params);
  if (Object.keys(args).length) entry.args = args;
  if (msg.error != null) entry.error = String(msg.error).slice(0, 200);
  else {
    entry.ok = true;
    entry.out = resultSize(msg.result);
    if (msg.result && typeof msg.result === 'object' && Array.isArray(msg.result.files)) entry.files = msg.result.files.map(f => f.file);
    if (msg.result && typeof msg.result === 'object' && msg.result.download) entry.files = [msg.result.file];
  }
  activity(entry);
  reply(p.sock, msg.error != null ? { id: p.id, error: msg.error } : { id: p.id, result: msg.result });
}

const server = net.createServer(sock => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onClientLine(sock, line);
    }
  });
  sock.on('close', () => {
    for (const [k, v] of pending) if (v.sock === sock) pending.delete(k);
  });
  sock.on('error', () => {});
});

server.on('error', e => {
  log('pipe error', e.code || '', e.message);
  if (e.code === 'EADDRINUSE') {
    // Another Firefox profile/instance owns the pipe. Try again later.
    setTimeout(() => server.listen(PIPE), 5000);
  }
});

server.listen(PIPE, () => {
  log('listening on', PIPE);
  // Tells MCP servers this host answers bridge.challenge; from now on they
  // send the token only to a pipe owner that proved itself first (see
  // mcp/server.js). In the token's folder, which Low-integrity code and
  // other users cannot write to.
  try { fs.writeFileSync(path.join(path.dirname(TOKEN_FILE), 'host-proves-first'), '1\n'); } catch (e) { log('could not write host-proves-first', e.message); }
});
