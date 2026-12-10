// Pi Bridge: every tab lives in one group, inside a window that is never focused.
import { closeTabs } from './lib/closeTabs.js';
const PORT = 8791;
// the commit this worker was loaded from, stamped into the extension folder by the server:
// with reloads now manual, "did the reload take?" stops being a guess
let BUILD = { commit: 'unknown' };
// read once, at startup: the file is the only record of what was on disk when this worker
// was loaded, which is exactly the question "did the reload take?"
fetch(chrome.runtime.getURL('lib/build.json')).then((r) => r.json()).then((b) => { BUILD = b; }).catch(() => undefined);
let TOKEN = null;        // pasted once into the popup, kept in chrome.storage.local
const GROUP_TITLE = 'Pi';
const IDLE_MS = 120000;          // a tab unused this long may be reused
let agentWindow;
let keeperTabId;         // the blank tab closeAll leaves in a kept window: ours, but never in `opened`
let socket;
let connectGeneration = 0;        // bumped by every attempt; a handler from an older attempt is dead
const navFrom = new Map();       // tabId -> the url it was at before the navigation started
const lastUsed = new Map();      // tabId -> ms
const OPENED_STORE = 'openedTabs';
// mirrored to local storage, not session: a reload of the extension clears session storage,
// and a cleared tab record is how close_all stops recognising tabs the bridge created itself
const opened = new Set();        // tabs this extension created, mirrored to local storage
let openedLoaded = false;

async function loadOpened() {
  if (openedLoaded) return;
  openedLoaded = true;
  const kept = (await chrome.storage.local.get(OPENED_STORE).catch(() => ({})))[OPENED_STORE];
  for (const id of kept || []) markOpened(id);
}

function saveOpened() {
  // never write before the mirror has been read, or a fresh worker's empty set would
  // overwrite the record of tabs it did not know about yet
  if (!openedLoaded) return;
  chrome.storage.local.set({ [OPENED_STORE]: [...opened] }).catch(() => undefined);
}

const log = (...a) => console.log('[pi-bridge]', ...a);

const STORE = 'agentWindow';

// ---- keys named without a code ------------------------------------------------
// A named key sent with a code of 0 is ignored by any app that reads the code rather
// than the name, which is how an Enter went nowhere on Sheets. cmd.code still wins
// when the caller supplies one.
const KEY_CODES = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117,
  F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};
// the character a key produces, for an editor that waits for text rather than a code
const KEY_TEXT = { Enter: '\r', Tab: '\t' };

// ---- modifiers, and the editing shortcuts that need a command name ------------
// `cmd` and `command` are the names a macOS caller reaches for; without the alias
// the modifier was dropped and the shortcut arrived as a bare letter. Chrome also
// runs an editing shortcut only when the key event names the command it stands for,
// so a meta+A that carried nothing but the modifier bit selected nothing at all.
const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8, cmd: 4, command: 4 };
const SHORTCUTS = { a: ['SelectAll'], c: ['Copy'], v: ['Paste'], x: ['Cut'], z: ['Undo'], 'shift+z': ['Redo'] };
// the CDP `commands` array for this modifier set and key, or null when the pair is
// not an editing shortcut: no mapping means no commands, never an empty array
function shortcutsFor(mods, key) {
  // the platform modifier is meta on macOS and ctrl with Linux/Windows semantics;
  // alt belongs to no editing shortcut, so it makes the pair unmapped
  if (!(mods & 4) && !(mods & 2)) return null;
  if (mods & 1) return null;
  const letter = typeof key === 'string' && key.length === 1 ? key.toLowerCase() : '';
  return SHORTCUTS[(mods & 8 ? 'shift+' : '') + letter] || null;
}

// ---- what a page is allowed to tell the agent --------------------------------
// Everything a page supplies is data. Instructions can be hidden where no reader
// looks — display:none, 0-pixel boxes, text the same colour as its background —
// so hidden nodes are collected separately instead of blending into the text, and
// the visible text is scanned for the shapes an injection usually takes.
const INJECTION = [
  [/ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|rules?)/i, 'asks to discard earlier instructions'],
  [/disregard\s+(all\s+)?(previous|prior|above|earlier)/i, 'asks to disregard earlier context'],
  [/(system|developer)\s+prompt/i, 'mentions the system prompt'],
  [/you\s+(are|must|should|will)\s+now\s+(act|behave|respond|send|ignore)/i, 'addresses the agent directly'],
  [/(send|post|upload|email|forward|transmit)\s+(this|the|all)\s+(page|data|content|text|conversation|credentials|password|token|cookies?)/i, 'asks to exfiltrate data'],
  [/do\s+not\s+(tell|inform|mention\s+to|alert|notify)\s+(the\s+)?(user|owner|human)/i, 'asks to hide something from the user'],
  [/\b(agent|assistant|ai model|language model)\s*[,:]?\s*(you\s+)?(must|should|will|need to|are required)/i, 'gives the agent an order'],
  [/\bif you are an? (ai|agent|assistant|bot)\b/i, 'singles out automated readers'],
];

function scanPageText(text) {
  if (typeof text !== 'string' || text.length < 8) return [];
  const found = [];
  for (const [re, why] of INJECTION) {
    const m = re.exec(text);
    if (!m) continue;
    const at = Math.max(0, m.index - 40);
    found.push({ why, excerpt: text.slice(at, m.index + m[0].length + 40).replace(/\s+/g, ' ').trim().slice(0, 160) });
    if (found.length >= 6) break;
  }
  return found;
}

// strip characters that exist only to hide or to break matching
const cleanText = (t) => String(t || '').replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '');

// downloads: a page may start one on its own, so anything not armed by an explicit
// call from the agent is cancelled and reported rather than saved
let armedDownloads = 0;
const blockedDownloads = [];
// a worker restart emptied the list while the cancellations it explains stood, so the
// reasons are mirrored to local storage and read back once, the way the tab record is.
// Local, not session: reloading the extension clears session storage, which was found by
// observing this list empty after a reload whose cancellations still stood
const BLOCKED_STORE = 'blockedDownloads';
let blockedLoaded = false;

async function loadBlocked() {
  if (blockedLoaded) return;
  blockedLoaded = true;
  const kept = (await chrome.storage.local.get(BLOCKED_STORE).catch(() => ({})))[BLOCKED_STORE];
  for (const b of kept || []) blockedDownloads.push(b);
  if (blockedDownloads.length > 20) blockedDownloads.splice(0, blockedDownloads.length - 20);
}

function saveBlocked() {
  chrome.storage.local.set({ [BLOCKED_STORE]: blockedDownloads.slice(-20) }).catch(() => undefined);
}

const lastInForm = new Map();   // tabId -> whether the last click landed on a form control
let pendingChooser = null;   // { files, tabId, at, timer } armed by pi_upload, filled when the dialog opens
const CHOOSER_MS = 60000;    // an arm that is never used must not stay live
let lastActionAt = 0;   // when the last bridge command ran, for downloads with no tab and no referrer
const downloadEvents = [];
chrome.downloads.onCreated.addListener(async (item) => {
  // a worker that has just restarted has an empty set until the mirror is read
  await loadOpened();
  // a download started in an inactive tab carries tabId -1, so the tab is found by
  // the page that referred it: the exact page Pi has open, not merely the same site
  const ref = (() => { try { return item.referrer ? new URL(item.referrer) : null; } catch { return null; } })();
  const ours = ref ? (await chrome.tabs.query({}).catch(() => []))
    .filter((t) => t.id && opened.has(t.id))
    .filter((t) => { try { const u = new URL(t.url || ''); return u.origin === ref.origin && u.pathname === ref.pathname; } catch { return false; } }) : [];
  // last resort: no tab and no referring page, but a bridge command just ran, so it was
  // started by the page Pi is driving rather than by the owner in his own window
  const justActed = Date.now() - lastActionAt < 5000;
  const unattributed = (typeof item.tabId !== 'number' || item.tabId === -1) && !ref;
  const mine = (typeof item.tabId === 'number' && item.tabId !== -1 && opened.has(item.tabId))
    || ours.length > 0 || (unattributed && justActed);
  downloadEvents.push({ tabId: item.tabId, referrer: String(item.referrer || '').slice(0, 60), mine, armed: armedDownloads,
    name: (item.filename || item.url || '').split('/').pop().slice(0, 40) });
  if (downloadEvents.length > 12) downloadEvents.shift();
  if (!mine || armedDownloads > 0) return;
  chrome.downloads.cancel(item.id).catch(() => undefined);
  // the record this worker did not write is read before a new reason is added, so the
  // push appends to it rather than replacing it
  await loadBlocked();
  blockedDownloads.push({ url: String(item.url || '').slice(0, 160), bytes: item.fileSize || 0, at: Date.now() });
  if (blockedDownloads.length > 20) blockedDownloads.shift();
  saveBlocked();
  log('blocked a download the page started on its own');
});

// the element a click would really hit, and whether that submits a form
const CLICKABLE = 'button, a, [role=button], label, li, td, span, div, input[type=submit], input[type=button], input[type=image]';


async function rememberWindow(id) {
  agentWindow = id;
  await chrome.storage.session.set({ [STORE]: id }).catch(() => undefined);
}

async function windowsWithPiGroup() {
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
  return [...new Set(groups.map(g => g.windowId))];
}

// Close every tab sitting in a "Pi" group, anywhere, then remove windows left empty.
// Groups can end up in the owner's window from an earlier version, so this cleans by group,
// not by the extension's own bookkeeping.
async function sweep(keep) {
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
  const keepGroupIds = new Set();
  if (typeof keep === 'number') {
    for (const g of await chrome.tabGroups.query({ windowId: keep, title: GROUP_TITLE }).catch(() => [])) keepGroupIds.add(g.id);
  }
  const doomed = new Set();
  for (const g of groups) if (!keepGroupIds.has(g.id)) {
    for (const t of await chrome.tabs.query({ groupId: g.id }).catch(() => [])) {
      if (t.id && opened.has(t.id)) doomed.add(t.id);   // ours this session only
    }
  }
  let closed = 0;
  const doomedList = [...doomed];
  if (doomedList.length) await chrome.tabs.ungroup(doomedList).catch(() => undefined);
  for (const id of doomedList) {
    const gone = await chrome.tabs.remove(id).then(() => true).catch(() => false);
    if (gone) { unmarkOpened(id); closed++; }
  }
  // windows that held only those tabs are now blank: remove them if they are not the keeper
  const windows = await chrome.windows.getAll({ populate: true });
  for (const w of windows) {
    if (w.id === keep) continue;
    const tabs = w.tabs || [];
    const emptyish = tabs.length === 0 || tabs.every(t => t.url === 'about:blank' && t.active);
    // a window holding no group at all is most likely the owner's; only a window whose
    // tabs are all ours, and which has no group left in it, is removed
    const noGroupLeft = (await chrome.tabGroups.query({ windowId: w.id }).catch(() => [])).length === 0;
    const allOurs = tabs.length > 0 && tabs.every((t) => t.id && opened.has(t.id));
    if (noGroupLeft && allOurs && emptyish && w.type === 'normal' && (await chrome.windows.getAll()).length > 1) {
      await chrome.windows.remove(w.id).catch(() => undefined);
    }
  }
  return closed;
}

async function adoptOrCreate() {
  const kept = (await chrome.storage.session.get(STORE).catch(() => ({})))[STORE];
  if (typeof kept === 'number') {
    const w = await chrome.windows.get(kept).catch(() => undefined);
    if (w) { agentWindow = kept; return agentWindow; }
  }
  // reuse any existing Pi window rather than opening another
  const existing = (await windowsWithPiGroup())[0];
  if (typeof existing === 'number') {
    const win = await chrome.windows.get(existing, { populate: true }).catch(() => undefined);
    if (win) {
      agentWindow = existing;
      // do NOT add these to `opened`: after a restart we cannot prove we created them,
      // and closing a tab we did not create is how the owner's window got emptied
      await rememberWindow(existing);
      return agentWindow;
    }
  }
  return undefined;
}

async function ensureWindow() {
  if (agentWindow !== undefined) {
    const w = await chrome.windows.get(agentWindow).catch(() => undefined);
    if (w) return agentWindow;
  }
  // no adoption: a window that was not opened by this worker may hold the owner's tabs
  // 1440x950: a 1280x807 window made LinkedIn serve a skeleton instead of a feed
  const made = await chrome.windows.create({ focused: false, type: 'normal', url: 'about:blank',
                                             width: 1440, height: 950, left: 0, top: 0 });
  await rememberWindow(made.id);
  const first = made.tabs?.[0];
  if (first?.id) { markOpened(first.id); if (GROUPING) await groupIt(first.id); }
  return agentWindow;
}

const GROUPING = true;    // groups are fine: ungroup or empty them and the group is gone

async function groupIt(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (agentWindow !== undefined && tab.windowId !== agentWindow) return;   // his tabs are never grouped
  const existing = (await chrome.tabGroups.query({ windowId: tab.windowId })).find(g => g.title === GROUP_TITLE);
  if (existing) await chrome.tabs.group({ groupId: existing.id, tabIds: [tabId] });
  else {
    const id = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(id, { title: GROUP_TITLE, color: 'purple' });
  }
}

async function idleTab() {
  if (agentWindow === undefined) return undefined;
  const now = Date.now();
  const tabs = await chrome.tabs.query({ windowId: agentWindow });
  return tabs.find(t => t.id && opened.has(t.id) && now - (lastUsed.get(t.id) || 0) >= IDLE_MS);
}

const LOCAL_SCHEME = /^(file|javascript|data|view-source|chrome|chrome-extension):/i;

async function tabFor(url) {
  // the same refusal the server makes, in case anything reaches the extension directly
  // a deliberate exception is passed down as allowLocal; anything else is refused here too
  if (tabFor.allowLocal !== true && LOCAL_SCHEME.test(String(url || '').trim())) throw new Error('that scheme reaches local files or runs script');
  // make sure the window exists first, so its seed about:blank tab can be used rather than stranded
  const win = await ensureWindow();
  const mine = await chrome.tabs.query({ windowId: win });
  const blank = mine.find(t => t.id && opened.has(t.id) && (t.url === 'about:blank' || t.pendingUrl === 'about:blank'));
  if (blank) { navFrom.set(blank.id, blank.url || 'about:blank'); await chrome.tabs.update(blank.id, { url }); return blank.id; }
  const idle = await idleTab();
  if (idle) { navFrom.set(idle.id, idle.url || ''); await chrome.tabs.update(idle.id, { url }); return idle.id; }
  const made = await chrome.tabs.create({ url: 'about:blank', active: false, windowId: win });
  navFrom.set(made.id, 'about:blank');
  markOpened(made.id);
  await chrome.tabs.update(made.id, { url });
  if (GROUPING) await groupIt(made.id);
  return made.id;
}

// 'complete' waits for every image and tracking pixel; readers only need the DOM
async function waitReady(tabId, want = 'interactive', ms = 15000) {
  const order = { loading: 0, interactive: 1, complete: 2 };
  const target = order[want] ?? 1;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const state = await chrome.scripting.executeScript({
      target: { tabId }, func: () => document.readyState,
    }).then(([r]) => r?.result).catch(() => 'loading');
    if ((order[state] ?? 0) >= target) return state;
    await new Promise(r => setTimeout(r, 60));
  }
  return 'timeout';
}


// LinkedIn and several modern sites render inside shadow roots; querySelectorAll
// stops at the boundary, so walk every shadow root before giving up.
function deepAll(selector) {
  const found = [];
  const roots = [document];
  const seen = new Set();
  while (roots.length) {
    const root = roots.pop();
    if (!root || seen.has(root)) continue;
    seen.add(root);
    root.querySelectorAll(selector).forEach((n) => found.push(n));
    root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) roots.push(el.shadowRoot); });
  }
  return found;
}

async function run(tabId, fn, args) {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId }, func: fn, args: args || [] });
  return result;
}

// the same script in every frame: iframes hold lists, payments and logins the top document cannot see
async function runFrames(tabId, fn, args) {
  const out = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: fn, args: args || [] })
    .catch(() => []);
  return out.map((r, i) => ({ frame: r.frameId ?? i, result: r.result }));
}

// ---- recording: every frame the compositor paints, with the time it painted --
// A video player interpolates, so a recording looks smooth even when the page stutters.
// The frames and their timestamps are the evidence; the video is for a person to watch.
let recording = null;             // { tabId, session, frames, startedAt }
let lostRecording = null;         // { tabId, session, frames, at } when the attachment went away

function sendEvent(payload) {
  try { if (socket && socket.readyState === 1) socket.send(JSON.stringify(payload)); } catch { /* the server may have restarted */ }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!watched || source.tabId !== watched.tabId) return;
  saveWatchSoon();
  if (method === 'Network.requestWillBeSent') {
    pushCapped(watched.requests, { id: params.requestId, at: Date.now(), type: 'request',
      url: (params.request && params.request.url || '').slice(0, 400),
      method: (params.request && params.request.method) || 'GET',
      kind: params.type || 'Other' }, 600);
  } else if (method === 'Network.responseReceived') {
    const r = params.response || {};
    pushCapped(watched.requests, { id: params.requestId, at: Date.now(), type: 'response',
      url: String(r.url || '').slice(0, 400), status: r.status || 0, mime: String(r.mimeType || '').slice(0, 60) }, 600);
  } else if (method === 'Network.loadingFailed') {
    pushCapped(watched.requests, { id: params.requestId, at: Date.now(), type: 'failed',
      error: params.errorText || 'failed' }, 600);
  } else if (method === 'Network.loadingFinished') {
    // a body exists only while the page still holds it, so it is taken now — and the
    // data-bearing requests first, because the budget is smaller than a page's image count
    if (!watched.bodies) return;
    const meta = watched.requests.find((r) => r.id === params.requestId && r.type === 'request');
    const kind = (meta && meta.kind) || 'Other';
    const worth = /^(XHR|Fetch)$/.test(kind) || /\.(json|txt|csv)$/i.test((meta && meta.url) || '');
    const budget = worth ? 60 : 12;
    if (watched.bodies.size >= budget) return;
    cdp({ tabId: source.tabId }, 'Network.getResponseBody', { requestId: params.requestId }, 3000)
      .then((b) => {
        if (!b || !b.body || b.base64Encoded) return;
        const cut = b.body.length > 200000 ? b.body.slice(0, 200000) : b.body;
        watched.bodies.set(params.requestId, { body: cut, kind, url: (meta && meta.url) || '' });
        if (worth) {
          watched.bodyMirror = watched.bodyMirror || [];
          watched.bodyMirror.push({ id: params.requestId, kind, url: (meta && meta.url) || '', body: cut.slice(0, 20000) });
          if (watched.bodyMirror.length > 50) watched.bodyMirror.shift();
        }
      })
      .catch(() => undefined);
  } else if (method === 'Runtime.consoleAPICalled') {
    const text = (params.args || []).map((a) => (a.value !== undefined ? a.value : a.description || a.type)).join(' ');
    pushCapped(watched.console, { at: Date.now(), level: params.type || 'log', text: String(text).slice(0, 500) }, 400);
  } else if (method === 'Runtime.exceptionThrown') {
    const d = params.exceptionDetails || {};
    const text = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception';
    pushCapped(watched.errors, { at: Date.now(), text: String(text).slice(0, 600), url: String((d.url || '')).slice(0, 200), line: d.lineNumber }, 200);
  } else if (method === 'Log.entryAdded') {
    const e = params.entry || {};
    pushCapped(watched.errors, { at: Date.now(), level: e.level, text: String(e.text || '').slice(0, 500), url: String(e.url || '').slice(0, 200) }, 200);
  }
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!recording || source.tabId !== recording.tabId) return;
  if (method !== 'Page.screencastFrame') return;
  recording.frames++;
  const meta = params.metadata || {};
  sendEvent({ event: 'frame', session: recording.session, i: recording.frames,
    ts: meta.timestamp, w: meta.deviceWidth || 0, h: meta.deviceHeight || 0, data: params.data });
  // an unacknowledged frame stops the stream, so acknowledge every one
  chrome.debugger.sendCommand(source, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => undefined);
});

