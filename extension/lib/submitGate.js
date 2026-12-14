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
//   enter: true        with by: 'point', follow the point into a frame: one this document can
//                      read is entered, one from another origin is named by its path for the
//                      extension to ask; a coordinate press leaves it unset and stays on the frame
//   path: [i, ...]     with by: 'point', answer only in the frame at this path from the top
// What a press does that cannot be undone, judged by the control's own label, or for a field by
// the label of the button its form submits with, and by card fields in the form (2026-12-11). The
// words are English; a control labelled in another language is not recognised.
export const IRREVERSIBLE = [
  ['purchase', /\b(place (your )?order|buy( now)?|purchase|pay( now)?|checkout|check out|complete (your )?(order|purchase|payment)|confirm (and pay|order|purchase|payment)|submit (order|payment)|book now|reserve now|place bid|donate)\b/i],
  ['money', /\b(transfer|send money|withdraw|wire)\b/i],
  ['delete', /\b(delete|erase|destroy|deactivate|close (my |your )?account|cancel (my |your )?(account|subscription|membership|order)|empty (trash|bin))\b/i],
  ['send', /\b(send|post|publish|tweet|share|reply( all)?|e-?sign|sign and submit)\b/i],
];
export function irreversibleKind(label, { payment = false } = {}) {
  if (payment) return 'purchase';
  const text = String(label || '');
  for (const [kind, re] of IRREVERSIBLE) if (re.test(text)) return kind;
  return null;
}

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
    // what the press would do that cannot be undone: the control's own label; for a field, the label of
    // the button its form submits with; a form holding card fields is a payment whatever it says
    const formAround = form || (() => { for (let n = el; n; n = up(n)) if (n.tagName === 'FORM') return n; return null; })();
    const payment = !!formAround && !!formAround.querySelector('[autocomplete^="cc-"], input[name*="card" i], input[name*="cvv" i], input[name*="cvc" i]');
    const isField = !control || /^(INPUT|TEXTAREA|SELECT)$/.test(control.tagName) && !/^(submit|image|button|reset)$/i.test(control.type || '');
    const defaultButton = isField && formAround ? formAround.querySelector('button:not([type]), button[type=submit], input[type=submit], input[type=image]') : null;
    const kindOf = (text) => { for (const [kind, src] of (s.irreversible || [])) if (new RegExp(src, 'i').test(text)) return kind; return null; };
    // a control is judged by its own label; a field by what its form submits with, which only a key
    // or a submitting call reaches: clicking into a field to type in it undoes nothing
    const irreversible = isField ? null : (payment && submits ? 'purchase' : kindOf(name(shown)));
    const formIrreversible = isField && formAround ? (payment ? 'purchase' : (defaultButton ? kindOf(name(defaultButton)) : null)) : null;
    return { found: true, submits, inForm: !!form || around, owned: !!form, singleLine, editable: el.isContentEditable === true,
             inFrame, label: name(shown).slice(0, 48), tag: shown.tagName.toLowerCase(), irreversible, formIrreversible };
  };
  let el = null;
  let matched = 0;
  let entered = 0;
  let framePath = null;
  let framePoint = null;
  if (s.by === 'node') {
    el = self || null;
    matched = el ? 1 : 0;
  } else if (s.by === 'point') {
    // asked in every frame on behalf of one: only the frame at the end of the path answers, and a
    // frame works out its own path from the top, since no frame can see where another one sits
    if (Array.isArray(s.path)) {
      const own = [];
      try {
        for (let w = window; w !== w.top; w = w.parent) {
          const p = w.parent;
          let i = 0;
          while (i < p.length && p[i] !== w) i++;
          if (i >= p.length) return { elsewhere: true };
          own.unshift(i);
        }
      } catch { return { elsewhere: true }; }
      if (own.join('.') !== s.path.join('.')) return { elsewhere: true };
    }
    // a point inside an open shadow root answers with its host; the point is followed inward
    const deepest = (doc, px, py) => {
      let e = doc.elementFromPoint(px, py);
      while (e && e.shadowRoot) {
        const inner = e.shadowRoot.elementFromPoint(px, py);
        if (!inner || inner === e) break;
        e = inner;
      }
      return e;
    };
    // where a frame's own viewport starts, and which of its parent's frames it is; a frame drawn
    // with a transform does not map a point by subtraction, so it is not entered
    const entry = (f, px, py) => {
      const owner = f.ownerDocument.defaultView;
      if (!owner || !f.contentWindow) return null;
      const r = f.getBoundingClientRect();
      const cs = owner.getComputedStyle(f);
      if ((cs.transform && cs.transform !== 'none') || Math.abs(r.width - f.offsetWidth) > 1 || Math.abs(r.height - f.offsetHeight) > 1) return null;
      let index = -1;
      for (let i = 0; i < owner.length; i++) if (owner[i] === f.contentWindow) { index = i; break; }
      if (index < 0) return null;
      return { index, x: px - (r.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0)),
               y: py - (r.top + f.clientTop + (parseFloat(cs.paddingTop) || 0)) };
    };
    let x = s.x;
    let y = s.y;
    el = deepest(document, x, y);
    // with enter, a frame this document can read is entered, the point carried into its coordinates
    // and asked again there, and a frame from another origin is left for the extension to ask, with
    // the path to it and the point in its own coordinates. Only a press aimed at an element enters:
    // a coordinate press that lands on a frame stays on the frame element, and is refused
    const path = [];
    for (let depth = 0; s.enter === true && depth < 4 && el && /^(IFRAME|FRAME)$/.test(el.tagName); depth++) {
      const at = entry(el, x, y);
      if (!at) break;
      let inner = null;
      try { inner = el.contentDocument; } catch { inner = null; }
      path.push(at.index);
      if (!inner) { framePath = path.slice(); framePoint = { x: at.x, y: at.y }; break; }
      x = at.x;
      y = at.y;
      el = deepest(inner, x, y);
      entered++;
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
  if (entered) out.entered = entered;
  if (framePath) { out.framePath = framePath; out.framePoint = framePoint; }
  // which frame holds the caret is told by the document that has focus
  if (s.by === 'focus') out.hasFocus = document.hasFocus();
  if (s.by === 'point' && s.selector) {
    // the element the caller aimed at is judged too, so a point that answers with something
    // else, or with nothing, cannot turn a submit into a plain press; a frame the point went into
    // has been judged by what the point reaches inside it
    const aimed = judge(document.querySelector(s.selector));
    if (aimed.submits) { out.submits = true; out.label = aimed.label || out.label; }
    if (aimed.inFrame && !entered) out.inFrame = true;
    if (aimed.inForm) out.inForm = true;
    if (aimed.irreversible && !out.irreversible) { out.irreversible = aimed.irreversible; out.label = aimed.label || out.label; }
    if (aimed.formIrreversible && !out.formIrreversible) out.formIrreversible = aimed.formIrreversible;
  }
  if (!s.click) return out;
  if (!el || (s.unique && matched !== 1)) return { ...out, clicked: false };
  if (s.enabledOnly && (el.disabled === true || (el.getAttribute && el.getAttribute('aria-disabled') === 'true'))) {
    return { ...out, disabled: true, clicked: false };
  }
  if (s.approved !== true && s.confirm !== true && (out.submits || (s.frames === true && out.inFrame))) return { ...out, clicked: false };
  if (s.approved !== true && out.irreversible) return { ...out, clicked: false };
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

// A press that lands on a frame from another origin is followed into it. The page cannot see past
// the frame element, but the frame can be asked itself: the frame at the end of the path says what
// the point holds, in its own coordinates, as many frames deep as the press goes, up to a limit.
// An answer that cannot be had is no answer, and a probe that names no path, because its frame
// could not be mapped, comes back as it was, still on the frame. Until 2026-12-11 a press aimed at
// a frame by selector, label or role and name was sent into it unseen.
export async function insideFrames(probe, ask, { depth = 4 } = {}) {
  let p = probe;
  let path = [];
  for (let i = 0; p && p.inFrame && Array.isArray(p.framePath) && p.framePoint; i++) {
    if (i >= depth) return null;
    path = path.concat(p.framePath);
    const answer = await Promise.resolve().then(() => ask(path, p.framePoint)).catch(() => null);
    if (!answer || typeof answer !== 'object' || typeof answer.submits !== 'boolean') return null;
    p = { ...answer, path };
  }
  return p;
}

const FIX = 'call again with confirm: true';

// A press that cannot be undone waits for the owner, whatever the agent has confirmed: buying or
// paying, moving money, deleting, and sending or publishing. His approval is asked for by the agent
// in its session and passed back in his words.
const DOES = { purchase: 'buy or pay', money: 'move money', delete: 'delete something', send: 'send or publish something' };
//   keys: true   a key or a submitting call: a field answers for the form it would submit
export function approvalRefusal(probe, what, { keys = false } = {}) {
  if (!probe || typeof probe !== 'object') return null;
  const kind = probe.irreversible || (keys ? probe.formIrreversible : null);
  if (!kind) return null;
  return { refused: 'irreversible', kind, what: probe.label || what || '',
           why: (keys ? 'this would submit a form that would ' : 'this press would ') + (DOES[kind] || 'do something') + ', which cannot be undone',
           fix: 'ask the owner in your session, then call again with ownerApproved set to what he approved, in words' };
}
// an approval is the owner's words, not a flag
export const approvedOf = (cmd) => !!cmd && typeof cmd.ownerApproved === 'string' && cmd.ownerApproved.trim().length >= 8;

// A check that did not answer is not a "no": the press is refused unless the caller holds a yes.
// With frames: true a press that still ends on a frame is refused too, because nothing saw what it
// reaches. A coordinate press is never followed into a frame; a press aimed at an element is, by
// the page for a frame of its own origin and by insideFrames for any other, so only a frame that
// neither could see into is left. Refusing every frame broke iframe editors on 2026-12-10.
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
