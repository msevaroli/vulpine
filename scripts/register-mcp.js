'use strict';
// Adds (or removes with --remove) the "firefox" MCP server in Claude Code's
// user config (~/.claude.json), so every Claude Code session can use it.
// A backup is written next to the file first.

const fs = require('fs');
const os = require('os');
const path = require('path');

const cfgPath = path.join(os.homedir(), '.claude.json');
const remove = process.argv.includes('--remove');
const serverJs = path.resolve(__dirname, '..', 'mcp', 'server.js');

const raw = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '{}';
const cfg = JSON.parse(raw);
fs.writeFileSync(cfgPath + '.bak-vulpine', raw);

cfg.mcpServers = cfg.mcpServers || {};
if (remove) {
  delete cfg.mcpServers.firefox;
  console.log('Removed "firefox" from', cfgPath);
} else {
  cfg.mcpServers.firefox = { type: 'stdio', command: process.execPath, args: [serverJs], env: {} };
  console.log('Registered "firefox" MCP server in', cfgPath, '->', serverJs);
}
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