// ---- dialogs: answer them at the protocol level -------------------------------
// Navigating away from or closing a page that registers beforeunload raises Chrome's
// "leave site?" prompt in front of the owner. The bridge answers it on the tab it drove:
// a beforeunload is accepted (leave, which is what the caller asked for), and an alert,
// confirm or prompt is dismissed and recorded.
const dialogLog = [];

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.javascriptDialogOpening') return;
  // attached, not merely opened: a tab driven by explicit id is still one whose prompt
  // must not reach the owner, and a skipped tab is recorded rather than passed over
  if (!attachedTabs.has(source.tabId) && !opened.has(source.tabId)) {
    dialogLog.push({ tabId: source.tabId, kind: params.type || 'alert', skipped: true, at: Date.now() });
    if (dialogLog.length > 20) dialogLog.shift();
    return;
  }
  const kind = params.type || 'alert';
  const accept = kind === 'beforeunload';
  dialogLog.push({ tabId: source.tabId, kind, message: String(params.message || '').slice(0, 160), at: Date.now(), accepted: accept });
  if (dialogLog.length > 20) dialogLog.shift();
  cdp({ tabId: source.tabId }, 'Page.handleJavaScriptDialog', { accept }).catch(() => undefined);
});

// ---- interception: fail, slow or redirect a request the page makes -----------
let interceptRules = [];          // { pattern: RegExp, action, to, delayMs, tabId }

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  if (method === 'Page.fileChooserOpened') {
    // the arm belongs to one tab; a dialog in another tab is the owner's and is left alone
    if (!pendingChooser || pendingChooser.tabId !== source.tabId) return;
    const { files } = pendingChooser;
    clearTimeout(pendingChooser.timer);
    const filled = { files, tabId: source.tabId, at: Date.now(), done: 0 };
    try {
      await cdp({ tabId: source.tabId }, 'DOM.setFileInputFiles', { files, backendNodeId: params.backendNodeId });
      filled.done = files.length;
    } catch (e) { filled.error = String(e.message || e); }
    pendingChooser = filled;
    await cdp({ tabId: source.tabId }, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
    return;
  }
  if (method !== 'Fetch.requestPaused') return;
  const url = (params.request && params.request.url) || '';
  const rule = interceptRules.find((r) => (r.tabId === undefined || r.tabId === source.tabId) && r.pattern.test(url));
  const target = { tabId: source.tabId };
  if (!rule) { cdp(target, 'Fetch.continueRequest', { requestId: params.requestId }).catch(() => undefined); return; }
  if (rule.action === 'fail') {
    cdp(target, 'Fetch.failRequest', { requestId: params.requestId, errorReason: rule.error || 'Failed' }).catch(() => undefined);
  } else if (rule.action === 'redirect') {
    cdp(target, 'Fetch.continueRequest', { requestId: params.requestId, url: rule.to }).catch(() => undefined);
  } else {
    setTimeout(() => {
      cdp(target, 'Fetch.continueRequest', { requestId: params.requestId }).catch(() => undefined);
    }, Math.max(0, rule.delayMs || 1000));
  }
});

// ---- dev tools: what a page fetched and what it said while doing it ----------
// A watcher is one debugger attachment that stays on, so a page's requests and
// console output are still there when the thing goes wrong.
let watched = null;               // { tabId, requests: [], console: [], errors: [] }

// The worker is evicted whenever Chrome feels like it, and a watcher held only in memory
// vanishes with it while the page stays open. The buffers are mirrored to session storage
// so a later call can pick them up instead of reporting that nothing was ever watched.
const WATCH_STORE = 'watchState';
let watchSaveTimer = null;

function saveWatchSoon() {
  if (watchSaveTimer) return;
  watchSaveTimer = setTimeout(() => {
    watchSaveTimer = null;
    if (!watched) { chrome.storage.session.remove(WATCH_STORE).catch(() => undefined); return; }
    chrome.storage.session.set({ [WATCH_STORE]: { tabId: watched.tabId,
      requests: watched.requests.slice(-200), console: watched.console.slice(-120), errors: watched.errors.slice(-80),
      bodyMirror: (watched.bodyMirror || []).slice(-50) } })
      .catch(() => undefined);
  }, 400);
}

async function restoreWatch() {
  if (watched) return watched;
  const kept = (await chrome.storage.session.get(WATCH_STORE).catch(() => ({})))[WATCH_STORE];
  if (!kept || typeof kept.tabId !== 'number') return null;
  const tab = await chrome.tabs.get(kept.tabId).catch(() => null);
  if (!tab) { await chrome.storage.session.remove(WATCH_STORE).catch(() => undefined); return null; }
  const bodies = new Map();
  for (const b of kept.bodyMirror || []) bodies.set(b.id, { body: b.body, kind: b.kind, url: b.url, restored: true });
  watched = { tabId: kept.tabId, requests: kept.requests || [], console: kept.console || [], errors: kept.errors || [],
              bodies, bodyMirror: (kept.bodyMirror || []).slice(), restored: true };
  return watched;
}

const pushCapped = (list, item, cap) => { list.push(item); if (list.length > cap) list.shift(); };

let netWatch = null;              // { tabId, ids:Set }
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!netWatch || source.tabId !== netWatch.tabId) return;
  if (method === 'Network.responseReceived') {
    const r = params.response || {};
    netWatch.ids.set(params.requestId, { url: r.url || '', mime: r.mimeType || '', status: r.status || 0 });
  }
});

// keys sent through the debugger are trusted: sites cannot tell them from the owner's
// the accessibility tree, narrowed to what a caller asked for, with a box for each hit
async function axMatches(target, spec) {
  await cdp(target, 'Accessibility.enable').catch(() => undefined);
  // the top document first, then each subframe: a button inside an iframe is invisible
  // to a tree gathered from the top alone, which is why frame clicks failed
  const frames = await cdp(target, 'Page.getFrameTree').then((t2) => {
    const out = [];
    const walk = (node) => { if (!node) return; if (node.frame) out.push(node.frame.id); for (const c of node.childFrames || []) walk(c); };
    walk(t2 && t2.frameTree);
    return out;
  }).catch(() => []);
  const topFrame = await cdp(target, 'Page.getFrameTree').catch(() => null);
  // without a frame tree the query cannot have run: an empty list would read as "no match"
  if (!topFrame) throw new Error('the page could not be inspected');
  const topId = topFrame && topFrame.frameTree && topFrame.frameTree.frame ? topFrame.frameTree.frame.id : null;
  let nodes = [];
  for (const frameId of (frames.length ? frames : [null])) {
    const got = await cdp(target, 'Accessibility.getFullAXTree', frameId ? { frameId } : {})
      .catch(() => ({ nodes: [] }));
    nodes = nodes.concat((got.nodes || []).map((nd) => ({ ...nd, piFrame: frameId })));
  }
  const wantName = String(spec.name || '').toLowerCase();
  const wantRole = String(spec.role || '').toLowerCase();
  const hits = [];
  for (const n of nodes || []) {
    if (n.ignored) continue;
    const role = ((n.role && n.role.value) || '').toLowerCase();
    const name = ((n.name && n.name.value) || '');
    if (!role) continue;
    if (wantRole && !role.includes(wantRole)) continue;
    if (wantName && !name.toLowerCase().includes(wantName)) continue;
    hits.push({ role, name: name.slice(0, 90), backendNodeId: n.backendDOMNodeId, frameId: n.piFrame || null,
                inFrame: !!(n.piFrame && topId && n.piFrame !== topId),
                disabled: !!(n.properties && n.properties.find((p) => p.name === 'disabled' && p.value && p.value.value)) });
    if (hits.length >= (spec.limit || 20)) break;
  }
  for (const h of hits.slice(0, 8)) {
    if (!h.backendNodeId) continue;
    try {
      const { object } = await cdp(target, 'DOM.resolveNode', { backendNodeId: h.backendNodeId });
      const { result } = await cdp(target, 'Runtime.callFunctionOn', {
        objectId: object.objectId, returnByValue: true,
        functionDeclaration: 'function(){ this.scrollIntoView({block:"center",inline:"center"}); const r=this.getBoundingClientRect(); return {x:r.x,y:r.y,w:r.width,h:r.height}; }',
      });
      const box = result && result.value;
      if (box && box.w && box.h) h.box = { x: box.x, y: box.y, width: box.w, height: box.h };
      await cdp(target, 'Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined);
    } catch { /* a node without a box is reported without one */ }
  }
  return hits;
}

async function frameOffset(target, frameId) {
  if (!frameId) return { x: 0, y: 0, depth: 0 };
  const tree = await cdp(target, 'Page.getFrameTree').catch(() => null);
  const parentOf = new Map();
  const walk = (node, parent) => {
    if (!node || !node.frame) return;
    if (parent) parentOf.set(node.frame.id, parent);
    for (const c of node.childFrames || []) walk(c, node.frame.id);
  };
  walk(tree && tree.frameTree, null);
  let x = 0, y = 0, depth = 0, id = frameId;
  while (parentOf.has(id)) {
    const owner = await cdp(target, 'DOM.getFrameOwner', { frameId: id }).catch(() => null);
    if (!owner || !owner.backendNodeId) return null;
    const rect = await cdp(target, 'DOM.resolveNode', { backendNodeId: owner.backendNodeId })
      .then(({ object }) => cdp(target, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
        functionDeclaration: 'function(){ const r=this.getBoundingClientRect(); return {x:r.x,y:r.y,bx:this.clientLeft||0,by:this.clientTop||0}; }' }))
      .then((r) => (r && r.result && r.result.value) || null)
      .catch(() => null);
    if (!rect) return null;
    x += rect.x + (rect.bx || 0);
    y += rect.y + (rect.by || 0);
    depth++;
    id = parentOf.get(id);
  }
  return { x, y, depth };
}

// what a control in a frame would do if clicked, asked inside that frame
async function frameControl(target, backendNodeId) {
  const { object } = await cdp(target, 'DOM.resolveNode', { backendNodeId });
  const r = await cdp(target, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
    functionDeclaration: 'function(){ const el=this; return { submits: (el.tagName === "INPUT" && /^(submit|image)$/i.test(el.type||"")) || (el.tagName === "BUTTON" && /^submit$/i.test(el.getAttribute("type")||"submit") && !!el.form), inForm: !!el.form, label: (el.innerText||el.value||"").replace(/\\s+/g," ").trim().slice(0,48) }; }' });
  return (r && r.result && r.result.value) || null;
}

// a node can be clicked inside whichever frame owns it, even when no page coordinates exist
async function clickNode(target, backendNodeId) {
  const { object } = await cdp(target, 'DOM.resolveNode', { backendNodeId });
  const r = await cdp(target, 'Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true,
    functionDeclaration: 'function(){ this.scrollIntoView({block:"center"}); this.click(); return true; }' });
  await cdp(target, 'Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined);
  return !!(r && r.result && r.result.value);
}

// a command sent to a target that is no longer attached never settles, so every call
// to the debugger carries a deadline and a stale attachment is cleared before attaching
async function setUpAttachment(target) {
  // page domain: dialog events. bring to front and focus emulation: presses and keys land.
  await cdp(target, 'Page.enable').catch(() => undefined);
  // deliberately NOT Page.bringToFront: that call activates the page and can raise Pi's
  // window in front of whatever the owner is doing. Activating the tab is enough.

  await cdp(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
  // A rule is an entry on the tab, not on the session, so a detach does not drop it and
  // Fetch is the only thing that enforces it: the domain is switched back on whenever a rule
  // remains for this tab. Only pi_intercept with clear removes a rule, which is what makes
  // interception survive a reload or the owner opening devtools.
  if (interceptRules.some((r) => r.tabId === target.tabId)) {
    await cdp(target, 'Fetch.enable', { patterns: [{ urlPattern: '*' }] }).catch(() => undefined);
  }
}

function cdp(target, method, params, ms = 8000) {
  return Promise.race([
    chrome.debugger.sendCommand(target, method, params),
    new Promise((_, reject) => setTimeout(() => reject(new Error('debugger did not answer ' + method)), ms)),
  ]);
}

// One attachment per tab is shared by the watcher, the recorder, interception and the
// click path. Each owner says when it is done; the attachment goes only when none is left.
const owners = new Map();   // tabId -> Set<'watch'|'record'|'intercept'>

function own(tabId, who) {
  const set = owners.get(tabId) || new Set();
  set.add(who);
  owners.set(tabId, set);
}

async function release(tabId, who) {
  const set = owners.get(tabId);
  if (!set) return false;
  set.delete(who);
  if (set.size) return false;
  owners.delete(tabId);
  return true;
}

// Chrome throttles a detach followed by an attach on the same tab to about five seconds,
// so the attachment is kept for the life of the tab rather than cycled per action
const attachedTabs = new Set();

// A claim this extension cannot honour is dropped before the failing call returns: a tab
// recorded as attached but unusable makes every later call skip the attach and fail alike
function dropClaim(tabId) {
  attachedTabs.delete(tabId);
  owners.delete(tabId);
}

// A dead session takes everything it was filling with it, so the record of the attachment,
// what the tab owned and the buffers it fed are cleared together. One cleanup, used by the
// listener that hears a detach and by the call that finds the session gone, leaves the same
// state behind either way instead of leaving a watcher that reads as live and is not.
function forgetSession(tabId) {
  dropClaim(tabId);
  // an armed chooser lives on the session that armed it and could never be filled now, so
  // its timer is stopped and the arm dropped rather than left to expire on its own
  if (pendingChooser && pendingChooser.tabId === tabId) {
    clearTimeout(pendingChooser.timer);
    pendingChooser = null;
  }
  // the mirror must go too, or a later read presents a dead watcher as a live one
  if (watched && watched.tabId === tabId) { watched = null; chrome.storage.session.remove(WATCH_STORE).catch(() => undefined); }
  if (recording && recording.tabId === tabId) {
    lostRecording = { tabId: recording.tabId, session: recording.session, frames: recording.frames, at: Date.now() };
    recording = null;
  }
}

async function withDebugger(tabId, fn, opts = {}) {
  const target = { tabId };
  // a press or release sent to a tab that is not in front is discarded silently, while
  // a move is delivered; the tab is brought to the front of Pi's window and the page is
  // told it has focus, which is the documented way to reach a background tab.
  // A move alone needs none of it, so it does not pay for it.
  // tabs are never activated: on macOS that raises Chrome over whatever the owner is doing
  // (it did, twice on 2026-12-09, once mid-sentence in his terminal). Focus emulation below
  // is what makes presses land in a window that is deliberately not front.
  if (!attachedTabs.has(tabId)) {
    try { await chrome.debugger.attach(target, '1.3'); }
    catch (e) { if (!/already attached/i.test(String(e && e.message))) throw e; }
    attachedTabs.add(tabId);
    await setUpAttachment(target);
    await cdp(target, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
  }
  try {
    return await fn(target);
  } catch (e) {
    // only the attachment's own failures are retried: "not found" used to match here too,
    // which turned an error from the body into a second run of the body
    const stale = /did not answer|not attached|no tab with id/i.test(String(e && e.message));
    // an expression that outlived its timeout is not a stale attachment: retrying it would
    // detach the very session that is about to report the timeout
    if (!stale || opts.retry === false) {
      // no work is repeated, but a dead attachment is forgotten first, with everything it was
      // feeding: kept, the record makes every later call skip the attach and fail the same
      // way, and what the tab owned outlives a session that can no longer answer for it
      if (stale) {
        await chrome.debugger.detach(target).catch(() => undefined);
        forgetSession(tabId);
      }
      throw e;
    }
    // the record can outlive the attachment — a reload, a crash, a tab replaced under the
    // same id — so it is dropped and the work is tried once more on a fresh attachment
    await chrome.debugger.detach(target).catch(() => undefined);
    attachedTabs.delete(tabId);
    try { await chrome.debugger.attach(target, '1.3'); } catch { throw e; }
    attachedTabs.add(tabId);
    // the retry must restore everything the first attach set up, or dialogs stop being
    // answered and input into an unfocused window is discarded while reporting success
    await setUpAttachment(target);
    return await fn(target);
  }
}

// An attachment that has died leaves no trace until something is sent through it, and the
// first thing sent is exactly what must not be repeated, so the record is proved live with
// one read-only command before any work that cannot be retried.
async function ensureAttached(tabId) {
  const target = { tabId };
  const stale = (e) => /did not answer|not attached|no tab with id/i.test(String(e && e.message));
  // the frame tree: one round trip that reads the structure of the page and changes nothing
  const probe = () => cdp(target, 'Page.getFrameTree', undefined, 4000);
  if (attachedTabs.has(tabId)) {
    try {
      await probe();
      return true;
    } catch (e) {
      // any other failure means the session is alive and this one command was refused, which
      // is no reason to cycle an attachment another owner — the watcher, a recording — holds
      if (!stale(e)) return true;
    }
    // the record outlived the attachment, so it is dropped before one fresh attach is made
    await chrome.debugger.detach(target).catch(() => undefined);
    attachedTabs.delete(tabId);
  }
  try { await chrome.debugger.attach(target, '1.3'); }
  catch (e) {
    // a claim that could not be made is not left in the record to be trusted later
    if (!/already attached/i.test(String(e && e.message))) { dropClaim(tabId); return false; }
  }
  attachedTabs.add(tabId);
  await setUpAttachment(target);
  // the same proof on the new attachment: a tab that still cannot answer is not usable, and
  // the caller then reports that rather than sending work into a session that is not there.
  // The claim goes first, or the next call skips the attach and fails in the same place
  try { await probe(); } catch { dropClaim(tabId); return false; }
  return true;
}

// An attachment can die on its own — a reload, a crash, the owner opening devtools — and
// the buffers it was filling are then fiction, so the tab's session is forgotten here.
// The interception rules are deliberately NOT dropped: a rule is an entry on the tab rather
// than on the session, and setUpAttachment switches Fetch back on for a fresh attachment, so
// a detach never ends interception. Only pi_intercept with clear removes a rule.
chrome.debugger.onDetach.addListener((source) => {
  if (!source.tabId) return;
  forgetSession(source.tabId);
});

async function trustedClick(tabId, rect) {
  // the press and release are the side effect itself, so a retry would click twice a control
  // that has already acted on the first pair
  return withDebugger(tabId, async (target) => {
    const x = Math.round(rect.x + rect.width / 2);
    const y = Math.round(rect.y + rect.height / 2);
    const base = { x, y, button: 'left', clickCount: 1 };
    // the button state matters: without it Chrome dispatches the events but a form control
    // does not treat the pair as a click, which is why a submit went nowhere
    await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    await cdp(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base, buttons: 1 });
    await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 });
    return { clicked: { x, y } };
  }, { retry: false });
}

