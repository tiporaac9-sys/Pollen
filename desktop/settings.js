'use strict';
const $ = id => document.getElementById(id);
let state, working = false;
const notes = {
  nvidia: 'NVIDIA NIM access and usage limits apply to your account.',
  openai: 'API billing is separate from your ChatGPT subscription.',
  opencode: 'Uses OpenCode Console API credits. The free chat tier does not apply.',
  openrouter: 'Free models have usage limits. Paid models use credits.',
};
function updateProvider() {
  const provider = state.providers.find(item => item.id === $('provider').value);
  $('api-key').value = '';
  $('api-key').required = !provider.hasKey;
  $('api-key').placeholder = provider.hasKey ? 'Key is set. Leave blank to keep it.' : "Paste your provider's API key";
  $('model').value = provider.model;
  $('model').placeholder = provider.id === 'opencode' ? 'For example: minimax-m2.7' : '';
  $('remember').checked = state.encryptionAvailable && (provider.remembered || !provider.hasKey);
  $('remember').disabled = !state.encryptionAvailable;
  $('key-hint').textContent = provider.hasKey ? 'Your key is already set. Paste a new one here only to replace it.' : 'Your key stays on this PC and goes only to your selected provider.';
  $('provider-note').textContent = notes[provider.id];
  $('model-hint').textContent = provider.id === 'openrouter' ? 'openrouter/free uses available free models. Enter a different OpenRouter model ID here to change it for all study modes.' : provider.id === 'opencode' ? 'Enter a model ID available in your OpenCode Console account.' : 'The default is filled in. Change it if your account uses another model.';
  $('forget').disabled = !provider.hasKey;
  $('status').textContent = !state.encryptionAvailable ? 'Windows encryption is unavailable. You can use a key for this session only.' : '';
}
function setWorking(value) {
  working = value;
  for (const input of document.querySelectorAll('input,select,button')) input.disabled = value;
  if (!value) { $('remember').disabled = !state.encryptionAvailable; $('forget').disabled = !state.providers.find(item => item.id === $('provider').value).hasKey; }
  $('save').textContent = value ? 'Opening your study space...' : 'Save & open study';
}
$('provider').addEventListener('change', updateProvider);
$('get-key').addEventListener('click', () => window.quizSettings.openKeyPage($('provider').value));
$('close').addEventListener('click', () => window.quizSettings.close());
$('settings-form').addEventListener('submit', async event => {
  event.preventDefault(); if (working) return;
  setWorking(true); $('status').textContent = '';
  try {
    const result = await window.quizSettings.save({ provider: $('provider').value, apiKey: $('api-key').value.trim(), model: $('model').value.trim(), remember: $('remember').checked });
    if (!result.ok) throw Error(result.error);
    $('api-key').value = ''; await window.quizSettings.close();
  } catch (error) { $('status').textContent = error.message || 'Could not save settings. Please try again.'; }
  finally { setWorking(false); }
});
$('forget').addEventListener('click', async () => {
  if (working || !confirm('Forget this provider on this PC? This does not revoke its key or end a quiz already running.')) return;
  const provider = $('provider').value; setWorking(true);
  try {
    const result = await window.quizSettings.forget(provider); if (!result.ok) throw Error(result.error);
    state = result.state; updateProvider(); $('status').textContent = 'Saved key and model removed. Your current quiz stays open.';
  } catch (error) { $('status').textContent = error.message; }
  finally { setWorking(false); }
});
(async () => {
  try {
    state = await window.quizSettings.load();
    for (const provider of state.providers) { const option = document.createElement('option'); option.value = provider.id; option.textContent = provider.name; $('provider').append(option); }
    $('provider').value = state.selectedProvider; updateProvider();
    if (state.error) $('status').textContent = state.error;
    $('provider').focus();
  } catch { $('status').textContent = 'Settings could not load. Close this window and open AI settings again.'; $('save').disabled = true; }
})();
