#!/usr/bin/env node
// Generate the tool list in README.md from server.mjs, so the count and the names
// cannot drift from the code. Run: node tools/pi-bridge/docs.mjs
import fs from 'node:fs';

const src = fs.readFileSync(new URL('server.mjs', import.meta.url), 'utf8');
const block = src.slice(src.indexOf('const TOOLS = ['), src.indexOf('];', src.indexOf('const TOOLS = [')));
const tools = [...block.matchAll(/name:\s*'(pi_[a-z_]+)'[\s\S]*?description:\s*'((?:[^'\\]|\\.)*)'/g)]
  .map(([, name, desc]) => ({ name, desc: desc.replace(/\\'/g, "'").replace(/\s+/g, ' ').trim() }));

if (!tools.length) { console.error('no tools parsed'); process.exit(1); }

const lines = [
  `<!-- generated from server.mjs by docs.mjs; do not edit by hand -->`,
  `**${tools.length} tools.**`,
  '',
  '_Rows are abridged to their first 150 characters and can stop mid-word; the full description of each tool is the one the server itself publishes._',
  '',
  '| Tool | What it does |',
  '|---|---|',
  ...tools.map((t) => `| \`${t.name}\` | ${t.desc.replace(/\|/g, '\\|').slice(0, 150)} |`),
];

const readme = new URL('README.md', import.meta.url);
const original = fs.readFileSync(readme, 'utf8');
const START = '<!-- tools:start -->', END = '<!-- tools:end -->';
if (!original.includes(START)) { console.error('README has no tools:start marker'); process.exit(1); }
let text = original.slice(0, original.indexOf(START) + START.length) + '\n' + lines.join('\n') + '\n' + original.slice(original.indexOf(END));
// the count in the opening paragraph is generated as well: it said 56 for a day after the 57th
// tool landed, because only the table was compared (2026-12-11)
const OPENING = /\*\*\d+ tools\.\*\*(?= Everything measured below)/;
if (!OPENING.test(text)) { console.error('README has no tool count in its opening paragraph'); process.exit(1); }
text = text.replace(OPENING, `**${tools.length} tools.**`);

// --check: fail when the README is not what this would write, so a drifted description
// or a hand-edited row cannot pass as generated
if (process.argv.includes('--check')) {
  if (text !== original) { console.error('README tool table or tool count differs from the source: run node docs.mjs'); process.exit(1); }
  console.log(`README tool table and count match the source (${tools.length} tools)`);
  process.exit(0);
}
fs.writeFileSync(readme, text);
console.log(`wrote ${tools.length} tools into README.md`);
