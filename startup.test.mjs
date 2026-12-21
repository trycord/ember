import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('startup loads the bot-local or explicit env file without overriding host settings', {
  timeout: 5000,
  skip: typeof process.loadEnvFile !== 'function',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ember-startup-'));
  const botDir = join(root, 'ember');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(botDir);
  for (const name of ['bot.mjs', 'watch.mjs', 'interactions.mjs']) {
    await copyFile(new URL(name, import.meta.url), join(botDir, name));
  }
  await symlink(fileURLToPath(new URL('node_modules', import.meta.url)), join(botDir, 'node_modules'), 'junction');
  const tokens = [];
  const server = createServer((req, res) => {
    tokens.push(req.headers.authorization);
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"fixture"}');
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const settings = `TRYCORD_BASE_URL=http://127.0.0.1:${server.address().port}\nTRYCORD_COMMUNITY=demo\nTRYCORD_CHANNEL=general\n`;
  const run = env => promisify(execFile)(process.execPath, [join(botDir, 'bot.mjs'), 'ping'], { cwd: root, env });
  await assert.rejects(run({}), /Set TRYCORD_BASE_URL in the host process environment/);
  await writeFile(join(botDir, '.env'), settings + 'TRYCORD_BOT_TOKEN=local-fixture\n');
  await writeFile(join(root, '.env'), settings + 'TRYCORD_BOT_TOKEN=explicit-fixture\n');
  assert.match((await run({})).stdout, /Posted message fixture/);
  assert.match((await run({ TRYCORD_ENV_FILE: join(root, '.env') })).stdout, /Posted message fixture/);
  assert.match((await run({ TRYCORD_BOT_TOKEN: 'host-fixture' })).stdout, /Posted message fixture/);
  await assert.rejects(run({ TRYCORD_ENV_FILE: join(root, 'missing.env') }), /Cannot read TRYCORD_ENV_FILE/);
  assert.deepEqual(tokens, ['Bearer local-fixture', 'Bearer explicit-fixture', 'Bearer host-fixture']);
});

test('startup explains identity 404s and never follows a redirect with credentials', async t => {
  const calls = [];
  let kind = 'html';
  const server = createServer((req, res) => {
    calls.push(req.url);
    if (kind === 'redirect') {
      res.writeHead(307, { location: '/must-not-follow' }).end();
    } else if (kind === 'missing-application') {
      res.writeHead(404, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no such application' } }));
    } else {
      res.writeHead(404, { 'content-type': 'text/html' }).end('<h1>Secret upstream detail</h1>');
    }
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const bot = fileURLToPath(new URL('./bot.mjs', import.meta.url));
  const base = 'http://127.0.0.1:' + server.address().port;
  const run = (baseUrl = base) => promisify(execFile)(process.execPath, [bot, 'serve'], {
    env: { TRYCORD_BASE_URL: baseUrl, TRYCORD_BOT_TOKEN: 'only-a-test-token' },
  });
  const refuses = (phrase) => (failure) => {
    assert.match(failure.stderr, phrase);
    assert.doesNotMatch(failure.stderr, /Secret upstream detail|only-a-test-token/);
    return true;
  };
  await assert.rejects(run(base + '/app'), refuses(/must be the API instance root/));
  await assert.rejects(run(base + '/api/v1'), refuses(/must be the API instance root/));
  assert.deepEqual(calls, []);
  await assert.rejects(run(), refuses(/bot API route was not found/));
  kind = 'missing-application';
  await assert.rejects(run(), refuses(/could not find this bot application/));
  kind = 'redirect';
  await assert.rejects(run(), refuses(/The token was not forwarded/));
  assert.deepEqual(calls, Array(3).fill('/api/v1/applications/self'));
});

test('registration entry point writes only four static commands with the operator credential', async t => {
  const calls = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    calls.push({ path: req.url, method: req.method, auth: req.headers.authorization,
      command: JSON.parse(Buffer.concat(parts).toString()) });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ command: calls.at(-1).command }));
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const bot = fileURLToPath(new URL('./bot.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [bot, 'register'], { env: {
    TRYCORD_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    TRYCORD_BOT_TOKEN: 'never-use-this-for-register',
    TRYCORD_COMMAND_ADMIN_TOKEN: 'operator-fixture',
    TRYCORD_COMMUNITY: 'test-community',
    TRYCORD_APPLICATION_ID: 'test-app',
  } });
  assert.deepEqual(calls.map(x => x.command.name), ['status-ping', 'status-about', 'status-help', 'status-check']);
  assert.ok(calls.every(x=>x.path==='/api/v1/communities/test-community/applications/test-app/commands'
    && x.method==='PUT' && x.auth==='Bearer operator-fixture'
    && typeof x.command.response==='string' && !x.command.options?.length));
  assert.match(calls[0].command.response, /not a live uptime check/);
  assert.match(calls[3].command.response, /timezone.*exact error.*Do not share passwords or tokens/);
  assert.match(stdout, /Registered \/status-ping, \/status-about, \/status-help, \/status-check/);
});
