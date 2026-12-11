// Whether a failed debugger command means the attachment is dead.
//
// Every command carries a deadline because a command sent through a dead attachment never
// answers. A page busy with script answers late as well, though, and until 2026-12-10 a deadline
// alone counted as a dead attachment: the tab was detached, its watch, recording and armed upload
// were forgotten with it, and a command allowed a retry ran a second time. A deadline now counts
// only when Chrome no longer lists the tab as attached; when that cannot be read, the attachment
// is assumed alive, because detaching a live one costs more than reporting a slow page.
//   stillAttached  what Chrome's list of debugger targets says about the tab, or undefined
export function deadAttachment(error, stillAttached) {
  const msg = String((error && error.message) || error || '');
  if (/not attached|no tab with id|detached while/i.test(msg)) return true;
  if (/did not answer/i.test(msg)) return stillAttached === false;
  return false;
}
