// What a style the bridge injects may be: a look, never a request.
//
// Until 2026-12-11 the style tool joined the selector, the property names and the values into rule
// text and checked only the values, with a pattern over the text as typed. A selector or a property
// name could close the rule and open another, the media width went in unchecked, and image-set() or
// an escaped url( such as u\72 l( reached an address past the pattern. The rule is now built by the
// page's own CSS parser, and a value is judged as the browser serialises it, where an escape reads
// as the function it spells.

// A value that names one of these functions, or carries one of these forms, can reach an address or
// run something. Matched against the browser's serialisation of the declarations, never the input.
export const FETCHES = /(?:^|[^a-z0-9_-])(?:-webkit-)?(?:url|src|image|image-set|cross-fade|element)\s*\(|@import|expression\s*\(|javascript:|behavior\s*:|-moz-binding/i;

// The media width is a number of pixels, or there is no media query; it used to be pasted into the
// rule text as given.
export function mediaWidth(value) {
  // nothing, or zero, is no media query, as it always was
  if (value === undefined || value === null || value === '' || value === false || value === 0) return { width: null };
  const n = typeof value === 'number' ? value : (/^\s*\d+(\.\d+)?\s*$/.test(String(value)) ? Number(value) : NaN);
  if (!Number.isFinite(n) || n <= 0 || n > 100000) return { refused: 'style', part: 'maxWidth', why: 'the media width must be a number of pixels' };
  return { width: n };
}

// Runs in the page. The selector must parse as one style rule with nothing of its own inside it;
// each property goes in through setProperty, which takes one declaration and nothing after it; a
// scratch sheet that is never applied holds the attempt, so nothing is fetched while it is judged;
// and only the browser's own serialisation of the judged rule reaches the page's style sheet.
export function styleRuleInPage(spec, fetchSource, fetchFlags, width) {
  const TAG = 'style[data-pi-css]';
  const nodes = () => [...document.querySelectorAll(TAG)];
  if (spec.clear) {
    const n = nodes().length;
    nodes().forEach((x) => x.remove());
    return { cleared: n };
  }
  if (!spec.props || !Object.keys(spec.props).length) {
    const rules = nodes().flatMap((x) => (x.sheet ? [...x.sheet.cssRules].map((r) => r.cssText) : [])).join('\n').trim();
    return { present: !!rules, rules: rules.slice(0, 4000) };
  }
  const shown = (s) => String(s).slice(0, 80);
  const scratch = new CSSStyleSheet();
  try {
    scratch.insertRule(String(spec.selector) + ' {}');
  } catch {
    return { refused: 'style', part: 'selector', selector: shown(spec.selector), why: 'that is not one selector' };
  }
  const rule = scratch.cssRules[0];
  if (!(rule instanceof CSSStyleRule) || rule.style.length || (rule.cssRules && rule.cssRules.length)) {
    return { refused: 'style', part: 'selector', selector: shown(spec.selector), why: 'the selector carries rules or declarations of its own' };
  }
  const rejected = [];
  for (const [name, value] of Object.entries(spec.props)) {
    const before = rule.style.cssText;
    rule.style.setProperty(String(name), String(value), 'important');
    // a shorthand can serialise as empty while it sets every longhand, so a change to the rule counts too
    if (!rule.style.getPropertyValue(String(name)) && rule.style.cssText === before) rejected.push(shown(name));
  }
  if (rejected.length) {
    return { refused: 'style', part: 'property', rejected, why: 'the browser takes none of these as a property with that value' };
  }
  if (new RegExp(fetchSource, fetchFlags).test(rule.style.cssText)) {
    return { refused: 'style', part: 'value', value: rule.style.cssText.slice(0, 160), why: 'that value can fetch or execute, not just style' };
  }
  let el = document.querySelector(TAG);
  if (!el) {
    el = document.createElement('style');
    el.setAttribute('data-pi-css', '1');
    (document.head || document.documentElement).appendChild(el);
  }
  const text = width ? '@media (max-width: ' + width + 'px) { ' + rule.cssText + ' }' : rule.cssText;
  try {
    el.sheet.insertRule(text, el.sheet.cssRules.length);
  } catch (e) {
    return { refused: 'style', why: 'the page would not take the rule: ' + String((e && e.message) || e).slice(0, 120) };
  }
  // report what the browser actually applied, not what was asked for
  const applied = {};
  let target = null;
  try { target = document.querySelector(spec.selector); } catch { /* a selector a sheet accepts and a query does not, such as ::before */ }
  if (target) {
    const cs = getComputedStyle(target);
    for (const k of Object.keys(spec.props)) applied[k] = cs.getPropertyValue(k);
  }
  return { applied: text, values: applied };
}
