// Closing a set of tabs, with the one rule that matters: a tab that refused to close stays
// in the record, because clearing it wholesale once left survivors unprovable and a window
// of them unclosable by any tool (2026-12-09).
export async function closeTabs(ids, { remove, unmark }) {
  const closed = [];
  const refused = [];
  for (const id of ids) {
    let ok = false;
    try { await remove(id); ok = true; } catch { ok = false; }
    if (ok) { closed.push(id); unmark(id); } else { refused.push(id); }
  }
  return { closed, refused };
}
