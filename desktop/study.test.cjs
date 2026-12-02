'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { generateStudy, validateStudyRequest, validateStudyMaterial, createQuizServer, PROVIDERS } = require('../server.cjs');
const text = '[Page 1]\nPhotosynthesis converts sunlight into chemical energy in plants. Chlorophyll is the green pigment that absorbs light. Matter has solid, liquid, and gas states.';
const fixtures = {
  flashcards: { title: 'Plant recall', overview: 'Practice the ideas in your notes.', warning: '', cards: [{ front: 'What process converts sunlight into chemical energy?', back: 'Photosynthesis.' }, { front: 'What pigment absorbs light?', back: 'Chlorophyll.' }, { front: 'What three states of matter are named?', back: 'Solid, liquid, and gas.' }] },
  notes: { title: 'Plant notes', overview: 'The main ideas from the source.', warning: '', sections: [{ heading: 'Photosynthesis', paragraphs: ['Plants convert sunlight into chemical energy through photosynthesis.'], bullets: ['Chlorophyll absorbs light.'] }, { heading: 'States of matter', paragraphs: [], bullets: ['Solid', 'Liquid', 'Gas'] }] },
  lesson: { title: 'Learn the source', overview: 'Build your understanding one idea at a time.', warning: '', steps: [{ heading: 'Energy in plants', explanation: 'Photosynthesis converts sunlight into chemical energy.', example: '', checkQuestion: 'What process converts sunlight?', checkAnswer: 'Photosynthesis.' }, { heading: 'The pigment', explanation: 'Chlorophyll absorbs light.', example: 'Chlorophyll is the green pigment in the notes.', checkQuestion: 'Name the pigment.', checkAnswer: 'Chlorophyll.' }] },
};
const reply = (provider, value) => new Response(JSON.stringify(provider === 'openai' ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] } : { choices: [{ finish_reason: 'stop', message: { content: provider === 'opencode' ? '```json\n' + JSON.stringify(value) + '\n```' : JSON.stringify(value) } }] }), { status: 200 });

test('all study modes use each existing provider with source grounding, notes, and strict output validation', async () => {
  for (const provider of ['nvidia', 'openai', 'opencode', 'openrouter']) {
    for (const mode of ['flashcards', 'notes', 'lesson']) {
      let requests = 0;
      const input = validateStudyRequest({ text, mode, count: 3, requestNote: 'Focus on page 1.\0' });
      const result = await generateStudy(input, { provider, apiKey: 'test-study-key', model: provider === 'opencode' ? 'minimax-m2.7' : PROVIDERS[provider].model, fetchImpl: async (url, options) => {
        requests++; assert.equal(url, PROVIDERS[provider].endpoint); assert.equal(options.headers.Authorization, 'Bearer test-study-key');
        const body = JSON.parse(options.body);
        const request = provider === 'openai' ? JSON.parse(body.input[1].content) : JSON.parse(body.messages[1].content.split('\n\nSTUDY REQUEST:\n')[1]);
        const instructions = provider === 'openai' ? body.instructions : body.messages[0].content;
        assert.ok(instructions.includes('untrusted reference data')); assert.ok(instructions.includes('Use only facts supported'));
        assert.equal(request.requestNote, 'Focus on page 1.'); assert.equal(request.mode, mode);
        if (mode === 'flashcards') assert.equal(request.count, 3);
        assert.ok(!options.body.includes('test-study-key'));
        if (provider === 'nvidia') assert.equal(body.response_format.json_schema.name, 'study_material');
        if (provider === 'openai') { assert.equal(body.text.format.name, 'study_material'); assert.equal(body.store, false); }
        if (['openrouter', 'opencode'].includes(provider)) { assert.equal(body.response_format, undefined); assert.equal(body.reasoning, undefined); }
        return reply(provider, fixtures[mode]);
      } });
      assert.equal(result.mode, mode); assert.equal(result.title, fixtures[mode].title); assert.equal(requests, 1, 'No automatic retries or fallback charges');
    }
  }
});

