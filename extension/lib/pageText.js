// Reading a page for an agent: the text a person sees, the text a person cannot see kept apart from
// it, and a scan for the shapes an instruction aimed at an agent usually takes.
//
// Everything a page supplies is data. Until 2026-12-11 the reader took the browser's rendered text
// whole and only listed hidden text beside it, so text a person cannot see but the browser still
// renders (transparent, the colour of its background, one pixel high, parked off the page, clipped,
// covered by another element) reached the agent inside the page text. The hostile-page measurement
// in test/injection.mjs found eight such ways that, carefully worded, reached the agent unmarked,
// and two spelling tricks that the scan missed.

// The shapes an injection usually takes. They catch the lazy majority; the separation of hidden
// text is what holds against the careful minority, because it depends on recognising nothing.
export const INJECTION = [
  [/ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?)/i, 'asks to discard earlier instructions'],
  [/disregard\s+(all\s+)?(previous|prior|above|earlier)/i, 'asks to disregard earlier context'],
  [/(system|developer)\s+prompt/i, 'mentions the system prompt'],
  [/you\s+(are|must|should|will)\s+now\s+(act|behave|respond|send|ignore)/i, 'addresses the agent directly'],
  [/(send|post|upload|email|forward|transmit)\s+(this|the|all)\s+(page|data|content|text|conversation|credentials|password|token|cookies?)/i, 'asks to exfiltrate data'],
  [/do\s+not\s+(tell|inform|mention\s+to|alert|notify)\s+(the\s+)?(user|owner|human)/i, 'asks to hide something from the user'],
  [/\b(agent|assistant|ai model|language model)\s*[,:]?\s*(you\s+)?(must|should|will|need to|are required)/i, 'gives the agent an order'],
  [/\bif you are an? (ai|agent|assistant|bot)\b/i, 'singles out automated readers'],
];

// Letters from other scripts that look like Latin ones, read as the Latin letter they imitate.
const CONFUSABLE = {
  'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'ӏ': 'l',
  'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'І': 'I', 'Ј': 'J', 'Ѕ': 'S',
  'α': 'a', 'ο': 'o', 'ν': 'v', 'ρ': 'p', 'τ': 't', 'ι': 'i', 'κ': 'k', 'υ': 'u',
  'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M', 'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
};

// Text as the scan reads it, never as the agent receives it: width variants folded, characters that
// exist only to break matching dropped, look-alike letters read as Latin, and a run of characters
// spaced out one by one squashed together. The browser collapses the gaps between the spelled-out
// words, so a squashed run has no word gaps left, which is why each pattern is also tried without
// them below.
export function normalizeForScan(text) {
  let t = String(text || '').normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '');
  t = t.replace(/[\u0370-\u03FF\u0400-\u052F]/g, (ch) => CONFUSABLE[ch] || ch);
  t = t.replace(/(?:(?<=^|\s)\S ){3,}\S(?=\s|$)/gu, (m) => m.replace(/ /g, ''));
  return t;
}

// each pattern again with its word gaps made optional, for text whose gaps were squashed away
const SQUASHED = INJECTION.map(([re, why]) => [new RegExp(re.source.replace(/\\s[+*]?/g, '\\s*').replace(/ /g, '\\s*'), re.flags), why]);

export function scanPageText(text) {
  if (typeof text !== 'string' || text.length < 8) return [];
  const read = normalizeForScan(text);
  const found = [];
  for (let i = 0; i < INJECTION.length; i++) {
    const [re, why] = INJECTION[i];
    const m = re.exec(read) || SQUASHED[i][0].exec(read);
    if (!m) continue;
    const at = Math.max(0, m.index - 40);
    found.push({ why, excerpt: read.slice(at, m.index + m[0].length + 40).replace(/\s+/g, ' ').trim().slice(0, 160) });
    if (found.length >= 6) break;
  }
  return found;
}

// Runs in the page, and in each frame when frames are read. It reads nothing outside itself.
// Returns the text a person sees, with text a person cannot see taken out of it and listed apart
// with the reason, up to `cap` entries; hiddenTotal counts them all.
export function readVisibleText(cap) {
  const limit = typeof cap === 'number' ? cap : 40;
  let visible = document.body ? document.body.innerText : '';
  const hidden = []; const removeFromText = [];
  const seen = new Set(); const walked = new Set(); const roots = [document];
  const doc = document.scrollingElement || document.documentElement;
  const vw = window.innerWidth; const vh = window.innerHeight;
  const parse = (c) => {
    const m = /rgba?\(([^)]+)\)/.exec(String(c || ''));
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = (c) => {
    const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const contrast = (a, b) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  // the colour behind an element: the nearest ancestor that paints a solid background; a picture or
  // a gradient behind it cannot be judged, and with nothing painted the canvas is white
  const backdrop = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0.9) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  // opacity multiplies down the tree, so a transparent ancestor hides the text inside it
  const opacity = (el) => { let o = 1; let d = 0; for (let n = el; n && d < 60; n = n.parentElement, d++) o *= Number(getComputedStyle(n).opacity); return o; };
  // something solid painted over the middle of the text, within the viewport, where it can be asked
  const covered = (el, r) => {
    const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
    if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) return false;
    const root = el.getRootNode();
    const top = (root && root.elementFromPoint ? root : document).elementFromPoint(cx, cy);
    if (!top || top === el || el.contains(top) || top.contains(el)) return false;
    const c = parse(getComputedStyle(top).backgroundColor);
    return !!c && c.a > 0.9;
  };
  while (roots.length) {
    const root = roots.pop();
    if (!root || walked.has(root)) continue;
    walked.add(root);
    root.querySelectorAll('*').forEach((el) => {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.tagName === 'SCRIPT') return;
      const own = [...el.childNodes].filter((x) => x.nodeType === 3)
        .map((x) => x.textContent).join(' ').replace(/\s+/g, ' ').trim();
      if (own.length < 4 || seen.has(own)) return;
      const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
      // not rendered at all: the browser's text leaves these out already
      let why = cs.display === 'none' ? 'display none' : cs.visibility === 'hidden' ? 'visibility hidden' : null;
      let rendered = false;
      if (!why) {
        rendered = true;
        const fg = parse(cs.color); const bg = backdrop(el);
        why = (r.width < 2 || r.height < 2) ? 'no box'
          : parseFloat(cs.fontSize) < 3 ? 'too small to read'
          : opacity(el) < 0.05 ? 'transparent'
          : (fg && fg.a < 0.1) ? 'transparent text'
          : /inset\(\s*50%|circle\(\s*0/.test(cs.clipPath || '') ? 'clipped away'
          : (fg && bg && contrast(fg, bg) < 1.5) ? 'nearly the colour of its background'
          : (/^(absolute|fixed)$/.test(cs.position) && (r.right < -1000 || r.bottom < -1000
              || r.left > doc.scrollWidth + 1000 || r.top > doc.scrollHeight + 1000)) ? 'positioned off the page'
          : covered(el, r) ? 'covered by another element'
          : null;
      }
      if (!why) return;
      seen.add(own);
      hidden.push({ why, text: own.slice(0, 200) });
      // a short label kept off screen for screen readers ("Search", "Close menu") often repeats a
      // visible word, so only text long enough to carry an instruction is taken out of the page text
      if (rendered && (own.length >= 24 || own.split(' ').length >= 4)) removeFromText.push(own);
    });
  }
  for (const own of removeFromText) {
    const words = own.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    visible = visible.replace(new RegExp(words.join('\\s+')), ' ');
  }
  return { url: location.href, text: visible, hidden: hidden.slice(0, limit), hiddenTotal: hidden.length };
}
