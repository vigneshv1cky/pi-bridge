# Benchmark

A reproducible latency benchmark for pi-bridge, run against a live bridge. One
command serves a fixed page on loopback, drives the bridge over its HTTP door,
and writes a dated result file. Nothing goes to the network.

## Run it

The bridge must be running and the extension loaded in Chrome. Then:

```
npm run bench
```

`node bench/bench.mjs` is the same command without the package script.

The bridge token is read from `~/.pi-bridge/token`. `PI_BRIDGE_HTTP_PORT` and
`PI_BRIDGE_TOKEN` override the door's port and the token.

The run uses one tab for its page and closes only the tabs in Pi's record that
this run drove; a tab it did not touch is left alone. The four tabs of a bulk
read are closed after each sample, outside the timed window, so that row measures
the call and not the cleanup.

## Method

Each timed row gets 2 warm-ups, then 9 samples; the reported number is the
median. The minimum and maximum are printed beside it, and every sample is kept
in the JSON.

Every sample is checked before it is counted. The text read must contain the
page's heading, the click counter in the page must go up by one, the field must
grow by exactly five characters, a JPEG must come back, the element mapping must
name at least three controls, each of the four bulk pages must come back under
its own address with its own text, and a navigation must report `complete`. A
sample that fails its check aborts the run rather than producing a number for
work that did not happen.

The page is fixed in `bench.mjs`: ordinary links, a button, a link with a visible
label, an input, a link under an opaque overlay, and enough prose that a text
read has real work to do. The same page is served to the bridge on every run,
on an ephemeral loopback port.

## Rows

| # | Row | What it measures |
|---:|---|---|
| 1 | Read page text | `pi_text` over the whole document: visible text, hidden nodes kept apart, injection scan on |
| 2 | Evaluate one expression | `pi_eval` in the isolated world, returning the number of links on the page |
| 3 | Click by CSS selector | A trusted click on an ordinary link, through the selector path |
| 4 | Click by visible label | The same trusted click found by `text=`, through the label path |
| 5 | Type five characters | `pi_type` into the focused input, which is one insertion event plus the field read back |
| 6 | Screenshot the viewport | `pi_screenshot` as a JPEG, without a full-page capture |
| 7 | Look | `pi_look` with annotations: the JPEG plus the element mapping and viewport |
| 8 | Bulk read four pages | One `pi_read_many` call opening and reading four local pages |
| 9 | Navigate and wait | `pi_navigate` to a fresh local URL, waiting for `complete` |

Row 8 uses `pi_read_many` because the tool supports it. It is not four
sequential reads standing in for a bulk call. Row 9 uses a distinct query
string each time, so the bridge's "already open" reuse shortcut is not what is
measured: every sample is a real load, and with no idle tab available to the
tool, a tab opening is part of that row.

The third group is pass or fail, not milliseconds:

| # | Check | What passing means |
|---:|---|---|
| 10 | Covered click is refused | A click on the link under the overlay is refused as `intercepted`, and the refusal names the overlay in `landedOn` |
| 11 | Close outside the record is refused | `pi_close` on a fabricated tab id returns `not-mine`. The id is invented on purpose rather than taken from the owner's tabs: a benchmark must never aim a destructive call at a live tab, so the fabricated id proves the record check while keeping the blast radius at nothing if the check ever regresses |
| 12 | Focus invariant | Pi's own window is not focused before or after the run, and no window that was unfocused before is focused after |

The focus row is a property of the run, not a score. It is measured from
`pi_inventory` before the first navigation and after the last call, immediately
before the run closes its tabs; closing Pi's last tab can make macOS activate a
remaining Chrome window, which is the operating system rather than a raise by
the bridge. A person switching windows while the benchmark runs can fail this
row honestly.

## What the numbers include

Every number is one machine's wall clock around one call to the bridge's local
HTTP door. It includes the HTTP hop, the WebSocket hop to the extension, the
browser work the tool does, and reading the reply body back; the two image rows
therefore include carrying a base64 JPEG. The page is on loopback, so no network
latency is included and a real page will add its own load and rendering.

The numbers are single-machine. They do not predict another Mac, another Chrome
build, another page, or a page with a hundred times as many nodes. Compare them
against a later run on the same machine and the same bridge build, not against a
published figure.

The screenshot row deserves its own sentence: Chrome allows two viewport
captures per second. In a back-to-back burst, the call after the second within a
second pays the tool's retry ladder of roughly 1.2 seconds before its debugger
fallback, so one call in every three pays the stall and the two between it return
on the fast path. The note beside that row in each result file lists that run's
nine samples, so the pattern is checked against the numbers rather than taken on
trust. The median is the fast path; all samples are in the JSON. `pi_look` captures
through the debugger directly and does not pay this cap.

## Results

Each run writes:

```
bench/results/<YYYY-MM-DD>-<hostname>.json
```

A second run on the same day on the same machine overwrites that file. The file
carries the date, host, platform, Node version, the protocol (2 warm-ups, 9
samples, median), the bridge build the worker reported and the build on disk,
the nine timings with every sample, the three pass or fail checks with what was
observed, and the focus record (focused windows before and after, and the
bridge's own window ids).

The console prints the same timings and checks as Markdown tables, followed by
the path of the JSON file.

Exit status is 0 when every check passes, 1 when a check fails or a timed call
fails its verification, and 2 when the bridge is not running, not connected, or
has no token.
