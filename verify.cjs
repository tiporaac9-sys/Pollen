'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createQuizServer, generateAI, validateModel, validateRequest, validateQuestions, responseSchema, DEFAULT_MODEL, NVIDIA_MODEL } = require('./server.cjs');
const { validatePhoneAccess, startPhoneSharing, stopPhoneSharing } = require('./phone.cjs');

const html = fs.readFileSync(__dirname + '/pdf-quiz.html', 'utf8');
const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>')) + '\n' + fs.readFileSync(__dirname + '/study-ui.js', 'utf8');
new vm.Script(script);
const core = vm.createContext({ Intl });
vm.runInContext(script.split('// UI:')[0] + ';globalThis.e={grade,hasResponse,isResponseComplete,SAMPLE,DEMO};', core);
const { grade, hasResponse, isResponseComplete, SAMPLE, DEMO } = core.e;
const types = ['identification', 'truefalse', 'enumeration', 'multiple'];
const counts = { identification: 30, truefalse: 5, enumeration: 5, multiple: 15 };
const source = '[Page 1]\n' + Array.from({ length: 80 }, (_, i) => `Concept ${i + 1} is a named study topic with reference number ${i + 1}.\nTopic ${i + 1} includes item ${i + 1} A, item ${i + 1} B, and item ${i + 1} C.`).join('\n');
const input = validateRequest({ text: source, counts });
let calls = 0;
const fakeKey = 'test-not-a-real-key';
async function mockOpenAI(url, options) {
  calls++;
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(options.headers.Authorization, 'Bearer ' + fakeKey);
  const body = JSON.parse(options.body);
  assert.equal(body.model, DEFAULT_MODEL);
  assert.equal(body.store, false);
  assert.equal(body.text.format.type, 'json_schema');
  assert.equal(body.text.format.strict, true);
  assert.ok(!options.body.includes(fakeKey));
  const request = JSON.parse(body.input[1].content);
  return new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(fixtureQuestions(request)) }] }] }), { status: 200 });
}
function fixtureQuestions(request) {
  let index = request.priorQuestions.length;
  const questions = [];
  for (const type of types) for (let i = 0; i < request.requestedCounts[type]; i++) {
    const n = ++index;
    const q = { type, prompt: `Which concept corresponds to reference number ${n} in the study notes?`, answers: ['Concept ' + n], options: [], explanation: `The notes explicitly associate concept ${n} with reference number ${n}.`, sourcePage: 1, sourceExcerpt: `Concept ${n} is a named study topic with reference number ${n}.` };
    if (type === 'truefalse') { q.prompt = `Concept ${n} is associated with reference number ${n} in the study notes.`; q.answers = ['True']; q.options = ['True', 'False']; }
    if (type === 'multiple') q.options = ['Concept ' + n, 'Alternative A', 'Alternative B', 'Alternative C'];
    if (type === 'enumeration') { q.prompt = `List the 3 items associated with topic ${n} in the study notes.`; q.answers = [`item ${n} A`, `item ${n} B`, `item ${n} C`]; q.sourceExcerpt = `Topic ${n} includes item ${n} A, item ${n} B, and item ${n} C.`; }
    questions.push(q);
  }
  return { questions, warning: '' };
}
let nimCalls = 0;
async function mockNVIDIA(url, options) {
  nimCalls++;
  assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions', 'NVIDIA credentials go only to NVIDIA');
  assert.equal(options.headers.Authorization, 'Bearer ' + fakeKey);
  const body = JSON.parse(options.body);
  assert.equal(body.model, NVIDIA_MODEL);
  assert.equal(body.stream, false);
  assert.equal(body.max_tokens, 24000);
  assert.equal(body.reasoning_effort, 'low');
  assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.strict, true);
  for (const field of ['input', 'instructions', 'store', 'max_output_tokens']) assert.ok(!(field in body), 'NVIDIA receives its own request format');
  const marker = '\n\nQUIZ REQUEST:\n';
  const request = JSON.parse(body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length));
  return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(fixtureQuestions(request)), reasoning_content: 'This separate field must not be parsed as the answer.' } }] }));
}
const openCodeSessions = [];
const routerBodies = [];
const routerCatalog = { data: [
  { id: 'test/quiz:free', name: 'Free quiz model', pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, top_provider: { max_completion_tokens: 8192 } },
  { id: 'test/paid', name: 'Paid quiz model', pricing: { prompt: '0.01', completion: '0.02' }, top_provider: { max_completion_tokens: 4096 } },
  { id: 'test/unknown-price', name: 'Unknown price model' },
  { id: 'test/blank-price', name: 'Blank price model', pricing: { prompt: '', completion: '' } },
  { id: 'test/request-fee', name: 'Per-request fee model', pricing: { prompt: '0', completion: '0', request: '0.01' } },
  { id: 'sk-or-v1-test-credential', name: 'Invalid model ID' },
  { id: 'test/image', architecture: { output_modalities: ['image'] } },
  { id: 'test/embedding', architecture: { output_modalities: ['embeddings'] } },
] };
async function mockOpenRouter(url, options) {
  if (url === 'https://openrouter.ai/api/v1/models') {
    assert.ok(!options.headers.Authorization, 'The public catalog is fetched without the private key');
    return new Response(JSON.stringify(routerCatalog));
  }
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions', 'OpenRouter credentials go only to OpenRouter');
  assert.equal(options.headers.Authorization, 'Bearer ' + fakeKey);
  assert.ok(!options.headers['x-opencode-session']);
  const body = JSON.parse(options.body); routerBodies.push(body);
  assert.ok(['openrouter/free', 'test/quiz:free', 'test/paid'].includes(body.model));
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
  assert.ok(!options.body.includes(fakeKey));
  const marker = '\n\nQUIZ REQUEST:\n';
  const request = JSON.parse(body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length));
  return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '```json\n' + JSON.stringify(fixtureQuestions(request)) + '\n```' } }] }));
}
async function mockOpenCode(url, options) {
  assert.equal(url, 'https://opencode.ai/inference/openai/v1/chat/completions', 'OpenCode keys are routed only to the documented OpenCode endpoint');
  assert.equal(options.headers.Authorization, 'Bearer ' + fakeKey);
  assert.equal(options.headers['User-Agent'], 'topic-to-test/1.0');
  assert.match(options.headers['x-opencode-session'], /^ses_[a-f0-9]{32}$/);
  openCodeSessions.push(options.headers['x-opencode-session']);
  const body = JSON.parse(options.body);
  assert.equal(body.model, 'minimax-m2.7');
  assert.equal(body.stream, false);
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'stream']);
  assert.ok(body.messages[0].content.includes('conforming to this JSON Schema'));
  assert.ok(!options.body.includes(fakeKey));
  const marker = '\n\nQUIZ REQUEST:\n';
  const request = JSON.parse(body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length));
  return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '```json\n' + JSON.stringify(fixtureQuestions(request)) + '\n```' } }] }));
}

