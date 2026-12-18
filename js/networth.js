// Networth tab: current breakdown, trend + $/day projection, inventory valuation.

import { allSnapshots, getCache, getMeta, setMeta } from './db.js';
import { fetchNetworth, backfillHistory, missingHistoryDates, valueInventory, INVENTORY_CATEGORIES } from './torn.js';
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

export function createNetworthTab({ setStatus }) {
  let settings = { window: 90 };

  async function render() {
    settings = { window: 90, ...(await getMeta('networthSettings', {})) };
    const nw = (await getCache('networth'))?.v || null;
    const snaps = await allSnapshots();
    renderNow(nw, snaps);
    renderBreakdown(nw);
    renderTrend(nw, snaps);
    renderInventory(nw, (await getCache('inventoryValue'))?.v || null);
    document.querySelectorAll('#nwWindow button').forEach(b => b.classList.toggle('on', Number(b.dataset.days) === settings.window));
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

  function renderTrend(nw, snaps) {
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
    $('nwLegend').innerHTML = legendHtml([{ name: 'Networth', colorVar: '--series-1', dashed: proj.length > 0 }]);
    lineChart($('nwChart'), {
      label: 'Networth over time with projection',
      series: [
        { name: 'Networth', colorVar: '--series-1', points: pts },
        { name: 'Networth', colorVar: '--series-1', points: proj, dashed: true },
      ],
      yFmt: fmtMoneyShort,
      tipFmt: money,
      nowTs: proj.length ? nowTs : null,
      empty: 'No networth history yet. Press Refresh.',
    });
    const base = proj[0];
    $('nwProjection').innerHTML = !base ? '' : `
      <table><thead><tr><th>In</th><th>Date</th><th class="num">Projected networth</th><th class="num">Change</th></tr></thead><tbody>
      ${MILESTONES.map((m, i) => `<tr><td>${m.label}</td><td>${esc(new Date((base[0] + m.days * 86400) * 1000).toLocaleDateString())}</td>
        <td class="num">${money(proj[i + 1][1])}</td><td class="num ${slope >= 0 ? 'up' : 'down'}">${signedMoney(proj[i + 1][1] - base[1])}</td></tr>`).join('')}
      </tbody></table>
      <p class="hint">Assumes your networth keeps changing at the same average rate. Big one-off purchases or sales in the window move this a lot; try a different window to compare.</p>`;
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
  }

  return { render, refresh, wire };
}
