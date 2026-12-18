// Rate limiter for the Torn API.
//
// Torn disables keys that go over 60 requests per minute. This limiter is the
// ONLY way the app is allowed to send a request, and it is deliberately stricter:
//   * at most LIMIT (50) requests in any rolling 60-second window
//   * at least MIN_GAP_MS between any two requests (no bursts)
//   * request times are saved in localStorage, so reloading the page or opening
//     a second tab does NOT reset the count
//   * a cross-tab Web Lock makes the "check and record" step atomic, so two tabs
//     can't both grab the last slot
//   * a request is counted BEFORE it is sent, even if it later fails
//   * if Torn ever reports "too many requests", everything pauses for 2 minutes

export const LIMIT = 50;          // hard cap per window (Torn's own limit is 60)
export const WINDOW_MS = 60_000;
export const MIN_GAP_MS = 1_250;  // 60s / 50 = 1.2s, rounded up

const LOG_KEY = 'torn.limiter.requests.v1';
const PAUSE_KEY = 'torn.limiter.pausedUntil.v1';

function readTimes() {
  try {
    const a = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
    return Array.isArray(a) ? a.filter(Number.isFinite).sort((x, y) => x - y) : [];
  } catch {
    return [];
  }
}

/** Request timestamps (ms) within the last 60 seconds, oldest first. */
export function recentRequests(now = Date.now()) {
  return readTimes().filter(t => now - t < WINDOW_MS && t <= now + 1000);
}

export function pausedUntil() {
  return Number(localStorage.getItem(PAUSE_KEY) || 0);
}

export function pauseFor(ms) {
  const until = Date.now() + ms;
  localStorage.setItem(PAUSE_KEY, String(Math.max(until, pausedUntil())));
}

function withLock(fn) {
  if (navigator.locks?.request) return navigator.locks.request('torn-rate-limiter', fn);
  return fn(); // very old browsers: still safe within one tab
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Stopped', 'AbortError'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Stopped', 'AbortError'));
    }, { once: true });
  });
}

/**
 * Wait until a request slot is free, then record it. Resolves when the caller
 * may send exactly ONE request.
 */
export async function acquireSlot(signal, onWait) {
  for (;;) {
    if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');

    const waitMs = await withLock(async () => {
      const now = Date.now();
      const times = recentRequests(now);
      let wait = pausedUntil() - now;
      if (times.length >= LIMIT) {
        // The oldest request that has to age out before we are back under LIMIT.
        wait = Math.max(wait, times[times.length - LIMIT] + WINDOW_MS - now + 100);
      }
      if (times.length) wait = Math.max(wait, times[times.length - 1] + MIN_GAP_MS - now);
      if (wait <= 0) {
        times.push(now);
        localStorage.setItem(LOG_KEY, JSON.stringify(times));
        return 0;
      }
      return wait;
    });

    if (waitMs === 0) return;
    onWait?.(waitMs);
    await sleep(Math.min(waitMs, 1000), signal);
  }
}
