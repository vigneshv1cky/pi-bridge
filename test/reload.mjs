// What survives a real extension reload. A reload drops every debugger attachment and clears the
// worker's memory of which tab was used last, so every recorded tab then counts as idle. A tab that
// shows a "leave site?" prompt cannot be closed or navigated while nothing answers the prompt, and
// the handler that answers it needs an attachment: closing such a tab, and loading a page into it,
// each hung for 45 s with "timeout waiting for the extension" (measured 2026-12-12).
//
// This reloads the extension for real, which the shared guard suite must not do, so it is a script
// of its own: `node test/reload.mjs` or `npm run test:reload`. It refuses to run while another session
// has a tab open, because the reload would drop that session's attachments.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DOOR = process.env.PI_BRIDGE_HTTP_PORT || 8792;
const TOKEN = process.env.PI_BRIDGE_TOKEN || fs.readFileSync(path.join(os.homedir(), '.pi-bridge', 'token'), 'utf8').trim();
const SESSION = 'reload-' + process.pid;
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
  console.log(`not run: ${others.length} tab(s) of another session are open (${[...new Set(others.map((t) => t.session))].join(', ')}), and a reload would drop their attachments`);
  process.exit(2);
}

const prompt = `<!doctype html><html><head><title>leave prompt</title></head><body><button id="b" style="padding:12px">gesture</button><script>
window.addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'leave?'; });
</script></body></html>`;
const server = http.createServer((q, s) => {
  s.writeHead(200, { 'content-type': 'text/html' });
  s.end(q.url.startsWith('/next') ? '<!doctype html><html><head><title>next page</title></head><body><p>the next page</p></body></html>' : prompt);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

// a tab with a leave-site prompt: a real click gives the page the user gesture Chrome asks for
async function promptTab(label) {
  const id = (await call('pi_navigate', { url: base + 'start?' + label, wait: 'complete' })).raw.tabId;
  await call('pi_click', { selector: '#b', tabId: id });
  return id;
}
async function reloadForReal() {
  for (let i = 0; i < 20; i++) {
    const r = await call('pi_reload', { confirm: true });
    if (r.raw.reloaded && r.raw.current) return true;
    await sleep(6000);
  }
  return false;
}
const tabIds = async () => ((await call('pi_tabs', {})).raw.tabs || []).map((t) => t.id);

try {
  // 1. one tab, closed after a reload
  const one = await promptTab('close-one');
  const r1 = await reloadForReal();
  const t1 = Date.now();
  const closed = await call('pi_close', { tabId: one });
  const ms1 = Date.now() - t1;
  check('after a real reload, a tab showing a leave-site prompt closes promptly',
    r1 && !closed.isError && ms1 < 10000 && !(await tabIds()).includes(one),
    JSON.stringify({ reloaded: r1, ms: ms1, reply: closed.text.slice(0, 100) }), ms1 + ' ms');

  // 2. two tabs, closed together after a reload
  const a = await promptTab('close-all-a');
  const b = await promptTab('close-all-b');
  const r2 = await reloadForReal();
  const t2 = Date.now();
  const all = await call('pi_close_all');
  const ms2 = Date.now() - t2;
  const left2 = (await tabIds()).filter((id) => id === a || id === b);
  check('after a real reload, close-all closes tabs showing a leave-site prompt',
    r2 && !all.isError && (all.raw.refused || []).length === 0 && ms2 < 15000 && left2.length === 0,
    JSON.stringify({ reloaded: r2, ms: ms2, reply: all.text.slice(0, 100), left: left2 }), ms2 + ' ms');

  // 3. a page loaded after a reload: every tab looks idle, so the load may reuse the prompt tab
  const held = await promptTab('navigate');
  const r3 = await reloadForReal();
  const t3 = Date.now();
  const nav = await call('pi_navigate', { url: base + 'next', wait: 'complete', timeout: 12000 });
  const ms3 = Date.now() - t3;
  check('after a real reload, loading a page does not wait on another tab\'s leave-site prompt',
    r3 && !nav.isError && nav.raw.state === 'complete' && nav.raw.title === 'next page' && ms3 < 12000,
    JSON.stringify({ reloaded: r3, ms: ms3, reply: nav.text.slice(0, 120), promptTab: held }), ms3 + ' ms');
} finally {
  await call('pi_close_all').catch(() => null);
  server.closeAllConnections?.();
  server.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
