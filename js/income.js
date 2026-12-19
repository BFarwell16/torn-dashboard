// Passive income: stock dividends, private island rent, and crime income from logs.
// Pure calculations only; the Networth tab fetches the data and renders the results.

const DAY = 86400;

// Torn's clothing cache dividend (TCC) pays one of these at random.
const CLOTHING_CACHES = ['Gentleman Cache', 'Elegant Cache', 'Naughty Cache', 'Elderly Cache', 'Denim Cache', 'Wannabe Cache', 'Cutesy Cache'];

const unitValue = it => Math.max(Number(it?.sell) || 0, Number(it?.market) || 0);

function findItem(catalog, name) {
  const n = name.trim().toLowerCase();
  for (const [id, it] of Object.entries(catalog || {})) if (it.name?.toLowerCase() === n) return { id: Number(id), ...it };
  return null;
}

/**
 * Work out what one dividend block pays, from the stock's description.
 * kind: cash | item | points | benefit (non-cash like energy) | passive (ongoing perk, no payout)
 */
export function parseDividend(bonus, catalog, pointPrice) {
  const d = String(bonus?.description || '').trim();
  if (bonus?.passive) return { kind: 'passive', label: d, value: 0, basis: 'Ongoing benefit, no payout' };
  let m = d.match(/^\$([\d,]+)$/);
  if (m) return { kind: 'cash', label: d, value: Number(m[1].replace(/,/g, '')), basis: 'Cash' };
  m = d.match(/^([\d,]+)\s+points?$/i);
  if (m) {
    const qty = Number(m[1].replace(/,/g, ''));
    return { kind: 'points', label: d, qty, value: pointPrice ? qty * pointPrice : 0, basis: pointPrice ? `${qty} × $${Math.round(pointPrice).toLocaleString()} points market` : 'Points price not loaded' };
  }
  m = d.match(/^(\d+)x\s+(.+)$/i);
  if (m) {
    const qty = Number(m[1]);
    const name = m[2];
    const it = findItem(catalog, name);
    if (it) return { kind: 'item', label: d, qty, itemId: it.id, value: qty * unitValue(it), basis: `${name} at max(sell, market)` };
    if (/^clothing cache$/i.test(name)) {
      const vals = CLOTHING_CACHES.map(n => unitValue(findItem(catalog, n))).filter(v => v > 0);
      if (vals.length) return { kind: 'item', label: d, qty, value: qty * vals.reduce((a, b) => a + b, 0) / vals.length, basis: `Average of ${vals.length} clothing caches` };
    }
    return { kind: 'item', label: d, qty, value: 0, basis: 'No market price for this item' };
  }
  return { kind: 'benefit', label: d, value: 0, basis: 'Not cash: not counted' };
}

/**
 * Days from now until each payout inside `days`. A block pays every `frequency`
 * days; `progress` is how far into the current cycle it is. A payout that is
 * ready to collect now counts at day 0.
 */
export function payoutDays({ frequency, progress, available, passive }, days) {
  if (passive || !frequency) return [];
  const out = [];
  let t = available ? 0 : Math.max(0, frequency - (progress || 0));
  for (; t <= days; t += frequency) out.push(t);
  return out;
}

/**
 * One row per stock you own: dividend per payout, per day, next payout, yield.
 * overrides: { [acronym]: value per payout } for payouts the app cannot price.
 */
export function stockDividends(userStocks, tornStocks, catalog, pointPrice, overrides = {}) {
  const info = new Map((tornStocks || []).map(s => [s.id, s]));
  const rows = [];
  for (const us of userStocks || []) {
    const ts = info.get(us.id);
    if (!ts) continue;
    const b = us.bonus || {};
    const req = ts.bonus?.requirement || 0;
    // Each extra block needs twice the shares of the one before: n blocks = req × (2^n − 1).
    const increments = b.increment ?? (req ? Math.floor(Math.log2(us.shares / req + 1)) : 0);
    const div = parseDividend(ts.bonus, catalog, pointPrice);
    const overridden = overrides[ts.acronym] != null && div.kind !== 'cash' && div.kind !== 'passive';
    const perBlock = overridden ? Number(overrides[ts.acronym]) || 0 : div.value;
    const frequency = b.frequency || ts.bonus?.frequency || 0;
    const perPayout = perBlock * increments;
    const price = ts.market?.price || 0;
    const holding = us.shares * price;
    const counted = div.kind !== 'passive' && increments > 0;
    const perDay = counted && frequency ? perPayout / frequency : 0;
    const nextShares = req ? req * (2 ** (increments + 1) - 1) - us.shares : null;
    rows.push({
      id: us.id, acronym: ts.acronym, name: ts.name, shares: us.shares, price, holding, requirement: req,
      increments, frequency, progress: b.progress ?? 0, available: !!b.available, passive: div.kind === 'passive',
      kind: div.kind, label: div.label, basis: overridden ? 'Your value' : div.basis, overridden,
      perBlock, perPayout, perDay, yieldYear: holding ? (perDay * 365) / holding : 0,
      nextInDays: counted ? payoutDays({ frequency, progress: b.progress, available: b.available }, frequency)[0] ?? null : null,
      nextBlockShares: nextShares, nextBlockCost: nextShares != null ? nextShares * price : null,
    });
  }
  return rows.sort((a, b) => b.perDay - a.perDay || b.holding - a.holding);
}

