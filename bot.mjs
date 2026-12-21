import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { Client } from '@trycord/bot';
import { interactionSettings, registerLiveCommand, runInteractionWorker } from './interactions.mjs';
import { recoveryPoster, trycordReady, watchSettings, watchTrycord } from './watch.mjs';

const commands = [
  { name: 'status-ping', description: 'Check the bot command route', response: '🏓 The Status Bot command route is responding. This is not a live uptime check.' },
  { name: 'status-about', description: 'What this bot does', response: 'I am the Trycord Status Bot. I post status cards on operator request. My slash replies run on Trycord even when my host is offline.' },
  { name: 'status-help', description: 'List the Status Bot commands', response: 'Status Bot commands: /status-ping tests command replies; /status-about explains the bot; /status-check gives you an incident checklist.' },
  { name: 'status-check', description: 'Show the incident triage checklist', response: 'If something is not working: 1) Confirm which Trycord instance you are using. 2) Try another channel to tell a channel issue from a wider one. 3) Report the time and timezone, affected feature, and exact error to your instance operator. Do not share passwords or tokens. This command does not run live checks.' },
];

function required(env, key) {
  const value = env[key]?.trim();
  if (!value) throw new Error('Set ' + key + ' in the host process environment or Ember’s .env file.');
  return value;
}

export function instanceUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Set TRYCORD_BASE_URL to an absolute HTTPS instance URL.'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local))
      || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTPS instance URL without credentials, query, or fragment. Loopback HTTP is allowed for development.');
  }
  if (/\/(?:app|api\/v1)(?:\/|$)/i.test(url.pathname)) {
    throw new Error('TRYCORD_BASE_URL must be the API instance root, without /app or /api/v1 (for hosted Trycord: https://api.trycord.dev).');
  }
  return url.href;
}

export async function publishStatus(client, community, channel, rich) {
  if (!rich) return client.send(community, channel, '🏓 Status Bot is online.');
  const result = await client.rest.request({
    method: 'POST',
    path: '/communities/' + encodeURIComponent(community) + '/channels/' + encodeURIComponent(channel) + '/messages',
    body: { embeds: [{
      title: 'Status Bot is online',
      description: 'A real Trycord bot account sent this card.',
      fields: [{ name: 'Mode', value: 'Demo' }, { name: 'Trigger', value: 'Manual run' }],
    }] },
  });
  if (!result?.embeds?.some(item => item.kind === 'bot-card')) {
    throw new Error('The server did not return a bot card. Update its embed support or use the plain ping.');
  }
  return result;
}

