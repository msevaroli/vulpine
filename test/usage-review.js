'use strict';
// Real-use review of the Firefox bridge: what Claude sessions actually did with
// it, from their transcripts (~/.claude/projects/**/*.jsonl) and the host's
// activity log (host/activity.jsonl). Prints a Markdown report. This is the
// script behind test/bench-results/usage-review-2026-12-01.md (first done by
// hand with a one-off parser).
//
//   node test/usage-review.js [--since 2026-12-01T23:11Z] [--until ...]
//                             [--exclude <session id prefix> ...] [--only <prefix> ...]
//                             [--errors 40] [--out report.md]
//
// --since defaults to 3 days ago. Sessions are named by project folder and the
// first 8 characters of the session id. Batch steps are counted one by one.

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const opts = name => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const SINCE = new Date(opt('--since', new Date(Date.now() - 3 * 864e5).toISOString())).toISOString();
const UNTIL = new Date(opt('--until', '2999-01-01')).toISOString();
const EXCLUDE = opts('--exclude');
const ONLY = opts('--only');
const MAX_ERRORS = Number(opt('--errors', 40));
const OUT = opt('--out', null);
const PREFIX = 'mcp__firefox__';

// The live tool schemas, to spot parameters the tools do not have.
let SCHEMAS = {};
let ALIASES = {}; // accepted names from other browser tools, e.g. wait {duration}
try {
  const t = require(path.join(ROOT, 'mcp', 'tools.js'));
  for (const tool of t.TOOLS) SCHEMAS[tool.name] = new Set(Object.keys(tool.inputSchema.properties || {}));
  ALIASES = t.PARAM_ALIASES || {};
} catch (e) { /* older layout: no parameter check */ }

// ---------------------------------------------------------------- transcripts
function* walk(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.jsonl')) yield p;
  }
}

function textOf(content) {
  if (typeof content === 'string') return { text: content, images: 0 };
  let text = '', images = 0;
  for (const b of content || []) {
    if (b.type === 'text') text += (text ? '\n' : '') + b.text;
    else if (b.type === 'image') images++;
  }
  return { text, images };
}

const calls = [];
const seen = new Set();
const projects = path.join(os.homedir(), '.claude', 'projects');
for (const file of walk(projects)) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
  if (!raw.includes('"name":"' + PREFIX)) continue;
  const rel = path.relative(projects, file);
  const project = rel.split(path.sep)[0].replace(/^C--Users-[^-]+-Downloads-Projects-?/, '') || 'Projects';
  const id = path.basename(file, '.jsonl').replace(/^agent-/, 'sub-');
  const session = `${project} ${id.slice(0, 8)}`;
  if (EXCLUDE.some(x => id.startsWith(x)) || (ONLY.length && !ONLY.some(x => id.startsWith(x)))) continue;
  const pending = new Map();
  for (const line of raw.split('\n')) {
    if (!line.includes('tool_')) continue;
    let d;
    try { d = JSON.parse(line); } catch (e) { continue; }
    const c = d.message && d.message.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b.type === 'tool_use' && String(b.name).startsWith(PREFIX)) {
        pending.set(b.id, { session, tool: b.name.slice(PREFIX.length), input: b.input || {}, t0: d.timestamp });
      } else if (b.type === 'tool_result' && pending.has(b.tool_use_id)) {
        const r = pending.get(b.tool_use_id);
        pending.delete(b.tool_use_id);
        if (!r.t0 || r.t0 < SINCE || r.t0 > UNTIL) continue;
        // Forked and resumed transcripts repeat calls: count each once.
        const key = r.t0 + JSON.stringify(r.input).slice(0, 200);
        if (seen.has(key)) continue;
        seen.add(key);
        const { text, images } = textOf(b.content);
        r.error = !!b.is_error;
        r.text = text;
        r.chars = text.length;
        r.images = images;
        r.secs = d.timestamp ? (new Date(d.timestamp) - new Date(r.t0)) / 1000 : null;
        calls.push(r);
      }
    }
  }
}
calls.sort((a, b) => (a.t0 < b.t0 ? -1 : 1));

// Each call as its steps (a batch's actions one by one).
const steps = [];
for (const c of calls) {
  const acts = c.tool === 'batch' ? (c.input.actions || []).map(a => ({ name: a && a.name, input: (a && a.input) || {} })) : [{ name: c.tool, input: c.input }];
  acts.forEach((a, i) => steps.push({ ...a, call: c, first: i === 0 }));
}

