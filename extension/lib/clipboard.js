// Whether text read back from the clipboard after the app's Copy is the page's.
//
// The clipboard is the owner's as well as the page's, so the text counts only when the copy is
// proved: by the copy event the app fires when its Copy runs, or by a clipboard that was read
// before the copy and has changed since. Until 2026-12-10 a first read that failed skipped the
// only comparison, and whatever the clipboard held afterwards, a password the owner had copied
// included, came back as the page's text.
//   before  the read made before the copy: { text } or { error }
//   copied  whether the page saw a copy event
export function copyVerdict({ before, text, copied }) {
  if (typeof text !== 'string') return { ok: false, why: 'the clipboard could not be read' };
  if (copied === true) return { ok: true, text };
  const known = !!before && !before.error && typeof before.text === 'string';
  if (!known) {
    return { ok: false, unverified: true,
             why: 'the clipboard could not be read before the copy and the app reported no copy, so what it holds may be the owner\'s own' };
  }
  if (before.text === text) {
    return { ok: false, clipboardUnchanged: true, why: 'the app did not copy anything: Copy may be disabled with no selection' };
  }
  return { ok: true, text };
}
