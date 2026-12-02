'use strict';
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);
const PHONE_PORT = 8443;
const QUIZ_TARGET = 'http://127.0.0.1:8795';

function validatePhoneAccess(phone) {
  if (!phone) return null;
  let url;
  try { url = new URL(phone.origin); } catch { throw Error('Start Phone Quiz.cmd to configure the private phone address.'); }
  if (url.protocol !== 'https:' || url.port !== String(PHONE_PORT) || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.){2,}ts\.net$/i.test(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error('Phone access requires a private Tailscale HTTPS address on port 8443.');
  if (typeof phone.user !== 'string' || !phone.user.trim() || phone.user.length > 254 || /[^\x21-\x7e]/.test(phone.user)) throw Error('Start Phone Quiz.cmd while signed in to your personal Tailscale account.');
  return { origin: url.origin, host: url.host, user: phone.user.trim().toLowerCase() };
}

function privateEndpoint(config, { required = false } = {}) {
  const matches = Object.entries(config.Web ?? {}).filter(([host]) => host.endsWith(':' + PHONE_PORT));
  if (Object.entries(config.AllowFunnel ?? {}).some(([host, enabled]) => host.endsWith(':' + PHONE_PORT) && enabled)) throw Error('Port 8443 is configured for public Funnel access. Disable that configuration before using private quiz sharing.');
  if (!matches.length) {
    if (required || config.TCP?.[PHONE_PORT]) throw Error('Tailscale port 8443 is unavailable or belongs to another service. No configuration was overwritten.');
    return false;
  }
  for (const [, site] of matches) {
    const handlers = site.Handlers ?? {};
    if (Object.keys(handlers).length !== 1 || handlers['/']?.Proxy !== QUIZ_TARGET) throw Error('Tailscale port 8443 belongs to another service. No configuration was overwritten.');
  }
  return true;
}

function commandOptions() {
  const env = { ...process.env };
  // Networking helpers do not need the AI credentials inherited by this server.
  for (const name of ['OPENAI_API_KEY', 'NVIDIA_API_KEY', 'OPENCODE_API_KEY', 'OPENROUTER_API_KEY']) delete env[name];
  return { env, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 };
}

async function serveStatus(cli, run, options) {
  const result = await run(cli, ['serve', 'status', '--json'], options);
  const status = JSON.parse(result.stdout.trim() || '{}');
  if (!status || typeof status !== 'object' || Array.isArray(status)) throw Error('Tailscale returned an invalid sharing configuration.');
  return status;
}

async function startPhoneSharing(phone, cli, run = runFile) {
  const config = validatePhoneAccess(phone);
  if (!config || typeof cli !== 'string' || !cli) throw Error('Run Start Phone Quiz.cmd to enable private phone access.');
  const options = commandOptions();
  privateEndpoint(await serveStatus(cli, run, options));
  await run(cli, ['serve', '--bg', '--https=' + PHONE_PORT, QUIZ_TARGET], options);
  privateEndpoint(await serveStatus(cli, run, options), { required: true });
  return config.origin;
}

async function stopPhoneSharing(cli, run = runFile) {
  const options = commandOptions(), config = await serveStatus(cli, run, options);
  if (privateEndpoint(config)) await run(cli, ['serve', '--https=' + PHONE_PORT, 'off'], options);
}

if (require.main === module && process.argv[2] === '--stop') {
  stopPhoneSharing(process.env.QUIZ_TAILSCALE_CLI).then(() => console.log('Private quiz sharing stopped. Your other Tailscale services are unchanged.')).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { validatePhoneAccess, startPhoneSharing, stopPhoneSharing };
