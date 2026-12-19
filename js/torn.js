// Torn API calls for the Networth and Battle stats tabs.
// Every call goes through tornGet → the shared rate limiter.

import { API_ORIGIN, tornGet } from './api.js';
import { getCache, setCache, putSnapshots, allSnapshots } from './db.js';

const U = path => `${API_ORIGIN}v2/${path}`;
export const utcDate = tsSec => new Date(tsSec * 1000).toISOString().slice(0, 10);
const nowSec = () => Math.floor(Date.now() / 1000);

export const INVENTORY_CATEGORIES = [
  'Alcohol', 'Artifact', 'Book', 'Booster', 'Candy', 'Car', 'Clothing', 'Collectible', 'Defensive',
  'Drug', 'Energy Drink', 'Enhancer', 'Flower', 'Jewelry', 'Material', 'Medical', 'Melee', 'Other',
  'Plushie', 'Primary', 'Secondary', 'Special', 'Supply Pack', 'Temporary', 'Tool',
];

/** Return a cached value if it is younger than maxAgeMs, else load and cache it. */
async function cached(k, maxAgeMs, loader) {
  const c = await getCache(k);
  if (c && Date.now() - c.ts < maxAgeMs) return c.v;
  const v = await loader();
  await setCache(k, v);
  return v;
}

export async function fetchNetworth(key, opts) {
  const b = await tornGet(U('user/networth'), key, opts);
  if (!b?.networth) throw new Error('Torn did not return networth data.');
  await putSnapshots([{ date: utcDate(nowSec()), ts: nowSec(), networth: b.networth.total, source: 'live' }]);
  await setCache('networth', b.networth);
  return b.networth;
}

export async function fetchBattleStats(key, opts) {
  const b = await tornGet(U('user/battlestats'), key, opts);
  const bs = b?.battlestats;
  if (!bs) throw new Error('Torn did not return battle stats.');
  await putSnapshots([{
    date: utcDate(nowSec()), ts: nowSec(), source: 'live',
    strength: bs.strength.value, defense: bs.defense.value, speed: bs.speed.value, dexterity: bs.dexterity.value,
    total: bs.total,
  }]);
  await setCache('battlestats', bs);
  return bs;
}

export async function fetchTrainingContext(key, opts) {
  const bars = (await tornGet(U('user/bars'), key, opts)).bars;
  const gym = (await tornGet(U('user/gym'), key, opts)).gym;
  const perks = (await tornGet(U('user/perks'), key, opts)).perks;
  const gymLogs = (await tornGet(U('user/log?cat=125&limit=100'), key, opts)).log || [];
  const gyms = await cached('gyms', 7 * 86400_000, async () => (await tornGet(U('torn/gyms'), key, opts)).gyms);
  const ctx = { bars, gym, perks, gymLogs, gyms, fetchedAt: Date.now() };
  await setCache('training', ctx);
  return ctx;
}

// ---------- history from personal stats -------------------------------------------

const HIST_STATS = ['networth', 'strength', 'defense', 'speed', 'dexterity', 'totalstats'];
export const HISTORY_WEEKS = 52;

/** Weekly sample dates (UTC) for the last year that are not stored yet. */
export async function missingHistoryDates(weeks = HISTORY_WEEKS) {
  const have = new Set((await allSnapshots()).map(s => s.date));
  const out = [];
  for (let w = 1; w <= weeks; w++) {
    const ts = nowSec() - w * 7 * 86400;
    if (!have.has(utcDate(ts))) out.push(ts);
  }
  return out;
}

/**
 * Fill in a year of weekly history (networth + battle stats) from Torn's
 * personal stats. One request per missing week; resumable; skips weeks already stored.
 */
export async function backfillHistory(key, { signal, onWait, onProgress } = {}) {
  const dates = await missingHistoryDates();
  for (let i = 0; i < dates.length; i++) {
    onProgress?.(i, dates.length);
    const ts = dates[i];
    const b = await tornGet(U(`user/personalstats?stat=${HIST_STATS.join(',')}&timestamp=${ts}`), key, { signal, onWait });
    const v = Object.fromEntries((b?.personalstats || []).map(p => [p.name, p.value]));
    await putSnapshots([{
      date: utcDate(ts), ts, source: 'history',
      networth: v.networth ?? null, strength: v.strength ?? null, defense: v.defense ?? null,
      speed: v.speed ?? null, dexterity: v.dexterity ?? null, total: v.totalstats ?? null,
    }]);
  }
  onProgress?.(dates.length, dates.length);
  return dates.length;
}

