'use strict';
// Claude Code PreToolUse hook for mcp__firefox__batch.
// A batch can hold any bridge tool, so a plain allow rule for it would let
// clicks, typing and javascript_exec run without asking. This hook approves a
// batch only when EVERY step is one of the read-only tools that
// scripts/allow-tools.js already allows on their own; any other batch gets no
// decision from it, so Claude Code asks as usual.
//
// Registered in ~/.claude/settings.json (hooks.PreToolUse) by scripts/allow-tools.js.

const READ_ONLY = new Set(['tabs_list', 'read_page', 'find', 'get_page_text', 'screenshot', 'read_console', 'read_network', 'wait']);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { raw += d; });
process.stdin.on('end', () => {
  let input;
  try { input = JSON.parse(raw); } catch (e) { return; } // no decision: normal prompt
  if (input.tool_name !== 'mcp__firefox__batch') return;
  const actions = input.tool_input && input.tool_input.actions;
  if (!Array.isArray(actions) || !actions.length) return;
  const names = actions.map(a => String(a && a.name || '').replace(/^mcp__firefox__/, ''));
  if (!names.every(n => READ_ONLY.has(n))) return;
  // A read that writes a file (screenshot {save_to}) is not read-only: such a
  // batch gets the normal prompt (2026-12-07 security review).
  const writes = a => { const i = a && (a.input || a.arguments || a.args); return !!(i && typeof i === 'object' && i.save_to != null && i.save_to !== false && i.save_to !== ''); };
  if (actions.some(writes)) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: `Firefox batch of read-only steps only (${[...new Set(names)].join(', ')})`,
    },
  }));
});