export function healthServer() {
  return createServer((req, res) => {
    const ok = req.method === 'GET' && req.url === '/health';
    res.writeHead(ok ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(ok ? '{"ok":true}' : '{"error":"Not found"}');
  });
}

async function verifyApplication(client) {
  try {
    await client.rest.request({ path: '/applications/self' });
  } catch (error) {
    if (error?.status === 404) {
      // Classify only the exact identity-route envelope. Never log upstream
      // HTML, arbitrary response text, or anything resembling credentials.
      const detail = error.body?.error;
      if (detail?.code === 'NOT_FOUND' && detail.message === 'no such application') {
        throw new Error('The Trycord API could not find this bot application. Set TRYCORD_BOT_TOKEN to the token from the application’s Bot page, not a Developer API Key, and use the same instance.');
      }
      throw new Error('The Trycord bot API route was not found. Use the API instance root for TRYCORD_BASE_URL (hosted: https://api.trycord.dev), without /app or /api/v1. Self-hosters should also check that the versioned developer API is enabled.');
    }
    if (error?.status === 401) throw new Error('Trycord rejected TRYCORD_BOT_TOKEN (HTTP 401). Use the bot application token from this instance.');
    if (error?.status >= 300 && error.status < 400) {
      throw new Error('The configured Trycord API redirected the identity check. Set TRYCORD_BASE_URL to the final API instance root. The token was not forwarded.');
    }
    throw error;
  }
}

async function main(mode, env) {
  if (!['serve', 'ping', 'card', 'register', 'register-live'].includes(mode)) throw new Error('Choose serve, ping, card, register, or register-live.');
  const baseUrl = instanceUrl(required(env, 'TRYCORD_BASE_URL'));
  const tokenName = mode === 'register' ? 'TRYCORD_COMMAND_ADMIN_TOKEN' : 'TRYCORD_BOT_TOKEN';
  const token = required(env, tokenName);
  const client = new Client({ baseUrl, token, maxRetries: 0 });
  client.rest.fetchImpl = (url, init) => fetch(url, { ...init, redirect: 'manual' });
  if (mode === 'serve') {
    const watch = watchSettings(env);
    const interactions = interactionSettings(env);
    // Certify the credential once. The health endpoint never triggers work.
    await verifyApplication(client);
    const port = Number(env.PORT || '8080');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
    const server = healthServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, env.HOST || '127.0.0.1', resolve);
    });
    const controller = new AbortController();
    const stop = () => {
      controller.abort();
      server.close();
      server.closeIdleConnections();
    };
    const signals = ['SIGINT', 'SIGTERM'];
    for (const signal of signals) process.once(signal, stop);
    console.log('Status Bot ready. GET /health shows the host process is up.');
    if (watch || interactions) {
      const tasks = [];
      if (watch) {
        console.log('Status Watch enabled. Recovery notices only; startup is silent.');
        tasks.push(watchTrycord({
          probe: () => trycordReady(baseUrl, { signal: controller.signal }),
          postRecovery: recoveryPoster(baseUrl, token, watch, controller.signal),
          intervalMs: watch.intervalMs, signal: controller.signal,
        }));
      }
      if (interactions) {
        const worker = new Client({ baseUrl, token, maxRetries: 0 });
        worker.rest.fetchImpl = (url, init) => fetch(url, {
          ...init, credentials: 'omit', redirect: 'manual',
          signal: AbortSignal.any([init.signal, controller.signal, AbortSignal.timeout(4_000)].filter(Boolean)),
        });
        tasks.push(runInteractionWorker({rest: worker.rest, baseUrl, signal: controller.signal}));
      }
      try {
        await Promise.all(tasks);
      } finally {
        stop();
        await Promise.allSettled(tasks);
        for (const signal of signals) process.off(signal, stop);
      }
    }
    return;
  }
  if (mode === 'register-live') {
    await verifyApplication(client);
    await registerLiveCommand(client.rest);
    console.log('Registered /status-live.');
    return;
  }
  const community = required(env, 'TRYCORD_COMMUNITY');
  if (mode === 'register') {
    const id = required(env, 'TRYCORD_APPLICATION_ID');
    for (const command of commands) await client.registerCommand(community, id, command);
    console.log('Registered ' + commands.map(command => '/' + command.name).join(', ') + '.');
    return;
  }
  const result = await publishStatus(client, community, required(env, 'TRYCORD_CHANNEL'), mode === 'card');
  console.log('Posted message ' + result.id);
}

function loadConfig() {
  const explicit = process.env.TRYCORD_ENV_FILE?.trim();
  if (typeof process.loadEnvFile !== 'function') {
    if (explicit) throw new Error('TRYCORD_ENV_FILE needs Node 20.12 or newer. Use node --env-file on this version.');
    return;
  }
  try {
    process.loadEnvFile(explicit || new URL('./.env', import.meta.url));
  } catch (error) {
    if (!explicit && error?.code === 'ENOENT') return;
    if (explicit) throw new Error('Cannot read TRYCORD_ENV_FILE. Check that the file exists and is readable.');
    throw new Error('Cannot read Ember’s .env file.');
  }
}

async function start() {
  loadConfig();
  return main(process.argv[2] || 'serve', process.env);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch(error => {
    if (Number.isInteger(error?.status)) console.error('Trycord rejected the request (HTTP ' + error.status + ').');
    else if (error?.constructor === Error) console.error(error.message);
    else console.error('Could not complete the request.');
    process.exitCode = 1;
  });
}
