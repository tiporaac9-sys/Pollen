'use strict';
const STUDY_MODES = {
  quiz: { name: 'Quiz', action: 'Set up my quiz' },
  flashcards: { name: 'Memorize', action: 'Start memorizing' },
  notes: { name: 'Notes', action: 'Create my notes' },
  lesson: { name: 'Step-by-step lesson', action: 'Start my lesson' },
};
let appView = 'home', resumeView = 'configure', selectedStudyMode = 'quiz';
let sourceDocument = { name: 'Your study material', pages: 0 }, studyResult = null;
const studyRequestNotes = { flashcards: '', notes: '', lesson: '' };
let cardDeck = [], cardPosition = 0, cardFlipped = false, cardScores = new Map();
let lessonPosition = 0, lessonDrafts = [], lessonRevealed = new Set();

function setAppView(view) {
  appView = view; if (view !== 'home') resumeView = view;
  document.body.dataset.view = view;
  $('upload-screen').hidden = view !== 'home';
  $('page-layout').hidden = !['configure', 'practice'].includes(view);
  $('setup-panel').hidden = view !== 'configure';
  $('quiz-space').hidden = view !== 'practice';
  $('study-space').hidden = view !== 'study';
  $('hero').hidden = true; $('page-footer').hidden = view !== 'configure';
  $('page-layout').classList.toggle('practice-only', view === 'practice');
  $('edit-setup').hidden = view !== 'practice';
  const hasSource = Boolean($('source-text').value.trim());
  $('home-button').hidden = view === 'home';
  $('change-study-mode').hidden = !hasSource || view === 'home';
  $('document-name').hidden = !hasSource;
  $('resume-study').hidden = !hasSource;
}
function studySourceReady(name, pages = 0) {
  sourceDocument = { name, pages };
  resumeView = 'configure';
  $('document-name').textContent = '[PDF] ' + name;
  $('resume-study').hidden = false;
  showStudyPicker();
}
function selectStudyMode(mode) {
  if (!Object.hasOwn(STUDY_MODES, mode)) return;
  selectedStudyMode = mode;
  for (const id of Object.keys(STUDY_MODES)) $('mode-' + id).checked = id === mode;
  $('start-study').textContent = STUDY_MODES[mode].action;
  $('flashcard-count-field').hidden = mode !== 'flashcards';
}
function showStudyPicker() {
  if (busy) return;
  $('picker-file').textContent = '[PDF] ' + sourceDocument.name + (sourceDocument.pages ? ' | ' + sourceDocument.pages + ' page' + (sourceDocument.pages === 1 ? '' : 's') : '');
  status('study-picker-status', ''); selectStudyMode(selectedStudyMode);
  if (!$('study-mode-dialog').open) $('study-mode-dialog').showModal();
}
function closeStudyPicker() { if ($('study-mode-dialog').open) $('study-mode-dialog').close(); }
function askStudyRequest(mode, count) {
  $('request-title').textContent = 'Any requests for your ' + (mode === 'flashcards' ? 'flashcards' : mode === 'notes' ? 'notes' : 'lesson') + '?';
  $('request-summary').textContent = STUDY_MODES[mode].name + (mode === 'flashcards' ? ' | ' + count + ' cards' : '') + ' | ' + sourceDocument.name;
  $('request-note').value = studyRequestNotes[mode];
  $('request-help').textContent = 'Optional: mention the PDF pages, topics, or difficulty you want to focus on. Leave blank for balanced coverage. Up to 2,000 characters.';
  $('confirm-request').textContent = STUDY_MODES[mode].action;
  status('request-error', ''); document.body.classList.add('generating');
  return new Promise(resolve => { requestResolver = resolve; $('request-dialog').showModal(); });
}
async function startSelectedStudy() {
  if (busy) return;
  if (selectedStudyMode === 'quiz') {
    closeStudyPicker(); setAppView('configure'); $('settings-heading').focus(); return;
  }
  const mode = selectedStudyMode, text = $('source-text').value.trim(), count = Number($('flashcard-count').value);
  if (text.length < 80) { status('study-picker-status', 'This PDF needs a little more readable text. Review the extracted text in Quiz setup, or use a longer PDF.', true); return; }
  if (mode === 'flashcards' && (!Number.isSafeInteger(count) || count < 1 || count > 50)) { status('study-picker-status', 'Choose a whole number of 1 to 50 flashcards.', true); return; }
  closeStudyPicker(); setBusy(true);
  let message = '', succeeded = false;
  try {
    const requestNote = await askStudyRequest(mode, count);
    if (requestNote === null) { message = 'Canceled before contacting the AI. Your current work has been kept.'; return; }
    studyRequestNotes[mode] = requestNote;
    generationController = new AbortController(); openLoading(false);
    $('loading-title').textContent = mode === 'flashcards' ? 'Creating your flashcards' : mode === 'notes' ? 'Organizing your notes' : 'Building your lesson';
    const signal = generationController.signal;
    const response = await fetch('/api/session', { signal });
    if (!response.ok) throw Error('Could not connect to the study service. Reopen the app or restart your phone server.');
    const session = await response.json();
    if (!session.ready) throw Error(window.quizDesktop ? 'Open [=] AI settings to add your provider key, then try again.' : 'Restart your phone launcher and enter your provider key.');
    if (!session.studyModes) throw Error('Restart the app or phone server to enable the new study modes.');
    const request = { text, mode, requestNote, ...(mode === 'flashcards' ? { count } : {}) };
    if (session.provider === 'openrouter') request.model = $('openrouter-model').value || session.model;
    const generated = await fetch('/api/study', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Quiz-Token': session.token }, body: JSON.stringify(request), signal });
    if (!generated.ok) { const failure = await generated.json(); throw Error(failure.error || 'The study material could not be generated.'); }
    const result = await readAIStream(generated, text => { $('loading-message').textContent = text; });
    const material = result.study, key = mode === 'flashcards' ? 'cards' : mode === 'notes' ? 'sections' : 'steps';
    if (!material || material.mode !== mode || !Array.isArray(material[key]) || !material[key].length || (mode === 'flashcards' && material.cards.length !== count)) throw Error('The AI returned incomplete study material. Your previous work has been kept.');
    renderStudyMaterial(material); succeeded = true;
  } catch (error) {
    message = error.name === 'AbortError' ? 'Generation canceled. Requests already processed may still use provider quota.' : error instanceof TypeError ? 'Could not connect to your provider. Check your connection and keep the app or phone server running.' : error.message;
  } finally {
    generationController = null; closeLoading(); setBusy(false);
    if (succeeded) $('study-title').focus();
    else { showStudyPicker(); status('study-picker-status', message, !message.startsWith('Canceled')); }
  }
}
function renderStudyMaterial(material) {
  studyResult = material;
  $('study-kind').textContent = STUDY_MODES[material.mode].name;
  $('study-title').textContent = material.title; $('study-overview').textContent = material.overview;
  $('study-warning').textContent = material.warning; $('study-warning').hidden = !material.warning;
  $('study-copy-text').hidden = true; $('study-copy-text').value = ''; status('study-status', '');
  for (const mode of ['flashcards', 'notes', 'lesson']) $(mode === 'flashcards' ? 'flashcard-panel' : mode + '-panel').hidden = material.mode !== mode;
  if (material.mode === 'flashcards') { cardScores = new Map(); resetCardDeck(material.cards.map((card, i) => i)); }
  else if (material.mode === 'notes') {
    $('notes-content').replaceChildren();
    material.sections.forEach(section => {
      const article = el('article', undefined, 'study-section'); article.append(el('h2', section.heading));
      section.paragraphs.forEach(text => article.append(el('p', text)));
      if (section.bullets.length) { const list = el('ul'); section.bullets.forEach(text => list.append(el('li', text))); article.append(list); }
      $('notes-content').append(article);
    });
  } else { lessonPosition = 0; lessonDrafts = []; lessonRevealed = new Set(); renderLessonStep(); }
  setAppView('study');
}
function resetCardDeck(indices) { cardDeck = indices; cardPosition = 0; renderFlashcard(); }
function renderFlashcard() {
  cardFlipped = false; $('flashcard-summary').hidden = true;
  for (const id of ['flashcard', 'card-again', 'card-known', 'card-previous', 'card-next']) $(id).hidden = false;
  const card = studyResult.cards[cardDeck[cardPosition]];
  $('card-content').textContent = card.front; $('card-side').textContent = 'Question'; $('flashcard').classList.remove('answer');
  $('flashcard').setAttribute('aria-label', 'Show flashcard answer');
  $('card-position').textContent = 'Card ' + (cardPosition + 1) + ' of ' + cardDeck.length;
  $('card-score').textContent = [...cardScores.values()].filter(Boolean).length + ' known';
  $('card-progress').max = studyResult.cards.length; $('card-progress').value = cardScores.size;
  $('card-counter').textContent = (cardPosition + 1) + ' / ' + cardDeck.length;
  $('card-previous').disabled = cardPosition === 0;
  $('card-next').textContent = cardPosition === cardDeck.length - 1 ? 'Finish round [>]' : 'Next [>]';
}
function flipFlashcard() {
  if (!studyResult || studyResult.mode !== 'flashcards') return;
  cardFlipped = !cardFlipped;
  const card = studyResult.cards[cardDeck[cardPosition]];
  $('card-content').textContent = cardFlipped ? card.back : card.front; $('card-side').textContent = cardFlipped ? 'Answer' : 'Question';
  $('flashcard').classList.toggle('answer', cardFlipped); $('flashcard').setAttribute('aria-label', cardFlipped ? 'Show flashcard question' : 'Show flashcard answer');
}
function nextFlashcard(known) {
  if (!studyResult || studyResult.mode !== 'flashcards') return;
  const index = cardDeck[cardPosition];
  if (known !== undefined || !cardScores.has(index)) cardScores.set(index, known === true);
  if (cardPosition < cardDeck.length - 1) { cardPosition++; renderFlashcard(); return; }
  for (const id of ['flashcard', 'card-again', 'card-known', 'card-previous', 'card-next']) $(id).hidden = true;
  const knownCount = [...cardScores.values()].filter(Boolean).length, again = studyResult.cards.length - knownCount;
  $('card-summary').textContent = knownCount + ' of ' + studyResult.cards.length + ' cards marked known. ' + (again ? again + ' ready for another look.' : 'All cards marked known. Nice work.');
  $('card-score').textContent = knownCount + ' known'; $('card-progress').value = cardScores.size;
  $('review-cards').hidden = !again; $('flashcard-summary').hidden = false;
}
function renderLessonStep() {
  const step = studyResult.steps[lessonPosition];
  $('lesson-body').hidden = false; $('lesson-navigation').hidden = false; $('lesson-completion').hidden = true;
  $('lesson-position').textContent = 'Step ' + (lessonPosition + 1); $('lesson-count').textContent = studyResult.steps.length + ' steps';
  $('lesson-progress').max = studyResult.steps.length; $('lesson-progress').value = lessonPosition + 1;
  $('lesson-step-label').textContent = '[ ' + (lessonPosition + 1) + ' / ' + studyResult.steps.length + ' ]';
  $('lesson-heading').textContent = step.heading; $('lesson-explanation').textContent = step.explanation;
  $('lesson-example').textContent = step.example; $('lesson-example-wrap').hidden = !step.example;
  $('lesson-question').textContent = step.checkQuestion; $('lesson-answer').textContent = step.checkAnswer;
  $('lesson-response').value = lessonDrafts[lessonPosition] || '';
  $('lesson-answer-wrap').hidden = !lessonRevealed.has(lessonPosition); $('lesson-reveal').hidden = lessonRevealed.has(lessonPosition);
  $('lesson-previous').disabled = lessonPosition === 0; $('lesson-next').textContent = lessonPosition === studyResult.steps.length - 1 ? 'Finish lesson [x]' : 'Next step [>]';
}
function studyMaterialText() {
  if (!studyResult) return '';
  const result = studyResult, lines = [result.title, '', result.overview, ''];
  if (result.warning) lines.push('Note: ' + result.warning, '');
  if (result.mode === 'flashcards') result.cards.forEach((card, i) => lines.push((i + 1) + '. ' + card.front, 'Answer: ' + card.back, ''));
  else if (result.mode === 'notes') result.sections.forEach(section => lines.push(section.heading, '', ...section.paragraphs.flatMap(text => [text, '']), ...section.bullets.map(text => '- ' + text), ''));
  else result.steps.forEach((step, i) => lines.push('Step ' + (i + 1) + ': ' + step.heading, '', step.explanation, ...(step.example ? ['', 'Example: ' + step.example] : []), '', 'Check: ' + step.checkQuestion, 'Model answer: ' + step.checkAnswer, ''));
  return lines.join('\n').trim();
}
async function copyStudyMaterial() {
  const snapshot = studyResult, text = studyMaterialText(); if (!text) return;
  $('study-copy-text').hidden = true;
  try { if (!navigator.clipboard?.writeText) throw Error(); await navigator.clipboard.writeText(text); if (snapshot === studyResult) status('study-status', 'Copied all study material.'); }
  catch { if (snapshot !== studyResult) return; $('study-copy-text').value = text; $('study-copy-text').hidden = false; $('study-copy-text').focus(); $('study-copy-text').select(); status('study-status', 'Study material selected below. Press Ctrl+C or use Copy on your device.'); }
}
for (const mode of Object.keys(STUDY_MODES)) $('mode-' + mode).addEventListener('change', () => selectStudyMode(mode));
$('start-study').addEventListener('click', startSelectedStudy);
$('close-study-picker').addEventListener('click', closeStudyPicker);
$('study-mode-dialog').addEventListener('cancel', event => { event.preventDefault(); closeStudyPicker(); });
$('change-study-mode').addEventListener('click', showStudyPicker);
$('home-button').addEventListener('click', () => { if (!busy) setAppView('home'); });
$('resume-study').addEventListener('click', () => { if (!busy) setAppView(resumeView); });
$('flashcard').addEventListener('click', flipFlashcard);
$('card-known').addEventListener('click', () => nextFlashcard(true));
$('card-again').addEventListener('click', () => nextFlashcard(false));
$('card-next').addEventListener('click', () => nextFlashcard());
$('card-previous').addEventListener('click', () => { if (cardPosition > 0) { cardPosition--; renderFlashcard(); } });
$('review-cards').addEventListener('click', () => resetCardDeck(studyResult.cards.map((card, i) => i).filter(i => cardScores.get(i) !== true)));
$('restart-cards').addEventListener('click', () => { cardScores = new Map(); resetCardDeck(studyResult.cards.map((card, i) => i)); });
$('flashcard-panel').addEventListener('keydown', event => { if (event.key === 'ArrowRight' && !$('card-next').hidden) { event.preventDefault(); nextFlashcard(); } if (event.key === 'ArrowLeft' && cardPosition > 0) { event.preventDefault(); cardPosition--; renderFlashcard(); } });
$('lesson-response').addEventListener('input', () => { lessonDrafts[lessonPosition] = $('lesson-response').value; });
$('lesson-reveal').addEventListener('click', () => { lessonRevealed.add(lessonPosition); $('lesson-answer-wrap').hidden = false; $('lesson-reveal').hidden = true; });
$('lesson-previous').addEventListener('click', () => { if (lessonPosition > 0) { lessonPosition--; renderLessonStep(); } });
$('lesson-next').addEventListener('click', () => { if (lessonPosition < studyResult.steps.length - 1) { lessonPosition++; renderLessonStep(); } else { $('lesson-body').hidden = true; $('lesson-navigation').hidden = true; $('lesson-completion').hidden = false; } });
$('restart-lesson').addEventListener('click', () => { lessonPosition = 0; renderLessonStep(); });
$('study-copy').addEventListener('click', copyStudyMaterial);
$('study-print').addEventListener('click', () => { $('study-print-content').textContent = studyMaterialText(); window.print(); });
window.addEventListener('beforeprint', () => { $('study-print-content').textContent = studyMaterialText(); });
$('study-download').addEventListener('click', () => { const text = studyMaterialText(); if (!text) return; const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' })), link = el('a'); link.href = url; link.download = studyResult.mode + '-study-material.txt'; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); });
selectStudyMode('quiz'); setAppView('home');
