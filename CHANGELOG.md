# Changelog

Plain record of what changed and why. Dates are the day the change landed.

## Unreleased — 2026-12-11

Commits after the `v0.3.0` tag; the version stays 0.3.0 until a release is cut.

Install
- The extension reads its token and port from a pairing file the server writes beside it, `extension/lib/pairing.json`, mode 0600 and ignored by git, so the token is no longer pasted into the popup, and a rotated token or a moved port is followed on the next connection attempt. Only the copy that owns the default port writes the file, or a copy given one by name, so a test run on a spare port cannot hand the owner's extension a test token. The build stamp and the extension watcher both ignore it.

Submissions
- A key that follows a click waits for the click's focus before it is judged or sent. Within 1.5 s of a trusted click on the same tab, a press or text for the caret waits, at most about 400 ms, until something other than the page body holds the caret. The submit check could run before the focus arrived, judge the page body and let a carriage return or an Enter through to the field that took the focus a moment later. The guard suite's press-after-click assertions failed that way in four runs in a row on 2026-12-11 and in none of three after. A coordinate click now sends the button as held while pressed, as the selector click always did.

Sessions
- Each agent session has its own tabs. Every tab in the record belongs to the session that opened it, and a session's default tab, its tab reuse, `pi_tabs`, `pi_close_all` and `pi_reset` reach only its own; another session's tab keeps Pi's window open. A stdio client is the session its environment names (`PI_SESSION_ID` or `PI_BRIDGE_SESSION`), a door call the one its `x-pi-session` header names, `pb`, the guard suite and the benchmark name theirs, and a caller naming none is the default session, so existing callers behave as before. A session in a tool's arguments is ignored. With `all`, `pi_tabs` lists every session's tabs; with `everyone` and confirm, close-all and reset clean up every session's. Retry keys are per session. Until now two agents shared one record, and a guard run or a cleanup closed a tab another agent was working in three times in two days. A record stored before sessions reads as the default session.
- A screenshot captures its own tab through the debugger, as the look, annotate and sweep tools already did, and brings nothing to the front. It made its tab the visible one and captured the window, so two sessions capturing at once could each be handed what the other had just brought forward, and a capture took the visible tab from another session's recording; on the code before, the check below found the visible tab moved to the other session's.
- An agent that names no session is a session of its own, named by the number of the process that started its copy of the server, so two such agents no longer share tabs. Once that process has exited, its tabs belong to nobody and the next close-all or reset from any session closes them, where before they would have stayed in Pi's window for good.
- The one watch, the one recording and every interception rule belong to the session that started them. Another session's stop is refused and its clear leaves them in place; all three ended another agent's work on the code before, which three guard assertions showed. With tabs and these owned, a guard run can share Chrome with another agent.

Tools
- `pi_reload` reloads the extension from its files, which only a person at chrome://extensions could do. It waits for a worker that started after the request and reports whether that worker runs the build on disk; it is refused without confirm, while another call is waiting, and, unless forced, while a watch, recording, interception rule or armed upload is active, or while the token sits only in session storage, which a reload clears. A worker that predates the tool says so, and one that does not come back is reported with the manual fix. The build stamp is rewritten before the reload is asked for: the first live run rewrote it afterwards, and a reload straight after an edit was put back reported the build that had just been removed.

Documents
- The README's benchmark figures come from a run against build `e216b42`, after screenshots moved to the debugger: the screenshot row's maximum fell from 1323.3 ms to 52.6 ms, the browser's capture limit no longer applying, and its median rose from 43.8 to 50.5 ms; the look row's median rose from 50.0 to 66.1 ms with no change to that tool, which this run does not explain.

