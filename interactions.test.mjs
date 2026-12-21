import test from 'node:test';
import assert from 'node:assert/strict';
import { handleInteractions, interactionSettings, registerLiveCommand, runInteractionWorker } from './interactions.mjs';

test('live interactions are opt-in', () => {
  assert.equal(interactionSettings({}), false);
  assert.equal(interactionSettings({ TRYCORD_INTERACTIONS_ENABLED: 'true' }), true);
  assert.throws(() => interactionSettings({ TRYCORD_INTERACTIONS_ENABLED: 'yes' }));
});

test('registration never writes to an older API and confirms handler mode', async () => {
  let calls = [];
  const rest = { request: async request => { calls.push(request); throw Object.assign(new Error(), { status: 404 }); } };
  await assert.rejects(registerLiveCommand(rest), { status: 404 });
  assert.equal(calls.length, 1);
  calls = [];
  rest.request = async request => { calls.push(request); return { command: { name: 'status-live', mode: 'handler' } }; };
  await registerLiveCommand(rest);
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].body.mode, 'handler');
});

test('only recognised interaction IDs receive a reply, and one health check covers the batch', async () => {
  const calls = [];
  let checks = 0;
  const rest = { request: async request => {
    calls.push(request);
    if (!request.method) return { interactions: [
      { id: 'expired', name: 'status-live' }, { id: 'x/y', name: 'status-live' }, { id: 'other', name: 'otro' },
      { id: 'valid', name: 'status-live' }, { id: 'valid', name: 'status-live' },
    ] };
    if (request.path.includes('/expired/')) throw Object.assign(new Error(), { status: 404 });
    return { messageId: 'message' };
  } };
  await handleInteractions(rest, async () => { checks++; return true; }, new AbortController().signal);
  assert.equal(checks, 1);
  assert.deepEqual(calls.slice(1).map(call => call.path), [
    '/applications/self/interactions/expired/reply','/applications/self/interactions/valid/reply',
  ]);
  assert.match(calls[2].body.content, /API and database responded/);
});

test('older servers back off, and emitting one warning does not stop Ember', async () => {
  const operation = new AbortController(), delays = [], warnings = [];
  const rest = { request: async () => { throw Object.assign(new Error('private upstream text'), { status: 404 }); } };
  const sleep = async delay => { delays.push(delay); if (delays.length === 2) operation.abort(); };
  await runInteractionWorker({ rest, signal: operation.signal, sleep, warn: message => warnings.push(message) });
  assert.deepEqual(delays, [30_000, 30_000]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /private upstream/);
});
