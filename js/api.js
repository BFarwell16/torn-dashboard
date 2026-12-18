import { acquireSlot, pauseFor } from './limiter.js';

export const API_ORIGIN = 'https://api.torn.com/';

// Torn error codes that mean "stop and fix something", with plain explanations.
const ERROR_HELP = {
  0: 'Unknown error from Torn.',
  1: 'Key is empty.',
  2: 'Incorrect key. Check that you pasted the whole key.',
  5: 'Too many requests. The app has paused all requests for 2 minutes.',
  8: 'Your IP is temporarily blocked by Torn (usually after many bad-key requests).',
  9: 'The Torn API is temporarily disabled.',
  10: 'Key owner is in federal jail.',
  13: 'Key disabled because the owner has been inactive.',
  14: 'Daily read limit reached for this selection.',
  16: 'Key access level is too low for this data.',
  17: 'Torn backend error. Try again later.',
  18: 'This API key has been paused by the owner.',
};

export class TornError extends Error {
  constructor(code, message) {
    super(`Torn error ${code}: ${ERROR_HELP[code] || message}`);
    this.code = code;
  }
}

/**
 * GET a Torn API URL. Every request in the app goes through here, and every
 * call here goes through the rate limiter first.
 */
export async function tornGet(url, key, { signal, onWait } = {}) {
  if (!key) throw new TornError(1, 'Key is empty');
  if (!url.startsWith(API_ORIGIN)) throw new Error(`Refusing non-Torn URL: ${url}`);

  await acquireSlot(signal, onWait);

  const res = await fetch(url, {
    headers: { Authorization: `ApiKey ${key}` },
    signal,
    cache: 'no-store',
  });
  if (res.status === 429) {
    pauseFor(120_000);
    throw new TornError(5, 'Too many requests');
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`Torn returned an unreadable response (HTTP ${res.status}).`);
  }
  if (body?.error) {
    if (body.error.code === 5) pauseFor(120_000);
    throw new TornError(body.error.code, body.error.error);
  }
  return body;
}
