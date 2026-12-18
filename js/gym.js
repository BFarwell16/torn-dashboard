// Gym gain model (Vladar's training formula v2), perks, calibration and projection.
//
// Gain per train:
//   dS = ( S * round4(1 + 0.07 * round4(ln(1 + H/250)))
//          + 8 * H^1.05
//          + (1 - (H/99999)^2) * A
//          + B ) * (1/200000) * G * E * PERKS
// where S = stat (capped at 50,000,000 inside the formula), H = happy (capped at
// 99,999), G = gym dots for that stat, E = energy per train, and PERKS = the
// product of (1 + perk%) of every gym-gain perk. Happy drops by about E/2 per
// train (the game rolls 4x, 5x or 6x of E/10).

export const STATS = ['strength', 'defense', 'speed', 'dexterity'];
export const STAT_LABEL = { strength: 'Strength', defense: 'Defense', speed: 'Speed', dexterity: 'Dexterity' };
export const CONSTS = {
  strength: { A: 1600, B: 1700 },
  speed: { A: 1600, B: 2000 },
  dexterity: { A: 1800, B: 1500 },
  defense: { A: 2100, B: -600 },
};
const STAT_CAP = 50_000_000;
const HAPPY_CAP = 99_999;
const round4 = x => Math.round(x * 10000) / 10000;

export function trainGain(stat, S, H, G, E, mult) {
  const { A, B } = CONSTS[stat];
  const s = Math.min(S, STAT_CAP);
  const h = Math.max(0, Math.min(H, HAPPY_CAP));
  const base = s * round4(1 + 0.07 * round4(Math.log(1 + h / 250))) + 8 * h ** 1.05 + (1 - (h / HAPPY_CAP) ** 2) * A + B;
  return Math.max(0, base) / 200000 * G * E * mult;
}

export function happyLossPerTrain(E) {
  return (Math.round(0.4 * E) + Math.round(0.5 * E) + Math.round(0.6 * E)) / 3;
}

// ---------- perks ----------------------------------------------------------

const PERK_RE = /^\+\s*([\d.]+)%\s+(?:(strength|speed|defense|dexterity)\s+)?gym gains?\b/i;

/**
 * From /v2/user/perks: which perks change gym gains.
 *   steadfast: faction stat-specific perks (you set these per month in the plan)
 *   lasting:   other perks that will keep applying (property, education, job, …)
 *   book:      book perks (temporary; used for calibration, not for projections)
 */
export function parseGymPerks(perks) {
  const out = {
    steadfast: { strength: 0, defense: 0, speed: 0, dexterity: 0 },
    lasting: [],   // { source, pct, stat|null, text }
    book: [],
  };
  for (const [source, lines] of Object.entries(perks || {})) {
    if (!Array.isArray(lines)) continue;
    for (const text of lines) {
      const m = PERK_RE.exec(String(text).trim());
      if (!m) continue;
      const pct = Number(m[1]);
      const stat = m[2] ? m[2].toLowerCase() : null;
      if (source === 'faction' && stat) out.steadfast[stat] += pct;
      else if (source === 'book') out.book.push({ source, pct, stat, text });
      else out.lasting.push({ source, pct, stat, text });
    }
  }
  return out;
}

/** Multiplier from lasting perks (+ optional book perks) for one stat. */
export function lastingMult(perkInfo, stat, includeBook = false) {
  let m = 1;
  for (const p of perkInfo.lasting) if (!p.stat || p.stat === stat) m *= 1 + p.pct / 100;
  if (includeBook) for (const p of perkInfo.book) if (!p.stat || p.stat === stat) m *= 1 + p.pct / 100;
  return m;
}

// ---------- gyms -------------------------------------------------------------

/** Unlocked gyms usable for a stat, best dots first. */
export function gymsForStat(gyms, unlockedIds, stat) {
  return gyms
    .filter(g => unlockedIds.has(g.id) && (g.modifiers?.[stat] || 0) > 0)
    .sort((a, b) => b.modifiers[stat] - a.modifiers[stat] || a.energy_cost - b.energy_cost);
}

// ---------- calibration from real gym logs ------------------------------------

const TRAIN_TITLE = /^Gym train (strength|defense|speed|dexterity)$/i;

/**
 * Compare the formula with what actually happened in recent gym sessions.
 * Returns { factor, sessions, spread } where factor = median(actual / model).
 * happyStart is our best guess for happy before each session (max happy).
 */
