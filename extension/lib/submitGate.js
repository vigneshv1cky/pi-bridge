// One answer to "would this press submit a form?", for every path that presses.
//
// Until 2026-12-10 the question was written out separately in seven places, and each looked only
// at the element it had matched or at the innermost element under the point. A submit button
// whose label sits in an inner element, which is how most sites mark one up, was therefore
// pressed without a yes; three of the copies treated a check that failed as a "no"; and a
// carriage return typed as text, trusted typing's focusing click, the pagination walk and the
// accessibility-tree fallback had no check at all.

// What a press would activate, asked in the page. It is serialised into pages and frames and runs
// there, so it reads nothing outside itself. As a page script it takes a spec; through the
// debugger it runs on a node, and the node is `this`.
//   by: 'point'    {x, y, selector?}  what a press at that point reaches; with a selector, the
//                                     element the selector names is judged as well
//       'selector' {selector}         the first element the selector matches
//       'label'    {want}             the one control whose visible label is `want`, or a unique prefix
//       'focus'                       whatever holds the caret
//       'node'                        `this`
//   click: true        press it too, by script, in the same turn of the page, and only when the
//                      answer allows it: confirm, or neither a submit nor a frame
//   unique: true       with click, press only when exactly one element matched
//   enabledOnly: true  with click, leave a disabled element unpressed
export function submitProbe(spec) {
  const s = spec || {};
  const self = this;
  const name = (n) => String((n && (n.innerText || n.value || (n.getAttribute && n.getAttribute('aria-label')))) || '')
    .replace(/\s+/g, ' ').trim();
  // a press activates the nearest element with activation behaviour, so a span or an icon inside
  // a button presses the button; a shadow root is left through its host
  const judge = (start) => {
    let el = start;
    if (el && el.nodeType !== 1) el = el.parentElement || null;
    if (!el) return { found: false, submits: false, inForm: false, inFrame: false, label: '', tag: '' };
    const inFrame = /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(el.tagName);
    const up = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
    let control = null;
    for (let n = el; n && !control; n = up(n)) {
      if (n.matches && n.matches('button, input, select, textarea, label, a[href], area[href], summary')) control = n;
    }
    // a label hands the press to the control it labels
    if (control && control.tagName === 'LABEL' && control.control) control = control.control;
    const submits = !!control && !!control.form && !control.matches(':disabled')
      && ((control.tagName === 'BUTTON' && control.type === 'submit')
        || (control.tagName === 'INPUT' && (control.type === 'submit' || control.type === 'image')));
    const inForm = !!((control && control.form) || (el.closest && el.closest('form')));
    const shown = control || el;
    return { found: true, submits, inForm, inFrame, label: name(shown).slice(0, 48), tag: shown.tagName.toLowerCase() };
  };
  let el = null;
  let matched = 0;
  if (s.by === 'node') {
    el = self || null;
    matched = el ? 1 : 0;
  } else if (s.by === 'point') {
    el = document.elementFromPoint(s.x, s.y);
    // a point inside an open shadow root answers with its host; the point is followed inward
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(s.x, s.y);
      if (!inner || inner === el) break;
      el = inner;
    }
    matched = el ? 1 : 0;
  } else if (s.by === 'selector') {
    const all = document.querySelectorAll(s.selector);
    el = all[0] || null;
    matched = all.length;
  } else if (s.by === 'label') {
    const want = String(s.want || '').toLowerCase();
    const all = [...document.querySelectorAll('button, a, [role=button], label, input[type=submit], input[type=button]')];
    const exact = all.filter((n) => name(n).toLowerCase() === want);
    const match = exact.length === 1 ? exact : all.filter((n) => name(n).toLowerCase().startsWith(want));
    el = match.length === 1 ? match[0] : null;
    matched = match.length;
  } else if (s.by === 'focus') {
    el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    matched = el ? 1 : 0;
  }
  const out = { ...judge(el), matched };
  if (s.by === 'point' && s.selector) {
    // the element the caller aimed at is judged too, so a point that answers with something
    // else, or with nothing, cannot turn a submit into a plain press
    const aimed = judge(document.querySelector(s.selector));
    if (aimed.submits) { out.submits = true; out.label = aimed.label || out.label; }
    if (aimed.inFrame) out.inFrame = true;
    if (aimed.inForm) out.inForm = true;
  }
  if (!s.click) return out;
  if (!el || (s.unique && matched !== 1)) return { ...out, clicked: false };
  if (s.enabledOnly && (el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'))) {
    return { ...out, disabled: true, clicked: false };
  }
  if (s.confirm !== true && (out.submits || out.inFrame)) return { ...out, clicked: false };
  el.click();
  return { ...out, clicked: true };
}

const FIX = 'call again with confirm: true';

// A check that did not answer is not a "no": the press is refused unless the caller holds a yes.
export function submitRefusal(probe, what) {
  if (!probe || typeof probe !== 'object' || typeof probe.submits !== 'boolean') {
    return { refused: 'submit', unverified: true, what: what || '',
             why: 'the page could not be asked whether this press submits a form', fix: FIX };
  }
  if (probe.submits) return { refused: 'submit', what: probe.label || what || '', why: 'this control submits a form', fix: FIX };
  if (probe.inFrame) {
    return { refused: 'submit', what: probe.label || what || '', why: 'the press lands on a frame, where a submit cannot be ruled out',
             fix: FIX + ', or address the control inside the frame by role and name' };
  }
  return null;
}

// Keys that submit. Enter, or a carriage return or line feed carried as text by typing or by any
// other key, is the implicit submission of the form under the caret; a space presses a focused
// button. Anything else cannot submit, and is never checked.
export function submittingKey({ key, text, typing }) {
  if (/[\r\n]/.test(String(text || ''))) return 'enter';
  if (typing) return null;
  if (/^(Enter|NumpadEnter)$/.test(key || '')) return 'enter';
  if (/^( |Space|Spacebar)$/.test(key || '')) return 'space';
  return null;
}

// The click that put the caret there is the better evidence, because an inactive tab does not
// always report focus; without it, whatever holds the caret is asked, and no answer is not a "no".
export function keyRefusal({ kind, typing, probe, clickedInForm }) {
  if (!kind) return null;
  const why = kind === 'space' ? 'a space presses the control that holds the focus'
    : typing ? 'a carriage return in the text submits the form under the caret'
      : 'this key submits the form under the caret';
  if (clickedInForm) return { refused: 'submit', why, fix: FIX };
  if (!probe || typeof probe !== 'object' || typeof probe.submits !== 'boolean') {
    return { refused: 'submit', unverified: true, why: 'the page could not be asked what holds the caret', fix: FIX };
  }
  if (probe.submits || probe.inForm) return { refused: 'submit', why, fix: FIX };
  return null;
}
