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

// What close-all may close: the tabs in the record and in Pi's group, never the keeper, and only
// where they still sit in Pi's window or in Pi's group. A recorded tab anywhere else was moved out
// by the owner, or carries a number Chrome has given to someone else; either way it is not Pi's to
// close, and it is reported as spared. A recorded tab that no longer exists stays in the list,
// because closing it is what clears it from the record.
export function closeList({ tracked = [], groupTabs = [], keeperTabId, tabs = [], agentWindow, piGroupId }) {
  const where = new Map(tabs.map((t) => [t.id, t]));
  const close = [];
  const spared = [];
  for (const id of new Set([...tracked, ...groupTabs])) {
    if (!id || id === keeperTabId) continue;
    const t = where.get(id);
    if (!t) { close.push(id); continue; }
    const inPiWindow = agentWindow !== undefined && t.windowId === agentWindow;
    const inPiGroup = typeof piGroupId === 'number' && t.groupId === piGroupId;
    (inPiWindow || inPiGroup ? close : spared).push(id);
  }
  return { close, spared };
}
