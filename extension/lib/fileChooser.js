// File-chooser interception rules. Pure, so every branch is tested without Chrome.
// A Pi-owned tab keeps Chrome's file-chooser interception enabled for the life of its
// debugger attachment so an unarmed click on a file trigger never opens a native OS file-picker
// sheet (NSOpenPanel) over Pi's window. An owner's tab never has interception turned on by
// default, and turns it off again once an explicit armed upload finishes or expires (2026-12-11).

export const CHOOSER_WARNING = 'a file chooser opened without an armed upload and was suppressed so no OS dialog appeared; call pi_upload with arm: true and confirm: true before clicking this control';

export function shouldInterceptByDefault(isPiTab) {
  return isPiTab === true;
}

export function shouldDisableAfterArm(isPiTab) {
  return isPiTab !== true;
}

// Decides what the Page.fileChooserOpened listener should do for one event.
// An arm only matches while pending.armed is true and tabId matches; a completed or errored arm
// kept around for status inspection must never re-upload on a later unarmed click.
export function decideChooser({ pending, tabId }) {
  if (pending && pending.armed === true && pending.tabId === tabId && Array.isArray(pending.files) && pending.files.length > 0) {
    return { action: 'fill', files: pending.files };
  }
  return { action: 'suppress', warning: CHOOSER_WARNING };
}

export function recordChooser(log, entry, cap = 100) {
  log.push(entry);
  while (log.length > cap) log.shift();
  return log;
}

export function choosersForSession(log, session, limit = 20) {
  const mine = (d) => d.session == null || d.session === session;
  return log.filter(mine).slice(-limit).map(({ session: _s, ...d }) => d);
}

export function clearChoosersForSession(log, session) {
  const mine = (d) => d.session == null || d.session === session;
  for (let i = log.length - 1; i >= 0; i--) {
    if (mine(log[i])) log.splice(i, 1);
  }
  return log;
}

export function recentSuppressedChooser(log, tabId, since) {
  for (let i = log.length - 1; i >= 0; i--) {
    const d = log[i];
    if (d.at < since) break;
    if (d.tabId === tabId && d.suppressed === true) return d;
  }
  return null;
}
