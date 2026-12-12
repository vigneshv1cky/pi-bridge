// Which attached tabs to let go of. While the debugger is attached to any tab, Chrome shows its
// "started debugging this browser" bar in every window and pushes every page down by about 56 px;
// the bar leaves 5.1 s after the last attachment is released (measured 2026-12-12). The bridge used
// to keep a tab attached for the tab's whole life, so the bar stayed up as long as Pi had tabs.
// A tab nobody has used for a while is released, and attached again by the next command that needs
// it, which took 2 to 12 ms in eight trials on Chrome 158 (the old belief that Chrome slows a
// re-attach to about five seconds did not hold). Pure, so the rule is tested without Chrome.

export const IDLE_DETACH_MS = 30000;

// attached  the tabs the debugger is attached to
// lastUse   tab id -> when a command last used it
// inUse     tab id -> how many commands are using it right now
// busy      tabs something else holds: a watch, a recording, an interception rule, an armed upload
// A tab with no recorded use is never judged idle here: the caller stamps it first.
export function releasable({ attached, lastUse, inUse, busy, now, idleMs = IDLE_DETACH_MS }) {
  const out = [];
  for (const id of attached) {
    if (busy && busy.has(id)) continue;
    if ((inUse.get(id) || 0) > 0) continue;
    const last = lastUse.get(id);
    if (last === undefined) continue;
    if (now - last >= idleMs) out.push(id);
  }
  return out;
}
