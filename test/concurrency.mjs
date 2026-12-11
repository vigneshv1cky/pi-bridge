// Two sessions driving the bridge at the same moment, each in its own tab, for a fixed time.
// Every action is checked for landing on its own page: a click raises only its own counter, typed
// text arrives only in its own field, and a screenshot is its own page. The pages differ in a way a
// picture's size shows without decoding it: one carries a dense noise pattern, the other is plain.
// Other sessions' tabs are listed before and after and never touched; an agent working beside the run
// opens and closes its own, so they are reported, not judged. Run: node test/concurrency.mjs [seconds]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DOOR = process.env.PI_BRIDGE_HTTP_PORT || 8792;
const TOKEN = process.env.PI_BRIDGE_TOKEN || fs.readFileSync(path.join(os.homedir(), '.pi-bridge', 'token'), 'utf8').trim();
const SECONDS = Number(process.argv[2]) || 60;

async function call(session, name, args = {}) {
  const r = await fetch(`http://127.0.0.1:${DOOR}/call`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-pi-token': TOKEN, 'x-pi-session': session },
    body: JSON.stringify({ name, args }),
  });
  const json = await r.json();
  const c = (json.content || [])[0] || {};
  let body = c.text || '';
  try { body = JSON.parse(body); } catch { /* plain text */ }
  return { raw: body, text: c.text || '', isError: !!json.isError, data: c.data || '' };
}

