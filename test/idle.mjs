// Idle release of the debugger. While the debugger is attached to any tab, Chrome shows its "started
// debugging this browser" bar in every window and pushes every page down by about 56 px. A tab nobody
// has used for a while is released, so the bar leaves a few seconds later, and the next command
// attaches it again. This waits for real, about a minute and a half, so it is a script of its own:
// `node test/idle.mjs` or `npm run test:idle`. The bar is measured the way a page sees it, as the
// height of a block sized to the viewport in the window's visible tab, read by script only, so the
// read itself attaches nothing. It refuses to run while another session has a tab open, because that
// session's attachments would keep the bar up and the measurement would say nothing.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DOOR = process.env.PI_BRIDGE_HTTP_PORT || 8792;
const TOKEN = process.env.PI_BRIDGE_TOKEN || fs.readFileSync(path.join(os.homedir(), '.pi-bridge', 'token'), 'utf8').trim();
const SESSION = 'idle-' + process.pid;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(name, args = {}) {
  const r = await fetch(`http://127.0.0.1:${DOOR}/call`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pi-token': TOKEN, 'x-pi-session': SESSION },
    body: JSON.stringify({ name, args }),
  });
  const j = await r.json();
  const text = ((j.content || [])[0] || {}).text || '';
  let raw = text; try { raw = JSON.parse(text); } catch { /* plain text is fine */ }
  return { raw, text, isError: !!j.isError };
}

const results = [];
function check(name, ok, detail, note) {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  [' + note + ']' : ''}${ok ? '' : '  -> ' + detail}`);
}

const others = (((await call('pi_tabs', { all: true })).raw.tabs) || []).filter((t) => t.session !== SESSION);
if (others.length) {
  console.log(`not run: ${others.length} tab(s) of another session are open (${[...new Set(others.map((t) => t.session))].join(', ')}), and its attachments would keep the bar up`);
  process.exit(2);
}

const page = `<!doctype html><html><body style="margin:0"><div id="full" style="height:100vh;width:10px;background:#ccc"></div>
<button id="b" style="position:fixed;top:10px;left:30px;padding:12px" onclick="window.n=(window.n||0)+1;this.textContent='clicked '+window.n">go</button></body></html>`;
const server = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end(page); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const status = async () => (await call('pi_status')).raw.extension || {};
const attachedList = async () => (await status()).attached || [];
const height = async (tabId) => { const n = (((await call('pi_style', { selector: '#full', tabId })).raw.nodes) || [])[0]; return n ? n.box.h : null; };
const label = async (tabId) => (((await call('pi_extract', { container: 'body', fields: { t: '#b' }, tabId })).raw.rows || [])[0] || {}).t;
// the bar slides in over about 0.1 s and out over about 0.15 s; poll until the height is where it should be
async function heightReaches(tabId, wanted, within) {
  const until = Date.now() + within;
  let h = await height(tabId);
  while (!wanted(h) && Date.now() < until) { await sleep(300); h = await height(tabId); }
  return h;
}

try {
  const idleMs = (await status()).idleDetachMs;
  if (typeof idleMs !== 'number') { console.log('the extension does not report an idle time: reload it first'); process.exit(2); }
  const V = (await call('pi_navigate', { url: base + '?visible', wait: 'complete' })).raw.tabId;
  const O = (await call('pi_navigate', { url: base + '?other', wait: 'complete' })).raw.tabId;
  const visible = ((await call('pi_tabs', {})).raw.tabs || []).find((t) => t.active);
  const probe = visible ? visible.id : V;
  await sleep(500);
  const h0 = await height(probe);

  // 1. a debugger command attaches the tab, and the bar takes its height from the visible tab
  const hit1 = await call('pi_click', { selector: '#b', tabId: O });
  const hBar = await heightReaches(probe, (h) => h !== null && h <= h0 - 20, 3000);
  const att1 = await attachedList();
  check('a command that needs the debugger attaches the tab and the bar shrinks the visible tab',
    !hit1.isError && att1.includes(O) && hBar <= h0 - 20, JSON.stringify({ h0, hBar, attached: att1, click: hit1.text.slice(0, 80) }), `${h0} -> ${hBar} px`);

  // 2. left alone for the idle time, the tab is released, and a few seconds later the bar is gone
  await sleep(idleMs + 3000);
  const att2 = await attachedList();
  const hGone = await heightReaches(probe, (h) => h === h0, 9000);
  check('a tab nobody has used for the idle time is released, and the bar leaves the page',
    !att2.includes(O) && hGone === h0, JSON.stringify({ idleMs, attached: att2, h0, hGone }), `released after ${(idleMs / 1000)} s idle, ${hBar} -> ${hGone} px`);

  // 3. the next command attaches it again, quickly, and works
  const t3 = Date.now();
  const hit3 = await call('pi_click', { selector: '#b', tabId: O });
  const ms3 = Date.now() - t3;
  const att3 = await attachedList();
  const clicked = await label(O);
  check('the next command attaches the released tab again and works',
    !hit3.isError && att3.includes(O) && /clicked 2/.test(clicked || '') && ms3 < 1000, JSON.stringify({ ms: ms3, attached: att3, label: clicked, click: hit3.text.slice(0, 80) }), `${ms3} ms`);

  // 4. a tab something holds is kept, however idle it is
  const w = await call('pi_watch', { tabId: O });
  await sleep(idleMs + 3000);
  const att4 = await attachedList();
  await call('pi_unwatch');
  check('a tab held by a watch is not released while the watch lasts',
    !w.isError && w.raw.ok !== false && att4.includes(O), JSON.stringify({ watch: w.text.slice(0, 80), attached: att4 }));
} finally {
  await call('pi_unwatch').catch(() => null);
  await call('pi_close_all').catch(() => null);
  server.closeAllConnections?.();
  server.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
