// Closing a set of tabs, with the one rule that matters: a tab that refused to close stays
// in the record, because clearing it wholesale once left survivors unprovable and a window
// of them unclosable by any tool (2026-12-09).
export async function closeTabs(ids, { remove, unmark }) {
  const closed = [];
  const refused = [];
  for (const id of ids) {
    let ok = false;
    try { await remove(id); ok = true; }
    catch (e) {
      // "no tab with id" means it is already gone: that is a close, not a refusal, and
      // leaving it in the record made a phantom that every later call reported again
      ok = /no tab with id|not found/i.test(String((e && e.message) || e));
    }
    if (ok) { closed.push(id); unmark(id); } else { refused.push(id); }
  }
  return { closed, refused };
}