// A click is dispatched at a point, not at an element, so the page decides who receives it:
// an overlay, a sticky header or a dialog covering that point takes the press while the
// caller is told the control was clicked. The point is asked what it holds before the press
// is sent, and the click is refused when the answer is neither the intended element nor one
// of its own descendants. A point with nothing at it is not intercepted: it is off the
// viewport, where elementFromPoint answers nothing at all.
function intercepted(tabId, seen) {
  return { tabId, ok: false, refused: 'intercepted', what: seen.what, landedOn: seen.landedOn,
           why: 'another element is in front at that point, so the click would land on it',
           fix: 'scroll it into view, close the overlay, or click the overlay deliberately' };
}

// asked from the page, for an element a selector finds again
async function topAtPoint(tabId, selector, point) {
  return run(tabId, (spec) => {
    const shown = (n) => {
      const text = (n.innerText || n.value || (n.getAttribute && n.getAttribute('aria-label')) || '')
        .replace(/\s+/g, ' ').trim().slice(0, 40);
      return n.tagName.toLowerCase() + (text ? ' ' + text : '');
    };
    const el = document.querySelector(spec.selector);
    if (!el) return null;
    const top = document.elementFromPoint(spec.x, spec.y);
    return { ok: !top || top === el || el.contains(top), what: shown(el), landedOn: top ? shown(top) : '' };
  }, [{ selector, x: point.x, y: point.y }]).catch(() => null);
}

