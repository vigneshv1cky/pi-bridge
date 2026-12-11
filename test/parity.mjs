// Parity between what is advertised and what exists. Run: node test/parity.mjs
// The classes of bug this catches: a tool advertised with no mapping (answers "unknown
// tool"), a mapping with no handler (hangs or crashes), an argument named for the wire
// envelope (the `type` collision), and a README table that drifts from the source.
import fs from 'node:fs';
import path from 'node:path';

const server = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
const ext = fs.readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8');
const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');

const tools = [...server.matchAll(/\{ name: '(pi_[a-z_]+)'/g)].map((m) => m[1]);
const mapped = [...server.matchAll(/(pi_[a-z_]+): '\w+'/g)].map((m) => m[1]);
const localBlock = (server.split('HANDLED_HERE = [')[1] ?? '').split(']')[0];
const local = [...localBlock.matchAll(/'(pi_[a-z_]+)'/g)].map((m) => m[1]);
const commands = [...server.matchAll(/(?:pi_[a-z_]+): '(\w+)'/g)].map((m) => m[1]);
const cases = new Set([...ext.matchAll(/case '(\w+)':/g)].map((m) => m[1]));

const results = [];
const check = (name, ok, detail, note) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  [' + note + ']' : ''}${ok ? '' : '  -> ' + detail}`); };

// only the generated block counts: behaviour tables elsewhere in the README also name
// tools, and harvesting those let a ghost row hide among them
const block = readme.slice(readme.indexOf('<!-- tools:start -->'), readme.indexOf('<!-- tools:end -->'));
const advertised = [...block.matchAll(/^\| `(pi_[a-z_]+)`/gm)].map((m) => m[1]);

// A harvest that comes back empty satisfies every assertion written over it: `[].every(...)`
// is true, `new Set([]).size === 0` is true, and `.filter(...)` over nothing is empty. A tool
// declaration rewritten to double quotes, or an identifier renamed, would therefore disarm
// this suite while it printed PASS. So each check folds its own non-empty precondition into
// `ok`, and a zero names the empty harvest instead of printing an empty list.
const emptied = (entries) => entries.filter(([, count]) => count === 0).map(([label]) => `${label} harvest came back empty`);

const sizes = [['tools', tools.length], ['mappings', mapped.length], ['commands', commands.length],
  ['dispatcher cases', cases.size], ['local handlers', local.length], ['README tool rows', advertised.length]];
const sizeText = sizes.map(([label, n]) => `${label} ${n}`).join(', ');
check('the harvest found tools, mappings, commands and dispatcher cases',
  sizes.every(([, n]) => n > 0),
  `${sizes.filter(([, n]) => n === 0).map(([label]) => label).join(', ')} came back empty; harvested ${sizeText}`,
  sizeText);

const unmapped = tools.filter((t) => !mapped.includes(t) && !local.includes(t));
const unmappedHarvest = emptied([['advertised tool', tools.length], ['mapping', mapped.length], ['local-handler', local.length]]);
check('every advertised tool is mapped or handled locally',
  unmappedHarvest.length === 0 && unmapped.length === 0,
  unmappedHarvest.length ? unmappedHarvest.join('; ') : JSON.stringify(unmapped));

const uncased = commands.filter((c) => !cases.has(c));
const uncasedHarvest = emptied([['command', commands.length], ['dispatcher case', cases.size]]);
check('every mapping has a case in the dispatcher',
  uncasedHarvest.length === 0 && uncased.length === 0,
  uncasedHarvest.length ? uncasedHarvest.join('; ') : JSON.stringify(uncased));

// A case nothing sends is a door with no key: harmless until something finds it. Two of them blanked
// every Pi tab, and one then reloaded the extension, which leaves the worker dead until the owner
// reloads it by hand (found unreachable on 2026-12-10)
const sentDirect = [...server.matchAll(/send\(\{ type: '(\w+)'/g)].map((m) => m[1]);
const sentRaw = [...server.matchAll(/command: \{ type: '(\w+)'/g)].map((m) => m[1]);
const sent = new Set([...commands, ...sentDirect, ...sentRaw]);
const unsent = [...cases].filter((c) => !sent.has(c));
const unsentHarvest = emptied([['dispatcher case', cases.size], ['direct send', sentDirect.length], ['keep-alive send', sentRaw.length]]);
check('every command the worker handles is one the server sends',
  unsentHarvest.length === 0 && unsent.length === 0,
  unsentHarvest.length ? unsentHarvest.join('; ') : `the worker handles ${JSON.stringify(unsent)}, which nothing sends`);

const duplicates = [...new Set(mapped.filter((m, i) => mapped.indexOf(m) !== i))];
const twiceHarvest = emptied([['mapping', mapped.length]]);
check('no command is mapped twice',
  twiceHarvest.length === 0 && duplicates.length === 0,
  twiceHarvest.length ? twiceHarvest.join('; ') : `duplicate mappings: ${duplicates.join(',')}`);

// `type` is the command name on the wire; an argument of that name would overwrite it
const schemas = (server.split('const TOOLS = [')[1] ?? '').split('\n];')[0];
const typeFaults = [];
if (!/\{ name: 'pi_/.test(schemas)) typeFaults.push('the schema block harvest found no tool declaration');
else if (/[,\s{]type: \{/.test(schemas.split('const COMMAND')[0].replace(/type: 'object'/g, ''))) {
  typeFaults.push('an argument called type would clobber the command name');
}
check('no tool takes an argument named type', typeFaults.length === 0, typeFaults.join('; '));

const missing = tools.filter((t) => !advertised.includes(t));
const extra = [...new Set(advertised)].filter((t) => !tools.includes(t));
const readmeHarvest = emptied([['advertised tool', tools.length], ['README tool row', advertised.length]]);
check('the README table lists every tool and no ghost',
  readmeHarvest.length === 0 && missing.length === 0 && extra.length === 0,
  readmeHarvest.length ? readmeHarvest.join('; ') : `missing ${JSON.stringify(missing)} extra ${JSON.stringify(extra)}`);

import { execFileSync } from 'node:child_process';
try {
  execFileSync(process.execPath, [new URL('../docs.mjs', import.meta.url).pathname, '--check'], { stdio: 'pipe' });
  check('the generated tool table matches the source byte for byte', true, '');
} catch (e) {
  check('the generated tool table matches the source byte for byte', false, String(e.stderr || e.message).slice(0, 200));
}

// --- the README's numbers against the newest committed benchmark run ----------
// The benchmark and measured-cost tables are transcribed by hand, so a later edit or a
// new run can leave them quoting numbers no file contains. Compare by position (the
// labels differ), and fail when the table is missing or empty: a comparison over zero
// rows is not a pass.

const resultsDir = new URL('../bench/results/', import.meta.url);
let resultFiles = [];
try {
  resultFiles = fs.readdirSync(resultsDir).filter((f) => /^\d{4}-\d{2}-\d{2}-.+\.json$/.test(f));
} catch { /* an absent directory is reported below, not thrown */ }
// newest first: the date in the name, then the name itself on a tie
resultFiles.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
const runs = resultFiles.map((file) => {
  try {
    const data = JSON.parse(fs.readFileSync(new URL(file, resultsDir), 'utf8'));
    return { file, timings: Array.isArray(data.timings) ? data.timings : null };
  } catch (e) {
    return { file, timings: null, error: String(e.message).slice(0, 120) };
  }
});
const newest = runs[0];
const unreadable = (run) => run.error
  ? `bench/results/${run.file} could not be read: ${run.error}`
  : `bench/results/${run.file} has no timings array`;

const section = (title) => {
  const at = readme.indexOf(`## ${title}`);
  if (at === -1) return '';
  const end = readme.indexOf('\n## ', at + 1);
  return readme.slice(at, end === -1 ? undefined : end);
};
const bench = section('Benchmark');
const cost = section('Measured cost');

const header = '| Row | Median (ms) | Min | Max |';
const rows = [];
if (bench.includes(header)) {
  for (const line of bench.slice(bench.indexOf(header) + header.length).split('\n').slice(1)) {
    const text = line.trim();
    if (!text.startsWith('|')) break;
    if (/^\|[\s\-:|]+\|$/.test(text)) continue; // the |---:|---:| separator
    rows.push(text.slice(1, -1).split('|').map((c) => c.trim()));
  }
}

const round1 = (n) => Number(n.toFixed(1));
const num = (s) => (/^-?\d+(?:\.\d+)?$/.test(s) ? Number(s) : NaN);

// every way the table can disagree with a run, one sentence each; [] means agreement
const tableProblems = (run) => {
  const found = [];
  if (!bench) found.push('the README has no "## Benchmark" section');
  else if (!bench.includes(header)) found.push(`the README has no "${header}" table`);
  else if (rows.length === 0) found.push('the README benchmark table has no data rows');
  if (!run) { found.push('no dated result file in bench/results/'); return found; }
  if (!run.timings) { found.push(unreadable(run)); return found; }
  if (run.timings.length === 0) { found.push(`bench/results/${run.file} has no timing rows`); return found; }
  const missing = run.timings.findIndex((t) => !Number.isFinite(t?.medianMs) || !Number.isFinite(t?.minMs) || !Number.isFinite(t?.maxMs));
  if (missing !== -1) { found.push(`bench/results/${run.file} row ${missing + 1} has no numeric median, minimum and maximum`); return found; }
  if (rows.length > 0 && rows.length !== run.timings.length) {
    found.push(`the README table has ${rows.length} rows; bench/results/${run.file} has ${run.timings.length}`);
  }
  for (let i = 0; i < Math.min(rows.length, run.timings.length); i++) {
    const cells = rows[i], timing = run.timings[i];
    const label = `row ${i + 1} (${timing.row || cells[0] || 'unlabelled'})`;
    if (cells.length !== 4) { found.push(`${label}: expected 4 cells, found ${cells.length}`); continue; }
    for (const [at, key, name] of [[1, 'medianMs', 'median'], [2, 'minMs', 'minimum'], [3, 'maxMs', 'maximum']]) {
      const got = num(cells[at]), want = round1(timing[key]);
      if (!Number.isFinite(got)) found.push(`${label}: ${name} "${cells[at]}" is not a number`);
      else if (got !== want) found.push(`${label}: ${name} README ${cells[at]} vs run ${want.toFixed(1)}`);
    }
  }
  return found;
};

const tableFaults = tableProblems(newest);
let tableDetail = tableFaults.join('; ');
if (tableFaults.length) {
  const older = runs.slice(1).find((r) => tableProblems(r).length === 0);
  if (older) tableDetail += `; the README table matches bench/results/${older.file}, which is not the newest run`;
}
check('the README benchmark table matches the newest committed run, row for row', tableFaults.length === 0, tableDetail);

const bulkRow = newest?.timings?.find((t) => t.row === 'Bulk read four local pages');
const bulkMedian = Number.isFinite(bulkRow?.medianMs) ? round1(bulkRow.medianMs) : null;
const olderRunQuoting = (quoted) => {
  const older = runs.slice(1).find((r) => {
    const b = r.timings?.find((t) => t.row === 'Bulk read four local pages');
    return Number.isFinite(b?.medianMs) && round1(b.medianMs) === quoted;
  });
  return older ? `; that figure matches bench/results/${older.file}, which is not the newest run` : '';
};

// the measured-cost table's four-page row
const costRow = cost.match(/^\|\s*Four pages at once\s*\|\s*(\d+(?:\.\d+)?)\s*ms\s*\|$/m);
const costFaults = [];
if (!cost) costFaults.push('the README has no "## Measured cost" section');
else if (!costRow) costFaults.push('the measured-cost table has no "| Four pages at once | <n> ms |" row');
if (!newest) costFaults.push('no dated result file in bench/results/');
else if (!newest.timings) costFaults.push(unreadable(newest));
else if (bulkMedian === null) costFaults.push(`bench/results/${newest.file} has no numeric median for "Bulk read four local pages"`);
const costQuoted = costRow ? Number(costRow[1]) : null;
if (costRow && bulkMedian !== null && costQuoted !== bulkMedian) {
  costFaults.push(`the row says ${costRow[1]} ms; the median in bench/results/${newest.file} is ${bulkMedian.toFixed(1)}`);
}
let costDetail = costFaults.join('; ');
if (costQuoted !== null && costFaults.length) costDetail += olderRunQuoting(costQuoted);
check('the measured-cost four-page row equals the bulk read median', costFaults.length === 0, costDetail);

// the sentence beneath it, which repeats the same figure
const prose = [...cost.matchAll(/(\d+(?:\.\d+)?) ms is the median of \*Bulk read four local pages\*/g)].map((m) => m[1]);
const proseFaults = [];
if (!cost) proseFaults.push('the README has no "## Measured cost" section');
else if (prose.length === 0) proseFaults.push('the README no longer says "<n> ms is the median of *Bulk read four local pages*"');
if (!newest) proseFaults.push('no dated result file in bench/results/');
else if (!newest.timings) proseFaults.push(unreadable(newest));
else if (bulkMedian === null) proseFaults.push(`bench/results/${newest.file} has no numeric median for "Bulk read four local pages"`);
for (const n of prose) {
  if (bulkMedian !== null && Number(n) !== bulkMedian) {
    proseFaults.push(`the sentence says ${n} ms; the median in bench/results/${newest.file} is ${bulkMedian.toFixed(1)}`);
  }
}
let proseDetail = proseFaults.join('; ');
if (prose.length && proseFaults.length && bulkMedian !== null) proseDetail += olderRunQuoting(Number(prose[0]));
check('the prose four-page figure equals the bulk read median', proseFaults.length === 0, proseDetail);

// ---- a fresh clone can start the extension -------------------------------------
// A clone holds what git tracks plus what the install step writes, and nothing a running server
// produces. The worker imports its modules statically, and one import that resolves to neither
// fails the worker's registration outright: on 2026-12-10 the build stamp was gitignored and
// written only by the server, while the README loaded the extension before starting it.
const repoRoot = new URL('../', import.meta.url).pathname;
const trackedFiles = new Set(execFileSync('git', ['ls-files', 'extension'], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean));
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const stampUrl = new URL('../stamp.mjs', import.meta.url);
const stampTarget = ((fs.existsSync(stampUrl) ? fs.readFileSync(stampUrl, 'utf8') : '').match(/STAMP_FILE = '([^']+)'/) || [])[1];
const installWrites = /\bnode stamp\.mjs\b/.test(String((pkg.scripts || {}).postinstall || '')) && stampTarget ? [stampTarget] : [];
const importers = ['extension/background.js', 'extension/popup.js',
  ...fs.readdirSync(new URL('../extension/lib/', import.meta.url)).filter((f) => f.endsWith('.js')).map((f) => 'extension/lib/' + f)];
const importTargets = [];
for (const file of importers) {
  const src = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  for (const m of src.matchAll(/^\s*import\s[^'"\n]*?from\s+['"](\.{1,2}\/[^'"]+)['"]/gm)) {
    importTargets.push(path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])));
  }
}
const unreachable = [...new Set(importTargets)].filter((t) => !trackedFiles.has(t) && !installWrites.includes(t));
check('every module the extension imports is in the repository or written by the install step',
  importTargets.length > 0 && unreachable.length === 0,
  importTargets.length === 0 ? 'the import harvest came back empty'
    : unreachable.map((t) => `${t} is neither tracked by git nor written by the install step`).join('; '),
  `imports ${importTargets.length}`);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
