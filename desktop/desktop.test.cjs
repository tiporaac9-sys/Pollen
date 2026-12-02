'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { emptySettings, validateProfile, createSettingsStore } = require('./settings-store.cjs');
const { createQuizServer } = require('../server.cjs');

test('encrypted provider settings survive restart; invalid input and encryption failures keep prior settings', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'topic-to-test-store-'));
  const file = path.join(directory, 'credentials.bin');
  const key = randomBytes(32);
  // Substitute encryption in unit tests; production uses Electron safeStorage.
  const encrypt = text => { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]); };
  const decrypt = data => { const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); cipher.setAuthTag(data.subarray(12, 28)); return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8'); };
  try {
    const store = createSettingsStore({ file, encrypt, decrypt });
    assert.deepEqual(await store.load(), emptySettings());
    const value = emptySettings(); value.providers.openrouter = { apiKey: 'test-private-router-key', model: 'test/quiz:free' }; value.providers.opencode = { apiKey: 'test-private-console-key', model: 'minimax-m2.7' };
    await store.save(value);
    const bytes = await fs.readFile(file);
    for (const secret of ['test-private-router-key', 'test-private-console-key', 'test/quiz:free']) assert.ok(!bytes.includes(Buffer.from(secret)));
    assert.deepEqual(await createSettingsStore({ file, encrypt, decrypt }).load(), value);
    await assert.rejects(store.save({ ...value, providers: { openrouter: { apiKey: 'test-private-router-key', model: 'sk-secret-in-model' } } }), /model ID, not an API key/);
    await assert.rejects(createSettingsStore({ file, encrypt: () => { throw Error(); }, decrypt }).save(value), /could not encrypt/);
    assert.deepEqual(await fs.readFile(file), bytes, 'Failed encryption cannot replace existing settings');
    assert.deepEqual(await fs.readdir(directory), ['credentials.bin']);
    delete value.providers.openrouter; await store.save(value);
    assert.equal((await store.load()).providers.openrouter, undefined);
    assert.ok((await store.load()).providers.opencode);
    await fs.writeFile(file, 'damaged encrypted settings');
    await assert.rejects(store.load(), /Could not unlock/);
    assert.throws(() => validateProfile('__proto__', { apiKey: 'test', model: 'test' }), /provider/);
    assert.throws(() => validateProfile('openrouter', { apiKey: 'test\nkey', model: 'test' }), /valid API key/);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('topic-to-test-store-'));
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('desktop server uses an available port and serves only approved bundled PDF assets', async () => {
  const pdfDirectory = path.dirname(require.resolve('pdfjs-dist/package.json'));
  const server = createQuizServer({ provider: 'openrouter', apiKey: 'test-private-key', pdfDirectory });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(base), html = await response.text();
    assert.equal(response.status, 200);
    assert.ok(!response.headers.get('content-security-policy').includes('cdnjs'));
    assert.ok(html.includes('desktop-settings'));
    const artwork = await fetch(base + '/assets/pdf.png');
    assert.equal(artwork.status, 200);
    assert.equal(artwork.headers.get('content-type'), 'image/png');
    for (const asset of ['build/pdf.mjs', 'build/pdf.worker.mjs', 'standard_fonts/LiberationSans-Regular.ttf', 'cmaps/Adobe-Japan1-UCS2.bcmap', 'wasm/openjpeg.wasm']) {
      const response = await fetch(base + '/pdfjs/' + asset); assert.equal(response.status, 200, asset); await response.arrayBuffer();
    }
    for (const denied of ['/pdfjs/package.json', '/pdfjs/../server.cjs', '/pdfjs/build/../../desktop/main.cjs', '/pdfjs/build/%2e%2e%2fpackage.json', '/desktop/main.cjs', '/credentials.bin', '/node_modules/pdfjs-dist/package.json']) assert.equal((await fetch(base + denied)).status, 404, denied);
    const info = await (await fetch(base + '/api/session')).json();
    assert.ok(!JSON.stringify(info).includes('test-private-key'));
    const denied = await fetch(base + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.com', 'X-Quiz-Token': info.token }, body: '{}' });
    assert.equal(denied.status, 403);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