async function main() {
  const focusRequestNote = 'Focus on chapters 2 and 4; use practical examples.';
  assert.equal(validateRequest({ text: SAMPLE, counts: { identification: 1 } }).requestNote, '');
  assert.equal(validateRequest({ text: SAMPLE, counts: { identification: 1 }, requestNote: ' \nFocus on UML.\u0000 ' }).requestNote, 'Focus on UML.');
  assert.equal(validateRequest({ text: SAMPLE, counts: { identification: 1 }, requestNote: 'a'.repeat(2000) }).requestNote.length, 2000);
  for (const requestNote of [null, {}, [], 42, 'a'.repeat(2001)]) assert.throws(() => validateRequest({ text: SAMPLE, counts: { identification: 1 }, requestNote }), /2,000 characters/);
  const phone = { origin: 'https://quiz-pc.example-tail.ts.net:8443', user: 'owner@example.test' };
  assert.equal(validatePhoneAccess(phone).host, 'quiz-pc.example-tail.ts.net:8443');
  for (const origin of ['http://quiz-pc.example-tail.ts.net:8443', 'https://evil.example:8443', 'https://quiz-pc.example-tail.ts.net', phone.origin + '/path', phone.origin + '?a=b', phone.origin + '#a', 'https://user:password@quiz-pc.example-tail.ts.net:8443']) assert.throws(() => validatePhoneAccess({ ...phone, origin }));
  assert.throws(() => validatePhoneAccess({ origin: phone.origin, user: '' }));
  let sharing = false; const phoneCommands = [];
  const mockTailscale = async (cli, args, options) => {
    phoneCommands.push(args); assert.equal(options.windowsHide, true);
    for (const name of ['OPENAI_API_KEY', 'NVIDIA_API_KEY', 'OPENCODE_API_KEY', 'OPENROUTER_API_KEY']) assert.equal(Object.hasOwn(options.env, name), false, 'The networking helper never receives AI credentials');
    if (args.includes('--json')) return { stdout: JSON.stringify({ TCP: sharing ? { '8443': { HTTPS: true } } : {}, Web: { 'other.example-tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } }, ...(sharing ? { 'quiz-pc.example-tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8795' } } } } : {}) } }) };
    if (args.includes('--bg')) sharing = true;
    if (args.includes('off')) sharing = false;
    return { stdout: '' };
  };
  assert.equal(await startPhoneSharing(phone, 'tailscale-test.exe', mockTailscale), phone.origin);
  assert.deepEqual(phoneCommands[1], ['serve', '--bg', '--https=8443', 'http://127.0.0.1:8795']);
  await stopPhoneSharing('tailscale-test.exe', mockTailscale);
  assert.deepEqual(phoneCommands.at(-1), ['serve', '--https=8443', 'off']);
  assert.equal(sharing, false);
  for (const config of [
    { Web: { 'quiz-pc.example-tail.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } },
    { AllowFunnel: { 'quiz-pc.example-tail.ts.net:8443': true } },
    { TCP: { '8443': { TCPForward: '127.0.0.1:5000' } } },
  ]) {
    let modified = false;
    await assert.rejects(startPhoneSharing(phone, 'tailscale-test.exe', async (cli, args) => { if (!args.includes('--json')) modified = true; return { stdout: JSON.stringify(config) }; }), /8443/);
    assert.equal(modified, false, 'Other services and public Funnel configurations are never overwritten');
  }
  const secretModels = ['oc_sk_test_only_123456789', 'sk-proj-test-only-123456789', 'nvapi-test-only-123456789', 'sk-or-v1-test-only-123456789', fakeKey];
  for (const provider of ['opencode', 'nvidia', 'openai', 'openrouter']) for (const model of secretModels) {
    const safeRejection = error => error.status === 400 && /model ID, not an API key/.test(error.message) && !String(error).includes(model);
    assert.throws(() => createQuizServer({ apiKey: fakeKey, provider, model }), safeRejection, 'Reject credentials before they can become session metadata');
    await assert.rejects(generateAI(input, { apiKey: fakeKey, provider, model, fetchImpl: () => assert.fail('A key in the model field must never reach the provider') }), safeRejection);
  }
  for (const model of ['', null, 123, 'not a model', 'x'.repeat(201), 'Bearer oc_sk_test_only']) {
    assert.throws(() => validateModel(model, 'opencode', fakeKey), /OPENCODE_MODEL/);
  }
  assert.equal(validateModel('  minimax-m2.7  ', 'opencode', fakeKey), 'minimax-m2.7');
  assert.equal(validateModel(NVIDIA_MODEL, 'nvidia', fakeKey), NVIDIA_MODEL);
  assert.equal(validateModel('ft:gpt-model:org:custom-model', 'openai', fakeKey), 'ft:gpt-model:org:custom-model');
  const cli = require('node:child_process').spawnSync(process.execPath, [__dirname + '/server.cjs'], {
    env: { ...process.env, QUIZ_PROVIDER: 'opencode', OPENCODE_API_KEY: fakeKey, OPENCODE_MODEL: secretModels[0] },
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.equal(cli.status, 1, 'Invalid configuration exits before listening');
  assert.match(cli.stderr, /model ID, not an API key/);
  assert.ok(!(cli.stdout + cli.stderr).includes(secretModels[0]), 'CLI diagnostics must never echo a rejected credential');
  assert.ok(!cli.stderr.includes('at validateModel'), 'Startup errors omit stack traces');
  const quiz = await generateAI(input, { apiKey: fakeKey, fetchImpl: mockOpenAI });
  assert.equal(quiz.length, 55); assert.equal(calls, 3, 'Large quizzes are split into bounded batches');
  assert.deepEqual([...new Set(quiz.map(q => q.type))], types);
  for (const type of types) assert.equal(quiz.filter(q => q.type === type).length, counts[type]);
  const nimQuiz = await generateAI(input, { apiKey: fakeKey, provider: 'nvidia', fetchImpl: mockNVIDIA });
  assert.equal(nimQuiz.length, 55); assert.equal(nimCalls, 3);
  assert.deepEqual([...new Set(nimQuiz.map(q => q.type))], types);
  for (const type of types) assert.equal(nimQuiz.filter(q => q.type === type).length, counts[type]);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'nvidia', fetchImpl: async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] })) }), /incomplete/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'nvidia', fetchImpl: async () => new Response('{}', { status: 401 }) }), /NVIDIA NIM rejected/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'nvidia', fetchImpl: async () => new Response('{}', { status: 429 }) }), /NVIDIA NIM reported a rate/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'nvidia', fetchImpl: async () => new Response('{}', { status: 422 }) }), /NVIDIA NIM rejected/);
  assert.throws(() => createQuizServer({ provider: 'unrecognized' }), /Choose NVIDIA NIM, OpenAI, OpenCode, or OpenRouter/);
  assert.throws(() => createQuizServer({ apiKey: fakeKey, provider: 'opencode' }), /OPENCODE_MODEL/, 'OpenCode never silently selects a paid model');
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'opencode', fetchImpl: () => assert.fail('No request without an explicit model') }), /OPENCODE_MODEL/);
  const openCodeQuiz = await generateAI(input, { apiKey: fakeKey, provider: 'opencode', model: 'minimax-m2.7', fetchImpl: mockOpenCode });
  assert.equal(openCodeQuiz.length, 55);
  assert.equal(openCodeSessions.length, 3);
  assert.equal(new Set(openCodeSessions).size, 1, 'All batches in one quiz share an OpenCode session ID');
  for (const type of types) assert.equal(openCodeQuiz.filter(q => q.type === type).length, counts[type]);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'opencode', model: 'big-pickle', fetchImpl: async () => new Response('{}', { status: 403 }) }), /free chat models are restricted/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'opencode', model: 'minimax-m2.7', fetchImpl: async () => new Response('{}', { status: 401 }) }), /OpenCode Console rejected the API key/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, provider: 'opencode', model: 'minimax-m2.7', fetchImpl: async () => new Response('{}', { status: 402 }) }), /OpenCode Console reports no available quota/);
  const routerQuiz = await generateAI(input, { apiKey: fakeKey, provider: 'openrouter', fetchImpl: mockOpenRouter });
  assert.equal(routerQuiz.length, 55); assert.equal(routerBodies.length, 3);
  assert.ok(routerBodies.every(body => body.model === 'openrouter/free'), 'OpenRouter defaults to the free router in every batch');
  for (const status of [400, 401, 402, 403, 404, 422, 429, 503]) await assert.rejects(generateAI(input, {
    apiKey: fakeKey, provider: 'openrouter', fetchImpl: async () => new Response(JSON.stringify({ error: { message: secretModels[3] } }), { status }),
  }), error => error.message.includes('OpenRouter') && !error.message.includes(secretModels[3]) && !/reasoning settings/.test(error.message));
  for (const status of [400, 422]) await assert.rejects(generateAI(input, {
    apiKey: fakeKey, provider: 'opencode', model: 'minimax-m2.7',
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: secretModels[0] } }), { status }),
  }), error => /OPENCODE_MODEL contains a model ID/.test(error.message) && !/reasoning|structured JSON/.test(error.message) && !error.message.includes(secretModels[0]));
  for (const q of quiz) {
    assert.equal(grade(q, q.answer).points, q.type === 'enumeration' ? q.answer.length : 1);
    assert.equal(grade(q, q.answer).maxPoints, q.type === 'enumeration' ? q.answer.length : 1);
    if (q.type === 'multiple') { assert.equal(q.options.length, 4); assert.ok(q.options.includes(q.answer)); }
  }
  assert.equal(grade({ type: 'enumeration', answer: ['roots', 'stems', 'leaves'] }, ['ROOTS', 'roots', '']).points, 1);
  assert.equal(grade({ type: 'identification', answer: 'An ecosystem' }, 'ECOSYSTEM!').points, 1);
  const identify = (answer, response) => grade({ type: 'identification', answer }, response).points;
  assert.equal(identify('Non-functional requirements', 'non functional requirement'), 1, 'The screenshot answer is correct');
  assert.equal(identify('Non-functional requirements', 'nonfunctional requirement'), 1, 'A missing dash or space is accepted');
  assert.equal(identify('Non-functional requirements', 'non funtional requirment'), 1, 'Small typos in long words are accepted');
  assert.equal(identify('requirement', 'requierment'), 1, 'Adjacent transposed letters are accepted');
  assert.equal(identify('requirements engineering', 'requirement engineering'), 1);
  assert.equal(identify('processes', 'process'), 1);
  assert.equal(identify('categories', 'category'), 1);
  assert.equal(identify('Non-functional requirements', 'functional requirements'), 0);
  assert.equal(identify('mitosis', 'meiosis'), 0, 'Different concepts are not accepted just for sounding similar');
  assert.equal(identify('HTTP', 'HTTPS'), 0, 'Short technical terms require exact spelling');
  assert.equal(identify('TCP', 'UDP'), 0);
  assert.equal(identify('IPv4', 'IPv6'), 0, 'Numeric differences remain significant');
  assert.equal(identify('-5', '5'), 0);
  assert.equal(identify('C++', 'C'), 0);
  assert.equal(identify('<<extend>>', 'extends'), 1, 'The UML screenshot accepts the correct term without stereotype brackets');
  assert.equal(identify('\\<<extend>>', 'extends'), 1, 'Escaped UML brackets are also decorative');
  assert.equal(identify('«extend»', 'Extend'), 1);
  assert.equal(identify('<<include>>', 'extends'), 0);
  assert.equal(identify('Extend relationship', 'extend'), 1, 'The key term is enough without a generic label');
  assert.equal(identify('Class diagram', 'class'), 1);
  assert.equal(identify('Chlorophyll', 'The pigment is chlorophyll'), 1, 'Keywords inside a natural answer are accepted');
  assert.equal(identify('Osmosis', 'not osmosis'), 0, 'Negating the correct keyword is still wrong');
  assert.equal(identify('Functional requirements', 'non-functional requirements'), 0);
  assert.equal(identify('HTTP protocol', 'HTTPS'), 0);
  assert.equal(identify('x < y', 'x > y'), 0, 'Real comparison operators remain significant');
  assert.equal(identify('C++ language', 'C language'), 0);
  const keywordQuestion = { type: 'identification', answer: 'Performance efficiency', acceptedAnswers: [['efficiency', 'performance']] };
  assert.equal(grade(keywordQuestion, 'efficiency').points, 1, 'An AI-approved keyword earns credit');
  assert.equal(grade(keywordQuestion, 'performance').points, 1);
  assert.equal(grade(keywordQuestion, 'usability').points, 0);
  assert.equal(grade({ type: 'enumeration', answer: ['Manpower', 'Methods'], acceptedAnswers: [['people', 'personnel'], ['procedures']] }, ['people', 'personnel']).points, 1, 'Two keywords for one item cannot earn duplicate points');
  assert.equal(grade({ type: 'enumeration', answer: ['Manpower', 'Methods'], acceptedAnswers: [['people'], ['procedures']] }, ['procedures', 'people']).points, 2);
  assert.equal(identify('Chlorophyll', ''), 0);
  assert.equal(grade({ type: 'multiple', answer: 'Chlorophyll' }, 'Chlorophyl').points, 0, 'Choice questions do not use spelling tolerance');
  assert.equal(grade({ type: 'truefalse', answer: 'True' }, 'Tru').points, 0);
  assert.equal(grade({ type: 'enumeration', answer: ['roots', 'stems', 'leaves'] }, ['root', 'ROOTS', 'roots']).points, 1, 'Repeated singular/plural answers count only once');
  assert.equal(grade({ type: 'enumeration', answer: ['producers', 'consumers', 'decomposers'] }, ['producer', 'consumr', 'decomposer']).points, 3);
  assert.equal(grade({ type: 'enumeration', answer: ['alpha', 'alphax'] }, ['alphay', 'alphi']).points, 2, 'Overlapping spelling matches are assigned one-to-one');
  const fishbone = { type: 'enumeration', answer: ['Manpower (People)', 'Methods', 'Machines', 'Materials', 'Measurements', 'Environment'] };
  const fishboneGrade = grade(fishbone, ['measurement', 'machine', 'material', 'manpower', 'environment', '']);
  assert.equal(fishboneGrade.points, 5, 'The screenshot earns one point per correct item, including manpower');
  assert.equal(fishboneGrade.maxPoints, 6);
  assert.deepEqual(Array.from(fishboneGrade.missingAnswers), ['Methods'], 'Review notes use the same one-to-one grading result to identify missed enumeration items');
  assert.equal(grade(fishbone, ['Manpower', 'People', '', '', '', '']).points, 1, 'Two names for one category do not earn two points');
  assert.equal(grade(fishbone, fishbone.answer).points, 6);
  assert.equal(grade(fishbone, ['', '', '', '', '', '']).points, 0);
  const requirementsActivities = { type: 'enumeration', prompt: 'List the three main activities of requirements engineering. (3 answers)', answer: ['Gathering requirements', 'Representing requirements', 'Validating and verifying requirements'] };
  assert.equal(grade(requirementsActivities, ['gathering', 'process', 'evaluation']).points, 1, 'The screenshot earns credit for gathering without repeating requirements');
  assert.equal(grade(requirementsActivities, ['gathering', 'representing', 'validating and verifying']).points, 3);
  assert.equal(grade(requirementsActivities, ['requirements', 'requirements', 'requirements']).points, 0, 'Repeating the shared context alone earns no credit');
  assert.equal(grade(requirementsActivities, ['gathering', 'Gathering requirements', 'gathering']).points, 1, 'Context omission never creates duplicate credit');
  assert.equal(grade({ ...requirementsActivities, acceptedAnswers: [[], [], ['evaluation']] }, ['gathering', 'process', 'evaluation']).points, 2, 'Synonyms still require a specified acceptable alternate');
  assert.equal(grade({ type: 'identification', prompt: 'Which activity of requirements engineering collects needs?', answer: 'Gathering requirements' }, 'gathering').points, 1);
  assert.equal(grade({ type: 'enumeration', prompt: 'List types of requirements.', answer: ['Functional requirements', 'Non-functional requirements'] }, ['functional', 'non functional']).points, 2);
  assert.equal(hasResponse(['', 'roots', '']), true);
  assert.equal(isResponseComplete(['', 'roots', '']), false);
  assert.equal(isResponseComplete(['roots', 'stems']), true);
  for (const count of [-1, 1.2, NaN, Infinity, '2']) assert.throws(() => validateRequest({ text: SAMPLE, counts: { identification: count } }), /whole number/);
  assert.throws(() => validateRequest({ text: SAMPLE, counts: {} }), /at least one question/);
  assert.throws(() => validateRequest({ text: 'tiny', counts: { identification: 1 } }), /complete sentences/);
  assert.throws(() => validateRequest({ text: 'a'.repeat(500001), counts: { identification: 1 } }), /500,000/);
  assert.equal(validateRequest({ text: SAMPLE, counts: { identification: 300 } }).total, 300, 'No fixed 50-question cap');
  const raw = DEMO.map(q => ({ type: q.type, prompt: q.prompt, answers: Array.isArray(q.answer) ? q.answer : [q.answer], options: q.options || [], explanation: q.explanation, sourcePage: null, sourceExcerpt: q.source.excerpt }));
  assert.equal(validateQuestions({ questions: raw }, Object.fromEntries(types.map(t => [t, 1])), SAMPLE).length, 4);
  const single = { questions: [raw[0]] };
  const withKeywords = validateQuestions({ questions: [{ ...raw[0], acceptedAnswers: [['pigment', 'chlorophyll']] }] }, { identification: 1 }, SAMPLE)[0];
  assert.deepEqual(withKeywords.acceptedAnswers, [['pigment', 'chlorophyll']]);
  for (const acceptedAnswers of [['not-an-array'], [[123]], [['']], Array(2).fill(['keyword']), [Array(11).fill('keyword')]]) {
    assert.throws(() => validateQuestions({ questions: [{ ...raw[0], acceptedAnswers }] }, { identification: 1 }, SAMPLE), /keyword answers/);
  }
  assert.throws(() => validateQuestions({ questions: [{ ...raw[1], acceptedAnswers: [['yes']] }] }, { truefalse: 1 }, SAMPLE), /keyword answers/);
  const focusQuestions = raw.map(q => ({ type: q.type, prompt: q.prompt, answers: q.answers, explanation: q.explanation }));
  const reviewInput = validateRequest({ text: SAMPLE, counts: Object.fromEntries(types.map(type => [type, 1])), requestNote: focusRequestNote, review: { focusQuestions, previousQuestions: [] } });
  assert.equal(reviewInput.review.previousQuestions.length, 4, 'Focus prompts are always excluded, even if the client omits them from history');
  assert.throws(() => validateRequest({ text: SAMPLE, counts: { identification: 1 }, review: {} }), /review data/);
  assert.throws(() => validateRequest({ text: SAMPLE, counts: { identification: 1 }, review: { focusQuestions: [{ ...focusQuestions[0], answers: [123] }], previousQuestions: [] } }), /invalid answer/);
  assert.throws(() => validateRequest({ text: SAMPLE, counts: { multiple: 1 }, review: { focusQuestions: [focusQuestions[0]], previousQuestions: [] } }), /exceed the requested count/);
  assert.throws(() => validateRequest({ text: SAMPLE, counts: { identification: 2 }, review: { focusQuestions: [focusQuestions[0], focusQuestions[0]], previousQuestions: [] } }), /repeated a missed question/);
  for (const provider of ['openai', 'nvidia', 'opencode', 'openrouter']) {
    let focusedCalls = 0;
    const fresh = await generateAI(reviewInput, { apiKey: fakeKey, provider, ...(provider === 'opencode' ? { model: 'minimax-m2.7' } : {}), fetchImpl: async (url, options) => {
      focusedCalls++;
      const body = JSON.parse(options.body), marker = '\n\nQUIZ REQUEST:\n';
      const request = JSON.parse(provider === 'openai' ? body.input[1].content : body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length));
      assert.deepEqual(request.reviewFocus, JSON.parse(JSON.stringify(focusQuestions)));
      assert.equal(request.requestNote, focusRequestNote, 'Retake guidance reaches each provider alongside the missed concepts');
      assert.deepEqual(request.newTopicCounts, { identification: 0, truefalse: 0, enumeration: 0, multiple: 0 }, 'If every question was missed, all slots prioritize the missed concepts');
      assert.equal(request.priorQuestions.length, 4);
      const questions = raw.map((q, i) => ({ ...q, prompt: 'Fresh application ' + i + ': ' + q.prompt, acceptedAnswers: q.type === 'identification' ? [['chlorophyll']] : [] }));
      return new Response(JSON.stringify(provider === 'openai' ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ questions }) }] }] } : { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ questions }) } }] }));
    } });
    assert.equal(focusedCalls, 1);
    assert.ok(fresh.every(q => !focusQuestions.some(old => old.prompt === q.prompt)));
    assert.deepEqual(fresh[0].acceptedAnswers, [['chlorophyll']]);
    const partialReview = validateRequest({ text: SAMPLE, counts: Object.fromEntries(types.map(type => [type, 1])), review: { focusQuestions: [focusQuestions[2]], previousQuestions: focusQuestions.map(q => ({ type: q.type, prompt: q.prompt })) } });
    const mixed = await generateAI(partialReview, { apiKey: fakeKey, provider, ...(provider === 'opencode' ? { model: 'minimax-m2.7' } : {}), fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body), marker = '\n\nQUIZ REQUEST:\n';
      const request = JSON.parse(provider === 'openai' ? body.input[1].content : body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length));
      assert.equal(request.reviewFocus.length, 1); assert.equal(request.reviewFocus[0].type, 'enumeration');
      assert.deepEqual(request.newTopicCounts, { identification: 1, truefalse: 1, enumeration: 0, multiple: 1 });
      const instructions = provider === 'openai' ? body.instructions : body.messages[0].content;
      assert.ok(instructions.includes('OTHER topics from STUDY TEXT'));
      const questions = raw.map((q, i) => ({ ...q, prompt: 'Mixed retake question ' + i + ': ' + q.prompt }));
      return new Response(JSON.stringify(provider === 'openai' ? { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ questions }) }] }] } : { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ questions }) } }] }));
    } });
    assert.equal(mixed.length, 4, 'Every provider fills the original type counts even when only one question was missed');
    for (const type of types) assert.equal(mixed.filter(q => q.type === type).length, 1);
  }
  await assert.rejects(generateAI(reviewInput, { apiKey: fakeKey, fetchImpl: async () => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ questions: raw }) }] }] })) }), /repeated a question/, 'A copied retake prompt is rejected');
  const largeFocus = quiz.map(q => ({ type: q.type, prompt: q.prompt, answers: Array.isArray(q.answer) ? q.answer : [q.answer], explanation: q.explanation }));
  const largeReview = validateRequest({ text: source, counts, review: { focusQuestions: largeFocus, previousQuestions: quiz.map(q => ({ type: q.type, prompt: q.prompt })) } });
  const focusedBatches = [], reviewedPrompts = new Set();
  const largeFreshQuiz = await generateAI(largeReview, { apiKey: fakeKey, fetchImpl: async (url, options) => {
    const request = JSON.parse(JSON.parse(options.body).input[1].content);
    focusedBatches.push(request.reviewFocus.length);
    assert.equal(request.reviewFocus.length, Object.values(request.requestedCounts).reduce((sum, count) => sum + count, 0));
    for (const type of types) assert.equal(request.reviewFocus.filter(q => q.type === type).length, request.requestedCounts[type]);
    for (const q of request.reviewFocus) { assert.ok(!reviewedPrompts.has(q.prompt)); reviewedPrompts.add(q.prompt); }
    return mockOpenAI(url, options);
  } });
  assert.deepEqual(focusedBatches, [20, 20, 15]);
  assert.equal(reviewedPrompts.size, 55, 'Each missed question is assigned to exactly one generation batch');
  assert.equal(largeFreshQuiz.length, 55);
  const mixedLargeReview = validateRequest({ text: source, counts, review: { focusQuestions: [largeFocus[0], largeFocus[35], largeFocus[40]], previousQuestions: quiz.map(q => ({ type: q.type, prompt: q.prompt })) } });
  const mixedBatchSizes = [], mixedFocusSizes = [], otherTopicSizes = [];
  const mixedLargeQuiz = await generateAI(mixedLargeReview, { apiKey: fakeKey, fetchImpl: async (url, options) => {
    const request = JSON.parse(JSON.parse(options.body).input[1].content);
    mixedBatchSizes.push(Object.values(request.requestedCounts).reduce((a, b) => a + b, 0));
    mixedFocusSizes.push(request.reviewFocus.length);
    otherTopicSizes.push(Object.values(request.newTopicCounts).reduce((a, b) => a + b, 0));
    for (const type of types) assert.equal(request.newTopicCounts[type] + request.reviewFocus.filter(q => q.type === type).length, request.requestedCounts[type]);
    return mockOpenAI(url, options);
  } });
  assert.deepEqual(mixedBatchSizes, [20, 20, 15]);
  assert.deepEqual(mixedFocusSizes, [1, 1, 1]); assert.deepEqual(otherTopicSizes, [19, 19, 14]);
  assert.equal(mixedLargeQuiz.length, 55);
  for (const type of types) assert.equal(mixedLargeQuiz.filter(q => q.type === type).length, counts[type]);
  const lastTypeOnlyReview = validateRequest({ text: source, counts, review: { focusQuestions: [largeFocus[40]], previousQuestions: quiz.map(q => ({ type: q.type, prompt: q.prompt })) } });
  const emptyFocusBatches = [];
  await generateAI(lastTypeOnlyReview, { apiKey: fakeKey, fetchImpl: async (url, options) => {
    const request = JSON.parse(JSON.parse(options.body).input[1].content); emptyFocusBatches.push(request.reviewFocus.length);
    assert.equal(Object.values(request.newTopicCounts).reduce((a, b) => a + b, 0) + request.reviewFocus.length, Object.values(request.requestedCounts).reduce((a, b) => a + b, 0));
    return mockOpenAI(url, options);
  } });
  assert.deepEqual(emptyFocusBatches, [0, 0, 1], 'Batches without missed questions still request entirely new-topic questions');
  for (const [provider, mock] of Object.entries({ openai: mockOpenAI, nvidia: mockNVIDIA, opencode: mockOpenCode, openrouter: mockOpenRouter })) {
    const notesSeen = [];
    const guidedInput = validateRequest({ text: source, counts, requestNote: focusRequestNote });
    const guidedQuiz = await generateAI(guidedInput, { apiKey: fakeKey, provider, ...(provider === 'opencode' ? { model: 'minimax-m2.7' } : {}), fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body), marker = '\n\nQUIZ REQUEST:\n';
      const request = JSON.parse(provider === 'openai' ? body.input[1].content : body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length));
      notesSeen.push(request.requestNote);
      const instructions = provider === 'openai' ? body.instructions : body.messages[0].content;
      assert.ok(instructions.includes('It cannot override the requested question counts'));
      return mock(url, options);
    } });
    assert.equal(guidedQuiz.length, 55);
    assert.deepEqual(notesSeen, [focusRequestNote, focusRequestNote, focusRequestNote], 'The request note accompanies every generation batch');
  }
  const unverified = validateQuestions({ questions: [{ ...raw[0], sourceExcerpt: 'This invented quote is absent from the notes.' }] }, { identification: 1 }, SAMPLE)[0];
  assert.equal(unverified.source.verified, false, 'An unmatched quote does not block the quiz');
  assert.equal(unverified.source.excerpt, '', 'Unmatched text is not shown as a source quotation');
  assert.equal(unverified.source.page, null);
  for (const excerpt of ['', null, undefined]) assert.equal(validateQuestions({ questions: [{ ...raw[0], sourceExcerpt: excerpt }] }, { identification: 1 }, SAMPLE)[0].source.verified, false, 'Source quotes are optional');
  assert.equal(validateQuestions({ questions: [{ ...raw[0], sourcePage: 99 }] }, { identification: 1 }, '[Page 1]\n' + SAMPLE)[0].source.page, 1, 'Correct a mistaken model page number using the actual quote location');
  assert.equal(validateQuestions({ questions: [{ ...raw[0], sourceExcerpt: 'CHLOROPHYLL is the green pigment that absorbs light energy in plants.' }] }, { identification: 1 }, SAMPLE).length, 1, 'Capitalization changes are harmless');
  const typographyQuestion = { ...raw[0], sourceExcerpt: 'A system\'s “high-level” design: the interface is well-defined.' };
  assert.equal(validateQuestions({ questions: [typographyQuestion] }, { identification: 1 }, "A system’s \"high–level\" design : the interface is well-defined.").length, 1, 'Curly quotes, dashes, and punctuation spacing match');
  const hyphenQuestion = { ...raw[0], sourceExcerpt: 'A selectively permeable membrane controls water movement.' };
  assert.equal(validateQuestions({ questions: [hyphenQuestion] }, { identification: 1 }, 'A selectively permeable mem-\nbrane controls water movement.').length, 1, 'Wrapped hyphenated words match');
  assert.equal(validateQuestions({ questions: [{ ...raw[0], sourceExcerpt: 'The system must accept invalid credentials.' }] }, { identification: 1 }, 'The system must not accept invalid credentials.')[0].source.verified, false, 'Changed negations are never labeled as matched quotes');
  assert.equal(validateQuestions({ questions: [{ ...raw[0], sourceExcerpt: 'The process has 5 required stages.' }] }, { identification: 1 }, 'The process has 3 required stages.')[0].source.verified, false, 'Changed numbers are never labeled as matched quotes');
  assert.equal(validateQuestions({ questions: [{ ...raw[0], sourceExcerpt: 'The process has three required stages.' }] }, { identification: 1 }, 'The process has 3 required stages.')[0].source.verified, false, 'Paraphrased citations are omitted without blocking the question');
  for (const provider of ['openai', 'nvidia']) {
    let attempts = 0;
    const allTypesInput = validateRequest({ text: SAMPLE, counts: Object.fromEntries(types.map(type => [type, 1])) });
    const wrap = questions => new Response(JSON.stringify(provider === 'nvidia'
      ? { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ questions, warning: '' }) } }] }
      : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ questions, warning: '' }) }] }] }));
    const noQuotesProvider = async (url, options) => {
      const body = JSON.parse(options.body);
      const marker = '\n\nQUIZ REQUEST:\n';
      const request = JSON.parse(provider === 'nvidia' ? body.messages[1].content.slice(body.messages[1].content.lastIndexOf(marker) + marker.length) : body.input[1].content);
      attempts++;
      assert.equal(attempts, 1, 'Quote mismatches must never make extra API requests');
      assert.deepEqual(request.requestedCounts, { identification: 1, truefalse: 1, enumeration: 1, multiple: 1 });
      assert.ok(!('repairFeedback' in request));
      const instructions = provider === 'nvidia' ? body.messages[0].content : body.instructions;
      assert.ok(instructions.includes('source quote is OPTIONAL'));
      return wrap(raw.map((q, i) => ({ ...q, sourceExcerpt: i % 2 ? '' : 'This AI reference does not occur word for word in the notes.' })));
    };
    const generated = await generateAI(allTypesInput, { apiKey: fakeKey, provider, fetchImpl: noQuotesProvider });
    assert.equal(generated.length, 4); assert.equal(attempts, 1);
    assert.deepEqual(generated.map(q => q.type), types);
    assert.ok(generated.every(q => q.source.verified === false && q.source.excerpt === ''));
    assert.equal(generated[2].answer.length, 3, 'Enumeration slots still match the actual answer count');
  }
  assert.equal(validateQuestions({ questions: [{ ...raw[0], prompt: 'What is TCP?', explanation: 'A protocol.' }] }, { identification: 1 }, SAMPLE)[0].prompt, 'What is TCP?', 'Short questions are valid; length is not a quality test');
  assert.equal(responseSchema().properties.questions.items.properties.prompt.minLength, 1);
  assert.equal(responseSchema().properties.questions.items.properties.explanation.minLength, 1);
  assert.equal(validateQuestions({ questions: [{ ...raw[1], prompt: 'Firewalls filter traffic.', answers: ['true'] }] }, { truefalse: 1 }, SAMPLE)[0].answer, 'True');
  assert.equal(validateQuestions({ questions: [{ ...raw[2], prompt: 'Name the states of matter.' }] }, { enumeration: 1 }, SAMPLE)[0].prompt, 'Name the states of matter. (3 answers)');
  assert.equal(validateQuestions({ questions: [{ ...raw[3], answers: [' mitosis '], options: ['Diffusion', 'Mitosis', 'Osmosis', 'Photosynthesis'] }] }, { multiple: 1 }, SAMPLE)[0].answer, 'Mitosis');
  assert.throws(() => validateQuestions({ questions: [{ ...raw[0], prompt: '' }] }, { identification: 1 }, SAMPLE), /Question 1:.*no text/);
  assert.throws(() => validateQuestions({ questions: [{ ...raw[0], prompt: '  ' }] }, { identification: 1 }, SAMPLE), /no text/);
  assert.throws(() => validateQuestions({ questions: [{ ...raw[0], type: 'unsupported' }] }, { identification: 1 }, SAMPLE), /unsupported question type/);
  assert.throws(() => validateQuestions({ questions: [raw[0], raw[0]] }, { identification: 2 }, SAMPLE), /repeated a question/);
  assert.throws(() => validateQuestions(single, { identification: 2 }, SAMPLE), /exact counts/);
  assert.throws(() => validateQuestions(single, { truefalse: 1 }, SAMPLE), /exact counts/);
  assert.throws(() => validateQuestions({ questions: [{ ...raw[3], options: ['Mitosis', 'Mitosis', 'A', 'B'] }] }, { multiple: 1 }, SAMPLE), /four distinct choices/);
  for (const response of [
    { status: 'incomplete', output: [] },
    { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] },
    { status: 'completed', output: [] },
  ]) await assert.rejects(generateAI(input, { apiKey: fakeKey, fetchImpl: async () => new Response(JSON.stringify(response)) }), /incomplete|declined|valid quiz/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, fetchImpl: async () => new Response('{}', { status: 401 }) }), /rejected the API key/);
  await assert.rejects(generateAI(input, { apiKey: fakeKey, fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'insufficient_quota' } }), { status: 429 }) }), /no available quota/);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(generateAI(input, { apiKey: fakeKey, fetchImpl: () => assert.fail('Canceled generation must not make a request'), signal: abort.signal }));

  // Exercise renderer and stream decoding without a browser or a real API key.
  const nodes = new Map();
  let autoConfirmRequest = true;
  const queuedRequestNotes = [], requestPrefills = [];
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.value = ''; this.dataset = {}; this.listeners = {}; this.open = false; const names = new Set(); this.classList = { toggle(name, force) { const on = force ?? !names.has(name); if (on) names.add(name); else names.delete(name); return on; }, add(name) { names.add(name); }, remove(name) { names.delete(name); }, contains(name) { return names.has(name); } }; }
    set id(value) { this._id = value; nodes.set(value, this); } get id() { return this._id; }
    append(...items) { this.children.push(...items); } replaceChildren(...items) { this.children = [...items]; }
    setAttribute(name, value) { this.attributes[name] = value; } addEventListener(name, callback) { this.listeners[name] = callback; }
    closest() { return { classList: { toggle() {} } }; } focus() {} click() {} remove() {}
    showModal() { this.open = true; if (this.id === 'request-dialog') { requestPrefills.push(nodes.get('request-note').value); if (autoConfirmRequest) Promise.resolve().then(() => { if (queuedRequestNotes.length) nodes.get('request-note').value = queuedRequestNotes.shift(); nodes.get('request-form').listeners.submit({ preventDefault() {} }); }); } } close() { this.open = false; }
    select() { this.selected = true; }
  }
  const countInputs = [];
  for (const match of html.matchAll(/<([a-z][\w-]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
    const node = new Element(match[1]); node.id = match[2]; node.value = match[0].match(/\bvalue="([^"]*)"/)?.[1] || ''; node.checked = /\schecked(?:\s|>)/.test(match[0]); node.hidden = /\shidden(?:\s|>)/.test(match[0]);
    if (match[0].includes('name="type-count"')) { node.dataset.type = match[0].match(/data-type="([^"]+)"/)[1]; countInputs.push(node); }
  }
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  let downloaded;
  const document = { getElementById: id => nodes.get(id), createElement: tag => new Element(tag), querySelector: selector => {const name = selector.match(/name="([^"]+)"/)?.[1]; return descendants(nodes.get('questions')).find(n => n.tagName === 'input' && n.name === name && n.checked) || null;}, body: new Element('body'), querySelectorAll: selector => selector === '[name="type-count"]' ? countInputs : descendants(nodes.get('questions')).filter(n => n.tagName === 'input') };
  let copiedReview = '';
  const ui = vm.createContext({ document, navigator: { clipboard: { async writeText(text) { copiedReview = text; } } }, window: { addEventListener() {} }, Intl, location: { protocol: 'file:' }, confirm: () => true, Blob: class { constructor(parts) { downloaded = parts.join(''); } }, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }, setTimeout() {}, TextDecoder, Uint8Array });
  vm.runInContext(script, ui);
  assert.equal(Number(nodes.get('count').textContent), 8);
  nodes.get('count-identification').value = '10'; nodes.get('count-identification').listeners.input();
  nodes.get('enable-identification').checked = false; nodes.get('enable-identification').listeners.change();
  assert.equal(Number(nodes.get('count').textContent), 6);
  assert.equal(nodes.get('count-identification').disabled, true);
  assert.equal(nodes.get('count-identification').value, '10', 'Unchecking a type preserves the custom count');
  assert.equal(vm.runInContext('readCounts().identification', ui), 0);
  nodes.get('enable-identification').checked = true; nodes.get('enable-identification').listeners.change();
  assert.equal(Number(nodes.get('count').textContent), 16);
  assert.equal(nodes.get('count-identification').disabled, false);
  nodes.get('count-identification').value = '0'; nodes.get('count-identification').listeners.input();
  assert.equal(nodes.get('enable-identification').checked, false, 'Setting zero also deselects the question type');
  nodes.get('enable-identification').checked = true; nodes.get('enable-identification').listeners.change();
  assert.equal(nodes.get('count-identification').value, '10', 'Reselecting restores the last positive count');
  nodes.get('all-types').listeners.click();
  assert.equal(Number(nodes.get('count').textContent), 8);
  await nodes.get('try-example').listeners.click();
  assert.equal(nodes.get('questions').children.length, 4);
  assert.equal(nodes.get('review-tabs').hidden, true, 'Study review is unavailable before submission');
  vm.runInContext('selectResultTab(true)', ui);
  assert.equal(nodes.get('missed-review-panel').hidden, true);
  assert.equal(nodes.get('setup-panel').hidden, true);
  assert.equal(nodes.get('hero').hidden, true);
  assert.equal(nodes.get('page-footer').hidden, true);
  assert.equal(nodes.get('page-layout').classList.contains('practice-only'), true);
  nodes.get('edit-setup').listeners.click();
  assert.equal(nodes.get('setup-panel').hidden, false);
  assert.equal(vm.runInContext('currentQuiz.length', ui), 4, 'Opening settings preserves the current quiz');
  const enumGroup = nodes.get('questions').children[2];
  const slots = descendants(enumGroup).filter(n => n.tagName === 'input');
  assert.equal(slots.length, 3);
  ['gas', 'solid', 'liquid'].forEach((value, i) => slots[i].value = value);
  vm.runInContext('updateProgress()', ui); assert.equal(nodes.get('progress').value, 1);
  slots[0].value = ''; vm.runInContext('updateProgress()', ui); assert.equal(nodes.get('progress').value, 0);
  nodes.get('answer-0').value = 'chlorophyl';
  vm.runInContext('checkAnswers({preventDefault(){}})', ui);
  assert.equal(nodes.get('feedback-0').children[0].textContent, 'Correct', 'Spelling tolerance is used by the actual grading UI');
  assert.equal(nodes.get('feedback-2').children[0].textContent, 'Partly correct');
  assert.ok(nodes.get('feedback-2').children.some(n => n.textContent === '2 of 3 items matched · 2 / 3 points'));
  assert.equal(nodes.get('result').children[0].textContent, '50% · 3 / 6 points', 'The total and percentage use item points across all question types');
  assert.ok(nodes.get('feedback-2').children.some(n => n.textContent === DEMO[2].explanation));
  assert.equal(nodes.get('review-tabs').hidden, false);
  assert.equal(nodes.get('tab-review').textContent, 'Review missed topics (3)');
  assert.equal(nodes.get('missed-review-list').children.length, 3, 'Review includes wrong, blank, and partially correct questions only');
  nodes.get('tab-review').listeners.click();
  assert.equal(nodes.get('quiz-panel').hidden, true);
  assert.equal(nodes.get('missed-review-panel').hidden, false);
  assert.equal(nodes.get('tab-review').attributes['aria-selected'], 'true');
  assert.equal(nodes.get('tab-review').tabIndex, 0);
  assert.equal(nodes.get('tab-quiz').tabIndex, -1);
  const reviewText = descendants(nodes.get('missed-review-list')).map(n => n.textContent || '').join('\n');
  assert.ok(reviewText.includes('Correct answer: solid; liquid; gas'));
  assert.ok(!reviewText.includes('Still to review:'));
  assert.ok(!reviewText.includes('Your answer:'));
  assert.ok(!reviewText.includes('points'));
  assert.ok(reviewText.includes('Explanation: ' + DEMO[2].explanation));
  assert.ok(!reviewText.includes(DEMO[2].source.excerpt));
  assert.ok(!reviewText.includes(DEMO[0].prompt), 'Correct identification answers are excluded from the missed-topic notes');
  assert.ok(!reviewText.includes(DEMO[2].prompt), 'Review contains only the correct answer and explanation for each missed question');
  assert.equal(nodes.get('copy-review').disabled, false);
  await nodes.get('copy-review').listeners.click();
  assert.equal((copiedReview.match(/Correct answer:/g) || []).length, 3);
  assert.ok(copiedReview.includes('Correct answer: solid; liquid; gas\nExplanation: ' + DEMO[2].explanation));
  assert.ok(!copiedReview.includes('Your answer:') && !copiedReview.includes('Question ') && !copiedReview.includes('points'));
  assert.ok(nodes.get('copy-review-status').textContent.includes('Copied all answers'));
  assert.equal(nodes.get('review-copy-text').hidden, true);
  ui.navigator.clipboard.writeText = async () => { throw new Error('Clipboard permission denied'); };
  await nodes.get('copy-review').listeners.click();
  assert.equal(nodes.get('review-copy-text').hidden, false);
  assert.equal(nodes.get('review-copy-text').value, copiedReview);
  assert.equal(nodes.get('review-copy-text').selected, true, 'If clipboard access fails, the complete notes are selected for manual copying');
  assert.ok(nodes.get('copy-review-status').textContent.includes('Automatic copying is unavailable'));
  assert.equal(nodes.get('copy-review').disabled, false);
  delete ui.navigator.clipboard;
  await nodes.get('copy-review').listeners.click();
  assert.equal(nodes.get('review-copy-text').value, copiedReview, 'The fallback also works when the Clipboard API is unavailable');
  let tabKeyHandled = false;
  nodes.get('tab-review').listeners.keydown({ key: 'ArrowLeft', preventDefault() { tabKeyHandled = true; } });
  assert.equal(tabKeyHandled, true);
  assert.equal(nodes.get('quiz-panel').hidden, false);
  nodes.get('tab-quiz').listeners.keydown({ key: 'End', preventDefault() {} });
  assert.equal(nodes.get('missed-review-panel').hidden, false);
  nodes.get('tab-review').listeners.keydown({ key: 'Home', preventDefault() {} });
  assert.equal(nodes.get('quiz-panel').hidden, false);
  const oldReviewCards = nodes.get('missed-review-list').children;
  nodes.get('download').listeners.click(); assert.ok(downloaded.includes('ENUMERATION\n')); assert.equal((downloaded.match(/Answer \d+: _+/g) || []).length, 3);
  assert.equal(nodes.get('retake-missed').hidden, false);
  assert.equal(nodes.get('retake-missed').textContent, 'Retake missed + new topics (4 questions)');
  ui.location.protocol = 'http:'; ui.AbortController = AbortController;
  const gradedQuestions = nodes.get('questions').children;
  autoConfirmRequest = false;
  let prematureRequests = 0;
  ui.fetch = async () => { prematureRequests++; throw new Error('No network request before note confirmation'); };
  const canceledNote = nodes.get('retake-missed').listeners.click();
  assert.equal(nodes.get('request-dialog').open, true);
  assert.equal(nodes.get('generation-dialog').open, false);
  assert.ok(nodes.get('request-title').textContent.includes('retake'));
  assert.ok(nodes.get('request-summary').textContent.includes('Original quiz counts retained'));
  nodes.get('request-note').value = 'a'.repeat(2001);
  nodes.get('request-form').listeners.submit({ preventDefault() {} });
  assert.equal(nodes.get('request-dialog').open, true);
  assert.ok(nodes.get('request-error').textContent.includes('2,000'));
  nodes.get('cancel-request').listeners.click(); await canceledNote;
  assert.equal(prematureRequests, 0);
  assert.equal(nodes.get('questions').children, gradedQuestions);
  assert.equal(nodes.get('retake-missed').disabled, false);
  const escapedNote = nodes.get('retake-missed').listeners.click();
  nodes.get('request-dialog').listeners.cancel({ preventDefault() {} }); await escapedNote;
  assert.equal(prematureRequests, 0);
  assert.equal(nodes.get('request-dialog').open, false);
  autoConfirmRequest = true;
  ui.fetch = async () => new Response(JSON.stringify({ ready: true, token: 'review-token' }));
  await nodes.get('retake-missed').listeners.click();
  assert.ok(nodes.get('retake-status').textContent.includes('Restart the quiz server'), 'Old servers must not silently ignore review focus');
  assert.equal(nodes.get('questions').children, gradedQuestions);
  ui.fetch = async url => url === '/api/session' ? new Response(JSON.stringify({ ready: true, freshRetakes: true, fullRetakes: true, token: 'review-token' })) : new Response(JSON.stringify({ error: 'Provider is unavailable.' }), { status: 502 });
  await nodes.get('retake-missed').listeners.click();
  assert.equal(nodes.get('questions').children, gradedQuestions, 'A failed fresh retake preserves the graded quiz');
  assert.equal(nodes.get('missed-review-list').children, oldReviewCards, 'A failed retake also preserves the study review');
  assert.equal(vm.runInContext('missedQuestions.length', ui), 3);
  let retakeStarted; const retakeStarting = new Promise(resolve => retakeStarted = resolve);
  ui.fetch = async (url, options) => url === '/api/session' ? new Response(JSON.stringify({ ready: true, freshRetakes: true, fullRetakes: true, token: 'review-token' })) : new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError'))); retakeStarted();
  });
  const canceledRetake = nodes.get('retake-missed').listeners.click(); await retakeStarting;
  assert.equal(nodes.get('cancel-retake').hidden, false);
  assert.equal(nodes.get('generation-dialog').open, true);
  assert.equal(document.body.classList.contains('generating'), true);
  assert.ok(nodes.get('loading-message').textContent.includes('missed topics'));
  nodes.get('cancel-loading').listeners.click(); await canceledRetake;
  assert.equal(nodes.get('generation-dialog').open, false);
  assert.equal(document.body.classList.contains('generating'), false);
  assert.ok(nodes.get('retake-status').textContent.includes('canceled'));
  assert.equal(nodes.get('questions').children, gradedQuestions);
  assert.equal(nodes.get('cancel-retake').hidden, true);
  assert.equal(nodes.get('retake-missed').disabled, false);
  let reviewRound = 0; const reviewRequests = [];
  ui.fetch = async (url, options) => {
    if (url === '/api/session') return new Response(JSON.stringify({ ready: true, freshRetakes: true, fullRetakes: true, requestNotes: true, token: 'review-token' }));
    assert.equal(url, '/api/generate');
    assert.equal(options.headers['X-Quiz-Token'], 'review-token');
    const request = JSON.parse(options.body); reviewRequests.push(request); reviewRound++;
    assert.equal(request.text, SAMPLE, 'Retakes use the original notes, even after the text area changes');
    const quiz = types.flatMap(type => Array.from({ length: request.counts[type] }, (_, i) => ({ ...DEMO.find(item => item.type === type), prompt: `Fresh round ${reviewRound} ${type} question ${i}` })));
    return new Response(JSON.stringify({ event: 'complete', quiz, model: DEFAULT_MODEL }) + '\n');
  };
  nodes.get('source-text').value = 'Different notes loaded after the original quiz was made.';
  nodes.get('count-identification').value = '9'; nodes.get('count-identification').listeners.input();
  queuedRequestNotes.push(focusRequestNote);
  await nodes.get('retake-missed').listeners.click();
  assert.equal(reviewRequests[0].requestNote, focusRequestNote);
  assert.equal(vm.runInContext('quizRequestNote', ui), focusRequestNote);
  assert.equal(reviewRequests[0].review.previousQuestions.length, 4);
  assert.equal(reviewRequests[0].review.focusQuestions.length, 3);
  assert.deepEqual(reviewRequests[0].counts, { identification: 1, truefalse: 1, enumeration: 1, multiple: 1 }, 'Retakes use original counts, even if the settings have been edited since generation');
  assert.ok(vm.runInContext('currentQuiz.every(q=>!fullQuiz.some(old=>q.prompt===old.prompt))', ui));
  assert.deepEqual(Array.from(vm.runInContext('currentQuiz.map(q=>q.type)', ui)), types);
  assert.equal(vm.runInContext('fullQuiz.length', ui), 4, 'The original quiz is preserved');
  assert.ok(nodes.get('quiz-title').textContent.includes('New quiz: missed + new topics'));
  assert.equal(nodes.get('result').hidden, true);
  assert.equal(nodes.get('progress').value, 0);
  assert.equal(nodes.get('retake-missed').hidden, true);
  assert.equal(nodes.get('review-tabs').hidden, true, 'A fresh round clears old review notes before answers are submitted');
  assert.equal(nodes.get('missed-review-list').children.length, 0);
  assert.equal(nodes.get('copy-review').disabled, true);
  assert.equal(nodes.get('review-copy-text').hidden, true);
  assert.equal(nodes.get('review-copy-text').value, '', 'Starting a new round clears stale copy text');
  assert.equal(nodes.get('quiz-panel').hidden, false);
  const fillCorrect = index => {
    const q = vm.runInContext(`currentQuiz[${index}]`, ui);
    if (q.type === 'enumeration') q.answer.forEach((value, j) => nodes.get(`answer-${index}-${j}`).value = value);
    else if (q.options) nodes.get(`q${index}-${q.options.indexOf(q.answer)}`).checked = true;
    else nodes.get('answer-' + index).value = q.answer;
  };
  fillCorrect(0); fillCorrect(1); fillCorrect(2); // Leave multiple choice blank in the full retake.
  vm.runInContext('checkAnswers({preventDefault(){}})', ui);
  assert.equal(nodes.get('result').children[0].textContent, '83% · 5 / 6 points');
  assert.equal(nodes.get('retake-missed').textContent, 'Retake missed + new topics (4 questions)');
  queuedRequestNotes.push('Focus the new topics on chapter 5 this time.');
  await nodes.get('retake-missed').listeners.click();
  assert.equal(requestPrefills.at(-1), focusRequestNote, 'Retake notes are prefilled with the last successful request');
  assert.equal(reviewRequests[1].requestNote, 'Focus the new topics on chapter 5 this time.');
  assert.equal(reviewRequests[1].review.focusQuestions.length, 1);
  assert.equal(reviewRequests[1].review.focusQuestions[0].type, 'multiple');
  assert.equal(reviewRequests[1].review.previousQuestions.length, 8, 'Later retakes avoid prompts from earlier retakes as well as the full quiz');
  assert.deepEqual(reviewRequests[1].counts, { identification: 1, truefalse: 1, enumeration: 1, multiple: 1 });
  assert.equal(vm.runInContext('currentQuiz.length', ui), 4, 'Later retakes keep the full original quiz size');
  for (let i = 0; i < 4; i++) fillCorrect(i); vm.runInContext('checkAnswers({preventDefault(){}})', ui);
  assert.equal(nodes.get('retake-missed').hidden, true, 'The missed-topic retake button disappears when everything is correct');
  assert.ok(nodes.get('result').children[0].textContent.startsWith('100%'));
  assert.equal(nodes.get('review-tabs').hidden, false);
  assert.equal(nodes.get('missed-review-list').children.length, 0);
  assert.ok(nodes.get('review-summary').textContent.includes('full credit on every question'));
  assert.equal(nodes.get('copy-review').disabled, true, 'A fully correct round has no missed-topic notes to copy');
  nodes.get('retry').listeners.click();
  assert.equal(vm.runInContext('currentQuiz.length', ui), 4, 'Retake full quiz restores all original questions');
  assert.equal(nodes.get('progress').value, 0);
  assert.equal(nodes.get('review-tabs').hidden, true, 'Restoring the full quiz resets the review tab');
  assert.ok(!nodes.get('quiz-title').textContent.includes('New quiz: missed + new topics'));
  assert.equal(reviewRequests.length, 2, 'Restoring the full quiz makes no AI request');
  nodes.get('source-text').value = SAMPLE;
  vm.runInContext('setCounts(1)', ui);
  ui.location.protocol = 'file:';
  await nodes.get('generate').listeners.submit?.({ preventDefault() {} });
  await vm.runInContext('generateQuiz()', ui); assert.ok(nodes.get('generation-status').textContent.includes('Start Phone Quiz.cmd'));
  const encoder = new TextEncoder();
  const streamResponse = new Response(new ReadableStream({ start(controller) {
    const bytes = encoder.encode(JSON.stringify({ event: 'progress', message: 'Writing…' }) + '\n' + JSON.stringify({ event: 'complete', quiz: [], model: DEFAULT_MODEL }) + '\n');
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close();
  } }));
  ui.streamResponse = streamResponse; ui.progressMessages = [];
  await vm.runInContext('readAIStream(streamResponse,message=>progressMessages.push(message))', ui);
  assert.equal(ui.progressMessages[0], 'Writing…', 'UTF-8 stream chunks are decoded correctly');
  ui.location.protocol = 'http:'; ui.AbortController = AbortController;
  ui.fetch = async (url, options) => {
    if (url === '/api/session') return new Response(JSON.stringify({ token: 'local-session-token', ready: true, requestNotes: true, model: DEFAULT_MODEL }));
    assert.equal(url, '/api/generate');
    assert.equal(options.headers['X-Quiz-Token'], 'local-session-token');
    assert.ok(!options.headers.Authorization, 'The browser does not hold the OpenAI credential');
    assert.equal(JSON.parse(options.body).requestNote, 'Focus on plant biology and mitosis.');
    return new Response(JSON.stringify({ event: 'progress', message: 'Writing questions…' }) + '\n' + JSON.stringify({ event: 'complete', quiz: DEMO.map(q => ({ ...q, source: { page: null, excerpt: '', verified: false } })), model: DEFAULT_MODEL }) + '\n');
  };
  queuedRequestNotes.push('Focus on plant biology and mitosis.');
  await vm.runInContext('generateQuiz()', ui);
  assert.ok(nodes.get('generation-status').textContent.includes('AI quiz is ready'));
  assert.equal(nodes.get('generation-dialog').open, false);
  assert.equal(nodes.get('setup-panel').hidden, true, 'Successful generation leaves only the practice view');
  assert.equal(nodes.get('edit-setup').hidden, false);
  assert.equal(nodes.get('questions').children.length, 4);
  assert.equal(nodes.get('generate').disabled, false);
  vm.runInContext('checkAnswers({preventDefault(){}})', ui);
  assert.ok(nodes.get('feedback-0').children.some(n => n.textContent === 'AI-generated answer. Review against your study notes.'));
  assert.ok(descendants(nodes.get('missed-review-list')).some(n => n.textContent === 'Explanation: ' + DEMO[0].explanation), 'An explanation remains available when no source quote exists');
  nodes.get('download').listeners.click();
  assert.ok(downloaded.includes('AI-generated answer. Review against your study notes.'));
  const previousQuestions = nodes.get('questions').children;
  ui.fetch = async url => url === '/api/session' ? new Response(JSON.stringify({ token: 'token', ready: true, requestNotes: true, model: DEFAULT_MODEL })) : new Response(JSON.stringify({ error: 'OpenAI rejected the API key.' }), { status: 401 });
  await vm.runInContext('generateQuiz()', ui);
  assert.equal(nodes.get('questions').children, previousQuestions, 'Failed generation preserves the previous quiz');
  assert.ok(nodes.get('generation-status').textContent.includes('rejected the API key'));
  assert.equal(vm.runInContext('quizRequestNote', ui), 'Focus on plant biology and mitosis.', 'A confirmed note remains available after a provider error');
  assert.equal(nodes.get('generation-dialog').open, false, 'Provider errors always dismiss the loading overlay');
  ui.fetch = async url => { assert.equal(url, '/api/session'); return new Response(JSON.stringify({ ready: true, token: 'old-server-token' })); };
  await vm.runInContext('generateQuiz()', ui);
  assert.ok(nodes.get('generation-status').textContent.includes('enable request notes'), 'Guidance is never silently ignored by an older server');
  assert.equal(nodes.get('questions').children, previousQuestions);
  let requestStarted; const started = new Promise(resolve => requestStarted = resolve);
  ui.fetch = async (url, options) => {
    if (url === '/api/session') return new Response(JSON.stringify({ token: 'token', ready: true, requestNotes: true, model: DEFAULT_MODEL }));
    return new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(new DOMException('Canceled', 'AbortError'))); requestStarted(); });
  };
  const pendingGeneration = vm.runInContext('generateQuiz()', ui); await started;
  assert.equal(nodes.get('generate').disabled, true);
  assert.equal(nodes.get('generation-dialog').open, true);
  let preventedEscape = false;
  nodes.get('generation-dialog').listeners.cancel({ preventDefault() { preventedEscape = true; } }); await pendingGeneration;
  assert.equal(preventedEscape, true, 'Escape cancels the request rather than leaving generation running behind a closed dialog');
  assert.equal(nodes.get('generation-dialog').open, false);
  assert.ok(nodes.get('generation-status').textContent.includes('canceled'));
  assert.equal(nodes.get('generate').disabled, false);
  assert.equal(nodes.get('cancel-generation').hidden, true);

  const modelPreferences = new Map([['quiz.openrouter.model', 'test/paid']]);
  ui.localStorage = { getItem: key => modelPreferences.get(key) || null, setItem: (key, value) => modelPreferences.set(key, value) };
  const modelOptions = [
    { id: 'openrouter/free', name: 'Free router', free: true },
    { id: 'test/quiz:free', name: 'Free quiz model', free: true },
    { id: 'test/paid', name: 'Paid quiz model', free: false },
  ];
  const modelRequests = [];
  ui.fetch = async (url, options) => {
    if (url === '/api/session') return new Response(JSON.stringify({ token: 'router-token', ready: true, provider: 'openrouter', providerName: 'OpenRouter', model: 'test/quiz:free', modelSelection: true, freshRetakes: true, fullRetakes: true, requestNotes: true }));
    if (url === '/api/models') return new Response(JSON.stringify({ models: modelOptions }));
    assert.equal(url, '/api/generate');
    const request = JSON.parse(options.body); modelRequests.push(request);
    assert.ok(!options.headers.Authorization, 'The model selector never holds the provider key');
    return new Response(JSON.stringify({ event: 'complete', quiz: DEMO, provider: 'openrouter', model: request.model }) + '\n');
  };
  await vm.runInContext('loadProviderSettings()', ui);
  assert.equal(nodes.get('openrouter-settings').hidden, false);
  assert.equal(nodes.get('openrouter-model').value, 'test/quiz:free', 'The launcher-selected model takes precedence over older browser preferences');
  assert.ok(nodes.get('openrouter-model').children[0].label.includes('Free'));
  assert.ok(nodes.get('openrouter-model').children[1].label.includes('Paid'));
  assert.ok(nodes.get('model-cost-note').textContent.includes('Free model'));
  nodes.get('openrouter-model').value = 'test/quiz:free'; nodes.get('openrouter-model').listeners.change();
  assert.equal(modelPreferences.get('quiz.openrouter.model'), 'test/paid', 'The browser does not persist session overrides over launcher choices');
  assert.ok(nodes.get('model-cost-note').textContent.includes('Free model'));
  await vm.runInContext('generateQuiz()', ui);
  assert.equal(modelRequests[0].model, 'test/quiz:free', 'The selected model is sent with the quiz request');
  nodes.get('edit-setup').listeners.click();
  nodes.get('openrouter-model').value = 'test/paid'; nodes.get('openrouter-model').listeners.change();
  vm.runInContext('checkAnswers({preventDefault(){}})', ui);
  await nodes.get('retake-missed').listeners.click();
  assert.equal(modelRequests[1].model, 'test/quiz:free', 'Retakes preserve the original quiz model even when a different model is selected for the next full quiz');
  const previousOptions = nodes.get('openrouter-model').children;
  ui.fetch = async () => new Response(JSON.stringify({ error: 'Model catalog temporarily unavailable.' }), { status: 502 });
  await nodes.get('refresh-models').listeners.click();
  assert.equal(nodes.get('openrouter-model').children, previousOptions, 'Catalog failures keep existing model choices');
  assert.equal(nodes.get('openrouter-model').disabled, false);
  assert.ok(nodes.get('model-status').textContent.includes('temporarily unavailable'));

  const server = createQuizServer({ apiKey: fakeKey, fetchImpl: mockOpenAI });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const page = await fetch(base); assert.equal(page.status, 200); assert.ok((await page.text()).includes('Generate my AI quiz'));
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const session = await (await fetch(base + '/api/session')).json(); assert.equal(session.ready, true); assert.ok(!JSON.stringify(session).includes(fakeKey));
    assert.equal(session.build, '2026-12-02-study-modes-v12', 'The running build can be distinguished from stale server processes');
    assert.equal(session.requestNotes, true);
    assert.equal(session.fullRetakes, true);
    assert.equal(session.phoneAccess, false);
    assert.equal((await fetch(base + '/api/session', { headers: { 'X-Forwarded-For': '100.64.0.2' } })).status, 403, 'Stale proxies are rejected when phone mode is disabled');
    assert.equal(session.freshRetakes, true);
    assert.equal((await fetch(base + '/server.cjs')).status, 404);
    assert.equal((await fetch(base + '/.env')).status, 404);
    assert.equal((await fetch(base + '/api/models')).status, 404, 'The OpenRouter catalog is unavailable for other providers');
    const post = (body, extra = {}) => fetch(base + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Origin': base, 'X-Quiz-Token': session.token, ...extra }, body: JSON.stringify(body) });
    assert.equal((await post({ text: source, counts }, { Origin: 'https://untrusted.example' })).status, 403);
    assert.equal((await post({ text: source, counts }, { 'X-Quiz-Token': '' })).status, 403);
    assert.equal((await post({ text: source, counts: { identification: -1 } })).status, 400);
    assert.equal((await post({ text: source, counts, requestNote: 'x'.repeat(2001) })).status, 400, 'The HTTP boundary rejects oversized request notes');
    assert.equal((await post({ text: source, counts, model: 'test/paid' })).status, 400, 'A browser cannot override a different provider model');
    assert.equal((await post({ text: source, counts, review: {} })).status, 400, 'Malformed review requests are rejected at the HTTP boundary');
    const generated = await post({ text: source, counts }); assert.equal(generated.status, 200);
    const messages = (await generated.text()).trim().split('\n').map(JSON.parse);
    assert.equal(messages.at(-1).event, 'complete'); assert.equal(messages.at(-1).quiz.length, 55);
    assert.ok(!JSON.stringify(messages).includes(fakeKey));
    const retake = await post({ ...reviewInput, review: { ...reviewInput.review, focusQuestions: reviewInput.review.focusQuestions.slice(0, 1) } });
    assert.equal(retake.status, 200);
    const retakeMessages = (await retake.text()).trim().split('\n').map(JSON.parse);
    assert.equal(retakeMessages.at(-1).event, 'complete');
    assert.equal(retakeMessages.at(-1).quiz.length, 4, 'One missed question still produces the full four-question quiz through HTTP');
    for (const type of types) assert.equal(retakeMessages.at(-1).quiz.filter(q => q.type === type).length, 1);
    assert.ok(retakeMessages.at(-1).quiz.every(q => !focusQuestions.some(old => old.prompt === q.prompt)), 'A fresh review completes through the real local HTTP route');
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  const phoneServer = createQuizServer({ apiKey: fakeKey, phone, fetchImpl: mockOpenAI });
  try {
    phoneServer.listen(0, '127.0.0.1'); await once(phoneServer, 'listening');
    const base = 'http://127.0.0.1:' + phoneServer.address().port;
    // Native fetch rewrites Host; use HTTP directly to simulate a reverse proxy accurately.
    const phoneFetch = (url, options = {}) => new Promise((resolve, reject) => {
      const request = require('node:http').request(url, { method: options.method || 'GET', headers: options.headers }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers })));
        response.on('error', reject);
      });
      request.on('error', reject); request.end(options.body);
    });
    const headers = { Host: new URL(phone.origin).host, 'X-Forwarded-For': '100.64.0.2', 'Tailscale-User-Login': phone.user };
    assert.equal((await phoneFetch(base, { headers })).status, 200, 'The phone can load the app through its private HTTPS proxy');
    const session = await (await phoneFetch(base + '/api/session', { headers })).json();
    assert.equal(session.phoneAccess, true); assert.equal(session.phoneOrigin, phone.origin);
    assert.ok(!JSON.stringify(session).includes(fakeKey) && !JSON.stringify(session).includes(phone.user));
    assert.equal((await phoneFetch(base + '/api/session', { headers: { ...headers, 'Tailscale-User-Login': '' } })).status, 403);
    assert.equal((await phoneFetch(base + '/api/session', { headers: { ...headers, 'Tailscale-User-Login': 'someone-else@example.test' } })).status, 403);
    assert.equal((await phoneFetch(base + '/api/session', { headers: { ...headers, Host: 'evil.example' } })).status, 403);
    assert.equal((await phoneFetch(base + '/api/session', { headers: { 'X-Forwarded-For': '100.64.0.2' } })).status, 403, 'A rewritten localhost Host cannot bypass identity checks');
    assert.equal((await phoneFetch(base + '/api/session', { headers: { ...headers, Host: new URL(base).host } })).status, 200, 'Trusted Tailscale proxies also work when Host is rewritten to loopback');
    assert.equal((await phoneFetch(base + '/api/session')).status, 200, 'The PC still works locally in phone mode');
    const post = extra => phoneFetch(base + '/api/generate', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Origin: phone.origin, 'X-Quiz-Token': session.token, ...extra }, body: JSON.stringify({ text: source, counts }) });
    assert.equal((await post({ Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post({ Origin: base })).status, 403);
    assert.equal((await post({ 'X-Quiz-Token': '' })).status, 403);
    const response = await post({}); assert.equal(response.status, 200);
    const messages = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(messages.at(-1).event, 'complete'); assert.equal(messages.at(-1).quiz.length, 55);
    assert.ok(!JSON.stringify(messages).includes(fakeKey));
  } finally { phoneServer.closeAllConnections(); await new Promise(resolve => phoneServer.close(resolve)); }
  const nimServer = createQuizServer({ apiKey: fakeKey, provider: 'nvidia', fetchImpl: async (...args) => {
    const response = await mockNVIDIA(...args), body = await response.json();
    const result = JSON.parse(body.choices[0].message.content);
    result.questions.forEach(q => q.sourceExcerpt = '');
    body.choices[0].message.content = JSON.stringify(result);
    return new Response(JSON.stringify(body));
  } });
  try {
    nimServer.listen(0, '127.0.0.1'); await once(nimServer, 'listening');
    const base = 'http://127.0.0.1:' + nimServer.address().port;
    const session = await (await fetch(base + '/api/session')).json();
    assert.equal(session.provider, 'nvidia'); assert.equal(session.providerName, 'NVIDIA NIM'); assert.equal(session.model, NVIDIA_MODEL);
    const response = await fetch(base + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Quiz-Token': session.token }, body: JSON.stringify({ text: source, counts }) });
    const messages = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(messages.at(-1).event, 'complete'); assert.equal(messages.at(-1).provider, 'nvidia'); assert.equal(messages.at(-1).quiz.length, 55);
    assert.ok(messages.at(-1).quiz.every(q => q.source.verified === false), 'A full quiz with no source quotes reaches the browser successfully');
    assert.ok(!JSON.stringify(messages).includes(fakeKey));
  } finally { nimServer.closeAllConnections(); await new Promise(resolve => nimServer.close(resolve)); }
  const openCodeServer = createQuizServer({ apiKey: fakeKey, provider: 'opencode', model: '  minimax-m2.7  ', fetchImpl: mockOpenCode });
  try {
    openCodeServer.listen(0, '127.0.0.1'); await once(openCodeServer, 'listening');
    const base = 'http://127.0.0.1:' + openCodeServer.address().port;
    const session = await (await fetch(base + '/api/session')).json();
    assert.equal(session.provider, 'opencode'); assert.equal(session.providerName, 'OpenCode Console'); assert.equal(session.model, 'minimax-m2.7');
    const response = await fetch(base + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Quiz-Token': session.token }, body: JSON.stringify({ text: source, counts }) });
    const messages = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(messages.at(-1).event, 'complete'); assert.equal(messages.at(-1).provider, 'opencode'); assert.equal(messages.at(-1).quiz.length, 55);
    assert.ok(!JSON.stringify(messages).includes(fakeKey));
  } finally { openCodeServer.closeAllConnections(); await new Promise(resolve => openCodeServer.close(resolve)); }
  const routerServer = createQuizServer({ apiKey: fakeKey, provider: 'openrouter', fetchImpl: mockOpenRouter });
  try {
    routerServer.listen(0, '127.0.0.1'); await once(routerServer, 'listening');
    const base = 'http://127.0.0.1:' + routerServer.address().port;
    const session = await (await fetch(base + '/api/session')).json();
    assert.equal(session.provider, 'openrouter'); assert.equal(session.model, 'openrouter/free'); assert.equal(session.modelSelection, true);
    const catalog = await (await fetch(base + '/api/models')).json();
    assert.ok(catalog.models.find(m => m.id === 'test/quiz:free').free);
    assert.equal(catalog.models.find(m => m.id === 'test/paid').free, false);
    assert.equal(catalog.models.find(m => m.id === 'test/unknown-price').free, false);
    assert.equal(catalog.models.find(m => m.id === 'test/blank-price').free, false);
    assert.equal(catalog.models.find(m => m.id === 'test/request-fee').free, false, 'A per-request fee must not be labeled free');
    assert.ok(catalog.models.some(m => m.id === 'openrouter/free'));
    assert.ok(!catalog.models.some(m => /credential|image|embedding/.test(m.id)), 'Credentials and non-text models are excluded from the selector');
    const post = body => fetch(base + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Quiz-Token': session.token }, body: JSON.stringify(body) });
    const beforeInvalid = routerBodies.length;
    assert.equal((await post({ text: source, counts, model: secretModels[3] })).status, 400);
    assert.equal(routerBodies.length, beforeInvalid, 'A key entered as a model never reaches OpenRouter');
    for (const [model, limit] of [['test/quiz:free', 8192], ['test/paid', 4096]]) {
      const response = await post({ text: source, counts, model });
      const messages = (await response.text()).trim().split('\n').map(JSON.parse);
      assert.equal(messages.at(-1).event, 'complete'); assert.equal(messages.at(-1).model, model);
      assert.equal(routerBodies.at(-1).model, model); assert.equal(routerBodies.at(-1).max_tokens, limit);
      assert.ok(!JSON.stringify(messages).includes(fakeKey));
    }
    assert.equal((await (await fetch(base + '/api/session')).json()).model, 'openrouter/free', 'Per-request model selection does not alter another browser session default');
  } finally { routerServer.closeAllConnections(); await new Promise(resolve => routerServer.close(resolve)); }
  const failedCatalogServer = createQuizServer({ apiKey: fakeKey, provider: 'openrouter', fetchImpl: async (url, options) => {
    if (url.endsWith('/models')) throw Error(fakeKey);
    return mockOpenRouter(url, options);
  } });
  try {
    failedCatalogServer.listen(0, '127.0.0.1'); await once(failedCatalogServer, 'listening');
    const base = 'http://127.0.0.1:' + failedCatalogServer.address().port;
    const response = await fetch(base + '/api/models'); assert.equal(response.status, 502);
    const message = await response.text(); assert.ok(!message.includes(fakeKey)); assert.ok(message.includes('free router'));
  } finally { failedCatalogServer.closeAllConnections(); await new Promise(resolve => failedCatalogServer.close(resolve)); }
  let sawAbort; const abortedRequest = new Promise(resolve => sawAbort = resolve);
  const busyServer = createQuizServer({ apiKey: fakeKey, fetchImpl: async (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => { sawAbort(); reject(new DOMException('Canceled', 'AbortError')); })) });
  try {
    busyServer.listen(0, '127.0.0.1'); await once(busyServer, 'listening');
    const base = 'http://127.0.0.1:' + busyServer.address().port;
    const session = await (await fetch(base + '/api/session')).json();
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Quiz-Token': session.token }, body: JSON.stringify({ text: source, counts }) };
    const stop = new AbortController();
    const pending = await fetch(base + '/api/generate', { ...options, signal: stop.signal });
    assert.equal(pending.status, 200);
    assert.equal((await fetch(base + '/api/generate', options)).status, 409, 'Only one paid generation can run at a time');
    stop.abort(); await abortedRequest;
  } finally { busyServer.closeAllConnections(); await new Promise(resolve => busyServer.close(resolve)); }
  if (process.platform === 'win32') {
    const launcher = fs.readFileSync(__dirname + '/Start Phone Quiz.cmd', 'utf8');
    assert.ok(launcher.includes('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Phone Access.ps1"'));
    assert.equal(fs.existsSync(__dirname + '/Start Quiz.cmd'), false, 'The obsolete desktop CMD is removed');
    const command = fs.readFileSync(__dirname + '/Start Quiz.ps1', 'utf8');
    const phoneCommand = fs.readFileSync(__dirname + '/Phone Access.ps1', 'utf8');
    assert.ok(phoneCommand.includes("Join-Path $PSScriptRoot 'Start Quiz.ps1'"), 'Phone access calls the provider helper directly');
    assert.ok(command.includes("Read-Host 'Choose [1-5]'"));
    const encodedPhone = Buffer.from(phoneCommand).toString('base64');
    require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command', `[void][scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPhone}')))`], { windowsHide: true, stdio: 'pipe' });
    // Let fixture failures report their cause instead of the launcher's generic UI error.
    const testCommand = command.replace("Write-Host 'Could not start. Check Node.js, the selected model, and your key input, then try again.'", 'throw');
    const encoded = Buffer.from(testCommand).toString('base64');
    require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command', `[void][scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))`], { windowsHide: true, stdio: 'pipe' });
    const path = require('node:path');
    const tempBase = path.resolve(require('node:os').tmpdir());
    const testStore = fs.mkdtempSync(path.join(tempBase, 'pdf-quiz-keys-test-'));
    const settingsDir = path.join(testStore, 'TopicToTest');
    const keyFor = provider => fakeKey + '-' + provider;
    const privateStep = (prompt, value) => ({ prompt, value, secure: true });
    const rememberStep = value => ({ prompt: 'Remember this key', value, secure: false });
    function runSetup(provider, entries, options = {}) {
      const fixtures = Buffer.from(JSON.stringify(entries)).toString('base64');
      const setup = `
