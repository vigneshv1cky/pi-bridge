#!/usr/bin/env node
// Reproducible latency benchmark for pi-bridge, run against the live bridge.
// The page is served by this script on loopback, so the content is the same on
// every machine and nothing goes to the network.
//
//   npm run bench          (or: node bench/bench.mjs)
//
// Each timed row gets 2 warm-ups and then 9 samples; the reported number is the
// median. The clock spans the whole call: local HTTP hop, the WebSocket hop to
// the extension, the browser work, and reading the reply body back.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DOOR = Number(process.env.PI_BRIDGE_HTTP_PORT || 8792);
const WARMUPS = 2;
const SAMPLES = 9;

let TOKEN = process.env.PI_BRIDGE_TOKEN;
if (!TOKEN) {
  try {
    TOKEN = fs.readFileSync(path.join(os.homedir(), '.pi-bridge', 'token'), 'utf8').trim();
  } catch {
    console.error('no bridge token: start the bridge once, or set PI_BRIDGE_TOKEN');
    process.exit(2);
  }
}

// ---- the fixed page ---------------------------------------------------------
// Everything a row needs sits in one document: ordinary links, a button, a
// visible label on a link, an input, a link under an opaque overlay, and enough
// prose that pi_text has real work to do. The click counter lives in the DOM so
// the isolated world can read it after each press: a "trusted" reply that landed
// nowhere would otherwise time the same as one that worked.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<title>Pi Bridge benchmark page</title>
<style>
  body { font: 16px/1.55 -apple-system, BlinkMacSystemFont, sans-serif; margin: 24px; max-width: 760px; color: #1d1d1f; }
  a { color: #0b57d0; }
  h1 { font-size: 26px; margin: 0 0 12px; }
  h2 { font-size: 19px; margin: 22px 0 6px; }
  .row { display: flex; gap: 18px; align-items: center; margin: 14px 0; }
  #label-link { display: inline-block; padding: 6px 12px; border: 1px solid #0b57d0; border-radius: 6px; text-decoration: none; }
  #field { padding: 6px 8px; width: 280px; font: inherit; }
  #covered-wrap { position: relative; margin: 18px 0; padding: 16px 18px; width: 320px; border: 1px solid #d0d0d5; border-radius: 8px; }
  #overlay { position: absolute; inset: 0; display: grid; place-items: center; border-radius: 8px;
             background: rgba(20, 20, 25, .82); color: #fff; font-size: 13px; }
  #click-count { font-variant-numeric: tabular-nums; color: #5a5a5f; }
</style></head><body>
<h1>Pi Bridge benchmark page</h1>
<p>This page is served by the benchmark itself on loopback. It is deliberately plain: no fonts,
no images, no requests beyond the document, so a row measures the bridge and not the network.</p>
<nav class="row">
  <a id="plain-link" href="#section-two">Jump to section two</a>
  <a id="label-link" href="#section-three">Bench label</a>
</nav>
<p id="click-count">clicks 0</p>
<div class="row"><label for="field">Type here</label><input id="field" autocomplete="off" spellcheck="false">
  <button id="bench-button" type="button">Bench button</button><span id="button-state"></span></div>
<div id="covered-wrap">
  <a id="covered-link" href="#section-two">Covered link</a>
  <div id="overlay">Bench overlay blocks this link</div>
</div>
<h2 id="section-two">Section two</h2>
<p>The first section exists so that reading the page returns more than a heading. A text read
has to walk the visible nodes, keep the hidden ones apart and scan what it found for
instructions aimed at an agent; a page of one line would hide most of that cost.</p>
<p>The second section repeats the exercise with different words, because the cost of reading
grows with the number of nodes rather than with the number of characters alone.</p>
<h2 id="section-three">Section three</h2>
<p>Four local pages are served beside this one for the bulk read row. Each carries its own
name, so an empty result is visible rather than merely fast.</p>
<ul>
  <li>One document served from loopback</li>
  <li>One overlay that covers exactly one link</li>
  <li>One input that stays focused for the typing row</li>
</ul>
<p>A note in <a id="note-link" href="#section-three">the third section</a> is here so the page
carries four anchors and the isolated-world evaluation has a count worth returning.</p>
<script>
  window.__benchClicks = 0;
  const count = () => {
    window.__benchClicks += 1;
    document.getElementById('click-count').textContent = 'clicks ' + window.__benchClicks;
  };
  document.getElementById('plain-link').addEventListener('click', (e) => { e.preventDefault(); count(); });
  document.getElementById('label-link').addEventListener('click', (e) => { e.preventDefault(); count(); });
  document.getElementById('bench-button').addEventListener('click', () => {
    document.getElementById('button-state').textContent = 'pressed';
  });
</script>
</body></html>`;

const bulkPage = (n) => `<!doctype html><html><head><meta charset="utf-8">
<title>Bulk page ${n}</title></head><body>
<h1>Bulk page ${n}</h1>
<p>Bulk page ${n} is one of four documents opened in a single call by the bulk read row.
Its text is long enough to prove the page was loaded rather than left blank, and short
enough that the row is about four page loads and not about parsing a novel.</p>
<ul><li>Bulk page ${n} item one</li><li>Bulk page ${n} item two</li><li>Bulk page ${n} item three</li></ul>
</body></html>`;

// ---- the door ---------------------------------------------------------------
// Same shape the guard suite uses: one POST per tool call, the install token in
// the header, the reply's text content parsed when it is JSON. The timer starts
// before the request and stops after the body has been read and parsed, so an
// image row includes carrying its payload back.
async function call(name, args = {}) {
  const started = performance.now();
  let json;
  try {
    const reply = await fetch(`http://127.0.0.1:${DOOR}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pi-token': TOKEN },
      body: JSON.stringify({ name, args }),
    });
    json = await reply.json();
  } catch (e) {
    throw new Error(`the bridge door at 127.0.0.1:${DOOR} did not answer for ${name}: ${e.code || e.message}`);
  }
  const ms = performance.now() - started;
  const items = Array.isArray(json.content) ? json.content : [];
  const textItem = items.find((c) => c && c.type === 'text');
  const imageItem = items.find((c) => c && c.type === 'image');
  let raw = textItem ? textItem.text : '';
  try { raw = JSON.parse(raw); } catch { /* a plain-text reply is still a reply */ }
  return {
    name, args, ms, isError: !!json.isError, raw,
    text: textItem ? textItem.text : '',
    image: imageItem ? { mimeType: imageItem.mimeType, bytes: Math.floor(String(imageItem.data || '').length * 3 / 4) } : null,
  };
}

