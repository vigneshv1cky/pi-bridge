// Arms for the four irreversible classes. An arm can only be created from the toolbar
// popup, which the bridge cannot open or drive, so this is the one boundary in the
// extension that does not depend on the model choosing well.
const ARM_STORE = 'piArms';
const KINDS = ['submit', 'upload', 'download', 'eval'];

async function currentTab() {
  // in the action popup this returns undefined; opened in a tab it returns that tab
  const t = await chrome.tabs.getCurrent().catch(() => undefined);
  return t ? t.id : undefined;
}

async function readArms() {
  const kept = (await chrome.storage.session.get(ARM_STORE).catch(() => ({})))[ARM_STORE];
  const now = Date.now();
  return (kept || []).filter((a) => a && a.expiresAt > now);
}

async function writeArms(arms) {
  await chrome.storage.session.set({ [ARM_STORE]: arms }).catch(() => undefined);
}

async function armActive(kind, tabId) {
  const arms = await readArms();
  return arms.find((a) => a.actions.includes(kind) && (a.tabId === null || a.tabId === tabId)) || null;
}

async function armSummary() {
  const arms = await readArms();
  return arms.map((a) => ({ actions: a.actions, tabId: a.tabId, expiresInMs: a.expiresAt - Date.now() }));
}

async function armCreate(actions, minutes, tabId, fromPopup) {
  if (!fromPopup) throw new Error('an arm can only be created from the toolbar popup');
  const clean = (actions || []).filter((a) => KINDS.includes(a));
  if (!clean.length) throw new Error('choose at least one action');
  const arms = await readArms();
  arms.push({ actions: clean, tabId: typeof tabId === 'number' ? tabId : null, expiresAt: Date.now() + Math.max(1, Math.min(30, minutes || 5)) * 60000 });
  await writeArms(arms);
  return armSummary();
}

async function armClear() {
  await writeArms([]);
  return [];
}
