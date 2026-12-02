'use strict';
const { app, BrowserWindow, Menu, ipcMain, safeStorage, dialog, shell, session } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { once } = require('node:events');
const { createQuizServer, PROVIDERS } = require('../server.cjs');
const { createSettingsStore, emptySettings, validateProfile } = require('./settings-store.cjs');

// Keep the original Chromium profile and encrypted credentials across the Pollen rename.
// A caller-supplied profile (for example the isolated UI tests) must stay untouched.
if (path.resolve(app.getPath('userData')) === path.resolve(path.join(app.getPath('appData'), app.getName()))) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Topic to Test'));
}

const settingsURL = pathToFileURL(path.join(__dirname, 'settings.html')).href;
const keyPages = {
  nvidia: 'https://build.nvidia.com/', openai: 'https://platform.openai.com/api-keys',
  opencode: 'https://opencode.ai/auth', openrouter: 'https://openrouter.ai/settings/keys',
};
let mainWindow, settingsWindow, currentServer, currentOrigin, store, saved = emptySettings(), profiles = {}, startupError = '', switching = false, canEncrypt = false;

function encryptionAvailable() {
  return canEncrypt;
}
function closeServer(server) { if (server) { server.closeAllConnections(); server.close(); } }
function isSettings(event) {
  return settingsWindow && !settingsWindow.isDestroyed() && event.sender === settingsWindow.webContents && event.senderFrame === settingsWindow.webContents.mainFrame && event.senderFrame.url === settingsURL;
}
function publicSettings() {
  return {
    selectedProvider: saved.selectedProvider, error: startupError,
    encryptionAvailable: encryptionAvailable(), running: Boolean(profiles[saved.selectedProvider]),
    providers: Object.entries(PROVIDERS).map(([id, config]) => ({
      id, name: config.name, model: profiles[id]?.model || config.model,
      hasKey: Boolean(profiles[id]?.apiKey), remembered: Boolean(saved.providers[id]),
    })),
  };
}
function secureWindow(window, allowedURL) {
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (!allowedURL(url)) event.preventDefault(); });
  window.webContents.on('will-redirect', (event, url) => { if (!allowedURL(url)) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
}
function openSettings() {
  if (settingsWindow && !settingsWindow.isDestroyed()) { settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow({
    title: 'AI settings - Pollen', parent: mainWindow, modal: true, width: 580, height: 790,
    minWidth: 440, minHeight: 580, show: false, autoHideMenuBar: true,
    backgroundColor: '#fafafa', icon: path.join(__dirname, 'assets/icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'settings-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, devTools: !app.isPackaged },
  });
  settingsWindow.setMenu(null);
  secureWindow(settingsWindow, url => url === settingsURL);
  settingsWindow.once('ready-to-show', () => settingsWindow?.show());
  settingsWindow.on('closed', () => { settingsWindow = null; });
  settingsWindow.loadURL(settingsURL).catch(() => dialog.showErrorBox('Settings could not open', 'Restart Pollen and try again.'));
}
async function startSession(provider, profile) {
  const next = createQuizServer({ provider, ...profile, pdfDirectory: path.dirname(require.resolve('pdfjs-dist/package.json')) });
  try {
    next.listen(0, '127.0.0.1'); await once(next, 'listening');
    const origin = 'http://127.0.0.1:' + next.address().port;
    await mainWindow.loadURL(origin);
    const old = currentServer;
    currentServer = next; currentOrigin = origin;
    closeServer(old);
  } catch { closeServer(next); throw Error('Could not start the quiz session. Your settings are available in AI settings.'); }
}
function registerIPC() {
  ipcMain.handle('quiz:open-settings', event => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== mainWindow.webContents.mainFrame || !event.senderFrame.url.startsWith(currentOrigin + '/')) return;
    openSettings();
  });
  ipcMain.handle('settings:load', event => { if (isSettings(event)) return publicSettings(); });
  ipcMain.handle('settings:key-page', async (event, provider) => {
    if (isSettings(event) && Object.hasOwn(keyPages, provider)) await shell.openExternal(keyPages[provider]);
  });
  ipcMain.handle('settings:close', event => { if (isSettings(event) && !switching) settingsWindow.close(); });
  ipcMain.handle('settings:save', async (event, value) => {
    if (!isSettings(event) || switching) return { ok: false, error: 'Wait for the current change to finish.' };
    switching = true;
    try {
      if (!value || typeof value !== 'object' || !Object.hasOwn(PROVIDERS, value.provider) || typeof value.remember !== 'boolean' || typeof value.apiKey !== 'string') throw Error('Choose a provider and enter its settings.');
      const provider = value.provider;
      const profile = validateProfile(provider, { apiKey: value.apiKey || profiles[provider]?.apiKey, model: value.model });
      const nextSaved = structuredClone(saved);
      nextSaved.selectedProvider = provider;
      if (value.remember) nextSaved.providers[provider] = profile;
      else delete nextSaved.providers[provider];
      // An unchecked Remember box is session-only. Never silently save plaintext.
      if (value.remember || saved.providers[provider]) await store.save(nextSaved);
      await startSession(provider, profile);
      saved = nextSaved; profiles[provider] = profile; startupError = '';
      return { ok: true };
    } catch (error) { return { ok: false, error: error.message }; }
    finally { switching = false; }
  });
  ipcMain.handle('settings:forget', async (event, provider) => {
    if (!isSettings(event) || switching || !Object.hasOwn(PROVIDERS, provider)) return { ok: false, error: 'Choose a provider first.' };
    switching = true;
    try {
      const nextSaved = structuredClone(saved); delete nextSaved.providers[provider];
      if (saved.providers[provider]) await store.save(nextSaved);
      saved = nextSaved; delete profiles[provider];
      return { ok: true, state: publicSettings() };
    } catch (error) { return { ok: false, error: error.message }; }
    finally { switching = false; }
  });
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  app.whenReady().then(async () => {
    app.setAppUserModelId('app.topictotest.desktop');
    canEncrypt = await safeStorage.isAsyncEncryptionAvailable().catch(() => false);
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') canEncrypt = false;
    store = createSettingsStore({
      file: path.join(app.getPath('userData'), 'credentials.bin'),
      encrypt: text => { if (!encryptionAvailable()) throw Error(); return safeStorage.encryptStringAsync(text); },
      decrypt: async data => { if (!encryptionAvailable()) throw Error(); return (await safeStorage.decryptStringAsync(data)).result; },
    });
    try { saved = await store.load(); profiles = structuredClone(saved.providers); } catch (error) { startupError = error.message; }
    mainWindow = new BrowserWindow({
      title: 'Pollen', width: 1260, height: 880, minWidth: 800, minHeight: 600,
      show: false, backgroundColor: '#fafafa', icon: path.join(__dirname, 'assets/icon.ico'),
      webPreferences: { preload: path.join(__dirname, 'quiz-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, devTools: !app.isPackaged },
    });
    secureWindow(mainWindow, url => url === currentOrigin + '/' || url === currentOrigin + '/pdf-quiz.html');
    mainWindow.webContents.on('will-prevent-unload', event => {
      const choice = dialog.showMessageBoxSync(settingsWindow || mainWindow, { type: 'question', buttons: ['Leave study', 'Keep studying'], defaultId: 1, cancelId: 1, title: 'Leave this study session?', message: 'Your current study material is kept in memory.', detail: 'Print, download, or copy anything you want to keep before leaving.' });
      if (choice === 0) event.preventDefault();
    });
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => callback(contents === mainWindow.webContents && permission === 'clipboard-sanitized-write'));
    session.defaultSession.setPermissionCheckHandler((contents, permission) => contents === mainWindow.webContents && permission === 'clipboard-sanitized-write');
    session.defaultSession.on('will-download', (event, item, contents) => {
      if (contents !== mainWindow.webContents || !item.getURL().startsWith('blob:' + currentOrigin + '/')) { event.preventDefault(); return; }
      item.setSaveDialogOptions({ title: 'Save study material' });
    });
    Menu.setApplicationMenu(null);
    mainWindow.setMenu(null);
    // Keep useful keyboard commands available without displaying a menu bar.
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F11') { event.preventDefault(); mainWindow.setFullScreen(!mainWindow.isFullScreen()); return; }
      if (!input.control || input.alt) return;
      if (input.key === ',') { event.preventDefault(); openSettings(); }
      else if (['+', '=', '-', '0'].includes(input.key)) {
        event.preventDefault();
        const level = mainWindow.webContents.getZoomLevel();
        mainWindow.webContents.setZoomLevel(input.key === '0' ? 0 : Math.max(-3, Math.min(5, level + (input.key === '-' ? -1 : 1))));
      }
    });
    registerIPC();
    const provider = saved.selectedProvider;
    await startSession(provider, profiles[provider] || { apiKey: '', model: PROVIDERS[provider].model || 'minimax-m2.7' });
    mainWindow.show();
    // Start at the PDF drop zone. Settings remain available from the header or Ctrl+,.
  }).catch(() => { dialog.showErrorBox('Pollen could not start', 'Close the app and try again. If it continues, reinstall Pollen.'); app.quit(); });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => closeServer(currentServer));
}
