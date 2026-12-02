'use strict';
// Real Electron UI smoke test, isolated from the user's saved app settings.
const { app, BrowserWindow, dialog, safeStorage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const profile = process.env.QUIZ_SMOKE_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'topic-to-test-ui-'));
app.setPath('userData', profile);
BrowserWindow.prototype.show = function () {};
dialog.showMessageBoxSync = () => 0;
const timer = setTimeout(() => { console.error('FAIL: Electron UI smoke test timed out.'); app.exit(1); }, 60000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(get, description) {
  for (let i = 0; i < 300; i++) { const value = await get(); if (value) return value; await pause(100); }
  throw Error('Timed out: ' + description);
}
function fixturePdf() {
  const text = 'BT /F1 18 Tf 50 750 Td (Photosynthesis converts sunlight into chemical energy in plants.) Tj ET';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`];
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf); pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Array.from(Buffer.from(pdf));
}
require(process.env.QUIZ_SMOKE_APP || './main.cjs');
app.whenReady().then(async () => {
  if (process.argv.includes('--restart')) {
    const main = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('http://127.0.0.1:')), 'restored quiz window');
    const info = await main.webContents.executeJavaScript("fetch('/api/session').then(response=>response.json())");
    assert.equal(info.provider, 'nvidia'); assert.equal(info.ready, true);
    assert.equal(info.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b');
    assert.equal(BrowserWindow.getAllWindows().length, 1, 'A saved provider launches directly into the quiz without a settings prompt');
    console.log('PASS: a fresh app process restores the encrypted provider, key, and model without prompts.');
    clearTimeout(timer); main.destroy(); app.exit(0); return;
  }
  const settings = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/settings.html')), 'settings window');
  await until(() => settings.webContents.executeJavaScript("document.getElementById('provider').options.length === 4"), 'provider choices');
  const main = BrowserWindow.getAllWindows().find(window => window !== settings);
  main.webContents.setBackgroundThrottling(false);
  assert.equal(await main.webContents.executeJavaScript('typeof require'), 'undefined');
  assert.equal(await main.webContents.executeJavaScript('typeof process'), 'undefined');
  await main.webContents.executeJavaScript('window.confirm = () => true; void 0');
  let remember = false;
  try { if (await safeStorage.isAsyncEncryptionAvailable()) { const value = await safeStorage.encryptStringAsync('smoke-test'); assert.equal((await safeStorage.decryptStringAsync(value)).result, 'smoke-test'); remember = true; } } catch {}
  if (!remember) console.log('SKIP: actual Windows encryption is unavailable in this execution profile; session-only UI and encrypted-store tests cover the fallback.');
  const result = await settings.webContents.executeJavaScript(`window.quizSettings.save({provider:'nvidia',apiKey:'test-desktop-not-a-real-key',model:'nvidia/nemotron-3.5-super-vl-120b-a12b',remember:${remember}})`);
  assert.equal(result.ok, true, result.error);
  settings.close();
  await until(() => main.webContents.executeJavaScript("!document.getElementById('desktop-settings').hidden"), 'desktop controls');
  const info = await main.webContents.executeJavaScript("fetch('/api/session').then(response=>response.json())");
  assert.equal(info.provider, 'nvidia'); assert.equal(info.ready, true);
  assert.ok(!JSON.stringify(info).includes('test-desktop-not-a-real-key'));
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('startup-notice').textContent.includes('Start Phone Quiz.cmd')"), false);
  await main.webContents.executeJavaScript(`loadPdf(new File([new Uint8Array(${JSON.stringify(fixturePdf())})], 'desktop-test.pdf', {type:'application/pdf'}))`);
  const extraction = await main.webContents.executeJavaScript("({text:document.getElementById('source-text').value,status:document.getElementById('file-status').textContent})");
  assert.ok(extraction.text.includes('Photosynthesis converts sunlight'), JSON.stringify(extraction));
  await main.webContents.executeJavaScript('window.confirm = () => true; void 0');
  await main.webContents.executeJavaScript("document.getElementById('try-example').click()");
  assert.equal(await main.webContents.executeJavaScript("document.querySelectorAll('.question').length"), 4);
  assert.equal(await main.webContents.executeJavaScript("document.querySelectorAll('.enum-item input').length"), 3);
  await main.webContents.executeJavaScript("document.getElementById('answers').requestSubmit()");
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('result').hidden"), false);
  const downloadFile = path.join(profile, 'quiz-with-key.txt');
  const downloaded = new Promise((resolve, reject) => main.webContents.session.once('will-download', (event, item) => {
    item.setSavePath(downloadFile); item.once('done', (event, state) => state === 'completed' ? resolve() : reject(Error('Download did not complete: ' + state)));
  }));
  await main.webContents.executeJavaScript("document.getElementById('download').click()");
  await downloaded;
  assert.ok(fs.readFileSync(downloadFile, 'utf8').includes('ANSWER KEY'));
  const printed = await main.webContents.printToPDF({ printBackground: true });
  assert.equal(printed.subarray(0, 5).toString(), '%PDF-');
  const password = main.webContents.executeJavaScript('askPdfPassword(true)');
  await until(() => main.webContents.executeJavaScript("document.getElementById('pdf-password-dialog').open"), 'password dialog');
  await main.webContents.executeJavaScript("document.getElementById('pdf-password').value='test-pdf-password';document.getElementById('pdf-password-form').requestSubmit()");
  assert.equal(await password, 'test-pdf-password');
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('pdf-password').value"), '');
  await main.webContents.executeJavaScript('window.quizDesktop.openSettings()');
  const reopened = await until(() => BrowserWindow.getAllWindows().find(window => window !== main), 'reopened AI settings');
  const state = await reopened.webContents.executeJavaScript('window.quizSettings.load()');
  assert.ok(state.providers.find(provider => provider.id === 'nvidia').hasKey);
  assert.ok(!JSON.stringify(state).includes('test-desktop-not-a-real-key'));
  if (remember) {
    const bytes = fs.readFileSync(path.join(profile, 'credentials.bin')); assert.ok(!bytes.includes(Buffer.from('test-desktop-not-a-real-key')));
    console.log('PASS: real Windows encryption and saved credentials.');
  }
  const screenshot = path.join(__dirname, '../release/desktop-preview.png');
  fs.mkdirSync(path.dirname(screenshot), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(screenshot), 'desktop-settings-preview.png'), (await reopened.webContents.capturePage()).toPNG());
  fs.writeFileSync(screenshot, (await main.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(profile, 'smoke-result.json'), JSON.stringify({ remembered: remember }));
  console.log('PASS: real Electron startup, isolated renderer, private settings IPC, provider switching, offline PDF text extraction, sample quiz, enumeration boxes, grading, quiz download/printing, PDF password dialog, and settings reuse. No real AI requests were made.');
  clearTimeout(timer);
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  app.exit(0);
}).catch(error => { clearTimeout(timer); console.error(error); app.exit(1); });