Tests
- The dialog close-button assertion sends a click that visibly did not take effect once more, as the component's plain-button assertion does: it lost its click in two of four runs on 2026-12-11, while the gate's answer, which is what it checks, was right every time.
- A guard assertion opens a tab as an agent that has exited and requires the next close-all to close it, and a unit assertion names an unnamed client after its agent and passes only exited agents' sessions to a close-all; the unit assertion failed against the server before. Ninety-four guard and sixty-one unit assertions.
- A guard assertion has two sessions take screenshots of their own background tabs at once: the visible tab must not move and each must be its own page. It failed against the code before. Ninety-three guard assertions.
- Three guard assertions have a second session start a watch, an interception rule and a recording that this session then tries to stop or clear; all three failed against the code before the change, which ended the other session's work. Ninety-two guard assertions.
- Two guard assertions run a second session beside the suite: its tab is not the suite's default, not in its list and survives its close-all, and its own close-all removes it. Four unit assertions cover the session record, the session's own default and reused tabs, the window another session's tab keeps open, and where a call's session comes from; the last failed against the server before the change. Eighty-nine guard and sixty unit assertions.
- Five unit assertions: the pairing file changes neither the stamp nor the watcher; only the right copy writes it; a reload is refused without confirm, names an old worker, proves the new one and reports one that never returns, against a stand-in extension on a spare port; and the stamp is fresh when the reload is asked for. All five failed against the code before the change. Fifty-six unit assertions.

## 0.3.0 — 2026-12-11

Forty commits after the `v0.2.0` tag, this one included, which sets the version to 0.3.0 in the manifest and the package; everything that reports the version reads it from those two files.

Install
- The extension watcher ignores the build stamp. The stamp lives inside the folder it watches and is rewritten with a fresh timestamp on every change, so the watcher heard its own write and rewrote the stamp again, printing "extension changed" every 0.4 to 1.3 s on the live server until a command happened to be in flight. The watcher moved to `stamp.mjs`, beside the stamp.
- A fresh clone can start the extension. The worker imports the build stamp statically, the stamp was gitignored and written only by a running server, and the README loaded the extension before starting one, so Chrome could not register the worker. `pnpm install` now writes the stamp through `stamp.mjs`, which the server also uses, and the README installs first.

Documents
- The README's benchmark table, its four-page row and the sentence repeating that figure come from a run on 2026-12-11 against build `68131ce`, after every click had gained its page check. The click rows moved from 14.7 to 14.4 ms by selector and from 13.2 to 14.3 ms by label; all three pass-or-fail rows passed.
- The commit count here, the build-stamp row's file count and close-all's description match the code again, and the two open findings that contradict the README's promises, restore outside Pi's window and Enter inside a frame, are listed under Known limits until they are fixed.

Command line
- A second copy of the server takes the socket over once the copy holding it has gone, and says plainly when that copy opens no HTTP door. It forwarded every call to a door that might not exist, answered "proxy failed" for as long as it lived, and never took over; MCP clients start such copies, and `pb`'s fallback is one.
- `pb` gives every call temporary files of its own. Calls made side by side shared `/tmp/pb.req` and `/tmp/pb.out`: six parallel calls in the new test all printed one call's reply.
- `pb` passes the token to curl on stdin. It was a curl argument, visible in the process list, which the HTTP door's refusal of a token in the url exists to prevent.
- `pb` waits for a slow call. It abandoned any call after three seconds and sent it again through the fallback, so a slow call acted twice; it now falls back only when nothing listens on the door, and honours `PI_BRIDGE_HTTP_PORT`.

Retries
- The retry journal keeps no refusals. It stored them, so a retry carrying the confirm a refusal had asked for got the refusal back for five minutes under the same key.
- A call that arrives with a key while the first call with that key is still running waits for its reply instead of acting again. The journal recorded a reply only once the call had finished, so a caller that gave up waiting and retried acted twice. The journal is now `journal.mjs`, so both rules are tested.

