// Passive income: stock dividends, private island rent, and crime income from logs.
// Pure calculations only; the Networth tab fetches the data and renders the results.

const DAY = 86400;

// Torn's clothing cache dividend (TCC) pays one of these at random.
const CLOTHING_CACHES = ['Gentleman Cache', 'Elegant Cache', 'Naughty Cache', 'Elderly Cache', 'Denim Cache', 'Wannabe Cache', 'Cutesy Cache'];

// Average value per block for dividends with no market price (from the player; can be changed in the table).
export const DEFAULT_DIVIDEND_VALUES = { HRG: 45456058 };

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
export function stockDividends(userStocks, tornStocks, catalog, pointPrice, userValues = {}) {
  const overrides = { ...DEFAULT_DIVIDEND_VALUES, ...userValues };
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
      kind: div.kind, label: div.label, overridden, userSet: userValues[ts.acronym] != null,
      basis: userValues[ts.acronym] != null ? 'Your value' : overridden ? 'Average value over time' : div.basis,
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
  // A loop, not Math.min(...logs): spreading 100k+ logs overflows the call stack.
  let oldestStored = null;
  for (const e of logs) if (oldestStored == null || e.timestamp < oldestStored) oldestStored = e.timestamp;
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
  r.crimeNet = r.money + r.items - r.used;
  r.net = r.crimeNet + r.oc;
  r.perDay = span >= 1 ? r.net / span : null;
  r.crimePerDay = span >= 1 ? r.crimeNet / span : null;
  r.ocPerDay = span >= 1 ? r.oc / span : null;
  return r;
}

// ---------- bank interest ------------------------------------------------------------

/**
 * City bank investment from /user/money. `profit` already includes every bonus
 * (merits, stocks), so profit ÷ term is the real daily interest. Assumes you
 * reinvest the same amount at the same rate when it ends.
 */
export function bankInterest(money, nowSec = Date.now() / 1000) {
  const cb = money?.city_bank;
  if (!cb || typeof cb !== 'object' || !cb.amount) return { invested: false, perDay: 0, cayman: Number(money?.cayman_bank) || 0 };
  const principal = cb.amount - (cb.profit || 0);
  const perDay = cb.duration ? (cb.profit || 0) / cb.duration : 0;
  return {
    invested: true, amount: cb.amount, principal, profit: cb.profit || 0, term: cb.duration, baseRate: cb.interest_rate,
    effectiveRate: principal && cb.duration ? ((cb.profit || 0) / principal) * (365 / cb.duration) * 100 : null,
    investedAt: cb.invested_at, until: cb.until, daysLeft: cb.until ? Math.max(0, (cb.until - nowSec) / DAY) : null,
    perDay, cayman: Number(money?.cayman_bank) || 0,
  };
}

// ---------- reinvesting into private islands -------------------------------------------

/**
 * Day by day for `days`: passive income piles up, and every `cost` of it buys
 * another private island that then earns `rentPerIsland` a day.
 * dailyIncome(d) = passive income earned on day d (without new islands).
 * Returns cumulative extra rent and islands bought, per day.
 */
export function reinvestIslands({ dailyIncome, cost, rentPerIsland, days = 365 }) {
  const extra = [0];
  const islands = [0];
  let cash = 0;
  let n = 0;
  let rent = 0;
  for (let d = 1; d <= days; d++) {
    const newRent = n * rentPerIsland;
    rent += newRent;
    cash += dailyIncome(d) + newRent;
    while (cost > 0 && cash >= cost) { cash -= cost; n++; }
    extra.push(rent);
    islands.push(n);
  }
  return { extra, islands };
}

// ---------- casino results (to leave out of the networth trend) ------------------------

const num = v => Number(v) || 0;
const sumValues = list => (Array.isArray(list) ? list : [list]).reduce((a, o) => a + Object.values(o || {}).reduce((b, v) => b + num(v), 0), 0);
const stake = d => num(d.bet_amount ?? d.bet ?? d.cost ?? d.value ?? d.amount);

/**
 * Money each casino log moves, by Torn log type id. Stakes count when they are
 * placed and winnings when they are paid, so a loss that only repeats an earlier
 * stake (craps, blackjack, high-low) counts as 0. Bookie bets count when settled.
 */
const CASINO_MONEY = {
  8300: d => num(d.won_amount) - num(d.bet_amount), 8301: d => -num(d.bet_amount),              // slots
  8305: d => num(d.won_amount) - num(d.bet_amount), 8306: d => -num(d.bet_amount),              // roulette
  8320: d => num(d.won_amount) - num(d.bet_amount), 8321: d => num(d.won_amount) - num(d.bet_amount), // keno
  8310: d => -stake(d), 8314: d => num(d.pot ?? d.value), 8315: d => num(d.pot ?? d.value),      // high-low
  8330: d => -sumValues(d.bets), 8331: d => sumValues(d.winnings),                               // craps
  8340: d => -num(d.cost), 8341: d => num(d.won_amount ?? d.prize ?? d.money ?? d.amount ?? d.winnings), // lottery
  8350: d => -num(d.bet), 8352: d => -num(d.bet), 8353: d => -num(d.bet),                        // blackjack stakes
  8355: d => num(d.winnings), 8358: d => num(d.money), 8359: d => num(d.money),                  // blackjack returns
  8356: d => -num(d.losses ?? d.money ?? d.bet), 8357: d => num(d.winnings ?? d.money),          // blackjack insurance
  8370: d => -num(d.cost), 8374: d => num(d.money),                                              // spin the wheel
  8390: d => -stake(d), 8391: d => -stake(d), 8395: d => num(d.pot), 8399: d => stake(d),       // russian roulette
  8410: d => -num(d.value), 8411: d => num(d.value),                                             // poker table buy-in / cash-out
  8412: d => -stake(d), 8413: d => stake(d), 8444: d => num(d.value),                            // poker tournaments
  8451: d => -num(d.bet), 8452: d => num(d.winnings) - num(d.bet),                               // bookie (old)
  8461: d => -num(d.bet), 8462: d => num(d.winnings) - num(d.bet),                               // bookie
};

/** Casino money events from saved logs, oldest first: [{ ts, delta }]. */
export function casinoEvents(logs) {
  const out = [];
  for (const e of logs) {
    const f = CASINO_MONEY[e.details?.id];
    if (!f) continue;
    const delta = f(e.data || {});
    if (delta) out.push({ ts: e.timestamp, delta });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

/**
 * Networth points with casino results taken out: each point minus everything the
 * casino added or took between the first point and that one.
 */
export function withoutCasino(points, events) {
  let i = 0;
  let cum = 0;
  const start = points.length ? points[0][0] : 0;
  while (i < events.length && events[i].ts <= start) i++;
  return points.map(([ts, v]) => {
    while (i < events.length && events[i].ts <= ts) cum += events[i++].delta;
    return [ts, v - cum];
  });
}

/** Casino total between two times. */
export function casinoBetween(events, from, to) {
  let total = 0;
  let count = 0;
  for (const e of events) if (e.ts > from && e.ts <= to) { total += e.delta; count++; }
  return { total, count };
}
