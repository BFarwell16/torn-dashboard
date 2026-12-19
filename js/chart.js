// Small SVG chart helpers (no external libraries).

const NS = 'http://www.w3.org/2000/svg';
export const SERIES_VARS = ['--series-1', '--series-2', '--series-3', '--series-4', '--series-5', '--series-6', '--series-7'];
export const OTHER_VAR = '--series-other';

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function el(name, attrs = {}, parent) {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  parent?.appendChild(n);
  return n;
}

// Whole-number axis: a nice step (1, 2, 2.5, 5 × 10^n) and the top it rounds up to.
function niceAxis(v) {
  const raw = Math.max(1, v) / 5;
  const p = 10 ** Math.floor(Math.log10(raw));
  let step = 10 * p;
  for (const m of [1, 2, 2.5, 5, 10]) {
    const s = m * p;
    if (s >= raw && Number.isInteger(s)) { step = s; break; }
  }
  step = Math.max(1, step);
  return { step, max: Math.max(step, Math.ceil(v / step) * step) };
}

const tip = () => document.getElementById('tooltip');

export function showTip(html, evt) {
  const t = tip();
  t.innerHTML = html;
  t.hidden = false;
  const pad = 14;
  const { innerWidth: W, innerHeight: H } = window;
  const r = t.getBoundingClientRect();
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  if (x + r.width > W - 8) x = evt.clientX - r.width - pad;
  if (y + r.height > H - 8) y = evt.clientY - r.height - pad;
  t.style.left = `${Math.max(8, x)}px`;
  t.style.top = `${Math.max(8, y)}px`;
}
export function hideTip() { tip().hidden = true; }

/**
 * Stacked bar chart.
 * buckets: [{ label, tipLabel, values: { [series]: n }, total }]
 * series:  [{ name, colorVar }]  (bottom → top)
 */
