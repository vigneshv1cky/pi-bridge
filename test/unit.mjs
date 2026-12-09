// Tests that need no browser: the rules that must hold whatever Chrome does.
import { closeTabs } from '../extension/lib/closeTabs.js';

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
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
