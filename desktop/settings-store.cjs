'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { PROVIDERS, validateModel } = require('../server.cjs');

const emptySettings = () => ({ version: 1, selectedProvider: 'openrouter', providers: {} });
function validateProfile(provider, profile) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw Error('Choose an available AI provider.');
  if (!profile || typeof profile.apiKey !== 'string' || !profile.apiKey.trim() || profile.apiKey.length > 4096 || /[\r\n\0]/.test(profile.apiKey)) throw Error('Enter a valid API key.');
  const apiKey = profile.apiKey.trim();
  return { apiKey, model: validateModel(profile.model, provider, apiKey) };
}
function validateSettings(value) {
  if (!value || value.version !== 1 || !Object.hasOwn(PROVIDERS, value.selectedProvider) || !value.providers || Array.isArray(value.providers) || typeof value.providers !== 'object') throw Error('Invalid saved settings.');
  const result = emptySettings();
  result.selectedProvider = value.selectedProvider;
  for (const [provider, profile] of Object.entries(value.providers)) result.providers[provider] = validateProfile(provider, profile);
  return result;
}
// Encrypt the entire document, including model IDs. No plaintext fallback.
function createSettingsStore({ file, encrypt, decrypt }) {
  return {
    async load() {
      let data;
      try { data = await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return emptySettings(); throw Error('Could not read saved settings.'); }
      try { return validateSettings(JSON.parse(await decrypt(data))); }
      catch { throw Error('Could not unlock saved settings. Enter your key again to replace them.'); }
    },
    async save(value) {
      const valid = validateSettings(value);
      let encrypted;
      try { encrypted = await encrypt(JSON.stringify(valid)); if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) throw Error(); }
      catch { throw Error('Windows could not encrypt your settings. Uncheck Remember to use this session only.'); }
      const temporary = file + '.' + randomUUID() + '.tmp';
      try {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
        await fs.rename(temporary, file);
      } catch { throw Error('Could not save settings. Your previous saved settings were kept.'); }
      finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
    },
  };
}
module.exports = { emptySettings, validateProfile, validateSettings, createSettingsStore };
