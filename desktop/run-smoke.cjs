'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'topic-to-test-ui-'));
const environment = { ...process.env, QUIZ_SMOKE_PROFILE: profile };
if (process.argv.includes('--packaged')) environment.QUIZ_SMOKE_APP = path.resolve(__dirname, '../release/win-unpacked/resources/app.asar/desktop/main.cjs');
delete environment.ELECTRON_RUN_AS_NODE;
try {
  const run = flags => {
    const result = spawnSync(require('electron'), [path.join(__dirname, 'smoke.cjs'), ...flags], { env: environment, stdio: 'inherit', windowsHide: true, timeout: 90000 });
    assert.equal(result.status, 0, result.error?.message || 'Electron UI test failed.');
  };
  run([]);
  if (JSON.parse(fs.readFileSync(path.join(profile, 'smoke-result.json'))).remembered) run(['--restart']);
} finally {
  assert.equal(path.dirname(path.resolve(profile)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(profile).startsWith('topic-to-test-ui-'));
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
