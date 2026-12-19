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

// ---------- request progress -------------------------------------------------------
// A task says how many requests it expects; every request sent counts toward it.
// The status card shows this as a progress bar.

const progress = { planned: 0, sent: 0, listener: null };

/** Start counting requests for a new task. */
export function planRequests(n) { progress.planned = n; progress.sent = 0; progress.listener?.(progress); }
/** The task found it needs more requests than it first planned (or fewer, with a negative n). */
export function addPlannedRequests(n) { progress.planned = Math.max(progress.sent, progress.planned + n); progress.listener?.(progress); }
/** Stop showing progress. */
export function endRequests() { progress.planned = 0; progress.sent = 0; progress.listener?.(progress); }
export function onRequestProgress(fn) { progress.listener = fn; }
/**
 * Run a step planned as `planned` requests; if some were answered from the app's
 * cache instead, take them off the plan so the bar stays honest.
 */
export async function plannedStep(planned, fn) {
  const before = progress.sent;
  const out = await fn();
  const used = progress.sent - before;
  if (used < planned) addPlannedRequests(used - planned);
  return out;
}

function countRequest() {
  if (!progress.planned) return;
  progress.sent++;
  if (progress.sent > progress.planned) progress.planned = progress.sent;
  progress.listener?.(progress);
}

/**
 * GET a Torn API URL. Every request in the app goes through here, and every
 * call here goes through the rate limiter first.
 */
export async function tornGet(url, key, { signal, onWait } = {}) {
  if (!key) throw new TornError(1, 'Key is empty');
  if (!url.startsWith(API_ORIGIN)) throw new Error(`Refusing non-Torn URL: ${url}`);

  await acquireSlot(signal, onWait);
  countRequest();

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
