'use strict';
// Measures browser tool calls as Claude Code actually saw them, from a session
// transcript (~/.claude/projects/<project>/<session>.jsonl).
//
//   node test/transcript-stats.js <session.jsonl> [toolPrefix ...]
//
// Default prefixes: mcp__firefox__ and mcp__Claude_Browser__.
// For each tool call: latency = tool_result timestamp - tool_use message timestamp
// (includes Claude Code's own MCP overhead, excludes model thinking time), text
// size, and for images the size Claude Code stored after its own downscaling
// (it records "original WxH, displayed at WxH" when it shrinks an image).

const fs = require('fs');

const file = process.argv[2];
if (!file) { console.error('usage: node test/transcript-stats.js <session.jsonl> [prefix ...]'); process.exit(2); }
const prefixes = process.argv.length > 3 ? process.argv.slice(3) : ['mcp__firefox__', 'mcp__Claude_Browser__'];

function imgDims(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), bytes: buf.length };
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), bytes: buf.length };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return { w: 0, h: 0, bytes: buf.length };
}
const tokensFor = (w, h) => {
  let s = Math.min(1, 2576 / Math.max(w, h));
  if (w * h * s * s > 3.75e6) s = Math.sqrt(3.75e6 / (w * h));
  return Math.min(4784, Math.ceil(Math.round(w * s) * Math.round(h * s) / 750));
};

const uses = new Map();
const rows = [];
for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  let e;
  try { e = JSON.parse(line); } catch (err) { continue; }
  const content = e.message && Array.isArray(e.message.content) ? e.message.content : [];
  for (const c of content) {
    if (c.type === 'tool_use' && prefixes.some(p => c.name.startsWith(p))) {
      uses.set(c.id, { name: c.name, input: c.input, t: Date.parse(e.timestamp) });
    }
    if (c.type === 'tool_result' && uses.has(c.tool_use_id)) {
      const u = uses.get(c.tool_use_id);
      const parts = Array.isArray(c.content) ? c.content : [{ type: 'text', text: String(c.content || '') }];
      let chars = 0, img = null, note = '';
      for (const p of parts) {
        if (p.type === 'text') {
          chars += p.text.length;
          const m = /original (\d+x\d+), displayed at (\d+x\d+)/.exec(p.text);
          if (m) note = `orig ${m[1]} -> ${m[2]}`;
        }
        if (p.type === 'image' && p.source && p.source.data) img = imgDims(p.source.data);
      }
      const brief = JSON.stringify(u.input).replace(/"action_summary":"[^"]*",?/, '').slice(0, 70);
      rows.push({
        tool: u.name.replace(/^mcp__/, ''), input: brief, ms: Date.parse(e.timestamp) - u.t,
        chars, textTok: Math.ceil(chars / 4),
        img: img ? `${img.w}x${img.h}` : '', imgKB: img ? Math.round(img.bytes / 1024) : '',
        imgTok: img ? tokensFor(img.w, img.h) : '', note, error: !!c.is_error,
      });
      uses.delete(c.tool_use_id);
    }
  }
}

console.log('| tool | input | ms | text chars | ~text tok | image as stored | KB | ~img tok | note |');
console.log('|---|---|---:|---:|---:|---|---:|---:|---|');
for (const r of rows) {
  console.log(`| ${r.tool}${r.error ? ' (error)' : ''} | \`${r.input.replace(/\|/g, '/')}\` | ${r.ms} | ${r.chars} | ${r.textTok} | ${r.img} | ${r.imgKB} | ${r.imgTok} | ${r.note} |`);
}
