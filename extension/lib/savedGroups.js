// Deleting saved Pi groups, which are bookmark folders.
//
// Removal cannot be undone, and the ids can come from a listing by prefix, which reaches the
// owner's own folders. Until 2026-12-10 neither mattered: any listed id was removed without a yes,
// and a call in which every removal failed was reported as a success.

// The whole call is refused before anything is removed when it carries no yes, or when any id is
// not a folder titled like Pi's group, so a refusal never leaves a batch half deleted.
//   nodes[i]  the bookmark node for ids[i] as Chrome returns it, or null when there is none
export function deletionRefusal({ ids = [], nodes = [], groupTitle, confirm }) {
  if (confirm !== true) {
    return { refused: 'delete', why: 'deleting bookmarks cannot be undone', fix: 'call again with confirm: true' };
  }
  const want = String(groupTitle || '').trim().toLowerCase();
  const bad = [];
  ids.forEach((id, i) => {
    const node = nodes[i];
    if (!node) bad.push({ id, why: 'no such bookmark' });
    else if (node.url) bad.push({ id, why: 'a bookmark, not a folder' });
    // a session's group is titled after the session since 2026-12-11, "Pi · agent 8050", so a saved one is too
    else if (!((title) => title === want || title.startsWith(want + ' · '))(String(node.title || '').trim().toLowerCase())) {
      bad.push({ id, why: 'a folder titled ' + JSON.stringify(node.title || '') });
    }
  });
  if (bad.length) {
    return { refused: 'delete', bad, why: 'only folders titled ' + groupTitle + ', alone or followed by a session name, are saved Pi groups, so nothing was deleted' };
  }
  return null;
}

// A deletion that threw is not a deletion that happened: any failed removal makes the call a
// failure, and the reply says which ids went and which did not.
export function deletionOutcome(removed, failed) {
  if (!failed.length) return { removed, failed };
  return { ok: false, removed, failed,
           why: failed.length + ' of ' + (removed.length + failed.length) + ' saved groups could not be removed' };
}
