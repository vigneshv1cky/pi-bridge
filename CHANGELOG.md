# Changelog

Plain record of what changed and why. Dates are the day the change landed.

## 0.2.0 — 2026-12-10

Closing and ownership
- `pi_close_all` closes the tabs in its record and the tabs in the group it created or joined, never a sweep of its window. A tab in Pi's window that the record does not know survives, and the window is kept when one remains.
- An existing Pi window is reused only when every tab in it can be proved ours: in the record, or blank with nothing pending. A group merely named Pi is no longer enough.
- `pi_close` refuses a tab outside the record with `refused: not-mine`; closing one anyway needs `force` and `confirm` together.
- Recording and screenshots refuse a tab outside Pi's window (`refused: not-my-window`) instead of activating it inside the owner's; watching a url there loads the page without activating.

Durability
- The tab record and the cancelled-download reasons live in durable storage. A reload clears session storage, which had made intended cancellations look like faults and left `close_all` unable to recognise the tabs it had created.
- `pi_status` reports each recent download's url, error and size, so `USER_CANCELED` on the guard's own cancellation is legible.

Build stamp
- The stamp is a hash of the extension's files, written as a module the worker imports rather than a file it fetches, and it no longer includes itself.
- A match means the files were identical when Chrome read the worker's module graph. It is evidence, not proof of the loaded code: a worker that restarted on its own was measured reporting a current stamp while running the previous build, so a reload from `chrome://extensions` remains the only proof.

Focus
- No path raises or brings a window forward. The handoff waits for a sign-in and takes nothing; its confirmation requirement is gone because nothing is taken.
- Three paths still make one of Pi's tabs current inside its own window — recording, watching a url, screenshots — because Chrome stops painting an inactive tab. Measured: no window becomes focused.
- The guard suite asserts that Pi's own window never becomes focused, after the wider check reported the owner's own clicks as faults.

Tools and documents
- `pi_intercept` documents its pattern as a glob, which is what it has always been.
- A benchmark anyone can re-run: nine timed rows from a fixed local page, three pass-or-fail checks, and a dated result file beside the harness.
- Registry listing on Glama with the badge and the backlink the curated list requires.
- Documentation corrected against the code across five audits: closing scope, activation, handoff, storage, the stamp, the cost table's provenance, and where a figure is not measured.

## 0.1.1 — 2026-12-09

- Guard suite, parity check and unit check, 59 assertions at this version.
- Single-tenant bridge: one session at a time, one window, one tab record, one watcher.