Bookmarks
- Deleting saved Pi groups needs confirm, in the server and in the extension, and reaches only folders titled like Pi's group. Removal cannot be undone and the ids could come from a listing by prefix, so the owner's own folders were one call away; every id is now checked before anything is removed, and one that is not a saved Pi group stops the whole call.
- A deletion that failed is reported as a failure. The flag was set only when as many removals failed as succeeded, so a call in which every removal failed read as a success.

Tab ownership
- The tab record is discarded when Chrome starts. It lives in durable storage so that an extension reload cannot lose it, but durable storage outlives the browser as well, and Chrome numbers tabs afresh in every session: a record from the previous session survived a restart, and the first close-all after it could close whichever of the owner's tabs had been given a recorded number. An extension reload or update still keeps the record.
- Close-all closes a recorded tab only while it sits in Pi's window or Pi's group; one anywhere else is left open and reported as spared. When the tabs cannot be listed, nothing is closed.
- Two corrections to that rule, from an independent review the same day. A worker that restarted after idling, or was reloaded beside a tab it does not own, could lose track of Pi's window, and close-all then spared every tab Pi had opened. A recorded tab in any group titled Pi now counts as Pi's, and the worker reads its window back from session storage on every command, so an idle restart no longer opens a second window. And a call naming no tab picks only a recorded tab still in Pi's window or a Pi group: a tab the owner had taken into his own window was spared by close-all, then driven by the next such call.
- A call that names no tab uses one of Pi's, or opens a blank one. It used to take the first tab in Pi's window whoever owned it: the guard suite's first watch assertion failed with "Cannot access a chrome:// URL" at the committed head while Pi's window held such a page outside the record.
- The record is read once and shared by every caller, and a tab closed while it is being read does not come back from storage.
- Closing one tab keeps a tab Chrome refused to close in the record and reports it as refused, the rule close-all already kept. It swallowed the refusal, dropped the tab from the record and reported it closed; a call naming no tab is now an error instead of a success.
- Closing a window by its addresses needs force as well as confirm unless every tab in it is in Pi's record. The addresses prove which window was meant, not whose it is, and the inventory lists every window's addresses, so confirm alone could close the owner's window, against the README's promise that anything outside Pi's window closes only on force and confirm together.

Submissions
- One check decides whether a press submits a form, in `extension/lib/submitGate.js`, and every path that presses asks it. The seven copies it replaces looked only at the matched element or the innermost element under the point, so a submit button whose label sits in an inner element was pressed without confirmation by coordinate, by role and name and by a selector naming the label; three of them treated a check that failed as a pass; and a carriage return typed as text, trusted typing's focusing click, the pagination walk and the accessibility-tree fallback had no check at all. Before this change each of those seven routes pressed the guard suite's submit button without a yes.
- A check that cannot answer refuses, reported as `unverified`. A wheel no longer asks, since it presses nothing.
- Enter, or a line break typed as text, with the caret inside a frame is checked. The top document sees only the frame element, which is no field in a form, so the key went out unchecked and the frame's form submitted; every frame is now asked what holds its caret, the frame with a field or an editable body answers, and no single answer is a refusal.
- Five corrections to the shared check, from an independent review of it the same day. Enter in a component's field inside a form is refused again: the check followed focus into the component and then looked for a form only inside it. A dialog's close button is not a submit, because a form whose method is dialog sends nothing. A frame counts against a press only under a coordinate, as it did before, so a selector, label or role-and-name press aimed at an iframe editor works again. Inside a frame, a control needs the yes when it belongs to the frame's form, not merely when it sits inside one, so a link in a framed sign-in form clicks. A line break typed into a textarea or an editor is text; it is refused only from a single-line field in a form or on a submit control.
- A line feed the type tool inserts into a single-line field does not submit it, measured rather than changed. The open finding said it might. Two guard runs on 2026-12-11, on the code before this commit, each measured half: in one the field held only the character before the line feed, in the other the page was unchanged 800 ms after the insertion. The assertion added here asks both in one run. The type tool inserts text the way an input method commits it, with no key event, and a single-line field drops a line break, so nothing reaches implicit submission. A guard assertion holds it, and fails if the text did not reach the field, so a missed click cannot pass it.
- A press aimed at a frame by selector, label or role and name is judged by what it reaches inside the frame. It went in unseen: the check saw only the frame element, and refusing every frame instead had broken iframe editors on 2026-12-10. The page now looks into a frame of its own origin, carrying the point into the frame's coordinates; a frame from another origin is asked by the extension, every frame working out its own position from the top so that only the one at the end of the path answers (`insideFrames` in `extension/lib/submitGate.js`). A press that still ends on a frame, one drawn with a transform or one the extension cannot run in, needs the yes. A coordinate click on a frame stays refused.
- A component that declares itself a submit is one. Component libraries' buttons submit their form by script, and the check knew only native buttons and inputs, so a custom element or a button-role element carrying `type=submit` was pressed without a yes, including when the press landed on the native button the component renders in its shadow root, which belongs to no form. The component now answers for that press, its form being the one its `form` attribute names or the one around it. A component that submits without declaring `type=submit` is still not seen; nothing outside its script says what it does.
- A label click whose match has no box on screen says so. Its fallback ran the label as a CSS selector, which is never valid, and reported a press that did not happen.
- The frame search of a label click lowercases the label as every other search does. It compared a lowercased page label with the label as typed, so a label with a capital letter never matched there.
- The pagination walk, key presses and pointer actions list `confirm` in their schemas; all three already asked for it in their refusals.

