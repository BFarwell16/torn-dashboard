import { LIMIT, recentRequests, pausedUntil } from './limiter.js';
import { allLogs, clearAll, clearLogs, useAccount, closeAccount, migrateLegacy, exportData, importData } from './db.js';
import { createNetworthTab } from './networth.js';
import { createBattleTab } from './battlestats.js';
import { runSync, getSyncState } from './sync.js';
import { API_ORIGIN, tornGet, endRequests, onRequestProgress } from './api.js';
import { stackedBars, SERIES_VARS, OTHER_VAR, esc, hideTip } from './chart.js';

const SESSION_KEY = 'torn.session.v1';   // { key, id, name, level } of the logged-in player
const LEGACY_KEY = 'torn.apiKey';        // key saved by the first version (no login)
let session = null;
const PAGE_SIZE = 100;
const $ = id => document.getElementById(id);

const state = {
  logs: [],            // all stored entries, newest first
  ids: new Set(),
  range: 'all',
  search: '',
  cat: '',
  title: '',
  page: 0,
  syncing: false,
  controller: null,
  colorOf: new Map(),  // category -> CSS var
  hay: new Map(),      // id -> lowercase search text
};

// ---------- helpers -------------------------------------------------------

const fmtInt = n => Math.round(n).toLocaleString();
const MONEY_KEY = /money|cost|price|value|worth|cash|bet|won|winnings|payout|bank|deposit|withdraw|fee|bounty|reward|profit|loss|amount_paid/i;
// Numeric fields that are identifiers, not amounts: never summed.
const ID_KEY = /(^|_)(id|ids|item|items|user|target|attacker|defender|sender|receiver|faction|company|property|stock|bazaar|log|crime|education|course|job|position|rank)$/i;
const fmtVal =(k, v) => (MONEY_KEY.test(k) ? `$${fmtInt(v)}` : fmtInt(v));
const tsDate = ts => new Date(ts * 1000);
const fmtDateTime = ts => tsDate(ts).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtDate = ts => tsDate(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const cat = e => e.details?.category || 'Uncategorized';
const title = e => e.details?.title || `Log ${e.details?.id ?? '?'}`;

function getKey() { return session?.key || ''; }

function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    return s && typeof s.key === 'string' && Number.isInteger(s.id) ? s : null;
  } catch {
    return null;
  }
}

function haystack(e) {
  let h = state.hay.get(e.id);
  if (!h) {
    h = `${title(e)} ${cat(e)} ${JSON.stringify(e.data ?? '')}`.toLowerCase();
    state.hay.set(e.id, h);
  }
  return h;
}

function addEntries(entries) {
  for (const e of entries) {
    if (state.ids.has(e.id)) continue;
    state.ids.add(e.id);
    state.logs.push(e);
  }
  state.logs.sort((a, b) => b.timestamp - a.timestamp);
}

