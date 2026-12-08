// One tool call through a fresh server, for when no long-lived one is running.
import { spawn } from 'node:child_process';
const [tool, argsJson] = process.argv.slice(2);
const srv = spawn('node', [new URL('server.mjs', import.meta.url).pathname], { stdio: ['pipe','pipe','ignore'] });
let buf = ''; const pending = new Map(); let id = 0;
srv.stdout.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line.startsWith('{')) continue;
    try { const m = JSON.parse(line); pending.get(m.id)?.(m); pending.delete(m.id); } catch {}
  }
});
const call = (method, params) => new Promise((r) => { const n = ++id; pending.set(n, r); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'once', version: '1' } });
await new Promise((r) => setTimeout(r, 1200));            // let the extension attach
const res = await call('tools/call', { name: tool, arguments: JSON.parse(argsJson || '{}') });
console.log(JSON.stringify(res.result));
srv.stdin.end(); srv.kill('SIGKILL');
