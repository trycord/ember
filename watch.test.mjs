import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  recoveryDetector, recoveryNotice, recoveryPoster, trycordReady, watchSettings, watchTrycord,
} from './watch.mjs';

async function serverFixture(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('watch is off by default and requires an explicit channel and bounded interval', () => {
  assert.equal(watchSettings({}), null);
  assert.throws(() => watchSettings({ TRYCORD_WATCH_ENABLED: 'yes' }), /true or false/);
  const opted = { TRYCORD_WATCH_ENABLED: 'true', TRYCORD_COMMUNITY: 'test', TRYCORD_CHANNEL: 'status' };
  assert.deepEqual(watchSettings(opted), { community: 'test', channel: 'status', intervalMs: 30000 });
  assert.throws(() => watchSettings({ ...opted, TRYCORD_CHANNEL: '' }), /unencrypted test channel/);
  assert.throws(() => watchSettings({ ...opted, TRYCORD_WATCH_INTERVAL_SECONDS: '1' }), /integer from 10/);
});

test('suppresses startup chatter, transient failure, and duplicate healthy samples', () => {
  const detect = recoveryDetector();
  const inputs = [
    false, false, false, true, true,   // establish a silent baseline
    false, true, false, false, true,  // transient failure
    false, false, false, true, false, true, true, true, // one recovery
  ];
  assert.deepEqual(inputs.map(detect).flatMap((alert, index) => alert ? [index] : []), [16]);
});

test('HTTP watch sends just one authenticated recovery after an outage, with unauthenticated probes', { timeout: 5000 }, async t => {
  const probes = [];
  const posts = [];
  const sequence = [
    200, 200, 503, 200, 503, 503, 200,     // baseline and transient failures
    503, 503, 503, 200, 200, 200, 200,     // one confirmed recovery, no repeats
  ];
  const baseUrl = await serverFixture(t, async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/health') {
      probes.push({ token: req.headers.authorization, cookie: req.headers.cookie, method: req.method });
      const status = sequence[probes.length - 1] ?? 200;
      res.writeHead(status).end(JSON.stringify({ ok: status === 200, db: status === 200 ? 'ok' : 'unreachable' }));
      return;
    }
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    posts.push({ path: req.url, method: req.method, token: req.headers.authorization, body: JSON.parse(Buffer.concat(parts)) });
    res.writeHead(201).end('{"id":"fixture-message"}');
  });
  const control = new AbortController();
  t.after(() => control.abort());
  await watchTrycord({
    signal: control.signal, intervalMs: 1,
    probe: async () => {
      const result = await trycordReady(baseUrl + '/', { signal: control.signal });
      if (probes.length === sequence.length) control.abort();
      return result;
    },
    postRecovery: recoveryPoster(baseUrl, 'fixture-token', { community: 'night shift', channel: 'status' }, control.signal),
  });
  assert.equal(probes.length, sequence.length);
  for (const probe of probes) assert.deepEqual(probe, { token: undefined, cookie: undefined, method: 'GET' });
  assert.deepEqual(posts, [{
    path: '/api/v1/communities/night%20shift/channels/status/messages', method: 'POST',
    token: 'Bearer fixture-token', body: { content: recoveryNotice },
  }]);
});

test('never follows a redirect on either the credential-free probe or the SDK recovery POST', { timeout: 5000 }, async t => {
  let visits = 0;
  const destination = await serverFixture(t, (_req, res) => { visits++; res.end(); });
  const baseUrl = await serverFixture(t, (_req, res) => res.writeHead(307, { location: destination }).end());
  const { signal } = new AbortController();
  assert.equal(await trycordReady(baseUrl, { signal }), false);
  await assert.rejects(recoveryPoster(baseUrl, 'fixture-token', { community: 'test', channel: 'status' }, signal)());
  assert.equal(visits, 0);
});

test('ambiguous writes do not retry and shutdown aborts a hung health check', { timeout: 5000 }, async t => {
  const control = new AbortController();
  const sequence = [true, true, false, false, false, true, true, true, true];
  let attempts = 0;
  let warnings = 0;
  await watchTrycord({
    signal: control.signal, intervalMs: 1,
    probe: async () => {
      if (!sequence.length) control.abort();
      return sequence.shift();
    },
    postRecovery: async () => { attempts++; throw new Error('fixture disconnect after write'); },
    warn: () => { warnings++; },
  });
  assert.equal(attempts, 1);
  assert.equal(warnings, 1);

  let arrive;
  const arrived = new Promise(resolve => { arrive = resolve; });
  const baseUrl = await serverFixture(t, () => arrive());
  const shuttingDown = new AbortController();
  const running = watchTrycord({
    signal: shuttingDown.signal, intervalMs: 30000,
    probe: () => trycordReady(baseUrl, { signal: shuttingDown.signal, timeoutMs: 30000 }),
    postRecovery: () => assert.fail('shutdown cannot announce a recovery'),
  });
  await arrived;
  shuttingDown.abort();
  await running;
});

test('serve CLI defaults to no polling, enables configured probes, and shuts down without a post', { timeout: 5000 }, async t => {
  const calls = [];
  const baseUrl = await serverFixture(t, (req, res) => {
    calls.push({ path: req.url, method: req.method, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/v1/applications/self') return res.end('{"id":"fixture-app"}');
    if (req.url === '/api/health') return res.end('{"ok":true,"db":"ok"}');
    return res.writeHead(404).end('{}');
  });
  const freePort = async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
  };
  for (const enabled of [false, true]) {
    const port = await freePort();
    const child = spawn(process.execPath, [fileURLToPath(new URL('./bot.mjs', import.meta.url)), 'serve'], {
      env: {
        ...process.env, HOST: '127.0.0.1', PORT: String(port), TRYCORD_BASE_URL: baseUrl,
        TRYCORD_BOT_TOKEN: 'only-a-fixture', TRYCORD_WATCH_ENABLED: String(enabled),
        TRYCORD_COMMUNITY: 'test', TRYCORD_CHANNEL: 'status', TRYCORD_WATCH_INTERVAL_SECONDS: '10',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit');
    t.after(() => child.kill('SIGKILL'));
    let output = '';
    const ready = new Promise(resolve => child.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.includes('Status Bot ready.')) resolve(true);
    }));
    assert.equal(await Promise.race([ready, exited.then(() => false)]), true, output);
    const health = 'http://127.0.0.1:' + port + '/health';
    assert.equal((await fetch(health)).status, 200);
    assert.equal((await fetch(health, { method: 'POST' })).status, 404);
    if (enabled) {
      const deadline = Date.now() + 1000;
      while (!calls.some(call => call.path === '/api/health') && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  }
  assert.deepEqual(calls, [
    { path: '/api/v1/applications/self', method: 'GET', authorization: 'Bearer only-a-fixture' },
    { path: '/api/v1/applications/self', method: 'GET', authorization: 'Bearer only-a-fixture' },
    { path: '/api/health', method: 'GET', authorization: undefined },
  ]);
});