/** Dividend income (by payout timing, not average) over the next `days`. */
export function dividendsWithin(rows, days) {
  let total = 0;
  for (const r of rows) {
    if (r.passive || !r.increments || !r.perPayout) continue;
    total += payoutDays(r, days).length * r.perPayout;
  }
  return total;
}

/** Your properties with rent, days left and return on value. Private islands come first. */
export function propertyIncome(properties, playerId) {
  const rows = (properties || []).filter(p => !playerId || p.owner?.id === playerId).map(p => {
    const rented = p.status === 'rented';
    const rentPerDay = rented ? Number(p.cost_per_day) || 0 : 0;
    const upkeep = (Number(p.upkeep?.property) || 0) + (Number(p.upkeep?.staff) || 0);
    const value = Number(p.market_price) || 0;
    return {
      id: p.id, type: p.property?.name || 'Property', isPI: p.property?.id === 13 || /private island/i.test(p.property?.name || ''),
      status: p.status, rented, tenant: p.rented_by?.name || (p.used_by || []).map(u => u.name).join(', ') || '',
      tenantId: p.rented_by?.id || null, rentPerDay, leaseCost: Number(p.cost) || 0, period: p.rental_period || 0,
      daysLeft: p.rental_period_remaining ?? null, extension: p.lease_extension || null,
      upkeep, value, roiYear: value ? (rentPerDay * 365) / value : 0, happy: p.happy,
    };
  });
  return rows.sort((a, b) => (b.isPI - a.isPI) || (b.rented - a.rented) || b.rentPerDay - a.rentPerDay);
}

// ---------- crime income from stored logs ---------------------------------------------

function itemsValue(obj, catalog) {
  let v = 0;
  for (const [id, qty] of Object.entries(obj || {})) v += unitValue(catalog?.[id]) * (Number(qty) || 0);
  return v;
}

const isOcPayout = e => e.details?.category === 'Faction' && e.data?.scenario != null && Number(e.data?.balance_change) > 0;

/**
 * Crime income over the last `days`, from the logs saved on the Logs tab.
 * Money and items gained, organized crime payouts, minus items used up in crimes.
 * The window shrinks to the logs you actually have, so a partial download still gives a fair rate.
 */
export function crimeIncome(logs, catalog, days, nowSec = Date.now() / 1000) {
  const oldestStored = logs.length ? Math.min(...logs.map(e => e.timestamp)) : null;
  const from = Math.max(nowSec - days * DAY, oldestStored ?? nowSec);
  const span = Math.max(0, (nowSec - from) / DAY);
  const r = { money: 0, items: 0, oc: 0, used: 0, crimes: 0, ocCount: 0, from, span, days };
  for (const e of logs) {
    if (e.timestamp < from) continue;
    const d = e.data || {};
    if (e.details?.category === 'Crimes') {
      r.money += Number(d.money_gained) || 0;
      r.items += itemsValue(d.items_gained, catalog);
      r.used += itemsValue(d.items_used, catalog) + itemsValue(d.items_added, catalog);
      if (/^crime success$/i.test(e.details.title || '')) r.crimes++;
    } else if (isOcPayout(e)) {
      r.oc += Number(d.balance_change) || 0;
      r.ocCount++;
    }
  }
  r.net = r.money + r.items + r.oc - r.used;
  r.perDay = span >= 1 ? r.net / span : null;
  return r;
}
