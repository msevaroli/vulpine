#!/usr/bin/env node
'use strict';
// Installer for Vulpine's local parts, run with npx:
//
//   npx vulpine-mcp install [--allow-read-only | --skip-allow] [--skip-mcp]
//   npx vulpine-mcp uninstall
//   npx vulpine-mcp serve        (the MCP server on stdio, for MCP clients)
//
// install copies the native host and the MCP server to %LOCALAPPDATA%\Vulpine\app
// (npx's own cache can be cleared at any time), registers the native host for
// Firefox under HKCU (no admin rights) and adds the "firefox" MCP server to
// Claude Code's user config. Running it again updates the files in place and
// keeps the activity log and saved recipes. The add-on itself comes from
// addons.mozilla.org.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync, spawnSync } = require('child_process');

const PKG = path.resolve(__dirname, '..');
const HOST_NAME = 'firefox_claude_bridge'; // the name the add-on asks Firefox for
const REG_KEY = process.env.VULPINE_REG_KEY || `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`; // tests use their own
const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const APP = path.join(LOCAL, 'Vulpine', 'app');
const REPO = 'https://github.com/msevaroli/vulpine';
// Files copied to APP. Logs, recipes and the compiled input.exe there are left alone.
const FILES = [
  'extension/manifest.json',
  'host/bridge.js', 'host/input.cs',
  'mcp/server.js', 'mcp/tools.js', 'mcp/icon-vulpine.png',
  'scripts/register-mcp.js', 'scripts/allow-tools.js', 'scripts/batch-readonly-hook.js',
];
const READ_ONLY = 'tabs_list, read_page, find, get_page_text, screenshot, read_console, read_network, wait, request_user';

const args = process.argv.slice(2);
const cmd = args.find(a => !a.startsWith('-')) || 'help';
const flag = f => args.includes(f);

function fail(msg) { console.error(`\nvulpine: ${msg}`); process.exit(1); }
function node(script, ...rest) {
  const r = spawnSync(process.execPath, [script, ...rest], { stdio: 'inherit' });
  return r.status;
}
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(question, a => { rl.close(); resolve(a); }));
}
function regValue() {
  try {
    const out = execFileSync('reg', ['query', REG_KEY, '/ve'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/REG_SZ\s+(.+)/);
    return m ? m[1].trim() : '';
  } catch (e) { return ''; }
}

function checkPlatform() {
  if (process.platform !== 'win32') fail('Vulpine runs on Windows only for now (named pipes, the registry and SendInput).');
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) fail(`Node.js 22 or newer is needed (this is ${process.versions.node}).`);
}

async function install() {
  checkPlatform();

  // 1. files
  for (const f of FILES) {
    const to = path.join(APP, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(PKG, f), to);
  }
  console.log(`Files: ${APP}`);

  // 2. launcher + native-messaging manifest (only the add-on's own ID may start the host)
  const hostDir = path.join(APP, 'host');
  const bat = path.join(hostDir, 'bridge.bat');
  fs.writeFileSync(bat, `@echo off\r\n"${process.execPath}" "%~dp0bridge.js" %*\r\n`, 'ascii');
  const extId = JSON.parse(fs.readFileSync(path.join(APP, 'extension', 'manifest.json'), 'utf8')).browser_specific_settings.gecko.id;
  const manifestPath = path.join(hostDir, `${HOST_NAME}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify({
    name: HOST_NAME,
    description: 'Vulpine: bridge between AI agents and Firefox',
    path: bat,
    type: 'stdio',
    allowed_extensions: [extId],
  }, null, 2));

  // 3. registry (per user)
  const before = regValue();
  if (before && path.resolve(before) !== path.resolve(manifestPath)) console.log(`Replacing the registration that pointed to ${before}`);
  execFileSync('reg', ['add', REG_KEY, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], { stdio: 'ignore' });
  if (path.resolve(regValue() || '.') !== path.resolve(manifestPath)) {
    fail(`could not read back ${REG_KEY}. Run this in your own terminal, not a sandboxed tool shell.`);
  }
  console.log(`Native host: ${REG_KEY}`);

  // 4. Claude Code MCP server + optional allowlist for the read-only tools
  if (!flag('--skip-mcp')) {
    if (node(path.join(APP, 'scripts', 'register-mcp.js')) !== 0) fail('registering the MCP server failed (see above).');
    const allow = path.join(APP, 'scripts', 'allow-tools.js');
    if (!flag('--skip-allow') && node(allow, '--check') === 1) {
      let yes = flag('--allow-read-only');
      if (!yes && process.stdin.isTTY) {
        console.log('\nClaude Code asks before every tool call that is not allowlisted. Allow the read-only ones without asking?');
        console.log(`  ${READ_ONLY}`);
        console.log('  (clicks, typing, navigation, javascript_exec, uploads and history_search keep asking)');
        yes = /^(y|yes)$/i.test((await ask('Allow them? [y/N] ')).trim());
      }
      if (yes) node(allow);
      else console.log(`Left the allowlist as it is (later: node "${allow}").`);
    }
  }

  console.log(`
Done. Next:
  1. Install the Vulpine add-on in Firefox: search "Vulpine" on addons.mozilla.org,
     or take the signed .xpi from ${REPO}/releases/latest
  2. Start a new Claude Code session and ask "list my Firefox tabs".
Run this command again after updating Node.js or to update Vulpine.`);
}

function uninstall() {
  checkPlatform();
  try { execFileSync('reg', ['delete', REG_KEY, '/f'], { stdio: 'ignore' }); console.log(`Removed ${REG_KEY}`); }
  catch (e) { console.log('The native host was not registered.'); }
  const dir = fs.existsSync(path.join(APP, 'scripts')) ? APP : PKG;
  node(path.join(dir, 'scripts', 'register-mcp.js'), '--remove');
  node(path.join(dir, 'scripts', 'allow-tools.js'), '--remove');
  console.log(`\nKept ${path.dirname(APP)} (activity log, recipes, pipe token); delete it if you want them gone.`);
  console.log('Remove the add-on itself in about:addons.');
}

// serve: the MCP server itself over stdio, for MCP clients that start servers
// from a registry entry (`npx vulpine-mcp serve`). It runs the copy that
// `install` put in APP (same version as the native host) when there is one.
// Nothing but the MCP protocol may go to stdout here.
function serve() {
  const installed = path.join(APP, 'mcp', 'server.js');
  const server = fs.existsSync(installed) ? installed : path.join(PKG, 'mcp', 'server.js');
  if (process.platform === 'win32' && !regValue()) {
    console.error('vulpine: the native host is not registered yet; run "npx vulpine-mcp install" once, and install the Vulpine add-on in Firefox.');
  }
  require(server);
}

if (cmd === 'install') install().catch(e => fail(e.message));
else if (cmd === 'uninstall') uninstall();
else if (cmd === 'serve') serve();
else {
  console.log(`Vulpine: lets AI agents like Claude Code use your real Firefox.

  npx vulpine-mcp install      set up the native host and the "firefox" MCP server
      --allow-read-only        allowlist the read-only tools without asking
      --skip-allow             don't ask about the allowlist
      --skip-mcp               only register the native host
  npx vulpine-mcp uninstall    undo it (the add-on stays; remove it in about:addons)
  npx vulpine-mcp serve        run the MCP server on stdio (what MCP clients start)

${REPO}`);
}
