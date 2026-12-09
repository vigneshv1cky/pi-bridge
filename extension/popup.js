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
