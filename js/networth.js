// Networth tab: current breakdown, trend + $/day projection, inventory valuation.

import { allSnapshots, allLogs, getCache, getMeta, setMeta } from './db.js';
import { fetchNetworth, backfillHistory, missingHistoryDates, valueInventory, INVENTORY_CATEGORIES,
  fetchStocks, fetchProperties, fetchPointPrice, fetchItemCatalog } from './torn.js';
import { stockDividends, dividendsWithin, propertyIncome, crimeIncome } from './income.js';
import { lineChart, legendHtml, esc, fmtMoneyShort } from './chart.js';

const $ = id => document.getElementById(id);
const money = n => (n == null || !Number.isFinite(n) ? '–' : `${n < 0 ? '-' : ''}$${Math.round(Math.abs(n)).toLocaleString()}`);
const signedMoney = n => (n >= 0 ? `+${fmtMoneyShort(n)}` : fmtMoneyShort(n));
const pct = (part, whole) => {
  if (!whole) return '–';
  const p = (part / whole) * 100;
  return Math.abs(p) < 0.1 ? (p < 0 ? '>-0.1%' : '<0.1%') : `${p.toFixed(1)}%`;
};

const GROUPS = [
  { key: 'money', label: 'Money', colorVar: '--series-1', parts: {
    wallet: 'Wallet', vault: 'Vault', city_bank: 'City bank', cayman_bank: 'Cayman bank', piggy_bank: 'Piggy bank',
    bookie: 'Bookie', pending: 'Pending', loans: 'Loans', unpaid_fees: 'Unpaid fees' } },
  { key: 'items', label: 'Items', colorVar: '--series-2', parts: {
    inventory: 'Inventory', display_case: 'Display case', bazaar: 'Bazaar', item_market: 'Item market',
    auction_house: 'Auction house', trades: 'Trades', enlisted_cars: 'Enlisted cars' } },
  { key: 'assets', label: 'Assets', colorVar: '--series-3', parts: {
    property: 'Properties', stock_market: 'Stock market', company: 'Company' } },
  { key: 'points', label: 'Points', colorVar: '--series-4', parts: null },
];

export const MILESTONES = [
  { days: 30, label: '1 month' },
  { days: 91, label: '3 months' },
  { days: 182, label: '6 months' },
  { days: 365, label: '1 year' },
];

/** Least-squares line through [tsSeconds, value] points. Returns slope per day. */
export function slopePerDay(points) {
  if (points.length < 2) return null;
  const xs = points.map(p => p[0] / 86400);
  const ys = points.map(p => p[1]);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  return den ? num / den : null;
}

function groupItems(nw) {
  return GROUPS.map(g => {
    if (!g.parts) return { ...g, total: Number(nw.points) || 0, items: [{ key: 'points', label: 'Points', value: Number(nw.points) || 0 }] };
    const src = nw[g.key] || {};
    const items = Object.entries(g.parts).map(([k, label]) => ({ key: k, label, value: Number(src[k]) || 0 }));
    // Anything Torn adds later still shows up.
    for (const [k, v] of Object.entries(src)) if (!(k in g.parts)) items.push({ key: k, label: k.replace(/_/g, ' '), value: Number(v) || 0 });
    return { ...g, total: items.reduce((a, it) => a + it.value, 0), items };
  });
}

const DEFAULTS = { window: 90, crimeWindow: 30, dividendValues: {} };

