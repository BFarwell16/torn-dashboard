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
  const { step, max } = niceAxis(Math.max(...buckets.map(b => b.total)));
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
