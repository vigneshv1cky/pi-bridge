// A bounded record of what moved Pi's window or its visible tab, stamped with the bridge
// commands that were running at that moment. Two checks in the guard suite measure browser-wide
// state (which tab is visible, whether Pi's window is focused), and another agent, the owner or
// a page's native dialog can change both: a run on 2026-12-12 failed three unrelated checks
// together while Pi's window gained focus, and nothing recorded who did it. With this record a
// focus gain with no command in flight is not the bridge's, and one with a command in flight
// names it. Pure, so the rules are tested without Chrome.

export const ACTIVITY_KEEP = 60;

export function createActivity(keep = ACTIVITY_KEEP) {
  const log = [];
  const flight = new Map();
  let next = 1;
  const running = (now) => [...flight.values()].map((c) => ({ type: c.type, session: c.session, ms: now - c.at }));
  return {
    // a command has arrived: it is in flight until end() is called with the id this returns
    begin(type, session, now = Date.now()) {
      const id = next++;
      flight.set(id, { type: String(type || 'unknown'), session: String(session || 'default'), at: now });
      return id;
    },
    end(id) { flight.delete(id); },
    // one thing happened: kind names it, detail says where, and the commands running are copied in
    note(kind, detail = {}, now = Date.now()) {
      const inflight = running(now);
      log.push({ at: now, kind, ...detail, inflight, bridge: inflight.length > 0 });
      while (log.length > keep) log.shift();
    },
    recent(count = 12) { return log.slice(-count); },
    inflight(now = Date.now()) { return running(now); },
  };
}