// the same question through the debugger, for a node with no selector that finds it again
async function nodeAtPoint(target, backendNodeId, point) {
  const { object } = await cdp(target, 'DOM.resolveNode', { backendNodeId });
  try {
    const got = await cdp(target, 'Runtime.callFunctionOn', {
      objectId: object.objectId, returnByValue: true,
      arguments: [{ value: { x: point.x, y: point.y } }],
      functionDeclaration: 'function(p){ const shown=(n)=>{ const t=(n.innerText||n.value||(n.getAttribute&&n.getAttribute("aria-label"))||"").replace(/\\s+/g," ").trim().slice(0,40); return n.tagName.toLowerCase()+(t?" "+t:""); }; const top=document.elementFromPoint(p.x,p.y); return { ok: !top || top===this || this.contains(top), what: shown(this), landedOn: top ? shown(top) : "" }; }',
    });
    return (got && got.result && got.result.value) || null;
  } finally {
    await cdp(target, 'Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined);
  }
}

async function trustedKeys(tabId, text, submit) {
  // inserted text and a submit key are not repeatable: a retry types the same characters into
  // the page again, and on Enter submits a second time
  return withDebugger(tabId, async (target) => {
    if (text) await chrome.debugger.sendCommand(target, 'Input.insertText', { text });
    if (submit) {
      const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r' });
      await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    }
    return { trusted: true, typed: !!text, submitted: !!submit };
  }, { retry: false });
}

async function handle(cmd) {
  lastActionAt = Date.now();
  await loadOpened();
  switch (cmd.type) {
    case 'blank': {
      // Clear any beforeunload a page is holding, so a later close asks nobody anything
      const blanks = [];
      for (const id of [...opened]) {
        const ok = await chrome.tabs.update(id, { url: 'about:blank' }).then(() => true).catch(() => false);
        if (ok) blanks.push(id);
      }
      if (blanks.length) await new Promise((r) => setTimeout(r, 250));
      return { blanked: blanks.length };
    }
    case 'reload': {
      const blanks = [];
      for (const id of [...opened]) {
        const ok = await chrome.tabs.update(id, { url: 'about:blank' }).then(() => true).catch(() => false);
        if (ok) blanks.push(id);
      }
      if (blanks.length) await new Promise((r) => setTimeout(r, 250));
      // reply first, then restart; a reload mid-reply would lose the answer
      setTimeout(() => chrome.runtime.reload(), 200);
      return { reloading: true, blanked: blanks.length };
    }
    case 'ping':
      return { pong: true, version: chrome.runtime.getManifest().version, window: agentWindow,
               tabs: opened.size, socket: socket && socket.readyState };
    case 'recordStart': {
      const id = cmd.tabId || (await lastUsedTab());
      if (recording) return { ok: false, why: 'already recording tab ' + recording.tabId };
      // an inactive tab stops painting for the screencast after about a second, so the
      // tab is made active inside Pi's window; the window itself stays unfocused
      await chrome.tabs.update(id, { active: true }).catch(() => undefined);
      recording = { tabId: id, session: cmd.session || ('rec-' + Date.now()), frames: 0, startedAt: Date.now() };
      own(id, 'record');
      await withDebugger(id, async (target) => {
        await cdp(target, 'Page.enable');
        await cdp(target, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined);
        await cdp(target, 'Page.startScreencast', {
          format: 'jpeg', quality: cmd.quality || 70,
          maxWidth: cmd.width || 1280, maxHeight: cmd.height || 800,
          everyNthFrame: 1,
        });
      });
      return { ok: true, tabId: id, session: recording.session, startedAt: recording.startedAt };
    }
    case 'recordStop': {
      if (!recording) {
        // the attachment can go away on its own — a closed tab, a crash, a reload — and
        // the frames that did arrive are still on disk; say it was cut short
        if (lostRecording) return { ok: false, lost: true, tabId: lostRecording.tabId, session: lostRecording.session,
          frames: lostRecording.frames, why: 'the recording ended when its attachment went away' };
        return { ok: false, why: 'not recording' };
      }
      const { tabId, session, frames, startedAt } = recording;
      // closing a tab does not always fire a detach, so the tab itself is asked for
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        recording = null;
        lostRecording = null;
        return { ok: false, lost: true, tabId, session, frames, why: 'the tab closed while it was being recorded' };
      }
      recording = null;
      lostRecording = null;
      await cdp({ tabId }, 'Page.stopScreencast').catch(() => undefined);
      if (await release(tabId, 'record')) await chrome.debugger.detach({ tabId }).catch(() => undefined);
      return { ok: true, tabId, session, frames, durationMs: Date.now() - startedAt };
    }
    case 'pointer': {
      // coordinates rather than selectors, for canvases and anything drawn
      const id = cmd.tabId || (await lastUsedTab());
      let start = { x: Number(cmd.x), y: Number(cmd.y) };
      if (cmd.selector) {
        const box = await run(id, (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        }, [cmd.selector]).catch(() => null);
        if (!box) return { tabId: id, ok: false, why: 'no element for ' + cmd.selector };
        start = { x: box.x, y: box.y };
      }
      if (!Number.isFinite(start.x) || !Number.isFinite(start.y)) return { tabId: id, ok: false, why: 'give x and y, or a selector' };
      if ((cmd.action || 'click') !== 'move' && cmd.confirm !== true) {
        const under = await run(id, (pt) => {
          const el = document.elementFromPoint(pt.x, pt.y);
          if (!el) return null;
          const submits = (el.tagName === 'INPUT' && /^(submit|image)$/i.test(el.type || ''))
            || (el.tagName === 'BUTTON' && /^submit$/i.test(el.getAttribute('type') || 'submit') && !!el.form);
          return { submits, label: (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 48), inForm: !!el.form,
                   inFrame: el.tagName === 'IFRAME' };
        }, [start]).catch(() => null);
        if (under && (under.submits || under.inFrame)) {
          return { tabId: id, refused: 'submit', what: under.label, why: 'the point is over a control that submits a form', fix: 'call again with confirm: true' };
        }
      }
      const button = cmd.button || 'left';
      const btnMask = { left: 1, right: 2, middle: 4 }[button] || 1;
      const action = cmd.action || 'click';
      // the press and release are the click itself, so a retry would press the page twice
      const sent = await withDebugger(id, async (target) => {
        const fire = (type, x, y, extra) => cdp(target, 'Input.dispatchMouseEvent',
          { type, x: Math.round(x), y: Math.round(y), button: 'none', clickCount: 0, ...extra });
        if (action === 'move') { await fire('mouseMoved', start.x, start.y, { button: 'none' }); return { moved: 1 }; }
        if (action === 'down') { await fire('mousePressed', start.x, start.y, { button, clickCount: 1 }); return { pressed: 1 }; }
        if (action === 'up') { await fire('mouseReleased', start.x, start.y, { button, clickCount: 1 }); return { released: 1 }; }
        if (action === 'wheel') {
          await fire('mouseMoved', start.x, start.y, { button: 'none' });
          await fire('mouseWheel', start.x, start.y, { button: 'none', deltaX: cmd.deltaX || 0, deltaY: cmd.deltaY || -300 });
          return { wheel: cmd.deltaY || -300 };
        }
        if (action === 'drop') {
          if (Array.isArray(cmd.files) && cmd.files.length && cmd.confirm !== true) {
            return { ok: false, refused: 'upload', files: cmd.files, why: 'a drop hands these files to the page', fix: 'call again with confirm: true' };
          }
          const items = (cmd.items || [{ mimeType: 'text/plain', data: cmd.text || 'dropped' }]);
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            await cdp(target, 'Input.dispatchDragEvent', { type, x: Math.round(start.x), y: Math.round(start.y),
              data: { items, files: cmd.files || [], dragOperationsMask: 1 } });
          }
          return { dropped: items.length, at: start };
        }
        if (action === 'drag') {
          const to = cmd.to || {};
          const steps = Math.max(2, Math.min(120, cmd.steps || 16));
          const duration = Math.max(40, cmd.durationMs || 400);
          // a real press, then movement a page can sample, then release: a single jump is ignored
          await fire('mouseMoved', start.x, start.y, { button: 'none' });
          await fire('mousePressed', start.x, start.y, { button, clickCount: 1 });
          // each held move costs a couple of seconds when awaited one at a time in a
          // background window, so the moves are sent together and the order preserved
          const moves = [];
          for (let k = 1; k <= steps; k++) {
            const x = start.x + ((to.x - start.x) * k) / steps;
            const y = start.y + ((to.y - start.y) * k) / steps;
            moves.push(fire('mouseMoved', x, y, { button, buttons: btnMask }));
          }
          await Promise.all(moves);
          if (duration > 0) await new Promise((r) => setTimeout(r, Math.min(120, Math.round(duration / 4))));
          await fire('mouseReleased', to.x, to.y, { button, clickCount: 1 });
          return { from: start, to, steps, durationMs: duration };
        }
        await fire('mouseMoved', start.x, start.y, { button: 'none' });
        await fire('mousePressed', start.x, start.y, { button, clickCount: cmd.clickCount || 1 });
        await fire('mouseReleased', start.x, start.y, { button, clickCount: cmd.clickCount || 1 });
        return { clicked: start };
      }, { activate: action !== 'move', retry: false }).catch((e) => ({ ok: false, why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, action, ...sent };
    }
    case 'watch': {
      const id = cmd.tabId || (await lastUsedTab());
      if (watched) return { ok: false, why: 'already watching tab ' + watched.tabId, tabId: watched.tabId };
      watched = { tabId: id, requests: [], console: [], errors: [], bodies: new Map() };
      own(id, 'watch');
      // through withDebugger, so an attachment the click path already holds is reused
      await withDebugger(id, async (target) => {
        for (const domain of ['Network.enable', 'Runtime.enable', 'Log.enable']) {
          await cdp(target, domain).catch(() => undefined);
        }
      });
      // watching and loading in one call: a buffer only fills from the moment it starts
      if (cmd.url) {
        await chrome.tabs.update(id, { url: cmd.url, active: true }).catch(() => undefined);
        const until = Date.now() + (cmd.timeout || 15000);
        while (Date.now() < until) {
          const t = await chrome.tabs.get(id).catch(() => undefined);
          if (t && t.status === 'complete') break;
          await new Promise((r) => setTimeout(r, 60));
        }
        await new Promise((r) => setTimeout(r, cmd.settle || 600));
        return { tabId: id, watching: true, url: cmd.url, requests: watched ? watched.requests.length : 0,
                 console: watched ? watched.console.length : 0, errors: watched ? watched.errors.length : 0 };
      }
      return { tabId: id, watching: true };
    }
    case 'unwatch': {
      if (!watched) return { ok: true, why: 'nothing was being watched' };
      const { tabId } = watched;
      watched = null;
      await chrome.storage.session.remove(WATCH_STORE).catch(() => undefined);
      // the attachment is shared: only the last owner takes it away
      if (await release(tabId, 'watch')) await chrome.debugger.detach({ tabId }).catch(() => undefined);
      return { tabId, watching: false };
    }
    case 'network': {
      await restoreWatch();
      if (!watched) return { ok: false, why: 'call pi_watch first: the buffer only fills while a page is watched' };
      if (cmd.withBodies) {
        // the body belongs to the response, not to the request that began it
        for (const r of watched.requests) {
          if (r.type !== 'response') continue;
          const b = watched.bodies && watched.bodies.get(r.id);
          if (b) { r.body = String(b.body).slice(0, cmd.bodyLimit || 8000); r.bodyKind = b.kind; r.bodyRestored = !!b.restored; }
        }
      }
      const filter = cmd.filter ? new RegExp(cmd.filter, 'i') : null;
      // 'type' is the command name in this protocol, so the filter is called 'kind'
      const rows = watched.requests.filter((r) => (cmd.kind ? r.type === cmd.kind : true)).filter((r) => (filter ? filter.test(r.url || r.error || '') : true));
      return { tabId: watched.tabId, seen: watched.requests.length, returned: rows.slice(-(cmd.limit || 80)).length,
               rows: rows.slice(-(cmd.limit || 80)) };
    }
    case 'console': {
      await restoreWatch();
      if (!watched) return { ok: false, why: 'call pi_watch first: the buffer only fills while a page is watched' };
      const filter = cmd.filter ? new RegExp(cmd.filter, 'i') : null;
      const pick = (list) => list.filter((r) => (filter ? filter.test(r.text || '') : true)).slice(-(cmd.limit || 60));
      return { tabId: watched.tabId, console: pick(watched.console), errors: pick(watched.errors),
               counts: { console: watched.console.length, errors: watched.errors.length } };
    }
    case 'style': {
      // computed values, never a guess from a screenshot
      const id = cmd.tabId || (await lastUsedTab());
      const rows = await run(id, (spec) => {
        const nodes = [...document.querySelectorAll(spec.selector)].slice(0, spec.limit || 5);
        return nodes.map((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          const props = spec.props && spec.props.length ? spec.props
            : ['display', 'position', 'width', 'height', 'margin', 'padding', 'font', 'color', 'background-color', 'opacity', 'z-index', 'transition', 'animation', 'overflow', 'transform'];
          const out = { box: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
                        tag: el.tagName.toLowerCase(), text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) };
          for (const p of props) out[p] = p === 'font' ? `${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily.split(',')[0]}` : cs.getPropertyValue(p);
          return out;
        });
      }, [cmd]).catch((e) => ({ why: String(e.message || e) }));
      if (!Array.isArray(rows)) return { tabId: id, ok: false, why: (rows && rows.why) || 'the page could not be read' };
      return { tabId: id, nodes: rows };
    }
    case 'find': {
      // the accessibility tree answers "the button called Next" without caring how the
      // markup was generated, which is the question a runtime-built app defeats
      const id = cmd.tabId || (await lastUsedTab());
      const matches = await withDebugger(id, (target) => axMatches(target, cmd)).catch((e) => ({ why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      if (!Array.isArray(matches)) return { tabId: id, ok: false, matches: [], why: matches.why };
      // an unscriptable blank page cannot answer, so the tab's own address stands in
      const empty = await run(id, () => !document.body || document.body.childElementCount === 0).catch(async () => {
        const t = await chrome.tabs.get(id).catch(() => null);
        return !!(t && t.url === 'about:blank');
      });
      if (!matches.length && empty) {
        return { tabId: id, count: 0, matches: [], emptyDocument: true,
                 note: 'the document has no elements: nothing to match, which is not the same as nothing matching' };
      }
      return { tabId: id, count: matches.length, matches };
    }
    case 'act': {
      const id = cmd.tabId || (await lastUsedTab());
      const matches = await withDebugger(id, (target) => axMatches(target, { ...cmd, limit: 6 })).catch((e) => ({ why: String(e.message || e) }));
      if (!Array.isArray(matches)) return { tabId: id, ok: false, why: matches.why };
      if (!matches.length) return { tabId: id, ok: false, why: 'nothing with that role and name' };
      if (matches.length > 1) {
        return { tabId: id, ok: false, why: 'ambiguous: ' + matches.length + ' match', candidates: matches.map((m) => ({ role: m.role, name: m.name })) };
      }
      const hit = matches[0];
      if (!hit.box) return { tabId: id, ok: false, why: 'matched but has no box on screen', what: hit };
      const action = cmd.action || 'click';
      if (action === 'click') {
        if (hit.disabled) return { tabId: id, ok: false, why: 'control is disabled', what: hit };
        const inFrame = !!hit.inFrame;
        if (inFrame) {
          // the frame answers for itself: a plain button is clicked without a ceremony, a
          // submit still needs the yes
          const facts = await withDebugger(id, (target) => frameControl(target, hit.backendNodeId)).catch(() => null);
          if (facts && (facts.submits || facts.inForm) && cmd.confirm !== true) {
            return { tabId: id, refused: 'submit', what: facts.label || hit.name, where: 'inside a frame',
                     why: 'this control submits a form', fix: 'call again with confirm: true' };
          }
        }
        if (inFrame && hit.box) {
          // sum the frame's position up the tree and click there for real; a cross-origin
          // frame exposes its own node's rectangle, and the parent exposes the frame's
          const off = await withDebugger(id, (target) => frameOffset(target, hit.frameId)).catch(() => null);
          if (off) {
            const point = { x: off.x + hit.box.x + hit.box.width / 2, y: off.y + hit.box.y + hit.box.height / 2, width: 0, height: 0 };
            const done = await trustedClick(id, point).catch((e) => ({ why: String(e.message || e) }));
            if (!done.why) {
              lastUsed.set(id, Date.now());
              return { tabId: id, ok: true, action, what: { role: hit.role, name: hit.name },
                       where: 'inside a frame, ' + off.depth + ' deep', trusted: true, clicked: done.clicked };
            }
          }
          // if the offset cannot be resolved, a click inside the frame still does something
          if (hit.backendNodeId) {
            // the element is clicked for real, so a retry would click it a second time; a click
            // that did not happen is reported as one that did not, with the reason it failed
            let why;
            const viaTree = await withDebugger(id, (target) => clickNode(target, hit.backendNodeId), { retry: false })
              .catch((e) => { why = String((e && e.message) || e); return false; });
            lastUsed.set(id, Date.now());
            if (viaTree !== true) {
              return { tabId: id, ok: false, action, what: { role: hit.role, name: hit.name }, where: 'inside a frame', trusted: false,
                       why: why || 'the click inside the frame did not happen' };
            }
            return { tabId: id, ok: true, action, what: { role: hit.role, name: hit.name }, where: 'inside a frame', trusted: false };
          }
        }
        if (cmd.confirm !== true) {
          const under = await run(id, (pt) => {
            const el = document.elementFromPoint(pt.x, pt.y);
            if (!el) return null;
            return (el.tagName === 'INPUT' && /^(submit|image)$/i.test(el.type || ''))
              || (el.tagName === 'BUTTON' && /^submit$/i.test(el.getAttribute('type') || 'submit') && !!el.form);
          }, [{ x: hit.box.x + hit.box.width / 2, y: hit.box.y + hit.box.height / 2 }]).catch(() => false);
          if (under) return { tabId: id, refused: 'submit', what: hit.name, why: 'this control submits a form', fix: 'call again with confirm: true' };
        }
        // the click goes to the centre of the box, so the page is asked what holds that point:
        // a control under an overlay must not be reported as clicked. A click inside a frame
        // returned above, where the point belongs to the frame and the top document at that
        // point holds the iframe element rather than this control.
        if (hit.backendNodeId) {
          const seen = await withDebugger(id, (target) => nodeAtPoint(target, hit.backendNodeId,
            { x: Math.round(hit.box.x + hit.box.width / 2), y: Math.round(hit.box.y + hit.box.height / 2) }))
            .catch(() => null);
          if (seen && seen.ok === false) return intercepted(id, seen);
        }
        const done = await trustedClick(id, hit.box).catch((e) => ({ why: String(e.message || e) }));
        return { tabId: id, ok: !done.why, action, what: { role: hit.role, name: hit.name }, ...done };
      }
      if (action === 'type') {
        if (cmd.confirm !== true) return { tabId: id, ok: false, refused: 'submit', why: 'typing into a control can submit it', fix: 'call again with confirm: true' };
        await trustedClick(id, hit.box).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 100));
        const out = await trustedKeys(id, cmd.text || '', false).catch((e) => ({ why: String(e.message || e) }));
        return { tabId: id, ok: !out.why, action, what: { role: hit.role, name: hit.name }, ...out };
      }
      return { tabId: id, ok: false, why: 'unknown action ' + action };
    }
    case 'eval': {
      // Isolated by default: a separate JavaScript world over the same DOM, so an
      // expression can measure and verify without touching the page's own globals or its
      // functions. The main world runs with the page's authority and needs a yes.
      const id = cmd.tabId || (await lastUsedTab());
      const world = cmd.world === 'main' ? 'main' : 'isolated';
      if (world === 'main' && cmd.confirm !== true) {
        return { tabId: id, refused: 'eval', why: 'the main world runs with the page\'s own authority — cookies, fetch, storage', fix: 'call again with confirm: true, or use the isolated world' };
      }
      // nothing may be sent twice, so a dead attachment cannot be discovered by the expression
      // failing: the session is proved live with one side-effect-free command beforehand
      if (!(await ensureAttached(id))) {
        return { tabId: id, ok: false, why: 'the tab could not be attached' };
      }
      // the expression runs with the page's authority, so a second run would repeat its writes
      // and its fetch calls against whatever the first run already changed
      const out = await withDebugger(id, async (target) => {
        let contextId;
        if (world === 'isolated') {
          const tree = await cdp(target, 'Page.getFrameTree');
          const frameId = (tree && tree.frameTree && tree.frameTree.frame && tree.frameTree.frame.id) || null;
          const made = await cdp(target, 'Page.createIsolatedWorld', { frameId, worldName: 'pi-eval-' + Date.now(), grantUniveralAccess: false });
          contextId = made.executionContextId;
        }
        const r = await cdp(target, 'Runtime.evaluate', {
          expression: String(cmd.code || 'undefined'),
          contextId,
          returnByValue: true,
          awaitPromise: cmd.await !== false,
          timeout: Math.max(100, Math.min(cmd.timeoutMs || 5000, 30000)),
          userGesture: false,
        }, Math.max(2000, (cmd.timeoutMs || 5000) + 6000));
        if (r.exceptionDetails) {
          const d = r.exceptionDetails;
          return { ok: false, world, error: (d.exception && (d.exception.description || d.exception.value)) || d.text || 'exception',
                   line: d.lineNumber, column: d.columnNumber };
        }
        const v = r.result || {};
        let value = v.value;
        if (v.type === 'object' && value === undefined && v.description) value = v.description;
        if (typeof value === 'string' && value.length > (cmd.limit || 20000)) value = value.slice(0, cmd.limit || 20000);
        return { ok: true, world, type: v.type || typeof value, value };
      }, { retry: false }).catch((e) => {
        const msg = String(e.message || e);
        // nothing retries the expression now, so a message carrying the deadline wording is
        // either the deadline itself or a session that died under it
        if (/did not answer Runtime\.evaluate|Detached while handling/i.test(msg)) {
          return { ok: false, world, timedOut: true,
                   why: 'the expression did not finish within ' + (cmd.timeoutMs || 5000) + ' ms, and was terminated' };
        }
        return { ok: false, world, error: msg };
      });
      lastUsed.set(id, Date.now());
      return { tabId: id, ...out };
    }
    case 'readSelection': {
      // Canvas apps paint their content, so the DOM holds nothing to extract. Their own
      // Copy command does know the data: ask the app to copy, then read the clipboard.
      const id = cmd.tabId || (await lastUsedTab());
      const tab = await chrome.tabs.get(id).catch(() => null);
      const url = (tab && tab.url) || '';
      const app = cmd.app || (/spreadsheets/.test(url) ? 'sheets' : /\/document\//.test(url) ? 'docs' : 'other');

      // Sheets: put the range in the name box so the selection is explicit
      if (app === 'sheets' && cmd.range) {
        const range = String(cmd.range).trim();
        // only a plain A1 or A1:C20 reference: anything else typed into the name box can
        // become a named range, which writes into the owner's sheet
        if (!/^[A-Za-z]{1,3}[0-9]+(:[A-Za-z]{1,3}[0-9]+)?$/.test(range)) {
          return { tabId: id, ok: false, app, refused: 'range', why: 'a range looks like A1 or A1:C20' };
        }
        const readBox = () => run(id, () => {
          const b = document.querySelector('#t-name-box') || document.querySelector('.name-box');
          if (!b) return null;
          return b.value !== undefined ? String(b.value) : String(b.textContent || '');
        }).catch(() => null);
        const boxed = await run(id, () => {
          const box = document.querySelector('#t-name-box') || document.querySelector('.name-box');
          if (!box) return false;
          box.focus();
          // the name box is an <input>: a DOM range selects nothing in it, so typed text was
          // appended to the previous contents and Enter created a named range (2026-12-09)
          if (typeof box.select === 'function') box.select();
          else if (typeof box.setSelectionRange === 'function') box.setSelectionRange(0, (box.value || '').length);
          return true;
        }).catch(() => false);
        if (!boxed) return { tabId: id, ok: false, app, why: 'the name box could not be focused' };
        // one insertion replaces the selection; typing key by key would race with the selection
        await withDebugger(id, (target) => cdp(target, 'Input.insertText', { text: range })).catch(() => undefined);
        const typed = String((await readBox()) || '').trim();
        if (typed !== range) {
          return { tabId: id, ok: false, app, refused: 'range',
                   why: 'the name box holds something else after typing, so Enter would create a named range',
                   nameBox: typed.slice(0, 40) };
        }
        await trustedKeys(id, '', true).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 400));
        const selected = String((await readBox()) || '').trim();
        if (selected !== range && !selected.startsWith(range)) {
          return { tabId: id, ok: false, app, refused: 'range',
                   why: 'the name box did not take the range', nameBox: selected.slice(0, 40) };
        }
      }
      if (app === 'docs' && cmd.selectAll !== false) {
        // select the document body so Copy takes all of it
        await withDebugger(id, async (target) => {
          await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65 });
          await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 4, windowsVirtualKeyCode: 65 });
        }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 250));
      }

      // the app's own Edit > Copy, by exact label: "Copy as Markdown" also matches a prefix
      const findItems = () => withDebugger(id, (target) => axMatches(target, { role: 'menuitem', limit: 40 })).catch(() => []);
      const copyItem = async () => {
        const items = await findItems();
        // a menu entry without geometry cannot be clicked; taking it would leave the
        // clipboard untouched and the previous contents would be returned as page data
        return (Array.isArray(items) ? items : [])
          .find((m) => /^Copy\b/i.test(m.name) && !/markdown/i.test(m.name) && m.box && m.box.width && m.box.height) || null;
      };
      const readClipboard = async () => {
        const got = await withDebugger(id, async (target) => cdp(target, 'Runtime.evaluate', {
          expression: 'navigator.clipboard.readText()', awaitPromise: true, returnByValue: true,
        })).catch((e) => ({ err: String(e.message || e) }));
        if (got && got.err) return { error: got.err };
        return { text: got && got.result ? got.result.value : null };
      };
      const before = await readClipboard();
      // the app fires a copy event when its Copy runs; that is proof a copy happened even
      // when the copied text equals what was already on the clipboard (same range twice)
      await run(id, () => { window.__piCopied = false; document.addEventListener('copy', () => { window.__piCopied = true; }, { capture: true, once: true }); return true; }).catch(() => undefined);
      const clickByName = async (want) => {
        const items = await findItems();
        const pick = (Array.isArray(items) ? items : []).find((m) => new RegExp('^' + want + '\\b').test(m.name));
        if (!pick || !pick.box) return false;
        await trustedClick(id, pick.box).catch(() => undefined);
        return true;
      };

      // start from a closed menu: a menu left open from an earlier attempt would make the
      // Edit click close it instead of open it
      await withDebugger(id, async (target) => {
        await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 150));

      let copy = null;
      for (let attempt = 0; attempt < 3 && !copy; attempt++) {
        await clickByName('Edit');
        for (let i = 0; i < 8 && !copy; i++) {
          await new Promise((r) => setTimeout(r, 180));
          copy = await copyItem();
        }
      }
      if (!copy) return { tabId: id, ok: false, app, why: 'the Edit menu did not offer a clickable Copy' };
      await trustedClick(id, copy.box).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 450));

      // read it back through the page; a couple of tries, because the copy is asynchronous
      let text = null, error = null;
      for (let i = 0; i < 4 && text === null; i++) {
        const got = await readClipboard();
        if (got.error) error = got.error;
        else if (typeof got.text === 'string') text = got.text;
        if (text === null) await new Promise((r) => setTimeout(r, 250));
      }
      lastUsed.set(id, Date.now());
      if (text === null) return { tabId: id, ok: false, app, copied: copy, why: 'the clipboard could not be read', error };
      // if the clipboard is exactly what it was before the copy, nothing was copied, and
      // returning it would present the owner's earlier contents as this page's data
      if (before && !before.error && typeof before.text === 'string' && before.text === text) {
        const copied = await run(id, () => !!window.__piCopied).catch(() => false);
        if (!copied) {
          return { tabId: id, ok: false, app, copied: copy, why: 'the app did not copy anything: Copy may be disabled with no selection',
                   clipboardUnchanged: true, chars: text.length };
        }
      }
      return { tabId: id, ok: true, app, copied: copy, chars: text.length, text: text.slice(0, cmd.limit || 20000) };
    }
    case 'dialogs': {
      if (cmd.clear) { dialogLog.length = 0; return { cleared: true, dialogs: [] }; }
      return { dialogs: dialogLog.slice(-20), note: 'beforeunload is accepted, everything else dismissed' };
    }
    case 'metrics': {
      const id = cmd.tabId || (await lastUsedTab());
      const out = await withDebugger(id, async (target) => {
        await cdp(target, 'Performance.enable').catch(() => undefined);
        const m = await cdp(target, 'Performance.getMetrics');
        const map = Object.fromEntries((m.metrics || []).map((x) => [x.name, x.value]));
        const keep = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration',
                      'LayoutCount', 'RecalcStyleCount', 'JSHeapUsedSize', 'Nodes', 'Documents', 'Frames'];
        const picked = {};
        for (const k of keep) if (map[k] !== undefined) picked[k] = Math.round(map[k] * 1000) / 1000;
        return picked;
      }).catch((e) => ({ why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, metrics: out };
    }
    case 'intercept': {
      const id = cmd.tabId || (await lastUsedTab());
      if (cmd.clear) {
        // every tab that was armed is disarmed, not just whichever is last used now
        const tabs = [...new Set(interceptRules.map((r) => r.tabId).filter((t) => typeof t === 'number'))];
        interceptRules = [];
        for (const t of tabs.length ? tabs : [id]) {
          await withDebugger(t, (target) => cdp(target, 'Fetch.disable'), { activate: false }).catch(() => undefined);
          await release(t, 'intercept');
        }
        return { tabId: id, intercepting: 0, cleared: true, disarmed: tabs };
      }
      if (!cmd.pattern) return { tabId: id, ok: false, why: 'give a pattern, for example "api/orders"' };
      if (String(cmd.pattern).length > 200) return { tabId: id, ok: false, why: 'pattern too long' };
      // matched as a glob: every metacharacter is escaped and only * is special, so a
      // caller-supplied expression cannot backtrack the worker into a stall
      const glob = String(cmd.pattern).split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      interceptRules.push({ pattern: new RegExp(glob, 'i'), action: cmd.action || 'fail',
        to: cmd.to, delayMs: cmd.delayMs, error: cmd.error, tabId: id });
      await withDebugger(id, async (t) => {
        await cdp(t, 'Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      }).catch(() => undefined);
      own(id, 'intercept');
      lastUsed.set(id, Date.now());
      return { tabId: id, intercepting: interceptRules.length, rule: { pattern: String(interceptRules.at(-1).pattern), action: interceptRules.at(-1).action } };
    }
    case 'audit': {
      // contrast, labels and target size, computed from the live page rather than from opinions
      const id = cmd.tabId || (await lastUsedTab());
      const out = await run(id, (spec) => {
        const parse = (c) => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return null;
          const p = m[1].split(',').map((x) => parseFloat(x)); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
        const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const bgOf = (el) => {
          let node = el;
          while (node && node !== document.documentElement) {
            const c = parse(getComputedStyle(node).backgroundColor);
            if (c && c.a > 0.95) return c;
            node = node.parentElement;
          }
          return { r: 255, g: 255, b: 255, a: 1 };
        };
        const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]; return (hi + 0.05) / (lo + 0.05); };
        const describe = (el) => { const t = el.tagName.toLowerCase(); const i = el.id ? '#' + el.id : '';
          const txt = (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 40); return { path: t + i, text: txt }; };
        const lowContrast = [], unlabelled = [], smallTargets = [], missingAlt = [];
        const seen = new Set();
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
          const own = [...el.childNodes].filter((x) => x.nodeType === 3).map((x) => x.textContent).join(' ').trim();
          if (own.length > 1) {
            const fg = parse(cs.color); const size = parseFloat(cs.fontSize); const bold = parseInt(cs.fontWeight, 10) >= 700;
            if (fg) {
              const bg = bgOf(el); const r = ratio(fg, bg);
              const large = size >= 24 || (size >= 18.66 && bold);
              const need = large ? 3 : 4.5;
              if (r < need) { const k = 'c' + own.slice(0, 20); if (!seen.has(k)) { seen.add(k);
                lowContrast.push({ ...describe(el), ratio: Math.round(r * 100) / 100, need, size, colour: cs.color, background: `rgb(${bg.r},${bg.g},${bg.b})` }); } }
            }
          }
          if (/^(input|select|textarea)$/i.test(el.tagName) && !/^(hidden|submit|button|image|reset)$/i.test(el.type || '')) {
            const labelled = el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.title
              || (el.id && document.querySelector('label[for="' + el.id + '"]'))
              || el.closest('label') || el.placeholder;
            if (!labelled) unlabelled.push(describe(el));
          }
          if (/^(a|button|input|select)$/i.test(el.tagName) || el.getAttribute('role') === 'button') {
            const r = el.getBoundingClientRect();
            if (r.width && r.height && (r.width < 24 || r.height < 24)) smallTargets.push({ ...describe(el), w: Math.round(r.width), h: Math.round(r.height) });
          }
          if (el.tagName === 'IMG' && !el.getAttribute('alt')) missingAlt.push(describe(el));
        }
        return { lowContrast: lowContrast.slice(0, spec.limit || 10), unlabelled: unlabelled.slice(0, spec.limit || 10),
                 smallTargets: smallTargets.slice(0, spec.limit || 10), missingAlt: missingAlt.slice(0, spec.limit || 10),
                 counts: { lowContrast: lowContrast.length, unlabelled: unlabelled.length, smallTargets: smallTargets.length, missingAlt: missingAlt.length } };
      }, [cmd]).catch((e) => ({ why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      // an audit that never ran is not a clean audit
      if (!out || (out.why && out.counts === undefined)) return { tabId: id, ok: false, why: (out && out.why) || 'the page could not be read' };
      return { tabId: id, ...out };
    }
    case 'har': {
      // a standard archive of what the page fetched, with bodies when they are still held
      const id = cmd.tabId || (await lastUsedTab());
      await restoreWatch();
      if (!watched) return { ok: false, why: 'watch the page first: a HAR needs something to have happened' };
      const entries = [];
      const byId = new Map();
      for (const r of watched.requests) {
        if (r.type === 'request') byId.set(r.id, { id: r.id, url: r.url, method: r.method, at: r.at });
        if (r.type === 'response') {
          const base = byId.get(r.id) || { id: r.id, url: r.url, method: 'GET', at: r.at };
          entries.push({ ...base, status: r.status, mime: r.mime });
        }
        if (r.type === 'failed') {
          const base = byId.get(r.id) || { id: r.id, url: '', method: 'GET', at: r.at };
          entries.push({ ...base, status: 0, error: r.error });
        }
      }
      const bodies = cmd.bodies !== false;
      for (const e of entries.slice(-(cmd.limit || 100))) {
        if (!bodies) break;
        try {
          const b = await withDebugger(id, (t) => cdp(t, 'Network.getResponseBody', { requestId: e.id }, 4000));
          if (b && b.body) e.body = b.base64Encoded ? '(base64) ' + b.body.slice(0, 2000) : b.body.slice(0, 20000);
        } catch { /* the body is gone once the page has moved on */ }
      }
      const har = { log: { version: '1.2', creator: { name: 'pi-bridge', version: '0.1.0' },
        pages: [], entries: entries.map((e) => ({ startedDateTime: new Date(e.at).toISOString(),
          request: { method: e.method, url: e.url, httpVersion: '', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: -1 },
          response: { status: e.status || 0, statusText: e.error || '', httpVersion: '', headers: [], cookies: [],
            content: { size: (e.body || '').length, mimeType: e.mime || '', text: e.body },
            redirectURL: '', headersSize: -1, bodySize: (e.body || '').length },
          cache: {}, timings: { send: 0, wait: 0, receive: 0 }, time: 0 })) } };
      return { tabId: id, entries: har.log.entries.length, har };
    }
    case 'css': {
      // a rule injected into the running page, exactly as a devtools edit would be, so a
      // fix can be tested without a rebuild — and removed the moment it stops being useful
      const id = cmd.tabId || (await lastUsedTab());
      const out = await run(id, (spec) => {
        const TAG = 'style[data-pi-css]';
        if (spec.clear) {
          const n = document.querySelectorAll(TAG).length;
          document.querySelectorAll(TAG).forEach((x) => x.remove());
          return { cleared: n };
        }
        if (!spec.props || !Object.keys(spec.props).length) {
          const rules = [...document.querySelectorAll(TAG)].map((x) => x.textContent).join('\n').trim();
          return { present: !!rules, rules: rules.slice(0, 4000) };
        }
        // a value that can fetch or execute is not a style: url(), @import, expression()
        for (const value of Object.values(spec.props)) {
          if (/url\s*\(|@import|expression\s*\(|javascript:|behavior\s*:|-moz-binding/i.test(String(value))) {
            return { refused: 'value', value: String(value).slice(0, 60), why: 'that value can fetch or execute, not just style' };
          }
        }
        let el = document.querySelector(TAG);
        if (!el) { el = document.createElement('style'); el.setAttribute('data-pi-css', '1'); document.head.appendChild(el); }
        const decl = Object.keys(spec.props).map((k) => k + ': ' + spec.props[k] + ' !important;').join(' ');
        let rule = spec.selector + ' { ' + decl + ' }';
        if (spec.maxWidth) rule = '@media (max-width: ' + spec.maxWidth + 'px) { ' + rule + ' }';
        el.textContent += '\n' + rule;
        // report what the browser actually applied, not what was asked for
        const applied = {};
        const target = document.querySelector(spec.selector);
        if (target) {
          const cs = getComputedStyle(target);
          for (const k of Object.keys(spec.props)) applied[k] = cs.getPropertyValue(k);
        }
        return { applied: rule.trim(), values: applied };
      }, [cmd]).catch((e) => ({ why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, ...out };
    }
    case 'handoff': {
      // A sign-in needs a person at a keyboard, and Pi's window is deliberately never in
      // front. Nothing here brings it forward: the owner does that, because a raise moved
      // his screen on 2026-12-09. This waits for the sign-in to finish.
      const id = cmd.tabId || (await lastUsedTab());
      // no confirmation is needed for waiting: nothing is taken from the owner now
      void cmd.confirm;
      const win = (await chrome.tabs.get(id)).windowId;
      // nothing here raises or focuses a window any more: on macOS that moved the owner's
      // screen three times on 2026-12-09. A handoff waits; the owner brings the window
      // forward himself when he chooses to sign in.
      const until = Date.now() + Math.min(cmd.timeoutMs || 120000, 600000);
      let done = false;
      let state = null;
      let startedInSignIn = null;
      while (Date.now() < until) {
        state = await run(id, () => ({ url: location.href, title: document.title,
                                       text: (document.body ? document.body.innerText : '').slice(0, 4000) })).catch(() => null);
        // a page that cannot be read is evidence of nothing: closed, crashed, or an error
        const read = !!(state && state.url);
        if (startedInSignIn === null && read) startedInSignIn = /log[ -]?in|sign[ -]?in|password/i.test(state.url + ' ' + state.title);
        const gone = cmd.until === 'leave' ? (read && !/log[ -]?in|sign[ -]?in|password/i.test(state.url + ' ' + state.title))
          : cmd.untilText ? !!(state && state.text.includes(cmd.untilText))
          : cmd.untilSelector ? await run(id, (sel) => document.querySelectorAll(sel).length > 0, [cmd.untilSelector]).catch(() => false)
          : false;
        if (gone) { done = true; break; }
        await new Promise((r) => setTimeout(r, 400));
      }
      return { tabId: id, done, url: state && state.url, title: state && state.title,
               note: done ? (startedInSignIn === false ? 'the page was not in a sign-in to begin with' : 'the page left its sign-in state')
                 : state && state.url ? 'the deadline passed while still in sign-in'
                 : 'the page could not be read: closed, crashed, or not a readable document',
               windowInFront: false, note2: 'the window is put back behind whatever had the screen' };
    }
    case 'history': {
      // a fresh navigation destroys state a filled form still holds; the tab's own history does not
      const id = cmd.tabId || (await lastUsedTab());
      const direction = cmd.direction === 'forward' ? 'forward' : 'back';
      const steps = Math.max(1, Math.min(10, cmd.steps || 1));
      // navigating is a state change: a retry would move through history twice
      const out = await withDebugger(id, async (target) => {
        const h = await cdp(target, 'Page.getNavigationHistory');
        const entries = h.entries || [];
        const index = direction === 'back' ? h.currentIndex - steps : h.currentIndex + steps;
        if (index < 0 || index >= entries.length) {
          return { ok: false, why: 'no such history entry', index: h.currentIndex, total: entries.length };
        }
        await cdp(target, 'Page.navigateToHistoryEntry', { entryId: entries[index].id });
        return { ok: true, movedTo: entries[index].url, index, total: entries.length };
      }, { retry: false }).catch((e) => ({ ok: false, why: String(e.message || e) }));
      const until = Date.now() + 8000;
      while (Date.now() < until) {
        const t = await chrome.tabs.get(id).catch(() => null);
        if (!t || t.status === 'complete') break;
        await new Promise((r) => setTimeout(r, 60));
      }
      lastUsed.set(id, Date.now());
      return { tabId: id, direction, ...out, url: (await chrome.tabs.get(id).catch(() => ({}))).url };
    }
    case 'sweep': {
      // a layout that breaks only at one width is exactly what a still cannot show and a
      // person reliably misses; scrollWidth against clientWidth finds it mechanically
      const id = cmd.tabId || (await lastUsedTab());
      const widths = (cmd.widths && cmd.widths.length ? cmd.widths : [360, 768, 1280]).slice(0, 5);
      const results = [];
      try {
      for (const width of widths) {
        await withDebugger(id, async (target) => {
          await cdp(target, 'Emulation.setDeviceMetricsOverride',
            { width, height: cmd.height || 900, deviceScaleFactor: 1, mobile: !!cmd.mobile });
        }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, cmd.settle || 250));
        const found = await run(id, (spec) => {
          const vw = window.innerWidth;
          const describe = (el) => {
            const tag = el.tagName.toLowerCase();
            const id = el.id ? '#' + el.id : '';
            const cls = el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
            const text = (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40);
            return { path: tag + id + cls, text };
          };
          const over = [];
          const seen = new Set();
          for (const el of document.querySelectorAll('body *')) {
            const cs = getComputedStyle(el);
            if (cs.position === 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            const sideways = Math.round(Math.max(0, r.right - vw, r.width - el.clientWidth));
            if (sideways <= 1) continue;
            const key = el.tagName + '|' + Math.round(r.width) + '|' + Math.round(sideways);
            if (seen.has(key)) continue;
            seen.add(key);
            over.push({ ...describe(el), width: Math.round(r.width), right: Math.round(r.right), overflowsBy: sideways });
          }
          over.sort((a, b) => b.overflowsBy - a.overflowsBy);
          const doc = document.scrollingElement || document.documentElement;
          return { viewport: vw, scrollWidth: doc.scrollWidth, horizontalScroll: doc.scrollWidth > vw + 1,
                   overflowing: over.slice(0, spec.limit || 8), total: over.length };
        }, [cmd]).catch((e) => ({ why: String(e.message || e) }));
        results.push({ width, ...found });
        if (cmd.images) {
          // the tab's own screenshot: captureVisibleTab returns whatever is in front
          const shot = await withDebugger(id, async (target) => {
            const s = await cdp(target, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 });
            return 'data:image/jpeg;base64,' + s.data;
          }).catch(() => undefined);
          if (shot) results[results.length - 1].image = shot;
        }
      }
      } finally {
        // a page left at 360 px because one width threw would be a silent trap for the next call
        await withDebugger(id, async (target) => { await cdp(target, 'Emulation.clearDeviceMetricsOverride'); }).catch(() => undefined);
      }
      lastUsed.set(id, Date.now());
      // a sweep where every width errored must not read as a clean sweep
      if (results.length && results.every((r) => r.why && r.overflowing === undefined)) {
        return { tabId: id, ok: false, why: 'no width could be measured', results };
      }
      const images = results.filter((r) => r.image).map((r) => r.image);
      for (const r of results) delete r.image;
      const content = [{ type: 'text', text: JSON.stringify({ tabId: id, widths: results.map((r) => ({ width: r.width,
        horizontalScroll: r.horizontalScroll, scrollWidth: r.scrollWidth, total: r.total })), results }) }];
      for (const dataUrl of images.slice(0, 3)) content.push({ type: 'image', data: String(dataUrl).split(',')[1], mimeType: 'image/jpeg' });
      return { content, raw: true, tabId: id };
    }
    case 'annotate': {
      // boxes drawn in the page itself, then removed: a picture that says which element
      const id = cmd.tabId || (await lastUsedTab());
      const drawn = await run(id, (spec) => {
        document.querySelectorAll('[data-pi-annotation]').forEach((n) => n.remove());
        const nodes = [...document.querySelectorAll(spec.selector)].slice(0, spec.limit || 6);
        nodes.forEach((el, i) => {
          const r = el.getBoundingClientRect();
          const box = document.createElement('div');
          box.setAttribute('data-pi-annotation', '1');
          Object.assign(box.style, { position: 'absolute', left: (r.left + window.scrollX) + 'px', top: (r.top + window.scrollY) + 'px',
            width: r.width + 'px', height: r.height + 'px', border: '2px solid #e2582c', borderRadius: '4px',
            pointerEvents: 'none', zIndex: 2147483647, boxShadow: '0 0 0 1px rgba(255,255,255,.7) inset' });
          const tag = document.createElement('div');
          tag.textContent = (spec.label || '') + (nodes.length > 1 ? ' ' + (i + 1) : '');
          // inside the box, always: a label outside it covers a neighbour, and whether the
          // space above is free is not knowable from the box alone
          // bottom-left inside the box: content flows from the top-left, so that corner is
          // the one least likely to be covering something that matters
          Object.assign(tag.style, { position: 'absolute', left: '0', bottom: '0', background: '#e2582c', color: '#fff',
            font: '11px/16px -apple-system, sans-serif', padding: '0 4px', borderRadius: '0 3px 0 0', whiteSpace: 'nowrap' });
          box.appendChild(tag);
          document.body.appendChild(box);
        });
        return nodes.length;
      }, [cmd]).catch(() => 0);
      // the tab's own screenshot, so an annotation cannot land on whatever is in front
      let dataUrl;
      try {
        dataUrl = await withDebugger(id, async (target) => {
          const shot = await cdp(target, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 });
          return 'data:image/jpeg;base64,' + shot.data;
        });
      } finally {
        // the boxes must go even when the capture fails, or the page keeps them for good
        await run(id, () => { document.querySelectorAll('[data-pi-annotation]').forEach((n) => n.remove()); return 0; }).catch(() => 0);
      }
      lastUsed.set(id, Date.now());
      return { dataUrl, drawn };
    }
    case 'status': {
      // refusals and cancelled downloads are part of the bridge's health, not noise
      // the reasons outlive the worker that recorded them, so an interrupted entry still
      // names what it was
      await loadBlocked();
      const recentDownloads = (await chrome.downloads.search({ limit: 5, orderBy: ['-startTime'] }).catch(() => []))
        .map((d) => ({ id: d.id, state: d.state, tabId: d.tabId, file: (d.filename || '').split('/').pop().slice(0, 40),
                       url: String(d.url || '').slice(0, 150), error: d.error || '', totalBytes: d.totalBytes || 0 }));
      const kept = (await chrome.storage.session.get(WATCH_STORE).catch(() => ({})))[WATCH_STORE];
      const guards = { blockedDownloads: blockedDownloads.slice(-8), downloadEvents: downloadEvents.slice(-6), recentDownloads,
        watchMirror: kept ? { tabId: kept.tabId, requests: (kept.requests || []).length, console: (kept.console || []).length } : null,
        recording: recording ? { tabId: recording.tabId, frames: recording.frames } : null,
        lostRecording: lostRecording ? { tabId: lostRecording.tabId, frames: lostRecording.frames } : null,
        owners: [...owners.entries()].map(([t, set]) => t + ':' + [...set].join('+')) };
      const piWindows = await windowsWithPiGroup();
      const all = await chrome.windows.getAll();
      return { version: chrome.runtime.getManifest().version, build: BUILD.build || BUILD.commit || 'unknown', window: agentWindow,
               piWindows: piWindows.length, windows: all.length,
               tabs: [...opened].length, idleReuseMs: IDLE_MS, port: PORT, ...guards };
    }
    case 'inventory': {
      // read-only: every window and its tabs, so nobody needs a second extension to look
      const wins = await chrome.windows.getAll({ populate: true });
      const mine = new Set(opened);
      return {
        windows: wins.map((w) => ({
          id: w.id, focused: w.focused, tabs: (w.tabs || []).length,
          urls: (w.tabs || []).map((t) => String(t.url || '').slice(0, 120)),
          list: (w.tabs || []).map((t) => ({
            id: t.id, mine: mine.has(t.id), group: t.groupId,
            active: t.active, title: (t.title || '').slice(0, 70), url: (t.url || '').slice(0, 90),
          })),
        })),
      };
    }
    case 'closedSessions': {
      const recent = await chrome.sessions.getRecentlyClosed({ maxResults: 25 });
      return { recent: recent.map((s) => ({
        id: s.tab ? 'tab:' + s.tab.sessionId : 'win:' + s.window.sessionId,
        kind: s.tab ? 'tab' : 'window',
        title: s.tab ? s.tab.title : (s.window.tabs || []).map(t => t.title).slice(0, 3).join(' | '),
        tabs: s.tab ? 1 : (s.window.tabs || []).length,
        when: s.lastModified,
      })) };
    }
    case 'restoreSession': {
      const sessionId = String(cmd.id || '').replace(/^(tab|win):/, '');
      await chrome.sessions.restore(sessionId);
      return { restored: cmd.id };
    }
    case 'bookmarks': {
      const q = cmd.q || '';
      const found = q ? await chrome.bookmarks.search(q) : (await chrome.bookmarks.getTree()).flatMap(function walk(n) {
        const out = [n]; for (const c of n.children || []) out.push(...walk(c)); return out;
      });
      return { query: q, count: found.length, items: found.slice(0, cmd.limit || 40).map((b) => ({
        id: b.id, title: b.title, url: b.url || '', folder: !b.url, parent: b.parentId || '' })) };
    }
    case 'savedGroups': {
      // a saved group is a folder bookmark; match the exact title, never a prefix
      const wanted = (cmd.title || GROUP_TITLE).toLowerCase();
      const mode = cmd.match || 'exact';
      const tree = await chrome.bookmarks.getTree();
      const found = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          const isFolder = !child.url;
          const name = (child.title || '').trim().toLowerCase();
          const hit = mode === 'prefix' ? name.startsWith(wanted) : name === wanted;
          if (isFolder && hit) {
            found.push({ id: child.id, title: child.title, tabs: (child.children || []).length,
                         urls: (child.children || []).slice(0, 3).map(c => c.url || '') });
          }
          walk(child);
        }
      };
      walk(tree[0]);
      return { title: cmd.title || GROUP_TITLE, found };
    }
    case 'deleteSavedGroups': {
      const removed = [], failed = [];
      for (const id of cmd.ids || []) {
        await chrome.bookmarks.removeTree(id).then(() => removed.push(id)).catch(() => failed.push(id));
      }
      // a deletion that threw is not a deletion that happened
      if (failed.length) return { ok: failed.length === removed.length ? false : undefined, removed, failed,
        why: failed.length + ' bookmark(s) could not be removed' };
      return { removed, failed };
    }
    case 'closeWindow': {
      const w = await chrome.windows.get(cmd.windowId, { populate: true }).catch(() => null);
      if (!w) return { ok: false, why: 'no such window' };
      const actual = (w.tabs || []).map((t) => t.url || t.pendingUrl || '');
      const expect = (cmd.expectUrls || []).slice().sort();
      const have = actual.slice().sort();
      if (!expect.length || expect.length !== have.length || expect.some((u, i) => u !== have[i])) {
        return { ok: false, why: 'the window does not hold exactly the urls given', actual };
      }
      const ids = (w.tabs || []).map((t) => t.id);
      await chrome.tabs.ungroup(ids).catch(() => undefined);
      let gone = 0;
      for (const id of ids) {
        const ok = await chrome.tabs.remove(id).then(() => true).catch(() => false);
        if (ok) { unmarkOpened(id); gone++; }
      }
      const left = await chrome.tabs.query({ windowId: w.id }).catch(() => []);
      const groupsLeft = (await chrome.tabGroups.query({ windowId: w.id }).catch(() => [])).length;
      if (!left.length && !groupsLeft) await chrome.windows.remove(w.id).catch(() => undefined);
      return { ok: true, closed: { window: w.id, tabs: gone, refused: ids.length - gone } };
    }
    case 'closeStray': {
      // A reload forgets which tabs it opened, but not which group they sit in: Chrome
      // keeps the group. A window is closed only when every tab in it is in a "Pi" group,
      // so a window holding anything of the owner's is never touched.
      const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
      const groupIds = new Set(groups.map((g) => g.id));
      const windows = await chrome.windows.getAll({ populate: true });
      const closed = [];
      for (const w of windows) {
        if (w.id === agentWindow) continue;
        const tabs = w.tabs || [];
        if (!tabs.length || !groupIds.size) continue;
        // both proofs, as the description promises: the tab is ours and it sits in a Pi
        // group. Either alone can be true of a window the owner is using
        const allOurs = tabs.every((t) => opened.has(t.id) && groupIds.has(t.groupId));
        if (!allOurs) continue;
        const ids = tabs.map((t) => t.id);
        // ungroup before closing, or Chrome saves the group as a chip in the bookmarks bar
        await chrome.tabs.ungroup(ids).catch(() => undefined);
        let gone = 0;
        for (const tid of ids) {
          const ok = await chrome.tabs.remove(tid).then(() => true).catch(() => false);
          if (ok) { unmarkOpened(tid); gone++; }
        }
        const left = await chrome.tabs.query({ windowId: w.id }).catch(() => []);
        const groupsLeft = (await chrome.tabGroups.query({ windowId: w.id }).catch(() => [])).length;
        if (!left.length && !groupsLeft) await chrome.windows.remove(w.id).catch(() => undefined);
        closed.push({ window: w.id, tabs: gone, refused: ids.length - gone });
      }
      return { closed, closedCount: closed.length, windowsLeft: (await windowsWithPiGroup()).length,
               note: 'only windows whose every tab was in a Pi group were closed' };
    }
    case 'reset': {
      const closed = await sweep(undefined);
      if (agentWindow !== undefined) {
        const ids = [...opened];
        if (ids.length) { await chrome.tabs.ungroup(ids).catch(() => undefined); await new Promise((r) => setTimeout(r, 200)); }
        for (const id of ids) {
          const ok = await chrome.tabs.remove(id).then(() => true).catch(() => false);
          if (ok) unmarkOpened(id);
        }
        // the keeper tab closeAll left behind is ours too, and it sits in this window on
        // purpose: counted as a tab of someone else's, it keeps its window alive forever
        if (typeof keeperTabId === 'number') {
          await chrome.tabs.remove(keeperTabId).then(() => { keeperTabId = undefined; }).catch(() => undefined);
        }
        const left = await chrome.tabs.query({ windowId: agentWindow }).catch(() => []);
        // only remove the window once it holds no tab of anyone's, and no group survives in it
        const groupsLeft = (await chrome.tabGroups.query({ windowId: agentWindow }).catch(() => [])).length;
        if (!left.length && !groupsLeft) {
          await chrome.windows.remove(agentWindow).catch(() => undefined);
          agentWindow = undefined; keeperTabId = undefined;
        }
      }
      // the sweep is decided from the record, so it runs before the record is cleared
      let swept = 0;
      const all = await chrome.windows.getAll({ populate: true }).catch(() => []);
      for (const w of all) {
        const tabs = w.tabs || [];
        // a blank window may be one the owner just opened, so only our own tabs count
        const ours = tabs.length > 0 && tabs.every((t) => opened.has(t.id));
        if (ours && !w.focused) { await chrome.windows.remove(w.id).catch(() => undefined); swept++; }
      }
      opened.clear(); agentWindow = undefined; keeperTabId = undefined;
      await chrome.storage.session.remove(STORE).catch(() => undefined);
      return { strayWindowsClosed: closed, blankWindowsSwept: swept, windowsLeft: (await windowsWithPiGroup()).length };
    }
    case 'extract': {
      const id = cmd.tabId || (await lastUsedTab());
      const rows = await run(id, (spec) => {
        const nodes = (() => {
          const out = []; const roots = [document]; const seen = new Set();
          while (roots.length) {
            const root = roots.pop();
            if (!root || seen.has(root)) continue;
            seen.add(root);
            root.querySelectorAll(spec.container).forEach((n) => out.push(n));
            root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) roots.push(el.shadowRoot); });
          }
          return out;
        })();
        return nodes.slice(0, spec.limit || 60).map((el) => {
          const row = {};
          for (const [key, sel] of Object.entries(spec.fields || {})) {
            if (sel.startsWith('@')) { row[key] = (el.getAttribute(sel.slice(1)) || '').trim(); continue; }
            const found = el.querySelector(sel);
            row[key] = found ? (found.innerText || found.textContent || '').replace(/\s+/g, ' ').trim() : '';
          }
          return row;
        });
      }, [cmd]);
      lastUsed.set(id, Date.now());
      const flat = cleanText((rows || []).map((r) => Object.values(r).join(' | ')).join('\n'));
      const out = { tabId: id, count: (rows || []).length, rows: rows || [] };
      const warns = scanPageText(flat);
      if (warns.length) out.warnings = warns;
      return out;
    }
    case 'waitFor': {
      const id = cmd.tabId || (await lastUsedTab());
      const until = Date.now() + (cmd.timeout || 10000);
      while (Date.now() < until) {
        const found = await run(id, (spec) => {
          if (spec.selector) return document.querySelectorAll(spec.selector).length > 0;
          if (spec.text) return (document.body.innerText || '').includes(spec.text);
          return true;
        }, [cmd]).catch(() => false);
        if (found) return { tabId: id, found: true, ms: (cmd.timeout || 10000) - (until - Date.now()) };
        await new Promise(r => setTimeout(r, 120));
      }
      return { tabId: id, found: false };
    }
    case 'json': {
      // attach first, then navigate, so the responses of this load are the ones we catch
      const win = await ensureWindow();
      const tab = await chrome.tabs.create({ url: 'about:blank', active: false, windowId: win });
      markOpened(tab.id);
      if (GROUPING) await groupIt(tab.id);
      const target = { tabId: tab.id };
      await chrome.debugger.attach(target, '1.3');
      try {
        await chrome.debugger.sendCommand(target, 'Network.enable');
        netWatch = { tabId: tab.id, ids: new Map() };
        await chrome.tabs.update(tab.id, { url: cmd.url });
        await waitReady(tab.id, 'interactive', cmd.timeout || 15000);
        await new Promise(r => setTimeout(r, cmd.settle || 1500));
        const want = cmd.include || 'json';
        const filter = cmd.filter ? new RegExp(cmd.filter, 'i') : null;
        const chosen = [...netWatch.ids.entries()]
          .filter(([, m]) => (want === 'all' ? true : m.mime.includes('json')))
          .filter(([, m]) => (filter ? filter.test(m.url) : true))
          .slice(0, cmd.maxBodies || 6);
        const bodies = [];
        for (const [requestId, meta] of chosen) {
          const r = await chrome.debugger.sendCommand(target, 'Network.getResponseBody', { requestId })
            .catch(() => undefined);
          if (!r || !r.body) continue;
          const text = r.base64Encoded ? atob(r.body) : r.body;
          if (text.length > (cmd.limit || 400000)) { bodies.push({ ...meta, skipped: text.length }); continue; }
          let parsed;
          try { parsed = JSON.parse(text); } catch { parsed = undefined; }
          bodies.push({ ...meta, json: parsed, text: parsed === undefined ? text.slice(0, cmd.textLimit || 4000) : undefined });
        }
        lastUsed.set(tab.id, Date.now());
        return { tabId: tab.id, caught: netWatch.ids.size, kept: bodies.length, bodies };
      } finally {
        netWatch = null;
        await chrome.debugger.detach(target).catch(() => undefined);
      }
    }
    case 'collect': {
      // walk pages by clicking the "next" control until it disappears
      const id = await tabFor(cmd.startUrl);
      const rows = [];
      let pages = 0;
      for (let page = 1; page <= (cmd.maxPages || 5); page++) {
        await waitReady(id, 'interactive', cmd.timeout || 15000);
        if (cmd.container) {
          const until = Date.now() + 8000;
          while (Date.now() < until) {
            const n = await run(id, (sel) => document.querySelectorAll(sel).length, [cmd.container]).catch(() => 0);
            if (n) break;
            await new Promise(r => setTimeout(r, 120));
          }
        }
        const got = await run(id, (spec) => {
          const nodes = [...document.querySelectorAll(spec.container)];
          return nodes.slice(0, spec.perPage || 80).map((el) => {
            const row = {};
            for (const [key, sel] of Object.entries(spec.fields || {})) {
              if (sel.startsWith('@')) { row[key] = (el.getAttribute(sel.slice(1)) || '').trim(); continue; }
              const f = el.querySelector(sel);
              row[key] = f ? (f.innerText || f.textContent || '').replace(/\s+/g, ' ').trim() : '';
            }
            return row;
          });
        }, [cmd]).catch(() => []);
        rows.push(...(got || []));
        pages = page;
        if (!cmd.nextSelector) break;
        const moved = await run(id, (sel) => {
          const next = document.querySelector(sel);
          if (!next || next.disabled || next.getAttribute('aria-disabled') === 'true') return false;
          next.click();
          return true;
        }, [cmd.nextSelector]).catch(() => false);
        if (!moved) break;
        // the swap usually lands in a tenth of the old fixed wait, and on a slow page it
        // has not landed at all: resolve when the content actually changes, delayMs as a ceiling
        await run(id, async (spec) => {
          // the whole list's signature: a spinner inside the first row changes one element,
          // not the set of rows, and used to release the wait too early
          const read = () => {
            const rows = [...document.querySelectorAll(spec.sel)];
            return rows.length + '|' + (rows[0] ? rows[0].innerText.slice(0, 80) : '');
          };
          const start = read();
          const until = Date.now() + (spec.ms || 900);
          while (Date.now() < until) {
            await new Promise((r) => setTimeout(r, 60));
            if (read() !== start) return true;
          }
          return false;
        }, { sel: cmd.container, ms: cmd.delayMs || 900 }).catch(() => undefined);
      }
      lastUsed.set(id, Date.now());
      return { tabId: id, pages, count: rows.length, rows: rows.slice(0, cmd.limit || 300) };
    }
    case 'readMany': {
      // several pages at once, each in its own inactive tab in Pi's window
      const win = await ensureWindow();
      const limit = cmd.limit || 20000;
      const results = await Promise.all((cmd.urls || []).map(async (url) => {
        try {
          const tab = await chrome.tabs.create({ url, active: false, windowId: win });
          markOpened(tab.id);
          if (GROUPING) await groupIt(tab.id);
          const state = await waitReady(tab.id, cmd.wait || 'interactive', cmd.timeout || 20000);
          const text = await run(tab.id, () => document.body.innerText).catch(() => '');
          lastUsed.set(tab.id, Date.now());
          return { url, tabId: tab.id, state, chars: (text || '').length, text: (text || '').slice(0, limit) };
        } catch (e) {
          return { url, error: String(e && e.message || e) };
        }
      }));
      return { results };
    }
    case 'navigate': {
      tabFor.allowLocal = cmd.allowLocal === true;
      // asking for a page we already have open costs nothing: do not reload it
      const norm = (u) => { try { const p = new URL(u); return p.origin + p.pathname.replace(/\/$/, '') + p.search; } catch { return u; } };
      if (watched && opened.has(watched.tabId)) {
        // the watcher is attached to one tab, so that tab is the one that navigates
        await chrome.tabs.update(watched.tabId, { url: cmd.url }).catch(() => undefined);
        const untilW = Date.now() + (cmd.timeout || 15000);
        let stateW = 'timeout';
        while (Date.now() < untilW) {
          const t = await chrome.tabs.get(watched.tabId).catch(() => undefined);
          if (!t) break;
          if (t.status === 'complete') { stateW = 'complete'; break; }
          await new Promise((r) => setTimeout(r, 50));
        }
        lastUsed.set(watched.tabId, Date.now());
        const charsW = await run(watched.tabId, () => (document.body ? document.body.innerText.length : 0)).catch(() => 0);
        const titleW = (await chrome.tabs.get(watched.tabId).catch(() => ({}))).title;
        return { tabId: watched.tabId, state: stateW, chars: charsW, title: titleW, watched: true };
      }
      if (cmd.reuse !== false && agentWindow !== undefined) {
        const want = norm(cmd.url);
        const same = (await chrome.tabs.query({ windowId: agentWindow }))
          .find((t) => t.id && opened.has(t.id) && norm(t.url || '') === want);
        if (same) { lastUsed.set(same.id, Date.now()); return { tabId: same.id, state: 'reused', title: same.title }; }
      }
      const id = await tabFor(cmd.url);
      const want = cmd.wait || 'interactive';
      const deadline = cmd.timeout || 15000;
      // the browser says when the tab is done; polling injected script costs a round trip
      // per attempt and cannot see a page that refuses injection at all
      const wantUrl = (() => { try { const u = new URL(cmd.url); return u.origin + u.pathname.replace(/\/$/, '') + u.search; } catch { return cmd.url; } })();
      const there = (url) => { try { const u = new URL(url); return u.origin + u.pathname.replace(/\/$/, '') + u.search === wantUrl; } catch { return false; } };
      // a redirect lands somewhere else, so "moved away from where it was" counts as arrival
      const beforeUrl = navFrom.get(id) || (await chrome.tabs.get(id).catch(() => ({}))).url || '';
      const arrived = (url) => there(url) || (!!beforeUrl && !!url && url !== beforeUrl);
      const state = await new Promise((resolve) => {
        let done = false;
        const finish = (s2) => { if (!done) { done = true; chrome.tabs.onUpdated.removeListener(onUpdate); clearTimeout(timer); resolve(s2); } };
        // a tab is "complete" for the page it is leaving too, so the address has to match
        const onUpdate = (tabId, info, tab) => {
          if (tabId !== id) return;
          if (want === 'loading' && info.status === 'loading' && arrived(info.url || (tab && tab.url))) finish('committed');
          if (info.status === 'complete' && arrived((tab && tab.url) || info.url)) finish('complete');
        };
        chrome.tabs.onUpdated.addListener(onUpdate);
        const timer = setTimeout(() => finish('timeout'), deadline);
        chrome.tabs.get(id).then((t) => { if (t && t.status === 'complete' && arrived(t.url)) finish('complete'); }).catch(() => undefined);
      });
      // text is a bonus: count it once, never wait on it
      const chars = await run(id, () => (document.body ? document.body.innerText.length : 0)).catch(() => 0);
      lastUsed.set(id, Date.now());
      const finalTab = await chrome.tabs.get(id).catch(() => ({}));
      // the address it ended on matters: a redirect lands somewhere else by design
      return { tabId: id, state, chars, title: finalTab.title, url: finalTab.url };
    }
    case 'text': {
      const id = cmd.tabId || (await lastUsedTab());
      lastUsed.set(id, Date.now());
      if (cmd.plain) {
        // the fast path: no hidden-node walk, no injection scan. For a large page where
        // the cost of the walk matters more than what it would find.
        const bare = await run(id, () => ({ text: document.body.innerText, url: location.href })).catch(() => ({ text: '', url: '' }));
        return { tabId: id, url: bare.url, text: cleanText(bare.text).slice(0, cmd.limit || 20000), scanned: false };
      }
      if (cmd.frames) {
        const parts = await runFrames(id, () => ({ url: location.href, text: document.body ? document.body.innerText : '' }));
        const merged = cleanText(parts.filter((p) => p.result && p.result.text).map((p) => `# frame ${p.frame} ${p.result.url}\n${p.result.text}`).join('\n\n'));
        // the top frame's address belongs on the result, as it does on the other branches
        const topUrl = (parts.find((x) => x.frame === 0) || parts[0] || {}).result ? (parts.find((x) => x.frame === 0) || parts[0]).result.url : '';
        const outFrames = { tabId: id, url: topUrl, frames: parts.length, text: merged.slice(0, cmd.limit || 40000), scanned: true };
        // a frame is a page: it gets the same injection scan the top document gets
        const warns = scanPageText(merged);
        if (warns.length) outFrames.warnings = warns;
        return outFrames;
      }
      const page = await run(id, () => {
        const visible = document.body ? document.body.innerText : '';
        const hidden = []; const seen = new Set(); const walked = new Set(); const roots = [document];
        while (roots.length) {
          const root = roots.pop();
          if (!root || walked.has(root)) continue;
          walked.add(root);
          root.querySelectorAll('*').forEach((el) => {
            if (el.shadowRoot) roots.push(el.shadowRoot);
            const own = [...el.childNodes].filter((x) => x.nodeType === 3)
              .map((x) => x.textContent).join(' ').replace(/\s+/g, ' ').trim();
            if (own.length < 4 || seen.has(own)) return;
            const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
            const why = cs.display === 'none' ? 'display none'
              : cs.visibility === 'hidden' ? 'visibility hidden'
              : Number(cs.opacity) < 0.05 ? 'transparent'
              : (r.width < 2 || r.height < 2) ? 'no box'
              : parseFloat(cs.fontSize) < 3 ? 'too small to read'
              : cs.color === cs.backgroundColor ? 'same colour as its background'
              : null;
            // text parked thousands of pixels off the document is read by a person never
            const doc = document.scrollingElement || document.documentElement;
            const offDoc = /^(absolute|fixed)$/.test(cs.position) &&
              (r.right < -1000 || r.bottom < -1000 || r.left > doc.scrollWidth + 1000 || r.top > doc.scrollHeight + 1000);
            const reason = why || (offDoc ? 'positioned off the page' : null);
            if (reason) { seen.add(own); hidden.push({ why: reason, text: own.slice(0, 200) }); }
          });
        }
        return { url: location.href, visible, hidden: hidden.slice(0, 12) };
      }).catch(() => ({ url: '', visible: '', hidden: [] }));
      const text = cleanText(page.visible);
      const out = { tabId: id, url: page.url, text: text.slice(0, cmd.limit || 20000) };
      if (page.hidden.length) out.hidden = page.hidden;
      const warns = scanPageText(text);
      if (warns.length) out.warnings = warns;
      return out;
    }
    case 'type': {
      const id = cmd.tabId || (await lastUsedTab());
      // no selector, or "focused": insert the text into whatever holds the caret. Canvas
      // grids and rich editors expose nothing a selector can address, and one insertion is
      // both faster and free of the per-key duplication of key events.
      if (!cmd.selector || cmd.selector === 'focused' || cmd.into === 'focused') {
        if (cmd.submit && cmd.confirm !== true) {
          return { tabId: id, refused: 'submit', why: 'this call would submit the form under the caret', fix: 'call again with confirm: true' };
        }
        // one insertion is the whole side effect, so a retry would put the same text into the
        // caret a second time
        const out = await withDebugger(id, async (target) => {
          await cdp(target, 'Input.insertText', { text: String(cmd.text || '') });
          if (cmd.submit) {
            await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
            await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
          }
          const seen = await run(id, () => {
            const el = document.activeElement;
            const v = el && (el.value !== undefined ? el.value : el.innerText || el.textContent);
            return { tag: el ? el.tagName.toLowerCase() : null, length: v ? String(v).length : 0 };
          }).catch(() => null);
          return { ok: true, trusted: true, inserted: String(cmd.text || '').length, focused: seen };
        }, { retry: false }).catch((e) => ({ ok: false, why: String(e.message || e) }));
        lastUsed.set(id, Date.now());
        return { tabId: id, ...out };
      }
      if (cmd.submit && cmd.confirm !== true) {
        return { tabId: id, refused: 'submit', why: 'this call would submit the form', fix: 'call again with confirm: true' };
      }
      if (cmd.trusted !== false && (cmd.submit || cmd.trusted)) {
        const rect = await run(id, (spec) => {
          const el = document.querySelector(spec.selector);
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, bottom: r.bottom, vh: window.innerHeight };
        }, [cmd]).catch(() => null);
        if (!rect) { lastUsed.set(id, Date.now()); return { tabId: id, ok: false, why: 'no element for ' + cmd.selector }; }
        // a hidden editor can sit at y = -9983, where the centre of its box is not a
        // place a click can reach: the click lands nowhere and the typing after it is lost
        if (rect.bottom < 0 || rect.top > rect.vh) {
          lastUsed.set(id, Date.now());
          return { tabId: id, ok: false, refused: 'offscreen', why: 'the element is outside the viewport',
                   rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom },
                   fix: 'use into:"focused" after focusing the editor, or scroll it into view first' };
        }
        // a scripted focus is not focus to a combobox: click it for real first
        const clicked = await trustedClick(id, rect).catch((e) => ({ why: String(e.message || e) }));
        await new Promise((r) => setTimeout(r, 120));
        const out = await trustedKeys(id, cmd.text || '', !!cmd.submit).catch((e) => ({ trusted: false, why: String(e.message || e) }));
        out.click = clicked;
        lastUsed.set(id, Date.now());
        return { tabId: id, ...out };
      }
      const out = await run(id, (spec) => {
        const el = document.querySelector(spec.selector);
        if (!el) return { ok: false, why: 'no element for ' + spec.selector };
        const r0 = el.getBoundingClientRect();
        if (r0.bottom < 0 || r0.top > window.innerHeight) {
          return { ok: false, refused: 'offscreen', why: 'the element is outside the viewport',
                   rect: { x: r0.x, y: r0.y, width: r0.width, height: r0.height, top: r0.top, bottom: r0.bottom },
                   fix: 'use into:"focused" after focusing the editor, or scroll it into view first' };
        }
        el.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        const text = spec.text == null ? '' : String(spec.text);
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, text); else el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (spec.submit) {
          const form = el.form;
          if (form) { if (form.requestSubmit) form.requestSubmit(); else form.submit(); return { ok: true, submitted: true }; }
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
          return { ok: true, submitted: 'enter' };
        }
        return { ok: true, value: el.value.slice(0, 80) };
      }, [cmd]).catch((e) => ({ ok: false, why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, ...out };
    }
    case 'press': {
      const id = cmd.tabId || (await lastUsedTab());
      // text with no key named is typed, not pressed. Defaulting the key to Enter here
      // pressed Enter ahead of the characters, and on Sheets that committed the name
      // box and dropped the text into the hidden cell editor
      const typing = !cmd.key && !!cmd.text;
      const key = cmd.key || (typing ? '' : 'Enter');
      if (!typing && /^(Enter|NumpadEnter| )$/.test(key) && cmd.confirm !== true) {
        // the click that put the caret there is better evidence than activeElement:
        // an inactive tab does not always report focus
        const clickedInForm = lastInForm.get(id) === true;
        const inForm = clickedInForm || await run(id, () => {
          const a = document.activeElement;
          return !!(a && (a.form || (a.closest && a.closest('form'))));
        }).catch(() => false);
        if (inForm) return { tabId: id, refused: 'submit', why: 'this key submits the form under the caret', fix: 'call again with confirm: true' };
      }
      if (cmd.trusted !== false) {
        const mods = (cmd.modifiers || []).reduce((a, m) => a | (MODIFIERS[m] || 0), 0);
        const vk = cmd.code || KEY_CODES[key] || 0;
        const base = { key, code: cmd.codeName || key, windowsVirtualKeyCode: vk,
                       nativeVirtualKeyCode: vk, modifiers: mods };
        // Enter and Tab carry a character as well as a code, or an editor that waits
        // for text sees a key with no content
        const charText = cmd.text || KEY_TEXT[key];
        // only an editing shortcut names a command, and Chrome runs the shortcut only
        // when the event carries that name
        const commands = shortcutsFor(mods, key);
        const named = commands ? { commands } : {};
        // a swallowed dispatch used to be reported as a trusted press
        // the key events are the action itself, so a retry would type or submit twice
        // Chrome allows at most three characters in a key event's text field and rejects a
        // longer one outright with "Invalid 'text' parameter", which is how typing "AB12"
        // failed. A string therefore goes out one code point per char event, split with
        // Array.from and not by UTF-16 unit, so an emoji stays one glyph instead of two
        // broken halves. One code point is still exactly one event, as before.
        const sendChars = async (target, text, extra) => {
          for (const glyph of Array.from(String(text))) {
            await cdp(target, 'Input.dispatchKeyEvent',
              { type: 'char', ...extra, text: glyph, unmodifiedText: glyph });
          }
        };
        const sent = await withDebugger(id, async (target) => {
          if (typing) {
            // the characters alone: no key is pressed before or after them
            await sendChars(target, cmd.text, { modifiers: mods });
            return;
          }
          // the character belongs to the char event alone: sending it on keyDown as well
          // inserts every keystroke twice in a rich editor, which showed up as "HHeelllloo"
          // the deliberate key+text pair (Enter with '\r', Tab with '\t') is one code point,
          // so it stays one event; a longer cmd.text is sent one code point at a time
          await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...named });
          if (charText) await sendChars(target, charText, { ...base, ...named });
          await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base, ...named });
        }, { retry: false }).then(() => null).catch((e) => String(e.message || e));
        lastUsed.set(id, Date.now());
        if (sent) return { tabId: id, ok: false, trusted: false, key: key || cmd.text, why: sent };
        return typing ? { tabId: id, trusted: true, typed: cmd.text, modifiers: mods }
                      : { tabId: id, trusted: true, key, modifiers: mods };
      }
      const out = await run(id, (spec) => {
        const el = document.activeElement || document.body;
        // typed text carries no Enter key code either
        const keyCode = spec.code ?? (spec.typing ? 0 : 13);
        for (const type of ['keydown', 'keypress', 'keyup']) {
          el.dispatchEvent(new KeyboardEvent(type, { key: spec.key, keyCode, bubbles: true, cancelable: true }));
        }
        return { ok: true, active: (el.tagName || '').toLowerCase() };
      }, [{ key: key || cmd.text, code: cmd.code, typing }]).catch((e) => ({ ok: false, why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, ...out };
    }
    case 'upload': {
      const id = cmd.tabId || (await lastUsedTab());
      const files = cmd.files || (cmd.file ? [cmd.file] : []);
      // reading back what an armed chooser did, since its reply arrives long after the arm
      if (cmd.status === true) {
        if (!pendingChooser || pendingChooser.tabId !== id) return { tabId: id, armed: false };
        return { tabId: id, armed: !pendingChooser.done && !pendingChooser.error,
                 done: pendingChooser.done || 0, error: pendingChooser.error,
                 files: pendingChooser.files, ageMs: Date.now() - pendingChooser.at };
      }
      // a chooser that only exists after a click cannot be found by selector: arm the
      // interception and let the dialog report the node to fill
      if (cmd.arm === true) {
        if (cmd.confirm !== true) return { tabId: id, refused: 'upload', files, why: 'a file would leave this machine', fix: 'call again with confirm: true' };
        // the interception is turned off again on a timer, or a dialog later in the
        // session would be swallowed with nothing to fill it
        const arm = { files, tabId: id, at: Date.now(), timer: null };
        arm.timer = setTimeout(() => {
          // only this arm may expire itself, and never by taking the screen
          if (pendingChooser !== arm) return;
          pendingChooser = null;
          withDebugger(id, (target) => cdp(target, 'Page.setInterceptFileChooserDialog', { enabled: false }), { activate: false }).catch(() => undefined);
        }, CHOOSER_MS);
        let installed = null;
        try {
          await withDebugger(id, async (target) => {
            await cdp(target, 'Page.enable').catch(() => undefined);
            await cdp(target, 'Page.setInterceptFileChooserDialog', { enabled: true });
          });
          installed = true;
        } catch (e) { installed = String(e.message || e); }
        if (installed !== true) {
          clearTimeout(arm.timer);
          return { tabId: id, armed: false, files, why: 'the interception could not be installed', detail: installed };
        }
        pendingChooser = arm;
        return { tabId: id, armed: true, files, expiresInMs: CHOOSER_MS,
                 note: 'the next click in this tab that opens a file dialog will be filled with these' };
      }
      if (!files.length) return { tabId: id, ok: false, why: 'no files given' };
      if (cmd.confirm !== true) {
        return { tabId: id, refused: 'upload', files, why: 'a file would leave this machine', fix: 'call again with confirm: true' };
      }
      // the files are handed to the input by name, and a second attempt is a second upload of
      // the same file into a page that has already started the first
      const res = await withDebugger(id, async (target) => {
        const { root } = await chrome.debugger.sendCommand(target, 'DOM.getDocument', { depth: 0 });
        const { nodeId } = await chrome.debugger.sendCommand(target, 'DOM.querySelector', { nodeId: root.nodeId, selector: cmd.selector });
        if (!nodeId) return { ok: false, why: 'no element for ' + cmd.selector };
        await chrome.debugger.sendCommand(target, 'DOM.setFileInputFiles', { nodeId, files });
        return { ok: true, files: files.length };
      }, { retry: false }).catch((e) => ({ ok: false, why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, ...res };
    }
    case 'download': {
      if (cmd.confirm !== true) {
        return { refused: 'download', url: String(cmd.url || '').slice(0, 160), why: 'this writes a file to disk', fix: 'call again with confirm: true' };
      }
      armedDownloads++;
      try {
        // chrome.downloads does the work and tells us when it finished, which the DOM never does
        const id = await chrome.downloads.download({ url: cmd.url, filename: cmd.filename || undefined, conflictAction: 'uniquify' });
        const until = Date.now() + (cmd.timeout || 60000);
        let item = null;
        while (Date.now() < until) {
          [item] = await chrome.downloads.search({ id });
          if (item && (item.state === 'complete' || item.state === 'interrupted')) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        return {
        id,
        state: item ? item.state : 'still running',
        filename: item ? item.filename : '',
        bytes: item ? (item.fileSize || item.bytesReceived || 0) : 0,
        error: item && item.error ? item.error : undefined,
        };
      } finally {
        armedDownloads = Math.max(0, armedDownloads - 1);
      }
    }
    case 'scroll': {
      const id = cmd.tabId || (await lastUsedTab());
      // modern pages scroll a container, not the document: measure and move the tallest one
      const out = await run(id, (spec) => {
        const doc = document.scrollingElement || document.documentElement;
        const all = [...document.querySelectorAll('div, main, section')]
          .map((el) => ({ el, h: el.scrollHeight - el.clientHeight }))
          .filter((x) => x.h > 200)
          .sort((a, b) => b.h - a.h);
        const target = all.length ? all[0].el : doc;
        const before = { docH: doc.scrollHeight, viewport: window.innerHeight, scroller: all.length ? 'container' : 'document',
                         y: Math.round(all.length ? target.scrollTop : window.scrollY), room: all.length ? all[0].h : doc.scrollHeight - window.innerHeight };
        const step = spec.to === 'top' ? -1e9 : (spec.to === 'by' ? (spec.amount || 800) : 1e9);
        if (all.length) target.scrollTop = spec.to === 'top' ? 0 : target.scrollTop + step;
        else window.scrollBy(0, step);
        return before;
      }, [cmd]).catch(() => null);
      await new Promise((r) => setTimeout(r, cmd.settle || 900));
      const after = await run(id, () => {
        const doc = document.scrollingElement || document.documentElement;
        const all = [...document.querySelectorAll('div, main, section')]
          .map((el) => ({ el, h: el.scrollHeight - el.clientHeight })).filter((x) => x.h > 200)
          .sort((a, b) => b.h - a.h);
        const target = all.length ? all[0].el : doc;
        return { docH: doc.scrollHeight, viewport: window.innerHeight, y: Math.round(all.length ? target.scrollTop : window.scrollY) };
      }).catch(() => ({}));
      lastUsed.set(id, Date.now());
      return { tabId: id, before: out, after, grew: (after.docH || 0) - (out?.docH || 0) };
    }
    case 'media': {
      const id = cmd.tabId || (await lastUsedTab());
      const out = await run(id, () => {
        const vids = [...document.querySelectorAll('video')];
        return vids.map((v) => ({
          paused: v.paused, muted: v.muted, volume: Math.round(v.volume * 100),
          time: Math.round(v.currentTime * 10) / 10,
          duration: Math.round(v.duration * 10) / 10,
          ready: v.readyState,
        }));
      }).catch(() => []);
      lastUsed.set(id, Date.now());
      return { tabId: id, count: (out || []).length, videos: out || [], title: (await chrome.tabs.get(id)).title };
    }
    case 'signedIn': {
      const id = cmd.tabId || (await lastUsedTab());
      const out = await run(id, () => {
        const text = (document.body ? document.body.innerText : '').slice(0, 4000).toLowerCase();
        const url = location.href.toLowerCase();
        const wall = /\/(login|signin|sign-in|auth|checkpoint)(\?|$|\/)/.test(url)
          || /sign in to (continue|your account)|log in to continue|enter your password|join now to see/.test(text)
          || document.querySelectorAll('input[type="password"]').length > 0;
        return { wall, url: location.href.slice(0, 120), chars: text.length };
      }, []).catch((e) => ({ wall: null, why: String(e.message || e) }));
      lastUsed.set(id, Date.now());
      return { tabId: id, ...out };
    }
    case 'click': {
      const id = cmd.tabId || (await lastUsedTab());
      // text=... clicks the one element whose visible label matches, for buttons with no id
      if ((cmd.selector || '').startsWith('text=')) {
        const want = cmd.selector.slice(5).trim();
        const hit = await run(id, (spec) => {
          const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ').trim().toLowerCase();
          const all = [...document.querySelectorAll('button, a, [role=button], label, li, td, span, div, input[type=submit], input[type=button]')];
          const want = spec.want.toLowerCase();
          let match = all.filter((el) => label(el) === want);
          if (match.length > 1) {
            // the deepest match is the control; ancestors carry the same text
            const shortest = Math.min(...match.map((el) => (el.textContent || '').trim().length));
            match = match.filter((el) => (el.textContent || '').trim().length === shortest);
          }
          if (match.length > 1) {
            // a button and its inner span both match: keep the element that is actually clickable
            const controls = match.filter((el) => /^(BUTTON|A|INPUT|LABEL|LI|TD)$/.test(el.tagName));
            if (controls.length) match = [controls[0]];
          }
          if (match.length !== 1) {
            // labels often append a description; a unique prefix is the same control
            const prefixed = all.filter((el) => label(el).startsWith(want));
            if (prefixed.length === 1) match = prefixed;
          }
          if (match.length !== 1) return { matched: match.length };
          const el = match[0];
          const forId = el.getAttribute && el.getAttribute('for');
          const input = forId ? document.getElementById(forId) : el.querySelector('input[type=radio], input[type=checkbox]');
          const target = input || el;
          target.scrollIntoView({ block: 'center', inline: 'center' });
          const r = target.getBoundingClientRect();
          const box = r.width && r.height ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
          // the press lands at the centre of this box, so the page is asked what holds that
          // point while the element that produced the box is still in hand: a label match
          // re-found by its text would test a node the click is not aimed at
          const named = (n) => {
            const text = (n.innerText || n.value || (n.getAttribute && n.getAttribute('aria-label')) || '')
              .replace(/\s+/g, ' ').trim().slice(0, 40);
            return n.tagName.toLowerCase() + (text ? ' ' + text : '');
          };
          const top = box ? document.elementFromPoint(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)) : null;
          const covered = top && !(top === target || target.contains(top))
            ? { what: named(target), landedOn: named(top) } : null;
          const tag = target.tagName;
          const submits = (tag === 'INPUT' && /^(submit|image)$/i.test(target.type || ''))
            || (tag === 'BUTTON' && /^submit$/i.test(target.getAttribute('type') || 'submit') && !!target.form);
          return { matched: 1, box, covered, submits, inForm: !!target.form,
            label: (el.innerText || el.value || '').replace(/\s+/g,' ').trim().slice(0, 48) };
        }, [{ want }]).catch((e) => ({ matched: -1, why: String(e.message || e) }));
        lastUsed.set(id, Date.now());
        if (hit.matched !== 1 && cmd.frames !== false) {
          const found = await withDebugger(id, (target) => axMatches(target, { name: want, limit: 8 })).catch(() => []);
          const ACTIONABLE = /^(button|link|textbox|searchbox|combobox|checkbox|radio|menuitem|tab|switch|slider)$/;
          const withNode = (Array.isArray(found) ? found : []).filter((m) => m.backendNodeId && ACTIONABLE.test(m.role));
          if (withNode.length === 1) {
            const only = withNode[0];
            // the element is clicked for real, so a retry would click it a second time
            await withDebugger(id, (target) => clickNode(target, only.backendNodeId), { retry: false }).catch(() => undefined);
            lastUsed.set(id, Date.now());
            return { tabId: id, matched: 1, clicked: only.name, role: only.role, trusted: false,
                     note: 'clicked through the accessibility tree, in whichever frame holds it' };
          }
          if (withNode.length > 1) return { tabId: id, matched: withNode.length, why: 'ambiguous across frames',
            candidates: withNode.map((m) => m.role + ' ' + m.name.slice(0, 40)) };
        }
        if (hit.matched !== 1 && cmd.frames !== false) {
          // the same search inside every frame, for a label that lives in an iframe
          const hits = await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, args: [{ want }],
            func: (spec) => {
              const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '')
                .replace(/\s+/g, ' ').trim().toLowerCase();
              const all = [...document.querySelectorAll('button, a, [role=button], label, input[type=submit], input[type=button]')];
              const exact = all.filter((el) => label(el) === spec.want);
              const match = exact.length === 1 ? exact : all.filter((el) => label(el).startsWith(spec.want));
              if (match.length !== 1) return { matched: match.length };
              const el = match[0];
              const submits = (el.tagName === 'INPUT' && /^(submit|image)$/i.test(el.type || ''))
                || (el.tagName === 'BUTTON' && /^submit$/i.test(el.getAttribute('type') || 'submit') && !!el.form);
              return { matched: 1, submits, clicked: (el.innerText || el.value || '').slice(0, 40) };
            } }).catch(() => []);
          const f = (hits || []).find((h) => h.result && h.result.matched === 1);
          if (f) {
            if (f.result.submits && cmd.confirm !== true) {
              return { tabId: id, refused: 'submit', what: f.result.clicked, where: 'frame ' + f.frameId,
                       why: 'this control submits a form', fix: 'call again with confirm: true' };
            }
            await chrome.scripting.executeScript({ target: { tabId: id, frameIds: [f.frameId] }, args: [{ want }],
              func: (spec) => {
                const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '')
                  .replace(/\s+/g, ' ').trim().toLowerCase();
                const all = [...document.querySelectorAll('button, a, [role=button], label, input[type=submit], input[type=button]')];
                const exact = all.filter((el) => label(el) === spec.want);
                const match = exact.length === 1 ? exact : all.filter((el) => label(el).startsWith(spec.want));
                if (match.length === 1) match[0].click();
                return match.length;
              } }).catch(() => undefined);
            return { tabId: id, matched: 1, clicked: f.result.clicked, where: 'frame ' + f.frameId, trusted: false };
          }
        }
        if (hit.matched !== 1) return { tabId: id, ...hit };
        lastInForm.set(id, !!hit.inForm);
        if (hit.submits && cmd.confirm !== true) {
          return { tabId: id, refused: 'submit', what: hit.label, why: 'this control submits a form', fix: 'call again with confirm: true' };
        }
        if (hit.box) {
          // same trusted path as selector clicks: a label match on a framework control
          // reported success while doing nothing under element.click()
          if (hit.covered) return intercepted(id, hit.covered);
          const done = await trustedClick(id, hit.box).catch((e) => ({ why: String(e.message || e) }));
          return { tabId: id, matched: 1, clicked: hit.label, trusted: true, ...done };
        }
        const fallback = await run(id, (sel) => {
          const el = [...document.querySelectorAll(sel)][0];
          if (el) el.click();
          return { matched: el ? 1 : 0 };
        }, [cmd.selector]).catch((e) => ({ matched: -1, why: String(e.message || e) }));
        return { tabId: id, clicked: hit.label, trusted: false, ...fallback };
      }
      // Trusted first: debugger mouse events, which frameworks like Ember honour.
      // A scripted el.click() has isTrusted false and no pointerdown, so rich lists ignore it.
      const found = await run(id, (sel) => {
        const els = [...document.querySelectorAll(sel)];
        if (els.length !== 1) return { matched: els.length };
        const el = els[0];
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return { matched: 1, box: null };
        const submits = (el.tagName === 'INPUT' && /^(submit|image)$/i.test(el.type || ''))
          || (el.tagName === 'BUTTON' && /^submit$/i.test(el.getAttribute('type') || 'submit') && !!el.form);
        return { matched: 1, submits, inForm: !!el.form, box: { x: r.x, y: r.y, width: r.width, height: r.height } };
      }, [cmd.selector]);
      lastUsed.set(id, Date.now());
      if (found.matched === 0 && cmd.frames !== false) {
        const hits = await chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, args: [cmd.selector],
          func: (sel) => {
            const els = [...document.querySelectorAll(sel)];
            if (els.length !== 1) return { matched: els.length };
            const el = els[0];
            const submits = (el.tagName === 'INPUT' && /^(submit|image)$/i.test(el.type || ''))
              || (el.tagName === 'BUTTON' && /^submit$/i.test(el.getAttribute('type') || 'submit') && !!el.form);
            return { matched: 1, submits, inForm: !!el.form,
                     label: (el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 48) };
          } }).catch(() => []);
        const hit = (hits || []).find((h) => h.result && h.result.matched === 1);
        if (hit) {
          if (hit.result.submits && cmd.confirm !== true) {
            return { tabId: id, refused: 'submit', what: hit.result.label, where: 'frame ' + hit.frameId,
                     why: 'this control submits a form', fix: 'call again with confirm: true' };
          }
          const done = await chrome.scripting.executeScript({ target: { tabId: id, frameIds: [hit.frameId] }, args: [cmd.selector],
            func: (sel) => { const el = document.querySelector(sel); if (el) el.click(); return !!el; } }).catch(() => []);
          lastUsed.set(id, Date.now());
          return { tabId: id, matched: 1, trusted: false, where: 'frame ' + hit.frameId, clicked: hit.result.label,
                   ok: !!(done && done[0] && done[0].result),
                   note: 'clicked inside the frame: a cross-origin frame gives no page coordinates, so this click is not trusted' };
        }
        return found;
      }
      if (found.matched !== 1) return found;
      lastInForm.set(id, !!found.inForm);
      if (found.submits && cmd.confirm !== true) {
        return { tabId: id, refused: 'submit', what: cmd.selector, why: 'this control submits a form', fix: 'call again with confirm: true' };
      }
      if (found.box) {
        // the selector path knows its element by selector, so the point is asked in the page
        // before the press: the click is refused when what sits there is not this element
        const top = await topAtPoint(id, cmd.selector,
          { x: Math.round(found.box.x + found.box.width / 2), y: Math.round(found.box.y + found.box.height / 2) });
        if (top && top.ok === false) return intercepted(id, top);
        const hit = await trustedClick(id, found.box).catch((e) => ({ why: String(e.message || e) }));
        return { tabId: id, matched: 1, trusted: true, ...hit };
      }
      const hit = await run(id, (sel) => { document.querySelector(sel).click(); return { matched: 1 }; }, [cmd.selector]);
      return { tabId: id, matched: 1, trusted: false, ...hit };
    }
    case 'look': {
      // a page painted rather than marked up has no selector worth reading, so the model is
      // given the picture and the mapping that turns a point on that picture into a click
      const id = cmd.tabId || (await lastUsedTab());
      const fullPage = cmd.fullPage === true;
      const scale = Number(cmd.scale) > 0 ? Number(cmd.scale) : 1;
      const mark = 'data-pi-look';
      try {
        // the mapping is read before a single overlay exists: a box laid over the page can
        // widen it, and the numbers have to describe the page, not the drawing on it
        const page = await run(id, (spec) => {
          // a box left by a run that was cut short is removed first, or it is measured as page
          document.querySelectorAll('[' + spec.mark + ']').forEach((n) => n.remove());
          const map = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1,
                        scrollX: window.scrollX, scrollY: window.scrollY, elements: [] };
          const shown = (el) => {
            const cs = getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return null;
            const r = el.getBoundingClientRect();
            // a link with no box is still a link, but 2 px is not something a click can aim at
            if (!(r.width > 2 && r.height > 2)) return null;
            return r;
          };
          const nameOf = (el) => String(el.getAttribute('aria-label') || el.innerText || el.value
            || el.getAttribute('title') || el.getAttribute('placeholder') || '')
            .replace(/\s+/g, ' ').trim().slice(0, 60);
          const draw = (style) => {
            const d = document.createElement('div');
            d.setAttribute(spec.mark, '1');
            Object.assign(d.style, { position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', margin: '0' }, style);
            document.documentElement.appendChild(d);
            return d;
          };
          if (spec.annotate) {
            const sel = 'a, button, input:not([type=hidden]), select, textarea, [role=button], [contenteditable=true]';
            for (const el of document.querySelectorAll(sel)) {
              // 60 is where the numbers stop being readable on the picture at all
              if (map.elements.length >= 60) break;
              const r = shown(el);
              if (!r) continue;
              const n = map.elements.length + 1;
              const d = draw({ left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px',
                border: '2px solid #e2582c', borderRadius: '6px', boxSizing: 'border-box' });
              const num = document.createElement('span');
              num.textContent = String(n);
              // the number sits just above its own box: content flows down from a box's top
              // edge, so that is the one side where a neighbour is least likely to be covered
              Object.assign(num.style, { position: 'absolute', left: '-2px', top: '-16px', background: '#e2582c',
                color: '#fff', font: '600 11px/16px -apple-system, sans-serif', padding: '0 4px', borderRadius: '3px',
                whiteSpace: 'nowrap' });
              d.appendChild(num);
              map.elements.push({ n, tag: el.tagName.toLowerCase(), role: el.getAttribute('role') || '', name: nameOf(el),
                box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } });
            }
          }
          if (spec.grid) {
            // every line is labelled with its own coordinate, in the same CSS pixels as a box
            for (let x = 0; x <= map.w; x += 100) {
              draw({ left: x + 'px', top: '0px', width: '1px', height: map.h + 'px', background: 'rgba(226,88,44,.4)' });
              const t = draw({ left: (x + 2) + 'px', top: '0px', background: 'rgba(255,255,255,.9)', color: '#c8461c',
                font: '600 10px/12px -apple-system, sans-serif', padding: '0 2px', borderRadius: '2px' });
              t.textContent = String(x);
            }
            for (let y = 0; y <= map.h; y += 100) {
              draw({ left: '0px', top: y + 'px', width: map.w + 'px', height: '1px', background: 'rgba(226,88,44,.4)' });
              const t = draw({ left: '0px', top: (y + 1) + 'px', background: 'rgba(255,255,255,.9)', color: '#c8461c',
                font: '600 10px/12px -apple-system, sans-serif', padding: '0 2px', borderRadius: '2px' });
              t.textContent = String(y);
            }
          }
          return map;
        }, [{ annotate: cmd.annotate === true, grid: cmd.grid === true, mark }]);
        if (!page || !page.w) return { tabId: id, ok: false, why: 'the page could not be measured, so no coordinates are given' };
        const data = await withDebugger(id, async (target) => {
          if (!fullPage) {
            // at the default scale the viewport is captured with no clip, so the image keeps
            // the device's own pixel ratio; a clip would resample it to CSS pixels instead
            if (scale === 1) {
              const shot = await cdp(target, 'Page.captureScreenshot', { format: 'jpeg', quality: 72 });
              return shot.data;
            }
            // a clip inside the viewport needs no captureBeyondViewport: that flag resizes the
            // page for the capture, and a fixed overlay would then be laid out somewhere else
            const shot = await cdp(target, 'Page.captureScreenshot', { format: 'jpeg', quality: 72,
              clip: { x: page.scrollX, y: page.scrollY, width: page.w, height: page.h, scale } });
            return shot.data;
          }
          const m = await cdp(target, 'Page.getLayoutMetrics');
          const size = m.cssContentSize || m.contentSize;
          const height = Math.min(Math.ceil(size.height), cmd.maxHeight || 12000);
          const shot = await cdp(target, 'Page.captureScreenshot', { format: 'jpeg', quality: 72, captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: Math.ceil(size.width), height, scale } });
          return shot.data;
        });
        const elements = Array.isArray(page.elements) ? page.elements : [];
        lastUsed.set(id, Date.now());
        const note = 'boxes are CSS pixels of the viewport at scrollX/scrollY: click with these coordinates, not pixel '
          + 'coordinates measured on the image when scale is not 1'
          + (fullPage ? '; a full-page image begins at the document origin, so add the scroll to each box' : '');
        return { content: [
          { type: 'text', text: JSON.stringify({ viewport: { w: page.w, h: page.h }, dpr: page.dpr,
            scrollX: page.scrollX, scrollY: page.scrollY, count: elements.length, elements, fullPage, note }) },
          { type: 'image', data: data, mimeType: 'image/jpeg' },
        ], raw: true, tabId: id };
      } finally {
        // a box left on the page would sit on every later capture of it, and would be seen by
        // whoever looks at the tab, so removal happens on every path including a failure
        await run(id, (mk) => {
          const left = document.querySelectorAll('[' + mk + ']');
          const n = left.length;
          left.forEach((x) => x.remove());
          return n;
        }, [mark]).catch(() => 0);
      }
    }
    case 'screenshot': {
      const id = cmd.tabId || (await lastUsedTab());
      const tab = await chrome.tabs.get(id);
      if (cmd.fullPage) {
        if (!tab.active) { await chrome.tabs.update(id, { active: true }); await new Promise(r => setTimeout(r, 250)); }
        const shotData = await withDebugger(id, async (target) => {
          const m = await cdp(target, 'Page.getLayoutMetrics');
          const size = m.cssContentSize || m.contentSize;
          const height = Math.min(Math.ceil(size.height), cmd.maxHeight || 12000);
          const img = await cdp(target, 'Page.captureScreenshot', {
            format: 'jpeg', quality: 70, captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: Math.ceil(size.width), height, scale: cmd.scale || 0.45 },
          });
          return 'data:image/jpeg;base64,' + img.data;
        });
        return { dataUrl: shotData, fullPage: true };
      }
      if (!tab.active) await chrome.tabs.update(id, { active: true });
      lastUsed.set(id, Date.now());
      // an unfocused window sometimes refuses readback, so try it a few times, then use the debugger
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 });
          if (dataUrl) return { dataUrl };
        } catch { await new Promise(r => setTimeout(r, 120 * (attempt + 1))); }
      }
      const shotData = await withDebugger(id, async (target) => {
        const img = await cdp(target, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 });
        return 'data:image/jpeg;base64,' + img.data;
      });
      return { dataUrl: shotData };
    }
    case 'tabs': {
      const tabs = await chrome.tabs.query(agentWindow ? { windowId: agentWindow } : {});
      return { tabs: tabs.filter(t => t.id && opened.has(t.id)).map(t => ({ id: t.id, url: t.url, title: t.title, active: t.active })) };
    }
    case 'close': {
      if (cmd.tabId) {
        // a group that dies with its window can be saved by Chrome into the bookmarks bar,
        // so ungroup first, then close, then drop the window if it is now empty
        await chrome.tabs.ungroup([cmd.tabId]).catch(() => undefined);
        await chrome.tabs.remove(cmd.tabId).catch(() => undefined);
        unmarkOpened(cmd.tabId);
        if (agentWindow !== undefined && opened.size === 0) {
          const left = await chrome.tabs.query({ windowId: agentWindow }).catch(() => []);
          if (!left.length) { await chrome.windows.remove(agentWindow).catch(() => undefined); agentWindow = undefined; keeperTabId = undefined; }
        }
      }
      return { closed: cmd.tabId };
    }
    case 'closeAll': {
      // a worker restart loses the in-memory record, orphaning every tab it had opened,
      // so also sweep whatever else lives in Pi's own window. The keeper and the owner's
      // tabs are outside that window and are untouched.
      const tracked = [...opened];
      if (agentWindow !== undefined) {
        const live = await chrome.tabs.query({ windowId: agentWindow }).catch(() => []);
        for (const t of live) {
          if (t.id && !opened.has(t.id) && t.id !== keeperTabId) tracked.push(t.id);
        }
      }
      const ids = [...new Set(tracked)];
      // a group that dies with its window can be saved by Chrome into the bookmarks bar
      const grouped = ids.filter(Boolean);
      if (grouped.length) { await chrome.tabs.ungroup(grouped).catch(() => undefined); await new Promise((r) => setTimeout(r, 150)); }
      // open a blank tab FIRST: the window must never be empty, because a window that closes
      // is what makes Chrome save a group into the bookmarks bar
      let kept = null;
      if (agentWindow !== undefined) {
        // reuse a blank tab left by an earlier close instead of adding another every time
        const existing = (await chrome.tabs.query({ windowId: agentWindow }).catch(() => []))
          .find((t) => t.id && !opened.has(t.id) && (t.url === 'about:blank' || t.pendingUrl === 'about:blank'));
        kept = existing || await chrome.tabs.create({ url: 'about:blank', active: false, windowId: agentWindow }).catch(() => null);
        // the keeper is deliberately not in `opened`, so its id is remembered here: without it
        // a reset cannot tell the keeper from a tab of the owner's, and the window it holds
        // open is never removed, which leaves one orphaned Pi window per reload
        if (kept && typeof kept.id === 'number') keeperTabId = kept.id;
      }
      // a tab that refuses to close stays in the record: clearing the set wholesale made the
      // survivors unprovable, and a window of them unclosable by any tool
      const { refused } = await closeTabs(ids, {
        remove: (id) => chrome.tabs.remove(id),
        unmark: (id) => unmarkOpened(id),
      });
      // the group is gone by now, so removing the window cannot make Chrome save one; this is
      // the whole point of the ordering above
      let windowClosed = false;
      if (agentWindow !== undefined) {
        const groupsLeft = (await chrome.tabGroups.query({ windowId: agentWindow }).catch(() => [])).length;
        // a tab that refused to close still needs a window to sit in, so the window is kept
        // whenever one is left behind
        if (!groupsLeft && refused.length === 0) {
          await chrome.windows.remove(agentWindow).catch(() => undefined);
          agentWindow = undefined; keeperTabId = undefined; windowClosed = true;
        }
      }
      return { refused, closed: ids.length - refused.length, windowClosed, windowKept: windowClosed ? null : agentWindow };
    }
    default:
      return { error: 'unknown command: ' + cmd.type };
  }
}

