const input = document.getElementById('token');
const state = document.getElementById('state');

chrome.storage.local.get('piToken').then(({ piToken }) => {
  if (piToken) { input.value = piToken; say('a token is saved', 'ok'); }
});

function say(text, cls) {
  state.textContent = text;
  state.className = cls || '';
}

document.getElementById('save').onclick = async () => {
  const value = input.value.trim();
  if (!/^[0-9a-f]{8,64}$/.test(value)) { say('that does not look like a token', 'bad'); return; }
  await chrome.storage.local.set({ piToken: value });
  say('saved; connecting', 'ok');
  setTimeout(() => window.close(), 600);
};
