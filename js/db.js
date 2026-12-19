// Local storage of log entries in the browser (IndexedDB).
// Each Torn account gets its own database, so two accounts' logs can never mix.
// Each log entry is stored under its Torn log id, so the same entry can never
// be stored twice, no matter how many times it is downloaded or imported.

// Version history (upgrades only ADD stores; existing data is never touched):
//   1: logs, meta
//   2: + snapshots (daily networth & battle stat values), + cache (Torn reference data)
const DB_VERSION = 2;
const LEGACY_DB = 'torn-dashboard'; // single-account database from the first version
let currentName = null;
let dbPromise = null;

function openNamed(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('logs')) {
        const logs = db.createObjectStore('logs', { keyPath: 'id' });
        logs.createIndex('timestamp', 'timestamp');
      }
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('snapshots')) db.createObjectStore('snapshots', { keyPath: 'date' });
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache', { keyPath: 'k' });
    };
    req.onblocked = () => reject(new Error('Close other tabs of this dashboard so the data can be upgraded, then reload.'));
    req.onsuccess = () => {
      const db = req.result;
      // A newer version of the app opened in another tab: step aside so it can upgrade.
      db.onversionchange = () => { db.close(); if (name === currentName) dbPromise = null; };
      resolve(db);
    };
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

/** How many logs are saved (cheap: doesn't read them). */
export async function countLogs() {
  const db = await open();
  const tx = db.transaction('logs');
  const req = tx.objectStore('logs').count();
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

/** Delete downloaded logs and the log download position. Keeps history, plans and settings. */
export async function clearLogs() {
  const db = await open();
  const tx = db.transaction(['logs', 'meta'], 'readwrite');
  tx.objectStore('logs').clear();
  for (const k of SYNC_KEYS) tx.objectStore('meta').delete(k);
  await done(tx);
}

/** Delete everything stored for this account. */
export async function clearAll() {
  const db = await open();
  const stores = ['logs', 'meta', 'snapshots', 'cache'];
  const tx = db.transaction(stores, 'readwrite');
  for (const s of stores) tx.objectStore(s).clear();
  await done(tx);
}

// ---------- snapshots: one row per UTC date -------------------------------
// { date: 'YYYY-MM-DD', ts, networth?, strength?, defense?, speed?, dexterity?, total?, source }

export async function allSnapshots() {
  const db = await open();
  const tx = db.transaction('snapshots');
  const req = tx.objectStore('snapshots').getAll();
  await done(tx);
  return req.result.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Merge values into the snapshot for that date. Live values ('live') always
 * win over history values ('history') for the same date.
 */
export async function putSnapshots(rows) {
  const db = await open();
  const tx = db.transaction('snapshots', 'readwrite');
  const store = tx.objectStore('snapshots');
  for (const row of rows) {
    const req = store.get(row.date);
    req.onsuccess = () => {
      const old = req.result;
      if (old && old.source === 'live' && row.source !== 'live') {
        store.put({ ...row, ...old }); // keep live values, fill only gaps
      } else {
        store.put({ ...(old || {}), ...row });
      }
    };
  }
  await done(tx);
}

// ---------- cache: Torn reference data (items, gyms) and last results -------

export async function getCache(k) {
  const db = await open();
  const tx = db.transaction('cache');
  const req = tx.objectStore('cache').get(k);
  await done(tx);
  return req.result || null; // { k, ts, v }
}

export async function setCache(k, v) {
  const db = await open();
  const tx = db.transaction('cache', 'readwrite');
  tx.objectStore('cache').put({ k, ts: Date.now(), v });
  await done(tx);
}

// ---------- backups ------------------------------------------------------

const SYNC_KEYS = ['highWater', 'backfillDone', 'backfillCursor', 'backfillPages', 'lastRefresh'];
const SETTING_KEYS = ['battlePlan', 'networthSettings'];

/** Everything for a backup file. */
export async function exportData() {
  const db = await open();
  return { logs: await allLogs(), meta: await allMeta(db), snapshots: await allSnapshots() };
}

/**
 * Merge a backup into the current account. Entries already stored are skipped.
 * The download position is taken from the backup only if nothing has been
 * downloaded here yet; otherwise this browser's own position is kept.
 * Snapshots are merged by date; settings are taken only if none exist here.
 */
export async function importData({ logs, meta, snapshots }) {
  const hadSync = (await getMeta('highWater')) != null;
  const added = await addLogs(Array.isArray(logs) ? logs : []);
  if (!hadSync && meta && meta.highWater != null) {
    await setMetaMany(Object.fromEntries(SYNC_KEYS.filter(k => k in meta).map(k => [k, meta[k]])));
  }
  if (meta) {
    for (const k of SETTING_KEYS) {
      if (k in meta && (await getMeta(k)) == null) await setMeta(k, meta[k]);
    }
  }
  if (Array.isArray(snapshots)) {
    await putSnapshots(snapshots.filter(s => s && /^\d{4}-\d{2}-\d{2}$/.test(s.date)));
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