export function stackedBars(container, buckets, series) {
  container.innerHTML = '';
  if (!buckets.length) {
    container.innerHTML = '<div class="empty">No entries in this range yet.</div>';
    return;
  }
  const W = Math.max(320, container.clientWidth || 800);
  const H = 260;
  const m = { t: 10, r: 8, b: 26, l: 44 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const { step, max } = niceAxis(maxOf(buckets.map(b => b.total)));
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Log entries over time, stacked by category' }, container);

  const grid = el('g', { class: 'grid' }, svg);
  for (let v = 0; v <= max; v += step) {
    const y = m.t + ih - (v / max) * ih;
    if (v > 0) el('line', { x1: m.l, x2: W - m.r, y1: y, y2: y }, grid);
    const t = el('text', { x: m.l - 6, y: y + 4, 'text-anchor': 'end' }, svg);
    t.textContent = v.toLocaleString();
  }

  const n = buckets.length;
  const band = iw / n;
  const gap = band > 6 ? Math.min(band * 0.2, 6) : 0.5;
  const bw = Math.max(1, band - gap);
  const bars = el('g', {}, svg);
  const hits = el('g', {}, svg);

  const labelEvery = Math.ceil(n / Math.max(1, Math.floor(iw / 70)));
  buckets.forEach((b, i) => {
    const x = m.l + i * band + gap / 2;
    let y = m.t + ih;
    const segs = series.filter(s => b.values[s.name]);
    segs.forEach((s, j) => {
      const h = (b.values[s.name] / max) * ih;
      y -= h;
      const isTop = j === segs.length - 1;
      // 1px surface gap between stacked segments
      const drawH = Math.max(0.5, h - (segs.length > 1 && !isTop ? 1 : 0));
      const r = isTop ? Math.min(4, bw / 2, drawH) : 0;
      el('path', { d: barPath(x, y, bw, drawH, r), fill: `var(${s.colorVar})` }, bars);
    });
    if (i % labelEvery === 0) {
      const t = el('text', { x: x + bw / 2, y: H - 8, 'text-anchor': 'middle' }, svg);
      t.textContent = b.label;
    }
    const hit = el('rect', { class: 'hit', x: m.l + i * band, y: m.t, width: band, height: ih }, hits);
    const html = `<div class="t">${esc(b.tipLabel)}</div>` +
      series.filter(s => b.values[s.name]).reverse().map(s =>
        `<div class="r"><span><i class="dot" style="background:var(${s.colorVar})"></i>${esc(s.name)}</span><b>${b.values[s.name].toLocaleString()}</b></div>`).join('') +
      `<div class="r" style="margin-top:4px;border-top:1px solid var(--border);padding-top:4px"><span>Total</span><b>${b.total.toLocaleString()}</b></div>`;
    hit.addEventListener('mousemove', e => { hit.classList.add('active'); showTip(html, e); });
    hit.addEventListener('mouseleave', () => { hit.classList.remove('active'); hideTip(); });
  });
  el('line', { class: 'baseline', x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih }, svg);
}

// Bar with only the top corners rounded (anchored to the baseline).
function barPath(x, y, w, h, r) {
  if (r <= 0) return `M${x},${y}h${w}v${h}h${-w}Z`;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// ---------- shared number formatting --------------------------------------

/** 1234 -> 1.23K, 5.2e9 -> 5.20B. */
export function fmtShort(n) {
  if (n == null || !Number.isFinite(n)) return '–';
  const a = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  for (const [v, s] of [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (a >= v) return `${sign}${(a / v).toFixed(a / v >= 100 ? 1 : 2)}${s}`;
  }
  return `${sign}${Math.round(a).toLocaleString()}`;
}
export const fmtMoneyShort = n => (n == null || !Number.isFinite(n) ? '–' : (n < 0 ? `-$${fmtShort(-n)}` : `$${fmtShort(n)}`));

// Axis ticks for an arbitrary [lo, hi] range: ~5 nice steps.
function niceTicks(lo, hi) {
  if (!(hi > lo)) { const pad = Math.abs(lo) * 0.05 || 1; lo -= pad; hi += pad; }
  const raw = (hi - lo) / 5;
  const p = 10 ** Math.floor(Math.log10(raw));
  let step = 10 * p;
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) { step = m * p; break; }
  const start = Math.floor(lo / step) * step;
  const end = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = start; v <= end + step / 2; v += step) ticks.push(v);
  return { lo: start, hi: end, ticks };
}

/**
 * Line chart with optional dashed (projected) series.
 * opts.series: [{ name, colorVar, points: [[tsSeconds, value], ...], dashed }]
 * opts.yFmt: value -> label. opts.height (default 280).
 * Series with the same name (history + projection) share one legend entry.
 */
export function lineChart(container, opts) {
  container.innerHTML = '';
  const series = opts.series.filter(s => s.points.length);
  if (!series.length) {
    container.innerHTML = `<div class="empty">${esc(opts.empty || 'No data yet.')}</div>`;
    return;
  }
  const yFmt = opts.yFmt || fmtShort;
  const W = Math.max(320, container.clientWidth || 800);
  const H = opts.height || 280;
  const m = { t: 12, r: 12, b: 26, l: 64 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;
  const xs = series.flatMap(s => s.points.map(p => p[0]));
  const ys = series.flatMap(s => s.points.map(p => p[1]));
  const x0 = minOf(xs);
  const x1 = maxOf(xs) > x0 ? maxOf(xs) : x0 + 86400;
  const { lo, hi, ticks } = niceTicks(minOf(ys), maxOf(ys));
  const X = t => m.l + ((t - x0) / (x1 - x0)) * iw;
  const Y = v => m.t + ih - ((v - lo) / (hi - lo)) * ih;

  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.label || 'Line chart' }, container);
  const grid = el('g', { class: 'grid' }, svg);
  for (const v of ticks) {
    el('line', { x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }, grid);
    const t = el('text', { x: m.l - 6, y: Y(v) + 4, 'text-anchor': 'end' }, svg);
    t.textContent = yFmt(v);
  }
  // X labels: ~6 evenly spaced dates.
  const span = x1 - x0;
  const n = Math.max(2, Math.min(7, Math.floor(iw / 110)));
  for (let i = 0; i <= n; i++) {
    const t = x0 + (span * i) / n;
    const lbl = el('text', { x: X(t), y: H - 8, 'text-anchor': i === 0 ? 'start' : i === n ? 'end' : 'middle' }, svg);
    lbl.textContent = new Date(t * 1000).toLocaleDateString(undefined, span > 400 * 86400 ? { month: 'short', year: '2-digit' } : { month: 'short', day: 'numeric', ...(span > 200 * 86400 ? { year: '2-digit' } : {}) });
  }
  if (opts.nowTs && opts.nowTs > x0 && opts.nowTs < x1) {
    el('line', { class: 'nowline', x1: X(opts.nowTs), x2: X(opts.nowTs), y1: m.t, y2: m.t + ih }, svg);
    const t = el('text', { x: X(opts.nowTs) + 4, y: m.t + 10 }, svg);
    t.textContent = 'today';
  }

  for (const s of series) {
    const pts = [...s.points].sort((a, b) => a[0] - b[0]);
    const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`).join('');
    el('path', { d, fill: 'none', stroke: `var(${s.colorVar})`, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', ...(s.dashed ? { 'stroke-dasharray': '6 5' } : {}) }, svg);
    if (pts.length === 1 || opts.dots) {
      for (const p of pts) el('circle', { cx: X(p[0]), cy: Y(p[1]), r: 4, fill: `var(${s.colorVar})`, stroke: 'var(--surface-1)', 'stroke-width': 2 }, svg);
    }
  }
  el('line', { class: 'baseline', x1: m.l, x2: W - m.r, y1: m.t + ih, y2: m.t + ih }, svg);

  // Hover: crosshair + nearest point of every series.
  const cross = el('line', { class: 'crosshair', x1: 0, x2: 0, y1: m.t, y2: m.t + ih, visibility: 'hidden' }, svg);
  const markers = series.map(s => el('circle', { r: 4, fill: `var(${s.colorVar})`, stroke: 'var(--surface-1)', 'stroke-width': 2, visibility: 'hidden' }, svg));
  const hit = el('rect', { class: 'hit-area', x: m.l, y: m.t, width: iw, height: ih }, svg);
  const toTs = evt => {
    const r = svg.getBoundingClientRect();
    const px = ((evt.clientX - r.left) / r.width) * W;
    return x0 + ((px - m.l) / iw) * (x1 - x0);
  };
  hit.addEventListener('mousemove', evt => {
    const t = toTs(evt);
    const rows = [];
    let cx = null;
    series.forEach((s, i) => {
      let best = null;
      for (const p of s.points) if (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
      // Only show a series near where it has data.
      const tol = (x1 - x0) / 40;
      const pts = s.points;
      const minX = minOf(pts.map(p => p[0])) - tol;
      const maxX = maxOf(pts.map(p => p[0])) + tol;
      if (!best || t < minX || t > maxX) { markers[i].setAttribute('visibility', 'hidden'); return; }
      markers[i].setAttribute('cx', X(best[0]));
      markers[i].setAttribute('cy', Y(best[1]));
      markers[i].setAttribute('visibility', 'visible');
      cx ??= X(best[0]);
      rows.push({ s, p: best });
    });
    if (!rows.length) { hideTip(); return; }
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    const date = new Date(rows[0].p[0] * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    showTip(`<div class="t">${esc(date)}</div>` + rows.map(({ s, p }) =>
      `<div class="r"><span><i class="dot" style="background:var(${s.colorVar})"></i>${esc(s.name)}${s.dashed ? ' (projected)' : ''}</span><b>${esc((opts.tipFmt || yFmt)(p[1]))}</b></div>`).join(''), evt);
  });
  hit.addEventListener('mouseleave', () => {
    hideTip();
    cross.setAttribute('visibility', 'hidden');
    markers.forEach(mk => mk.setAttribute('visibility', 'hidden'));
  });
}

/** Legend HTML for a chart: one entry per name, dashed swatch for projections. */
export function legendHtml(items) {
  return items.map(it => `<span><i style="background:var(${it.colorVar})"></i>${esc(it.name)}</span>`).join('') +
    (items.some(it => it.dashed) ? '<span><i class="dash"></i>projected</span>' : '');
}

/** Smallest / largest number in an array of any size (Math.min(...arr) overflows the stack on huge arrays). */
export function minOf(arr) { let m = Infinity; for (const v of arr) if (v < m) m = v; return m; }
export function maxOf(arr) { let m = -Infinity; for (const v of arr) if (v > m) m = v; return m; }