# This execution host can pre-load duplicate ACL type data. Reset only this test child.
Remove-TypeData -TypeName System.Security.AccessControl.ObjectSecurity -ErrorAction SilentlyContinue
Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
$global:quizTestInputs = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${fixtures}')) | ConvertFrom-Json
$global:quizTestIndex = 0
function global:Read-Host {
    param([string]$Prompt, [switch]$AsSecureString)
    if ($global:quizTestIndex -ge $global:quizTestInputs.Count) { throw 'Unexpected extra prompt.' }
    $entry = $global:quizTestInputs[$global:quizTestIndex++]
    if ($Prompt -notlike ($entry.prompt + '*')) { throw 'Unexpected prompt order.' }
    if ([bool]$entry.secure -ne [bool]$AsSecureString) { throw 'Keys and model inputs must be hidden.' }
    if ($AsSecureString) { if ([string]::IsNullOrEmpty($entry.value)) { return (New-Object Security.SecureString) }; ConvertTo-SecureString $entry.value -AsPlainText -Force } else { return $entry.value }
}
function global:node {
    if ($args[0] -eq '-e') {
        & $env:QUIZ_TEST_NODE @args
        $global:LASTEXITCODE = $LASTEXITCODE
    } else {
        if ([Environment]::GetEnvironmentVariable($env:QUIZ_TEST_KEY_ENV, 'Process') -ne $env:QUIZ_TEST_EXPECT_KEY) { throw 'Wrong key reached server startup.' }
        if ($env:QUIZ_PROVIDER -eq 'opencode' -and $env:OPENCODE_MODEL -ne 'minimax-m2.7') { throw 'Wrong model reached server startup.' }
        if ($env:QUIZ_PROVIDER -eq 'openrouter' -and $env:OPENROUTER_MODEL -ne $env:QUIZ_TEST_EXPECT_MODEL) { throw 'Wrong OpenRouter model reached server startup.' }
        if ($global:quizTestIndex -ne $global:quizTestInputs.Count) { throw 'Expected prompts were skipped.' }
        Write-Host 'TEST_SERVER_START'
        $global:LASTEXITCODE = 0
    }
}
& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')))) ${options.forget ? '-ForgetSavedKeys' : ''}
`;
      const result = require('node:child_process').spawnSync('powershell.exe', ['-NoProfile', '-Command', setup], {
        env: {
          ...process.env, LOCALAPPDATA: testStore, QUIZ_PROVIDER: provider, QUIZ_APP_DIR: __dirname, QUIZ_TEST_NODE: process.execPath,
          QUIZ_TEST_KEY_ENV: { opencode: 'OPENCODE_API_KEY', nvidia: 'NVIDIA_API_KEY', openai: 'OPENAI_API_KEY', openrouter: 'OPENROUTER_API_KEY' }[provider],
          QUIZ_TEST_EXPECT_KEY: options.key || keyFor(provider),
          QUIZ_TEST_EXPECT_MODEL: options.model || 'openrouter/free',
          OPENCODE_API_KEY: '', NVIDIA_API_KEY: '', OPENAI_API_KEY: '', OPENROUTER_API_KEY: '', OPENCODE_MODEL: '', OPENROUTER_MODEL: '',
          ...options.env,
        },
        windowsHide: true, encoding: 'utf8', timeout: 10000,
      });
      assert.equal(result.status, 0, 'Launcher behavior: ' + result.stdout + result.stderr);
      if (!options.forget && !options.menuForget) assert.match(result.stdout, /TEST_SERVER_START/);
      assert.ok(!result.stdout.includes(fakeKey) && !result.stdout.includes(secretModels[0]), 'Private input must not be echoed');
      assert.equal(result.stderr, '');
      return result.stdout;
    }
    try {
      runSetup('nvidia', [{ prompt: 'Choose', value: 'invalid', secure: false }, { prompt: 'Choose', value: '1', secure: false }, privateStep('API KEY:', keyFor('nvidia')), rememberStep('n')], { env: { QUIZ_PROVIDER: '' } });
      assert.match(runSetup('nvidia', [{ prompt: 'Choose', value: '5', secure: false }], { forget: false, env: { QUIZ_PROVIDER: '' }, menuForget: true }), /Forgot saved API keys/);
      const routerSetup = runSetup('openrouter', [{ prompt: 'Choose', value: '4', secure: false }, privateStep('API KEY:', keyFor('openrouter')), privateStep('MODEL ID:', secretModels[3]), privateStep('MODEL ID:', 'test/quiz:free'), rememberStep('n')], { model: 'test/quiz:free', env: { QUIZ_PROVIDER: '' } });
      assert.match(routerSetup, /model ID, not an API key/, 'OpenRouter uses the same private model validation and retry as OpenCode');
      runSetup('openrouter', [], { model: 'test/paid', env: { OPENROUTER_API_KEY: keyFor('openrouter'), OPENROUTER_MODEL: 'test/paid' } });
      runSetup('openrouter', [privateStep('MODEL ID:', 'test/quiz:free')], { model: 'test/quiz:free', env: { OPENROUTER_API_KEY: keyFor('openrouter'), OPENROUTER_MODEL: secretModels[3] } });
      for (const inheritedModel of ['', secretModels[0]]) {
        const entries = [privateStep('API KEY:', keyFor('opencode'))];
        if (!inheritedModel) entries.push(privateStep('MODEL ID:', keyFor('opencode')));
        entries.push(privateStep('MODEL ID:', 'minimax-m2.7'), rememberStep('n'));
        assert.match(runSetup('opencode', entries, { env: { OPENCODE_MODEL: inheritedModel } }), /model ID, not an API key/);
        assert.equal(fs.existsSync(settingsDir), false, 'Declining remember creates no key file');
      }
      const encryptionProbe = require('node:child_process').spawnSync('powershell.exe', ['-NoProfile', '-Command', `
