'use strict';
// Adds the bridge's read-only tools to Claude Code's permission allowlist
// (permissions.allow in ~/.claude/settings.json), so reading a page, finding
// an element, a screenshot or a wait no longer stops for an approval prompt.
// Actions (click, type, navigate, javascript_exec, ...) keep asking, and so does
// history_search (your browsing history). A backup is written next to the file.
//
// batch can hold actions too, so it is not a plain allow rule: a PreToolUse
// hook (scripts/batch-readonly-hook.js) approves a batch only when every step
// is one of the read-only tools; a batch with any action in it still asks.
//
//   node scripts/allow-tools.js            add the missing ones
//   node scripts/allow-tools.js --check    only say which are missing (exit 1 if any)
//   node scripts/allow-tools.js --remove   take them out again

const fs = require('fs');
const os = require('os');
const path = require('path');

// request_user only waits for the user (a CAPTCHA or 2FA hand-over): asking
// for approval before Claude may ask the user for help would be pointless.
// download is left out on purpose: each file is approved.
const TOOLS = ['tabs_list', 'read_page', 'find', 'get_page_text', 'screenshot', 'read_console', 'read_network', 'wait', 'request_user'];
const RULES = TOOLS.map(t => `mcp__firefox__${t}`);
const HOOK_MATCHER = 'mcp__firefox__batch';
const HOOK_SCRIPT = path.join(__dirname, 'batch-readonly-hook.js');
const HOOK_COMMAND = `node "${HOOK_SCRIPT}"`;
const isOurHook = h => h && typeof h.command === 'string' && h.command.includes('batch-readonly-hook.js');

const file = process.env.CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json');
const check = process.argv.includes('--check');
const remove = process.argv.includes('--remove');

const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
let cfg;
try { cfg = JSON.parse(raw); } catch (e) {
  console.error(`${file} is not valid JSON (${e.message}); left unchanged.`);
  process.exit(2);
}
const perms = cfg.permissions = cfg.permissions || {};
const allow = perms.allow = Array.isArray(perms.allow) ? perms.allow : [];
const missing = RULES.filter(r => !allow.includes(r));

const hooks = cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : null;
const pre = hooks && Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
const hookEntry = () => pre.find(m => m && m.matcher === HOOK_MATCHER && Array.isArray(m.hooks) && m.hooks.some(isOurHook));
const hookCurrent = () => { const m = hookEntry(); return !!(m && m.hooks.some(h => isOurHook(h) && h.command === HOOK_COMMAND)); };

if (check) {
  const parts = [];
  if (missing.length) parts.push(`Not allowed yet: ${missing.join(', ')}`);
  if (!hookCurrent()) parts.push('The read-only batch hook is not installed (or points to another folder).');
  console.log(parts.length ? parts.join('\n') : 'All read-only Firefox tools are allowed, and read-only batches too.');
  process.exit(parts.length ? 1 : 0);
}

let changed = 0;
if (remove) {
  const before = allow.length;
  perms.allow = allow.filter(r => !RULES.includes(r));
  changed = before - perms.allow.length;
  if (hooks && Array.isArray(hooks.PreToolUse)) {
    const kept = [];
    for (const m of hooks.PreToolUse) {
      if (m && Array.isArray(m.hooks) && m.hooks.some(isOurHook)) {
        const rest = m.hooks.filter(h => !isOurHook(h));
        changed++;
        if (rest.length) kept.push({ ...m, hooks: rest });
      } else kept.push(m);
    }
    hooks.PreToolUse = kept;
    if (!kept.length) delete hooks.PreToolUse;
    if (!Object.keys(hooks).length) delete cfg.hooks;
  }
  console.log(changed ? `Removed the Firefox read-only rules and batch hook from ${file}` : 'None of the rules were there.');
} else {
  allow.push(...missing);
  changed = missing.length;
  if (missing.length) console.log(`Allowed without asking: ${missing.join(', ')} (in ${file})`);
  if (!hookCurrent()) {
    cfg.hooks = hooks || {};
    // Drop a stale copy (e.g. the project folder moved), then add the current one.
    const list = (Array.isArray(cfg.hooks.PreToolUse) ? cfg.hooks.PreToolUse : [])
      .map(m => (m && Array.isArray(m.hooks) && m.hooks.some(isOurHook) ? { ...m, hooks: m.hooks.filter(h => !isOurHook(h)) } : m))
      .filter(m => !(m && Array.isArray(m.hooks) && !m.hooks.length));
    list.push({ matcher: HOOK_MATCHER, hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 10 }] });
    cfg.hooks.PreToolUse = list;
    changed++;
    console.log(`Read-only batches allowed too (PreToolUse hook: ${HOOK_SCRIPT}). A batch with any action in it still asks.`);
  }
  if (!changed) console.log('All read-only Firefox tools and read-only batches were already allowed.');
}
if (changed) {
  if (fs.existsSync(file)) fs.writeFileSync(file + '.bak-vulpine', raw);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
}