export function calibrate(gymLogs, gyms, perkInfo, happyStart) {
  const byId = new Map(gyms.map(g => [g.id, g]));
  const ratios = [];
  for (const e of gymLogs) {
    const m = TRAIN_TITLE.exec(e.details?.title || '');
    const d = e.data || {};
    if (!m || !d.trains || !d.energy_used) continue;
    const stat = m[1].toLowerCase();
    const gym = byId.get(d.gym);
    const G = gym?.modifiers?.[stat];
    const before = Number(d[`${stat}_before`]);
    const gained = Number(d[`${stat}_increased`]);
    if (!G || !Number.isFinite(before) || !(gained > 0)) continue;
    const E = d.energy_used / d.trains;
    const mult = lastingMult(perkInfo, stat, true) * (1 + perkInfo.steadfast[stat] / 100);
    const dH = d.happy_used ? d.happy_used / d.trains : happyLossPerTrain(E);
    let H = happyStart;
    let model = 0;
    for (let i = 0; i < d.trains; i++) {
      model += trainGain(stat, before + model, H, G, E, mult);
      H = Math.max(0, H - dH);
    }
    if (model > 0) ratios.push(gained / model);
  }
  if (!ratios.length) return { factor: 1, sessions: 0, spread: 0 };
  ratios.sort((a, b) => a - b);
  const median = ratios[Math.floor(ratios.length / 2)];
  const spread = (ratios[Math.floor(ratios.length * 0.9)] - ratios[Math.floor(ratios.length * 0.1)]) / median;
  return { factor: median, sessions: ratios.length, spread };
}

/** Average gym energy per day over the last `days` full days of gym logs. */
export function energyPerDayFromLogs(gymLogs, days = 7) {
  const now = Date.now() / 1000;
  const todayStart = Math.floor(now / 86400) * 86400; // UTC (Torn time)
  const from = todayStart - days * 86400;
  let energy = 0;
  let oldest = Infinity;
  for (const e of gymLogs) {
    if (!TRAIN_TITLE.test(e.details?.title || '')) continue;
    oldest = Math.min(oldest, e.timestamp);
    if (e.timestamp >= from && e.timestamp < todayStart) energy += Number(e.data?.energy_used) || 0;
  }
  // If the logs don't reach back the whole window, average over what they cover.
  const coveredDays = Math.min(days, Math.max(1, Math.round((todayStart - Math.max(from, oldest)) / 86400)));
  return energy ? Math.round(energy / coveredDays) : 0;
}

// ---------- projection -----------------------------------------------------------

export const monthKey = d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;

/** The 12 plan months, starting with the current (UTC) month. */
export function planMonths(now = new Date()) {
  const out = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
    out.push({ key: monthKey(d), label: d.toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' }) });
  }
  return out;
}

/**
 * Simulate training day by day from today, following the monthly plan.
 * Each day: (energy/day + leftover) is spent on trains in that month's gym;
 * happy starts each day at `happy` and drops per train.
 * Returns { daily: [{ ts, strength, defense, speed, dexterity, total }], byMonth: {key: {stat, gained}} }.
 */
export function project({ start, plan, gyms, perkInfo, calibration, days = 365, now = new Date() }) {
  const byId = new Map(gyms.map(g => [g.id, g]));
  const stats = { ...start };
  const daily = [];
  const byMonth = {};
  let leftover = 0;
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000;
  const lastKey = Object.keys(plan.months).sort().at(-1);
  daily.push({ ts: Math.floor(now / 1000), ...stats, total: STATS.reduce((a, s) => a + stats[s], 0) });
  for (let i = 1; i <= days; i++) {
    const ts = dayStart + i * 86400;
    const key = monthKey(new Date((ts - 86400) * 1000)); // energy of the day just ended
    // Days past the last planned month continue that month's plan.
    const row = plan.months[key] ?? (key > lastKey ? plan.months[lastKey] : undefined);
    const stat = row?.stat;
    const gym = byId.get(row?.gymId);
    const energyToday = (row?.energy > 0 ? row.energy : plan.energyPerDay) + leftover;
    if (stat && gym && gym.modifiers[stat] > 0 && energyToday > 0) {
      const E = gym.energy_cost;
      const G = gym.modifiers[stat];
      const mult = lastingMult(perkInfo, stat) * (1 + (Number(row.steadfast) || 0) / 100) * calibration;
      const trains = Math.floor(energyToday / E);
      leftover = energyToday - trains * E;
      const dH = happyLossPerTrain(E);
      let H = plan.happy;
      let gained = 0;
      for (let t = 0; t < trains; t++) {
        gained += trainGain(stat, stats[stat] + gained, H, G, E, mult);
        H = Math.max(0, H - dH);
      }
      stats[stat] += gained;
      if (plan.months[key]) {
        byMonth[key] ??= { stat, gained: 0 };
        byMonth[key].gained += gained;
      }
    } else {
      leftover = 0;
    }
    daily.push({ ts, ...stats, total: STATS.reduce((a, s) => a + stats[s], 0) });
  }
  return { daily, byMonth };
}
