import { setTimeout as wait } from 'node:timers/promises';
import { REST } from '@trycord/bot';

const FAILURE_THRESHOLD = 3;
const RECOVERY_THRESHOLD = 2;

export const recoveryNotice = '✅ Trycord recovered after several failed health checks.';

export function watchSettings(env) {
  const value = env.TRYCORD_WATCH_ENABLED?.trim() || 'false';
  if (value !== 'false' && value !== 'true') throw new Error('TRYCORD_WATCH_ENABLED must be true or false.');
  if (value === 'false') return null;
  const community = env.TRYCORD_COMMUNITY?.trim();
  const channel = env.TRYCORD_CHANNEL?.trim();
  if (!community || !channel) throw new Error('Set TRYCORD_COMMUNITY and TRYCORD_CHANNEL to a dedicated unencrypted test channel.');
  const seconds = Number(env.TRYCORD_WATCH_INTERVAL_SECONDS?.trim() || '30');
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600) {
    throw new Error('TRYCORD_WATCH_INTERVAL_SECONDS must be an integer from 10 to 3600.');
  }
  return { community, channel, intervalMs: seconds * 1000 };
}

export function recoveryDetector() {
  let warmedUp = false;
  let down = false;
  let failures = 0;
  let successes = 0;
  return healthy => {
    failures = healthy ? 0 : failures + 1;
    successes = healthy ? successes + 1 : 0;
    if (!warmedUp) {
      // If the bot itself starts during an outage, establish a baseline silently.
      warmedUp = successes >= RECOVERY_THRESHOLD;
      return false;
    }
    if (!down) {
      down = failures >= FAILURE_THRESHOLD;
      return false;
    }
    if (successes < RECOVERY_THRESHOLD) return false;
    down = false;
    return true;
  };
}

function instancePath(baseUrl, path) {
  return baseUrl.replace(/\/+$/, '') + path;
}

export async function trycordReady(baseUrl, { signal, timeoutMs = 4000, fetchImpl = fetch }) {
  try {
    const response = await fetchImpl(instancePath(baseUrl, '/api/health'), {
      method: 'GET', headers: { accept: 'application/json' },
      cache: 'no-store', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const health = await response.json();
    return health?.ok === true && health.db === 'ok';
  } catch {
    return false;
  }
}

export function recoveryPoster(baseUrl, token, { community, channel }, signal, fetchImpl = fetch) {
  const rest = new REST({
    baseUrl: instancePath(baseUrl, '/api/v1'), token, maxRetries: 0, timeoutMs: 4000,
    fetch: (url, init) => fetchImpl(url, {
      ...init,
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.any([init.signal, signal, AbortSignal.timeout(4000)]),
    }),
  });
  const path = '/communities/' + encodeURIComponent(community)
    + '/channels/' + encodeURIComponent(channel) + '/messages';
  return () => rest.request({ method: 'POST', path, body: { content: recoveryNotice } });
}

// One in-flight probe or post; a fresh interval begins only when both settle.
// A failed or ambiguous post is not replayed: the server might have stored it.
export async function watchTrycord({ probe, postRecovery, intervalMs, signal, warn = console.warn }) {
  const detectedRecovery = recoveryDetector();
  while (!signal.aborted) {
    const ready = await probe();
    if (signal.aborted) break;
    if (detectedRecovery(ready)) {
      try { await postRecovery(); } catch {
        if (!signal.aborted) warn('Status Watch could not confirm the recovery notice. It will not retry this event.');
      }
    }
    if (signal.aborted) break;
    try { await wait(intervalMs, undefined, { signal }); } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