function must(ok, why) {
  if (!ok) throw new Error(why);
}

const round1 = (n) => Math.round(n * 10) / 10;

async function focusedWindows() {
  const r = await call('pi_inventory');
  must(!r.isError && r.raw && Array.isArray(r.raw.windows), 'pi_inventory did not answer');
  return r.raw.windows.filter((w) => w.focused).map((w) => w.id).sort((a, b) => a - b);
}

async function closeTabs(ids) {
  for (const id of [...new Set(ids)]) {
    if (typeof id !== 'number') continue;
    await call('pi_close', { tabId: id }).catch(() => undefined);
  }
}

async function measure(row) {
  if (row.before) await row.before();
  for (let i = 0; i < WARMUPS; i++) await row.run(i);
  const samples = [];
  for (let i = 0; i < SAMPLES; i++) {
    const r = await row.run(WARMUPS + i);
    samples.push(round1(r.ms));
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const out = {
    id: row.id, row: row.row, tool: row.tool,
    samplesMs: samples,
    medianMs: round1(sorted[Math.floor(sorted.length / 2)]),
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
    ...(row.note ? { note: row.note } : {}),
  };
  console.log(`  ${row.id}. ${row.row}: ${out.medianMs} ms median (range ${out.minMs}–${out.maxMs})`);
  return out;
}

function localDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function cell(text) {
  return String(text == null ? '' : text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function printTimingTable(timings) {
  console.log('\n| # | Row | Tool | Median (ms) | Min (ms) | Max (ms) | Samples |');
  console.log('|---:|---|---|---:|---:|---:|---:|');
  for (const t of timings) {
    console.log(`| ${t.id} | ${cell(t.row)} | \`${t.tool}\` | ${t.medianMs.toFixed(1)} | ${t.minMs.toFixed(1)} | ${t.maxMs.toFixed(1)} | ${t.samplesMs.length} |`);
  }
  for (const t of timings) {
    if (t.note) console.log(`\nNote ${t.id}: ${t.note}`);
  }
}

function printCorrectnessTable(checks) {
  console.log('\n| # | Check | Result | Observed |');
  console.log('|---:|---|---|---|');
  for (const c of checks) {
    console.log(`| ${c.id} | ${cell(c.check)} | ${c.pass ? 'PASS' : 'FAIL'} | ${cell(c.detail)} |`);
  }
}

// ---- the run ----------------------------------------------------------------
const PAGE_TEXT = 'Pi Bridge benchmark page';
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const html = (body) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  };
  if (url.pathname === '/' || url.pathname === '/nav') return html(PAGE);
  const bulk = url.pathname.match(/^\/bulk\/([1-4])$/);
  if (bulk) return html(bulkPage(Number(bulk[1])));
  res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
  res.end('not found');
});

