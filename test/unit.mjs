// Tests that need no browser: the rules that must hold whatever Chrome does.
import { closeTabs } from '../extension/lib/closeTabs.js';
import { createTabRecord, closeList } from '../extension/lib/tabRecord.js';

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  -> ' + detail}`); };

// a tab that refuses to close must stay in the record, not be silently dropped
{
  const removed = [], unmarked = [];
  const { closed, refused } = await closeTabs([1, 2, 3], {
    remove: async (id) => { if (id === 2) throw new Error('refused'); removed.push(id); },
    unmark: (id) => unmarked.push(id),
  });
  check('a refused tab is reported and kept', refused.length === 1 && refused[0] === 2, JSON.stringify({ refused }));
  check('a refused tab is not unmarked', !unmarked.includes(2), JSON.stringify(unmarked));
  check('the others are closed and unmarked', closed.length === 2 && unmarked.includes(1) && unmarked.includes(3), JSON.stringify({ closed, unmarked }));
}
// all failing: nothing is unmarked, everything is refused
{
  const unmarked = [];
  const { closed, refused } = await closeTabs([7], { remove: async () => { throw new Error('nope'); }, unmark: (id) => unmarked.push(id) });
  check('a total failure unmarks nothing', closed.length === 0 && refused[0] === 7 && unmarked.length === 0, JSON.stringify({ closed, refused, unmarked }));
}
// a tab that is already gone is closed, not refused
{
  const unmarked = [];
  const { closed, refused } = await closeTabs([5], {
    remove: async () => { throw new Error('No tab with id: 5.'); },
    unmark: (id) => unmarked.push(id),
  });
  check('a tab already gone counts as closed', closed[0] === 5 && refused.length === 0 && unmarked[0] === 5, JSON.stringify({ closed, refused, unmarked }));
}
// empty input is not an error
{
  const { closed, refused } = await closeTabs([], { remove: async () => {}, unmark: () => {} });
  check('an empty set closes cleanly', closed.length === 0 && refused.length === 0, '');
}
// ---- the tab record across browser sessions ----------------------------------
// Chrome numbers tabs afresh in every browser session, so a record written in an earlier one
// names tabs that are gone, and its numbers are handed out again, to the owner's tabs as well.
const settle = () => new Promise((r) => setTimeout(r, 0));
const memoryStore = (initial) => {
  const box = { stored: initial };
  return { box, read: async () => box.stored, write: async (ids) => { box.stored = ids; } };
};
// a store whose read finishes only when the test says so
const slowStore = (initial) => {
  const box = { stored: initial, release: null };
  return { box, read: () => new Promise((r) => { box.release = () => r(initial); }), write: async (ids) => { box.stored = ids; } };
};
{
  const store = memoryStore([41, 42]);
  const record = createTabRecord(store);
  record.browserStarted();
  await record.load();
  await settle();
  check('a browser start forgets the tabs of the last session, in memory and in storage',
    record.ids.size === 0 && Array.isArray(store.box.stored) && store.box.stored.length === 0,
    JSON.stringify({ ids: [...record.ids], stored: store.box.stored }));
}
{
  // the order a worker woken by the start can see: the stored copy is still being read
  const store = slowStore([41, 42]);
  const record = createTabRecord(store);
  const loading = record.load();
  while (!store.box.release) await settle();
  record.browserStarted();
  store.box.release();
  await loading;
  await settle();
  check('a browser start that lands while the record is read still wins', record.ids.size === 0, JSON.stringify([...record.ids]));
}
{
  const store = memoryStore([41, 42]);
  const record = createTabRecord(store);
  record.browserStarted();
  record.mark(7);
  await settle();
  check('a tab opened after a browser start is the only one stored', JSON.stringify(store.box.stored) === '[7]', JSON.stringify(store.box.stored));
}
{
  // inside one browser session the durable copy is the point: a reload must not lose it
  const store = memoryStore([41, 42]);
  const record = createTabRecord(store);
  await record.load();
  check('an extension reload keeps the record', record.ids.has(41) && record.ids.has(42), JSON.stringify([...record.ids]));
}
{
  const store = slowStore([41, 42]);
  const record = createTabRecord(store);
  const loading = record.load();
  while (!store.box.release) await settle();
  record.unmark(41);
  store.box.release();
  await loading;
  await settle();
  check('a tab closed while the record is read does not come back from storage',
    !record.ids.has(41) && record.ids.has(42) && JSON.stringify(store.box.stored) === '[42]',
    JSON.stringify({ ids: [...record.ids], stored: store.box.stored }));
}

// ---- what close-all may close -------------------------------------------------
{
  // a number in the record that now names a tab in the owner's window is left alone
  const { close, spared } = closeList({ tracked: [41, 42], groupTabs: [], keeperTabId: undefined,
    tabs: [{ id: 41, windowId: 100, groupId: -1 }, { id: 42, windowId: 200, groupId: -1 }], agentWindow: 100 });
  check('close-all leaves a recorded tab that sits outside Pi\'s window', close.includes(41) && !close.includes(42) && spared.includes(42),
    JSON.stringify({ close, spared }));
}
{
  const { close } = closeList({ tracked: [43], groupTabs: [], tabs: [], agentWindow: 100 });
  check('close-all still lists a recorded tab that is already gone, so the record clears', close.includes(43), JSON.stringify(close));
}
{
  const { close } = closeList({ tracked: [], groupTabs: [44, 45], keeperTabId: 45,
    tabs: [{ id: 44, windowId: 100, groupId: 9 }, { id: 45, windowId: 100, groupId: 9 }], agentWindow: 100, piGroupId: 9 });
  check('close-all closes Pi\'s group and never the keeper', close.includes(44) && !close.includes(45), JSON.stringify(close));
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