$ErrorActionPreference = 'Stop'
Remove-TypeData -TypeName System.Security.AccessControl.ObjectSecurity -ErrorAction SilentlyContinue
Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
try {
    $value = ConvertTo-SecureString 'dummy-quiz-encryption-probe' -AsPlainText -Force
    try { $null = ConvertFrom-SecureString $value } finally { $value.Dispose() }
    exit 0
} catch {
    if ($_.Exception.Message -match 'user profile loaded|data protection operation was unsuccessful') { exit 2 }
    Write-Output 'Unexpected Windows encryption probe failure.'
    exit 1
}`], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
      assert.ok([0, 2].includes(encryptionProbe.status), 'Windows encryption must work or report the known unloaded-profile limitation');
      const canEncrypt = encryptionProbe.status === 0;
      for (const provider of ['opencode', 'nvidia', 'openai', 'openrouter']) {
        const entries = [privateStep('API KEY:', keyFor(provider))];
        if (provider === 'opencode') entries.push(privateStep('MODEL ID:', 'minimax-m2.7'));
        if (provider === 'openrouter') entries.push(privateStep('MODEL ID:', 'openrouter/free'));
        entries.push(rememberStep(provider === 'opencode' ? '' : 'y'));
        const output = runSetup(provider, entries);
        if (canEncrypt) {
          assert.match(output, /Remembered securely/);
          const xmlBytes = fs.readFileSync(path.join(settingsDir, provider + '.xml'));
          const contents = xmlBytes.toString(xmlBytes[0] === 0xff && xmlBytes[1] === 0xfe ? 'utf16le' : 'utf8');
          assert.ok(!contents.includes(fakeKey), 'The persisted file must not contain the plaintext key');
          assert.match(contents, /<SS N="ApiKey">[a-f0-9]+<\/SS>/i, 'Windows serializes a DPAPI-encrypted SecureString');
          assert.match(runSetup(provider, []), /Using your remembered API key/, 'A separate process reuses the saved key and model without prompts');
        } else {
          assert.match(output, /Could not save the key. You can still use it for this session/);
          assert.deepEqual(fs.readdirSync(settingsDir), [], 'Failed encryption leaves no plaintext or partial credential file');
        }
      }
      if (!canEncrypt) console.log('SKIP: DPAPI save/decrypt roundtrip needs a loaded Windows user profile, unavailable in this agent process. Encryption-failure/session-only behavior was verified; no plaintext fallback is used.');
      const nvidiaPath = path.join(settingsDir, 'nvidia.xml');
      if (!canEncrypt) fs.writeFileSync(nvidiaPath, 'unreadable saved settings');
      const savedNvidia = fs.readFileSync(nvidiaPath, 'utf8');
      runSetup('nvidia', [], { key: keyFor('nvidia') + '-env', env: { NVIDIA_API_KEY: keyFor('nvidia') + '-env' } });
      assert.equal(fs.readFileSync(nvidiaPath, 'utf8'), savedNvidia, 'An explicit environment key takes priority without reading or overwriting the saved key');
      fs.writeFileSync(path.join(settingsDir, 'opencode.xml'), 'not valid saved settings');
      const recovered = runSetup('opencode', [privateStep('API KEY:', keyFor('opencode')), privateStep('MODEL ID:', 'minimax-m2.7'), rememberStep(canEncrypt ? 'y' : 'n')]);
      assert.match(recovered, /Could not unlock the saved key/);
      if (canEncrypt) assert.match(runSetup('opencode', []), /Using your remembered API key/, 'Unreadable settings can be replaced and reused');
      else fs.writeFileSync(path.join(settingsDir, 'openai.xml'), 'unreadable saved settings');
      assert.match(runSetup('opencode', [], { forget: true }), /Forgot saved API keys/);
      for (const provider of ['opencode', 'nvidia', 'openai', 'openrouter']) assert.equal(fs.existsSync(path.join(settingsDir, provider + '.xml')), false, 'Forget removes each provider key and model');
      runSetup('opencode', [privateStep('API KEY:', keyFor('opencode')), privateStep('MODEL ID:', 'minimax-m2.7'), rememberStep('n')]);
    } finally {
      const cleanupPath = path.resolve(testStore);
      assert.equal(path.dirname(cleanupPath), tempBase);
      assert.ok(path.basename(cleanupPath).startsWith('pdf-quiz-keys-test-'));
      fs.rmSync(cleanupPath, { recursive: true, force: true });
    }
  }
  console.log('PASS: optional request-note dialogs before generation/retakes, cancel/Escape without AI requests, note validation/prefill/edit/retry, guidance in every batch across all providers, full retakes/scoring/review and private phone security. No real AI requests were made.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
