import { closeTabs } from './closeTabs.js';

// The record of tabs Pi opened, and what close-all may close.
//
// The record is durable because a reload of the extension clears session storage, and a cleared
// record is how close-all once stopped recognising the tabs it had created (2026-12-09). Durable
// storage also outlives the browser, though, and Chrome numbers tabs afresh in every browser
// session: a record written in the last session names tabs that are gone, and its numbers are
// handed out again, to the owner's tabs as well. Before 2026-12-10 nothing cleared it, so the
// first close-all after a restart could close whichever of his tabs had inherited a number.

// The record, read once from `store` and written back on every change.
//   store.read()      the stored list, or a promise of it
//   store.write(ids)  replaces the stored list
export function createTabRecord(store) {
  const ids = new Set();
  let reading = null;        // the one read of the stored copy, shared by every caller
  let ready = false;         // the stored copy is merged, or deliberately set aside
  let generation = 0;        // a browser start bumps it, so a read begun before the start is discarded
  let dirty = false;         // changed while the stored copy was still being read
  const dropped = new Set(); // closed while the stored copy was still being read
  const write = () => Promise.resolve().then(() => store.write([...ids])).catch(() => undefined);
  return {
    ids,
    load() {
      if (!reading) {
        const gen = generation;
        reading = (async () => {
          const kept = await Promise.resolve().then(() => store.read()).catch(() => null);
          if (gen === generation && Array.isArray(kept)) {
            for (const id of kept) if (Number.isInteger(id) && !dropped.has(id)) ids.add(id);
          }
          dropped.clear();
          ready = true;
          // a change made during the read is written now, merged with what was stored, rather
          // than overwriting the stored copy with the part of it this worker had seen
          if (dirty) { dirty = false; write(); }
        })();
      }
      return reading;
    },
    mark(id) {
      if (ids.has(id)) return;
      ids.add(id);
      dropped.delete(id);
      if (ready) write(); else dirty = true;
    },
    unmark(id) {
      const had = ids.delete(id);
      if (!ready) { dropped.add(id); dirty = true; return; }
      if (had) write();
    },
    // the browser has started: every stored number belongs to a session that has ended
    browserStarted() {
      generation++;
      ids.clear();
      dropped.clear();
      dirty = false;
      ready = true;
      if (!reading) reading = Promise.resolve();
      write();
    },
  };
}

// Closing one tab by its id. An id outside the record may name one of the owner's tabs, and a
// wrong id must fail rather than shut something he is using, so it needs force and confirm
// together. The rule close-all keeps holds here too: a tab Chrome refused to close stays in the
// record and the reply says so. Until 2026-12-10 the refusal was swallowed, the tab unmarked and
// the close reported, and a call naming no tab was reported as a success.
export async function closeOneTab(id, { opened, force, confirm, ungroup, remove, unmark }) {
  if (!id) return { ok: false, why: 'give the tabId of the tab to close' };
  if (!opened.has(id) && !(force === true && confirm === true)) {
    return { tabId: id, refused: 'not-mine', why: 'that tab is not in Pi\'s tab record',
             fix: 'pass force: true with confirm: true to close it anyway' };
  }
  // a group that dies with its window can be saved by Chrome into the bookmarks bar, so the tab
  // leaves its group before it closes
  await Promise.resolve().then(() => ungroup(id)).catch(() => undefined);
  const { refused } = await closeTabs([id], { remove, unmark });
  if (refused.length) return { tabId: id, refused, why: 'Chrome did not close the tab, so it stays in Pi\'s record' };
  return { closed: id };
}

// Closing a whole window named by its tab addresses. The addresses prove which window was meant,
// not whose it is, and the inventory lists every window's addresses, the owner's included. Confirm
// alone therefore closes a window only when every tab in it is Pi's: in the record, or the blank
// keeper close-all leaves. Any other window, the owner's or one left by an earlier session, closes
// only on force and confirm together, which is what the README always promised; until 2026-12-10
// confirm alone closed any window whose addresses were listed.
export function closeWindowRefusal({ tabs = [], opened = new Set(), keeperTabId, force, confirm }) {
  const strangers = tabs.filter((t) => !t || !(opened.has(t.id) || t.id === keeperTabId));
  if (!strangers.length) return null;
  if (force === true && confirm === true) return null;
  return { refused: 'not-mine', strangers: strangers.length,
           why: strangers.length + ' tab(s) in that window are not in Pi\'s record',
           fix: 'pass force: true with confirm: true to close it anyway' };
}