const page = (label, noisy) => `<!doctype html><html><head><meta charset="utf-8"><title>${label}</title></head>
<body style="margin:0;font:20px sans-serif">
<h1 style="margin:8px">${label}</h1>
<button id="btn" style="margin:8px;padding:12px 24px" onclick="this.dataset.n = String(Number(this.dataset.n || 0) + 1)">press</button>
<input id="field" style="margin:8px;width:600px">
<canvas id="noise" width="900" height="500" style="display:block"></canvas>
<script>
${noisy ? `const c = document.getElementById('noise').getContext('2d'); const img = c.createImageData(900, 500);
for (let i = 0; i < img.data.length; i++) img.data[i] = (i % 4 === 3) ? 255 : Math.floor(Math.random() * 256);
c.putImageData(img, 0, 0);` : ''}
</script></body></html>`;
const server = http.createServer((req, res) => {
  const noisy = /\?s=A/.test(req.url);
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(page(noisy ? 'Session A' : 'Session B', noisy));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const others = async () => ((await call('concurrency-observer-' + process.pid, 'pi_tabs', { all: true })).raw.tabs || [])
  .filter((t) => !String(t.session).startsWith('concurrency-'));
const othersBefore = await others();

const sessions = [
  { name: 'concurrency-A-' + process.pid, query: '?s=A', label: 'Session A', noisy: true },
  { name: 'concurrency-B-' + process.pid, query: '?s=B', label: 'Session B', noisy: false },
];
for (const s of sessions) {
  const nav = await call(s.name, 'pi_navigate', { url: base + s.query, wait: 'complete' });
  s.tab = nav.raw.tabId;
}
await sleep(500);
// a picture of each page alone sets the line between the two sizes
for (const s of sessions) s.baseline = (await call(s.name, 'pi_screenshot', { tabId: s.tab })).data.length;
const line = (sessions[0].baseline + sessions[1].baseline) / 2;

async function drive(s, until) {
  const tally = { rounds: 0, wrongTab: 0, clickLost: 0, clickElsewhere: 0, typedWrong: 0, pressWrong: 0, shotWrong: 0, errors: 0, ms: [] };
  const other = sessions.find((x) => x !== s);
  let presses = 0;
  while (Date.now() < until) {
    const t0 = Date.now();
    const round = ++tally.rounds;
    const word = s.label.slice(-1) + round + 'x';
    try {
      // a click raises this page's counter, and nobody else's
      const click = await call(s.name, 'pi_click', { selector: '#btn' });
      if (click.isError) tally.errors++;
      else if (click.raw.tabId !== s.tab) tally.wrongTab++;
      else presses++;
      const counts = await call(s.name, 'pi_eval', { code: "document.getElementById('btn').dataset.n || '0'" });
      if (counts.raw.tabId !== s.tab) tally.wrongTab++;
      if (Number(counts.raw.value) < presses) { tally.clickLost++; presses = Number(counts.raw.value); }
      if (Number(counts.raw.value) > presses) { tally.clickElsewhere++; presses = Number(counts.raw.value); }
      // typing with real keystrokes lands in this page's field
      const typed = await call(s.name, 'pi_type', { selector: '#field', text: word, trusted: true });
      if (typed.isError) tally.errors++;
      const pressed = await call(s.name, 'pi_press', { text: 'k' });
      if (pressed.isError) tally.errors++;
      if (pressed.raw.tabId !== s.tab) tally.wrongTab++;
      const value = String((await call(s.name, 'pi_eval', { code: "document.getElementById('field').value" })).raw.value || '');
      if (!value.includes(word)) tally.typedWrong++;
      if (!value.endsWith(word + 'k')) tally.pressWrong++;
      if (value.includes(other.label.slice(-1) + round + 'x') && !value.includes(word)) tally.typedWrong++;
      // the picture is this page's
      const shot = await call(s.name, 'pi_screenshot', { tabId: s.tab });
      if (shot.isError || !shot.data) tally.errors++;
      else if ((shot.data.length > line) !== s.noisy) tally.shotWrong++;
      // the field is emptied for the next round, so the next check reads only the next round's text
      await call(s.name, 'pi_eval', { code: "document.getElementById('field').value = ''", world: 'main', confirm: true });
    } catch (e) {
      tally.errors++;
    }
    tally.ms.push(Date.now() - t0);
  }
  return tally;
}

const until = Date.now() + SECONDS * 1000;
const started = Date.now();
const results = await Promise.all(sessions.map((s) => drive(s, until)));
const elapsed = (Date.now() - started) / 1000;

const othersAfter = await others();
// each session's close-all removes its own tab and nothing else
const closes = [];
for (const s of sessions) closes.push((await call(s.name, 'pi_close_all')).raw || {});
const ownClosed = closes.every((c) => c.closed === 1 && Array.isArray(c.refused) && c.refused.length === 0);
server.close();

const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 0; };
console.log(`Two sessions at once for ${elapsed.toFixed(1)} s, each in its own tab (${sessions.map((s) => s.tab).join(' and ')})`);
console.log(`picture sizes alone: noisy page ${sessions[0].baseline}, plain page ${sessions[1].baseline} characters`);
for (const [i, s] of sessions.entries()) {
  const r = results[i];
  console.log(`${s.label}: ${r.rounds} rounds (click, type, key, screenshot each), median round ${median(r.ms)} ms;`
    + ` wrong tab ${r.wrongTab}, click lost ${r.clickLost}, click from elsewhere ${r.clickElsewhere},`
    + ` typed text wrong ${r.typedWrong}, key wrong ${r.pressWrong}, someone else's picture ${r.shotWrong}, errors ${r.errors}`);
}
const ids = (list) => list.map((t) => t.id + ' ' + String(t.session).slice(0, 8)).sort().join(', ') || 'none';
console.log(`other sessions' tabs, reported not judged: before ${ids(othersBefore)}; after ${ids(othersAfter)}`);
console.log(`each session's close-all removed exactly its own tab: ${ownClosed} (${JSON.stringify(closes.map((c) => c.closed))})`);
const bad = results.reduce((n, r) => n + r.wrongTab + r.clickElsewhere + r.typedWrong + r.shotWrong + r.errors, 0);
const lost = results.reduce((n, r) => n + r.clickLost + r.pressWrong, 0);
console.log(bad === 0 ? `no action landed anywhere but its own page; ${lost} lost click or key` : `${bad} action(s) went wrong`);
process.exit(bad === 0 && ownClosed ? 0 : 1);