export function createNetworthTab({ setStatus, getPlayerId }) {
  let settings = { ...DEFAULTS };

  async function render() {
    settings = { ...DEFAULTS, ...(await getMeta('networthSettings', {})) };
    const nw = (await getCache('networth'))?.v || null;
    const snaps = await allSnapshots();
    const income = await computeIncome();
    renderNow(nw, snaps);
    renderBreakdown(nw);
    renderTrend(nw, snaps, income);
    renderIncome(income);
    renderInventory(nw, (await getCache('inventoryValue'))?.v || null);
    document.querySelectorAll('#nwWindow button').forEach(b => b.classList.toggle('on', Number(b.dataset.days) === settings.window));
    document.querySelectorAll('#incCrimeWindow button').forEach(b => b.classList.toggle('on', Number(b.dataset.days) === settings.crimeWindow));
  }

  /** Everything the passive income sections and the projection breakdown need. */
  async function computeIncome() {
    const stocks = (await getCache('stocks'))?.v || null;
    const props = (await getCache('properties'))?.v || null;
    const catalog = (await getCache('items'))?.v || {};
    const pointPrice = (await getCache('pointPrice'))?.v || null;
    const logs = await allLogs();
    const dividends = stocks ? stockDividends(stocks.mine, stocks.torn, catalog, pointPrice, settings.dividendValues) : null;
    const properties = props ? propertyIncome(props.properties, getPlayerId?.()) : null;
    const crimes = logs.length ? crimeIncome(logs, catalog, settings.crimeWindow) : null;
    const perDay = {
      stocks: dividends ? dividends.reduce((a, r) => a + r.perDay, 0) : 0,
      rent: properties ? properties.reduce((a, p) => a + p.rentPerDay, 0) : 0,
      crimes: crimes?.perDay || 0,
    };
    perDay.total = perDay.stocks + perDay.rent + perDay.crimes;
    /** Income over the next `days`: dividends by payout date, rent and crimes at their daily rate. */
    const within = days => {
      const s = dividends ? dividendsWithin(dividends, days) : 0;
      const r = perDay.rent * days;
      const c = perDay.crimes * days;
      return { stocks: s, rent: r, crimes: c, total: s + r + c };
    };
    return { dividends, properties, crimes, perDay, within, loaded: !!(stocks || props || crimes), pointPrice, stocksAt: stocks?.fetchedAt, propsAt: props?.fetchedAt };
  }

  function renderNow(nw, snaps) {
    if (!nw) {
      $('nwTiles').innerHTML = '<div class="tile wide"><div class="k">Networth</div><div class="v">–</div><div class="s">Press Refresh to load your networth.</div></div>';
      return;
    }
    const groups = groupItems(nw);
    const past = snaps.filter(s => s.networth != null && s.ts <= Date.now() / 1000 - 28 * 86400).at(-1);
    const delta = past ? nw.total - past.networth : null;
    $('nwTiles').innerHTML = `
      <div class="tile wide"><div class="k">Networth</div><div class="v">${money(nw.total)}</div>
        <div class="s">as of ${esc(new Date(nw.timestamp * 1000).toLocaleString())}${delta != null ? ` · ${signedMoney(delta)} since ${esc(new Date(past.ts * 1000).toLocaleDateString())}` : ''}</div></div>` +
      groups.map(g => `<div class="tile"><div class="k"><i class="dot" style="background:var(${g.colorVar})"></i>${g.label}</div>
        <div class="v">${fmtMoneyShort(g.total)}</div><div class="s">${pct(g.total, nw.total)} of networth</div></div>`).join('');
  }

  function renderBreakdown(nw) {
    if (!nw) { $('nwBreakdown').innerHTML = '<div class="empty">No networth loaded yet.</div>'; return; }
    const rows = groupItems(nw).flatMap(g => g.items.map(it => ({ ...it, group: g })))
      .filter(r => r.value !== 0).sort((a, b) => b.value - a.value);
    const max = Math.max(...rows.map(r => Math.abs(r.value)), 1);
    $('nwBreakdown').innerHTML = rows.map(r => `
      <div class="hbar static" title="${esc(r.group.label)} · ${esc(r.label)}: ${money(r.value)}">
        <span class="name"><i class="dot" style="background:var(${r.group.colorVar})"></i>${esc(r.label)}</span>
        <span class="track"><span class="fill${r.value < 0 ? ' neg' : ''}" style="width:${(Math.abs(r.value) / max) * 100}%;background:var(${r.group.colorVar})"></span></span>
        <span class="n">${fmtMoneyShort(r.value)}</span>
        <span class="pct">${pct(r.value, nw.total)}</span>
      </div>`).join('');
  }

  function renderTrend(nw, snaps, income) {
    const pts = snaps.filter(s => s.networth != null).map(s => [s.ts, s.networth]);
    const nowTs = Date.now() / 1000;
    const inWindow = pts.filter(p => p[0] >= nowTs - settings.window * 86400);
    const slope = slopePerDay(inWindow);
    const last = pts.at(-1);
    let proj = [];
    if (slope != null && last) {
      const base = nw ? [nw.timestamp, nw.total] : last;
      proj = [base, ...MILESTONES.map(m => [base[0] + m.days * 86400, base[1] + slope * m.days])];
    }
    $('nwRate').innerHTML = slope == null
      ? '<span class="hint">Not enough history in this window yet. Press Refresh to load a year of weekly history.</span>'
      : `<span class="big ${slope >= 0 ? 'up' : 'down'}">${signedMoney(slope)} / day</span>
         <span class="hint">straight-line trend through ${inWindow.length} data points from the last ${settings.window} days</span>`;
    // Second projection: today's networth plus passive income only (dividends land on payout days).
    const start = nw ? [nw.timestamp, nw.total] : last;
    const incProj = [];
    if (income.loaded && start) {
      const days = [...new Set([...Array.from({ length: 53 }, (_, i) => i * 7), ...MILESTONES.map(m => m.days)])].sort((a, b) => a - b);
      for (const d of days) incProj.push([start[0] + d * 86400, start[1] + income.within(d).total]);
    }
    $('nwLegend').innerHTML = legendHtml([
      { name: proj.length ? 'Networth, then trend projection' : 'Networth', colorVar: '--series-1' },
      ...(incProj.length ? [{ name: 'Networth plus passive income only', colorVar: '--series-2', dashed: true }] : []),
    ]);
    lineChart($('nwChart'), {
      label: 'Networth over time with projection',
      series: [
        { name: 'Networth', colorVar: '--series-1', points: pts },
        { name: 'Trend projection', colorVar: '--series-1', points: proj, dashed: true },
        { name: 'Passive income only', colorVar: '--series-2', points: incProj, dashed: true },
      ],
      yFmt: fmtMoneyShort,
      tipFmt: money,
      nowTs: proj.length || incProj.length ? nowTs : null,
      empty: 'No networth history yet. Press Refresh.',
    });
    const base = proj[0] || start;
    if (!base) { $('nwProjection').innerHTML = ''; return; }
    const cols = MILESTONES.map(m => ({ ...m, inc: income.within(m.days), trend: slope != null ? slope * m.days : null }));
    const cell = v => `<td class="num${v == null ? '' : v >= 0 ? ' up' : ' down'}">${v == null ? '–' : signedMoney(v)}</td>`;
    const row = (label, f, cls = '') => `<tr class="${cls}"><td>${label}</td>${cols.map(c => cell(f(c))).join('')}</tr>`;
    const rows = [
      row('<i class="dot" style="background:var(--series-3)"></i>Stock dividends', c => income.dividends ? c.inc.stocks : null),
      row('<i class="dot" style="background:var(--series-4)"></i>Private island rent', c => income.properties ? c.inc.rent : null),
      row('<i class="dot" style="background:var(--series-5)"></i>Crimes', c => income.crimes?.perDay != null ? c.inc.crimes : null),
      row('<strong>Passive income</strong>', c => income.loaded ? c.inc.total : null, 'subtotal'),
    ];
    if (slope != null) {
      rows.push(row('Everything else (spending, trading, price changes)', c => (income.loaded ? c.trend - c.inc.total : null)));
      rows.push(row('<strong>Trend: total change</strong>', c => c.trend, 'subtotal'));
    }
    const projected = c => base[1] + (c.trend ?? c.inc.total);
    $('nwProjection').innerHTML = `
      <div class="scroll-x"><table class="breakdown"><thead><tr><th>Where the change comes from</th>
        ${cols.map(c => `<th class="num">${c.label}<br><span class="hint">${esc(new Date((base[0] + c.days * 86400) * 1000).toLocaleDateString())}</span></th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}
        <tr class="total"><td><strong>Projected networth</strong>${slope == null ? ' <span class="hint">(passive income only)</span>' : ''}</td>
          ${cols.map(c => `<td class="num"><strong>${fmtMoneyShort(projected(c))}</strong></td>`).join('')}</tr>
      </tbody></table></div>
      <p class="hint">The trend assumes your networth keeps changing at its average rate over the chosen window; big one-off purchases or sales move it a lot.
      Passive income counts dividends on the days they pay out, rent at today's daily rates as if every lease renews, and crimes at your rate from the last ${settings.crimeWindow} days.
      "Everything else" is the trend minus passive income.</p>`;
  }

  function renderIncome(inc) {
    const p = inc.perDay;
    const tile = (label, colorVar, perDay, note) => `<div class="tile"><div class="k">${colorVar ? `<i class="dot" style="background:var(${colorVar})"></i>` : ''}${label}</div>
      <div class="v">${perDay == null ? '–' : fmtMoneyShort(perDay)}<span class="unit"> / day</span></div><div class="s">${note}</div></div>`;
    $('incTiles').innerHTML = !inc.loaded
      ? '<div class="empty">Press Refresh networth to load your stocks and properties.</div>'
      : tile('Stock dividends', '--series-3', inc.dividends ? p.stocks : null, inc.dividends ? `${fmtMoneyShort(p.stocks * 30)} / 30 days` : 'not loaded') +
        tile('Private island rent', '--series-4', inc.properties ? p.rent : null, inc.properties ? `${fmtMoneyShort(p.rent * 30)} / 30 days` : 'not loaded') +
        tile('Crimes', '--series-5', inc.crimes?.perDay ?? null, inc.crimes?.perDay != null ? `${fmtMoneyShort(p.crimes * 30)} / 30 days` : 'needs logs from the Logs tab') +
        tile('Total passive income', null, p.total, `${fmtMoneyShort(p.total * 365)} / year`);
    renderStocks(inc);
    renderProps(inc);
    renderCrimes(inc);
  }

  function renderStocks(inc) {
    const rows = inc.dividends;
    if (!rows) { $('incStocks').innerHTML = '<div class="empty">Not loaded yet. Press Refresh networth.</div>'; return; }
    const paying = rows.filter(r => !r.passive && r.increments > 0);
    const passive = rows.filter(r => r.passive && r.increments > 0);
    const none = rows.filter(r => !r.increments);
    const editable = r => r.kind === 'item' || r.kind === 'benefit' || r.kind === 'points';
    const holding = rows.reduce((a, r) => a + r.holding, 0);
    const perDay = paying.reduce((a, r) => a + r.perDay, 0);
    $('incStocks').innerHTML = `
      <p class="hint">${rows.length} stocks worth ${fmtMoneyShort(holding)}, paying ${fmtMoneyShort(perDay)} a day on average (${pct(perDay * 365, holding)} a year).
        Each extra block needs twice the shares of the one before it. Item payouts are valued at max(sell, market) and points at the cheapest points market price${inc.pointPrice ? ` (${money(inc.pointPrice)})` : ''}.
        To count a payout the app can't price, type its value per block.</p>
      <table class="plan"><thead><tr><th>Stock</th><th class="num">Blocks</th><th>Pays per block</th><th class="num">Every</th><th class="num">Next payout</th>
        <th class="num">Value per block</th><th class="num">Per payout</th><th class="num">Per day</th><th class="num">Shares value</th><th class="num">Yield / yr</th><th class="num">Next block costs</th></tr></thead><tbody>
      ${paying.map(r => `<tr>
        <td><strong>${esc(r.acronym)}</strong> <span class="hint">${esc(r.name)}</span></td>
        <td class="num">${r.increments}</td>
        <td>${esc(r.label)}<br><span class="hint">${esc(r.basis)}</span></td>
        <td class="num">${r.frequency} days</td>
        <td class="num">${r.available ? '<strong>Ready now</strong>' : r.nextInDays === 0 ? 'today' : `in ${r.nextInDays} d`}</td>
        <td class="num">${editable(r)
          ? `<input type="number" min="0" step="1000" data-div="${esc(r.acronym)}" value="${r.overridden ? r.perBlock : ''}" placeholder="${Math.round(r.perBlock)}" aria-label="Value per block for ${esc(r.acronym)}">`
          : money(r.perBlock)}</td>
        <td class="num">${money(r.perPayout)}</td>
        <td class="num">${money(r.perDay)}</td>
        <td class="num">${fmtMoneyShort(r.holding)}</td>
        <td class="num">${r.perDay ? `${(r.yieldYear * 100).toFixed(1)}%` : '–'}</td>
        <td class="num" title="${r.nextBlockShares != null ? `${r.nextBlockShares.toLocaleString()} more shares` : ''}">${r.nextBlockCost != null ? fmtMoneyShort(r.nextBlockCost) : '–'}</td>
      </tr>`).join('')}
      </tbody></table>
      ${passive.length ? `<p class="hint"><strong>Ongoing benefits</strong> (no payout, not counted as income): ${passive.map(r => `${esc(r.acronym)}: ${esc(r.label)}`).join(' · ')}</p>` : ''}
      ${none.length ? `<p class="hint"><strong>Not enough shares for a block yet:</strong> ${none.map(r => `${esc(r.acronym)} (${r.shares.toLocaleString()} of ${r.requirement.toLocaleString()})`).join(' · ')}</p>` : ''}`;
  }

  function renderProps(inc) {
    const rows = inc.properties;
    if (!rows) { $('incProps').innerHTML = '<div class="empty">Not loaded yet. Press Refresh networth.</div>'; return; }
    if (!rows.length) { $('incProps').innerHTML = '<div class="empty">You don\'t own any properties.</div>'; return; }
    const rented = rows.filter(r => r.rented);
    const rent = rented.reduce((a, r) => a + r.rentPerDay, 0);
    const rentedValue = rented.reduce((a, r) => a + r.value, 0);
    const pis = rows.filter(r => r.isPI);
    const status = r => r.rented ? 'Rented' : r.status === 'in_use' ? 'You live here' : r.status === 'none' ? 'Empty' : esc(r.status.replace(/_/g, ' '));
    $('incProps').innerHTML = `
      <div class="tiles">
        <div class="tile"><div class="k">Rented out</div><div class="v">${rented.length} of ${rows.length}</div><div class="s">${pis.length} private island${pis.length === 1 ? '' : 's'}</div></div>
        <div class="tile"><div class="k">Rent per day</div><div class="v">${fmtMoneyShort(rent)}</div><div class="s">${fmtMoneyShort(rent * 365)} a year</div></div>
        <div class="tile"><div class="k">Return on rented properties</div><div class="v">${pct(rent * 365, rentedValue)}</div><div class="s">a year, on ${fmtMoneyShort(rentedValue)} of market value</div></div>
      </div>
      <table><thead><tr><th>Property</th><th>Status</th><th>Tenant</th><th class="num">Rent / day</th><th class="num">Lease</th><th class="num">Days left</th>
        <th class="num">Upkeep / day</th><th class="num">Market value</th><th class="num">Return / yr</th></tr></thead><tbody>
      ${rows.map(r => `<tr>
        <td>${esc(r.type)} <span class="hint">#${r.id}</span></td>
        <td>${status(r)}</td>
        <td>${r.tenantId ? `<a href="https://www.torn.com/profiles.php?XID=${r.tenantId}" target="_blank" rel="noopener">${esc(r.tenant)}</a>` : esc(r.tenant)}</td>
        <td class="num">${r.rented ? money(r.rentPerDay) : '–'}</td>
        <td class="num">${r.rented ? `${fmtMoneyShort(r.leaseCost)} for ${r.period} d` : '–'}</td>
        <td class="num">${r.daysLeft ?? '–'}${r.extension ? `<br><span class="hint">extension offered: ${fmtMoneyShort(r.extension.cost)} for ${r.extension.period} d</span>` : ''}</td>
        <td class="num">${money(r.upkeep)}</td>
        <td class="num">${fmtMoneyShort(r.value)}</td>
        <td class="num">${r.rented ? `${(r.roiYear * 100).toFixed(1)}%` : '–'}</td>
      </tr>`).join('')}
      </tbody></table>
      <p class="hint">Return per year = rent per day × 365 ÷ the property's market value. Upkeep is shown for reference and isn't subtracted from rent.
        Tenants pay a lease up front; the projection spreads it per day and assumes each lease renews at the same rate.</p>`;
  }

  function renderCrimes(inc) {
    const c = inc.crimes;
    if (!c) { $('incCrimes').innerHTML = '<div class="empty">No logs saved yet. Download your logs on the Logs tab; crime income is worked out from them.</div>'; return; }
    const short = c.span < settings.crimeWindow - 0.5;
    $('incCrimes').innerHTML = `
      <div class="tiles">
        <div class="tile"><div class="k">Net crime income</div><div class="v">${c.perDay == null ? '–' : fmtMoneyShort(c.perDay)}<span class="unit"> / day</span></div>
          <div class="s">${money(c.net)} over ${c.span.toFixed(1)} days</div></div>
        <div class="tile"><div class="k">Cash from crimes</div><div class="v">${fmtMoneyShort(c.money)}</div><div class="s">${c.crimes.toLocaleString()} successful crimes</div></div>
        <div class="tile"><div class="k">Items from crimes</div><div class="v">${fmtMoneyShort(c.items)}</div><div class="s">at max(sell, market)</div></div>
        <div class="tile"><div class="k">Organized crime payouts</div><div class="v">${fmtMoneyShort(c.oc)}</div><div class="s">${c.ocCount} payout${c.ocCount === 1 ? '' : 's'}</div></div>
        <div class="tile"><div class="k">Items used up</div><div class="v">−${fmtMoneyShort(c.used)}</div><div class="s">items spent on crimes</div></div>
      </div>
      <p class="hint">From your saved logs since ${esc(new Date(c.from * 1000).toLocaleDateString())}.${short ? ` Your saved logs only cover ${c.span.toFixed(1)} of the ${settings.crimeWindow} days; finish downloading on the Logs tab for a fuller picture.` : ''}
        Press Refresh logs on the Logs tab to include your latest crimes.</p>`;
  }

  function renderInventory(nw, inv) {
    if (!inv) {
      $('nwInvSummary').innerHTML = `<p class="hint">Not valued yet. This reads all ${INVENTORY_CATEGORIES.length} inventory categories plus Torn's item list: about ${INVENTORY_CATEGORIES.length + 1} requests, roughly 35 seconds at the app's request limit.</p>`;
      $('nwInvCats').innerHTML = '';
      $('nwInvTop').innerHTML = '';
      return;
    }
    const torn = nw?.items?.inventory;
    const diff = torn != null ? inv.total - torn : null;
    $('nwInvSummary').innerHTML = `
      <div class="tiles">
        <div class="tile"><div class="k">Your inventory, valued at max(sell, market)</div><div class="v">${fmtMoneyShort(inv.total)}</div><div class="s">${money(inv.total)}</div></div>
        <div class="tile"><div class="k">Torn's inventory figure</div><div class="v">${fmtMoneyShort(torn)}</div><div class="s">${diff != null ? `${signedMoney(diff)} difference` : 'load networth to compare'}</div></div>
        <div class="tile"><div class="k">Items</div><div class="v">${inv.rows.reduce((a, r) => a + r.amount, 0).toLocaleString()}</div><div class="s">${inv.rows.length} different items · valued ${esc(new Date(inv.ts).toLocaleString())}</div></div>
      </div>`;
    const cats = {};
    for (const r of inv.rows) { cats[r.category] ??= { value: 0, count: 0 }; cats[r.category].value += r.value; cats[r.category].count += r.amount; }
    const catRows = Object.entries(cats).sort((a, b) => b[1].value - a[1].value);
    const max = Math.max(...catRows.map(c => c[1].value), 1);
    $('nwInvCats').innerHTML = catRows.map(([c, v]) => `
      <div class="hbar static"><span class="name">${esc(c)}</span>
        <span class="track"><span class="fill" style="width:${(v.value / max) * 100}%;background:var(--series-2)"></span></span>
        <span class="n">${fmtMoneyShort(v.value)}</span><span class="pct">${pct(v.value, inv.total)}</span></div>`).join('');
    const top = [...inv.rows].sort((a, b) => b.value - a.value).slice(0, 30);
    $('nwInvTop').innerHTML = `<table><thead><tr><th>Item</th><th>Category</th><th class="num">Qty</th><th class="num">Unit value</th><th>Price used</th><th class="num">Total</th></tr></thead><tbody>
      ${top.map(r => `<tr><td>${esc(r.name)}${r.equipped ? ' <span class="hint">(equipped)</span>' : ''}</td><td>${esc(r.category)}</td><td class="num">${r.amount.toLocaleString()}</td>
        <td class="num">${money(r.unit)}</td><td>${r.basis}</td><td class="num">${money(r.value)}</td></tr>`).join('')}
      </tbody></table>`;
  }

  /** Refresh: current networth (1 request) + any missing weekly history (first time: up to 52). */
  async function refresh({ key, signal, onWait }) {
    setStatus('Loading your networth…');
    await fetchNetworth(key, { signal, onWait });
    await render();
    setStatus('Loading your stocks and properties…', 'About 5 requests: stocks you own, the stock list, your properties, the points price and the item list (the last two are cached).');
    await fetchStocks(key, { signal, onWait });
    await fetchProperties(key, { signal, onWait });
    await fetchPointPrice(key, { signal, onWait });
    await fetchItemCatalog(key, { signal, onWait });
    await render();
    await loadHistory({ key, signal, onWait });
    await render();
    setStatus('Networth updated.', `Next: press "Value my inventory" to price every item you own, if you want that breakdown.`);
  }

  async function loadHistory({ key, signal, onWait }) {
    const missing = (await missingHistoryDates()).length;
    if (!missing) return;
    await backfillHistory(key, {
      signal, onWait,
      onProgress: (i, n) => setStatus(`Loading weekly history: ${i} of ${n} weeks…`, `One request per week, under 50 a minute (about ${Math.ceil(((n - i) * 1.25) / 60 * 10) / 10} min left). This only happens once; you can press Stop and it resumes next time.`),
    });
  }

  async function runInventory({ key, signal, onWait }) {
    await valueInventory(key, {
      signal, onWait,
      onProgress: (i, n, cat) => setStatus(`Valuing inventory: ${cat || 'done'} (${i} of ${n} categories)…`, 'One request per category, under 50 a minute.'),
    });
    await render();
    setStatus('Inventory valued.', 'Item values use whichever is higher: Torn\'s sell price or the market price.');
  }

  function wire(runTask) {
    document.querySelectorAll('#nwWindow button').forEach(b => b.addEventListener('click', async () => {
      settings.window = Number(b.dataset.days);
      await setMeta('networthSettings', settings);
      render();
    }));
    $('nwInvBtn').addEventListener('click', () => runTask(runInventory));
    document.querySelectorAll('#incCrimeWindow button').forEach(b => b.addEventListener('click', async () => {
      settings.crimeWindow = Number(b.dataset.days);
      await setMeta('networthSettings', settings);
      render();
    }));
    // Value per block for dividends the app can't price (or to replace its estimate).
    $('incStocks').addEventListener('change', async e => {
      const acr = e.target.dataset?.div;
      if (!acr) return;
      const v = e.target.value.trim();
      settings.dividendValues = { ...settings.dividendValues };
      if (v === '') delete settings.dividendValues[acr]; else settings.dividendValues[acr] = Math.max(0, Number(v) || 0);
      await setMeta('networthSettings', settings);
      render();
    });
  }

  return { render, refresh, wire };
}