function assignColors() {
  const counts = new Map();
  for (const e of state.logs) counts.set(cat(e), (counts.get(cat(e)) || 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  state.colorOf = new Map(ranked.map((c, i) => [c, SERIES_VARS[i] || OTHER_VAR]));
  state.topCats = ranked.slice(0, SERIES_VARS.length);
}

function inRange() {
  if (state.range === 'all') return state.logs;
  const cutoff = Date.now() / 1000 - Number(state.range) * 86400;
  return state.logs.filter(e => e.timestamp >= cutoff);
}

function summarizeData(data) {
  if (!data || typeof data !== 'object') return '';
  return Object.entries(data).map(([k, v]) => {
    let s;
    if (typeof v === 'number') s = fmtVal(k, v);
    else if (typeof v === 'string' || typeof v === 'boolean') s = String(v);
    else s = JSON.stringify(v);
    if (s.length > 120) s = `${s.slice(0, 117)}…`;
    return `<span class="kv">${esc(k.replace(/_/g, ' '))}: <b>${esc(s)}</b></span>`;
  }).join(' · ');
}

// ---------- rendering -----------------------------------------------------

function renderTiles(rows) {
  const n = rows.length;
  const newest = n ? rows[0].timestamp : 0;
  const oldest = n ? rows[n - 1].timestamp : 0;
  // Calendar days covered, first and last day included, counted the same way as active days (local dates).
  const dayStart = ts => { const d = tsDate(ts); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); };
  const days = n ? Math.round((dayStart(newest) - dayStart(oldest)) / 86400000) + 1 : 0;
  const activeDays = new Set(rows.map(e => tsDate(e.timestamp).toDateString())).size;
  const typeCounts = new Map();
  for (const e of rows) typeCounts.set(title(e), (typeCounts.get(title(e)) || 0) + 1);
  const top = [...typeCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  const tiles = [
    ['Log entries', fmtInt(n), n ? `${fmtDate(oldest)} – ${fmtDate(newest)}` : 'none yet'],
    ['Per active day', activeDays ? (n / activeDays).toFixed(1) : '–', `${fmtInt(activeDays)} active of ${fmtInt(days)} days`],
    ['Log types', fmtInt(typeCounts.size), `${new Set(rows.map(cat)).size} categories`],
    ['Most common', top ? esc(top[0]) : '–', top ? `${fmtInt(top[1])} entries` : ''],
  ];
  $('tiles').innerHTML = tiles.map(([k, v, s]) =>
    `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join('');
}

function bucketUnit(spanDays) {
  if (spanDays <= 120) return 'day';
  if (spanDays <= 900) return 'week';
  return 'month';
}
function bucketStart(d, unit) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (unit === 'week') x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); // Monday
  if (unit === 'month') x.setDate(1);
  return x;
}
function bucketNext(d, unit) {
  const x = new Date(d);
  if (unit === 'day') x.setDate(x.getDate() + 1);
  else if (unit === 'week') x.setDate(x.getDate() + 7);
  else x.setMonth(x.getMonth() + 1);
  return x;
}

function renderActivity(rows) {
  const box = $('activity');
  const seriesNames = [...state.topCats];
  const hasOther = rows.some(e => !seriesNames.includes(cat(e)));
  const series = seriesNames.map(n => ({ name: n, colorVar: state.colorOf.get(n) }));
  if (hasOther) series.push({ name: 'Other', colorVar: OTHER_VAR });

  const present = series.filter(s => rows.some(e => (s.name === 'Other' ? !seriesNames.includes(cat(e)) : cat(e) === s.name)));
  $('legend').innerHTML = present.length > 1 ? present.map(s =>
    `<span><i style="background:var(${s.colorVar})"></i>${esc(s.name)}</span>`).join('') : '';

  if (!rows.length) { stackedBars(box, [], series); $('activityUnit').textContent = ''; return; }

  const newest = rows[0].timestamp;
  let oldest = rows[rows.length - 1].timestamp;
  if (state.range !== 'all') oldest = Math.min(oldest, Date.now() / 1000 - Number(state.range) * 86400);
  const unit = bucketUnit((newest - oldest) / 86400);
  $('activityUnit').textContent = `entries per ${unit} · hover a bar for details`;

  const buckets = [];
  const index = new Map();
  const end = bucketStart(tsDate(newest), unit);
  for (let d = bucketStart(tsDate(oldest), unit); d <= end; d = bucketNext(d, unit)) {
    index.set(d.getTime(), buckets.length);
    const label = unit === 'month'
      ? d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
      : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const tipLabel = unit === 'day' ? d.toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' })
      : unit === 'week' ? `Week of ${d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`
      : d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    buckets.push({ label, tipLabel, values: {}, total: 0 });
  }
  for (const e of rows) {
    const i = index.get(bucketStart(tsDate(e.timestamp), unit).getTime());
    if (i === undefined) continue;
    const name = seriesNames.includes(cat(e)) ? cat(e) : 'Other';
    const b = buckets[i];
    b.values[name] = (b.values[name] || 0) + 1;
    b.total++;
  }
  stackedBars(box, buckets, series);
}

function renderCategories(rows) {
  const counts = new Map();
  for (const e of rows) counts.set(cat(e), (counts.get(cat(e)) || 0) + 1);
  const list = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (!list.length) { $('cats').innerHTML = '<div class="empty">No entries yet.</div>'; return; }
  const max = list[0][1];
  $('cats').innerHTML = list.map(([c, n]) => `
    <div class="hbar ${state.cat === c ? 'on' : ''}" data-cat="${esc(c)}" title="${esc(c)}: ${fmtInt(n)} entries (${((n / rows.length) * 100).toFixed(1)}%)">
      <span class="name"><i class="dot" style="background:var(${state.colorOf.get(c) || OTHER_VAR})"></i>${esc(c)}</span>
      <span class="track"><span class="fill" style="width:${(n / max) * 100}%;background:var(${state.colorOf.get(c) || OTHER_VAR})"></span></span>
      <span class="n">${fmtInt(n)}</span>
    </div>`).join('');
}

function renderTypes(rows) {
  const groups = new Map();
  for (const e of rows) {
    const t = title(e);
    let g = groups.get(t);
    if (!g) groups.set(t, g = { title: t, cat: cat(e), count: 0, sums: new Map() });
    g.count++;
    if (e.data && typeof e.data === 'object') {
      for (const [k, v] of Object.entries(e.data)) {
        if (typeof v === 'number' && Number.isFinite(v) && !ID_KEY.test(k)) g.sums.set(k, (g.sums.get(k) || 0) + v);
      }
    }
  }
  const list = [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 60);
  if (!list.length) { $('types').innerHTML = '<div class="empty">No entries yet.</div>'; return; }
  $('types').innerHTML = `<table><thead><tr><th>Type</th><th class="num">Entries</th><th>Totals</th></tr></thead><tbody>${
    list.map(g => {
      const sums = [...g.sums.entries()].sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 3)
        .map(([k, v]) => `<span class="kv">${esc(k.replace(/_/g, ' '))}: <b>${esc(fmtVal(k, v))}</b></span>`).join(' · ');
      return `<tr class="click" data-title="${esc(g.title)}"><td><i class="dot" style="background:var(${state.colorOf.get(g.cat) || OTHER_VAR})"></i>${esc(g.title)}</td><td class="num">${fmtInt(g.count)}</td><td>${sums}</td></tr>`;
    }).join('')}</tbody></table>`;
}

function filteredTableRows(rows) {
  const q = state.search.trim().toLowerCase();
  return rows.filter(e =>
    (!state.cat || cat(e) === state.cat) &&
    (!state.title || title(e) === state.title) &&
    (!q || haystack(e).includes(q)));
}

function renderTable(rows) {
  const list = filteredTableRows(rows);
  const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  state.page = Math.min(state.page, pages - 1);
  const slice = list.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
  $('rows').innerHTML = slice.length ? slice.map(e => `<tr>
      <td>${esc(fmtDateTime(e.timestamp))}</td>
      <td><i class="dot" style="background:var(${state.colorOf.get(cat(e)) || OTHER_VAR})"></i>${esc(cat(e))}</td>
      <td>${esc(title(e))}</td>
      <td>${summarizeData(e.data)}</td></tr>`).join('')
    : '<tr><td colspan="4" class="empty">No matching entries.</td></tr>';
  const filters = [state.cat && `category “${state.cat}”`, state.title && `type “${state.title}”`, state.search && `search “${state.search}”`].filter(Boolean);
  $('tableCount').textContent = `${fmtInt(list.length)} entries${filters.length ? ` · ${filters.join(', ')}` : ''}`;
  $('pageInfo').textContent = `Page ${state.page + 1} of ${pages}`;
  $('prevPage').disabled = state.page === 0;
  $('nextPage').disabled = state.page >= pages - 1;

  const sel = $('catFilter');
  const cats = [...new Set(state.logs.map(cat))].sort();
  const want = ['', ...cats].join('\n');
  if (sel.dataset.opts !== want) {
    sel.innerHTML = '<option value="">All categories</option>' + cats.map(c => `<option>${esc(c)}</option>`).join('');
    sel.dataset.opts = want;
  }
  sel.value = state.cat;
}

function renderAll() {
  assignColors();
  const rows = inRange();
  renderTiles(rows);
  renderActivity(rows);
  renderCategories(rows);
  renderTypes(rows);
  renderTable(rows);
}

let renderTimer = null;
let lastRender = 0;
function scheduleRender() {
  if (renderTimer) return;
  const wait = Math.max(0, 2000 - (Date.now() - lastRender));
  renderTimer = setTimeout(() => { renderTimer = null; lastRender = Date.now(); renderAll(); }, wait);
}

// ---------- status & meter ------------------------------------------------

function setStatus(main, detail = '', isError = false) {
  $('statusMain').textContent = main;
  $('statusDetail').textContent = detail;
  $('statusCard').classList.toggle('error', isError);
}

async function refreshStatus() {
  if (state.syncing || !session) return;
  const s = await getSyncState();
  const n = state.logs.length;
  const oldest = n ? fmtDate(state.logs[n - 1].timestamp) : '';
  const last = s.lastRefresh ? `Last refresh: ${new Date(s.lastRefresh).toLocaleString()}.` : '';
  if (s.highWater == null) {
    setStatus('No data yet. Press Refresh to start downloading your full log history.',
      'The download runs at under 50 requests a minute (100 entries per request). You can stop and resume at any time. Already have a backup file? Restore it under "Account & data" instead.');
  } else if (!s.backfillDone) {
    setStatus(`Full history: partly downloaded (${fmtInt(n)} entries, back to ${oldest}).`,
      `Press Refresh to continue where it stopped. ${last}`);
  } else {
    setStatus(`Full history downloaded: ${fmtInt(n)} entries back to ${oldest}.`,
      `Press Refresh to fetch only new entries. ${last}`);
  }
}

function updateMeter() {
  const used = recentRequests().length;
  const pause = pausedUntil() - Date.now();
  $('meterFill').style.width = `${Math.min(100, (used / LIMIT) * 100)}%`;
  $('meterText').textContent = pause > 0 ? `paused ${Math.ceil(pause / 1000)}s` : `${used} / ${LIMIT}`;
  $('meter').classList.toggle('warn', used >= LIMIT * 0.8 || pause > 0);
}

// ---------- account -------------------------------------------------------

/** Read the key owner's profile from /v2/user/basic (1 request, rate-limited). */
async function fetchProfile(key, signal) {
  const body = await tornGet(`${API_ORIGIN}v2/user/basic`, key, { signal });
  const p = body?.profile;
  if (!p || !Number.isInteger(p.id)) throw new Error('Torn did not return a profile for this key.');
  return { id: p.id, name: String(p.name || `Player ${p.id}`), level: p.level ?? null };
}

function saveSession(s) {
  session = s;
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
  localStorage.removeItem(LEGACY_KEY);
}

function renderUser() {
  if (!session) { $('userBadge').innerHTML = ''; return; }
  const link = `https://www.torn.com/profiles.php?XID=${session.id}`;
  $('userBadge').innerHTML = `Logged in as <a href="${link}" target="_blank" rel="noopener noreferrer">${esc(session.name)} [${session.id}]</a>${session.level != null ? ` · Level ${esc(session.level)}` : ''}`;
  $('accountInfo').innerHTML = `<p>Logged in as <b>${esc(session.name)} [${session.id}]</b>. Key ending in <b>…${esc(session.key.slice(-4))}</b>.</p>`;
}

async function renderStorageInfo() {
  const parts = [];
  if (navigator.storage?.persisted) {
    const persisted = await navigator.storage.persisted();
    parts.push(persisted
      ? 'Your downloaded logs are saved in this browser and protected from automatic clean-up.'
      : 'Your downloaded logs are saved in this browser. The browser has not granted protected storage, so it could clear them if the disk gets very full. Keep a backup file to be safe.');
  }
  if (navigator.storage?.estimate) {
    const { usage } = await navigator.storage.estimate();
    if (usage != null) parts.push(`Space used: about ${(usage / 1024 / 1024).toFixed(1)} MB.`);
  }
  parts.push('Data is kept per site: the local copy and the hosted copy each keep their own, so use a backup file to move it between them.');
  $('storageInfo').textContent = parts.join(' ');
}

async function enterApp() {
  document.body.classList.remove('logged-out');
  useAccount(session.id);
  renderUser();
  // Ask the browser to keep this site's data even when it cleans up storage.
  try { await navigator.storage?.persist?.(); } catch { /* not critical */ }
  const moved = await migrateLegacy();
  state.logs = []; state.ids.clear(); state.hay.clear();
  addEntries(await allLogs());
  renderAll();
  await showTab(tabFromHash(), false);
  if (moved) $('statusDetail').textContent = `Moved ${fmtInt(moved)} previously downloaded entries into your account. ${$('statusDetail').textContent}`;
  renderStorageInfo();
}

// ---------- tabs -------------------------------------------------------------

const TABS = ['logs', 'networth', 'battle'];
const REFRESH_LABEL = { logs: 'Refresh logs', networth: 'Refresh networth', battle: 'Refresh battle stats' };
let activeTab = 'logs';
const networthTab = createNetworthTab({ setStatus: (...a) => setStatus(...a), getPlayerId: () => session?.id ?? null });
const battleTab = createBattleTab({ setStatus: (...a) => setStatus(...a) });
const tabModules = { networth: networthTab, battle: battleTab };

function tabFromHash() {
  const t = location.hash.replace('#', '');
  return TABS.includes(t) ? t : 'logs';
}

async function showTab(tab, updateHash = true) {
  activeTab = tab;
  for (const t of TABS) {
    $(`tab-${t}`).hidden = t !== tab;
    $(`tabbtn-${t}`).setAttribute('aria-selected', String(t === tab));
  }
  $('syncBtn').textContent = REFRESH_LABEL[tab];
  if (updateHash && location.hash !== `#${tab}`) history.replaceState(null, '', `#${tab}`);
  if (state.syncing) return;
  if (tab === 'logs') {
    await refreshStatus();
    renderActivity(inRange()); // the chart needs a visible container to size itself
  } else {
    if (!(await renderTab(tab))) return;
    setStatus(tab === 'networth'
      ? 'Press "Refresh networth" to load your current networth.'
      : 'Press "Refresh battle stats" to load your current stats and training data.',
    tab === 'networth'
      ? 'Uses about 9 requests. The first time it also loads a year of weekly history (up to 52 requests, about a minute).'
      : 'Uses about 5 requests. The first time it also loads a year of weekly history (up to 52 requests, about a minute).');
  }
}

/** Run a networth/battle task with the same Stop button, lock and error handling as log downloads. */
async function runTask(fn) {
  const key = getKey();
  if (!key || state.syncing) return;
  state.syncing = true;
  state.controller = new AbortController();
  const signal = state.controller.signal;
  setBusy(true);
  let current = '';
  const status = setStatus;
  const onWait = ms => { if (ms > 2500) status(current || $('statusMain').textContent, `Waiting ${Math.ceil(ms / 1000)}s so the app stays under the request limit…`); };
  try {
    const go = () => fn({ key, signal, onWait });
    if (navigator.locks?.request) {
      await navigator.locks.request('torn-sync', { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('Another tab is already downloading. Use that tab, or close it first.');
        await go();
      });
    } else {
      await go();
    }
  } catch (err) {
    if (err?.name === 'AbortError') setStatus('Stopped. Press Refresh to continue; anything already loaded is saved.');
    else setStatus(err?.message || String(err), 'Anything already loaded is saved. Fix the problem, then try again.', true);
  } finally {
    state.syncing = false;
    state.controller = null;
    endRequests();
    setBusy(false);
    if (session && tabModules[activeTab]) renderTab(activeTab);
  }
}

/** Render a tab, showing any error in the status card instead of failing silently. */
async function renderTab(tab) {
  try {
    await tabModules[tab].render();
    return true;
  } catch (err) {
    console.error(err);
    setStatus(`Couldn't show the ${tab === 'battle' ? 'Battle stats' : 'Networth'} tab: ${err?.message || err}`, 'Your saved data is safe. Try Refresh, or reload the page.', true);
    return false;
  }
}

/** Progress bar in the status card: requests sent so far out of the requests this task needs. */
function showRequestProgress({ planned, sent }) {
  const box = $('statusProgress');
  box.hidden = !planned;
  if (!planned) return;
  const pctDone = Math.min(100, (sent / planned) * 100);
  box.querySelector('span').style.width = `${pctDone}%`;
  box.setAttribute('aria-valuenow', String(sent));
  box.setAttribute('aria-valuemax', String(planned));
  $('statusProgressText').textContent = `${sent} of ${planned} requests · about ${fmtWait(Math.max(0, planned - sent) * 1.25)} left at the app's request limit`;
}
function fmtWait(sec) { return sec < 60 ? `${Math.ceil(sec)}s` : `${Math.ceil(sec / 6) / 10} min`; }

function setBusy(busy) {
  $('syncBtn').disabled = busy;
  $('stopBtn').hidden = !busy;
  $('clearBtn').disabled = busy;
  $('importBtn').disabled = busy;
  $('nwInvBtn').disabled = busy;
}

function onRefresh() {
  if (activeTab === 'logs') doSync();
  else runTask(tabModules[activeTab].refresh);
}

function showLogin(message = '', isError = false) {
  document.body.classList.add('logged-out');
  $('loginMsg').textContent = message;
  $('loginMsg').classList.toggle('error', isError);
  $('keyInput').value = localStorage.getItem(LEGACY_KEY) || '';
  $('keyInput').focus();
}

async function login(evt) {
  evt.preventDefault();
  const key = $('keyInput').value.trim();
  if (!/^[A-Za-z0-9]{16}$/.test(key)) {
    $('loginMsg').textContent = 'That doesn\'t look like a Torn API key (16 letters and numbers).';
    $('loginMsg').classList.add('error');
    return;
  }
  $('loginBtn').disabled = true;
  $('loginMsg').classList.remove('error');
  $('loginMsg').textContent = 'Checking your key with Torn…';
  try {
    const profile = await fetchProfile(key);
    saveSession({ key, ...profile });
    $('keyInput').value = '';
    await enterApp();
  } catch (err) {
    $('loginMsg').textContent = err?.message || String(err);
    $('loginMsg').classList.add('error');
  } finally {
    $('loginBtn').disabled = false;
  }
}

async function logout() {
  if (state.syncing) state.controller?.abort();
  const wipe = $('logoutWipe').checked;
  if (wipe && !confirm(`Delete all of ${session.name}'s downloaded logs, networth and battle stat history and training plan from this browser? This can't be undone unless you have a backup file.`)) return;
  if (wipe) await clearAll(); // logs, history, plans: everything for this account
  closeAccount();
  session = null;
  localStorage.removeItem(SESSION_KEY);
  state.logs = []; state.ids.clear(); state.hay.clear();
  $('logoutWipe').checked = false;
  openSettings(false);
  renderUser();
  showLogin(wipe ? 'Logged out. Downloaded logs were deleted.' : 'Logged out. Your downloaded logs are still saved and will be there when you log in again.');
}

// ---------- backups -------------------------------------------------------

async function downloadBackup() {
  const { logs, meta, snapshots } = await exportData();
  const file = {
    app: 'torn-log-dashboard',
    version: 2,
    player: { id: session.id, name: session.name },
    exportedAt: new Date().toISOString(),
    meta,
    snapshots,
    logs,
  };
  const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `torn-logs-${session.name.replace(/[^\w-]/g, '')}-${session.id}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  setStatus(`Backup file saved with ${fmtInt(logs.length)} log entries and ${fmtInt(snapshots.length)} days of networth and battle stat history.`, 'Check your Downloads folder.');
}

async function restoreBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data?.app !== 'torn-log-dashboard' || !Array.isArray(data.logs)) throw new Error('This is not a Torn Log Dashboard backup file.');
    if (data.player?.id !== session.id) {
      throw new Error(`This backup belongs to ${data.player?.name || 'another player'} [${data.player?.id ?? '?'}], not ${session.name} [${session.id}]. Nothing was imported.`);
    }
    const added = await importData({ logs: data.logs, meta: data.meta, snapshots: data.snapshots });
    state.logs = []; state.ids.clear(); state.hay.clear();
    addEntries(await allLogs());
    renderAll();
    if (tabModules[activeTab]) await renderTab(activeTab);
    await refreshStatus();
    $('statusMain').textContent = `Restored ${fmtInt(added)} new entries from the backup (${fmtInt(data.logs.length - added)} were already saved). ${$('statusMain').textContent}`;
  } catch (err) {
    setStatus(err?.message || 'Could not read that backup file.', '', true);
  }
}

// ---------- sync ----------------------------------------------------------

async function doSync() {
  const key = getKey();
  if (!key) { showLogin(); return; }
  state.syncing = true;
  state.controller = new AbortController();
  setBusy(true);
  let current = 'Starting…';
  try {
    // Make sure the key still belongs to this account before saving anything.
    setStatus('Checking your account…');
    const profile = await fetchProfile(key, state.controller.signal);
    if (profile.id !== session.id) {
      throw new Error(`This key now belongs to ${profile.name} [${profile.id}], not ${session.name} [${session.id}]. Log out and log in again with the right key.`);
    }
    saveSession({ ...session, name: profile.name, level: profile.level });
    renderUser();

    const result = await runSync({
      key,
      signal: state.controller.signal,
      onAdded: fresh => { addEntries(fresh); scheduleRender(); },
      onStatus: s => { current = s; setStatus(s, 'Under 50 requests a minute. You can press Stop at any time and resume later.'); },
      onWait: ms => { if (ms > 2500) setStatus(current, `Waiting ${Math.ceil(ms / 1000)}s so the app stays under the request limit…`); },
    });
    state.syncing = false;
    await refreshStatus();
    const reqs = result.pages + 1;
    $('statusDetail').textContent = `This run: ${fmtInt(result.added)} new entries from ${reqs} requests. ${$('statusDetail').textContent}`;
  } catch (err) {
    state.syncing = false;
    if (err?.name === 'AbortError') {
      await refreshStatus();
      $('statusMain').textContent = `Stopped. ${$('statusMain').textContent}`;
    } else {
      setStatus(err?.message || String(err), 'Nothing was lost; entries downloaded so far are saved. Fix the problem, then press Refresh.', true);
    }
  } finally {
    state.syncing = false;
    state.controller = null;
    setBusy(false);
    clearTimeout(renderTimer); renderTimer = null;
    if (session) { renderAll(); renderStorageInfo(); }
  }
}

// ---------- events --------------------------------------------------------

function openSettings(open) {
  $('settings').hidden = !open;
  $('settingsBtn').setAttribute('aria-expanded', String(open));
  if (open) renderStorageInfo();
}

function wire() {
  $('loginForm').addEventListener('submit', login);
  $('showKeyBtn').addEventListener('click', () => {
    const i = $('keyInput');
    i.type = i.type === 'password' ? 'text' : 'password';
    $('showKeyBtn').textContent = i.type === 'password' ? 'Show' : 'Hide';
  });
  $('logoutBtn').addEventListener('click', logout);
  $('syncBtn').addEventListener('click', onRefresh);
  document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
  window.addEventListener('hashchange', () => { if (session && tabFromHash() !== activeTab) showTab(tabFromHash(), false); });
  onRequestProgress(showRequestProgress);
  networthTab.wire(runTask);
  battleTab.wire();
  $('stopBtn').addEventListener('click', () => state.controller?.abort());
  $('settingsBtn').addEventListener('click', () => openSettings($('settings').hidden));
  $('exportBtn').addEventListener('click', downloadBackup);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', e => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) restoreBackup(f);
  });
  $('clearBtn').addEventListener('click', async () => {
    if (state.syncing) return;
    if (!confirm('Delete all downloaded log entries for this account from this browser? You would need to download the full history again (or restore a backup file). Networth and battle stat history and your training plan are kept.')) return;
    await clearLogs();
    state.logs = []; state.ids.clear(); state.hay.clear();
    renderAll(); refreshStatus(); renderStorageInfo();
  });

  document.querySelectorAll('.filters button').forEach(b => b.addEventListener('click', () => {
    state.range = b.dataset.range;
    state.page = 0;
    document.querySelectorAll('.filters button').forEach(x => x.classList.toggle('on', x === b));
    renderAll();
  }));

  $('cats').addEventListener('click', e => {
    const row = e.target.closest('[data-cat]');
    if (!row) return;
    state.cat = state.cat === row.dataset.cat ? '' : row.dataset.cat;
    state.title = ''; state.page = 0;
    renderAll();
    if (state.cat) $('rows').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('types').addEventListener('click', e => {
    const row = e.target.closest('[data-title]');
    if (!row) return;
    state.title = row.dataset.title; state.cat = ''; state.page = 0;
    renderAll();
    $('rows').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  let searchTimer;
  $('search').addEventListener('input', e => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.search = e.target.value; state.page = 0; renderTable(inRange()); }, 200);
  });
  $('catFilter').addEventListener('change', e => { state.cat = e.target.value; state.title = ''; state.page = 0; renderAll(); });
  $('clearFilters').addEventListener('click', () => {
    state.cat = ''; state.title = ''; state.search = ''; state.page = 0; $('search').value = '';
    renderAll();
  });
  $('prevPage').addEventListener('click', () => { state.page--; renderTable(inRange()); });
  $('nextPage').addEventListener('click', () => { state.page++; renderTable(inRange()); });

  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => {
    if (!session) return;
    if (activeTab === 'logs') renderActivity(inRange());
    else renderTab(activeTab);
  }, 150); });
  window.addEventListener('scroll', hideTip, { passive: true });
  // Logged in or out in another tab: follow it.
  window.addEventListener('storage', e => { if (e.key === SESSION_KEY) location.reload(); });

  // Keep a closing tab from leaving a half-written page: abort cleanly.
  window.addEventListener('pagehide', () => state.controller?.abort());
}

async function init() {
  wire();
  updateMeter();
  setInterval(updateMeter, 500);
  session = loadSession();
  if (session) await enterApp();
  else showLogin();
}

init().catch(err => {
  if (session) setStatus(`Could not start: ${err?.message || err}`, '', true);
  else showLogin(`Could not start: ${err?.message || err}`, true);
});