Tools
- Response bodies in network replies are scrubbed, as the HAR export's were, and both now blank any field named like a credential, in JSON or form-encoded text and in a body cut short. The network reply passed bodies through untouched, and both left an opaque refresh token alone because it has no known shape. The scrubbing moved to `redact.mjs`.
- Reading a selection returns the clipboard only when the copy is proved, by the app's copy event or by a clipboard read before the copy that has changed since. A first read that failed skipped the only comparison, so whatever the clipboard held, a password the owner had copied included, came back as the page's text.
- Reopening a closed tab or window needs force and confirm together. Chrome reopens outside Pi's window and may bring what it reopens to the front, and any listed id was reopened on request, the owner's windows included; an id that names nothing Chrome remembers is now an error, where it used to reach Chrome as an empty id.
- A reset keeps a tab that refused to close in the record and reports it, the rule close-all and the single close already kept. It cleared the record afterwards, refused tabs and all, while the stored copy kept them, so the two disagreed until the worker restarted; it now also keeps Pi's window while such a tab is in it.
- An idle tab is reused for another page only when nothing is still attached to it. A watch, a recording, an interception rule or an armed upload belongs to the tab, so a reused tab carried it to the new page: its requests failed by the old rule, and a watch mixed two pages under one tab.
- A slow page is not a dead attachment. A command that did not answer in time counted as one, so a page busy with script was detached, lost its watch, its recording and an armed upload, and a command allowed a retry ran twice; a deadline now counts only when Chrome no longer lists the tab as attached, and the rule is in `extension/lib/attachment.js`.
- A tab watched a second time records its traffic. Stopping a watch or a recording detached the debugger but left the extension believing the tab attached, because Chrome reports no detach the extension makes itself; the next watch skipped the attach, its setup failed without a word, and it recorded nothing. Found while testing the scrubbing of network bodies.
- The JSON catcher attaches through the shared helper. It used to attach the debugger itself, so page setup never ran and a page that raised a dialog before its fetch was never answered: measured on one such page, the call ended at the 45 s deadline with no body and no dialog recorded, and now returns the body in 2.1 s with the alert logged as dismissed.
- The local-scheme exception is an argument of the command that asks for it, not a flag left on the lookup function. One deliberate exception no longer outlives its command and silently covers a later one.
- The server, the handshake and the HAR creator report the version from `package.json` and the manifest. A client was told 0.1.0 by a build whose manifest said 0.2.0. A missing manifest now stops the server at startup instead of letting it report a guess.
- Encoding a recording or a GIF no longer stops the server. ffmpeg ran synchronously, so every other call, from this session or another, waited for as long as the encode took; it now runs beside the server, and a GIF is refused while its folder's video is still being written.
- An upload is judged by the file it reaches. The check read only the path it was given, so a link inside an upload root to a key, or to a file outside every root, passed: the guard page took a linked file from outside the roots on the old code. A path is now followed to its end, the file there is held to the same rules, a root is compared by its real path (the temporary folder on macOS is itself reached through a link), and the browser is handed the checked path, so the link cannot be re-pointed between the check and the upload. The rule moved to `uploads.mjs`.
- The style tool builds its rule with the page's own CSS parser, and nothing it injects can reach an address. It joined the selector, property names and values into rule text and checked only the values, as typed: a selector or a property name could close the rule and open another, the media width went in unchecked, and `image-set()` or an escaped `url(` passed the pattern. All five reached the guard server on the old code. The selector must now parse as one rule with nothing inside it, each property goes in through `setProperty`, the value is judged as the browser serialises it, and the media width must be a number; the logic is in `extension/lib/styleRule.js`.
- Two worker commands nothing sends are gone. One pointed every Pi tab at a blank page; the other did the same and then reloaded the extension, which clears the alarms that wake the new worker and so leaves the bridge dead until the owner reloads it by hand. No tool reached either, but any future caller of the socket could have.
- Two declarations nothing called, the activation option three call sites passed to a helper that never read it, and the stale `extension/lib/build.json` are gone. The comment above the helper now describes what it does.