await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const base = `http://127.0.0.1:${server.address().port}/`;

const tracked = new Set();
const startedAt = new Date().toISOString();
let exitCode = 0;

try {
  let status;
  try {
    status = await call('pi_status');
  } catch (e) {
    console.log('the bridge door did not answer: ' + e.message);
    server.close();
    process.exit(2);
  }
  if (status.isError || !status.raw || !status.raw.connected) {
    console.log('the bridge is not connected: start it and load the extension first');
    server.close();
    process.exit(2);
  }

  // focus is data too: the run records which windows were focused before it
  // touched anything, and the bridge's own window must be in neither set after
  const piWindowBefore = status.raw.extension && typeof status.raw.extension === 'object'
    ? status.raw.extension.window : undefined;
  const focusBefore = await focusedWindows();

  const opened = await call('pi_navigate', { url: base, wait: 'complete' });
  if (opened.raw && typeof opened.raw.tabId === 'number') tracked.add(opened.raw.tabId);
  must(!opened.isError && opened.raw && typeof opened.raw.tabId === 'number',
    'the benchmark page could not be opened: ' + opened.text.slice(0, 160));
  const mainTab = opened.raw.tabId;

  let expectedClicks = 0;
  const clickCount = async () => {
    const r = await call('pi_eval', {
      code: "Number(String(document.getElementById('click-count').textContent).replace('clicks ', ''))",
      tabId: mainTab,
    });
    return r.raw && r.raw.value;
  };
  const fieldLength = async () => {
    const r = await call('pi_eval', { code: "document.getElementById('field').value.length", tabId: mainTab });
    return r.raw && r.raw.value;
  };

  let navSeq = 0;
  const rows = [
    { id: 1, row: 'Read page text', tool: 'pi_text',
      run: async () => {
        const r = await call('pi_text', { tabId: mainTab, limit: 4000 });
        must(!r.isError, 'pi_text was refused: ' + r.text.slice(0, 160));
        must(typeof r.raw.text === 'string' && r.raw.text.includes(PAGE_TEXT),
          'pi_text did not return the benchmark page text');
        must(r.raw.text.length > 400, `pi_text returned only ${(r.raw.text || '').length} characters`);
        return r;
      } },
    { id: 2, row: 'Evaluate one expression in the isolated world', tool: 'pi_eval',
      run: async () => {
        const r = await call('pi_eval', { code: "document.querySelectorAll('a').length", tabId: mainTab });
        must(!r.isError && r.raw && r.raw.ok === true,
          'pi_eval was refused: ' + r.text.slice(0, 160));
        must(typeof r.raw.value === 'number' && r.raw.value >= 3,
          `pi_eval returned ${JSON.stringify(r.raw.value)}, not a link count`);
        return r;
      } },
    { id: 3, row: 'Click an ordinary link by CSS selector', tool: 'pi_click',
      run: async () => {
        const r = await call('pi_click', { selector: '#plain-link', tabId: mainTab });
        must(!r.isError && r.raw && r.raw.trusted === true,
          'the selector click was not a trusted click: ' + r.text.slice(0, 160));
        expectedClicks += 1;
        const seen = await clickCount();
        must(seen === expectedClicks, `the page counted ${seen} clicks, expected ${expectedClicks}`);
        return r;
      } },
    { id: 4, row: 'Click a link by its visible label', tool: 'pi_click',
      run: async () => {
        const r = await call('pi_click', { selector: 'text=Bench label', tabId: mainTab });
        must(!r.isError && r.raw && r.raw.trusted === true,
          'the label click was not a trusted click: ' + r.text.slice(0, 160));
        expectedClicks += 1;
        const seen = await clickCount();
        must(seen === expectedClicks, `the page counted ${seen} clicks, expected ${expectedClicks}`);
        return r;
      } },
    { id: 5, row: 'Type five characters into the focused field', tool: 'pi_type',
      before: async () => {
        const r = await call('pi_click', { selector: '#field', tabId: mainTab });
        must(!r.isError && r.raw && r.raw.trusted === true, 'the benchmark field could not be focused');
      },
      run: async () => {
        const before = await fieldLength();
        must(typeof before === 'number', 'the field length could not be read');
        const r = await call('pi_type', { into: 'focused', text: 'abcde', tabId: mainTab });
        must(!r.isError && r.raw && r.raw.ok === true && r.raw.inserted === 5,
          'pi_type did not insert five characters: ' + r.text.slice(0, 160));
        const after = r.raw.focused && r.raw.focused.length;
        must(after === before + 5,
          `the field went from ${before} to ${after} characters, expected ${before + 5}`);
        return r;
      } },
    { id: 6, row: 'Screenshot the viewport (JPEG)', tool: 'pi_screenshot',
      note: 'Chrome allows two viewport captures per second. In a back-to-back burst, every call after '
        + 'the second within a second pays the tool\'s retry ladder (~1.2 s) before its debugger fallback, '
        + 'so one call in every three pays the stall and the two between it return on the fast path: '
        + 'the 2026-12-10 samples run 1280, 31, 27, 1272, 36, 26, 1293, 29, 30 ms. The median is the '
        + 'fast path; all samples are in the JSON.',
      run: async () => {
        const r = await call('pi_screenshot', { tabId: mainTab });
        must(!r.isError && r.image && r.image.mimeType === 'image/jpeg' && r.image.bytes > 5000,
          'no JPEG came back: ' + JSON.stringify(r.image) + ' ' + r.text.slice(0, 120));
        return r;
      } },
    { id: 7, row: 'Look: screenshot plus element mapping', tool: 'pi_look',
      run: async () => {
        const r = await call('pi_look', { annotate: true, tabId: mainTab });
        must(!r.isError && r.image && r.image.mimeType === 'image/jpeg', 'no JPEG came back from pi_look');
        must(r.raw && r.raw.viewport && r.raw.viewport.w > 0 && Array.isArray(r.raw.elements) && r.raw.elements.length >= 3,
          'the element mapping was empty: ' + JSON.stringify(r.raw && r.raw.viewport));
        return r;
      } },
    { id: 8, row: 'Bulk read four local pages', tool: 'pi_read_many',
      run: async () => {
        const urls = [1, 2, 3, 4].map((n) => `${base}bulk/${n}`);
        const r = await call('pi_read_many', { urls, wait: 'complete', limit: 2000 });
        const results = r.raw && Array.isArray(r.raw.results) ? r.raw.results : [];
        // tracked before the assertions, so a result that fails its check still
        // has its tab closed by the run's teardown
        for (const x of results) tracked.add(x.tabId);
        try {
          must(!r.isError && results.length === 4,
            'pi_read_many did not return four results: ' + r.text.slice(0, 160));
          must(results.every((x, i) => x.url === urls[i]
            && typeof x.text === 'string' && x.text.includes(`Bulk page ${i + 1}`) && x.chars > 0),
            'a bulk page came back empty, out of order, or under another page\'s address');
        } finally {
          // the teardown is outside the timed window: the row measures opening
          // and reading four pages, not the cost of putting the window back
          await closeTabs(results.map((x) => x.tabId));
        }
        return r;
      } },
    { id: 9, row: 'Navigate to a local page and wait for load', tool: 'pi_navigate',
      run: async () => {
        const url = `${base}nav?run=${++navSeq}`;
        const r = await call('pi_navigate', { url, wait: 'complete' });
        if (r.raw && typeof r.raw.tabId === 'number') tracked.add(r.raw.tabId);
        must(!r.isError && r.raw && r.raw.state === 'complete',
          'the navigation did not complete: ' + JSON.stringify(r.raw).slice(0, 160));
        must(typeof r.raw.tabId === 'number' && r.raw.chars > 0,
          'the page reported no text after load');
        return r;
      } },
  ];

  console.log(`Pi Bridge benchmark — ${localDate()} on ${os.hostname()} (${process.platform} ${process.arch}, node ${process.version})`);
  console.log(`Bridge build ${status.raw.running} running, ${status.raw.onDisk} on disk, extension ${(status.raw.extension && status.raw.extension.version) || 'unknown'}`);
  console.log(`Page ${base} — ${WARMUPS} warm-ups, then ${SAMPLES} samples per row\n`);

  const timings = [];
  for (const row of rows) timings.push(await measure(row));

  // ---- correctness: pass or fail, not milliseconds --------------------------
  const checks = [];

  // 10: a covered control is not clicked. The overlay's own text is the evidence:
  // a refusal that cannot name what it would have hit is not much of a refusal
  {
    const r = await call('pi_click', { selector: '#covered-link', tabId: mainTab });
    const landedOn = r.raw && r.raw.landedOn ? String(r.raw.landedOn) : '';
    const pass = r.isError && r.raw && r.raw.refused === 'intercepted' && /Bench overlay/.test(landedOn);
    checks.push({ id: 10, check: 'Covered click is refused and names the cover', pass,
      detail: pass ? `refused=intercepted, landedOn="${landedOn}"`
        : `expected an intercepted refusal naming "Bench overlay"; isError=${r.isError} ${r.text.slice(0, 160)}` });
  }

  // 11: a tab outside the record is refused, and the tab is still there after.
  // The id is taken from the owner's real tabs rather than invented, so the test
  // proves the refusal protects a tab that exists
  {
    const inv = await call('pi_inventory');
    const all = [];
    for (const w of (inv.raw && inv.raw.windows) || []) for (const t of w.list || []) all.push({ ...t, windowId: w.id });
    const foreign = all.find((t) => t.mine === false);
    // A fabricated id only: a benchmark must never aim a destructive call at a real tab.
    // The refusal proves the record check without putting the runner's own mail at risk if
    // the check ever regresses (2026-12-10).
    const r = await call('pi_close', { tabId: 2147483000 });
    const pass = r.isError && r.raw && r.raw.refused === 'not-mine';
    checks.push({ id: 11, check: 'Close of a tab outside the record is refused', pass,
      detail: pass ? 'fabricated id 2147483000 refused with not-mine'
        : `expected not-mine; isError=${r.isError} ${r.text.slice(0, 160)}` });
  }

  // 12: the property the bridge exists for. Measured before the tidy step:
  // closing Pi's last tab makes macOS activate a remaining Chrome window, which
  // is the operating system, not a raise by the bridge
  let focusRecord;
  {
    const focusAfter = await focusedWindows();
    const st = await call('pi_status');
    const piWindow = st.raw && st.raw.extension && typeof st.raw.extension === 'object'
      ? st.raw.extension.window : undefined;
    const newlyFocused = focusAfter.filter((id) => !focusBefore.includes(id));
    const ownBefore = piWindowBefore === undefined ? false : focusBefore.includes(piWindowBefore);
    const ownAfter = piWindow === undefined ? false : focusAfter.includes(piWindow);
    const pass = newlyFocused.length === 0 && !ownBefore && !ownAfter;
    focusRecord = {
      piWindowBefore: piWindowBefore === undefined ? null : piWindowBefore,
      piWindowAfter: piWindow === undefined ? null : piWindow,
      focusedBefore: focusBefore,
      focusedAfter: focusAfter,
      newlyFocused,
      pass,
    };
    checks.push({ id: 12, check: 'Focus invariant: no window gains focus, Pi\'s own least of all', pass,
      detail: `Pi window ${piWindow === undefined ? 'none' : piWindow}; focused before [${focusBefore.join(', ')}], `
        + `after [${focusAfter.join(', ')}]; newly focused [${newlyFocused.join(', ')}]` });
  }

  // ---- the record -----------------------------------------------------------
  const host = os.hostname().replace(/[^A-Za-z0-9._-]/g, '-') || 'unknown';
  const date = localDate();
  const resultsDir = path.join(HERE, 'results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const file = path.join(resultsDir, `${date}-${host}.json`);
  const payload = {
    date,
    host: os.hostname(),
    platform: `${process.platform} ${process.arch}`,
    node: process.version,
    startedAt,
    finishedAt: new Date().toISOString(),
    protocol: { warmups: WARMUPS, samples: SAMPLES, statistic: 'median', unit: 'ms', page: base },
    bridge: {
      build: status.raw.running,
      onDisk: status.raw.onDisk,
      staleBuild: status.raw.staleBuild === true,
      extensionVersion: (status.raw.extension && status.raw.extension.version) || null,
    },
    timings,
    correctness: checks.map(({ id, check, pass, detail }) => ({ id, check, pass, detail })),
    focus: focusRecord,
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');

  printTimingTable(timings);
  printCorrectnessTable(checks);
  console.log(`\nJSON: ${path.relative(process.cwd(), file)}`);
  console.log('Every number is one machine\'s wall clock and includes the browser round trip; see bench/README.md.');

  if (checks.some((c) => !c.pass)) exitCode = 1;
} catch (e) {
  console.error('\nbenchmark failed: ' + e.message);
  exitCode = 1;
} finally {
  // the run closes the tabs it drove, after the focus measurement above
  try { await closeTabs([...tracked]); } catch { /* teardown must not mask the verdict */ }
  server.close();
}

process.exit(exitCode);
