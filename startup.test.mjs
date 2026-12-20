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
  for (const name of ['bot.mjs', 'watch.mjs']) {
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
