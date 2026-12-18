// Downloads log entries from /v2/user/log.
//
// Two phases, both run only when you press Refresh:
//   1. NEW entries: start at the newest page and walk back until we reach
//      entries older than the newest entry already fully covered ("highWater").
//   2. FULL HISTORY: keep walking back from where the last download stopped,
//      until Torn has no older pages. The position is saved after every page,
//      so stopping or closing the tab loses nothing; it resumes next time.
//
// Duplicates are impossible: entries are stored under their Torn log id.
// highWater only moves forward after phase 1 finishes completely, so a stopped
// refresh can never leave a silent gap.

import { API_ORIGIN, tornGet } from './api.js';
import { addLogs, getMeta, setMeta } from './db.js';

const FIRST_PAGE = `${API_ORIGIN}v2/user/log?limit=100`;

export async function getSyncState() {
  return {
    highWater: await getMeta('highWater'),
    backfillDone: await getMeta('backfillDone', false),
    backfillCursor: await getMeta('backfillCursor'),
    backfillPages: await getMeta('backfillPages', 0),
    lastRefresh: await getMeta('lastRefresh'),
  };
}

function prevLink(body) {
  const p = body?._metadata?.links?.prev;
  return typeof p === 'string' && p.startsWith(API_ORIGIN) ? p : null;
}

function logsOf(body) {
  return Array.isArray(body?.log) ? body.log : [];
}

export async function runSync({ key, signal, onAdded, onStatus, onWait }) {
  const body = async () => {
    let pages = 0;
    let added = 0;
    const fetchPage = async url => {
      const b = await tornGet(url, key, { signal, onWait });
      pages++;
      const log = logsOf(b);
      const fresh = await addLogs(log);
      added += fresh.length;
      if (fresh.length) onAdded?.(fresh);
      return { log, prev: prevLink(b) };
    };

    let highWater = await getMeta('highWater');

    // ---- Phase 1: new entries -------------------------------------------
    if (highWater == null) {
      onStatus?.('First download: getting your newest entries…');
      const { log, prev } = await fetchPage(FIRST_PAGE);
      const newest = log.length ? Math.max(...log.map(e => e.timestamp)) : 0;
      await setMeta('highWater', newest);
      await setMeta('backfillCursor', prev);
      await setMeta('backfillDone', !prev || log.length === 0);
      await setMeta('backfillPages', 1);
    } else {
      onStatus?.('Checking for new entries…');
      let url = FIRST_PAGE;
      let newest = highWater;
      const visited = new Set();
      while (url && !visited.has(url)) {
        visited.add(url);
        const { log, prev } = await fetchPage(url);
        if (!log.length) break;
        const ts = log.map(e => e.timestamp);
        newest = Math.max(newest, ...ts);
        // Strictly older than highWater = everything from here back is stored.
        if (Math.min(...ts) < highWater) break;
        onStatus?.(`Checking for new entries… (${added} new so far)`);
        url = prev;
      }
      await setMeta('highWater', newest);
    }
    await setMeta('lastRefresh', Date.now());

    // ---- Phase 2: full history (resumable) -------------------------------
    let done = await getMeta('backfillDone', false);
    let cursor = await getMeta('backfillCursor');
    let bfPages = await getMeta('backfillPages', 0);
    while (!done && cursor) {
      onStatus?.(`Downloading full history… page ${bfPages + 1} (${added} new this run)`);
      const { log, prev } = await fetchPage(cursor);
      bfPages++;
      done = !prev || log.length === 0 || prev === cursor;
      cursor = done ? null : prev;
      await setMeta('backfillCursor', cursor);
      await setMeta('backfillDone', done);
      await setMeta('backfillPages', bfPages);
    }

    return { pages, added };
  };

  if (!navigator.locks?.request) return body();
  return navigator.locks.request('torn-sync', { ifAvailable: true }, lock => {
    if (!lock) throw new Error('Another tab is already downloading. Use that tab, or close it first.');
    return body();
  });
}
