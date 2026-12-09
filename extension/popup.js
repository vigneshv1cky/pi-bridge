const input = document.getElementById('token');
const state = document.getElementById('state');
const remember = document.getElementById('remember');

// the token is kept in session storage by default: it survives a worker restart and
// goes when Chrome closes. Keeping it on disk is a choice, not the default.
Promise.all([chrome.storage.session.get('piToken'), chrome.storage.local.get('piToken')])
  .then(([session, local]) => {
    const kept = session.piToken || local.piToken;
    if (kept) { input.value = kept; remember.checked = !!local.piToken; say(local.piToken ? 'saved on this Mac' : 'saved for this browser session', 'ok'); }
  });

function say(text, cls) {
  state.textContent = text;
  state.className = cls || '';
}

document.getElementById('forget').onclick = async () => {
  await chrome.storage.session.remove('piToken');
  await chrome.storage.local.remove('piToken');
  input.value = '';
  say('forgotten', 'ok');
};

document.getElementById('save').onclick = async () => {
  const value = input.value.trim();
  if (!/^[0-9a-f]{8,64}$/.test(value)) { say('that does not look like a token', 'bad'); return; }
  await chrome.storage.session.set({ piToken: value });
  if (remember.checked) await chrome.storage.local.set({ piToken: value });
  else await chrome.storage.local.remove('piToken');
  say(remember.checked ? 'saved on this Mac; connecting' : 'saved for this session; connecting', 'ok');
  setTimeout(() => window.close(), 600);
};

// ---- arms: only from this popup, never from a tab -------------------------------
async function paintArms() {
  const state = document.getElementById('armState');
  if (!state) return;
  const inTab = !!(await chrome.tabs.getCurrent().catch(() => null));
  const arms = await armSummary();
  if (inTab) { state.textContent = 'arming is only possible from the toolbar popup'; state.className = 'bad'; }
  else if (!arms.length) { state.textContent = 'no arm active'; state.className = ''; }
  else {
    state.textContent = arms.map((a) => `${a.actions.join('+')} on ${a.tabId === null ? 'any tab' : 'tab ' + a.tabId}, ${Math.ceil(a.expiresInMs / 1000)}s left`).join(' · ');
    state.className = 'ok';
  }
}

// the tabs the bridge owns, so an arm names one the agent will actually use
async function paintTabs() {
  const sel = document.getElementById('armTab');
  if (!sel) return;
  const groups = await chrome.tabGroups.query({ title: 'Pi' }).catch(() => []);
  const ids = new Set(groups.map((g) => g.windowId));
  const tabs = (await chrome.tabs.query({}).catch(() => [])).filter((t) => t.id && t.groupId !== -1);
  const groupIds = new Set(groups.map((g) => g.id));
  const mine = tabs.filter((t) => groupIds.has(t.groupId));
  const keep = sel.value;
  sel.innerHTML = '<option value="any">any tab</option>' + mine
    .map((t) => `<option value="${t.id}">${(t.title || t.url || 'tab').slice(0, 40).replace(/[<>&]/g, '')}</option>`).join('');
  if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
}

document.getElementById('armNow').onclick = async () => {
  const actions = [...document.querySelectorAll('input[name=arm]:checked')].map((x) => x.value);
  const minutes = Number(document.getElementById('armMinutes').value || 5);
  const chosen = document.getElementById('armTab').value;
  const here = await chrome.tabs.getCurrent().catch(() => null);
  if (here) { document.getElementById('armState').textContent = 'arming is only possible from the toolbar popup'; return; }
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    await armCreate(actions, minutes, chosen === 'any' ? null : Number(chosen), true);
    await paintArms();
  } catch (e) {
    document.getElementById('armState').textContent = String(e.message || e);
  }
};

document.getElementById('forget').addEventListener('click', () => setTimeout(paintArms, 50));
paintTabs();
paintArms();
setInterval(paintArms, 1000);
setInterval(paintTabs, 3000);
