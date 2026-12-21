import { setTimeout as wait } from 'node:timers/promises';
import { trycordReady } from './watch.mjs';

const queue = '/applications/self/interactions';
export const liveCommand = Object.freeze({
  name: 'status-live', description: 'Check the Trycord API and database now', mode: 'handler',
});

export function interactionSettings(env) {
  const value = env.TRYCORD_INTERACTIONS_ENABLED?.trim() || 'false';
  if (!['true','false'].includes(value)) throw new Error('TRYCORD_INTERACTIONS_ENABLED must be true or false.');
  return value === 'true';
}

export async function registerLiveCommand(rest) {
  // Never replace a command on a server that does not support handlers.
  await rest.request({ path: queue });
  const result = await rest.request({ method: 'PUT', path: '/applications/self/commands', body: liveCommand });
  if (result?.command?.name !== liveCommand.name || result.command.mode !== liveCommand.mode) {
    throw new Error('Trycord did not confirm /status-live as a code-handled command.');
  }
}

export async function handleInteractions(rest, probe, signal) {
  const result = await rest.request({ path: queue });
  if (!Array.isArray(result?.interactions)) throw new Error('Invalid interaction response.');
  const ids = [...new Set(result.interactions.slice(0, 10)
    .filter(entry => entry?.name === liveCommand.name && typeof entry.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(entry.id))
    .map(entry => entry.id))];
  if (!ids.length || signal.aborted) return;
  const healthy = await probe();
  if (signal.aborted) return;
  const content = healthy ? 'Trycord’s API and database responded to the health check.'
    : 'I couldn’t verify the API and database health check. If this keeps happening, let your instance operator know.';
  let failure;
  for (const id of ids) {
    if (signal.aborted) return;
    try {
      await rest.request({ method: 'POST', path: queue + '/' + encodeURIComponent(id) + '/reply', body: { content } });
    } catch (error) {
      // The server consumes replies atomically; 404 is normal if another worker replied or the entry expired.
      if (error?.status !== 404) failure ||= error;
    }
  }
  if (failure) throw failure;
}

export async function runInteractionWorker({ rest, baseUrl, signal, warn = console.warn,
  sleep = wait, probe = () => trycordReady(baseUrl, { signal }) }) {
  let failing = false;
  while (!signal.aborted) {
    let delay = 2_000;
    try {
      await handleInteractions(rest, probe, signal);
      failing = false;
    } catch (error) {
      if (signal.aborted) break;
      delay = 30_000;
      if (!failing) warn(error?.status === 404
        ? 'Trycord slash interactions are not available on this API yet. Ember will retry in 30 seconds.'
        : 'Ember could not complete its slash interaction check. It will retry in 30 seconds.');
      failing = true;
    }
    if (signal.aborted) break;
    try { await sleep(delay, undefined, { signal }); } catch (error) { if (!signal.aborted) throw error; }
  }
}
