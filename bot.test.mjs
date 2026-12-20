import test from 'node:test';
import assert from 'node:assert/strict';
import { instanceUrl, publishStatus, healthServer } from './bot.mjs';

test('rejects credentials, insecure remote hosts and non-HTTP instance URLs', () => {
  for (const origin of ['https://u:p@example.test', 'http://example.test', 'file:///tmp/x', 'https://x.test?q=1']) {
    assert.throws(() => instanceUrl(origin));
  }
  assert.equal(instanceUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/');
});

test('sends one structured card to the intended channel, or a plain ping when requested', async () => {
  const posts = [];
  const client = { send: (...args) => { posts.push(args); return { id: 'plain' }; },
    rest: { request: async request => { posts.push(request); return { id: 'card', embeds: [{ kind: 'bot-card' }] }; } } };
  assert.equal((await publishStatus(client, 'space/one', 'chat', true)).id, 'card');
  assert.equal(posts[0].path, '/communities/space%2Fone/channels/chat/messages');
  assert.equal(posts[0].body.embeds[0].title, 'Status Bot is online');
  assert.equal((await publishStatus(client, 'space', 'chat', false)).id, 'plain');
  assert.equal(posts.length, 2);
});

test('does not silently downgrade an embed post when the backend omits the card', async () => {
  await assert.rejects(publishStatus({ rest: { request: async () => ({ id: 'x' }) } }, 's', 'c', true), /did not return a bot card/);
});

test('the hosted health route is read-only and exposes no bot identity', async t => {
  const server = healthServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const health = await fetch(base + '/health');
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(base + '/health', { method: 'POST' })).status, 404);
});