// ---------- inventory valuation -------------------------------------------------

/** Item catalog, slimmed to what valuation needs. Cached for 24 hours. */
export function fetchItemCatalog(key, opts) {
  return cached('items', 86400_000, async () => {
    const b = await tornGet(U('torn/items'), key, opts);
    const out = {};
    for (const it of b?.items || []) {
      out[it.id] = { name: it.name, type: it.type, sell: it.value?.sell_price ?? null, market: it.value?.market_price ?? null };
    }
    return out;
  });
}

/**
 * Read every inventory category and value it at max(sell price, market price).
 * About 26 requests (1 catalog + 25 categories, more if a category has many pages).
 */
export async function valueInventory(key, { signal, onWait, onProgress } = {}) {
  const catalog = await fetchItemCatalog(key, { signal, onWait });
  const rows = [];
  for (let i = 0; i < INVENTORY_CATEGORIES.length; i++) {
    const cat = INVENTORY_CATEGORIES[i];
    onProgress?.(i, INVENTORY_CATEGORIES.length, cat);
    let url = U(`user/inventory?cat=${encodeURIComponent(cat)}&limit=100`);
    const seen = new Set();
    while (url && !seen.has(url)) {
      seen.add(url);
      const b = await tornGet(url, key, { signal, onWait });
      for (const it of b?.inventory?.items || []) {
        if (it.faction_owned) continue; // belongs to your faction, not you
        const c = catalog[it.id] || {};
        const sell = Number(c.sell) || 0;
        const market = Number(c.market) || 0;
        const unit = Math.max(sell, market);
        rows.push({
          id: it.id, name: it.name || c.name || `Item ${it.id}`, category: cat, amount: it.amount || 0,
          equipped: !!it.equipped, unit, basis: unit === 0 ? 'none' : market >= sell ? 'market' : 'sell',
          value: unit * (it.amount || 0),
        });
      }
      const next = b?._metadata?.links?.next;
      url = typeof next === 'string' && next.startsWith(API_ORIGIN) ? next : null;
    }
  }
  onProgress?.(INVENTORY_CATEGORIES.length, INVENTORY_CATEGORIES.length, '');
  const result = { ts: Date.now(), rows, total: rows.reduce((a, r) => a + r.value, 0) };
  await setCache('inventoryValue', result);
  return result;
}

// ---------- passive income: stocks, properties, points price ----------------------

/** Stocks you own plus Torn's stock list (prices and dividend descriptions). 2 requests. */
export async function fetchStocks(key, opts) {
  const mine = (await tornGet(U('user/stocks'), key, opts))?.stocks || [];
  const torn = (await tornGet(U('torn/stocks'), key, opts))?.stocks || [];
  const v = { mine: mine.map(({ transactions, ...s }) => s), torn: torn.map(({ images, ...s }) => s), fetchedAt: Date.now() };
  await setCache('stocks', v);
  return v;
}

/** Properties you own (all pages). Usually 1 request. */
export async function fetchProperties(key, opts) {
  const out = [];
  let url = U('user/properties?filters=ownedByUser&limit=100');
  const seen = new Set();
  while (url && !seen.has(url)) {
    seen.add(url);
    const b = await tornGet(url, key, opts);
    out.push(...(b?.properties || []));
    const next = b?._metadata?.links?.next;
    url = typeof next === 'string' && next.startsWith(API_ORIGIN) ? next : null;
  }
  const v = { properties: out, fetchedAt: Date.now() };
  await setCache('properties', v);
  return v;
}

/** Cheapest price per point on the points market. Cached 1 hour. */
export function fetchPointPrice(key, opts) {
  return cached('pointPrice', 3600_000, async () => {
    const list = (await tornGet(U('market/pointsmarket'), key, opts))?.pointsmarket || [];
    const costs = list.map(x => Number(x.cost)).filter(c => c > 0);
    return costs.length ? Math.min(...costs) : null;
  });
}

/** Your money, including the city bank investment and its profit. 1 request. */
export async function fetchMoney(key, opts) {
  const m = (await tornGet(U('user/money'), key, opts))?.money || null;
  await setCache('money', m);
  return m;
}

/** Torn's current city bank rates by term. Cached 6 hours. */
export function fetchBankRates(key, opts) {
  return cached('bankRates', 6 * 3600_000, async () => (await tornGet(U('torn/bank'), key, opts))?.bank || []);
}