// Where a tab of Pi's may be: in Pi's window, in the group this worker made or joined, or in any
// group titled Pi. The last is what survives a worker that has lost track of its window, after an
// idle restart or a reload beside a tab it does not own; a group alone proves nothing, so it
// counts only for a tab that is in the record as well.
const inPis = (t, { agentWindow, piGroupId, piGroupIds }) =>
  (agentWindow !== undefined && t.windowId === agentWindow)
  || (typeof piGroupId === 'number' && t.groupId === piGroupId)
  || (!!piGroupIds && piGroupIds.has(t.groupId));

// The tab a call that names none acts on: the most recently used tab in the record, while it still
// sits where Pi's tabs are. A recorded tab the owner has taken into his own window is spared by
// close-all and is his; until 2026-12-10 the next call naming no tab acted on it there.
export function pickDefaultTab({ lastUsed, opened, tabs = [], agentWindow, piGroupId, piGroupIds }) {
  const where = new Map(tabs.map((t) => [t.id, t]));
  let best, when = -Infinity;
  for (const [id, t] of lastUsed) {
    if (!opened.has(id) || t < when) continue;
    const tab = where.get(id);
    if (!tab || !inPis(tab, { agentWindow, piGroupId, piGroupIds })) continue;
    best = id; when = t;
  }
  return best;
}

// Reopening a recently closed tab or window. Chrome reopens a window, and a tab whose window has
// gone, outside Pi's window, and may bring what it reopens to the front, so a restore is creation
// outside Pi's window and needs force and confirm together, as a close outside it does. Until
// 2026-12-10 any listed id was reopened on request, the owner's windows included, and a missing id
// was handed to Chrome as an empty one.
//   entry  the recently closed session the id names, or null when it names none
export function restoreRefusal({ entry, force, confirm }) {
  if (!entry || !(entry.tab || entry.window)) {
    return { ok: false, why: 'no recently closed tab or window has that id: list them with pi_closed' };
  }
  if (force === true && confirm === true) return null;
  return { refused: 'restore', why: 'reopening creates a tab or window outside Pi\'s window, and Chrome may bring it to the front',
           fix: 'pass force: true with confirm: true to reopen it anyway' };
}

// Closing every recorded tab for a reset, by the rule close-all keeps: a tab that refused to close
// stays in the record and is reported. Until 2026-12-10 a reset cleared the record afterwards,
// refused tabs and all, while the stored copy kept them, so the two disagreed and the survivors
// could be proved Pi's by no tool until the worker restarted.
export async function resetTabs(ids, { ungroup, remove, unmark }) {
  if (ids.length) await Promise.resolve().then(() => ungroup(ids)).catch(() => undefined);
  return closeTabs(ids, { remove, unmark });
}

// A tab idle long enough to be reused for another page, and nothing still attached to it. A watch,
// a recording, an interception rule or an armed upload belongs to the tab rather than the page,
// so until 2026-12-10 a tab reused for another page carried it there: requests on the new page
// failed by the old rule, and a watch mixed two pages under one tab.
//   busy  the ids of tabs something is still attached to
export function pickIdleTab({ tabs = [], opened, lastUsed, now, idleMs, busy }) {
  return tabs.find((t) => t.id && opened.has(t.id) && !(busy && busy.has(t.id))
    && now - (lastUsed.get(t.id) || 0) >= idleMs);
}

// What close-all may close: the tabs in the record and in Pi's group, never the keeper, and only
// where they still sit in Pi's window or in Pi's group. A recorded tab anywhere else was moved out
// by the owner, or carries a number Chrome has given to someone else; either way it is not Pi's to
// close, and it is reported as spared. A recorded tab that no longer exists stays in the list,
// because closing it is what clears it from the record.
export function closeList({ tracked = [], groupTabs = [], keeperTabId, tabs = [], agentWindow, piGroupId, piGroupIds }) {
  const where = new Map(tabs.map((t) => [t.id, t]));
  const close = [];
  const spared = [];
  for (const id of new Set([...tracked, ...groupTabs])) {
    if (!id || id === keeperTabId) continue;
    const t = where.get(id);
    if (!t) { close.push(id); continue; }
    (inPis(t, { agentWindow, piGroupId, piGroupIds }) ? close : spared).push(id);
  }
  return { close, spared };
}
