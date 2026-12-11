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
//                      answer allows it: confirm, or no submit (and no frame, with frames: true)
//   frames: true       a frame counts against the press, as it does under a coordinate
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
    if (!el) return { found: false, submits: false, inForm: false, owned: false, singleLine: false, editable: false, inFrame: false, label: '', tag: '' };
    // a nested document hides what a press inside it reaches; an embedded image, video or PDF does not
    const inFrame = /^(IFRAME|FRAME)$/.test(el.tagName);
    const up = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;
    // a component that declares itself a submit, a custom element or anything with a button role
    // carrying type=submit, submits its form by script, where no native check can see it
    const declares = (n) => n.nodeType === 1 && /^submit$/i.test(String(n.getAttribute('type') || ''))
      && (n.tagName.includes('-') || String(n.getAttribute('role') || '').toLowerCase() === 'button');
    let control = null;
    let scripted = false;
    for (let n = el; n && !control; n = up(n)) {
      if (n.matches && n.matches('button, input, select, textarea, label, a[href], area[href], summary')) {
        control = n;
        // a native control a component renders in its shadow root belongs to no form, so the
        // component around it answers for the press when it declares itself a submit
        if (!n.form && n.getRootNode() !== n.ownerDocument) {
          for (let h = up(n); h && h.tagName !== 'FORM'; h = up(h)) if (declares(h)) { control = h; scripted = true; break; }
        }
      } else if (declares(n)) {
        control = n;
        scripted = true;
      }
    }
    // a label hands the press to the control it labels
    if (control && !scripted && control.tagName === 'LABEL' && control.control) control = control.control;
    // a scripted submit's form is the one its form attribute names, or the one around it
    const formOf = (c) => {
      if (!scripted) return c.form || null;
      const named = c.getAttribute('form');
      const byId = named ? c.ownerDocument.getElementById(named) : null;
      if (byId && byId.tagName === 'FORM') return byId;
      for (let n = up(c); n; n = up(n)) if (n.tagName === 'FORM') return n;
      return null;
    };
    const form = control ? formOf(control) : null;
    // a form whose method is dialog only closes its dialog: nothing leaves the page
    const method = form ? String(control.getAttribute('formmethod') || form.getAttribute('method') || '').toLowerCase() : '';
    // a component's own disabled state is its script's to honour, so a scripted submit stays one
    const submits = !!form && method !== 'dialog' && (scripted
      || (!control.matches(':disabled')
        && ((control.tagName === 'BUTTON' && control.type === 'submit')
          || (control.tagName === 'INPUT' && (control.type === 'submit' || control.type === 'image')))));
    // in a form: the control's own form, or any form around the element, crossing shadow roots,
    // because a field inside a component belongs to the form around the component
    let around = false;
    for (let n = el; n && !around; n = up(n)) if (n.tagName === 'FORM') around = true;
    // the one kind of field a typed line break submits; a textarea or an editor takes it as text
    const singleLine = el.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|reset|image|file|hidden|range|color)$/i.test(el.type || '');
    const shown = control || el;
    return { found: true, submits, inForm: !!form || around, owned: !!form, singleLine, editable: el.isContentEditable === true,
             inFrame, label: name(shown).slice(0, 48), tag: shown.tagName.toLowerCase() };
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
  // which frame holds the caret is told by the document that has focus
  if (s.by === 'focus') out.hasFocus = document.hasFocus();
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
  if (s.confirm !== true && (out.submits || (s.frames === true && out.inFrame))) return { ...out, clicked: false };
  el.click();
  return { ...out, clicked: true };
}

// Which frame holds the caret, when the top document's focus is a frame element: every frame is
// asked, and the one whose focus sits on a field, or on an editable body, answers for the press.
// A frame keeps its focused element after the caret leaves it, so the frame that reports having
// focus is preferred; none, or several that cannot be told apart, is no answer.
export function heldFocus(results) {
  const held = (results || []).filter((p) => p && p.found && !p.inFrame && (!/^(body|html)$/.test(p.tag || '') || p.editable));
  const focused = held.filter((p) => p.hasFocus === true);
  if (focused.length === 1) return focused[0];
  return held.length === 1 ? held[0] : null;
}

const FIX = 'call again with confirm: true';

// A check that did not answer is not a "no": the press is refused unless the caller holds a yes.
// A frame counts only where the press is a coordinate (frames: true), as it always did: a press
// aimed at an element by selector, label or role and name clicked into a frame before 2026-12-10,
// and refusing it there broke iframe editors without anything having been asked for.
export function submitRefusal(probe, what, { frames = false } = {}) {
  if (!probe || typeof probe !== 'object' || typeof probe.submits !== 'boolean') {
    return { refused: 'submit', unverified: true, what: what || '',
             why: 'the page could not be asked whether this press submits a form', fix: FIX };
  }
  if (probe.submits) return { refused: 'submit', what: probe.label || what || '', why: 'this control submits a form', fix: FIX };
  if (frames && probe.inFrame) {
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

// For a key, the click that put the caret there is the better evidence, because an inactive tab
// does not always report focus; without it, whatever holds the caret is asked, and no answer is
// not a "no". A line break typed as text is judged by the field itself: it submits only from a
// single-line field or a submit control, and in a textarea or an editor it is text, whatever the
// last click on the tab, which may belong to a page the tab has since left.
export function keyRefusal({ kind, typing, probe, clickedInForm }) {
  if (!kind) return null;
  const answered = !!probe && typeof probe === 'object' && typeof probe.submits === 'boolean';
  const unanswered = { refused: 'submit', unverified: true, why: 'the page could not be asked what holds the caret', fix: FIX };
  if (typing) {
    if (!answered) return unanswered;
    if (probe.submits || (probe.singleLine && probe.inForm)) {
      return { refused: 'submit', why: 'a carriage return in the text submits the form under the caret', fix: FIX };
    }
    return null;
  }
  const why = kind === 'space' ? 'a space presses the control that holds the focus' : 'this key submits the form under the caret';
  if (clickedInForm) return { refused: 'submit', why, fix: FIX };
  if (!answered) return unanswered;
  if (probe.submits || probe.inForm) return { refused: 'submit', why, fix: FIX };
  return null;
}
