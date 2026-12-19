// Battle stats tab: current stats, history, training model, 12-month plan, projections.

import { allSnapshots, getCache, getMeta, setMeta } from './db.js';
import { fetchBattleStats, fetchTrainingContext, backfillHistory, missingHistoryDates } from './torn.js';
import { STATS, STAT_LABEL, parseGymPerks, gymsForStat, calibrate, energyPerDayFromLogs, planMonths, project } from './gym.js';
import { lineChart, legendHtml, esc, fmtShort } from './chart.js';
import { planRequests, plannedStep } from './api.js';
import { slopePerDay, MILESTONES } from './networth.js';

const $ = id => document.getElementById(id);
const full = n => (n == null || !Number.isFinite(n) ? '–' : Math.round(n).toLocaleString());
// Faction Steadfast % assumed for every month: you always train the stat with the best Steadfast.
const DEFAULT_STEADFAST = 16;
const COLOR = { strength: '--series-1', defense: '--series-2', speed: '--series-3', dexterity: '--series-4', total: '--series-7' };

export function createBattleTab({ setStatus }) {
  let view = 'stats'; // chart: 'stats' | 'total'
  let model = null;   // everything render needs, rebuilt on render()

  async function loadPlan(ctx, perkInfo) {
    const saved = (await getMeta('battlePlan')) || {};
    const lastStat = (ctx?.gymLogs || []).map(e => /Gym train (\w+)/i.exec(e.details?.title || '')?.[1]?.toLowerCase()).find(s => STATS.includes(s)) || 'strength';
    const plan = {
      energyPerDay: saved.energyPerDay ?? null,  // null = use the value from logs
      happy: saved.happy ?? null,                // null = use max happy
      useCalibration: saved.useCalibration ?? true,
      months: { ...(saved.months || {}) },
      steadfastVersion: saved.steadfastVersion ?? 0,
    };
    // Plans saved before this used the faction's current Steadfast per stat; move them to the flat default once.
    if (plan.steadfastVersion < 1) {
      for (const k of Object.keys(plan.months)) plan.months[k] = { ...plan.months[k], steadfast: DEFAULT_STEADFAST };
      plan.steadfastVersion = 1;
    }
    for (const m of planMonths()) {
      plan.months[m.key] ??= { stat: lastStat, steadfast: DEFAULT_STEADFAST, gymId: 'auto', energy: null };
    }
    return plan;
  }

  async function savePlan() {
    await setMeta('battlePlan', model.plan);
  }

  function resolveGym(row) {
    const options = gymsForStat(model.gyms, model.unlocked, row.stat);
    if (row.gymId !== 'auto') {
      const g = options.find(x => x.id === Number(row.gymId));
      if (g) return g;
    }
    return options[0] || null;
  }

  async function render() {
    const bs = (await getCache('battlestats'))?.v || null;
    const ctx = (await getCache('training'))?.v || null;
    const snaps = await allSnapshots();
    if (!bs || !ctx) {
      model = null;
      $('bsTiles').innerHTML = '<div class="tile wide"><div class="k">Battle stats</div><div class="v">–</div><div class="s">Press Refresh to load your battle stats and training data.</div></div>';
      for (const id of ['bsModel', 'bsPlan', 'bsProjection']) $(id).innerHTML = '';
      renderHistoryOnly(snaps);
      return;
    }
    const perkInfo = parseGymPerks(ctx.perks);
    const unlocked = new Set((ctx.gym?.unlocked_gyms || []).filter(g => g.available).map(g => g.id));
    const maxHappy = ctx.bars?.happy?.maximum || 0;
    const plan = await loadPlan(ctx, perkInfo);
    const logEnergy = energyPerDayFromLogs(ctx.gymLogs, 7);
    const happy = plan.happy ?? maxHappy;
    const cal = calibrate(ctx.gymLogs, ctx.gyms, perkInfo, happy);
    model = { bs, ctx, snaps, perkInfo, unlocked, gyms: ctx.gyms, maxHappy, plan, logEnergy, cal };

    const start = Object.fromEntries(STATS.map(s => [s, bs[s].value]));
    const planForSim = {
      energyPerDay: plan.energyPerDay ?? logEnergy,
      happy,
      months: Object.fromEntries(Object.entries(plan.months).map(([k, r]) => [k, { ...r, gymId: resolveGym(r)?.id }])),
    };
    model.sim = project({ start, plan: planForSim, gyms: ctx.gyms, perkInfo, calibration: plan.useCalibration ? cal.factor : 1 });
    model.start = start;

    renderTiles();
    renderModel();
    renderPlan();
    renderProjection();
    renderChart();
  }

  function renderTiles() {
    const { bs, snaps } = model;
    const monthAgo = snaps.filter(s => s.strength != null && s.ts <= Date.now() / 1000 - 28 * 86400).at(-1);
    const tile = (key, label, value) => {
      const prev = monthAgo?.[key];
      const d = prev != null ? value - prev : null;
      return `<div class="tile"><div class="k"><i class="dot" style="background:var(${COLOR[key]})"></i>${label}</div>
        <div class="v">${fmtShort(value)}</div>
        <div class="s">${full(value)}${d != null ? ` · <span class="up">+${fmtShort(d)}</span> since ${esc(new Date(monthAgo.ts * 1000).toLocaleDateString())}` : ''}</div></div>`;
    };
    $('bsTiles').innerHTML = STATS.map(s => tile(s, STAT_LABEL[s], bs[s].value)).join('') + tile('total', 'Total', bs.total);
  }

  function renderModel() {
    const { plan, logEnergy, maxHappy, cal, perkInfo, ctx } = model;
    const curGym = ctx.gyms.find(g => g.id === ctx.gym?.id);
    const lasting = perkInfo.lasting.map(p => `${esc(p.text)} <span class="hint">(${esc(p.source)})</span>`).join('<br>') || 'none';
    const steadfast = STATS.map(s => `${STAT_LABEL[s]} ${perkInfo.steadfast[s]}%`).join(' · ');
    const books = perkInfo.book.length ? `<p class="hint">Active book perks (${perkInfo.book.map(b => esc(b.text)).join(', ')}) are temporary, so projections leave them out.</p>` : '';
    $('bsModel').innerHTML = `
      <div class="form-grid">
        <label>Energy spent in the gym per day
          <input id="bsEnergy" type="number" min="0" step="10" value="${plan.energyPerDay ?? logEnergy}">
          <span class="hint">Your gym logs show <b>${logEnergy.toLocaleString()}</b> per day over the last 7 days.${plan.energyPerDay != null ? ' <button type="button" class="link" id="bsEnergyReset">Use that</button>' : ''}</span>
        </label>
        <label>Happy at the start of each day's training
          <input id="bsHappy" type="number" min="0" step="25" value="${plan.happy ?? maxHappy}">
          <span class="hint">Your maximum happy is <b>${maxHappy.toLocaleString()}</b>.${plan.happy != null ? ' <button type="button" class="link" id="bsHappyReset">Use that</button>' : ''} Happy drops about 5 per 10-energy train.</span>
        </label>
        <label class="check">
          <span><input id="bsCal" type="checkbox" ${plan.useCalibration ? 'checked' : ''}> Calibrate to my real gym results: ×${cal.factor.toFixed(3)}</span>
          <span class="hint">${cal.sessions
            ? `Across your last ${cal.sessions} gym sessions, your actual gains were ${cal.factor.toFixed(3)}× what the formula predicts with your listed perks (results vary by ±${((cal.spread / 2) * 100).toFixed(1)}%). This covers bonuses the API doesn't list.`
            : 'No recent gym sessions in your logs to calibrate from.'}</span>
        </label>
      </div>
      <details><summary>Gyms and perks used</summary>
        <p>Current gym: <b>${esc(curGym?.name || '?')}</b>. Each month uses the best gym you have unlocked for that stat, unless you pick another.</p>
        <p>Faction Steadfast right now: ${steadfast}. The plan uses ${DEFAULT_STEADFAST}% each month unless you change a month.</p>
        <p>Other gym perks, applied every month:<br>${lasting}</p>${books}
        <p class="hint">Model: Vladar's training formula (stat capped at 50M inside the formula, so once a stat is above 50M a higher stat no longer raises gains per train). Perks multiply together. Leftover energy rolls over to the next day.</p>
      </details>`;
  }

  function renderPlan() {
    const { plan, sim } = model;
    const months = planMonths();
    $('bsPlan').innerHTML = `<table class="plan"><thead><tr>
        <th>Month</th><th>Train</th><th>Steadfast %</th><th>Gym</th><th>Energy/day</th><th class="num">Projected gain</th><th></th></tr></thead><tbody>
      ${months.map((m, i) => {
        const row = plan.months[m.key];
        const gyms = gymsForStat(model.gyms, model.unlocked, row.stat);
        const best = gyms[0];
        const got = sim.byMonth[m.key];
        return `<tr data-month="${m.key}">
          <td>${esc(m.label)}${i === 0 ? ' <span class="hint">(rest of month)</span>' : ''}</td>
          <td><select data-f="stat">${STATS.map(s => `<option value="${s}" ${s === row.stat ? 'selected' : ''}>${STAT_LABEL[s]}</option>`).join('')}</select></td>
          <td><input data-f="steadfast" type="number" min="0" max="100" step="1" value="${row.steadfast}"></td>
          <td><select data-f="gymId">
            <option value="auto" ${row.gymId === 'auto' ? 'selected' : ''}>Best: ${esc(best ? `${best.name} (${best.modifiers[row.stat]})` : 'none unlocked')}</option>
            ${gyms.map(g => `<option value="${g.id}" ${String(row.gymId) === String(g.id) ? 'selected' : ''}>${esc(g.name)} (${g.modifiers[row.stat]}, ${g.energy_cost}E)</option>`).join('')}
          </select></td>
          <td><input data-f="energy" type="number" min="0" step="10" placeholder="${(plan.energyPerDay ?? model.logEnergy).toLocaleString()}" value="${row.energy ?? ''}"></td>
          <td class="num">${got ? `+${fmtShort(got.gained)} ${STAT_LABEL[got.stat].slice(0, 3)}` : '–'}</td>
          <td>${i < months.length - 1 ? '<button type="button" class="link" data-copy>Copy to later months</button>' : ''}</td>
        </tr>`;
      }).join('')}</tbody></table>
      <p class="hint">Steadfast is ${DEFAULT_STEADFAST}% for every month by default, since you always train the stat with the best Steadfast; edit a month if that changes. Leave Energy/day blank to use the default above.</p>`;
  }

  function atDay(d) {
    return model.sim.daily[Math.min(d, model.sim.daily.length - 1)];
  }

  function renderProjection() {
    const { start, bs } = model;
    const cols = MILESTONES.map(m => ({ ...m, row: atDay(m.days) }));
    const rows = [...STATS.map(s => ({ key: s, label: STAT_LABEL[s], now: start[s] })), { key: 'total', label: 'Total', now: bs.total }];
    $('bsProjection').innerHTML = `<table><thead><tr><th>Stat</th><th class="num">Now</th>
        ${cols.map(c => `<th class="num">${c.label}<br><span class="hint">${esc(new Date(c.row.ts * 1000).toLocaleDateString())}</span></th>`).join('')}</tr></thead><tbody>
      ${rows.map(r => `<tr${r.key === 'total' ? ' class="total"' : ''}><td><i class="dot" style="background:var(${COLOR[r.key]})"></i>${r.label}</td><td class="num">${fmtShort(r.now)}</td>
        ${cols.map(c => { const v = c.row[r.key]; return `<td class="num" title="${full(v)}">${fmtShort(v)}<br><span class="up">+${fmtShort(v - r.now)}</span></td>`; }).join('')}</tr>`).join('')}
      </tbody></table>`;
    // Sanity line: modelled vs recent real growth.
    const recent = model.snaps.filter(s => s.total != null && s.ts >= Date.now() / 1000 - 30 * 86400).map(s => [s.ts, s.total]);
    const realPerDay = slopePerDay(recent);
    const modelPerDay = (atDay(30).total - bs.total) / 30;
    $('bsCheck').innerHTML = `Plan: <b>+${fmtShort(modelPerDay)}</b> total stats per day for the next month.` +
      (realPerDay != null ? ` Last 30 days, actual: <b>+${fmtShort(realPerDay)}</b> per day.` : '');
  }

  function renderHistoryOnly(snaps) {
    const series = STATS.map(s => ({ name: STAT_LABEL[s], colorVar: COLOR[s], points: snaps.filter(x => x[s] != null).map(x => [x.ts, x[s]]) }));
    $('bsLegend').innerHTML = legendHtml(series);
    lineChart($('bsChart'), { series, label: 'Battle stats over time', empty: 'No battle stat history yet. Press Refresh.' });
  }

  function renderChart() {
    const { snaps, sim } = model;
    const keys = view === 'total' ? ['total'] : STATS;
    const weekly = sim.daily.filter((d, i) => i % 7 === 0 || i === sim.daily.length - 1);
    const series = [];
    for (const k of keys) {
      const name = k === 'total' ? 'Total' : STAT_LABEL[k];
      series.push({ name, colorVar: COLOR[k], points: snaps.filter(x => x[k] != null).map(x => [x.ts, x[k]]) });
      series.push({ name, colorVar: COLOR[k], points: weekly.map(d => [d.ts, d[k]]), dashed: true });
    }
    $('bsLegend').innerHTML = legendHtml(series.filter(s => !s.dashed).map(s => ({ ...s, dashed: true })));
    lineChart($('bsChart'), { series, label: 'Battle stats history and projection', nowTs: Date.now() / 1000, tipFmt: full });
    document.querySelectorAll('#bsView button').forEach(b => b.classList.toggle('on', b.dataset.view === view));
  }

  /** Refresh: battle stats, bars, gym, perks, gym logs (5 requests; +1 weekly for the gym list) + missing history. */
  async function refresh({ key, signal, onWait }) {
    const missing = (await missingHistoryDates()).length;
    // battle stats, bars, gym, perks, gym logs, gym list (+ any missing weekly history)
    planRequests(6 + missing);
    setStatus('Loading your battle stats and training data…', 'Requests are spaced out to stay under the limit.');
    await fetchBattleStats(key, { signal, onWait });
    await plannedStep(5, () => fetchTrainingContext(key, { signal, onWait }));
    await render();
    if (missing) {
      await backfillHistory(key, {
        signal, onWait,
        onProgress: (i, n) => setStatus(`Loading weekly history: ${i} of ${n} weeks…`, `One request per week, under 50 a minute. This only happens once; you can press Stop and it resumes next time.`),
      });
      await render();
    }
    setStatus('Battle stats updated.', 'Change the plan below to see how each month\'s training choice affects your projected stats.');
  }

  function wire() {
    const root = $('tab-battle');
    root.addEventListener('change', async e => {
      if (!model) return;
      const t = e.target;
      if (t.id === 'bsEnergy') model.plan.energyPerDay = t.value === '' ? null : Math.max(0, Number(t.value));
      else if (t.id === 'bsHappy') model.plan.happy = t.value === '' ? null : Math.max(0, Number(t.value));
      else if (t.id === 'bsCal') model.plan.useCalibration = t.checked;
      else if (t.dataset.f) {
        const row = model.plan.months[t.closest('tr').dataset.month];
        const f = t.dataset.f;
        if (f === 'stat') { row.stat = t.value; row.gymId = 'auto'; } // Steadfast stays as set
        else if (f === 'steadfast') row.steadfast = Math.max(0, Math.min(100, Number(t.value) || 0));
        else if (f === 'gymId') row.gymId = t.value === 'auto' ? 'auto' : Number(t.value);
        else if (f === 'energy') row.energy = t.value === '' ? null : Math.max(0, Number(t.value));
      } else return;
      await savePlan();
      render();
    });
    root.addEventListener('click', async e => {
      if (!model) return;
      const t = e.target;
      if (t.id === 'bsEnergyReset') model.plan.energyPerDay = null;
      else if (t.id === 'bsHappyReset') model.plan.happy = null;
      else if (t.matches('[data-copy]')) {
        const keys = planMonths().map(m => m.key);
        const from = t.closest('tr').dataset.month;
        const src = model.plan.months[from];
        for (const k of keys.slice(keys.indexOf(from) + 1)) model.plan.months[k] = { ...src };
      } else if (t.closest('#bsView button')) {
        view = t.closest('button').dataset.view;
        renderChart();
        return;
      } else return;
      await savePlan();
      render();
    });
  }

  return { render, refresh, wire };
}