Tests
- A guard assertion inserts a line feed into a single-line field in a form and requires the page to stay and the field to hold the text. Eighty-seven guard assertions.
- Four guard assertions aim presses at frames: a submit inside a frame of the page's origin and inside one from another origin, both refused, and an editor in a `srcdoc` frame and a plain button in a frame from another origin, both still reached. Two unit assertions cover following the path into nested frames and the answers that leave a press refused. Eighty-six guard and fifty-one unit assertions.
- Three guard assertions cover components in a form: one that declares itself a submit in light DOM and one whose button sits in its shadow root, both refused, and one whose plain button must still press. Eighty-two guard assertions.
- A unit assertion starts a copy of the server on a spare port, has it convert a four-second clip to a GIF, and sends a status call 300 ms in: the reply must come first. Against the code it replaces, it came 7 ms after the GIF's. Forty-nine unit assertions.
- A guard assertion uploads a link in the temporary folder that points outside it, and two unit assertions cover links to a file outside, to a key and to nothing, and a root reached through a link; all three failed against the code they replace. Seventy-nine guard and forty-eight unit assertions.
- Two guard assertions try five ways for a style to reach an address, each alone after a clear, and require an ordinary style to still apply; the first failed on all five against the code it replaces. Two unit assertions cover the value pattern on the browser's serialisation and the media width; the old pattern, on values as typed, missed all five it was tried with: `image-set()` with a string, an escaped `url(`, `src(`, `image(` and `element(`. Seventy-eight guard and forty-six unit assertions.
- A parity assertion fails on any command the worker handles that the server never sends; it failed on the two removed. Twelve parity assertions.
- Two guard assertions could pass without testing anything. The isolation check asked for a page variable on a page that defined none, so "the isolated world cannot see it" held in every world; it now runs on the guard page, which defines the variable, beside a new assertion that the page's own world sees it. The page-started download check accepted any cancellation in the extension's record, which outlives a run; it now counts only one made after its own click. Seventy-six guard assertions.
- Eight unit assertions cover the record and close-all's list. Five of them failed against the code they replace.
- Two unit assertions cover closing a window: force and confirm together for any window holding a tab outside the record, confirm alone for Pi's own. The first failed against the code it replaces.
- Three unit assertions cover deleting saved groups: confirm, the title, and the outcome. All three failed against the code they replace. Twenty-three unit assertions now.
- Three unit assertions cover the journal: an action is replayed, a refusal is not, and two overlapping calls with one key act once. The second and third failed against the code they replace. Twenty-six unit assertions now.
- A unit assertion starts two copies of the server on spare ports, the first without a door: the second must explain while the first holds the socket and answer for itself once it has gone. It failed against the code it replaces. Forty-four unit assertions.
- A guard assertion reads a page's token response back through the network reply and the HAR, and a unit assertion does the same offline; both failed before the fix. Seventy-five guard and forty-three unit assertions.
- A guard assertion presses Enter in a field inside a frame's form, which submitted before the fix; a unit assertion covers which frame answers. Seventy-four guard and forty-two unit assertions.
- A unit assertion requires proof of the copy before a clipboard read counts; it failed against the code it replaces. Forty-one unit assertions.
- A unit assertion requires force and confirm to reopen, and an error for an unknown id; it failed against the code it replaces. Forty unit assertions.
- A unit assertion makes a reset keep a refused tab; it failed against the code it replaces. Thirty-nine unit assertions.
- A unit assertion keeps a busy tab out of reuse; it failed against the code it replaces. Thirty-eight unit assertions.
- A unit assertion separates a slow page from a dead attachment; it failed against the rule it replaces. Thirty-seven unit assertions.
- A guard assertion watches the same tab twice and requires traffic the second time; it recorded none before the fix. Seventy-three guard assertions.
- Two unit assertions cover the tab-ownership corrections, a Pi group in a forgotten window and a tab the owner has taken; both failed against the code they replace. Thirty-six unit assertions now.
- Four guard assertions cover the corrections: a component's field, a dialog's close button, a link in a framed form, and a line break in a textarea. All four failed against the first version of the check; seventy-two guard assertions now. One unit assertion covers the textarea, and the frame assertion now distinguishes a coordinate press. Thirty-four unit assertions.
- Three unit assertions run `pb` against a stand-in door with a home folder of its own: replies side by side, the token off curl's command line, and one send for a slow call. All three failed against the code they replace, the last by sending the call twice. Thirty-three unit assertions now.
- Three unit assertions cover closing one tab: a refusal kept and reported, no tab named, a tab already gone. The first two failed against the code they replace. Thirty unit assertions now.
- A unit assertion runs the watcher in a temporary folder: a stamp write must not fire it and an edit must. It failed against the code it replaces. Twenty-seven unit assertions now.
- A parity assertion fails unless every module the extension imports is tracked by git or written by the install step; it failed on the build stamp before the install step wrote it. Eleven parity assertions now.
- Eight guard assertions on a page whose submit button carries its label in an inner element, with a form inside a shadow root that only the accessibility tree reaches: seven refusals, all of which failed against the code they replace, and a plain button with an inner label that must still click. Sixty-eight assertions now. Four unit assertions cover the check's decisions, eighteen in all.
- The README's benchmark table is compared with the newest committed run, row for row, along with both four-page figures. The table had been transcribed by hand and disagreed with its own result file in all nine rows.
- Every parity check fails when its harvest is empty. Five of them passed over nothing, so a renamed marker or a changed quote style disarmed the suite while it printed passes, and the six harvest sizes are now printed on every run.
- The guard suite serves a page that alerts before it fetches and requires three things of one call: no error, the JSON body caught, and an alert of that kind recorded against the tab the call opened. The third cannot pass by accident.
- The cmd+A assertion waits up to 600 ms for a selection the renderer may apply after the key's reply, in place of a single immediate read, and its failure detail says what held focus and how long it waited. The failure that prompted this was seen once and did not reproduce in ten runs here, so the wait removes a possible race rather than a confirmed one. A failing run now prints the names of the failed assertions; it printed only a total, so one 59-of-60 run could not be diagnosed after the fact.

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