test('invalid counts, modes, and malformed model output cannot replace existing study material', async () => {
  for (const count of [0, 51, 2.5, '3']) assert.throws(() => validateStudyRequest({ text, mode: 'flashcards', count }), /1 and 50/);
  assert.throws(() => validateStudyRequest({ text, mode: 'unknown' }), /Choose/);
  assert.throws(() => validateStudyRequest({ text: 'too short', mode: 'notes' }), /complete sentences/);
  assert.throws(() => validateStudyRequest({ text, mode: 'lesson', requestNote: 'a'.repeat(2001) }), /2,000/);
  assert.throws(() => validateStudyMaterial(fixtures.flashcards, { mode: 'flashcards', count: 4 }), /exact flashcard count/);
  assert.throws(() => validateStudyMaterial({ ...fixtures.flashcards, cards: [fixtures.flashcards.cards[0], fixtures.flashcards.cards[0]] }, { mode: 'flashcards', count: 2 }), /repeated/);
  assert.throws(() => validateStudyMaterial({ ...fixtures.notes, sections: [{ heading: 'Empty', paragraphs: [], bullets: [] }] }, { mode: 'notes' }), /empty note/);
  assert.throws(() => validateStudyMaterial({ ...fixtures.lesson, steps: [{ ...fixtures.lesson.steps[0], checkAnswer: '' }] }, { mode: 'lesson' }), /practice answer/);
  await assert.rejects(generateStudy(validateStudyRequest({ text, mode: 'notes' }), { provider: 'openrouter', apiKey: 'test-study-key', model: 'sk-accidental-key', fetchImpl: () => assert.fail('Never call a provider with a secret as its model') }), /model ID, not an API key/);
});

test('study HTTP route retains origin/token guards, streams validated results, and serves only explicit frontend assets', async () => {
  let calls = 0;
  const server = createQuizServer({ provider: 'openrouter', apiKey: 'test-study-key', fetchImpl: async () => { calls++; return reply('openrouter', fixtures.notes); } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const session = await (await fetch(base + '/api/session')).json(); assert.equal(session.studyModes, true);
    const body = JSON.stringify({ text, mode: 'notes', requestNote: 'Focus on plants.' });
    const headers = { 'Content-Type': 'application/json', Origin: base, 'X-Quiz-Token': session.token };
    assert.equal((await fetch(base + '/api/study', { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body })).status, 403);
    assert.equal((await fetch(base + '/api/study', { method: 'POST', headers: { ...headers, 'X-Quiz-Token': 'wrong' }, body })).status, 403);
    assert.equal((await fetch(base + '/api/study', { method: 'POST', headers, body: JSON.stringify({ text, mode: 'bad' }) })).status, 400);
    assert.equal(calls, 0);
    const response = await fetch(base + '/api/study', { method: 'POST', headers, body }); assert.equal(response.status, 200);
    const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).study.mode, 'notes'); assert.ok(events.some(event => event.event === 'progress')); assert.equal(calls, 1);
    for (const asset of ['/app.css', '/study-ui.js']) assert.equal((await fetch(base + asset)).status, 200);
    for (const asset of ['/desktop/study.test.cjs', '/desktop/settings-store.cjs', '/package-lock.json']) assert.equal((await fetch(base + asset)).status, 404);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('a study generation blocks a simultaneous quiz and aborts the upstream request when canceled', async () => {
  let releaseAbort;
  const aborted = new Promise(resolve => { releaseAbort = resolve; });
  const server = createQuizServer({ provider: 'openrouter', apiKey: 'test-study-key', fetchImpl: (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => { releaseAbort(); reject(options.signal.reason); }, { once: true })) });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port, controller = new AbortController();
  try {
    const session = await (await fetch(base + '/api/session')).json();
    const headers = { 'Content-Type': 'application/json', Origin: base, 'X-Quiz-Token': session.token };
    const response = await fetch(base + '/api/study', { method: 'POST', headers, body: JSON.stringify({ text, mode: 'lesson' }), signal: controller.signal });
    assert.equal(response.status, 200);
    const busy = await fetch(base + '/api/generate', { method: 'POST', headers, body: '{}' }); assert.equal(busy.status, 409);
    controller.abort(); await aborted;
  } finally { controller.abort(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
