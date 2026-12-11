// Page traffic can carry secrets, so the obvious ones are redacted before a reply leaves the
// server.
//
// Until 2026-12-10 the network reply passed response bodies through untouched while the HAR
// export scrubbed the same bodies, and both left a credential alone unless it had a known shape:
// a token endpoint's opaque refresh token went into the transcript either way.

export const SENSITIVE_KEY = /(token|secret|password|passwd|api[-_]?key|auth|session|sig|signature|credential|cookie|bearer)/i;
export const TOKEN_SHAPES = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/g,
  /\b(ghp|gho|ghs)_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

export function redactText(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text.slice(0, 200000);
  for (const re of TOKEN_SHAPES) out = out.replace(re, '[redacted]');
  return out;
}

export function redactUrl(url) {
  const raw = String(url || '');
  try {
    const u = new URL(raw);
    let touched = false;
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_KEY.test(key)) { u.searchParams.set(key, '[redacted]'); touched = true; }
    }
    if (u.username || u.password) { u.username = ''; u.password = ''; touched = true; }
    return touched ? u.toString() : raw;
  } catch { return raw; }
}

// The names a body field carries when its value is a credential. Narrower than the query-string
// test above, which also catches names merely containing "auth" or "sig": in a body that would
// blank page data such as an author.
export const SENSITIVE_FIELD = /(token|secret|password|passwd|api[-_]?key|cookie|session[-_]?id|authorization|credentials?)$/i;

// A response body. The value of every field named like a credential is blanked, in JSON and in
// form-encoded text, by pattern rather than by parsing, so a body cut short at its size limit is
// still scrubbed and keeps its formatting; then the token shapes go, as in any text.
export function redactBody(text) {
  if (typeof text !== 'string' || !text) return text;
  const out = text.slice(0, 200000)
    .replace(/("([A-Za-z0-9_.-]*)"\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?)/g,
      (m, head, key) => (SENSITIVE_FIELD.test(key) ? head + '"[redacted]"' : m))
    .replace(/(^|[?&\s])([A-Za-z0-9_.-]+)=([^&\s"]+)/g,
      (m, lead, key) => (SENSITIVE_FIELD.test(key) ? lead + key + '=[redacted]' : m));
  return redactText(out);
}

// the replies that carry page traffic, scrubbed in place before they reach the transcript; a
// response body gets the same treatment whether it arrives in a network row or in the HAR
export function scrubTraffic(name, result) {
  if (!['pi_network', 'pi_har', 'pi_console'].includes(name) || !result) return result;
  if (Array.isArray(result.rows)) {
    result.rows = result.rows.map((r) => ({ ...r, url: r.url ? redactUrl(r.url) : r.url,
      ...(typeof r.body === 'string' ? { body: redactBody(r.body) } : {}) }));
  }
  if (Array.isArray(result.console)) result.console = result.console.map((c) => ({ ...c, text: redactText(c.text) }));
  if (Array.isArray(result.errors)) result.errors = result.errors.map((c) => ({ ...c, text: redactText(c.text) }));
  if (result.har && result.har.log && Array.isArray(result.har.log.entries)) {
    result.har.log.entries = result.har.log.entries.map((e) => ({ ...e,
      request: { ...e.request, url: redactUrl(e.request.url) },
      response: { ...e.response, content: { ...e.response.content, text: redactBody(e.response.content.text) } } }));
  }
  result.redacted = 'sensitive query values, body fields named like credentials, bearer tokens, JWTs, provider keys and userinfo become [redacted]';
  return result;
}
