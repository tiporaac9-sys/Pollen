'use strict';
// Real Electron UI smoke test, isolated from the user's saved app settings.
const { app, BrowserWindow, dialog, safeStorage, Menu } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const profile = process.env.QUIZ_SMOKE_PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'topic-to-test-ui-'));
app.disableHardwareAcceleration();
app.setPath('userData', profile);
BrowserWindow.prototype.show = function () {};
dialog.showMessageBoxSync = () => 0;
const timer = setTimeout(() => { console.error('FAIL: Electron UI smoke test timed out.'); app.exit(1); }, 60000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function savePreview(window, name) {
  const directory = path.join(__dirname, '../release'); fs.mkdirSync(directory, { recursive: true });
  await window.webContents.capturePage(undefined, { stayAwake: true }); await pause(160);
  fs.writeFileSync(path.join(directory, name + '.png'), (await window.webContents.capturePage(undefined, { stayAwake: true })).toPNG());
}
async function until(get, description) {
  for (let i = 0; i < 300; i++) { const value = await get(); if (value) return value; await pause(100); }
  throw Error('Timed out: ' + description);
}
function fixturePdf() {
  const text = 'BT /F1 18 Tf 50 750 Td (Photosynthesis converts sunlight into chemical energy in plants. Chlorophyll is the green pigment that absorbs light.) Tj ET';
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
  const initialMain = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().startsWith('http://127.0.0.1:')), 'home window');
  await until(() => initialMain.webContents.executeJavaScript("document.body.dataset.view === 'home' && !document.getElementById('desktop-settings').hidden"), 'PDF-only landing');
  assert.equal(BrowserWindow.getAllWindows().length, 1, 'No settings or study chooser opens on launch');
  assert.equal(Menu.getApplicationMenu(), null, 'The native File/Edit/View/Help bar is removed');
  assert.equal(initialMain.isMenuBarVisible(), false);
  assert.equal(await initialMain.webContents.executeJavaScript("document.getElementById('page-layout').hidden"), true);
  assert.equal(app.getPath('userData'), profile, 'Rebranding preserves an explicitly supplied profile');
  assert.equal(await initialMain.webContents.executeJavaScript("document.title === 'Pollen' && document.querySelector('.brand').textContent === 'Pollen' && document.querySelector('#drop p').textContent === 'Turn dense pages into sweet results'"), true, 'The app uses the Pollen name and slogan');
  await until(() => initialMain.webContents.executeJavaScript("document.querySelector('.file-icon').naturalWidth > 0"), 'new PDF artwork');
  await savePreview(initialMain, 'home-preview');
  await initialMain.webContents.executeJavaScript('window.quizDesktop.openSettings()');
  const settings = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/settings.html')), 'settings window');
  await until(() => settings.webContents.executeJavaScript("document.getElementById('provider').options.length === 4"), 'provider choices');
  await until(() => settings.webContents.executeJavaScript("document.querySelector('.brand-icon').naturalWidth > 0"), 'settings app icon');
  assert.equal(await settings.webContents.executeJavaScript("(()=>{const input=document.getElementById('remember');input.checked=false;const marker=getComputedStyle(input,'::before');return marker.whiteSpace==='pre'&&parseFloat(marker.height)<=21})()"), true, 'Settings checkbox brackets stay on one line');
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
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('study-mode-dialog').open"), true, 'A successful PDF opens the study chooser');
  assert.equal(await main.webContents.executeJavaScript("[...document.querySelectorAll('.mode-art,.brand-icon')].every(image=>image.complete&&image.naturalWidth>0)"), true, 'All supplied icons load');
  assert.equal(await main.webContents.executeJavaScript("(()=>{const sizes=['quiz','flashcards','notes','lesson'].map(mode=>document.getElementById('mode-'+mode).parentElement.querySelector('.mode-art').getBoundingClientRect().height);return sizes.every(size=>size<=80)&&sizes[2]<sizes[0]})()"), true, 'The icons are compact and Notes is optically smaller');
  await savePreview(main, 'study-picker-preview');
  for (const [mode, action] of Object.entries({ quiz: 'Set up my quiz', flashcards: 'Start memorizing', notes: 'Create my notes', lesson: 'Start my lesson' })) {
    await main.webContents.executeJavaScript(`selectStudyMode('${mode}')`);
    assert.equal(await main.webContents.executeJavaScript("document.getElementById('start-study').textContent"), action);
  }
  await main.webContents.executeJavaScript("selectStudyMode('quiz');document.getElementById('start-study').click()");
  assert.equal(await main.webContents.executeJavaScript('document.body.dataset.view'), 'configure');
  assert.equal(await main.webContents.executeJavaScript("(()=>{const input=document.getElementById('enable-truefalse');input.checked=false;input.dispatchEvent(new Event('change'));const marker=getComputedStyle(input,'::before');return marker.whiteSpace==='pre'&&parseFloat(marker.height)<=24})()"), true, 'An unchecked ASCII marker stays on one line');
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('openrouter-settings') === null && document.getElementById('openrouter-model') === null"), true, 'The duplicate model picker is removed from quiz setup');
  assert.equal(await main.webContents.executeJavaScript("(()=>{const selected=document.querySelector('.type.active'),unselected=document.getElementById('enable-truefalse').closest('.type');return getComputedStyle(selected).backgroundColor==='rgb(23, 23, 23)'&&getComputedStyle(selected).color==='rgb(255, 255, 255)'&&getComputedStyle(selected.querySelector('input[type=checkbox]')).color==='rgb(255, 255, 255)'&&getComputedStyle(unselected).backgroundColor!==getComputedStyle(selected).backgroundColor})()"), true, 'Selected question types have dark cards and white text with distinct unselected cards');
  await savePreview(main, 'quiz-setup-preview');
  assert.equal(await main.webContents.executeJavaScript("['home-button','change-study-mode'].every(id=>{const button=document.getElementById(id),style=getComputedStyle(button);return button.getBoundingClientRect().height>=44&&style.borderTopStyle==='solid'&&parseFloat(style.borderTopWidth)>=1})"), true, 'New PDF and Study mode are prominent touch-sized buttons');
  await main.webContents.executeJavaScript('window.confirm = () => true; void 0');
  await main.webContents.executeJavaScript("document.getElementById('try-example').click()");
  assert.equal(await main.webContents.executeJavaScript("document.querySelectorAll('.question').length"), 4);
  assert.equal(await main.webContents.executeJavaScript("document.querySelectorAll('.enum-item input').length"), 3);
  assert.equal(await main.webContents.executeJavaScript("[...document.querySelectorAll('#answers input[type=radio],#include-key')].every(input=>{const marker=getComputedStyle(input,'::before');return marker.whiteSpace==='pre'&&parseFloat(marker.height)<=24})"), true, 'Answer parentheses and print-option brackets stay on one line');
  await savePreview(main, 'quiz-markers-preview');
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
  // Exercise the new modes through the actual chooser/request UI with mock AI output.
  const materials = {
    flashcards: { mode: 'flashcards', title: 'A little daily recall', overview: 'Practice the ideas in your PDF.', warning: '', cards: [{ front: 'Which pigment absorbs light?', back: 'Chlorophyll.' }, { front: 'What process converts sunlight?', back: 'Photosynthesis.' }] },
    notes: { mode: 'notes', title: 'Your notes, made clearer', overview: 'The main ideas from the source.', warning: '', sections: [{ heading: 'How plants use light', paragraphs: ['Photosynthesis converts sunlight into chemical energy.'], bullets: ['Chlorophyll absorbs light.', '<img src=x onerror="window.studyInjected=true">'] }] },
    lesson: { mode: 'lesson', title: 'One idea at a time', overview: 'Learn the concepts in two short steps.', warning: '', steps: [{ heading: 'Start with sunlight', explanation: 'Photosynthesis converts sunlight into chemical energy.', example: '', checkQuestion: 'Name the process.', checkAnswer: 'Photosynthesis.' }, { heading: 'Meet chlorophyll', explanation: 'Chlorophyll is the green pigment that absorbs light.', example: 'Your notes describe chlorophyll as a light-absorbing pigment.', checkQuestion: 'Which pigment absorbs light?', checkAnswer: 'Chlorophyll.' }] },
  };
  await main.webContents.executeJavaScript(`window.__studyFixtures=${JSON.stringify(materials)};window.__studyRequests=[];window.__originalFetch=window.fetch.bind(window);window.fetch=async(url,options)=>{if(url!=='/api/study')return window.__originalFetch(url,options);const request=JSON.parse(options.body);window.__studyRequests.push(request);if(window.__failStudy)return new Response(JSON.stringify({error:'Provider unavailable for this test.'}),{status:502});if(window.__holdStudy)return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Canceled','AbortError')),{once:true}));return new Response(JSON.stringify({event:'complete',study:window.__studyFixtures[request.mode]})+'\\n');};Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.__copiedStudy=text;}}});void 0;`);
  async function choose(mode, confirm = true) {
    await main.webContents.executeJavaScript(`showStudyPicker();selectStudyMode('${mode}');document.getElementById('flashcard-count').value='2';void startSelectedStudy();`);
    await until(() => main.webContents.executeJavaScript("document.getElementById('request-dialog').open"), 'study request note');
    if (confirm) await main.webContents.executeJavaScript("document.getElementById('request-note').value='Focus on the key concepts.';document.getElementById('request-form').requestSubmit()");
  }
  await choose('flashcards');
  await until(() => main.webContents.executeJavaScript("document.body.dataset.view==='study' && studyResult.mode==='flashcards'"), 'flashcards');
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('card-content').textContent"), materials.flashcards.cards[0].front);
  await main.webContents.executeJavaScript("document.getElementById('flashcard').click()");
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('card-content').textContent"), materials.flashcards.cards[0].back);
  await savePreview(main, 'flashcards-preview');
  await main.webContents.executeJavaScript("document.getElementById('card-known').click();document.getElementById('card-again').click()");
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('flashcard-summary').hidden"), false);
  await main.webContents.executeJavaScript("document.getElementById('review-cards').click()");
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('card-counter').textContent"), '1 / 1');
  await choose('notes');
  await until(() => main.webContents.executeJavaScript("studyResult.mode==='notes' && !busy"), 'study notes');
  assert.equal(await main.webContents.executeJavaScript("document.querySelectorAll('#notes-content img').length"), 0, 'Untrusted AI text cannot become HTML');
  assert.equal(await main.webContents.executeJavaScript('window.studyInjected'), undefined);
  const notesPdf = await main.webContents.printToPDF({ printBackground: true });
  assert.equal(notesPdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok((await main.webContents.executeJavaScript("document.getElementById('study-print-content').textContent")).includes('Chlorophyll absorbs light.'), 'Native print also prepares the complete study material');
  await main.webContents.executeJavaScript('copyStudyMaterial()');
  assert.ok((await main.webContents.executeJavaScript('window.__copiedStudy')).includes('Chlorophyll absorbs light.'));
  await main.webContents.executeJavaScript("navigator.clipboard.writeText=async()=>{throw Error('unavailable')};void 0;");
  await main.webContents.executeJavaScript('copyStudyMaterial()');
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('study-copy-text').hidden"), false);
  await main.webContents.executeJavaScript("document.getElementById('study-copy-text').hidden=true;void 0;");
  await savePreview(main, 'notes-preview');
  await choose('lesson');
  await until(() => main.webContents.executeJavaScript("studyResult.mode==='lesson' && !busy"), 'step-by-step lesson');
  await main.webContents.executeJavaScript("document.getElementById('lesson-response').value='Photosynthesis';document.getElementById('lesson-response').dispatchEvent(new Event('input'));document.getElementById('lesson-reveal').click();document.getElementById('lesson-next').click();document.getElementById('lesson-previous').click()");
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('lesson-response').value"), 'Photosynthesis');
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('lesson-answer-wrap').hidden"), false);
  await savePreview(main, 'lesson-preview');
  await main.webContents.executeJavaScript("document.getElementById('lesson-next').click();document.getElementById('lesson-next').click()");
  assert.equal(await main.webContents.executeJavaScript("document.getElementById('lesson-completion').hidden"), false);
  const beforeCancel = await main.webContents.executeJavaScript('window.__studyRequests.length');
  await choose('notes', false);
  await main.webContents.executeJavaScript("document.getElementById('cancel-request').click()");
  await until(() => main.webContents.executeJavaScript("document.getElementById('study-mode-dialog').open && !busy"), 'canceled study request');
  assert.equal(await main.webContents.executeJavaScript('window.__studyRequests.length'), beforeCancel, 'Canceling preferences makes no AI request');
  await main.webContents.executeJavaScript('closeStudyPicker();window.__failStudy=true;void 0;');
  await choose('notes');
  await until(() => main.webContents.executeJavaScript("document.getElementById('study-picker-status').textContent.includes('Provider unavailable')"), 'provider error');
  assert.equal(await main.webContents.executeJavaScript('studyResult.mode'), 'lesson', 'Failed generation preserves the previous lesson');
  assert.equal(await main.webContents.executeJavaScript("(()=>{const source=document.getElementById('source-text'),value=source.value;source.value='';currentQuiz=[];const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);source.value=value;return event.defaultPrevented})()"), true, 'Study results remain protected even if the source field is cleared');
  await main.webContents.executeJavaScript('closeStudyPicker();window.__failStudy=false;window.__holdStudy=true;void 0;');
  await choose('notes');
  await until(() => main.webContents.executeJavaScript("document.getElementById('generation-dialog').open"), 'study loading screen');
  await main.webContents.executeJavaScript("document.getElementById('cancel-loading').click()");
  await until(() => main.webContents.executeJavaScript("document.getElementById('study-picker-status').textContent.includes('Generation canceled')"), 'canceled generation');
  await main.webContents.executeJavaScript('closeStudyPicker();window.__holdStudy=false;void 0;');
  const monochrome = await main.webContents.executeJavaScript("[...document.querySelectorAll('body,header,button,input,textarea,select,.mode-card,.card,.notice')].every(node=>['color','backgroundColor','borderTopColor'].every(key=>{const rgb=getComputedStyle(node)[key].match(/[0-9.]+/g);return !rgb||rgb.length<3||rgb[0]===rgb[1]&&rgb[1]===rgb[2]}))");
  assert.equal(monochrome, true, 'The entire app uses grayscale colors');
  await main.webContents.executeJavaScript('setAppView("home");void 0;');
  main.setMinimumSize(350, 500); main.setContentSize(390, 844);
  await main.webContents.executeJavaScript('showStudyPicker();void 0;');
  await savePreview(main, 'mobile-picker-preview');
  assert.equal(await main.webContents.executeJavaScript('document.documentElement.scrollWidth <= window.innerWidth'), true, 'Phone layout has no horizontal overflow');
  await main.webContents.executeJavaScript('closeStudyPicker();void 0;');
  main.setContentSize(1244, 815);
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
  console.log('PASS: PDF-only home, study chooser/actions, flashcards/review, notes/copy fallback, lesson drafts/self-checks, cancellation/error recovery, grayscale desktop/mobile layout, original quiz/printing/downloads, encryption, and saved settings. AI output was mocked; no real AI requests were made.');
  clearTimeout(timer);
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  app.exit(0);
}).catch(error => { clearTimeout(timer); console.error(error); app.exit(1); });
