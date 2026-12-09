// Parity between what is advertised and what exists. Run: node test/parity.mjs
// The classes of bug this catches: a tool advertised with no mapping (answers "unknown
// tool"), a mapping with no handler (hangs or crashes), an argument named for the wire
// envelope (the `type` collision), and a README table that drifts from the source.
import fs from 'node:fs';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const ext = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');

const tools = [...server.matchAll(/\{ name: '(pi_[a-z_]+)'/g)].map((m) => m[1]);
const mapped = [...server.matchAll(/(pi_[a-z_]+): '\w+'/g)].map((m) => m[1]);
const handled = [...server.matchAll(/'(pi_[a-z_]+)'/g)].map((m) => m[1]);
const localBlock = server.split('HANDLED_HERE = [')[1].split(']')[0];
const local = [...localBlock.matchAll(/'(pi_[a-z_]+)'/g)].map((m) => m[1]);
const commands = [...server.matchAll(/(?:pi_[a-z_]+): '(\w+)'/g)].map((m) => m[1]);
const cases = new Set([...ext.matchAll(/case '(\w+)':/g)].map((m) => m[1]));

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

check('every advertised tool is mapped or handled locally',
  tools.every((t) => mapped.includes(t) || local.includes(t)),
  JSON.stringify(tools.filter((t) => !mapped.includes(t) && !local.includes(t))));

check('every mapping has a case in the dispatcher',
  commands.every((c) => cases.has(c)),
  JSON.stringify(commands.filter((c) => !cases.has(c))));

check('no command is mapped twice',
  new Set(mapped).size === mapped.length, mapped.join(','));

// `type` is the command name on the wire; an argument of that name would overwrite it
const schemas = server.split('const TOOLS = [')[1].split('\n];')[0];
check('no tool takes an argument named type',
  !/[,\s{]type: \{/.test(schemas.split('const COMMAND')[0].replace(/type: 'object'/g, '')),
  'an argument called type would clobber the command name');

// only the generated block counts: behaviour tables elsewhere in the README also name
// tools, and harvesting those let a ghost row hide among them
const block = readme.slice(readme.indexOf('<!-- tools:start -->'), readme.indexOf('<!-- tools:end -->'));
const advertised = [...block.matchAll(/^\| `(pi_[a-z_]+)`/gm)].map((m) => m[1]);
const missing = tools.filter((t) => !advertised.includes(t));
const extra = [...new Set(advertised)].filter((t) => !tools.includes(t));
check('the README table lists every tool and no ghost', missing.length === 0 && extra.length === 0,
  `missing ${JSON.stringify(missing)} extra ${JSON.stringify(extra)}`);

import { execFileSync } from 'node:child_process';
try {
  execFileSync(process.execPath, [new URL('../docs.mjs', import.meta.url).pathname, '--check'], { stdio: 'pipe' });
  check('the generated tool table matches the source byte for byte', true, '');
} catch (e) {
  check('the generated tool table matches the source byte for byte', false, String(e.stderr || e.message).slice(0, 200));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