// ---------------------------------------------------------------- numbers
const count = (arr, f) => { const m = new Map(); for (const x of arr) { const k = f(x); if (k == null) continue; m.set(k, (m.get(k) || 0) + 1); } return [...m].sort((a, b) => b[1] - a[1]); };
const isCond = i => ['text', 'gone_text', 'selector', 'url_contains'].some(k => i[k] != null && i[k] !== '');
const fixedWaits = steps.filter(s => s.name === 'wait' && !isCond(s.input));
const sleepSecs = fixedWaits.reduce((n, s) => n + Math.min(30, Number(s.input.seconds ?? s.input.duration ?? 1) || 1), 0);
const before = new Map();
for (let i = 0; i < steps.length; i++) {
  if (steps[i].name !== 'wait' || isCond(steps[i].input)) continue;
  const prev = !steps[i].first || (i > 0 && steps[i - 1].call.session === steps[i].call.session) ? steps[i - 1] : null;
  const k = prev ? prev.name : '(start)';
  before.set(k, (before.get(k) || 0) + 1);
}
const pairs = count(steps.slice(1).map((s, i) => [steps[i], s]).filter(([a, b]) => a.call.session === b.call.session), ([a, b]) => `${a.name} → ${b.name}`);
const unknown = [];
const aliased = [];
for (const s of steps) {
  const known = SCHEMAS[s.name];
  if (!known) { if (Object.keys(SCHEMAS).length) unknown.push(`${s.name} (no such tool)`); continue; }
  for (const k of Object.keys(s.input)) {
    if (known.has(k) || k === 'action_summary') continue;
    // An accepted alias is drift worth counting, but not an unknown parameter.
    if ((ALIASES[s.name] || {})[k]) aliased.push(`${s.name}.${k}`);
    else unknown.push(`${s.name}.${k}`);
  }
}
const used = (tool, key) => steps.filter(s => (!tool || s.name === tool) && s.input[key] != null).length;
const clicks = steps.filter(s => s.name === 'click' || s.name === 'hover');
const jsSteps = steps.filter(s => s.name === 'javascript_exec');
const jsKind = code => {
  const k = [];
  if (/setTimeout|sleep\(/.test(code)) k.push('sleep');
  if (/\bfetch\(|XMLHttpRequest/.test(code)) k.push('fetch');
  if (/wrappedJSObject/.test(code)) k.push('page objects');
  if (/\.click\(\)|dispatchEvent/.test(code)) k.push('clicks in JS');
  return k.join(' + ') || 'DOM read/other';
};
// Reports end up in docs: never print a URL's query or fragment (tokens,
// JWTs and e-mail addresses ride there; a desk widget URL did in the first run).
const redact = s => String(s)
  .replace(/(https?:\/\/[^\s"'`?#|]+)[?#][^\s"'`|]*/g, '$1?…')
  .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}/g, '<jwt>')
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
const errorLike = c => c.error || /(^|\| )Error:|\bError: |did not answer|Timed out|not run\b/.test(c.text.slice(0, 1500));

// ---------------------------------------------------------------- activity log
let activity = [];
try {
  activity = fs.readFileSync(path.join(ROOT, 'host', 'activity.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
    .filter(r => r && r.t >= SINCE && r.t <= UNTIL);
} catch (e) { /* no log */ }

// ---------------------------------------------------------------- report
const md = [];
const p = s => md.push(s);
const table = (head, rows) => { p(`| ${head.join(' | ')} |`); p(`|${head.map(() => '---').join('|')}|`); for (const r of rows) p(`| ${r.join(' | ')} |`); p(''); };
const tok = n => `~${Math.round(n / 4 / 1000)}k`;

p(`# Firefox bridge real-use review, ${SINCE.slice(0, 16)} to ${UNTIL < '2999' ? UNTIL.slice(0, 16) : 'now'} (UTC)`);
p('');
p(`*Generated by \`node test/usage-review.js\` on ${new Date().toISOString().slice(0, 16)}Z.*`);
p('');
p(`**${calls.length} calls, ${steps.length} steps** (batches opened up) in ${new Set(calls.map(c => c.session)).size} sessions; ${calls.reduce((n, c) => n + c.chars, 0).toLocaleString('en')} chars of text (${tok(calls.reduce((n, c) => n + c.chars, 0))} tokens) and ${calls.reduce((n, c) => n + c.images, 0)} images.`);
p('');
p('## Sessions');
table(['Session', 'Calls', 'Steps', 'First', 'Last'], count(calls, c => c.session).map(([s, n]) => {
  const cs = calls.filter(c => c.session === s);
  return [s, n, steps.filter(x => x.call.session === s).length, cs[0].t0.slice(5, 16), cs[cs.length - 1].t0.slice(5, 16)];
}));
p('## Steps by tool');
table(['Tool', 'Steps', 'Top-level calls', 'Errors', 'Text chars', 'Images'], count(steps, s => s.name).map(([t, n]) => {
  const top = calls.filter(c => c.tool === t);
  return [t, n, top.length, top.filter(errorLike).length, top.reduce((x, c) => x + c.chars, 0), top.reduce((x, c) => x + c.images, 0)];
}));
p('## Waiting');
p(`* Fixed \`wait\`: **${fixedWaits.length} steps, ${sleepSecs.toFixed(0)} s of sleeping**. Before them: ${[...before].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`);
p(`* Condition \`wait\`: ${steps.filter(s => s.name === 'wait' && isCond(s.input)).length}. \`wait_for\` on actions: ${used(null, 'wait_for')}. \`javascript_exec\` with \`poll\`: ${used('javascript_exec', 'poll')}, with \`timeout\`: ${used('javascript_exec', 'timeout')}.`);
p(`* Built-in browser names, accepted as aliases: ${count(aliased, x => x).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`);
p('');
p('## Habits worth a look');
p(`* Clicks and hovers: ${clicks.filter(s => s.input.coordinate).length} by coordinate, ${clicks.filter(s => s.input.ref).length} by ref, ${clicks.filter(s => s.input.name).length} by name.`);
p(`* \`type\` with \`newline\`: ${used('type', 'newline')}, with \`submit\`: ${used('type', 'submit')}. \`type → key\` pairs: ${(pairs.find(([k]) => k === 'type → key') || [0, 0])[1]}.`);
p(`* \`tabs_close → tabs_create\` within a session: ${(pairs.find(([k]) => k === 'tabs_close → tabs_create') || [0, 0])[1]}.`);
p(`* \`javascript_exec\`: ${count(jsSteps, s => jsKind(String(s.input.code || ''))).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`);
p(`* Parameters the tools do not have: ${count(unknown, x => x).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}.`);
p('');
p('## Most common step pairs');
table(['Pair', 'Count'], pairs.slice(0, 15));
p(`## Errors and refusals (first ${MAX_ERRORS})`);
const errs = calls.filter(errorLike);
table(['When', 'Session', 'Tool', 'Input', 'Reply'], errs.slice(0, MAX_ERRORS).map(c => [
  c.t0.slice(5, 19), c.session, c.tool,
  '`' + redact(JSON.stringify(c.input)).replace(/[|`]/g, ' ').slice(0, 140) + '`',
  redact(c.text).replace(/\s+/g, ' ').replace(/[|]/g, '/').replace(/^.*?((?:\[\d+\/\d+\] \w+: )?Error:|Timed out|did not answer)/, '$1').slice(0, 220),
]));
if (activity.length) {
  p('## Activity log (bridge side, all sessions)');
  const bySession = count(activity, r => r.session || '(none)');
  p(`${activity.length} commands: ${bySession.map(([s, n]) => `${s} ${n}`).join(', ')}.`);
  p('');
  table(['Tool', 'Commands', 'Errors', 'Bridge s', 'p50 ms', 'p90 ms'], count(activity, r => r.tool).map(([t, n]) => {
    const rs = activity.filter(r => r.tool === t);
    const ms = rs.map(r => r.ms || 0).sort((a, b) => a - b);
    return [t, n, rs.filter(r => r.ok === false || r.error).length, Math.round(ms.reduce((a, b) => a + b, 0) / 1000), ms[Math.floor(ms.length / 2)], ms[Math.floor(ms.length * 0.9)]];
  }));
}

const out = md.join('\n');
if (OUT) { fs.writeFileSync(OUT, out); console.log(`Wrote ${OUT}`); } else process.stdout.write(out + '\n');