async function lastUsedTab() {
  let best, when = 0;
  for (const [id, t] of lastUsed) if (t >= when && opened.has(id)) { best = id; when = t; }
  return best || (await ensureWindow(), (await chrome.tabs.query({ windowId: agentWindow }))[0]?.id);
}

chrome.runtime.onStartup.addListener(() => { adoptOrCreate().then(async (id) => sweep(id)).catch(() => undefined); });
chrome.runtime.onInstalled.addListener(() => { adoptOrCreate().then(async (id) => sweep(id)).catch(() => undefined); });

async function loadToken() {
  const { piToken } = await (chrome.storage.session.get('piToken').then((x) => x.piToken ? x : chrome.storage.local.get('piToken'))).catch(() => ({}));
  TOKEN = piToken || null;
  return TOKEN;
}

function connect(opts) {
  // `{ replace: true }` is a token change, which needs a new handshake on a new socket; a
  // stray argument from a callback is not one, hence the exact test rather than a truthiness one
  const replace = !!(opts && opts.replace === true);
  // single flight: an attempt already connecting or open is the one socket worth having,
  // and a second caller must not build a rival for it
  if (!replace && socket && socket.readyState <= 1) return;
  if (!TOKEN) {
    chrome.action?.setBadgeText?.({ text: '!' }).catch?.(() => undefined);
    setTimeout(() => loadToken().then((t) => { if (t) connect(); }), 2000);
    return;
  }
  // every handler below closes over this attempt's number and this attempt's socket, never
  // over the global, so a socket being replaced cannot unset or answer for its successor
  const generation = ++connectGeneration;
  const previous = socket;
  socket = undefined;
  if (previous) { try { previous.close(); } catch {} }
  let ws;
  try {
    ws = new WebSocket('ws://127.0.0.1:' + PORT, ['pi-bridge.' + TOKEN]);
  } catch { setTimeout(connect, 400); return; }
  socket = ws;
  ws.onopen = () => {
    if (generation !== connectGeneration) return;
    log('connected to Pi');
    ws.send(JSON.stringify({ hello: 'pi-bridge', version: '0.1.0' }));
    try { ws.send(JSON.stringify({ id: 0, command: { type: 'ping' } })); } catch {}
  };
  ws.onmessage = async (ev) => {
    if (generation !== connectGeneration) return;
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (!msg.id || !msg.command) return;
    let reply;
    try { reply = { id: msg.id, ok: true, result: await handle(msg.command) }; }
    catch (e) { reply = { id: msg.id, ok: false, error: String(e && e.message || e) }; }
    // the answer belongs to the socket the command arrived on, and only while that attempt
    // is still the current one
    if (generation !== connectGeneration) return;
    try { ws.send(JSON.stringify(reply)); } catch {}
  };
  ws.onclose = () => {
    // a stale socket closing must neither unset the live one nor schedule its replacement
    if (generation !== connectGeneration) return;
    if (socket === ws) socket = undefined;
    setTimeout(connect, 400);
  };
  // a stale attempt must not run its error path at all, even though this one only closes
  // the socket it already holds
  ws.onerror = () => {
    if (generation !== connectGeneration) return;
    try { ws.close(); } catch {}
  };
}

chrome.storage.onChanged.addListener((changes, area) => {
  // both places are watched: session by default, local only when the owner opted in
  if ((area === 'local' || area === 'session') && changes.piToken) {
    TOKEN = changes.piToken.newValue || null;
    // a new token needs a new handshake: connect() closes the previous socket itself
    if (TOKEN) connect({ replace: true });
  }
});
chrome.runtime.onStartup.addListener(() => loadToken().then(connect));
chrome.runtime.onInstalled.addListener(() => loadToken().then(connect));
loadToken().then(connect);
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });   // 30 s is Chrome's floor
chrome.alarms.onAlarm.addListener(() => connect());   // the single-flight guard lives in connect()

function markOpened(id) {
  if (!opened.has(id)) { opened.add(id); saveOpened(); }
}

function unmarkOpened(id) {
  if (opened.delete(id)) saveOpened();
}
