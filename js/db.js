// Local storage of log entries in the browser (IndexedDB).
// Each Torn account gets its own database, so two accounts' logs can never mix.
// Each log entry is stored under its Torn log id, so the same entry can never
// be stored twice, no matter how many times it is downloaded or imported.

const DB_VERSION = 1;
const LEGACY_DB = 'torn-dashboard'; // single-account database from the first version
let currentName = null;
let dbPromise = null;

function openNamed(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const logs = db.createObjectStore('logs', { keyPath: 'id' });
      logs.createIndex('timestamp', 'timestamp');
      db.createObjectStore('meta', { keyPath: 'k' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Switch storage to the given Torn player's database. */
export function useAccount(playerId) {
  const name = `torn-dashboard-u${Number(playerId)}`;
  if (name === currentName) return;
  dbPromise?.then(db => db.close()).catch(() => {});
  currentName = name;
  dbPromise = null;
}

/** Close the current account's database (on log out). */
export function closeAccount() {
  dbPromise?.then(db => db.close()).catch(() => {});
  currentName = null;
  dbPromise = null;
}

function open() {
  if (!currentName) return Promise.reject(new Error('Not logged in.'));
  dbPromise ??= openNamed(currentName);
  return dbPromise;
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // Request errors bubble here even when handled (e.g. skipped duplicates);
    // only an actual abort means the transaction failed.
    tx.onabort = () => reject(tx.error || new Error('Saving to the browser database failed.'));
  });
}

/** Store entries; returns only the ones that were not already stored. */
export async function addLogs(entries) {
  const db = await open();
  const tx = db.transaction('logs', 'readwrite');
  const store = tx.objectStore('logs');
  const added = [];
  for (const e of entries) {
    if (!e || typeof e.id !== 'string' || !Number.isFinite(e.timestamp)) continue;
    const req = store.add(e);
    req.onsuccess = () => added.push(e);
    req.onerror = ev => {
      // ConstraintError = already stored. Ignore it and keep the transaction alive.
      if (req.error?.name === 'ConstraintError') { ev.preventDefault(); ev.stopPropagation(); }
    };
  }
  await done(tx);
  return added;
}

export async function allLogs() {
  const db = await open();
  const tx = db.transaction('logs');
  const req = tx.objectStore('logs').getAll();
  await done(tx);
  return req.result;
}

async function allMeta(db) {
  const tx = db.transaction('meta');
  const req = tx.objectStore('meta').getAll();
  await done(tx);
  return Object.fromEntries(req.result.map(r => [r.k, r.v]));
}

export async function getMeta(k, fallback = null) {
  const db = await open();
  const tx = db.transaction('meta');
  const req = tx.objectStore('meta').get(k);
  await done(tx);
  return req.result ? req.result.v : fallback;
}

export async function setMeta(k, v) {
  const db = await open();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ k, v });
  await done(tx);
}

async function setMetaMany(obj) {
  const db = await open();
  const tx = db.transaction('meta', 'readwrite');
  for (const [k, v] of Object.entries(obj)) tx.objectStore('meta').put({ k, v });
  await done(tx);
}

export async function clearAll() {
  const db = await open();
  const tx = db.transaction(['logs', 'meta'], 'readwrite');
  tx.objectStore('logs').clear();
  tx.objectStore('meta').clear();
  await done(tx);
}

const SYNC_KEYS = ['highWater', 'backfillDone', 'backfillCursor', 'backfillPages', 'lastRefresh'];

/** Everything for a backup file. */
export async function exportData() {
  const db = await open();
  return { logs: await allLogs(), meta: await allMeta(db) };
}

/**
 * Merge a backup into the current account. Entries already stored are skipped.
 * The download position is taken from the backup only if nothing has been
 * downloaded here yet; otherwise this browser's own position is kept.
 */
export async function importData({ logs, meta }) {
  const hadSync = (await getMeta('highWater')) != null;
  const added = await addLogs(Array.isArray(logs) ? logs : []);
  if (!hadSync && meta && meta.highWater != null) {
    await setMetaMany(Object.fromEntries(SYNC_KEYS.filter(k => k in meta).map(k => [k, meta[k]])));
  }
  return added.length;
}

/**
 * The first version kept one unnamed database. Move its contents into the
 * logged-in account's database once, then delete it.
 */
export async function migrateLegacy() {
  if (!indexedDB.databases) return 0;
  const list = await indexedDB.databases();
  if (!list.some(d => d.name === LEGACY_DB)) return 0;
  const legacy = await openNamed(LEGACY_DB);
  let moved = 0;
  try {
    if (legacy.objectStoreNames.contains('logs')) {
      const tx = legacy.transaction(['logs', 'meta']);
      const logsReq = tx.objectStore('logs').getAll();
      const metaReq = tx.objectStore('meta').getAll();
      await done(tx);
      moved = await importData({
        logs: logsReq.result,
        meta: Object.fromEntries(metaReq.result.map(r => [r.k, r.v])),
      });
    }
  } finally {
    legacy.close();
  }
  indexedDB.deleteDatabase(LEGACY_DB);
  return moved;
}
