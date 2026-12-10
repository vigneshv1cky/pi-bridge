// The retry journal: a caller that supplies an idempotency key gets the first reply again for five
// minutes, so a retry after a dropped reply cannot act twice.
//
// Until 2026-12-10 it stored refusals as well, so a retry that carried the confirm a refusal had
// asked for got the refusal back for five minutes; and it recorded a reply only once the call
// had finished, so a retry sent while the first call was still running acted a second time.

const TTL_MS = 5 * 60 * 1000;
const MAX = 64;

function safeParse(text) { try { return JSON.parse(text); } catch { return null; } }

// a stored reply handed back again, marked as a replay with its age
export function asReplay(reply, ageMs) {
  const content = (reply.content || []).map((c) => (c.type === 'text'
    ? { ...c, text: JSON.stringify({ ...(safeParse(c.text) || { text: c.text }), replayed: true, replayAgeMs: ageMs }) }
    : { ...c }));
  return { ...reply, content };
}

// A refusal means a gate stopped the call before anything happened, so there is nothing a replay
// would protect, and replaying it blocks the corrected retry. A refusal is an error reply whose
// body names what was refused, or whose text begins with the word.
export function isRefusal(reply) {
  if (!reply || !reply.isError) return false;
  const first = (reply.content || [])[0];
  const text = first && first.type === 'text' ? String(first.text || '') : '';
  if (/^refused\b/i.test(text)) return true;
  const body = safeParse(text);
  if (!body || typeof body !== 'object') return false;
  return Array.isArray(body.refused) ? body.refused.length > 0 : !!body.refused;
}

export function createJournal({ ttlMs = TTL_MS, max = MAX, now = () => Date.now() } = {}) {
  const entries = new Map();   // key -> { at, ok, reply }
  const inflight = new Map();  // key -> the reply still being produced
  const get = (key) => {
    const kept = entries.get(key);
    if (!kept) return null;
    if (now() - kept.at > ttlMs) { entries.delete(key); return null; }
    return kept;
  };
  const put = (key, reply) => {
    entries.set(key, { at: now(), ok: !reply.isError, reply });
    if (entries.size <= max) return;
    // a failure is cheaper to lose than the record of an action that already happened
    const t = now();
    for (const [k, v] of entries) { if (t - v.at > ttlMs) { entries.delete(k); return; } }
    for (const [k, v] of entries) { if (!v.ok) { entries.delete(k); return; } }
    entries.delete(entries.keys().next().value);
  };
  return {
    // runs the call, or hands back the reply a call with the same key already produced
    async run(key, call) {
      if (key) {
        const kept = get(key);
        if (kept) return asReplay(kept.reply, now() - kept.at);
        // a call with the key while the first is still running waits for that one rather than
        // acting again: a caller that gave up waiting and retried is the usual way it arrives
        const running = inflight.get(key);
        if (running) return asReplay(await running, 0);
      }
      const pending = Promise.resolve().then(call);
      if (key) inflight.set(key, pending);
      try {
        const out = await pending;
        if (key && !isRefusal(out)) put(key, out);
        return out;
      } finally {
        if (key && inflight.get(key) === pending) inflight.delete(key);
      }
    },
  };
}
