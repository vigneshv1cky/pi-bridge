// Site rules: which sites the bridge may open, read or act on, set by the owner in
// ~/.pi-bridge/sites.json and any file in ~/.pi-bridge/sites.d/ (2026-12-11).
//
//   block  never opened, read or acted on
//   ask    opened and read freely; an action there needs the owner's approval, asked for by the
//          agent in its session and passed back as ownerApproved, in his words
//   allow  when the list has entries, every site not on it or on the ask list counts as blocked
//
// An entry names a host and every subdomain of it: "example.com" covers "shop.example.com" too.
// Block wins over ask, and ask over allow. Only web addresses are judged: a blank tab or an
// extension page has no site.

const hostOf = (url) => {
  try {
    const u = new URL(String(url || ''));
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/\.$/, '') : null;
  } catch { return null; }
};

const entry = (e) => String(e || '').toLowerCase().trim().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
const covers = (host, e) => { const x = entry(e); return !!x && (host === x || host.endsWith('.' + x)); };

// the rules of several files as one set; anything that is not a list of names is ignored
export function mergeRules(sources) {
  const out = { block: [], ask: [], allow: [] };
  for (const s of sources || []) {
    if (!s || typeof s !== 'object') continue;
    for (const k of ['block', 'ask', 'allow']) {
      if (Array.isArray(s[k])) for (const e of s[k]) if (typeof e === 'string' && entry(e)) out[k].push(entry(e));
    }
  }
  return out;
}

export function ruleFor(url, rules) {
  const host = hostOf(url);
  if (!host || !rules) return null;
  if ((rules.block || []).some((e) => covers(host, e))) return { host, rule: 'block', why: 'that site is on the block list' };
  if ((rules.ask || []).some((e) => covers(host, e))) return { host, rule: 'ask' };
  if ((rules.allow || []).length && !(rules.allow || []).some((e) => covers(host, e))) {
    return { host, rule: 'block', why: 'that site is not on the allow list' };
  }
  return null;
}

// kind: 'navigate' (opening an address), 'read' (reading the page a tab holds) or 'act'
export function siteRefusal({ url, kind, rules, ownerApproved }) {
  const r = ruleFor(url, rules);
  if (!r) return null;
  if (r.rule === 'block') {
    return { refused: 'site', host: r.host, rule: 'block', why: r.why, fix: 'the owner decides in ~/.pi-bridge/sites.json; ask him in your session if the site is needed' };
  }
  if (r.rule === 'ask' && kind === 'act' && !(typeof ownerApproved === 'string' && ownerApproved.trim().length >= 8)) {
    return { refused: 'site', host: r.host, rule: 'ask', why: 'that site is ask-first: an action there needs the owner\'s approval',
             fix: 'ask the owner in your session what you are about to do on ' + r.host + ', then call again with ownerApproved set to what he approved, in words' };
  }
  return null;
}

// Executable, installer, script and configuration-profile extensions that require explicit owner
// approval even on a confirmed pi_download call. Checked against the explicit filename (if given)
// and the URL pathname's basename so host names like ".com" never false-positive.
export const DANGEROUS_DOWNLOAD_EXT = /\.(dmg|pkg|mpkg|app|command|sh|bash|zsh|exe|msi|msp|bat|cmd|ps1|vbs|vbe|wsf|wsh|scr|pif|jar|apk|deb|rpm|appimage|iso|img|action|workflow|scpt|applescript|osa|mobileconfig|terminal)$/i;

function dangerousExtOf(url, filename) {
  const names = [];
  if (typeof filename === 'string' && filename.trim()) names.push(filename.trim().split(/[\\/]/).pop());
  try {
    const seg = decodeURIComponent(new URL(String(url || '')).pathname.split('/').pop() || '');
    if (seg) names.push(seg);
  } catch { /* non-URL string */ }
  for (const name of names) {
    const m = DANGEROUS_DOWNLOAD_EXT.exec(name);
    if (m) return m[0].toLowerCase();
  }
  return null;
}

export function downloadRefusal({ url, filename, confirm, ownerApproved }) {
  if (confirm !== true) {
    return { refused: 'download', url: String(url || '').slice(0, 160), why: 'this writes a file to disk', fix: 'call again with confirm: true' };
  }
  const ext = dangerousExtOf(url, filename);
  if (ext && !(typeof ownerApproved === 'string' && ownerApproved.trim().length >= 8)) {
    return { refused: 'dangerous-download', ext, url: String(url || '').slice(0, 160),
             why: `downloading an executable or installer (${ext}) requires the owner's explicit approval`,
             fix: 'ask the owner in your session, then call again with confirm: true and ownerApproved set to what he approved, in words' };
  }
  return null;
}
