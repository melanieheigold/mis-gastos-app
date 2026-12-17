// mis-gastos iPhone app. Reads the engine's JSON API and renders four screens
// (Inicio, Movimientos, Presupuesto, Recurrentes) like design/mockup/Main.dc.html.
// No framework, no build step: this file is what the phone runs.

import { API_URL, FIREBASE, FIRESTORE_BASE } from './config.js?v=34';

// Shown at the bottom of Inicio so we can tell which version a phone is running.
const VERSION = '2026-12-17 · v34';

const TOKEN_KEY = 'mg-token';
const SPACE_KEY = 'mg-space'; // where this person's fast copy lives in Firebase; learned from the engine, or their whole access code (family)
const CACHE_KEY = 'mg-cache-v1:'; // + cycle → last good response, for offline
const TABS = ['inicio', 'movimientos', 'presupuesto', 'viajes', 'recurrentes'];
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

const state = { open: new Set(), tab: 'inicio', cycle: null, current: null, data: null, error: null, loading: false, offline: false, edit: null, saving: false, toast: '', pending: 0, filter: '', catFilter: null, picking: false, form: null, query: '', prev: null, syncing: false, trip: null, tripEdit: null, billEdit: null, restockEdit: null, scope: 'personal' };
const $screen = document.getElementById('screen');

// ---------- storage (Safari private mode can throw) ----------

function load(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function save(key, value) {
  try { localStorage.setItem(key, value); } catch { /* keep working without storage */ }
}

// ---------- formatting ----------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function crc(minor, { decimals = false } = {}) {
  const abs = Math.abs(minor) / 100;
  const s = abs.toLocaleString('en-US', { minimumFractionDigits: decimals && abs % 1 ? 2 : 0, maximumFractionDigits: decimals ? 2 : 0 });
  return `${minor < 0 ? '−' : ''}₡${s}`;
}
function usd(minor) {
  return `${minor < 0 ? '−' : ''}$${(Math.abs(minor) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const money = (e) => (e.currency === 'CRC' ? crc(e.minor, { decimals: true }) : usd(e.minor));
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const monthName = (cycle) => MESES[Number(cycle.slice(5, 7)) - 1];
const shortDate = (d) => `${Number(d.slice(8, 10))} ${MESES[Number(d.slice(5, 7)) - 1].slice(0, 3)}`;

function dayLabel(d) {
  const date = new Date(`${d}T12:00:00`);
  return `${DIAS[date.getDay()]} ${shortDate(d)}`;
}

// Names as Melanie says them, for merchants BAC spells like a bank.
const ALIASES = [
  [/^CTRO\.?\s*PROCES\.?\s*MARCHAMOS/i, 'Marchamo'],
  [/^APPLE\.COM/i, 'Apple'],
  [/^CLARO\b/i, 'Claro'],
  [/^MI VIAJE\b/i, 'Mi Viaje'],
  [/^DISNEY\s*PLUS/i, 'Disney+'],
  [/^NETFLIX/i, 'Netflix'],
  [/^PLAYSTATION/i, 'PlayStation'],
  [/^AMAZON PRIME/i, 'Amazon Prime'],
  [/^SEGURO PRF/i, 'Seguro de la tarjeta'],
  [/^RED PUNTOS/i, 'Canje de puntos'],
  [/^INTERESES/i, 'Intereses'],
  [/^UE \*COSTA RICA/i, 'Uber Eats (dólares)'],
];

/** `DLC* UBER EATS` → `Uber Eats`; `IVA -NETFLIX.COM` → `IVA Netflix`. */
function prettyName(s) {
  let t = s.replace(/^(DLC|UBR|ONVO|TST|SQ)\s*\*\s*/i, '');
  const iva = /^IVA\s*-\s*/i.test(t);
  t = t.replace(/^IVA\s*-\s*/i, '').replace(/\s+CUOTA\s*:?\s*\d+\s*\/\s*\d+/i, '').replace(/\s+/g, ' ').trim();
  const alias = ALIASES.find(([re]) => re.test(t));
  const name = alias ? alias[1] : t.toLowerCase().replace(/(^|[\s/.(-])([a-záéíóúñ])/g, (m, p, c) => p + c.toUpperCase());
  return iva ? `IVA ${name}` : name;
}
function cardName(card) {
  if (!card) return '';
  const [brand, last] = card.split(' ');
  return `${brand === 'MASTER' ? 'MasterCard' : brand === 'VISA' ? 'Visa' : cap(brand.toLowerCase())} ··${last}`;
}
function subLabel(e) {
  if (e.kind === 'income') return 'Ingreso';
  if (e.kind === 'card-payment') return 'Pago a la tarjeta';
  if (e.kind === 'other-card') return 'Tarjeta adicional · no cuenta';
  if (!e.category) return 'Sin categoría';
  if (e.category === 'SUPER' && e.sub === 'Super Base') return 'Súper';
  return e.sub || cap(e.category.toLowerCase());
}
function cuota(description) {
  const m = /CUOTA\s*:?\s*(\d+)\s*\/\s*(\d+)/i.exec(description);
  return m ? [Number(m[1]), Number(m[2])] : null;
}
function addMonths(cycle, n) {
  const [y, m] = cycle.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
}
function ago(iso) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'ahora';
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  return h < 24 ? `hace ${h} h` : `hace ${Math.round(h / 24)} días`;
}

/** CRC-equivalent of an entry, using the cycle rate (null rate → USD counts as 0). */
function crcValue(e, rate) {
  return e.currency === 'CRC' ? e.minor : rate ? Math.round((e.minor * rate) / 100) : 0;
}

// ---------- data ----------

// The day this person's card statement cuts (1–28, or 31 = last day of the month): their
// months run from the day after it to the next one. Learned from their engine; 15 until then.
const CUT_KEY = 'mg-cut';
const cutDay = () => Number(load(CUT_KEY)) || 15;
const cutLabel = (day) => (day >= 31 ? 'el último día del mes' : `el ${day}`);

function todayCycle() {
  const d = new Date();
  const y = d.getFullYear(), m = d.getMonth() + 1;
  return d.getDate() > cutDay() ? addMonths(`${y}-${String(m).padStart(2, '0')}`, 1) : `${y}-${String(m).padStart(2, '0')}`;
}

/**
 * The engine pushes each cycle's finished result to Firestore; reading it takes a fraction
 * of a second. Returns null when there is no usable copy (not set up, old cycle, offline),
 * and the caller falls back to asking the engine itself, which is slow but always right.
 */
async function fetchSnapshot(cycle) {
  const space = load(SPACE_KEY);
  if (!FIREBASE.projectId || !space) return null;
  const url = `${FIRESTORE_BASE}/projects/${FIREBASE.projectId}/databases/(default)/documents/spaces/${space}/cycles/${cycle}`;
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    const doc = await res.json();
    const data = JSON.parse(doc.fields.json.stringValue);
    if (!data.ok || data.cycle !== cycle) { save(SPACE_KEY, ''); return null; } // blanked: the code was rotated
    return data;
  } catch {
    return null;
  }
}

/**
 * Two kinds of access. With a token (Melanie's own engine) the app can ask the engine
 * itself. Family members have only a space: their engine has no public address, so the
 * app reads Firebase and leaves its changes in the Firebase inbox (engine/src/inbox.ts).
 */
const signedIn = () => !!(load(TOKEN_KEY) || load(SPACE_KEY));
const familyMode = () => !load(TOKEN_KEY) && !!load(SPACE_KEY);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Leaves one command in the inbox and waits for the engine's answer (it looks once a minute). */
async function sendToInbox(payload) {
  const base = `${FIRESTORE_BASE}/projects/${FIREBASE.projectId}/databases/(default)/documents/spaces/${load(SPACE_KEY)}/inbox`;
  const made = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(payload) }, at: { stringValue: new Date().toISOString() } } }),
  });
  if (!made.ok) return { ok: false, error: made.status === 403 || made.status === 404 ? 'unauthorized' : `HTTP ${made.status}` };
  const { name } = await made.json();
  for (let waited = 0; waited < INBOX_WAIT_MS; waited += INBOX_POLL_MS) {
    await sleep(INBOX_POLL_MS);
    try {
      const res = await fetch(`${FIRESTORE_BASE}/${name}`, { cache: 'no-store' });
      const result = res.ok ? (await res.json()).fields.result : null;
      if (result) return JSON.parse(result.stringValue);
    } catch { /* keep waiting: the command is already safely in the inbox */ }
  }
  return { ok: true, later: true }; // it is in the inbox and will be applied; we just stopped watching
}
const INBOX_POLL_MS = 4000;
const INBOX_WAIT_MS = 100000;

/** Sends one change (a category, a budget, the salary…) and returns {ok, error?, later?}. */
async function sendCommand(payload) {
  if (familyMode()) return sendToInbox(payload);
  // text/plain keeps this a simple request (no CORS preflight, which Apps Script can't answer)
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: load(TOKEN_KEY), ...payload }),
  });
  return res.json();
}

async function fetchCycle(cycle) {
  const token = load(TOKEN_KEY);
  const url = `${API_URL}?token=${encodeURIComponent(token)}&cycle=${encodeURIComponent(cycle)}`;
  const res = await fetch(url, { cache: 'no-store', redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * The month before the one on screen, for "compared with last month". Loaded quietly
 * after the main month: from the phone's own copy first, then from Firebase. It is never
 * asked from the slow engine, and a month that is not there simply shows no comparison.
 */
async function loadPrevious(cycle) {
  const prev = addMonths(cycle, -1);
  if (state.prev && state.prev.cycle === prev && state.prev.fresh) return;
  const cached = load(CACHE_KEY + prev);
  if (cached && !(state.prev && state.prev.cycle === prev)) { state.prev = JSON.parse(cached); if (state.cycle === cycle) render(); }
  const data = await fetchSnapshot(prev);
  if (!data || !data.ok || state.cycle !== cycle) return;
  data.fresh = true;
  state.prev = data;
  save(CACHE_KEY + prev, JSON.stringify(data));
  render();
}

async function refresh() {
  if (!signedIn()) return render();
  const cycle = state.cycle;
  const cached = load(CACHE_KEY + cycle);
  if (cached && (!state.data || state.data.cycle !== cycle)) {
    state.data = JSON.parse(cached);
    state.offline = false;
  }
  state.loading = true;
  render();
  try {
    let data = await fetchSnapshot(cycle);
    if (!data && !load(TOKEN_KEY)) {
      // family: Firebase is the only source. No copy means the code stopped working
      // (space cleared by fetchSnapshot), no connection, or a month with nothing in it.
      if (!load(SPACE_KEY)) data = { ok: false, error: 'unauthorized' };
      else if (!navigator.onLine) throw new Error('offline');
      else data = { ok: false, error: 'nodata' };
    }
    if (!data) data = await fetchCycle(cycle);
    if (cycle !== state.cycle) return; // user moved on
    if (state.pending) return; // a correction is being saved: keep what the screen shows
    if (!data.ok) {
      state.error = data.error === 'unauthorized' ? 'unauthorized' : data.error;
    } else {
      if (data.space) save(SPACE_KEY, data.space);
      delete data.space;
      if (data.cutDay && data.cutDay !== cutDay()) {
        // the cut day changed (here or on another phone): "this month" may now be another one
        save(CUT_KEY, String(data.cutDay));
        const now = todayCycle();
        const wasCurrent = state.cycle === state.current;
        state.current = now;
        if (wasCurrent && now !== cycle) { state.cycle = now; state.loading = false; return refresh(); }
        if (state.cycle > now) { state.cycle = now; state.loading = false; return refresh(); }
      }
      state.data = data;
      state.error = null;
      state.offline = false;
      data.fetchedAt = new Date().toISOString();
      save(CACHE_KEY + cycle, JSON.stringify(data));
      loadPrevious(cycle);
    }
  } catch {
    state.offline = true;
  } finally {
    state.loading = false;
    render();
  }
}

// ---------- screens ----------

function header(title, eyebrow, withNav = true) {
  const next = state.cycle < state.current;
  const nav = withNav ? `
    <div class="cycle-nav">
      ${state.offline ? '' : `<button type="button" class="icon-btn ${state.syncing ? 'spinning' : ''}" data-act="sync-now" aria-label="${state.syncing ? 'Buscando compras nuevas' : 'Actualizar ahora'}" ${state.syncing ? 'disabled' : ''}><svg viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/></svg></button>`}
      <button type="button" class="icon-btn" data-act="prev" aria-label="Ciclo anterior"><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></button>
      <button type="button" class="icon-btn" data-act="next" aria-label="Ciclo siguiente" ${next ? '' : 'disabled'}><svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg></button>
    </div>` : '';
  return `<div class="head"><div class="head-text"><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}</h1></div>${nav}</div>`;
}

function statusPill(d) {
  if (d.matchesStatement) {
    return `<span class="pill ok"><svg viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></svg>Cuadra con el estado de cuenta</span>`;
  }
  return ''; // she no longer attaches statements, so no "Provisional" label
}

function syncLine(d) {
  const bits = [VERSION];
  if (state.offline) bits.push('Sin conexión: datos guardados');
  if (d.lastSync) bits.push(`Correos revisados ${ago(d.lastSync.runAt)}`);
  if (d.lastSync && d.lastSync.error) bits.push('⚠ el último intento falló');
  const button = state.offline ? '' : `<button type="button" class="refresh-btn" data-act="sync-now" ${state.syncing ? 'disabled' : ''}>${state.syncing ? 'Buscando compras nuevas…' : 'Actualizar ahora'}</button>`;
  return `${button}${bits.length ? `<div class="footer-note">${esc(bits.join(' · '))}</div>` : ''}`;
}

/** "Actualizar ahora": has the engine read the mailbox right now instead of at its next 15-minute check. */
async function syncNow() {
  if (state.syncing) return;
  state.syncing = true;
  render();
  const cycle = state.cycle;
  const before = state.data && state.data.cycle === cycle ? state.data.entries.length : null;
  showToast(familyMode() ? 'Buscando compras nuevas… puede tardar un minuto' : 'Buscando compras nuevas…', INBOX_WAIT_MS + 10000);
  let failure = '', later = false;
  try {
    const out = await sendCommand({ action: 'sync' });
    if (!out.ok) failure = out.error === 'unauthorized' ? 'el código de acceso ya no es válido' : out.error === 'unknown action' ? 'tu conexión todavía no lo permite' : out.error;
    later = !!out.later;
  } catch {
    failure = 'no hay conexión';
  }
  state.syncing = false;
  if (failure) { showToast(`No se pudo actualizar: ${failure}`, 5000); render(); return; }
  await refresh();
  const after = state.data && state.data.cycle === cycle ? state.data.entries.length : null;
  const added = before !== null && after !== null ? after - before : 0;
  showToast(later ? 'Sigue buscando. Volvé a mirar en un minuto.' : added > 0 ? `${added} ${added === 1 ? 'movimiento nuevo' : 'movimientos nuevos'}` : 'Al día: no hay compras nuevas', 4000);
}

/** A month without its own salary or rate uses the last one entered; say so. */
function carriedNote(s) {
  const notes = [];
  const from = s.incomeFrom || s.rateFrom;
  if (from) {
    const what = s.incomeFrom && s.rateFrom ? 'Mismo salario y tipo de cambio' : s.incomeFrom ? 'Mismo salario' : 'Mismo tipo de cambio';
    notes.push(`${what} que en ${esc(monthName(from))}. Cambialo solo si cambió.`);
  }
  // the rate nobody typed: fetched every day by the engine
  if (s.rateSource === 'auto' && s.rate) notes.push(`Tipo de cambio automático: ${rateText(s.rate)} del ${esc(shortDate(s.rateDate))} (${esc(s.rateName)}).`);
  return notes.map((n) => `<div class="note">${n}</div>`).join('');
}

const rateText = (minor) => `₡${(minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const dayNumber = (iso) => Math.round(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 86400000);
function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/** What is left to spend: te sobra, minus the monthly savings goal when there is one. */
const leftToSpend = (s) => (s.savings && s.toSpend !== null && s.toSpend !== undefined ? s.toSpend : s.teSobra);

/** Under "te sobra": the savings goal and whether this month reaches it. */
function goalBlock(d) {
  const s = d.summary;
  const g = s.savings;
  if (!g || s.teSobra === null) return '';
  const label = g.currency === 'USD' ? usd(g.minor).replace(/\.00$/, '') : crc(g.minor);
  if (g.crc === null) return `<div class="goal"><div class="small"><span>Meta de ahorro: ${label} al mes</span><span>falta el tipo de cambio</span></div></div>`;
  const short = g.crc - s.teSobra; // > 0: the month does not cover the goal
  const running = d.cycle === state.current;
  // no bar here: "already put aside" drew a full bar on day 1, which read as a month used up
  const status = short <= 0
    ? (running ? 'Ya está apartado' : 'Lo cumpliste')
    : (running ? `Te faltan ${crc(short)}` : `Te faltaron ${crc(short)}`);
  const explain = short <= 0
    ? (running ? `Ya está restado del número de arriba.` : '')
    : (running ? `Con lo que ya gastaste no alcanza para apartar los ${label} completos; por eso el número de arriba sale en negativo.` : '');
  return `
    <div class="goal">
      <div class="small"><span>Ahorro del mes: <b>${label}</b></span><span class="${short > 0 ? 'over-text' : 'good-text'}">${status}</span></div>
      ${explain ? `<div class="note">${esc(explain)}</div>` : ''}
    </div>`;
}

/** Money already spoken for before the month starts: fixed expenses and cuotas. */
const committed = (e) => e.source === 'fixed' || e.source === 'predicted' || e.category === 'Tasa 0';

/**
 * Only for the month we are in: what is left per day until the cut, and a thin bar of how
 * much of the month's free money is gone against how much of the month has passed. "Free"
 * leaves out fixed expenses and cuotas, which are known from day one and would make every
 * month look overspent on its first day.
 */
function paceBlock(d) {
  const s = d.summary;
  if (s.teSobra === null || d.cycle !== state.current) return '';
  const today = todayIso();
  if (today < d.range[0] || today > d.range[1]) return '';
  const total = dayNumber(d.range[1]) - dayNumber(d.range[0]) + 1;
  const left = dayNumber(d.range[1]) - dayNumber(today) + 1; // today counts
  const passed = total - left;
  const aside = setAside(d);
  // free money only: purchases inside a budget were set aside on day 1; going over one counts
  const variable = d.entries.filter((e) => e.kind === 'spend' && !committed(e) && !(aside && aside.claimed.has(e))).reduce((n, e) => n + crcValue(e, s.rate), 0) + (aside ? aside.over : 0);
  const leftNow = spendable(d); // the savings goal and the budgets are put aside first
  const free = leftNow + variable; // what there was for the month after fixed expenses, cuotas and savings
  const days = `${left === 1 ? 'Te queda 1 día' : `Te quedan ${left} días`}`;
  if (leftNow <= 0 || free <= 0) {
    return `<div class="pace"><div class="pace-line over-text"><b>${days}</b> y ya no queda plata de este mes.</div>
      <div class="bar pace-bar over"><i style="width:100%"></i><span class="pace-now" style="left:${Math.round((passed / total) * 100)}%"></span></div></div>`;
  }
  const used = Math.min(100, Math.round((variable / free) * 100));
  const time = Math.round((passed / total) * 100);
  const fast = used > time + 3;
  return `
    <div class="pace">
      <div class="pace-line"><b>${days}</b> · ${crc(Math.floor(leftNow / left / 100) * 100)} por día</div>
      <div class="bar pace-bar ${fast ? 'over' : 'good'}" role="img" aria-label="${esc(`Gastaste ${used}% de lo disponible y pasó ${time}% del mes`)}"><i style="width:${Math.max(2, used)}%"></i><span class="pace-now" style="left:${time}%"></span></div>
      <div class="small"><span>Gastaste ${used}%</span><span class="${fast ? 'over-text' : ''}">${fast ? 'Vas más rápido que el mes' : 'Vas bien'} · pasó ${time}%</span></div>
    </div>`;
}

/**
 * What the month before had already been charged, per category, by the same day of its
 * month when the month on screen is still running (so 5 days are compared with 5 days),
 * the whole month otherwise. Counted by date, the same way as "Ya cobrado", so a loan
 * that is only due on the 15th never makes the 1st look expensive. Null when that month
 * is not loaded.
 */
function previousTotals(d) {
  const p = state.prev;
  if (!p || p.cycle !== addMonths(d.cycle, -1) || !p.entries.some((e) => e.kind === 'spend')) return null;
  const today = todayIso();
  const running = d.cycle === state.current && today >= d.range[0] && today <= d.range[1];
  const upTo = running ? dayNumber(today) - dayNumber(d.range[0]) : Infinity;
  const totals = new Map();
  for (const e of p.entries) {
    if (e.kind !== 'spend') continue;
    if (dayNumber(e.date) - dayNumber(p.range[0]) > upTo) continue;
    totals.set(e.category || '', (totals.get(e.category || '') || 0) + crcValue(e, p.summary.rate));
  }
  return { totals, running, days: running ? upTo + 1 : null, name: monthName(p.cycle) };
}

/** `↑ ₡42,000` in orange (more than last month) or `↓ ₡12,000` in green; nothing under ₡1,000 (or `min`). */
function deltaTag(now, before, min = 100000) {
  const diff = now - before;
  if (Math.abs(diff) < min) return '';
  return `<span class="delta ${diff > 0 ? 'up' : 'down'}">${diff > 0 ? '↑' : '↓'} ${crc(Math.abs(diff))}</span>`;
}

/** Days from the start of the month before a comparison with last month means something. */
const COMPARE_FROM_DAY = 5;

/**
 * "En qué se fue", in two parts so a big payment that is not due yet does not look like
 * money already spent:
 * - Ya cobrado: what has a date up to today, by category, with its subcategories shown
 *   right away (tap one to see its purchases).
 * - Por cobrar: fixed payments and cuotas dated later in the month. They already count in
 *   "Podés gastar" above, so they are listed one by one with the day they are due.
 * A month that is over has only the first part. The comparison with last month counts
 * the same way (by date) and shows only once enough of the month has passed.
 */
function whereItWent(d) {
  const rate = d.summary.rate;
  const today = todayIso();
  const running = d.cycle === state.current && today >= d.range[0] && today <= d.range[1];
  const spends = d.entries.filter((e) => e.kind === 'spend');
  const later = running ? spends.filter((e) => e.date > today).sort((a, b) => (a.date < b.date ? -1 : 1)) : [];
  const charged = running ? spends.filter((e) => e.date <= today) : spends;

  const groups = new Map();
  for (const e of charged) {
    const cat = e.category || '';
    const g = groups.get(cat) || { total: 0, subs: new Map() };
    const v = crcValue(e, rate);
    g.total += v;
    const sub = e.category ? e.sub || '' : '';
    g.subs.set(sub, (g.subs.get(sub) || 0) + v);
    groups.set(cat, g);
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].total - a[1].total);
  const chargedTotal = sorted.reduce((n, [, g]) => n + g.total, 0);
  const laterTotal = later.reduce((n, e) => n + crcValue(e, rate), 0);
  const total = chargedTotal + laterTotal;
  const before = previousTotals(d);
  const compare = before && (!before.running || before.days >= COMPARE_FROM_DAY) ? before : null;
  const beforeTotal = compare ? [...compare.totals.values()].reduce((n, v) => n + v, 0) : 0;

  const subName = (s) => (s ? SUB_LABELS[s] || s : 'Sin subcategoría');
  // A bar only means something against a budget: how much of it is used. Without one,
  // just the amount (a bar scaled to the biggest category was always full on day 1).
  const budgets = d.budgets || [];
  const budgetFor = (key) => budgets.find((b) => b.match === key && b.limit > 0);
  const budgetBar = (spent, b) => {
    const over = spent > b.limit;
    const pct = Math.min(100, Math.round((Math.max(0, spent) / b.limit) * 100));
    return `<span class="bar ${over ? 'over' : ''}" role="img" aria-label="${esc(`${pct}% del presupuesto`)}"><i style="width:${Math.max(2, pct)}%"></i></span>`;
  };
  const ofBudget = (spent, b) => (b ? ` <span class="note">de ${crc(b.limit)}</span>` : '');
  const catRows = sorted.map(([cat, g]) => {
    const label = cat ? catLabel(cat) : 'Sin categoría';
    const subs = [...g.subs.entries()].sort((a, b) => b[1] - a[1]);
    const showSubs = cat && !(subs.length === 1 && subs[0][0] === '');
    const prev = compare ? compare.totals.get(cat) || 0 : 0;
    const delta = compare ? deltaTag(g.total, prev, 500000) : '';
    const catBudget = cat ? budgetFor(cat) : null;
    return `
    <div class="item">
      <button type="button" class="cat-btn" data-act="set-filter" data-category="${esc(cat)}" aria-label="${esc(`Ver las compras de ${label}`)}">
        <span class="row"><span class="cat-name ${cat ? '' : 'over-text'}">${esc(label)}</span><b>${crc(g.total)}${ofBudget(g.total, catBudget)}</b></span>
        ${catBudget ? budgetBar(g.total, catBudget) : ''}
        ${delta ? `<span class="small delta-row"><span>${compare.running ? `Al mismo día de ${esc(compare.name)}` : `En ${esc(compare.name)}`}: ${crc(prev)}</span>${delta}</span>` : ''}
      </button>
      ${showSubs ? `<div class="subs">${subs.map(([s, v]) => {
        const b = budgetFor(`${cat}/${s}`);
        return `<button type="button" class="sub-btn sub-item" data-act="set-filter" data-category="${esc(cat)}" data-sub="${esc(s)}" aria-label="${esc(`Ver las compras de ${subName(s)}`)}"><span class="row sub-row"><span>${esc(subName(s))}</span><span>${crc(v)}${ofBudget(v, b)} ›</span></span>${b ? budgetBar(v, b) : ''}</button>`;
      }).join('')}</div>` : ''}
    </div>`;
  }).join('');

  const laterRows = later.map((e) => {
    const where = e.category ? catLabel(e.category) : 'Sin categoría';
    return `
    <div class="item later-item">
      <span class="row"><span class="later-name">${esc(prettyName(e.description || e.sub || where))}</span><b>${crc(crcValue(e, rate))}</b></span>
      <span class="small"><span>${esc(where)} · vence el ${esc(shortDate(e.date))}</span><span>${e.currency === 'USD' ? esc(usd(e.minor)) : ''}</span></span>
    </div>`;
  }).join('');

  const compareLine = compare
    ? `<div class="compare-note">${compare.running ? `Al mismo día de ${esc(compare.name)} te habían cobrado` : `En ${esc(compare.name)} gastaste`} ${crc(beforeTotal)} ${deltaTag(chargedTotal, beforeTotal)}</div>`
    : '';
  const empty = '<div class="item note">Todavía no hay gastos en este ciclo.</div>';

  if (!running || !later.length) {
    return `
    <section class="section">
      <div class="section-head"><h2>En qué se fue</h2><span class="note">${crc(total)}</span></div>
      ${running ? '<div class="compare-note">Lo que ya te cobraron en este ciclo.</div>' : ''}
      ${compareLine}
      <div class="card">${catRows || empty}</div>
    </section>`;
  }
  return `
    <section class="section">
      <div class="section-head"><h2>En qué se fue</h2><span class="note">${crc(total)}</span></div>
      <div class="compare-note">${crc(chargedTotal)} ya cobrado y ${crc(laterTotal)} por cobrar este ciclo.</div>
      <div class="group-label split-head"><b>Ya cobrado</b><span>${crc(chargedTotal)}</span></div>
      ${compareLine}
      <div class="card">${catRows || '<div class="item note">Todavía no te han cobrado nada en este ciclo.</div>'}</div>
      <div class="group-label split-head"><b>Por cobrar</b><span>${crc(laterTotal)}</span></div>
      <div class="compare-note">Pagos fijos y cuotas que vencen más adelante. Ya cuentan en lo de arriba.</div>
      <div class="card">${laterRows}</div>
    </section>`;
}

function inicio(d) {
  const aside = setAside(d);
  if (aside) return planInicio(d, aside);
  const s = d.summary;
  const rate = s.rate;
  let hero;
  if (s.teSobra === null) {
    const falta = s.missing.map((m) => (m === 'income' ? 'el salario' : 'el tipo de cambio')).join(' y ');
    hero = `<div class="hero missing">Falta ${esc(falta)} de ${esc(monthName(d.cycle))}.</div>
      <button type="button" class="btn" data-act="edit-cycle" style="margin-top:12px;width:100%">Agregar</button>`;
  } else {
    hero = `<div class="hero ${spendable(d) < 0 ? 'neg' : ''}">${crc(spendable(d))}</div>`;
  }
  const hasGoal = !!s.savings && s.toSpend !== null && s.toSpend !== undefined && s.teSobra !== null;
  const rows = [];
  if (s.income !== null) rows.push(`<div class="row"><span>Salario</span><b>${crc(s.income)}</b></div>`);
  if (s.extraIncome) rows.push(`<div class="row"><span>Otros ingresos</span><b>+${crc(s.extraIncome)}</b></div>`);
  rows.push(`<div class="row"><span>Colones</span><b>${crc(-s.spend.CRC)}</b></div>`);
  if (s.spend.USD) {
    rows.push(`<div class="row"><span>Dólares <span class="note">${usd(s.spend.USD)}${rate ? ` × ${(rate / 100).toLocaleString('en-US')}` : ''}</span></span><b>${s.usdInCrc === null ? '—' : crc(-s.usdInCrc)}</b></div>`);
  }
  if (hasGoal) rows.push(`<div class="row"><span>Ahorro apartado${s.savings.currency === 'USD' ? ` <span class="note">${usd(s.savings.minor)}</span>` : ''}</span><b>${crc(-s.savings.crc)}</b></div>`);
  const heroLabel = hasGoal ? 'Te sobra, después de tu ahorro' : 'Te sobra este mes';

  return `
    ${header(cap(monthName(d.cycle)), `Ciclo ${shortDate(d.range[0])} – ${shortDate(d.range[1])}`)}
    <section class="card pad" aria-label="Te sobra">
      <div><div class="hero-label">${heroLabel}</div>${hero}</div>
      ${paceBlock(d)}
      ${goalBlock(d)}
      ${statusPill(d)}
      <div class="sep"></div>
      <div style="display:flex;flex-direction:column;gap:12px">${rows.join('')}</div>
      <div class="note">Incluye gastos fijos y cuotas. No incluye SINPE ni efectivo.</div>
      ${carriedNote(s)}
      ${editLinks(d)}
    </section>
    ${cutCard(d)}
    ${reviewCard(d)}
    ${tripCard(d)}
    ${restockCard()}
    ${whereItWent(d)}
    ${homeScreenHelp()}
    ${syncLine(d)}`;
}

function editLinks(d) {
  const s = d.summary;
  return `
      ${s.teSobra === null ? '' : '<button type="button" class="link-btn" data-act="edit-cycle">Cambiar salario o tipo de cambio</button>'}
      ${s.teSobra === null || s.savings === undefined ? '' : `<button type="button" class="link-btn" data-act="edit-savings">${s.savings ? 'Cambiar meta de ahorro' : 'Poner una meta de ahorro'}</button>`}
      ${familyMode() && d.cutDayChosen ? `<button type="button" class="link-btn" data-act="edit-cut">Cambiar día de corte (ahora ${esc(cutLabel(d.cutDay))}: del ${esc(shortDate(d.range[0]))} al ${esc(shortDate(d.range[1]))})</button>` : ''}`;
}

/**
 * Inicio for the running month once there are budgets. Every colón of the salary should
 * have a job: savings, a budget (hers or the house's) or a fixed payment. So the top shows
 * how much of her budgets she has spent, not a free "podés gastar"; then each budget; then the
 * purchases that fell in no budget, so she can give them one; then the plan itself, from
 * the salary down to what has no budget yet ("Sin asignar").
 */
function planInicio(d, aside) {
  const s = d.summary;
  const left = aside.total;
  const planned = aside.lines.reduce((n, l) => n + l.limit, 0);
  const spent = aside.lines.reduce((n, l) => n + l.spent, 0);
  const pct = planned > 0 ? Math.round((spent / planned) * 100) : 0;
  const overNames = aside.lines.filter((l) => l.spent > l.limit).map((l) => l.name);
  const today = todayIso();
  const daysLeft = today >= d.range[0] && today <= d.range[1] ? dayNumber(d.range[1]) - dayNumber(today) + 1 : null;
  const status = [];
  if (overNames.length) status.push(`<div class="plan-status over-text">Te pasaste en ${esc(listNames(overNames))} por ${crc(aside.over)}.</div>`);
  if (aside.otherLoose) status.push(`<div class="plan-status over-text">${crc(aside.otherLoose)} en compras sin presupuesto. Abajo podés darles uno.</div>`);
  if (!status.length) status.push('<div class="plan-status good-text">Todo lo que gastaste entra en un presupuesto.</div>');

  return `
    ${header(cap(monthName(d.cycle)), `Ciclo ${shortDate(d.range[0])} – ${shortDate(d.range[1])}`)}
    <section class="card pad" aria-label="Tus presupuestos">
      <div><div class="hero-label">Llevás gastado de tus presupuestos</div><div class="hero">${crc(spent)}</div></div>
      <div class="small"><span>de ${crc(planned)} · ${pct}%</span><span>${daysLeft === null ? '' : daysLeft === 1 ? 'queda 1 día' : `quedan ${daysLeft} días`}</span></div>
      <span class="bar thick ${aside.over ? 'over' : ''}" role="img" aria-label="${esc(`${pct}% de tus presupuestos`)}"><i style="width:${Math.max(2, Math.min(100, pct))}%"></i></span>
      <div class="row"><span>Te queda adentro de tus presupuestos</span><b>${crc(left)}</b></div>
      ${status.join('')}
      ${statusPill(d)}
    </section>
    ${budgetsCard(aside)}
    ${looseCard(d, aside)}
    ${planCard(d, aside)}
    ${cutCard(d)}
    ${reviewCard(d)}
    ${tripCard(d)}
    ${restockCard()}
    ${whereItWent(d)}
    ${homeScreenHelp()}
    ${syncLine(d)}`;
}

/** Purchases of the month that fell in no budget (fixed payments and cuotas aside), by category. */
function looseCard(d, aside) {
  if (!aside.loose.length) return '';
  const groups = new Map();
  for (const e of aside.loose) {
    const g = groups.get(e.category || '') || { total: 0, n: 0 };
    g.total += crcValue(e, d.summary.rate); g.n += 1;
    groups.set(e.category || '', g);
  }
  const rows = [...groups.entries()].sort((a, b) => b[1].total - a[1].total).map(([cat, g]) => {
    const label = cat ? catLabel(cat) : 'Sin categoría';
    return `
      <div class="item">
        <span class="row"><span class="${cat ? '' : 'over-text'}">${esc(label)}</span><b>${crc(g.total)}</b></span>
        <span class="small"><span>${g.n === 1 ? '1 compra' : `${g.n} compras`}</span></span>
        <span class="loose-actions">
          <button type="button" class="link-btn" data-act="set-filter" data-category="${esc(cat)}">${cat ? 'Ver compras' : 'Ponerles categoría'}</button>
          ${cat ? `<button type="button" class="link-btn" data-act="new-budget" data-category="${esc(cat)}">Crear presupuesto</button>` : ''}
        </span>
      </div>`;
  }).join('');
  return `
    <section class="section">
      <div class="section-head"><h2>Sin presupuesto</h2><span class="note over-text">${crc(aside.otherLoose)}</span></div>
      <div class="compare-note">Compras que no entran en ningún presupuesto. Creale uno a la categoría o cambiales la categoría.</div>
      <div class="card">${rows}</div>
    </section>`;
}

/** The month's plan: the salary, and where every colón of it goes. */
function planCard(d, aside) {
  const s = d.summary;
  const rate = s.rate;
  const { casa, personal } = aside;
  const hasGoal = !!s.savings && s.toSpend !== null && s.toSpend !== undefined && s.teSobra !== null;
  const line = (label, minor, { act = '', value = '', cls = '' } = {}) => (act
    ? `<button type="button" class="row link-row" data-act="${act}" data-value="${value}"><span>${label} ›</span><b>${crc(minor)}</b></button>`
    : `<div class="row${cls ? ` ${cls}` : ''}"><span>${label}</span><b>${crc(minor)}</b></div>`);
  const rows = [];
  if (s.income !== null) rows.push(line('Salario', s.income));
  if (s.extraIncome) rows.push(line('Otros ingresos', s.extraIncome));
  if (hasGoal) rows.push(line(`Ahorro${s.savings.currency === 'USD' ? ` <span class="note">${usd(s.savings.minor)}</span>` : ''}`, -s.savings.crc));
  if (casa) rows.push(line('Casa 2027', -casa.budget, { act: 'open-budgets', value: 'casa' }));
  if (aside.partner && aside.partner.topUp) rows.push(line(esc(aside.partner.label), -aside.partner.topUp, { act: 'open-budgets', value: 'casa' }));
  if (personal) rows.push(line('Tus presupuestos', -personal.budget, { act: 'open-budgets', value: 'personal' }));
  if (aside.fixedLoose) rows.push(line('Pagos fijos y cuotas', -aside.fixedLoose));
  if (aside.over) rows.push(`<div class="row"><span class="over-text">Lo que te pasaste de un presupuesto</span><b class="over-text">${crc(-aside.over)}</b></div>`);
  if (aside.otherLoose) rows.push(`<div class="row"><span class="over-text">Compras sin presupuesto</span><b class="over-text">${crc(-aside.otherLoose)}</b></div>`);
  const free = spendable(d); // salary minus savings, every budget in full, fixed payments and what went outside the plan
  const outside = aside.over + aside.otherLoose;
  rows.push('<div class="sep"></div>');
  rows.push(`<div class="row total-row"><span>Sin asignar</span><b class="${free < 0 ? 'over-text' : ''}">${crc(free)}</b></div>`);
  const meaning = free < 0
    ? (free + outside >= 0
      ? `Tu plan cuadraba, pero lo que se salió de él suma ${crc(-free)} más de lo que entra este mes. Eso sale de tu ahorro si no bajás otro presupuesto.`
      : `Tu plan pide ${crc(-free)} más de lo que entra este mes. Bajá algún presupuesto o el ahorro para que cuadre.`)
    : free === 0 ? 'Cada colón de tu salario tiene un trabajo.'
    : 'Esta plata todavía no tiene presupuesto. Podés sumarla a uno o a tu ahorro.';
  const noCat = [...(personal ? personal.noCategory : []), ...(casa ? casa.noCategory : [])];
  return `
    <section class="section">
      <div class="section-head"><h2>Tu plan del mes</h2></div>
      <div class="card pad" aria-label="Tu plan del mes">
        <div style="display:flex;flex-direction:column;gap:12px">${rows.join('')}</div>
        <div class="note">${esc(meaning)}</div>
        <div class="note">Los presupuestos cuentan completos desde el día 1. Los pagos fijos y cuotas cuentan solos, sin presupuesto.${s.spend.USD && rate ? ` Dólares a ₡${(rate / 100).toLocaleString('en-US')}.` : ''} No incluye SINPE ni efectivo.</div>
        ${noCat.length ? `<div class="note">${esc(listNames(noCat))} no ${noCat.length === 1 ? 'tiene' : 'tienen'} categoría. Si lo pagás con la tarjeta, ponele una en Presupuesto para que no cuente dos veces.</div>` : ''}
        ${aside.overlaps.length ? `<div class="note">${esc(listNames(aside.overlaps))} ${aside.overlaps.length === 1 ? 'comparte' : 'comparten'} categoría con otro presupuesto: cada compra cuenta en uno solo, el que la nombra más exacto (si empatan, la casa).</div>` : ''}
        ${carriedNote(s)}
        ${editLinks(d)}
      </div>
    </section>`;
}

/** Under a budget: what of its category counted in another budget, so it never reads ₡0 with no reason. */
const movedNote = (l) => (l.movedTo || []).map((m) => `<span class="small"><span>${crc(m.crc)} contó en ${esc(m.name)}${m.kind !== l.kind ? (m.kind === 'casa' ? ' (Casa)' : ' (tuyos)') : ''}</span></span>`).join('');

/** On Inicio: every budget of the month, what went into it and whether she stayed inside. */
function budgetsCard(aside) {
  if (!aside || !aside.lines.length) return '';
  const row = (l) => {
    const over = l.spent > l.limit;
    const pct = l.limit > 0 ? Math.min(100, Math.round((l.spent / l.limit) * 100)) : 100;
    const status = over ? `Te pasaste ${crc(l.spent - l.limit)}` : `Quedan ${crc(l.limit - l.spent)}`;
    return `
      <span class="item">
        <span class="row"><span>${esc(l.name)}</span><span class="note ${over ? 'over-text' : 'good-text'}" style="font-weight:600">${esc(status)}</span></span>
        <span class="bar ${over ? 'over' : ''}"><i style="width:${Math.max(2, pct)}%"></i></span>
        <span class="small"><span>${crc(l.spent)} gastado</span><span>de ${crc(l.limit)}</span></span>
        ${movedNote(l)}
      </span>`;
  };
  const group = (kind, title) => {
    const lines = aside.lines.filter((l) => l.kind === kind);
    if (!lines.length) return '';
    const overN = lines.filter((l) => l.spent > l.limit).length;
    return `
      <div class="group-label split-head"><b>${title}</b><span class="${overN ? 'over-text' : ''}">${overN ? `${overN} pasado${overN === 1 ? '' : 's'}` : 'todo adentro'}</span></div>
      <button type="button" class="card plain-card" data-act="open-budgets" data-value="${kind}" aria-label="${esc(`${title}: ver en Presupuesto`)}">${lines.map(row).join('')}</button>`;
  };
  return `
    <section class="section">
      <div class="section-head"><h2>Presupuestos del mes</h2></div>
      ${group('personal', 'Tuyos')}
      ${group('casa', 'Casa 2027')}
    </section>`;
}

// An iPhone keeps the home-screen app apart from Safari, so the app added there starts
// without the code and asks for it. In Safari, offer to copy it: one tap here, paste there.
const standalone = () => window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
function homeScreenHelp() {
  if (standalone()) return '';
  return `
    <section class="card pad">
      <div class="note" style="font-size:15px;line-height:21px"><b>Para tenerla como app:</b> tocá Compartir y "Agregar a pantalla de inicio". La primera vez la app te pide un código: copialo aquí y pegalo ahí.</div>
      <button type="button" class="btn" data-act="copy-code" style="margin-top:12px;width:100%">Copiar mi código</button>
    </section>`;
}

async function copyCode() {
  const code = load(TOKEN_KEY) || load(SPACE_KEY) || '';
  try {
    await navigator.clipboard.writeText(code);
    showToast('Código copiado. Abrí la app de la pantalla de inicio y pegalo.', 5000);
  } catch {
    // no clipboard access: show it so it can be copied by hand
    window.prompt('Copiá este código y pegalo en la app:', code);
  }
}

/** Shops with spend but no category, biggest first: the short list worth fixing by hand. */
function uncategorizedShops(d) {
  const shops = new Map();
  for (const e of d.entries) {
    if (e.kind !== 'spend' || e.category || !e.shop) continue;
    const s = shops.get(e.shop) || { shop: e.shop, name: prettyName(e.description), n: 0, crc: 0, usd: 0, value: 0 };
    s.n += 1;
    s[e.currency === 'CRC' ? 'crc' : 'usd'] += e.minor;
    s.value += crcValue(e, d.summary.rate || 50000); // only for ordering when there is no rate yet
    shops.set(e.shop, s);
  }
  return [...shops.values()].sort((a, b) => b.value - a.value);
}

/** Family: until the person says when their card cuts, months run 16th–15th like Melanie's. */
function cutCard(d) {
  if (!familyMode() || d.cutDayChosen !== false) return '';
  return `
    <button type="button" class="card review" data-act="edit-cut">
      <span class="review-text"><b>¿Qué día corta tu tarjeta?</b>
      <span class="note">Así tus meses calzan con tu estado de cuenta. Tocá para elegirlo.</span></span>
      <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
    </button>`;
}

function reviewCard(d) {
  const shops = uncategorizedShops(d);
  if (!shops.length) return '';
  const total = shops.reduce((n, s) => n + s.value, 0);
  return `
    <button type="button" class="card review" data-act="review">
      <span class="review-text"><b>${shops.length} ${shops.length === 1 ? 'comercio' : 'comercios'} sin categoría</b>
      <span class="note">${crc(total)} de este mes. Tocá para ponerles una.</span></span>
      <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>
    </button>`;
}

function sinCategoria(d) {
  const shops = uncategorizedShops(d);
  const rows = shops.map((s) => {
    const amount = [s.crc ? crc(s.crc) : '', s.usd ? usd(s.usd) : ''].filter(Boolean).join(' + ');
    return `<button type="button" class="item mov tappable" data-act="edit" data-shop="${esc(s.shop)}" data-name="${esc(s.name)}" data-category="" data-sub="" aria-label="${esc(`${s.name}. Elegir categoría`)}">
          <div class="avatar" aria-hidden="true">${esc(s.name.charAt(0) || '·')}</div>
          <div class="mov-text"><span class="mov-name">${esc(s.name)}</span><span class="mov-meta">${s.n} ${s.n === 1 ? 'compra' : 'compras'}</span></div>
          <span class="mov-amt">${esc(amount)}</span></button>`;
  }).join('');
  return `
    ${header('Sin categoría', shops.length ? `${cap(monthName(d.cycle))} · ${shops.length} ${shops.length === 1 ? 'comercio' : 'comercios'}` : cap(monthName(d.cycle)))}
    ${shops.length
      ? `<div class="footer-note">Empezá por arriba: son los que más pesan. Cada uno se recuerda para siempre.</div><div class="card">${rows}</div>`
      : '<div class="card"><div class="item note">Listo: todas las compras de este mes tienen categoría.</div></div>'}
    <button type="button" class="btn quiet" data-act="clear-filter">Ver todos los movimientos</button>
    ${syncLine(d)}`;
}

const matchesFilter = (e, f) => e.kind === 'spend' && e.category === f.category && (!f.sub || e.sub === f.sub);
const filterLabel = (f) => (f.sub ? SUB_LABELS[f.sub] || f.sub : `Todo ${catLabel(f.category)}`);

/** The bar above Movimientos: a button to pick a category, or the active filter with its total. */
function filterBar(d, shown) {
  const f = state.catFilter;
  if (!f) return '<button type="button" class="filter-btn" data-act="open-filter"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4"/></svg>Filtrar por categoría</button>';
  const sum = (cur) => shown.filter((e) => e.currency === cur).reduce((n, e) => n + e.minor, 0);
  const total = [sum('CRC') ? crc(sum('CRC')) : '', sum('USD') ? usd(sum('USD')) : ''].filter(Boolean).join(' + ') || '₡0';
  return `
    <div class="card filter-card">
      <div class="filter-text"><b>${esc(filterLabel(f))}</b><span class="note">${shown.length} ${shown.length === 1 ? 'compra' : 'compras'} · ${esc(total)}</span></div>
      <button type="button" class="link-btn" data-act="clear-filter">Quitar filtro</button>
    </div>`;
}

/** Sheet listing only the categories that have spend this month. */
function filterSheetHtml() {
  const d = state.data;
  const present = new Map();
  let uncategorized = false;
  for (const e of d.entries) {
    if (e.kind !== 'spend') continue;
    if (!e.category) { uncategorized = true; continue; }
    if (!present.has(e.category)) present.set(e.category, new Set());
    present.get(e.category).add(e.sub);
  }
  const f = state.catFilter;
  const pill = (cat, sub, label) => {
    const on = !!f && f.category === cat && (f.sub || '') === sub;
    return `<button type="button" class="pick ${on ? 'current' : ''}" data-act="set-filter" data-category="${esc(cat)}" data-sub="${esc(sub)}" aria-pressed="${on}">${esc(label)}</button>`;
  };
  const groups = [...present.entries()].sort((a, b) => catLabel(a[0]).localeCompare(catLabel(b[0]))).map(([cat, subs]) => `
    <div class="pick-group">
      <div class="pick-label">${esc(catLabel(cat))}</div>
      <div class="pick-row">${subs.size > 1 ? pill(cat, '', 'Todo') : ''}${[...subs].sort().map((s) => pill(cat, s, SUB_LABELS[s] || s)).join('')}</div>
    </div>`).join('');
  return `
    <div class="backdrop" data-act="close-filter"></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="filter-title">
      <div class="sheet-head">
        <div class="sheet-title">
          <h2 id="filter-title">Filtrar</h2>
          <p class="note">Categorías con compras en ${esc(monthName(state.cycle))}</p>
        </div>
        <button type="button" class="icon-btn" data-act="close-filter" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>
      <div class="sheet-body">
        ${uncategorized ? '<button type="button" class="add-row warn-row" data-act="set-filter" data-category="" data-sub="">Sin categoría</button>' : ''}
        ${groups || '<p class="note">Todavía no hay compras este mes.</p>'}
      </div>
    </section>`;
}

/** Lowercase, no accents: "Farmácia" is found by "farmacia". */
const plain = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
/** Every word typed must appear in the shop's name, its category, or the amount. */
function matchesQuery(e, query) {
  const hay = plain([prettyName(e.description), e.description, e.category ? catLabel(e.category) : 'sin categoria', subLabel(e), money(e).replace(/[,₡$]/g, '')].join(' '));
  return plain(query).split(/\s+/).filter(Boolean).every((w) => hay.includes(w.replace(/[,₡$]/g, '')));
}

function movimientos(d) {
  if (state.filter === 'uncat') return sinCategoria(d);
  const f = state.catFilter;
  const shown = f ? d.entries.filter((e) => matchesFilter(e, f)) : d.entries;
  return `
    ${header('Movimientos', `${cap(monthName(d.cycle))} · ${d.entries.length} movimientos`)}
    <label class="search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><input id="mov-search" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Buscar un comercio" aria-label="Buscar en los movimientos de este mes" value="${esc(state.query)}"></label>
    ${filterBar(d, shown)}
    <button type="button" class="add-row" data-act="add-manual">+ Agregar un gasto o un ingreso</button>
    <div id="mov-list">${movList(d)}</div>
    ${syncLine(d)}`;
}

/** The list under the search box; redrawn alone while typing so the keyboard stays up. */
function movList(d) {
  const f = state.catFilter;
  const q = state.query.trim();
  const byCat = f ? d.entries.filter((e) => matchesFilter(e, f)) : d.entries;
  const found = q ? byCat.filter((e) => matchesQuery(e, q)) : byCat;
  const shown = found.filter((e) => e.kind !== 'removed');
  // what the person removed: listed apart, greyed, one tap to put back
  const gone = f ? [] : (q ? d.entries.filter((e) => matchesQuery(e, q)) : d.entries).filter((e) => e.kind === 'removed');
  const goneRows = gone.map((e) => {
    const name = prettyName(e.description);
    return `<button type="button" class="item mov tappable removed" data-act="edit" data-id="${esc(e.id)}" data-removed="1" data-shop="" data-name="${esc(name)}" data-category="" data-sub="" aria-label="${esc(`${name}, quitado. Restaurar`)}">
          <div class="avatar" aria-hidden="true">${esc(name.charAt(0) || '·')}</div>
          <div class="mov-text"><span class="mov-name">${esc(name)}</span><span class="mov-meta">${esc(dayLabel(e.date))} · no cuenta</span></div>
          <span class="mov-amt muted">${esc(money(e))}</span></button>`;
  }).join('');
  const goneSection = gone.length ? `<div class="section"><div class="group-label"><span>Quitados (${gone.length})</span><span>tocá para restaurar</span></div><div class="card">${goneRows}</div></div>` : '';
  const list = [...shown].sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));
  const days = new Map();
  for (const e of list) {
    if (!days.has(e.date)) days.set(e.date, []);
    days.get(e.date).push(e);
  }
  const groups = [...days.entries()].map(([date, items]) => {
    const crcSum = items.filter((e) => e.kind === 'spend' && e.currency === 'CRC').reduce((n, e) => n + e.minor, 0);
    const usdSum = items.filter((e) => e.kind === 'spend' && e.currency === 'USD').reduce((n, e) => n + e.minor, 0);
    const total = [crcSum ? crc(crcSum) : '', usdSum ? usd(usdSum) : ''].filter(Boolean).join(' + ');
    const rows = items.map((e) => {
      const tag = e.source === 'predicted' ? '<span class="tag">estimado</span>'
        : e.source === 'fixed' ? '<span class="tag">fijo</span>'
        : e.original !== undefined ? '<span class="tag">monto cambiado</span>'
        : e.source === 'manual' ? '<span class="tag">a mano</span>'
        : '';
      const name = prettyName(e.description);
      const trip = e.trip && tripsOf(d).find((t) => t.id === e.trip);
      const toCasa = e.id && (plans.casa.assign || {})[e.id] && plans.casa.items.find((x) => x.id === plans.casa.assign[e.id]);
      const meta = [trip ? `✈ ${trip.name}` : '', toCasa ? `Casa · ${toCasa.name}` : subLabel(e), cardName(e.card)].filter(Boolean).join(' · ');
      const inner = `
          <div class="avatar" aria-hidden="true">${esc(name.charAt(0) || '·')}</div>
          <div class="mov-text"><span class="mov-name">${esc(name)}</span><span class="mov-meta ${e.kind === 'spend' && !e.category ? 'over-text' : ''}">${tag ? `${tag.replace('class="tag"', 'class="tag first"')} ` : ''}${esc(meta)}</span></div>
          <span class="mov-amt ${e.kind === 'income' ? 'good-text' : e.kind !== 'spend' ? 'muted' : ''}">${e.kind === 'income' ? '+' : ''}${esc(money(e))}</span>`;
      const removable = !!e.id && (e.kind === 'spend' || e.kind === 'income');
      if (!e.shop && !removable) return `<div class="item mov">${inner}</div>`;
      return `<button type="button" class="item mov tappable" data-act="edit" data-id="${esc(removable ? e.id : '')}" data-trip="${esc(e.trip || '')}" data-income="${e.kind === 'income' ? '1' : ''}" data-shop="${esc(e.shop || '')}" data-name="${esc(name)}" data-category="${esc(e.category)}" data-sub="${esc(e.sub)}" aria-label="${esc(`${name}, ${subLabel(e)}. ${e.shop ? 'Cambiar categoría' : 'Opciones'}`)}">${inner}</button>`;
    }).join('');
    return `<div class="section"><div class="group-label"><span>${esc(dayLabel(date))}</span><span>${esc(total)}</span></div><div class="card">${rows}</div></div>`;
  }).join('');
  if (!groups && goneSection) return goneSection;
  if (!groups) return `<div class="card"><div class="item note">${q ? `Nada coincide con "${esc(q)}" en ${esc(monthName(d.cycle))}.` : f ? 'No hay compras de esa categoría este mes.' : 'Todavía no hay movimientos en este ciclo.'}</div></div>`;
  let foundNote = '';
  if (q) {
    const sum = (cur) => shown.filter((e) => e.kind === 'spend' && e.currency === cur).reduce((n, e) => n + e.minor, 0);
    const total = [sum('CRC') ? crc(sum('CRC')) : '', sum('USD') ? usd(sum('USD')) : ''].filter(Boolean).join(' + ') || '₡0';
    foundNote = `<div class="footer-note">${shown.length} ${shown.length === 1 ? 'movimiento' : 'movimientos'} · ${esc(total)}</div>`;
  }
  return `${foundNote || '<div class="footer-note">Tocá una compra para cambiar su categoría o quitarla.</div>'}${groups}${goneSection}`;
}

// ---------- viajes ----------
// A trip is a second view of purchases that already count in their month: a name, dates
// and a budget split in parts. Purchases made abroad between the dates join by themselves
// (the engine knows the country); anything else is added from the movement.

const TRIP_PARTS = ['Vuelos', 'Hospedaje', 'Comida', 'Transporte', 'Compras', 'Otros'];
// the engine's own first guess (engine/src/trips.ts), repeated here so a purchase added by hand lands in a part at once
const TRIP_GUESSES = [
  ['Vuelos', /\b(COPA|AVIANCA|VOLARIS|JETBLUE|SPIRIT|UNITED|DELTA|IBERIA|LATAM|AEROMEXICO|AMERICAN AIR|SANSA|KLM|LUFTHANSA|WINGO|ARAJET|AIR (FRANCE|CANADA|EUROPA)|AIRLINES?|AEROLINEAS?)\b/],
  ['Hospedaje', /HOTEL|HOSTAL|HOSTEL|AIRBNB|BOOKING|MARRIOTT|HILTON|HYATT|RESORT|LODGE|EXPEDIA|VRBO|\bINN\b/],
  ['Comida', /REST|CAFE|COFFEE|STARBUCKS|PIZZA|BURGER|MCDONALD|KFC|TACO|GRILL|BAKERY|PANADERIA|SUSHI|FOOD|EATS|DELI|KITCHEN|BAGUETTE|SUBWAY|\b(BAR|SODA)\b/],
  ['Transporte', /UBER|LYFT|TAXI|CABIFY|METRO|RENT ?A ?CAR|HERTZ|AVIS|ALAMO|PARKING|PARQUEO|PEAJE|TOLL|GASOLIN|SHELL|TRAIN|RAIL|\bBUS\b/],
  ['Compras', /DUTY|DUTTY|FREE SHOP|STORE|SHOP|MALL|OUTLET|ZARA|NIKE|ADIDAS|TARGET|WALMART|AMAZON|ROSS|MARSHALLS|TIENDA/],
];
const guessPart = (description) => (TRIP_GUESSES.find(([, re]) => re.test(String(description).toUpperCase())) || ['Otros'])[0];
const tripMoney = (minor, currency) => (currency === 'CRC' ? crc(minor) : usd(minor));
const tripsOf = (d) => (d && d.trips) || [];

function tripDates(t) {
  const y = t.end.slice(0, 4);
  return t.start.slice(0, 7) === t.end.slice(0, 7)
    ? `${Number(t.start.slice(8, 10))} – ${shortDate(t.end)} ${y}`
    : `${shortDate(t.start)} – ${shortDate(t.end)} ${y}`;
}

/** Where today falls: before ('Faltan 13 días'), during ('Día 3 de 8') or after the trip. */
function tripWhen(t) {
  const today = dayNumber(todayIso());
  const start = dayNumber(t.start);
  const end = dayNumber(t.end);
  if (today < start) return { phase: 'before', text: start - today === 1 ? 'Es mañana' : `Faltan ${start - today} días`, daysLeft: 0 };
  if (today > end) return { phase: 'after', text: 'Ya pasó', daysLeft: 0 };
  return { phase: 'during', text: `Día ${today - start + 1} de ${end - start + 1}`, daysLeft: end - today + 1 };
}

/** Adds a trip's purchases up again on the phone, the way the engine does. */
function tripTotals(t) {
  for (const p of t.parts) p.spent = 0;
  t.unconverted = 0;
  for (const e of t.entries) {
    const part = t.parts.find((p) => p.name === e.part);
    if (e.value === null || e.value === undefined) t.unconverted += 1;
    else if (part) part.spent += e.value;
  }
  t.spent = t.parts.reduce((n, p) => n + p.spent, 0);
  t.budget = t.parts.reduce((n, p) => n + p.budget, 0);
}

function tripRow(t) {
  const over = t.budget > 0 && t.spent > t.budget;
  const pct = t.budget > 0 ? Math.min(100, Math.round((t.spent / t.budget) * 100)) : 0;
  const when = tripWhen(t);
  return `
      <button type="button" class="item tappable" data-act="open-trip" data-id="${esc(t.id)}" aria-label="${esc(`${t.name}, ${tripDates(t)}. Abrir`)}">
        <span class="row"><b style="font-weight:600">${esc(t.name)}</b><span class="note" style="font-weight:600">${esc(when.text)}</span></span>
        <span class="small"><span>${esc(tripDates(t))}</span></span>
        ${t.budget > 0 ? `<span class="bar thick ${over ? 'over' : ''}"><i style="width:${Math.max(2, pct)}%"></i></span>` : ''}
        <span class="small"><span>${esc(tripMoney(t.spent, t.currency))} gastado</span><span>${t.budget > 0 ? `de ${esc(tripMoney(t.budget, t.currency))}` : 'sin presupuesto'}</span></span>
      </button>`;
}

/** On Inicio: the trip that is running, or the next one within a month. */
function tripCard(d) {
  const today = dayNumber(todayIso());
  const near = tripsOf(d).filter((t) => dayNumber(t.end) >= today && dayNumber(t.start) - today <= 30).sort((a, b) => (a.start < b.start ? -1 : 1))[0];
  if (!near) return '';
  return `<section class="section"><div class="section-head"><h2>Viaje</h2></div><div class="card">${tripRow(near)}</div></section>`;
}

function viajes(d) {
  const trips = tripsOf(d);
  const open = state.trip && trips.find((t) => t.id === state.trip);
  if (open) return tripDetail(d, open);
  const today = dayNumber(todayIso());
  const coming = trips.filter((t) => dayNumber(t.end) >= today).sort((a, b) => (a.start < b.start ? -1 : 1));
  const past = trips.filter((t) => dayNumber(t.end) < today);
  return `
    ${header('Viajes', 'Planear y llevar la cuenta', false)}
    <button type="button" class="add-row" data-act="edit-trip" data-id="">+ Nuevo viaje</button>
    ${coming.length ? `<div class="card">${coming.map(tripRow).join('')}</div>` : ''}
    ${past.length ? `<div class="section"><div class="group-label"><span>Anteriores</span></div><div class="card">${past.map(tripRow).join('')}</div></div>` : ''}
    ${trips.length ? '' : '<div class="card"><div class="item note" style="line-height:20px">Poné el nombre, las fechas y cuánto pensás gastar en vuelos, hospedaje, comida y lo demás. Las compras que hagás fuera de Costa Rica en esas fechas entran solas al viaje.</div></div>'}
    <div class="footer-note">Un viaje no cambia tu mes: las mismas compras siguen contando en "te sobra" y en tus presupuestos.</div>
    ${syncLine(d)}`;
}

function tripDetail(d, t) {
  const when = tripWhen(t);
  const plan = tripPlan(t, d.summary.rate);
  const left = plan.left;
  const hero = t.budget > 0
    ? `<div class="hero-label">${left < 0 ? 'Te pasaste del presupuesto del viaje' : 'Te queda para el viaje'}</div><div class="hero ${left < 0 ? 'neg' : ''}">${esc(tripMoney(Math.abs(left), t.currency))}</div>`
    : `<div class="hero-label">Llevás gastado en el viaje</div><div class="hero">${esc(tripMoney(plan.spent, t.currency))}</div>`;
  let pace = '';
  if (when.phase === 'during' && t.budget > 0 && left > 0) {
    pace = `<div class="pace-line">${when.daysLeft === 1 ? 'Es el último día' : `Te quedan ${when.daysLeft} días`} · <b>${esc(tripMoney(Math.round(left / when.daysLeft), t.currency))}</b> por día</div>`;
  }
  const parts = t.parts.filter((p) => p.budget > 0 || p.spent > 0).map((p) => {
    const over = p.budget > 0 && p.spent > p.budget;
    const pct = p.budget > 0 ? Math.min(100, Math.round((p.spent / p.budget) * 100)) : 0;
    const note = p.budget === 0 ? 'Sin presupuesto' : over ? `Te pasaste ${tripMoney(p.spent - p.budget, t.currency)}` : `Quedan ${tripMoney(p.budget - p.spent, t.currency)}`;
    return `
      <div class="item">
        <span class="row"><b style="font-weight:600">${esc(p.name)}</b><span class="note ${over ? 'over-text' : ''}" style="font-weight:600">${esc(note)}</span></span>
        ${p.budget > 0 ? `<span class="bar thick ${over ? 'over' : ''}"><i style="width:${Math.max(2, pct)}%"></i></span>` : ''}
        <span class="small"><span>${esc(tripMoney(p.spent, t.currency))} gastado</span><span>${p.budget > 0 ? `de ${esc(tripMoney(p.budget, t.currency))}` : ''}</span></span>
      </div>`;
  }).join('');
  const rows = t.entries.map((e) => {
    const name = prettyName(e.description);
    return `<button type="button" class="item mov tappable" data-act="trip-entry" data-id="${esc(e.id)}" data-name="${esc(name)}" data-part="${esc(e.part)}" aria-label="${esc(`${name}, ${e.part}. Cambiar`)}">
          <div class="avatar" aria-hidden="true">${esc(name.charAt(0) || '·')}</div>
          <div class="mov-text"><span class="mov-name">${esc(name)}</span><span class="mov-meta">${esc(shortDate(e.date))} · ${esc(e.part)}${e.auto ? '' : ' · agregada a mano'}</span></div>
          <span class="mov-amt">${esc(money(e))}</span></button>`;
  }).join('');
  return `
    <div class="head"><div class="head-text">
      <button type="button" class="back-link" data-act="close-trip">‹ Viajes</button>
      <h1>${esc(t.name)}</h1>
    </div></div>
    <section class="card pad" aria-label="Presupuesto del viaje">
      <div>${hero}</div>
      ${pace}
      <span class="pill info">${esc(tripDates(t))} · ${esc(when.text)}</span>
      <div class="sep"></div>
      <div style="display:flex;flex-direction:column;gap:12px">
        ${t.budget > 0 ? `<div class="row"><span>Presupuesto</span><b>${esc(tripMoney(t.budget, t.currency))}</b></div>` : ''}
        <div class="row"><span>Gastado</span><b>${esc(tripMoney(plan.spent, t.currency))}</b></div>
        ${plan.pending ? `<div class="row"><span>Pendiente de pagar</span><b>${esc(tripMoney(plan.pending, t.currency))}</b></div>` : ''}
        ${t.budget > 0 ? `<div class="row"><span>Restante</span><b class="${left < 0 ? 'over-text' : ''}">${esc(tripMoney(left, t.currency))}</b></div>` : ''}
      </div>
      ${plan.paidApart ? `<div class="note">Gastado incluye ${esc(tripMoney(plan.paidApart, t.currency))} pagado fuera de la tarjeta.</div>` : ''}
      ${plan.pending > plan.pendingNew ? `<div class="note">${esc(tripMoney(plan.pending - plan.pendingNew, t.currency))} de lo pendiente ya está en Gastado: no se resta otra vez.</div>` : ''}
      ${t.unconverted ? `<div class="note">${t.unconverted === 1 ? 'Falta sumar 1 compra' : `Faltan sumar ${t.unconverted} compras`} en otra moneda: ese mes no tiene tipo de cambio.</div>` : ''}
      <button type="button" class="link-btn" data-act="edit-trip" data-id="${esc(t.id)}">Cambiar fechas o presupuesto</button>
    </section>
    ${parts ? `<section class="section"><div class="section-head"><h2>Por parte</h2></div><div class="card">${parts}</div></section>` : ''}
    ${tripPlanSections(t)}
    <section class="section">
      <div class="section-head"><h2>Compras del viaje</h2><span class="note">${t.entries.length}</span></div>
      <div class="card">${rows || '<div class="item note" style="line-height:20px">Todavía no hay compras. Las que hagás fuera de Costa Rica en esas fechas entran solas.</div>'}</div>
    </section>
    <div class="footer-note">Para agregar algo comprado antes (vuelos, hotel) o en Costa Rica: en Movimientos, tocá la compra y elegí el viaje. Tocá una compra de aquí para cambiarle la parte o sacarla.</div>
    ${syncLine(d)}`;
}

/** The sheet for one purchase of a trip: its part, or out of the trip. */
function tripEntrySheetHtml() {
  const te = state.tripEdit;
  return `
    <div class="backdrop" data-act="close-trip-entry"></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div class="sheet-head">
        <div class="sheet-title"><h2 id="sheet-title">${esc(te.name)}</h2><p class="note">¿En qué parte del viaje va?</p></div>
        <button type="button" class="icon-btn" data-act="close-trip-entry" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>
      <div class="sheet-body">
        <div class="pick-row">${TRIP_PARTS.map((p) => `<button type="button" class="pick ${p === te.part ? 'current' : ''}" data-act="trip-part" data-part="${esc(p)}" aria-pressed="${p === te.part}">${esc(p)}</button>`).join('')}</div>
        <div class="remove-box">
          <button type="button" class="link-btn danger" data-act="trip-out">Sacar del viaje</button>
          <p class="note">Sigue contando en tu mes; solo deja de contar en este viaje.</p>
        </div>
      </div>
    </section>`;
}

/** In a movement's sheet: the trip it is in, or the trips it can be added to. */
function tripBox(ed) {
  const trips = tripsOf(state.data);
  if (!ed.id || !trips.length || ed.income) return '';
  const inTrip = ed.trip && trips.find((t) => t.id === ed.trip);
  if (inTrip) {
    return `
        <div class="trip-box">
          <p class="note">Está en el viaje <b>${esc(inTrip.name)}</b>.</p>
          <button type="button" class="link-btn" data-act="trip-out">Sacar del viaje</button>
        </div>`;
  }
  // A trip that ended before the purchase is no place for it: only trips still on or coming,
  // plus a week after the end for charges that arrive late (bought before the trip is fine).
  const e = state.data.entries.find((x) => x.id === ed.id);
  const day = e && e.date ? e.date : todayIso();
  const lateUntil = (end) => { const t = new Date(`${end}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + 7); return t.toISOString().slice(0, 10); };
  const open = trips.filter((t) => !t.end || lateUntil(t.end) >= day);
  if (!open.length) return '';
  return `
        <div class="trip-box">
          <div class="pick-label">Agregar a un viaje</div>
          <div class="pick-row">${open.slice(0, 6).map((t) => `<button type="button" class="pick" data-act="trip-in" data-trip="${esc(t.id)}">${esc(t.name)}</button>`).join('')}</div>
        </div>`;
}

/** In a purchase's sheet: send this one purchase to a house line (or back), without touching the shop's category. */
function casaBox(ed) {
  const d = state.data;
  if (!ed.id || ed.income || !d || !casaOpen(d.cycle)) return '';
  const e = d.entries.find((x) => x.id === ed.id);
  if (!e || e.kind !== 'spend') return '';
  const lines = casaLines(d).map((x) => x.it);
  if (!lines.length) return '';
  const pinned = (plans.casa.assign || {})[ed.id];
  const inLine = pinned && lines.find((it) => it.id === pinned);
  if (inLine) {
    return `
        <div class="trip-box">
          <p class="note">Esta compra cuenta en la casa: <b>${esc(inLine.name)}</b>.</p>
          <button type="button" class="link-btn" data-act="casa-out">Que vuelva a contar por su categoría</button>
        </div>`;
  }
  return `
        <div class="trip-box">
          <div class="pick-label">Mandar a la casa (solo esta compra)</div>
          <div class="pick-row">${lines.map((it) => `<button type="button" class="pick" data-act="casa-in" data-line="${esc(it.id)}">${esc(it.name)}</button>`).join('')}</div>
          <p class="note">Las demás compras en este comercio siguen con su categoría.</p>
        </div>`;
}

/** Sends one purchase to a house line (lineId) or back to its category (''). Kept on this phone, like the rest of Casa. */
function saveCasaChoice(id, name, lineId) {
  plans.casa.assign = plans.casa.assign || {};
  if (lineId) plans.casa.assign[id] = lineId; else delete plans.casa.assign[id];
  savePlans();
  const it = lineId && plans.casa.items.find((x) => x.id === lineId);
  state.edit = null;
  showToast(it ? `${name}: cuenta en ${it.name} (Casa)` : `${name}: vuelve a contar por su categoría`);
  render();
}

/** Moves a purchase in or out of a trip on the phone's own copy (the engine's answer replaces it a moment later). */
function applyTripChoice(d, id, tripId, part) {
  const e = d.entries.find((x) => x.id === id);
  let moved = null;
  for (const t of tripsOf(d)) {
    const i = t.entries.findIndex((x) => x.id === id);
    if (i >= 0) moved = t.entries.splice(i, 1)[0];
  }
  if (e) e.trip = tripId || null;
  const t = tripId && tripsOf(d).find((x) => x.id === tripId);
  const src = moved || (e && { id, date: e.date, description: e.description, card: e.card, currency: e.currency, minor: e.minor });
  if (t && src) {
    const rate = d.summary.rate;
    const value = src.currency === t.currency ? src.minor : !rate ? null : src.currency === 'USD' ? Math.round((src.minor * rate) / 100) : Math.round((src.minor * 100) / rate);
    t.entries.push({ ...src, value: moved && moved.value !== undefined && src.currency !== t.currency ? moved.value : value, part: part || (moved && moved.part) || guessPart(src.description), auto: false });
    t.entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  }
  tripsOf(d).forEach(tripTotals);
}

/** Puts a purchase in a trip, in another part, or out of it. Shown at once; undone with a message if saving fails. */
async function saveTripChoice(id, name, tripId, part) {
  const cycle = state.cycle;
  const before = JSON.stringify(state.data);
  const trip = tripsOf(state.data).find((t) => t.id === tripId);
  applyTripChoice(state.data, id, tripId, part);
  state.edit = null;
  state.tripEdit = null;
  state.pending += 1;
  showToast(!tripId ? `${name}: fuera del viaje` : part ? `${name}: ${part}` : `${name}: en ${trip ? trip.name : 'el viaje'}`);
  render();
  let failure = '';
  try {
    const out = await sendCommand({ action: 'tripEntry', id, trip: tripId, part: part || '' });
    if (!out.ok) failure = out.error === 'unauthorized' ? 'el código de acceso ya no es válido' : out.error === 'unknown action' ? 'tu conexión todavía no lo permite' : out.error;
  } catch {
    failure = 'no hay conexión';
  }
  state.pending -= 1;
  if (failure) {
    if (state.cycle === cycle) state.data = JSON.parse(before);
    showToast(`No se pudo guardar ${name}: ${failure}`, 5000);
    render();
  } else {
    refresh();
  }
}

// ---------- planes: lo que BAC no sabe (pendientes de viaje, apartados, Casa 2027) ----------
// Bills still to pay, money set aside for a trip, and the house budget are not purchases, so
// the engine does not keep them yet. They live on this phone, next to the engine's data, and
// never change a purchase: a trip or the house only point at transactions by their id.

const PLANS_KEY = 'mg-plans-v1';
function loadPlans() {
  try {
    const p = JSON.parse(load(PLANS_KEY) || 'null');
    if (p && p.v === 1) return { v: 1, bills: p.bills || [], reserves: p.reserves || [], casa: { items: (p.casa && p.casa.items) || [], ...(p.casa && p.casa.split ? { split: p.casa.split } : {}), assign: (p.casa && p.casa.assign) || {} } };
  } catch { /* a damaged copy starts empty rather than breaking the app */ }
  return { v: 1, bills: [], reserves: [], casa: { items: [], assign: {} } };
}
const plans = loadPlans();
const savePlans = () => save(PLANS_KEY, JSON.stringify(plans));
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const CASA_FROM = '2027-01'; // the first month with a house

// Starting lines for the house, added once and only where a line with that name is missing,
// so nothing she already wrote changes. Amounts other than the rent are estimates she edits.
const CASA_SEED_KEY = 'mg-casa-seed-v1';
const CASA_SEED = [
  ['Alquiler', 'USD', 1500],
  ['Luz', 'CRC', 60000],
  ['Agua', 'CRC', 15000],
  ['Internet', 'CRC', 30000],
  ['Súper', 'CRC', 250000],
  ['Gas', 'CRC', 12000],
  ['Limpieza y artículos de casa', 'CRC', 30000],
  ['Mantenimiento y arreglos', 'CRC', 25000],
];
(function seedCasa() {
  if (load(CASA_SEED_KEY)) return;
  const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const have = new Set(plans.casa.items.map((it) => norm(it.name)));
  for (const [name, currency, amount] of CASA_SEED) {
    if (have.has(norm(name))) continue;
    plans.casa.items.push({ id: newId(), name, currency, match: '', amounts: { [CASA_FROM]: amount * 100 } });
  }
  savePlans();
  save(CASA_SEED_KEY, '1');
})();

// Second pass with her real numbers (Dec 16). Only a line still exactly as the first pass
// left it changes; a line she edited or removed stays as she has it. Andres pays the rent,
// so it leaves her lines; there is no condo fee; súper and cleaning are one trip, so one line.
const CASA_SEED_V2_KEY = 'mg-casa-seed-v2';
const CASA_V2 = {
  remove: ['Alquiler', 'Mantenimiento y arreglos'],
  amounts: [['Internet', 'CRC', 28990]],
  merge: { into: ['Súper y limpieza', 'CRC', 300000], from: ['Súper', 'Limpieza y artículos de casa'] },
};
(function seedCasaV2() {
  if (load(CASA_SEED_V2_KEY)) return;
  const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const v1 = new Map(CASA_SEED.map(([name, currency, amount]) => [norm(name), { currency, minor: amount * 100 }]));
  const find = (name) => plans.casa.items.find((x) => norm(x.name) === norm(name));
  const untouched = (it) => {
    const first = it && v1.get(norm(it.name));
    const keys = Object.keys(it ? it.amounts || {} : {});
    return !!first && !it.match && it.currency === first.currency && keys.length === 1 && keys[0] === CASA_FROM && it.amounts[CASA_FROM] === first.minor;
  };
  const drop = (it) => { plans.casa.items = plans.casa.items.filter((x) => x !== it); };
  for (const name of CASA_V2.remove) { const it = find(name); if (untouched(it)) drop(it); }
  for (const [name, currency, amount] of CASA_V2.amounts) {
    const it = find(name);
    if (untouched(it)) Object.assign(it, { currency, amounts: { [CASA_FROM]: amount * 100 } });
  }
  const [into, currency, amount] = CASA_V2.merge.into;
  const parts = CASA_V2.merge.from.map(find);
  if (!find(into) && parts.every(untouched)) {
    Object.assign(parts[0], { name: into, currency, amounts: { [CASA_FROM]: amount * 100 } });
    for (const it of parts.slice(1)) drop(it);
  }
  savePlans();
  save(CASA_SEED_V2_KEY, '1');
})();
// Third pass (Dec 16): she does not want the furniture planned ahead, only once she buys it.
// The two payments the second pass added go, unless she paid one or tied a purchase to it.
const CASA_SEED_V3_KEY = 'mg-casa-seed-v3';
(function seedCasaV3() {
  if (load(CASA_SEED_V3_KEY)) return;
  const planned = [
    ['Muebles de abajo, primera parte', '2027-01-15'],
    ['Muebles de abajo, segunda parte', '2027-02-15'],
  ];
  const before = plans.bills.length;
  plans.bills = plans.bills.filter((b) => !(b.owner === 'casa' && !b.paid && !b.link && b.currency === 'USD' && b.minor === 300000
    && planned.some(([name, due]) => b.name === name && b.due === due)));
  if (plans.bills.length !== before) savePlans();
  save(CASA_SEED_V3_KEY, '1');
})();
// Fourth pass (Dec 16): to even out with Andres paying the rent, she takes on both phones
// and his gasoline, and her own phone leaves her personal budgets. Two lines, each added only
// when no house line has that name yet.
const CASA_SEED_V4_KEY = 'mg-casa-seed-v4';
const CASA_V4 = [['Teléfono', 'CRC', 34000], ['Gasolina', 'CRC', 50000]];
(function seedCasaV4() {
  if (load(CASA_SEED_V4_KEY)) return;
  const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  for (const [name, currency, amount] of CASA_V4) {
    if (plans.casa.items.some((it) => norm(it.name) === norm(name))) continue;
    plans.casa.items.push({ id: newId(), name, currency, match: '', amounts: { [CASA_FROM]: amount * 100 } });
  }
  // Her household split as she set it on Dec 16: Andres pays the rent, 50/50, and what she is
  // short goes to his savings. Only a starting value: all of it is changed in Casa (splitForm).
  if (!plans.casa.split && plans.casa.items.length) {
    plans.casa.split = { mode: 'even', pays: 'el alquiler', currency: 'USD', minor: 150000, myPct: 50 };
  }
  savePlans();
  save(CASA_SEED_V4_KEY, '1');
})();
const casaOpen = (cycle) => cycle >= CASA_FROM && !familyMode();

/** The month (cycle) a date falls in, by the card's cut day: the same rule as purchases. */
function cycleOf(iso) {
  const day = Number(iso.slice(8, 10));
  const ym = iso.slice(0, 7);
  return day > cutDay() ? addMonths(ym, 1) : ym;
}

/** An amount in another currency, at the month's rate; null when there is no rate. */
function convert(minor, from, to, rate) {
  if (from === to) return minor;
  if (!rate) return null;
  return from === 'USD' ? Math.round((minor * rate) / 100) : Math.round((minor * 100) / rate);
}

/**
 * Trips with their purchases are the same in every month's copy; the one of the month we
 * are in is the freshest, so other months borrow it when the phone has it.
 */
function freshTrips(d) {
  if (d.cycle === state.current) return tripsOf(d);
  try {
    const cur = JSON.parse(load(CACHE_KEY + state.current) || 'null');
    if (cur && cur.trips) return cur.trips;
  } catch { /* fall back to this month's copy */ }
  return tripsOf(d);
}

const billsOf = (owner) => plans.bills.filter((b) => b.owner === owner);
const billCycle = (b) => (b.due ? cycleOf(b.due) : null);

/**
 * One trip's whole picture, in the trip's currency. Spent is the engine's own sum of the
 * trip's purchases (each counted once, in its month). A bill linked to one of those
 * purchases is already inside "gastado", so it shows as pending but is not taken away again.
 */
function tripPlan(t, rate) {
  const ids = new Set(t.entries.map((e) => e.id));
  const bills = billsOf(`trip:${t.id}`);
  let pending = 0, pendingNew = 0, paidApart = 0, unconverted = 0;
  for (const b of bills) {
    const v = convert(b.minor, b.currency, t.currency, rate);
    if (v === null) { unconverted += 1; continue; }
    const counted = b.link && ids.has(b.link);
    if (!b.paid) { pending += v; if (!counted) pendingNew += v; }
    else if (!b.link) paidApart += v; // paid outside the card: never a purchase, so it is added here once
  }
  const spent = t.spent + paidApart;
  const reserved = plans.reserves.filter((r) => r.trip === t.id).reduce((n, r) => n + r.minor, 0);
  return { bills, pending, pendingNew, paidApart, spent, left: t.budget - spent - pendingNew, reserved, unconverted, ids };
}

/** What a trip means for one month: its purchases recorded in that month, bills due then, money set aside then. */
function tripMonth(t, d, plan) {
  const inMonth = new Map(d.entries.filter((e) => e.kind === 'spend').map((e) => [e.id, e]));
  const spent = t.entries.filter((e) => inMonth.has(e.id) && e.value !== null && e.value !== undefined).reduce((n, e) => n + e.value, 0);
  const n = t.entries.filter((e) => inMonth.has(e.id)).length;
  const due = plan.bills.filter((b) => !b.paid && billCycle(b) && (billCycle(b) === d.cycle || (billCycle(b) < d.cycle && d.cycle === state.current)));
  const dueNew = due.filter((b) => !(b.link && plan.ids.has(b.link)));
  const sum = (list) => list.reduce((x, b) => x + (convert(b.minor, b.currency, t.currency, d.summary.rate) || 0), 0);
  const reserved = plans.reserves.filter((r) => r.trip === t.id && r.cycle === d.cycle).reduce((x, r) => x + r.minor, 0);
  return { spent, n, due: sum(due), dueNew: sum(dueNew), overdue: due.some((b) => billCycle(b) < d.cycle), reserved };
}

/**
 * The trips worth showing in a month: the ones with purchases, bills or money set aside in it,
 * the ones whose dates touch it, and, in the month we are in, the ones still to come.
 * A past trip with nothing in the month stays out: unused budget never reserves money.
 */
function tripsForMonth(d) {
  const today = todayIso();
  return freshTrips(d).map((t) => {
    const plan = tripPlan(t, d.summary.rate);
    const month = tripMonth(t, d, plan);
    const touches = t.start <= d.range[1] && t.end >= d.range[0];
    const coming = d.cycle === state.current && t.end >= today;
    const show = month.n || month.due || month.reserved || touches || coming;
    return show ? { t, plan, month } : null;
  }).filter(Boolean).sort((a, b) => (a.t.start < b.t.start ? 1 : -1));
}

function presupuestoTripRow({ t, plan, month }, d) {
  const m = (v) => tripMoney(v, t.currency);
  const over = plan.left < 0;
  const used = t.budget > 0 ? Math.min(100, Math.round(((plan.spent + plan.pendingNew) / t.budget) * 100)) : 0;
  const paidPct = t.budget > 0 ? Math.min(100, Math.round((plan.spent / t.budget) * 100)) : 0;
  const bits = [];
  if (month.spent) bits.push(`${m(month.spent)} gastado`);
  if (month.due) bits.push(`${m(month.due)} ${month.overdue ? 'por pagar (vencido)' : 'por pagar'}`);
  if (month.reserved) bits.push(`${m(month.reserved)} apartado para viaje`);
  const monthLine = bits.length ? `<span class="small trip-month"><span>En ${esc(monthName(d.cycle))}: ${esc(bits.join(' · '))}</span></span>` : '';
  return `
      <button type="button" class="item tappable" data-act="open-trip" data-id="${esc(t.id)}" aria-label="${esc(`${t.name}. Ver el detalle`)}">
        <span class="row"><b style="font-weight:600">${esc(t.name)}</b><span class="note ${over ? 'over-text' : ''}" style="font-weight:600">${esc(t.budget > 0 ? (over ? `Te pasaste ${m(-plan.left)}` : `Quedan ${m(plan.left)}`) : tripWhen(t).text)}</span></span>
        ${t.budget > 0 ? `<span class="bar thick stacked ${over ? 'over' : ''}"><i style="width:${Math.max(2, used)}%"></i><b style="width:${Math.max(0, paidPct)}%"></b></span>` : ''}
        <span class="quad">
          <span><small>Presupuestado</small>${esc(t.budget > 0 ? m(t.budget) : '—')}</span>
          <span><small>Gastado</small>${esc(m(plan.spent))}</span>
          <span><small>Pendiente de pagar</small>${esc(m(plan.pending))}</span>
          <span class="${over ? 'over-text' : ''}"><small>Restante</small>${esc(t.budget > 0 ? m(plan.left) : '—')}</span>
        </span>
        ${monthLine}
      </button>`;
}

/** Personal: the budgets as before, a total that counts each purchase once, and the trips. */
function presupuestoPersonal(d) {
  const s = d.summary;
  const budgets = d.budgets || [];
  const aside = setAside(d);
  const rows = budgets.map((b) => {
    const line = aside && aside.lines.find((l) => l.kind === 'personal' && l.id === b.match);
    if (line) b = { ...b, spent: line.spent };
    const over = b.spent > b.limit;
    const pct = b.limit > 0 ? Math.min(100, Math.round((b.spent / b.limit) * 100)) : 100;
    const note = over ? `Te pasaste ${crc(b.spent - b.limit)}` : `Quedan ${crc(b.limit - b.spent)}`;
    return `
      <button type="button" class="item tappable" data-act="edit-budget" data-match="${esc(b.match)}" aria-label="${esc(`${b.name}: ${note}. Cambiar`)}">
        <span class="row"><b style="font-weight:600">${esc(b.name)}</b><span class="note ${over ? 'over-text' : ''}" style="font-weight:600">${esc(note)}</span></span>
        <span class="bar thick ${over ? 'over' : ''}"><i style="width:${Math.max(2, pct)}%"></i></span>
        <span class="small"><span>${crc(b.spent)} gastado</span><span>de ${crc(b.limit)}</span></span>
        ${line ? movedNote(line) : ''}
      </button>`;
  }).join('');

  // every purchase of the month once, whatever budgets or trips it also shows in
  const spendAll = d.entries.filter((e) => e.kind === 'spend').reduce((n, e) => n + crcValue(e, s.rate), 0);
  const spendTrips = d.entries.filter((e) => e.kind === 'spend' && e.trip).reduce((n, e) => n + crcValue(e, s.rate), 0);
  const trips = tripsForMonth(d);
  // set aside and still to pay this month, in colones, for the line "después de apartar"
  let reserved = 0, due = 0, missingRate = false;
  for (const { t, month } of trips) {
    const r = convert(month.reserved, t.currency, 'CRC', s.rate);
    const p = convert(month.dueNew, t.currency, 'CRC', s.rate);
    if (r === null || p === null) missingRate = true;
    reserved += r || 0; due += p || 0;
  }
  const free = s.teSobra === null ? null : spendable(d) - reserved - due;
  const summary = `
    <section class="card pad" aria-label="Resumen del mes">
      <div class="row"><span>Gastaste este mes</span><b>${crc(spendAll)}</b></div>
      ${spendTrips ? `<div class="note">Incluye ${crc(spendTrips)} de viajes. Cada compra cuenta una sola vez, aunque aparezca en un presupuesto y en un viaje.</div>` : ''}
      ${reserved || due ? `
      <div class="sep"></div>
      ${reserved ? `<div class="row"><span>Apartado para viaje</span><b>${crc(reserved)}</b></div>` : ''}
      ${due ? `<div class="row"><span>Por pagar de viajes</span><b>${crc(due)}</b></div>` : ''}
      ${free === null ? '' : `<div class="row"><span>Te sobra después de apartar y pagar</span><b class="${free < 0 ? 'over-text' : 'good-text'}">${crc(free)}</b></div>`}
      <div class="note">Lo apartado y lo por pagar no son gastos: no cambian "Gastaste" hasta que la compra llegue.${missingRate ? ' Falta el tipo de cambio para convertir los dólares.' : ''}</div>` : ''}
    </section>`;

  return `
    ${summary}
    <button type="button" class="add-row" data-act="edit-budget" data-match="">+ Nuevo presupuesto</button>
    ${rows ? `<div class="card">${rows}</div>` : '<div class="card"><div class="item note">Todavía no hay presupuestos. Creá el primero con el botón de arriba.</div></div>'}
    <section class="section">
      <div class="section-head"><h2>Viajes</h2><span class="note">${trips.length ? 'tocá uno para ver el detalle' : ''}</span></div>
      ${trips.length ? `<div class="card">${trips.map((x) => presupuestoTripRow(x, d)).join('')}</div>` : '<div class="card"><div class="item note">No hay viajes con gastos, pagos o apartados en este mes. Los viajes se crean en Viajes.</div></div>'}
      <div class="footer-note">Las compras de un viaje ya cuentan en tus categorías de arriba: aquí no se suman otra vez.</div>
    </section>
    <div class="footer-note">Los dólares cuentan al tipo de cambio del mes.</div>`;
}

// ---------- Casa 2027 ----------

/** The amount of a house line for a month: the one typed for that month, or the last one before it. */
function casaAmount(item, cycle) {
  const keys = Object.keys(item.amounts || {}).filter((k) => k <= cycle).sort();
  return keys.length ? item.amounts[keys[keys.length - 1]] : null;
}

function casaSpent(item, d) {
  return ownedSpent(d, 'casa', item.id);
}

// Once her categories are known: give the house lines a category so what she pays counts
// as spent there (and is not set aside again on Inicio). Súper y limpieza takes SUPER and any
// cleaning category; other lines only a category or subcategory with exactly their name.
const CASA_MATCH_KEY = 'mg-casa-match-v1';
function casaDefaultMatches(d) {
  const tax = d.taxonomy;
  if (load(CASA_MATCH_KEY) || !tax || !Object.keys(tax).length) return;
  const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const keys = [];
  for (const [cat, subs] of Object.entries(tax)) { keys.push([cat, cat]); for (const sub of subs) keys.push([`${cat}/${sub}`, sub]); }
  for (const it of plans.casa.items) {
    if (it.match) continue;
    let found;
    if (norm(it.name) === norm('Súper y limpieza')) found = keys.filter(([k, label]) => k === 'SUPER' || (/limpieza/.test(norm(label)) && !k.startsWith('SUPER/')));
    else found = keys.filter(([, label]) => norm(label) === norm(it.name)).slice(0, 1);
    if (found.length) it.match = found.map(([k]) => k).join(';');
  }
  savePlans();
  save(CASA_MATCH_KEY, '1');
}
// The lines of the fourth pass, once her categories are known: Teléfono takes her phone
// category, Gasolina her gasoline (or fuel) category. Only those two lines, only if empty.
const CASA_MATCH_V2_KEY = 'mg-casa-match-v2';
function casaMatchesV2(d) {
  const tax = d.taxonomy;
  if (load(CASA_MATCH_V2_KEY) || !tax || !Object.keys(tax).length) return;
  const norm = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const keys = [];
  for (const [cat, subs] of Object.entries(tax)) { keys.push([cat, cat]); for (const sub of subs) keys.push([`${cat}/${sub}`, sub]); }
  const want = { telefono: ['telefono', 'celular'], gasolina: ['gasolina', 'combustible'] };
  for (const it of plans.casa.items) {
    const names = want[norm(it.name)];
    if (!names || it.match) continue;
    const found = names.map((n) => keys.find(([, label]) => norm(label) === n)).find(Boolean);
    if (found) it.match = found[0];
  }
  savePlans();
  save(CASA_MATCH_V2_KEY, '1');
}

/** Each house line of the month with its amount in colones and what was spent on it. */
function casaLines(d) {
  casaDefaultMatches(d);
  casaMatchesV2(d);
  return plans.casa.items.map((it) => {
    const amount = casaAmount(it, d.cycle);
    const limit = amount === null ? null : convert(amount, it.currency, 'CRC', d.summary.rate);
    return { it, amount, limit, spent: casaSpent(it, d) };
  }).filter((x) => x.amount !== null);
}

/**
 * How the house is shared, as set in Casa (plans.casa.split): with someone or alone, and if
 * with someone, 50/50 or by percentage. The other person pays one thing (e.g. the rent), she pays
 * the house lines. Both together are the house; each should put in their part of it. Her lines
 * count at their budget, or at what she spent if she went over. If she is short of her part,
 * that difference goes to the other person (or their savings); if she is over, it says by how
 * much. The app only works it out; nobody's money moves.
 */
const SPLIT_MODES = [['even', '50/50'], ['ratio', 'Por porcentaje'], ['solo', 'No se divide']];
function splitSetting() {
  const sp = plans.casa.split;
  if (!sp || sp.mode === 'solo') return { mode: 'solo' };
  const myPct = sp.mode === 'ratio' ? Math.min(99, Math.max(1, Math.round(Number(sp.myPct) || 50))) : 50;
  return { mode: sp.mode === 'ratio' ? 'ratio' : 'even', pays: String(sp.pays || '').trim(), currency: sp.currency === 'USD' ? 'USD' : 'CRC', minor: Number(sp.minor) || 0, myPct };
}
function partnerShare(d, lines) {
  if (!casaOpen(d.cycle) || lines.some((l) => l.limit === null)) return null;
  const planned = lines.reduce((n, l) => n + Math.max(l.limit, l.spent), 0);
  const paid = lines.reduce((n, l) => n + l.spent, 0);
  const sp = splitSetting();
  if (sp.mode === 'solo') return { mode: 'solo', planned, topUp: 0, ahead: 0 };
  const theirs = sp.minor ? convert(sp.minor, sp.currency, 'CRC', d.summary.rate) : 0;
  if (theirs === null) return null;
  const share = sp.myPct / 100;
  const whole = (x) => Math.round(x / 100) * 100; // to the colón
  const short = (mine) => whole((theirs + mine) * share - mine); // > 0: she is short of her part
  const diff = short(planned);
  const total = theirs + planned;
  const myPart = whole(total * share);
  return {
    ...sp, theirPct: 100 - sp.myPct, theirs, theirsText: sp.currency === 'USD' ? usd(sp.minor) : crc(sp.minor),
    planned, paid, total, myPart, theirPart: total - myPart,
    topUp: Math.max(0, diff), ahead: Math.max(0, -diff), topUpNow: Math.max(0, short(paid)),
    // no names on screen (her wish, Dec 16): the other person is "la otra parte"
    label: 'Para quedar parejos',
    title: sp.mode === 'even' ? '50/50 de la casa' : `${sp.myPct}/${100 - sp.myPct} de la casa`,
    partWord: sp.mode === 'even' ? 'tu mitad' : `tu ${sp.myPct}%`,
  };
}

const matchKeys = (match) => String(match || '').split(';').map((k) => k.trim()).filter(Boolean);
const matches = (keys, e) => keys.some((k) => k === e.category || k === `${e.category}/${e.sub}`);
/** How exactly a budget names a purchase: 2 for its subcategory, 1 for its whole category, 0 not at all. */
const matchRank = (keys, e) => (keys.includes(`${e.category}/${e.sub}`) ? 2 : keys.includes(e.category) ? 1 : 0);

/**
 * Which budget each purchase of the month counts in. A purchase counts in one budget only,
 * on every screen: the one that names it most exactly (a budget for its subcategory beats
 * one for the whole category); on a tie, the house line (from January 2027), then the order.
 * House lines without an amount or a rate this month take nothing.
 */
function budgetOwners(d) {
  const cands = [];
  if (casaOpen(d.cycle)) {
    for (const it of plans.casa.items) {
      const amount = casaAmount(it, d.cycle);
      if (amount === null || convert(amount, it.currency, 'CRC', d.summary.rate) === null) continue;
      cands.push({ kind: 'casa', id: it.id, name: it.name, keys: matchKeys(it.match) });
    }
  }
  for (const b of d.budgets || []) if (b.limit > 0) cands.push({ kind: 'personal', id: b.match, name: b.name, keys: matchKeys(b.match) });
  const owner = new Map();
  const assign = plans.casa.assign || {};
  for (const e of d.entries) {
    if (e.kind !== 'spend') continue;
    // one purchase she sent to a house line by hand counts there, whatever its category
    const pinned = e.id && assign[e.id] && cands.find((c) => c.kind === 'casa' && c.id === assign[e.id]);
    if (pinned) { owner.set(e, pinned); continue; }
    let best = null, bestRank = 0;
    for (const c of cands) {
      const rank = matchRank(c.keys, e);
      if (rank > bestRank) { best = c; bestRank = rank; }
    }
    if (best) owner.set(e, best);
  }
  return owner;
}
function ownedSpent(d, kind, id) {
  let n = 0;
  for (const [e, o] of budgetOwners(d)) if (o.kind === kind && o.id === id) n += crcValue(e, d.summary.rate);
  return n;
}

/**
 * Only in the month we are in: every budget comes off what she can spend from day 1, like
 * the savings goal. Purchases inside a budget are already counted (they are purchases), so
 * what is set aside is only what is left of each budget; going over a budget lowers the
 * number by the overage, like any purchase. Each purchase counts in one budget only: the
 * house lines first (from January 2027), then her personal budgets, in their order.
 */
function setAside(d) {
  const s = d.summary;
  if (d.cycle !== state.current || s.teSobra === null) return null;
  const groups = [];
  if (casaOpen(d.cycle)) {
    groups.push({ kind: 'casa', lines: casaLines(d).map((x) => ({ id: x.it.id, name: x.it.name, keys: matchKeys(x.it.match), limit: x.limit })) });
  }
  groups.push({ kind: 'personal', lines: (d.budgets || []).filter((b) => b.limit > 0).map((b) => ({ id: b.match, name: b.name, keys: matchKeys(b.match), limit: b.limit })) });
  const owner = budgetOwners(d);
  const claimed = new Set(owner.keys());
  const out = { total: 0, over: 0, claimed, overlaps: [], lines: [] };
  for (const g of groups) {
    const sum = { budget: 0, spent: 0, total: 0, lines: g.lines.length, noCategory: [], missingRate: false };
    for (const l of g.lines) {
      if (l.limit === null) { sum.missingRate = true; continue; }
      let spent = 0;
      const elsewhere = new Map(); // purchases of this line that count in another budget
      for (const e of d.entries) {
        if (e.kind !== 'spend') continue;
        const o = owner.get(e);
        if (o && o.kind === g.kind && o.id === l.id) { spent += crcValue(e, s.rate); continue; }
        if (!matches(l.keys, e)) continue;
        if (o) elsewhere.set(o, (elsewhere.get(o) || 0) + crcValue(e, s.rate));
      }
      if (elsewhere.size) out.overlaps.push(l.name);
      if (!l.keys.length) sum.noCategory.push(l.name);
      const movedTo = [...elsewhere.entries()].map(([o, v]) => ({ name: o.name, kind: o.kind, crc: v }));
      out.lines.push({ kind: g.kind, id: l.id, name: l.name, spent, limit: l.limit, movedTo });
      sum.budget += l.limit;
      sum.spent += Math.min(spent, l.limit);
      sum.total += Math.max(0, l.limit - spent);
      out.over += Math.max(0, spent - l.limit);
    }
    out[g.kind] = sum.lines ? sum : null;
    out.total += sum.total;
  }
  // purchases in no budget, split into what was known from day 1 and the rest
  out.fixedLoose = 0; out.otherLoose = 0; out.loose = [];
  for (const e of d.entries) {
    if (e.kind !== 'spend' || claimed.has(e)) continue;
    if (committed(e)) out.fixedLoose += crcValue(e, s.rate);
    else { out.otherLoose += crcValue(e, s.rate); out.loose.push(e); }
  }
  out.partner = out.casa ? partnerShare(d, out.lines.filter((l) => l.kind === 'casa')) : null;
  return out.casa || out.personal ? out : null;
}

const listNames = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`);

/** What she can spend: te sobra minus the savings goal and what is left of every budget. */
function spendable(d) {
  const a = setAside(d);
  return leftToSpend(d.summary) - (a ? a.total + (a.partner ? a.partner.topUp : 0) : 0);
}

/** In Casa: how the house is shared, whether they are even, and by how much if not. */
function partnerCard(d, lines) {
  const p = partnerShare(d, lines);
  if (!p) return '';
  const change = '<button type="button" class="link-btn" data-act="edit-split">Cambiar cómo se divide</button>';
  if (p.mode === 'solo') {
    return `
    <section class="section">
      <div class="section-head"><h2>Quién pone qué</h2></div>
      <div class="card pad" aria-label="Quién pone qué">
        <div class="row"><span>Los gastos de la casa los ponés vos</span><b>${crc(p.planned)}</b></div>
        <div class="note">No se divide con nadie. Si compartís la casa, podés poner cómo se divide.</div>
        ${change}
      </div>
    </section>`;
  }
  const other = 'la otra parte';
  const status = p.topUp
    ? `<p class="pill warn split-status">Todavía no están parejos: te faltan ${crc(p.topUp)} para ${esc(p.partWord)}</p>`
    : p.ahead
      ? `<p class="pill info split-status">No están parejos: ponés ${crc(p.ahead)} más que ${esc(p.partWord)}</p>`
      : `<p class="pill ok split-status">Están parejos${p.mode === 'even' ? `: cada uno pone ${crc(p.myPart)}` : ''}</p>`;
  const parts = p.mode === 'even'
    ? `cada uno pone ${crc(p.myPart)} este mes`
    : `vos ponés ${crc(p.myPart)} (${p.myPct}%) y ${other} ${crc(p.theirPart)} (${p.theirPct}%) este mes`;
  const after = p.topUp
    ? `Con eso ${parts}. Ya cuenta en tu plan del mes en Inicio. La app solo hace la cuenta: la transferencia la hacés vos.`
    : p.ahead
      ? `Si ${other} pone esa diferencia, ${parts}. La app solo hace la cuenta y no lo suma a tu plan.`
      : `Así ${parts}.`;
  return `
    <section class="section">
      <div class="section-head"><h2>${esc(p.title)}</h2></div>
      <div class="card pad" aria-label="${esc(p.title)}">
        ${status}
        <div class="row"><span>${p.minor ? `La otra parte pone ${esc(p.pays || 'su parte')}${p.currency === 'USD' ? ` <span class="note">${esc(p.theirsText)}</span>` : ''}` : 'La otra parte no pone un monto fijo'}</span><b>${crc(p.theirs)}</b></div>
        <div class="row"><span>Vos ponés los gastos de la casa</span><b>${crc(p.planned)}</b></div>
        <div class="sep"></div>
        ${p.ahead ? `<div class="row total-row"><span>Le falta a la otra parte</span><b>${crc(p.ahead)}</b></div>`
          : p.topUp ? `<div class="row total-row"><span>${esc(p.label)}</span><b>${crc(p.topUp)}</b></div>` : ''}
        <div class="note">${after}</div>
        ${p.topUp ? `<div class="note">Se calcula con tus presupuestos de la casa. Si al cierre gastaste menos en alguno, cambia la cuenta: con lo que llevás gastado hoy serían ${crc(p.topUpNow)}.</div>` : ''}
        ${change}
      </div>
    </section>`;
}

function presupuestoCasa(d) {
  const lines = casaLines(d);
  const budget = lines.reduce((n, x) => n + (x.limit || 0), 0);
  const spent = lines.reduce((n, x) => n + x.spent, 0);
  const left = budget - spent;
  const rows = lines.map(({ it, amount, limit, spent: sp }) => {
    const over = limit !== null && sp > limit;
    const pct = limit ? Math.min(100, Math.round((sp / limit) * 100)) : 0;
    const note = limit === null ? 'falta el tipo de cambio' : over ? `Te pasaste ${crc(sp - limit)}` : `Quedan ${crc(limit - sp)}`;
    return `
      <button type="button" class="item tappable" data-act="edit-casa-item" data-id="${esc(it.id)}" aria-label="${esc(`${it.name}: ${note}. Cambiar`)}">
        <span class="row"><b style="font-weight:600">${esc(it.name)}</b><span class="note ${over ? 'over-text' : ''}" style="font-weight:600">${esc(note)}</span></span>
        <span class="bar thick ${over ? 'over' : ''}"><i style="width:${Math.max(2, pct)}%"></i></span>
        <span class="small"><span>${crc(sp)} gastado${it.match ? '' : ' · sin categoría'}</span><span>de ${it.currency === 'USD' ? `${esc(usd(amount))}` : crc(amount)}</span></span>
      </button>`;
  }).join('');

  const buys = billsOf('casa');
  const unpaid = buys.filter((b) => !b.paid);
  const paid = buys.filter((b) => b.paid);
  const total = (list, cur) => list.filter((b) => b.currency === cur).reduce((n, b) => n + b.minor, 0);
  const unpaidText = [total(unpaid, 'CRC') ? crc(total(unpaid, 'CRC')) : '', total(unpaid, 'USD') ? usd(total(unpaid, 'USD')) : ''].filter(Boolean).join(' + ') || '₡0';
  const buyRow = (b) => `
      <button type="button" class="item mov tappable ${b.paid ? 'paid' : ''}" data-act="open-bill" data-id="${esc(b.id)}" aria-label="${esc(`${b.name}, ${b.paid ? 'pagado' : 'sin pagar'}. Opciones`)}">
        <div class="avatar" aria-hidden="true">${esc(b.name.charAt(0) || '·')}</div>
        <div class="mov-text"><span class="mov-name">${esc(b.name)}</span><span class="mov-meta">${esc(billMeta(b))}</span></div>
        <span class="mov-amt ${b.paid ? 'muted' : ''}">${esc(money(b))}</span></button>`;

  return `
    <section class="card pad" aria-label="Casa este mes">
      <div><div class="hero-label">Te queda para la casa este mes</div><div class="hero ${left < 0 ? 'neg' : ''}">${lines.length ? crc(left) : '—'}</div></div>
      ${lines.length ? `<div class="small"><span>${crc(spent)} gastado</span><span>de ${crc(budget)}</span></div>` : ''}
      <div class="sep"></div>
      <div class="row"><span>Compras de la mudanza sin pagar</span><b class="${unpaid.length ? 'over-text' : ''}">${unpaid.length ? `${unpaid.length} · ${esc(unpaidText)}` : 'ninguna'}</b></div>
    </section>
    ${partnerCard(d, lines)}
    <section class="section">
      <div class="section-head"><h2>Gastos mensuales de la casa</h2></div>
      <button type="button" class="add-row" data-act="edit-casa-item" data-id="">+ Gasto de la casa</button>
      ${rows ? `<div class="card">${rows}</div>` : '<div class="card"><div class="item note" style="line-height:20px">Agregá cada gasto de la casa con su monto por mes (alquiler, luz, agua, internet, súper…). Si le ponés una categoría, lo gastado se suma solo.</div></div>'}
    </section>
    <section class="section">
      <div class="section-head"><h2>Compras de la mudanza</h2><span class="note">${unpaid.length ? `${unpaid.length} sin pagar` : ''}</span></div>
      <button type="button" class="add-row" data-act="new-bill" data-owner="casa">+ Compra de la mudanza</button>
      ${unpaid.length ? `<div class="card">${unpaid.map(buyRow).join('')}</div>` : ''}
      ${paid.length ? `<div class="group-label"><span>Pagadas (${paid.length})</span></div><div class="card">${paid.map(buyRow).join('')}</div>` : ''}
    </section>
    <div class="footer-note">Casa usa las mismas compras de tu mes: no las cuenta dos veces. Lo que escribís aquí se guarda en este iPhone.</div>`;
}

function presupuesto(d) {
  const casa = casaOpen(d.cycle) && state.scope === 'casa';
  const toggle = casaOpen(d.cycle) ? `
    <div class="pick-row seg-row" role="group" aria-label="Presupuesto de">
      <button type="button" class="pick ${casa ? '' : 'current'}" data-act="scope" data-value="personal" aria-pressed="${!casa}">Personal</button>
      <button type="button" class="pick ${casa ? 'current' : ''}" data-act="scope" data-value="casa" aria-pressed="${casa}">Casa 2027</button>
    </div>` : '';
  return `
    ${header('Presupuesto', `${cap(monthName(d.cycle))} · ${casa ? 'casa' : 'tocá para cambiar'}`)}
    ${toggle}
    ${casa ? presupuestoCasa(d) : presupuestoPersonal(d)}
    ${syncLine(d)}`;
}

// ---------- pendientes (de un viaje o de la casa) ----------

function billMeta(b) {
  const bits = [];
  if (b.paid) bits.push(b.link ? `Pagado · ${b.linkName || 'con un movimiento'}` : 'Pagado fuera de la tarjeta');
  else {
    if (b.due) bits.push(`${b.owner === 'casa' ? 'Para el' : 'Vence'} ${shortDate(b.due)}`);
    if (b.link) bits.push(`Ya registrado: ${b.linkName || 'un movimiento'}`);
    if (!b.due && !b.link) bits.push('Sin pagar');
  }
  return bits.join(' · ');
}

/** Purchases the phone has seen (this month and the months it keeps), to link a bill to one of them. */
function knownPurchases() {
  const map = new Map();
  const add = (data) => { for (const e of (data && data.entries) || []) if (e.id && e.kind === 'spend') map.set(e.id, e); };
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_KEY)) add(JSON.parse(localStorage.getItem(k)));
    }
  } catch { /* storage not readable: use what is on screen */ }
  add(state.data);
  return [...map.values()];
}

/** In a trip's detail: the bills still to pay and the money set aside, under the budget. */
function tripPlanSections(t) {
  const rate = state.data && state.data.summary.rate;
  const plan = tripPlan(t, rate);
  const past = t.end < todayIso();
  const billRow = (b) => {
    const counted = b.link && plan.ids.has(b.link);
    return `
      <button type="button" class="item mov tappable ${b.paid ? 'paid' : ''}" data-act="open-bill" data-id="${esc(b.id)}" aria-label="${esc(`${b.name}. Opciones`)}">
        <div class="avatar" aria-hidden="true">${esc(b.name.charAt(0) || '·')}</div>
        <div class="mov-text"><span class="mov-name">${esc(b.name)}</span><span class="mov-meta">${esc(billMeta(b))}${counted && !b.paid ? ' · ya en gastado' : ''}</span></div>
        <span class="mov-amt ${b.paid ? 'muted' : ''}">${esc(money(b))}</span></button>`;
  };
  const unpaid = plan.bills.filter((b) => !b.paid);
  const paid = plan.bills.filter((b) => b.paid);
  const reserves = plans.reserves.filter((r) => r.trip === t.id).sort((a, b) => (a.cycle < b.cycle ? -1 : 1));
  return `
    <section class="section">
      <div class="section-head"><h2>Pendiente de pagar</h2><span class="note">${unpaid.length ? esc(tripMoney(plan.pending, t.currency)) : ''}</span></div>
      <button type="button" class="add-row" data-act="new-bill" data-owner="trip:${esc(t.id)}">+ Algo por pagar</button>
      ${unpaid.length ? `<div class="card">${unpaid.map(billRow).join('')}</div>` : ''}
      ${paid.length ? `<div class="group-label"><span>Pagado (${paid.length})</span></div><div class="card">${paid.map(billRow).join('')}</div>` : ''}
      <div class="footer-note">Si el cobro ya aparece en tus movimientos, vinculalo y no se cuenta dos veces. Cuenta en el mes en que vence.</div>
    </section>
    <section class="section">
      <div class="section-head"><h2>Apartado para viaje</h2><span class="note">${plan.reserved ? esc(tripMoney(plan.reserved, t.currency)) : ''}</span></div>
      ${past ? '' : `<button type="button" class="add-row" data-act="new-reserve" data-trip="${esc(t.id)}">+ Apartar en un mes</button>`}
      ${reserves.length ? `<div class="card">${reserves.map((r) => `
        <button type="button" class="item tappable" data-act="edit-reserve" data-id="${esc(r.id)}" aria-label="${esc(`Apartado en ${monthName(r.cycle)}. Cambiar`)}">
          <span class="row"><span>${esc(cap(monthName(r.cycle)))} ${esc(r.cycle.slice(0, 4))}</span><b>${esc(tripMoney(r.minor, t.currency))}</b></span>
        </button>`).join('')}</div>` : ''}
      <div class="footer-note">${past ? 'El viaje ya pasó: no aparta plata en los meses que vienen.' : 'Apartar no es gastar: se ve en Presupuesto en ese mes y no cambia lo gastado.'}</div>
    </section>`;
}

function billSheetHtml() {
  const be = state.billEdit;
  const b = plans.bills.find((x) => x.id === be.id);
  if (!b) return '';
  const tripId = b.owner.startsWith('trip:') ? b.owner.slice(5) : '';
  const t = tripId && tripsOf(state.data).find((x) => x.id === tripId);
  const head = (title, note, back) => `
      <div class="sheet-head">
        ${back ? `<button type="button" class="icon-btn" data-act="bill-back" aria-label="Volver">${ICON_BACK}</button>` : ''}
        <div class="sheet-title ${back ? 'center-title' : ''}"><h2 id="sheet-title">${esc(title)}</h2><p class="note">${esc(note)}</p></div>
        <button type="button" class="icon-btn" data-act="close-bill" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>`;
  if (be.picking) {
    // the trip's own purchases first, then those closest in amount
    const inTrip = new Set(t ? t.entries.map((e) => e.id) : []);
    const target = b.currency === 'CRC' ? b.minor : convert(b.minor, 'USD', 'CRC', state.data.summary.rate) || b.minor * 500;
    const list = knownPurchases()
      .map((e) => ({ e, near: Math.abs(crcValue(e, state.data.summary.rate || 50000) - target) }))
      .sort((x, y) => (inTrip.has(y.e.id) - inTrip.has(x.e.id)) || x.near - y.near)
      .slice(0, 25);
    const rows = list.map(({ e }) => {
      const name = prettyName(e.description);
      return `<button type="button" class="item mov tappable" data-act="bill-link" data-id="${esc(e.id)}" aria-label="${esc(`${name}, ${money(e)}. Elegir`)}">
          <div class="avatar" aria-hidden="true">${esc(name.charAt(0) || '·')}</div>
          <div class="mov-text"><span class="mov-name">${esc(name)}</span><span class="mov-meta">${esc(shortDate(e.date))}${inTrip.has(e.id) ? ` · en ${esc(t.name)}` : ''} · ${esc(subLabel(e))}</span></div>
          <span class="mov-amt">${esc(money(e))}</span></button>`;
    }).join('');
    return `${head(be.picking === 'pay' ? '¿Con qué movimiento lo pagaste?' : '¿Cuál es el cobro?', b.name, true)}
      <div class="sheet-body">
        <p class="note" style="margin:0">${be.picking === 'pay' ? 'Elegí el cobro que pagó esta cuenta. Se usa esa misma compra: no se crea otra.' : 'Elegí la compra que ya está registrada. Esta cuenta queda unida a ella y no se suma otra vez.'}</p>
        ${rows ? `<div class="card">${rows}</div>` : '<div class="card"><div class="item note">No hay compras guardadas en este iPhone para elegir. Abrí el mes del cobro y volvé a intentar.</div></div>'}
      </div>`;
  }
  const actions = b.paid ? `
        <button type="button" class="btn quiet" data-act="bill-unpay" style="width:100%">Marcar como sin pagar</button>` : `
        ${b.link ? '' : `<button type="button" class="btn quiet" data-act="bill-pick" data-mode="link" style="width:100%">Ya está registrado: vincular el cobro</button>`}
        <button type="button" class="btn" data-act="${b.link ? 'bill-paid' : 'bill-pick'}" data-mode="pay" style="width:100%">${b.link ? 'Marcar como pagado' : 'Lo pagué: elegir el movimiento'}</button>
        ${b.link ? '' : '<button type="button" class="link-btn" data-act="bill-paid">Lo pagué fuera de la tarjeta (SINPE, efectivo)</button>'}`;
  return `${head(b.name, `${money(b)} · ${billMeta(b)}`, false)}
      <div class="sheet-body">
        ${b.link && !b.paid ? `<p class="note" style="margin:0">Unido a ${esc(b.linkName || 'un movimiento')}: esa compra ya cuenta, así que esta cuenta no se suma otra vez. Al pagarla solo queda marcada como pagada.</p>` : ''}
        ${!b.link && !b.paid ? '<p class="note" style="margin:0">Mientras no esté pagado se ve como pendiente en el mes en que vence, no como gasto.</p>' : ''}
        ${actions}
        <div class="remove-box">
          ${b.link ? '<button type="button" class="link-btn" data-act="bill-unlink">Desvincular el cobro</button>' : ''}
          <button type="button" class="link-btn" data-act="edit-bill" data-id="${esc(b.id)}">Cambiar nombre, monto o fecha</button>
          <button type="button" class="link-btn danger" data-act="bill-delete">Borrar</button>
          <p class="note">Borrar esta cuenta no toca ninguna compra.</p>
        </div>
      </div>`;
}

/** Links a bill to a purchase that already exists; a trip's bill also puts that purchase in the trip. */
function linkBill(entryId, asPayment) {
  const b = plans.bills.find((x) => x.id === state.billEdit.id);
  const e = knownPurchases().find((x) => x.id === entryId);
  if (!b || !e) return;
  b.link = e.id;
  b.linkName = `${prettyName(e.description)} del ${shortDate(e.date)}`;
  if (asPayment) { b.paid = true; b.paidAt = todayIso(); }
  savePlans();
  state.billEdit = null;
  const tripId = b.owner.startsWith('trip:') ? b.owner.slice(5) : '';
  const t = tripId && tripsOf(state.data).find((x) => x.id === tripId);
  if (t && !t.entries.some((x) => x.id === e.id)) {
    // the same purchase joins the trip (engine), never a copy
    saveTripChoice(e.id, prettyName(e.description), t.id, guessPart(`${b.name} ${e.description}`));
    return;
  }
  showToast(asPayment ? `${b.name}: pagado` : `${b.name}: vinculado`);
  render();
}

// ---------- forms of the plans (saved on the phone, at once) ----------

const PLAN_KINDS = ['bill', 'reserve', 'casaItem', 'split'];

function amountField(f, placeholder) {
  return `
        <label class="lbl" for="f-amount">Monto</label>
        <div class="amount-row">
          <input id="f-amount" class="field" name="amount" inputmode="decimal" autocomplete="off" placeholder="${esc(placeholder)}" value="${esc(f.amount)}">
          <div class="pick-row" role="group" aria-label="Moneda">
            <button type="button" class="pick ${f.currency === 'CRC' ? 'current' : ''}" data-act="seg" data-value="CRC" aria-pressed="${f.currency === 'CRC'}">₡</button>
            <button type="button" class="pick ${f.currency === 'USD' ? 'current' : ''}" data-act="seg" data-value="USD" aria-pressed="${f.currency === 'USD'}">$</button>
          </div>
          <input type="hidden" name="currency" value="${esc(f.currency)}">
        </div>`;
}

/** The months a trip can set money aside in: from this one to the month it ends. */
function reserveMonths(t) {
  const last = cycleOf(t.end);
  const out = [];
  for (let c = state.current; c <= last && out.length < 18; c = addMonths(c, 1)) out.push(c);
  return out;
}

function planFormParts(f) {
  const d = state.data;
  if (f.kind === 'bill') {
    const casa = f.owner === 'casa';
    return {
      title: f.id ? 'Cambiar' : casa ? 'Compra de la mudanza' : 'Algo por pagar',
      sub: casa ? 'Lo que falta comprar o pagar para la casa' : 'Una cuenta del viaje que todavía no pagaste',
      fields: `
        <label class="lbl" for="f-desc">Qué es</label>
        <input id="f-desc" class="field" name="description" maxlength="40" autocomplete="off" placeholder="${casa ? 'Por ejemplo: Refrigeradora' : 'Por ejemplo: Hotel'}" value="${esc(f.description)}">
        ${amountField(f, casa ? 'Por ejemplo: 350,000' : 'Por ejemplo: 1,100')}
        <label class="lbl" for="f-date">${casa ? 'Cuándo lo pensás pagar (opcional)' : 'Cuándo vence'}</label>
        <input id="f-date" class="field" type="date" name="date" value="${esc(f.date)}">
        <p class="note">${casa ? 'Queda en la lista hasta que la marqués como pagada.' : 'Se ve como "pendiente de pagar" en el mes en que vence, no como gasto. Si el cobro ya aparece en tus movimientos, después lo podés vincular.'}</p>`,
      extra: f.id ? '<button type="button" class="link-btn danger" data-act="remove-setting">Borrar</button>' : '',
    };
  }
  if (f.kind === 'reserve') {
    const t = tripsOf(d).find((x) => x.id === f.trip);
    const months = t ? reserveMonths(t) : [];
    return {
      title: 'Apartar para el viaje',
      sub: t ? t.name : '',
      fields: `
        <label class="lbl" for="f-amount">Cuánto, en ${t && t.currency === 'CRC' ? 'colones' : 'dólares'}</label>
        <input id="f-amount" class="field" name="amount" inputmode="decimal" autocomplete="off" placeholder="Por ejemplo: 300" value="${esc(f.amount)}">
        <label class="lbl" for="f-cycle">En qué mes</label>
        <select id="f-cycle" class="field" name="cycle">${months.map((c) => `<option value="${c}" ${c === f.cycle ? 'selected' : ''}>${esc(cap(monthName(c)))} ${c.slice(0, 4)}</option>`).join('')}</select>
        <p class="note">Se ve como "Apartado para viaje" en ese mes. No es un gasto y no se repite solo en otros meses.</p>`,
      extra: f.id ? '<button type="button" class="link-btn danger" data-act="remove-setting">Quitar lo apartado</button>' : '',
    };
  }
  if (f.kind === 'split') {
    const pick = (act, value, label, on) => `<button type="button" class="pick ${on ? 'current' : ''}" data-act="${act}" data-value="${value}" aria-pressed="${on}">${esc(label)}</button>`;
    return {
      title: 'Cómo se divide la casa',
      sub: 'Vale para todos los meses de la casa',
      fields: `
        <div class="pick-row seg-row" role="group" aria-label="Cómo se divide">${SPLIT_MODES.map(([v, l]) => pick('split-mode', v, l, f.mode === v)).join('')}</div>
        <input type="hidden" name="mode" value="${esc(f.mode)}">
        ${f.mode === 'solo' ? '<p class="note">Vos ponés todos los gastos de la casa. No se hace ninguna cuenta con otra persona.</p>' : `
        <label class="lbl" for="f-pays">Qué pone la otra parte</label>
        <input id="f-pays" class="field" name="pays" maxlength="40" autocomplete="off" placeholder="Por ejemplo: el alquiler" value="${esc(f.pays)}">
        ${amountField(f, 'Por mes. 0 si no pone nada')}
        ${f.mode === 'ratio' ? `
        <label class="lbl" for="f-pct">Tu parte, en %</label>
        <input id="f-pct" class="field" name="pct" inputmode="numeric" autocomplete="off" placeholder="Por ejemplo: 60" value="${esc(f.pct)}">
        <p class="note">Por ejemplo, si ganás el 60% de lo que ganan entre los dos, poné 60.</p>` : ''}
        <p class="note">Si te falta para tu parte, la diferencia sale en tu plan del mes como "Para quedar parejos". La app solo hace la cuenta. No mueve plata.</p>`}`,
      extra: '',
    };
  }
  // casaItem
  return {
    title: f.id ? f.name || 'Gasto de la casa' : 'Gasto de la casa',
    sub: `Monto por mes, desde ${monthName(state.cycle)}`,
    fields: `
        <label class="lbl" for="f-name">Nombre</label>
        <input id="f-name" class="field" name="name" maxlength="40" autocomplete="off" placeholder="Por ejemplo: Luz" value="${esc(f.name)}">
        ${amountField(f, 'Por ejemplo: 40,000')}
        <label class="lbl" for="f-match">Categoría que lo suma</label>
        <select id="f-match" class="field" name="match"><option value="">Ninguna por ahora</option>${categoryOptions(d.taxonomy || {}, f.match, { groups: true })}</select>
        <p class="note">Las compras de esa categoría cuentan como gastado de este renglón. Si cambiás el monto, vale desde ${esc(monthName(state.cycle))} en adelante; los meses anteriores quedan igual.</p>`,
    extra: f.id ? `<button type="button" class="link-btn danger" data-act="remove-setting">Quitar desde ${esc(monthName(state.cycle))}</button>` : '',
  };
}

function openPlanForm(kind, key, owner) {
  const d = state.data;
  if (kind === 'bill') {
    const b = plans.bills.find((x) => x.id === key);
    const t = owner && owner.startsWith('trip:') && tripsOf(d).find((x) => x.id === owner.slice(5));
    state.form = b ? { kind, id: b.id, owner: b.owner, description: b.name, amount: typedAmount(b.minor), currency: b.currency, date: b.due || '', error: '' }
      : { kind, id: '', owner, description: '', amount: '', currency: t ? t.currency : 'CRC', date: '', error: '' };
  } else if (kind === 'reserve') {
    const r = plans.reserves.find((x) => x.id === key);
    state.form = r ? { kind, id: r.id, trip: r.trip, amount: typedAmount(r.minor), cycle: r.cycle, error: '' }
      : { kind, id: '', trip: owner, amount: '', cycle: state.current, error: '' };
  } else if (kind === 'split') {
    const sp = plans.casa.split || {};
    state.form = { kind, mode: sp.mode || 'solo', name: sp.name || '', pays: sp.pays || '', amount: sp.minor ? typedAmount(sp.minor) : '', currency: sp.currency || 'CRC', pct: String(sp.myPct || 50), gapTo: sp.gapTo || 'savings', error: '' };
  } else {
    const it = plans.casa.items.find((x) => x.id === key);
    const amount = it ? casaAmount(it, state.cycle) : null;
    state.form = it ? { kind, id: it.id, name: it.name, amount: typedAmount(amount), currency: it.currency, match: it.match || '', error: '' }
      : { kind, id: '', name: '', amount: '', currency: 'CRC', match: '', error: '' };
  }
  renderOverlay();
  if (!key) document.querySelector('#setting-form .field:not([type=hidden])')?.focus();
}

function readPlanForm(form, f) {
  const v = (k) => String(form.get(k) || '').trim();
  const amountOk = (s) => s !== '' && parseTyped(s) !== null && parseTyped(s) > 0;
  if (f.kind === 'bill') {
    Object.assign(f, { description: v('description'), amount: v('amount'), currency: v('currency'), date: v('date') });
    if (!f.description) return { error: 'Escribí qué es.' };
    if (!amountOk(f.amount)) return { error: 'Escribí el monto solo con números, por ejemplo 1,100.' };
    if (f.owner !== 'casa' && !f.date) return { error: 'Elegí cuándo vence, así se ve en el mes que toca.' };
    return {
      done: f.id ? 'Guardado' : 'Agregado',
      local: () => {
        const old = plans.bills.find((x) => x.id === f.id);
        const b = old || { id: newId(), owner: f.owner, link: null, linkName: '', paid: false };
        Object.assign(b, { name: f.description, minor: parseTyped(f.amount), currency: f.currency, due: f.date || null });
        if (!old) plans.bills.push(b);
      },
    };
  }
  if (f.kind === 'reserve') {
    Object.assign(f, { amount: v('amount'), cycle: v('cycle') });
    if (!amountOk(f.amount)) return { error: 'Escribí cuánto, solo con números, por ejemplo 300.' };
    if (!f.cycle) return { error: 'Este viaje ya pasó: no se puede apartar para él.' };
    return {
      done: 'Apartado',
      local: () => {
        const old = plans.reserves.find((x) => x.id === f.id);
        const r = old || { id: newId(), trip: f.trip };
        Object.assign(r, { cycle: f.cycle, minor: parseTyped(f.amount) });
        if (!old) plans.reserves.push(r);
      },
    };
  }
  if (f.kind === 'split') {
    Object.assign(f, splitValues(form));
    if (f.mode === 'solo') return { done: 'Guardado', local: () => { plans.casa.split = { ...(plans.casa.split || {}), mode: 'solo' }; } };
    const minor = f.amount === '' ? 0 : parseTyped(f.amount);
    if (minor === null || minor < 0) return { error: 'Escribí cuánto pone por mes, solo con números, por ejemplo 1,500. Si no pone nada, dejalo vacío.' };
    const pct = Number(f.pct);
    if (f.mode === 'ratio' && !(Number.isInteger(pct) && pct >= 1 && pct <= 99)) return { error: 'Tu parte debe ser un número entero entre 1 y 99.' };
    return {
      done: 'Guardado',
      local: () => { plans.casa.split = { mode: f.mode, pays: f.pays, currency: f.currency, minor, myPct: f.mode === 'ratio' ? pct : 50 }; },
    };
  }
  Object.assign(f, { name: v('name'), amount: v('amount'), currency: v('currency'), match: v('match') });
  if (!f.name) return { error: 'Ponele un nombre.' };
  if (!amountOk(f.amount)) return { error: 'Escribí el monto por mes solo con números, por ejemplo 40,000.' };
  return {
    done: 'Gasto de la casa guardado',
    local: () => {
      const old = plans.casa.items.find((x) => x.id === f.id);
      const it = old || { id: newId(), amounts: {} };
      Object.assign(it, { name: f.name, currency: f.currency, match: f.match });
      it.amounts[state.cycle] = parseTyped(f.amount);
      if (!old) plans.casa.items.push(it);
    },
  };
}

/** The split form as typed so far, so switching a choice keeps what was written. */
function splitValues(form) {
  const v = (k, old) => (form.has(k) ? String(form.get(k) || '').trim() : old);
  const f = state.form;
  return { mode: v('mode', f.mode), name: v('name', f.name), pays: v('pays', f.pays), amount: v('amount', f.amount), currency: v('currency', f.currency), pct: v('pct', f.pct), gapTo: v('gapTo', f.gapTo) };
}

function removePlan(f) {
  if (f.kind === 'bill') plans.bills = plans.bills.filter((x) => x.id !== f.id);
  else if (f.kind === 'reserve') plans.reserves = plans.reserves.filter((x) => x.id !== f.id);
  else {
    const it = plans.casa.items.find((x) => x.id === f.id);
    if (it) {
      // from this month on; the months before keep their amount
      for (const k of Object.keys(it.amounts)) if (k > state.cycle) delete it.amounts[k];
      it.amounts[state.cycle] = null;
      if (!Object.values(it.amounts).some((a) => a !== null)) plans.casa.items = plans.casa.items.filter((x) => x.id !== f.id);
    }
  }
  savePlans();
  state.form = null;
  showToast('Quitado');
  render();
}

// ---------- por reponer: lo que comprás seguido (jabón, papel higiénico...) ----------
// A purchase alone does not say what was in it (one PriceSmart trip can be soap and a pot),
// so she marks it herself: "Lo compré" and, when she notices, "Se acabó". From those dates
// the app learns how long each thing lasts and warns a few days before it runs out. Lives on
// this phone only, apart from the plans, and never changes a purchase or a budget.

const RESTOCK_KEY = 'mg-restock-v1';
const RESTOCK_KINDS = ['restock', 'restockLead'];
const RESTOCK_IDEAS = ['Papel higiénico', 'Jabón de platos', 'Detergente', 'Jabón de baño', 'Pasta de dientes', 'Shampoo', 'Bolsas de basura', 'Desodorante'];
const RESTOCK_UNITS = [['dias', 'días', 1], ['semanas', 'semanas', 7], ['meses', 'meses', 30]];

function loadRestock() {
  try {
    const r = JSON.parse(load(RESTOCK_KEY) || 'null');
    if (r && r.v === 1 && Array.isArray(r.items)) {
      return { v: 1, lead: Number.isInteger(r.lead) ? r.lead : 5, items: r.items.filter((x) => x && x.id && x.name).map((x) => ({ id: x.id, name: String(x.name), guess: Number(x.guess) > 0 ? Number(x.guess) : null, buys: (x.buys || []).filter(isIso).sort(), outs: (x.outs || []).filter(isIso).sort() })) };
    }
  } catch { /* a damaged copy starts empty rather than breaking the app */ }
  return { v: 1, lead: 5, items: [] };
}
function isIso(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s); }
const restock = loadRestock();
const saveRestock = () => save(RESTOCK_KEY, JSON.stringify(restock));

const isoPlus = (iso, days) => new Date((dayNumber(iso) + days) * 86400000).toISOString().slice(0, 10);

/**
 * How long one thing lasts, from her own marks. Each purchase lasts until the "se acabó"
 * that follows it, or else until the next purchase (she buys when it runs out). The last
 * three are averaged, so one odd month does not throw it off. No marks yet: her guess.
 */
function restockDuration(it) {
  const spans = [];
  for (let i = 0; i < it.buys.length; i += 1) {
    const from = it.buys[i];
    const next = it.buys[i + 1] || null;
    const out = it.outs.find((o) => o >= from && (!next || o <= next));
    const to = out || next;
    if (to && dayNumber(to) > dayNumber(from)) spans.push(dayNumber(to) - dayNumber(from));
  }
  const last = spans.slice(-3);
  if (last.length) return { days: Math.round(last.reduce((n, x) => n + x, 0) / last.length), times: spans.length, learned: true };
  return it.guess ? { days: it.guess, times: 0, learned: false } : null;
}

/** Where one thing stands today: run out, should be running out, soon, fine, or not known yet. */
function restockStatus(it, today = todayIso()) {
  const lastBuy = it.buys[it.buys.length - 1] || null;
  const lastOut = it.outs[it.outs.length - 1] || null;
  const dur = restockDuration(it);
  if (lastOut && (!lastBuy || lastOut >= lastBuy)) return { key: 'out', rank: 0, dur, lastBuy, text: `Se acabó el ${shortDate(lastOut)}`, short: 'Se acabó' };
  if (!lastBuy) return { key: 'new', rank: 4, dur, lastBuy, text: 'Marcá "Lo compré" la próxima vez que lo comprés', short: '' };
  if (!dur) return { key: 'learning', rank: 3, dur, lastBuy, text: `Comprado el ${shortDate(lastBuy)} · aprendiendo cuánto dura`, short: '' };
  const end = isoPlus(lastBuy, dur.days);
  const left = dayNumber(end) - dayNumber(today);
  if (left <= 0) return { key: 'due', rank: 1, dur, lastBuy, end, left, text: `Ya se debería estar acabando (más o menos el ${shortDate(end)})`, short: 'Ya casi' };
  if (left <= restock.lead) return { key: 'soon', rank: 2, dur, lastBuy, end, left, text: `Se acaba en ${left === 1 ? '1 día' : `${left} días`} (el ${shortDate(end)})`, short: left === 1 ? 'En 1 día' : `En ${left} días` };
  return { key: 'ok', rank: 3, dur, lastBuy, end, left, text: `Te alcanza hasta el ${shortDate(end)}`, short: '' };
}

function durationText(dur) {
  if (!dur) return '';
  const d = dur.days;
  const words = d >= 60 && d % 30 < 4 ? `${Math.round(d / 30)} meses` : d >= 14 && d % 7 === 0 ? `${d / 7} semanas` : `${d} días`;
  return dur.learned ? `Dura ${words} en promedio (${dur.times === 1 ? '1 vez' : `${dur.times} veces`})` : `Dura más o menos ${words} (lo que pusiste)`;
}

function restockRow(it, st) {
  const tone = st.key === 'out' || st.key === 'due' ? 'warn' : st.key === 'soon' ? 'info' : '';
  return `<button type="button" class="item tappable" style="gap:4px" data-act="open-restock" data-id="${esc(it.id)}" aria-label="${esc(`${it.name}. ${st.text}. Abrir`)}">
          <span class="row"><span style="font-weight:500">${esc(it.name)}</span>${st.short ? `<span class="pill ${tone}" style="padding:3px 9px">${esc(st.short)}</span>` : ''}</span>
          <span class="note">${esc(st.text)}</span>
        </button>`;
}

/** On Inicio, only when something has run out or is about to. */
function restockCard() {
  const due = restock.items.map((it) => ({ it, st: restockStatus(it) })).filter((x) => x.st.rank <= 2).sort((a, b) => a.st.rank - b.st.rank || (a.st.left || 0) - (b.st.left || 0));
  if (!due.length) return '';
  return `<section class="section"><div class="section-head"><h2>Por reponer pronto</h2></div><div class="card">${due.map((x) => restockRow(x.it, x.st)).join('')}</div></section>`;
}

/** In Recurrentes: the whole list, soonest first, and a quick way to start it. */
function restockSection() {
  const rows = restock.items.map((it) => ({ it, st: restockStatus(it) }))
    .sort((a, b) => a.st.rank - b.st.rank || (a.st.end || '9').localeCompare(b.st.end || '9') || a.it.name.localeCompare(b.it.name));
  const have = new Set(restock.items.map((x) => x.name.toLowerCase()));
  const ideas = RESTOCK_IDEAS.filter((n) => !have.has(n.toLowerCase()));
  return `
    <div class="section">
      <div class="group-label"><span>Por reponer</span></div>
      ${rows.length ? `<div class="card">${rows.map((x) => restockRow(x.it, x.st)).join('')}</div>` : '<div class="card pad"><p class="note" style="margin:0;font-size:15px;line-height:21px">Lo que comprás seguido para la casa. Marcás cuándo lo comprás y cuándo se acaba, la app aprende cuánto dura y te avisa unos días antes.</p></div>'}
      ${ideas.length && restock.items.length < 6 ? `<div class="pick-row" role="group" aria-label="Agregar rápido">${ideas.slice(0, 6).map((n) => `<button type="button" class="pick add" data-act="restock-quick" data-name="${esc(n)}">+ ${esc(n)}</button>`).join('')}</div>` : ''}
      <button type="button" class="add-row" data-act="new-restock">+ Algo que comprás seguido</button>
      ${restock.items.length ? `<button type="button" class="link-btn" data-act="edit-restock-lead" style="align-self:center">Te aviso ${restock.lead === 1 ? '1 día' : `${restock.lead} días`} antes · Cambiar</button>` : ''}
    </div>`;
}

function restockSheetHtml() {
  const it = restock.items.find((x) => x.id === state.restockEdit.id);
  if (!it) return '';
  const st = restockStatus(it);
  const today = todayIso();
  const events = [...it.buys.map((d) => ({ d, k: 'buy' })), ...it.outs.map((d) => ({ d, k: 'out' }))].sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : a.k === 'out' ? -1 : 1));
  const remind = st.end ? isoPlus(st.end, -restock.lead) : null;
  return `
    <div class="backdrop" data-act="close-restock"></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div class="sheet-head">
        <div class="sheet-title"><h2 id="sheet-title">${esc(it.name)}</h2><p class="note">${esc(st.text)}</p></div>
        <button type="button" class="icon-btn" data-act="close-restock" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>
      <div class="sheet-body">
        ${st.dur ? `<p class="note" style="margin:0">${esc(durationText(st.dur))}.</p>` : '<p class="note" style="margin:0">Todavía no sé cuánto dura. Con una compra y su "se acabó" (o la compra siguiente) ya lo calculo. Si querés, poné cuánto creés que dura en "Cambiar".</p>'}
        <label class="lbl" for="rs-date">Fecha</label>
        <input id="rs-date" class="field" type="date" value="${today}" max="${today}">
        <button type="button" class="btn" data-act="restock-buy" style="width:100%">Lo compré</button>
        <button type="button" class="btn quiet" data-act="restock-out" style="width:100%">Se acabó</button>
        ${remind && remind > today ? `<button type="button" class="btn quiet" data-act="restock-ics" style="width:100%">Agregar recordatorio al calendario</button>
        <p class="note" style="margin:0">Crea un evento el ${esc(shortDate(remind))} a las 9 a.m. con alerta, para que el iPhone te avise aunque la app esté cerrada. Si después lo comprás antes o después, agregá el nuevo y borrá el viejo del calendario.</p>` : ''}
        ${events.length ? `<div class="group-label" style="margin-top:8px"><span>Historial</span></div>
        <div class="card">${events.slice(0, 6).map((e) => `<div class="item" style="flex-direction:row;justify-content:space-between;align-items:center;padding:10px 0"><span>${e.k === 'buy' ? 'Lo compraste' : 'Se acabó'} · ${esc(dayLabel(e.d))}</span><button type="button" class="link-btn danger" style="min-height:32px" data-act="restock-undo" data-kind="${e.k}" data-date="${e.d}" aria-label="${esc(`Quitar: ${e.k === 'buy' ? 'compra' : 'se acabó'} del ${shortDate(e.d)}`)}">Quitar</button></div>`).join('')}</div>` : ''}
        <div class="remove-box">
          <button type="button" class="link-btn" data-act="edit-restock" data-id="${esc(it.id)}">Cambiar nombre o cuánto dura</button>
          <button type="button" class="link-btn danger" data-act="restock-delete">Borrar de la lista</button>
          <p class="note">Esta lista vive solo en este iPhone. No toca ninguna compra ni presupuesto.</p>
        </div>
      </div>
    </section>`;
}

/** Marks a purchase or "se acabó" on the date in the sheet (today unless she changed it). */
function restockMark(kind) {
  const it = restock.items.find((x) => x.id === state.restockEdit.id);
  if (!it) return;
  const typed = document.getElementById('rs-date')?.value;
  const date = isIso(typed) && typed <= todayIso() ? typed : todayIso();
  const list = kind === 'buy' ? it.buys : it.outs;
  if (!list.includes(date)) { list.push(date); list.sort(); }
  saveRestock();
  state.restockEdit = null;
  const st = restockStatus(it);
  showToast(kind === 'buy' ? (st.end ? `${it.name}: te aviso antes del ${shortDate(st.end)}` : `${it.name}: anotado`) : `${it.name}: se acabó`);
  render();
}

/** A calendar file with one all-day event and a 9 a.m. alert; iOS offers to add it to Calendar. */
function restockIcs(it, remind, end) {
  const d = remind.replace(/-/g, '');
  const next = isoPlus(remind, 1).replace(/-/g, '');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const clean = (s) => String(s).replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, ' ');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//mis-gastos//por reponer//ES', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT', `UID:${it.id}-${d}@mis-gastos`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d}`, `DTEND;VALUE=DATE:${next}`,
    `SUMMARY:${clean(`Comprar ${it.name.toLowerCase()}`)}`, `DESCRIPTION:${clean(`Se te acaba más o menos el ${shortDate(end)}. Desde mis-gastos.`)}`, 'TRANSP:TRANSPARENT',
    'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${clean(`Comprar ${it.name.toLowerCase()}`)}`, 'TRIGGER:PT9H', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}

function restockCalendar() {
  const it = restock.items.find((x) => x.id === state.restockEdit.id);
  const st = it && restockStatus(it);
  if (!st || !st.end) return;
  const remind = isoPlus(st.end, -restock.lead);
  const file = restockIcs(it, remind, st.end);
  const name = `reponer-${it.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.ics`;
  const blob = new Blob([file], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function restockFormParts(f) {
  if (f.kind === 'restockLead') {
    return {
      title: 'Cuándo te aviso',
      sub: 'Para todo lo de la lista',
      fields: `
        <label class="lbl" for="f-lead">Días antes de que se acabe</label>
        <input id="f-lead" class="field" name="lead" inputmode="numeric" autocomplete="off" value="${esc(f.lead)}">
        <p class="note">Desde ese día sale en Inicio como "Por reponer pronto".</p>`,
      extra: '',
    };
  }
  return {
    title: f.id ? 'Cambiar' : 'Algo que comprás seguido',
    sub: 'Para la lista de por reponer',
    fields: `
        <label class="lbl" for="f-name">Qué es</label>
        <input id="f-name" class="field" name="name" maxlength="40" autocomplete="off" placeholder="Por ejemplo: Papel higiénico" value="${esc(f.name)}">
        <label class="lbl" for="f-guess">Cuánto creés que dura (opcional)</label>
        <div class="amount-row">
          <input id="f-guess" class="field" name="guess" inputmode="numeric" autocomplete="off" placeholder="Por ejemplo: 3" value="${esc(f.guess)}">
          <select class="field" name="unit" style="flex:0 0 auto;width:auto" aria-label="Unidad">${RESTOCK_UNITS.map(([v, l]) => `<option value="${v}" ${v === f.unit ? 'selected' : ''}>${l}</option>`).join('')}</select>
        </div>
        <p class="note">Se usa hasta que la app aprenda de tus compras. Después manda lo que de verdad te dura.</p>`,
    extra: '',
  };
}

function openRestockForm(kind, key) {
  if (kind === 'restockLead') state.form = { kind, lead: String(restock.lead), error: '' };
  else {
    const it = restock.items.find((x) => x.id === key);
    const g = it && it.guess;
    const unit = !g ? 'semanas' : g % 30 === 0 ? 'meses' : g % 7 === 0 ? 'semanas' : 'dias';
    const per = RESTOCK_UNITS.find((u) => u[0] === unit)[2];
    state.form = it ? { kind, id: it.id, name: it.name, guess: g ? String(g / per) : '', unit, error: '' } : { kind, id: '', name: '', guess: '', unit: 'semanas', error: '' };
  }
  renderOverlay();
  if (!key) document.querySelector('#setting-form .field:not([type=hidden])')?.focus();
}

function readRestockForm(form, f) {
  const v = (k) => String(form.get(k) || '').trim();
  if (f.kind === 'restockLead') {
    f.lead = v('lead');
    const n = Number(f.lead);
    if (!(Number.isInteger(n) && n >= 0 && n <= 30)) return { error: 'Escribí un número de días entre 0 y 30.' };
    return { done: 'Guardado', local: () => { restock.lead = n; saveRestock(); } };
  }
  Object.assign(f, { name: v('name'), guess: v('guess'), unit: v('unit') || 'semanas' });
  if (!f.name) return { error: 'Escribí qué es.' };
  const taken = restock.items.some((x) => x.id !== f.id && x.name.toLowerCase() === f.name.toLowerCase());
  if (taken) return { error: 'Eso ya está en la lista.' };
  let guess = null;
  if (f.guess) {
    const n = Number(f.guess.replace(',', '.'));
    if (!(n > 0 && n <= 365)) return { error: 'Escribí cuánto dura solo con números, por ejemplo 3. O dejalo vacío.' };
    guess = Math.max(1, Math.round(n * RESTOCK_UNITS.find((u) => u[0] === f.unit)[2]));
  }
  return {
    done: f.id ? 'Guardado' : `${f.name}: en la lista`,
    local: () => {
      const old = restock.items.find((x) => x.id === f.id);
      const it = old || { id: newId(), buys: [], outs: [] };
      Object.assign(it, { name: f.name, guess });
      if (!old) restock.items.push(it);
      saveRestock();
    },
  };
}

/** Taps on the restock list and its sheet. Returns true when the tap was one of them. */
function restockClick(a, act) {
  if (a === 'open-restock') { state.restockEdit = { id: act.dataset.id }; renderOverlay(); return true; }
  if (a === 'close-restock') { state.restockEdit = null; renderOverlay(); return true; }
  if (a === 'new-restock') { openForm('restock'); return true; }
  if (a === 'edit-restock') { const id = act.dataset.id; state.restockEdit = null; openForm('restock', id); return true; }
  if (a === 'edit-restock-lead') { openForm('restockLead'); return true; }
  if (a === 'restock-quick') {
    const name = act.dataset.name;
    if (!restock.items.some((x) => x.name.toLowerCase() === name.toLowerCase())) { restock.items.push({ id: newId(), name, guess: null, buys: [], outs: [] }); saveRestock(); }
    showToast(`${name}: en la lista`);
    render();
    return true;
  }
  if (a === 'restock-buy' || a === 'restock-out') { restockMark(a === 'restock-buy' ? 'buy' : 'out'); return true; }
  if (a === 'restock-ics') { restockCalendar(); return true; }
  if (a === 'restock-undo') {
    const it = restock.items.find((x) => x.id === state.restockEdit.id);
    if (it) {
      const key = act.dataset.kind === 'buy' ? 'buys' : 'outs';
      it[key] = it[key].filter((d) => d !== act.dataset.date);
      saveRestock();
    }
    render();
    renderOverlay();
    return true;
  }
  if (a === 'restock-delete') {
    const it = restock.items.find((x) => x.id === state.restockEdit.id);
    restock.items = restock.items.filter((x) => x !== it);
    saveRestock();
    state.restockEdit = null;
    if (it) showToast(`${it.name}: borrado de la lista`);
    render();
    return true;
  }
  return false;
}

/**
 * Tasa 0 plans from last month that have no cuota in this month yet. A new month starts on
 * the cut day, before the plan's next cuota is charged, so without this the plans would
 * vanish for weeks. Plans still running show what is paid so far; a plan whose last cuota
 * was last month shows once more as finished.
 */
function carriedCuotas(d, shown) {
  const p = state.prev;
  if (!p || p.cycle !== addMonths(d.cycle, -1) || !p.entries) return [];
  const here = new Set(shown.map((r) => r.name));
  const seen = new Set();
  const out = [];
  for (const e of p.entries) {
    if (e.category !== 'Tasa 0') continue;
    const c = cuota(e.description);
    const name = prettyName(e.description);
    if (!c || here.has(name) || seen.has(name)) continue;
    seen.add(name);
    const done = c[0] >= c[1];
    const end = addMonths(p.cycle, c[1] - c[0]);
    const meta = done
      ? `Ya se cobraron las ${c[1]} · la última fue en ${monthName(p.cycle)}`
      : `Van ${c[0]} de ${c[1]} · ${c[0] + 1 === c[1] ? 'la última' : `la ${c[0] + 1}`} todavía no llega${c[0] + 1 === c[1] ? '' : ` · termina en ${monthName(end)}`}`;
    out.push({ name, meta, amount: money(e), pct: Math.round((c[0] / c[1]) * 100), done });
  }
  return out.sort((a, b) => a.done - b.done);
}

function recurrentes(d) {
  const cycle = d.cycle;
  const cuotas = d.entries.filter((e) => e.category === 'Tasa 0').map((e) => {
    const c = cuota(e.description);
    const end = c ? addMonths(cycle, c[1] - c[0]) : null;
    const meta = c ? `Cuota ${c[0]} de ${c[1]} · ${c[0] === c[1] ? 'es la última' : `termina en ${monthName(end)}`}` : 'Cuota';
    return { name: prettyName(e.description), meta, amount: money(e), pct: c ? Math.round((c[0] / c[1]) * 100) : null };
  });
  cuotas.push(...carriedCuotas(d, cuotas));
  const fixedRows = d.entries.filter((e) => e.source === 'fixed').map((e) => `
        <button type="button" class="item tappable" style="gap:6px" data-act="edit-fixed" data-desc="${esc(e.description)}" aria-label="${esc(`${e.description}, ${money(e)}. Cambiar`)}">
          <span class="row"><span style="font-weight:500">${esc(e.description)}</span><b>${esc(money(e))}</b></span>
          <span class="note">${esc(subLabel(e))} · cada mes</span>
        </button>`).join('');
  const fixedSection = `
    <div class="section">
      <div class="group-label"><span>Fijos</span></div>
      ${fixedRows ? `<div class="card">${fixedRows}</div>` : ''}
      <button type="button" class="add-row" data-act="edit-fixed" data-desc="">+ Gasto fijo</button>
    </div>`;

  // subscriptions and services: merge each IVA line into its subscription
  const SUBS = ['Suscripciones', 'Telefono', 'Seguro', 'Indoor'];
  const subs = new Map();
  for (const e of d.entries) {
    if (e.kind !== 'spend' || !SUBS.includes(e.sub) || e.source === 'fixed') continue;
    const base = prettyName(e.description).replace(/^IVA /, '').replace(/\s+(Prfcd\d+|Plan A.*)$/i, '');
    const key = `${base}|${e.currency}`;
    const cur = subs.get(key) || { name: base, currency: e.currency, minor: 0, iva: 0, card: e.card, sub: e.sub, n: 0 };
    if (/^IVA /i.test(prettyName(e.description))) cur.iva += e.minor; else { cur.minor += e.minor; cur.n += 1; }
    subs.set(key, cur);
  }
  const subRows = [...subs.values()].sort((a, b) => a.name.localeCompare(b.name)).map((s) => {
    const fmt = (m) => (s.currency === 'CRC' ? crc(m, { decimals: true }) : usd(m));
    const meta = [s.iva ? `${fmt(s.minor)} + IVA ${fmt(s.iva)}` : s.n > 1 ? `${s.n} cobros este mes` : '', s.sub === 'Telefono' ? 'Teléfono' : '', cardName(s.card)].filter(Boolean).join(' · ');
    return { name: s.name, meta, amount: fmt(s.minor + s.iva), pct: null };
  });

  const group = (title, items) => !items.length ? '' : `
    <div class="section">
      <div class="group-label"><span>${esc(title)}</span></div>
      <div class="card">${items.map((r) => `
        <div class="item" style="gap:6px">
          <div class="row"><span style="font-weight:500">${esc(r.name)}</span><b>${esc(r.amount)}</b></div>
          <span class="note">${esc(r.meta)}</span>
          ${r.pct === null ? '' : `<div class="bar"><i style="width:${r.pct}%"></i></div>`}
        </div>`).join('')}</div>
    </div>`;
  return `
    ${header('Recurrentes', `${cap(monthName(cycle))} · cada mes`)}
    ${restockSection()}
    ${group('Tasa 0', cuotas)}${fixedSection}${group('Suscripciones y servicios', subRows)}
    ${syncLine(d)}`;
}

// ---------- category corrections ----------

const SUB_LABELS = { 'Super Base': 'Súper', Telefono: 'Teléfono', 'Carro Mantenimiento': 'Mantenimiento' };
// Inicio groups by category; Tasa 0 has its own name.
const CAT_LABELS = { 'Tasa 0': 'Tasa 0', SUPER: 'Súper', DIVERSION: 'Diversión' };
/** Categories are stored in capitals (`TRANSPORTE`) and shown as words (`Transporte`). */
const catLabel = (cat) => CAT_LABELS[cat] || cap(cat.toLowerCase());

const ICON_CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
const ICON_BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';

/** The category sheet has two screens: pick one, or (from the button at the top) make one. */
function sheetHtml() {
  const ed = state.edit;
  const taxonomy = (state.data && state.data.taxonomy) || {};
  return `
    <div class="backdrop" data-act="close"></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      ${ed.amounting ? amountScreen(ed) : ed.adding ? newCategoryScreen(ed, taxonomy) : pickScreen(ed, taxonomy)}
    </section>`;
}

function pickScreen(ed, taxonomy) {
  const groups = Object.entries(taxonomy).map(([cat, subs]) => `
    <div class="pick-group">
      <div class="pick-label">${esc(catLabel(cat))}</div>
      <div class="pick-row">${subs.map((sub) => {
        const current = ed.category === cat && ed.sub === sub;
        return `<button type="button" class="pick ${current ? 'current' : ''}" data-act="pick" data-category="${esc(cat)}" data-sub="${esc(sub)}" aria-pressed="${current}">${esc(SUB_LABELS[sub] || sub)}</button>`;
      }).join('')}</div>
    </div>`).join('');
  const head = (note) => `
      <div class="sheet-head">
        <div class="sheet-title">
          <h2 id="sheet-title">${esc(ed.name)}</h2>
          <p class="note">${note}</p>
        </div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>`;
  if (ed.removed) {
    return `${head('Lo quitaste: no cuenta en tus gastos.')}
      <div class="sheet-body">
        <button type="button" class="btn" data-act="restore-entry" style="width:100%">Restaurar este movimiento</button>
      </div>`;
  }
  // one movement, not the whole shop: for a charge that is not yours, a test charge, something paid back to you
  const remove = ed.id ? `
        <div class="remove-box">
          <button type="button" class="link-btn" data-act="edit-amount">Cambiar el monto</button>
          <button type="button" class="link-btn danger" data-act="remove-entry">Quitar este movimiento</button>
          <p class="note">Solo este, no todo el comercio. Deja de contar en tus gastos y lo podés restaurar desde "Quitados".</p>
        </div>` : '';
  return `${head(ed.shop ? 'La categoría vale para todas las compras en este comercio.' : ed.income ? 'Un ingreso que agregaste a mano.' : 'Este movimiento no cambia de categoría aquí.')}
      ${ed.error ? `<p class="pill warn">${esc(ed.error)}</p>` : ''}
      <div class="sheet-body">
        ${tripBox(ed)}
        ${casaBox(ed)}
        ${ed.shop ? `<button type="button" class="add-row" data-act="add-cat">+ Nueva categoría</button>${groups}` : ''}
        ${remove}
      </div>`;
}

/** The amount of one movement: her part of a shared bill, or a charge that came wrong. Its own screen, field at the top. */
function amountScreen(ed) {
  const e = state.data.entries.find((x) => x.id === ed.id);
  if (!e) return pickScreen(ed, state.data.taxonomy || {});
  const changed = e.original !== undefined;
  return `
      <div class="sheet-head">
        <button type="button" class="icon-btn" data-act="back" aria-label="Volver">${ICON_BACK}</button>
        <div class="sheet-title center-title">
          <h2 id="sheet-title">Cambiar el monto</h2>
          <p class="note">${esc(ed.name)}</p>
        </div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>
      <form id="amount-form" class="newcat">
        ${ed.error ? `<p class="pill warn">${esc(ed.error)}</p>` : ''}
        <label class="lbl" for="am-amount">Monto, en ${e.currency === 'CRC' ? 'colones' : 'dólares'}</label>
        <input id="am-amount" class="field" name="amount" inputmode="decimal" autocomplete="off" enterkeyhint="done" value="${esc(ed.amount !== undefined ? ed.amount : typedAmount(e.minor))}">
        <p class="note">Solo cambia esta compra, por ejemplo para dejar tu parte de una cuenta compartida. ${changed ? `BAC cobró ${esc(money({ currency: e.currency, minor: e.original }))}.` : 'El monto que cobró BAC queda guardado y lo podés recuperar.'}</p>
        <button class="btn" type="submit">Guardar</button>
        ${changed ? '<button type="button" class="link-btn danger" data-act="amount-reset">Volver al monto original</button>' : ''}
      </form>`;
}

/** Changes one movement's amount (null = back to what BAC charged). Shown at once; undone with a message if saving fails. */
async function saveAmount(minor, typed) {
  const ed = state.edit;
  const cycle = state.cycle;
  const before = JSON.stringify(state.data);
  const e = state.data.entries.find((x) => x.id === ed.id);
  state.edit = null;
  if (!e) { renderOverlay(); return; }
  const charged = e.original !== undefined ? e.original : e.minor;
  const was = e.minor;
  e.minor = minor === null ? charged : minor;
  if (e.minor === charged) delete e.original; else e.original = charged;
  for (const t of tripsOf(state.data)) {
    for (const x of t.entries) {
      if (x.id !== e.id) continue;
      if (x.value !== null && x.value !== undefined) x.value = x.currency === t.currency ? e.minor : Math.round((x.value * e.minor) / (was || 1));
      x.minor = e.minor;
    }
    tripTotals(t);
  }
  recompute(state.data);
  state.pending += 1;
  showToast(`${ed.name}: ${money(e)}`);
  render();
  let failure = '';
  try {
    const out = await sendCommand({ action: 'editEntry', id: ed.id, amount: minor === null ? '' : typed });
    if (!out.ok) failure = out.error === 'unauthorized' ? 'el código de acceso ya no es válido' : out.error === 'unknown action' ? 'tu conexión todavía no lo permite' : out.error;
  } catch {
    failure = 'no hay conexión';
  }
  state.pending -= 1;
  if (failure) {
    if (state.cycle === cycle) state.data = JSON.parse(before);
    showToast(`No se pudo cambiar el monto de ${ed.name}: ${failure}`, 5000);
    render();
  } else {
    refresh();
  }
}

/** Its own screen, with the fields at the top so the iPhone keyboard never covers them. */
function newCategoryScreen(ed, taxonomy) {
  const cats = Object.keys(taxonomy);
  const chosen = cats.includes(ed.category) ? ed.category : cats[0] || '';
  const chips = cats.map((cat) => `<button type="button" class="pick ${cat === chosen ? 'current' : ''}" data-act="group" data-category="${esc(cat)}" aria-pressed="${cat === chosen}">${esc(catLabel(cat))}</button>`).join('');
  return `
      <div class="sheet-head">
        <button type="button" class="icon-btn" data-act="back" aria-label="Volver a las categorías">${ICON_BACK}</button>
        <div class="sheet-title center-title">
          <h2 id="sheet-title">Nueva categoría</h2>
          <p class="note">Para ${esc(ed.name)}</p>
        </div>
        <button type="button" class="icon-btn" data-act="close" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>
      <form id="newcat-form" class="newcat">
        ${ed.error ? `<p class="pill warn">${esc(ed.error)}</p>` : ''}
        <label class="lbl" for="nc-sub">Nombre</label>
        <input id="nc-sub" class="field" name="sub" maxlength="40" required autocomplete="off" enterkeyhint="done" placeholder="Por ejemplo: Cerámica" value="${esc(ed.newSub || '')}">
        <div class="lbl" id="nc-group-label">Grupo</div>
        <div class="pick-row" role="group" aria-labelledby="nc-group-label">
          ${chips}
          <button type="button" class="pick add ${chosen ? '' : 'current'}" data-act="group" data-category="" aria-pressed="${!chosen}">+ Grupo nuevo</button>
        </div>
        <input type="hidden" id="nc-cat" name="category" value="${esc(chosen)}">
        <input id="nc-new" class="field" name="newcat" maxlength="40" autocomplete="off" placeholder="Nombre del grupo nuevo" aria-label="Nombre del grupo nuevo" ${chosen ? 'hidden' : ''}>
        <button class="btn" type="submit">Crear y usar</button>
      </form>`;
}

/** Same checks as the engine (core newCategory), so the person hears about a problem at once. */
function checkNewCategory(taxonomy, category, sub) {
  const clean = (s) => s.replace(/\s+/g, ' ').trim();
  const cat = clean(category).toUpperCase();
  const s = clean(sub);
  const NAME = /^[^,;/|]{1,40}$/;
  if (!NAME.test(cat) || !NAME.test(s)) return { error: 'El nombre debe tener entre 1 y 40 letras, sin comas ni barras.' };
  if (cat === 'TASA 0') return { error: 'Tasa 0 la asigna el estado de cuenta.' };
  if ((taxonomy[cat] || []).some((e) => e.toLowerCase() === s.toLowerCase())) return { error: 'Esa categoría ya existe.' };
  return { category: cat, sub: s };
}

// ---------- settings: salary and rate, budgets, fixed expenses ----------

/** Minor units as a person would type them back: 180000000 → `1,800,000`, 50650 → `506.5`. */
const typedAmount = (minor) => (minor === null || minor === undefined ? '' : (minor / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }));

/** Same rules as the engine's parseTyped (core/src/money.ts): dots and commas mean the same (1,800,000 · 1.800.000 · 1,800.000 · 506,5). */
function parseTyped(text) {
  const s = String(text).replace(/[₡$\s]/g, '');
  if (!/^\d*([.,]\d+)*$/.test(s) || !/\d/.test(s)) return null;
  const parts = s.split(/[.,]/);
  const rest = parts.slice(1);
  let units = parts[0];
  let cents = '';
  if (rest.length && rest.every((p) => p.length === 3) && units !== '') {
    units += rest.join('');
  } else if (rest.length) {
    cents = rest[rest.length - 1];
    const middle = rest.slice(0, -1);
    if (cents.length > 2 || middle.some((p) => p.length !== 3)) return null;
    units += middle.join('');
  }
  const minor = Number(units || 0) * 100 + Number(cents.padEnd(2, '0') || 0);
  return Number.isSafeInteger(minor) ? minor : null;
}

function categoryOptions(taxonomy, selected, { groups = false, taken = [] } = {}) {
  return Object.entries(taxonomy).map(([cat, subs]) => {
    const opt = (value, label) => (taken.includes(value) && value !== selected ? '' : `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`);
    return `<optgroup label="${esc(catLabel(cat))}">${groups ? opt(cat, `Todo ${catLabel(cat)}`) : ''}${subs.map((s) => opt(`${cat}/${s}`, SUB_LABELS[s] || s)).join('')}</optgroup>`;
  }).join('');
}

function formSheetHtml() {
  const f = state.form;
  const d = state.data;
  const month = cap(monthName(state.cycle));
  let title = '', sub = '', fields = '', extra = '';
  if (RESTOCK_KINDS.includes(f.kind)) {
    ({ title, sub, fields, extra } = restockFormParts(f));
  } else if (PLAN_KINDS.includes(f.kind)) {
    ({ title, sub, fields, extra } = planFormParts(f));
  } else if (f.kind === 'manual') {
    title = 'Agregar';
    sub = 'Algo que no pasó por tu tarjeta';
    const isIncome = f.type === 'ingreso';
    fields = `
        <div class="pick-row seg-row" role="group" aria-label="Tipo">
          <button type="button" class="pick ${isIncome ? '' : 'current'}" data-act="manual-kind" data-value="gasto" aria-pressed="${!isIncome}">Gasto</button>
          <button type="button" class="pick ${isIncome ? 'current' : ''}" data-act="manual-kind" data-value="ingreso" aria-pressed="${isIncome}">Ingreso</button>
          <input type="hidden" name="type" value="${esc(f.type)}">
        </div>
        <label class="lbl" for="f-desc">Qué fue</label>
        <input id="f-desc" class="field" name="description" maxlength="40" autocomplete="off" placeholder="${isIncome ? 'Por ejemplo: Me pagó Ana' : 'Por ejemplo: Cena que pagó Ana'}" value="${esc(f.description)}">
        <label class="lbl" for="f-amount">Monto</label>
        <div class="amount-row">
          <input id="f-amount" class="field" name="amount" inputmode="decimal" autocomplete="off" placeholder="Por ejemplo: 12,500" value="${esc(f.amount)}">
          <div class="pick-row" role="group" aria-label="Moneda">
            <button type="button" class="pick ${f.currency === 'CRC' ? 'current' : ''}" data-act="seg" data-value="CRC" aria-pressed="${f.currency === 'CRC'}">₡</button>
            <button type="button" class="pick ${f.currency === 'USD' ? 'current' : ''}" data-act="seg" data-value="USD" aria-pressed="${f.currency === 'USD'}">$</button>
          </div>
          <input type="hidden" name="currency" value="${esc(f.currency)}">
        </div>
        <label class="lbl" for="f-date">Fecha</label>
        <input id="f-date" class="field" type="date" name="date" value="${esc(f.date)}">
        <div id="f-cat-box" ${isIncome ? 'hidden' : ''} style="display:${isIncome ? 'none' : 'flex'};flex-direction:column;gap:10px">
          <label class="lbl" for="f-cat">Categoría</label>
          <select id="f-cat" class="field" name="category"><option value="">Sin categoría</option>${categoryOptions(d.taxonomy || {}, f.category)}</select>
        </div>
        <p class="note" id="f-manual-note">${isIncome ? 'Se suma a lo que te sobra en el mes de esa fecha.' : 'Cuenta como cualquier otra compra, en el mes de esa fecha.'}</p>`;
  } else if (f.kind === 'trip') {
    title = f.id ? 'Cambiar viaje' : 'Nuevo viaje';
    sub = 'Nombre, fechas y cuánto pensás gastar';
    fields = `
        <label class="lbl" for="f-name">Nombre</label>
        <input id="f-name" class="field" name="name" maxlength="40" autocomplete="off" placeholder="Por ejemplo: Panamá" value="${esc(f.name)}">
        <div class="two-col">
          <div><label class="lbl" for="f-start">Ida</label><input id="f-start" class="field" type="date" name="start" value="${esc(f.start)}"></div>
          <div><label class="lbl" for="f-end">Vuelta</label><input id="f-end" class="field" type="date" name="end" value="${esc(f.end)}"></div>
        </div>
        <label class="lbl" for="f-currency">Presupuesto en</label>
        <select id="f-currency" class="field" name="currency">
          <option value="USD" ${f.currency === 'USD' ? 'selected' : ''}>Dólares</option>
          <option value="CRC" ${f.currency === 'CRC' ? 'selected' : ''}>Colones</option>
        </select>
        <div class="two-col">
          ${TRIP_PARTS.map((p, i) => `<div><label class="lbl" for="f-part-${i}">${esc(p)}</label><input id="f-part-${i}" class="field" name="part-${i}" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(f.parts[i])}"></div>`).join('')}
        </div>
        <p class="note">Dejá vacío lo que no vayás a usar. El presupuesto del viaje es la suma de las partes.</p>`;
    extra = f.id ? '<button type="button" class="link-btn danger" data-act="remove-setting">Borrar este viaje</button>' : '';
  } else if (f.kind === 'savings') {
    title = 'Meta de ahorro';
    sub = 'Lo que querés apartar cada mes';
    fields = `
        <label class="lbl" for="f-amount">Cuánto por mes</label>
        <input id="f-amount" class="field" name="amount" inputmode="decimal" autocomplete="off" placeholder="Por ejemplo: 100" value="${esc(f.amount)}">
        <label class="lbl" for="f-currency">En</label>
        <select id="f-currency" class="field" name="currency">
          <option value="USD" ${f.currency === 'USD' ? 'selected' : ''}>Dólares</option>
          <option value="CRC" ${f.currency === 'CRC' ? 'selected' : ''}>Colones</option>
        </select>
        <p class="note">Se aparta primero: "te sobra" y lo que podés gastar por día ya lo descuentan. Si un mes no alcanza, la app te dice cuánto falta.</p>`;
    extra = f.original ? '<button type="button" class="link-btn danger" data-act="remove-setting">Quitar la meta</button>' : '';
  } else if (f.kind === 'cut') {
    title = 'Día de corte';
    sub = 'El día en que cierra tu estado de cuenta';
    const days = [...Array(28).keys()].map((i) => i + 1);
    fields = `
        <label class="lbl" for="f-day">Mi tarjeta corta</label>
        <select id="f-day" class="field" name="day">
          ${days.map((n) => `<option value="${n}" ${n === f.day ? 'selected' : ''}>El ${n} · mi mes va del ${n + 1} al ${n}</option>`).join('')}
          <option value="31" ${f.day === 31 ? 'selected' : ''}>No sé / meses normales · del 1 al último día</option>
        </select>
        <p class="note">El día de corte es el <b>último</b> día que entra en el estado de cuenta ("fecha de corte"); lo que comprás ese día todavía cuenta en ese mes, y el mes nuevo empieza al día siguiente. Si querés que tu mes <b>empiece</b> el 12, elegí el 11. Si lo cambiás, tus compras se reacomodan solas; no se pierde nada.</p>`;
  } else if (f.kind === 'cycle') {
    title = month;
    sub = 'Salario y tipo de cambio';
    fields = `
        <label class="lbl" for="f-income">Salario del mes, en colones</label>
        <input id="f-income" class="field" name="income" inputmode="numeric" data-whole autocomplete="off" placeholder="Por ejemplo: 1,800,000" value="${esc(f.income)}">
        <label class="lbl" for="f-rate">Tipo de cambio, colones por dólar</label>
        <input id="f-rate" class="field" name="rate" inputmode="decimal" autocomplete="off" placeholder="${d.summary.autoRate ? `Automático: ${(d.summary.autoRate / 100).toFixed(2)}` : 'Por ejemplo: 506'}" value="${esc(f.rate)}">
        <p class="note">${d.summary.autoRate
          ? `Dejalo vacío y se usa el tipo de cambio automático (${rateText(d.summary.autoRate)}), que se actualiza cada día. Escribí uno solo si querés fijarlo para este mes.`
          : 'El tipo de cambio es el que usás para pagar los dólares de la tarjeta.'}</p>`;
  } else if (f.kind === 'budget') {
    const isNew = !f.original;
    title = isNew ? 'Nuevo presupuesto' : f.name;
    sub = isNew ? 'Un límite por mes' : 'Límite por mes';
    const taken = (d.budgets || []).map((b) => b.match);
    fields = `${isNew ? `
        <label class="lbl" for="f-match">Para</label>
        <select id="f-match" class="field" name="match">${categoryOptions(d.taxonomy || {}, f.match, { groups: true, taken })}${taken.includes('Tasa 0') ? '' : '<option value="Tasa 0">Tasa 0 (cuotas)</option>'}</select>` : `<input type="hidden" name="match" value="${esc(f.match)}">`}
        <label class="lbl" for="f-limit">Límite, en colones</label>
        <input id="f-limit" class="field" name="limit" inputmode="numeric" data-whole autocomplete="off" placeholder="Por ejemplo: 100,000" value="${esc(f.limit)}">`;
    extra = isNew ? '' : '<button type="button" class="link-btn danger" data-act="remove-setting">Quitar este presupuesto</button>';
  } else {
    const isNew = !f.original;
    title = isNew ? 'Nuevo gasto fijo' : 'Gasto fijo';
    sub = `Vale desde ${monthName(state.cycle)} en adelante`;
    fields = `
        <label class="lbl" for="f-desc">Nombre</label>
        <input id="f-desc" class="field" name="description" maxlength="40" autocomplete="off" placeholder="Por ejemplo: Alquiler" value="${esc(f.description)}">
        <label class="lbl" for="f-amount">Monto por mes</label>
        <div class="amount-row">
          <input id="f-amount" class="field" name="amount" inputmode="decimal" autocomplete="off" placeholder="Por ejemplo: 250,000" value="${esc(f.amount)}">
          <div class="pick-row" role="group" aria-label="Moneda">
            <button type="button" class="pick ${f.currency === 'CRC' ? 'current' : ''}" data-act="seg" data-value="CRC" aria-pressed="${f.currency === 'CRC'}">₡</button>
            <button type="button" class="pick ${f.currency === 'USD' ? 'current' : ''}" data-act="seg" data-value="USD" aria-pressed="${f.currency === 'USD'}">$</button>
          </div>
          <input type="hidden" name="currency" value="${esc(f.currency)}">
        </div>
        <label class="lbl" for="f-cat">Categoría</label>
        <select id="f-cat" class="field" name="category">${categoryOptions(d.taxonomy || {}, f.category)}</select>`;
    extra = isNew ? '' : `<button type="button" class="link-btn danger" data-act="remove-setting">Quitar desde ${esc(monthName(state.cycle))}</button>`;
  }
  return `
    <div class="backdrop" data-act="close-form"></div>
    <section class="sheet" role="dialog" aria-modal="true" aria-labelledby="form-title">
      <div class="sheet-head">
        <div class="sheet-title">
          <h2 id="form-title">${esc(title)}</h2>
          <p class="note">${esc(sub)}</p>
        </div>
        <button type="button" class="icon-btn" data-act="close-form" aria-label="Cerrar">${ICON_CLOSE}</button>
      </div>
      <form id="setting-form" class="newcat">
        ${f.error ? `<p class="pill warn">${esc(f.error)}</p>` : ''}
        ${fields}
        <button class="btn" type="submit">Guardar</button>
        ${extra}
      </form>
    </section>`;
}

function openForm(kind, key, owner) {
  const d = state.data;
  if (RESTOCK_KINDS.includes(kind)) { openRestockForm(kind, key); return; }
  if (PLAN_KINDS.includes(kind)) { openPlanForm(kind, key, owner); return; }
  if (kind === 'manual') {
    // today when the month on screen is the running one; otherwise that month's last day
    const today = todayIso();
    state.form = { kind, type: 'gasto', description: '', amount: '', currency: 'CRC', date: today >= d.range[0] && today <= d.range[1] ? today : d.range[1], category: '', error: '' };
    renderOverlay();
    document.getElementById('f-desc')?.focus();
    return;
  }
  if (kind === 'trip') {
    const t = tripsOf(d).find((x) => x.id === key);
    state.form = t ? { kind, id: t.id, name: t.name, start: t.start, end: t.end, currency: t.currency, parts: t.parts.map((p) => (p.budget ? typedAmount(p.budget) : '')), error: '' }
      : { kind, id: '', name: '', start: '', end: '', currency: 'USD', parts: TRIP_PARTS.map(() => ''), error: '' };
    renderOverlay();
    if (!t) document.getElementById('f-name')?.focus();
    return;
  }
  if (kind === 'savings') {
    const g = d.summary.savings;
    state.form = { kind, original: !!g, amount: g ? typedAmount(g.minor) : '', currency: g ? g.currency : 'USD', error: '' };
  } else if (kind === 'cut') {
    state.form = { kind, day: d.cutDay || 15, error: '' };
  } else if (kind === 'cycle') {
    // whole colones for the salary (the field takes digits only); the rate may have decimals
    state.form = { kind, income: d.summary.income === null ? '' : Math.round(d.summary.income / 100).toLocaleString('en-US'), // only a rate typed for this very month is shown: an automatic or carried one must not be saved as typed
      rate: (d.summary.rateSource ? d.summary.rateSource === 'typed' : !d.summary.rateFrom) ? typedAmount(d.summary.rate) : '', error: '' };
  } else if (kind === 'budget') {
    const b = (d.budgets || []).find((x) => x.match === key);
    state.form = b ? { kind, original: b.match, match: b.match, name: b.name, limit: Math.round(b.limit / 100).toLocaleString('en-US'), error: '' }
      : { kind, original: '', match: owner || '', name: '', limit: '', error: '' };
  } else {
    const e = d.entries.find((x) => x.source === 'fixed' && x.description === key);
    state.form = e ? { kind, original: e.description, description: e.description, amount: typedAmount(e.minor), currency: e.currency, category: `${e.category}/${e.sub}`, error: '' }
      : { kind, original: '', description: '', amount: '', currency: 'CRC', category: '', error: '' };
  }
  renderOverlay();
  document.querySelector('#setting-form .field:not([type=hidden])')?.focus();
}

/** What the form holds now, as the command the engine expects, or an error to show. */
function readForm(form) {
  const f = state.form;
  const v = (k) => String(form.get(k) || '').trim();
  const amountOk = (s) => s !== '' && parseTyped(s) !== null && parseTyped(s) > 0;
  if (RESTOCK_KINDS.includes(f.kind)) return readRestockForm(form, f);
  if (PLAN_KINDS.includes(f.kind)) return readPlanForm(form, f);
  if (f.kind === 'manual') {
    Object.assign(f, { type: v('type'), description: v('description'), amount: v('amount'), currency: v('currency'), date: v('date'), category: v('category') });
    if (!f.description) return { error: 'Escribí qué fue.' };
    if (!amountOk(f.amount)) return { error: 'Escribí el monto solo con números, por ejemplo 12,500.' };
    if (!f.date) return { error: 'Elegí la fecha.' };
    const [category = '', sub = ''] = f.type === 'gasto' && f.category ? f.category.split('/') : [];
    return { payload: { action: 'addManual', kind: f.type, description: f.description, date: f.date, currency: f.currency, amount: f.amount, category, sub }, done: f.type === 'ingreso' ? 'Ingreso agregado' : 'Gasto agregado' };
  }
  if (f.kind === 'trip') {
    Object.assign(f, { name: v('name'), start: v('start'), end: v('end'), currency: v('currency'), parts: TRIP_PARTS.map((_, i) => v(`part-${i}`)) });
    if (!f.name) return { error: 'Ponele un nombre al viaje.' };
    if (!f.start || !f.end) return { error: 'Elegí la fecha de ida y la de vuelta.' };
    if (f.end < f.start) return { error: 'La vuelta no puede ser antes de la ida.' };
    const bad = f.parts.findIndex((p) => p !== '' && (parseTyped(p) === null || parseTyped(p) < 0));
    if (bad >= 0) return { error: `No entendí el monto de ${TRIP_PARTS[bad]}. Escribilo solo con números, por ejemplo 300.` };
    return { payload: { action: 'setTrip', id: f.id, name: f.name, start: f.start, end: f.end, currency: f.currency, budgets: Object.fromEntries(TRIP_PARTS.map((p, i) => [p, f.parts[i]])) }, done: 'Viaje guardado' };
  }
  if (f.kind === 'savings') {
    Object.assign(f, { amount: v('amount'), currency: v('currency') });
    if (!amountOk(f.amount)) return { error: 'Escribí cuánto querés ahorrar por mes, solo con números, por ejemplo 100.' };
    return { payload: { action: 'setSavings', currency: f.currency, amount: f.amount }, done: 'Meta guardada' };
  }
  if (f.kind === 'cut') {
    f.day = Number(v('day'));
    return { payload: { action: 'setCutDay', day: f.day }, done: 'Día de corte guardado' };
  }
  if (f.kind === 'cycle') {
    Object.assign(f, { income: v('income'), rate: v('rate') });
    if (f.income !== '' && parseTyped(f.income) === null) return { error: 'No entendí el salario. Escribilo solo con números, por ejemplo 1,800,000.' };
    const rate = f.rate === '' ? null : parseTyped(f.rate);
    if (f.rate !== '' && (rate === null || rate < 10000 || rate > 200000)) return { error: 'El tipo de cambio debe estar entre 100 y 2,000 colones por dólar.' };
    return { payload: { action: 'setCycle', cycle: state.cycle, income: f.income, rate: f.rate }, done: 'Guardado' };
  }
  if (f.kind === 'budget') {
    Object.assign(f, { match: v('match'), limit: v('limit') });
    if (!f.match) return { error: 'Elegí para qué es el presupuesto.' };
    if (!amountOk(f.limit)) return { error: 'Escribí el límite solo con números, por ejemplo 100,000.' };
    const name = f.name || (f.match.includes('/') ? f.match.split('/')[1] : catLabel(f.match));
    return { payload: { action: 'setBudget', match: f.match, name: SUB_LABELS[name] || name, limit: f.limit }, done: 'Presupuesto guardado' };
  }
  Object.assign(f, { description: v('description'), amount: v('amount'), currency: v('currency'), category: v('category') });
  if (!f.description) return { error: 'Ponele un nombre.' };
  if (!amountOk(f.amount)) return { error: 'Escribí el monto solo con números, por ejemplo 250,000.' };
  if (!f.category) return { error: 'Elegí una categoría.' };
  const [category, sub] = f.category.split('/');
  return { payload: { action: 'setFixed', cycle: state.cycle, description: f.description, original: f.original || f.description, currency: f.currency, amount: f.amount, category, sub }, done: 'Gasto fijo guardado' };
}

function removalOf(f) {
  if (f.kind === 'trip') return { payload: { action: 'removeTrip', id: f.id }, done: 'Viaje borrado' };
  if (f.kind === 'savings') return { payload: { action: 'setSavings', amount: '' }, done: 'Meta quitada' };
  return f.kind === 'budget' ? { payload: { action: 'setBudget', match: f.match, limit: '' }, done: 'Presupuesto quitado' }
    : { payload: { action: 'removeFixed', cycle: state.cycle, description: f.original }, done: 'Gasto fijo quitado' };
}

/** Closes the form, saves in the background, then reloads; on failure the form comes back with the reason. */
/** Totals of a month recomputed on the phone from its own entries, the way the engine does. */
function recompute(d) {
  const s = d.summary;
  const spend = { CRC: 0, USD: 0 };
  for (const e of d.entries) if (e.kind === 'spend') spend[e.currency] += e.minor;
  s.spend = spend;
  s.missing = [...(s.income === null ? ['income'] : []), ...(s.rate === null ? ['rate'] : [])];
  s.usdInCrc = s.rate === null ? null : Math.round((spend.USD * s.rate) / 100);
  s.extraIncome = d.entries.filter((e) => e.kind === 'income').reduce((n, e) => n + crcValue(e, s.rate), 0);
  s.teSobra = s.missing.length ? null : s.income + s.extraIncome - spend.CRC - s.usdInCrc;
  if (s.savings) s.savings.crc = s.savings.currency === 'CRC' ? s.savings.minor : s.rate === null ? null : Math.round((s.savings.minor * s.rate) / 100);
  s.toSpend = s.savings && s.savings.crc !== null && s.teSobra !== null ? s.teSobra - s.savings.crc : null;
  for (const b of d.budgets || []) {
    const keys = b.match.split(';').map((k) => k.trim()).filter(Boolean);
    b.spent = d.entries.filter((e) => e.kind === 'spend' && keys.some((k) => k === e.category || k === `${e.category}/${e.sub}`)).reduce((n, e) => n + crcValue(e, s.rate), 0);
  }
}

/**
 * Shows a setting on the screen before the engine confirms it, so saving feels instant.
 * Returns false for changes the phone cannot work out by itself (the cut day regroups
 * every month). The engine's answer replaces all of this a moment later.
 */
function applyLocally(d, p) {
  const s = d.summary;
  if (p.action === 'setCycle') {
    if (p.cycle !== d.cycle) return false;
    if (p.income === '' && s.income !== null && !s.incomeFrom) return false; // cleared: only the engine knows what carries over
    if (p.income !== '') { s.income = parseTyped(p.income); s.incomeFrom = null; }
    if (p.rate !== '') { s.rate = parseTyped(p.rate); s.rateSource = 'typed'; s.rateFrom = null; }
    else if (s.rateSource === 'typed' && s.autoRate) { s.rate = s.autoRate; s.rateSource = null; } // back to the automatic one; its date comes with the engine's answer
  } else if (p.action === 'addManual') {
    // in another month than the one on screen: nothing to show here
    if (p.date < d.range[0] || p.date > d.range[1]) return false;
    const income = p.kind === 'ingreso';
    d.entries.push({ id: null, date: p.date, description: p.description, card: '', source: 'manual', kind: income ? 'income' : 'spend', currency: p.currency, minor: parseTyped(p.amount), category: p.category, sub: p.sub, shop: null, trip: null, ...(income ? { income: true } : {}) });
  } else if (p.action === 'setTrip') {
    // a new trip shows empty until the engine answers with the purchases that fall in it
    if (!d.trips) return false;
    const old = d.trips.find((t) => t.id === p.id);
    const t = old || { id: '', entries: [], spent: 0, unconverted: 0 };
    if (old && old.currency !== p.currency) return false; // every purchase changes value: the engine's job
    Object.assign(t, { name: p.name, start: p.start, end: p.end, currency: p.currency, parts: TRIP_PARTS.map((name) => ({ name, budget: parseTyped(p.budgets[name] || '') || 0, spent: 0 })) });
    if (!old) d.trips.push(t);
    tripTotals(t);
  } else if (p.action === 'removeTrip') {
    if (!d.trips) return false;
    d.trips = d.trips.filter((t) => t.id !== p.id);
    for (const e of d.entries) if (e.trip === p.id) e.trip = null;
  } else if (p.action === 'setSavings') {
    s.savings = p.amount === '' ? null : { currency: p.currency, minor: parseTyped(p.amount), crc: null };
  } else if (p.action === 'setBudget') {
    d.budgets = (d.budgets || []).filter((b) => b.match !== p.match);
    if (p.limit !== '') d.budgets.push({ name: p.name || p.match, match: p.match, limit: parseTyped(p.limit), spent: 0 });
  } else if (p.action === 'setFixed' || p.action === 'removeFixed') {
    const old = (p.original || p.description).trim().toLowerCase();
    d.entries = d.entries.filter((e) => !(e.source === 'fixed' && e.description.trim().toLowerCase() === old));
    if (p.action === 'setFixed') d.entries.push({ date: d.range[1], description: p.description, card: '', source: 'fixed', kind: 'spend', currency: p.currency, minor: parseTyped(p.amount), category: p.category, sub: p.sub, shop: null });
  } else {
    return false;
  }
  recompute(d);
  return true;
}

async function saveSetting({ payload, done }) {
  const form = state.form;
  state.form = null;
  state.pending += 1;
  // shown at once when the phone can work the change out itself; put back if saving fails
  const cycle = state.cycle;
  const before = state.data && state.data.cycle === cycle ? JSON.stringify(state.data) : null;
  const instant = !!before && applyLocally(state.data, payload);
  if (instant) { showToast(done); render(); }
  else showToast(familyMode() ? 'Guardando… puede tardar un minuto' : 'Guardando…', familyMode() ? INBOX_WAIT_MS + 10000 : 15000);
  let failure = '';
  try {
    const out = await sendCommand(payload);
    if (!out.ok) failure = out.error === 'unauthorized' ? 'El código de acceso ya no es válido.' : out.error;
    else if (out.later) done = 'Guardado. Se va a ver en unos minutos.';
  } catch {
    failure = 'No hay conexión. Probá de nuevo.';
  }
  state.pending -= 1;
  if (failure) {
    if (instant && state.cycle === cycle) { state.data = JSON.parse(before); render(); }
    state.toast = '';
    state.form = { ...form, error: instant ? `No se guardó: ${failure}` : failure };
    renderOverlay();
  } else {
    if (!instant) showToast(done);
    refresh();
  }
}

function renderOverlay() {
  let $o = document.getElementById('overlay');
  if (!$o) { $o = document.createElement('div'); $o.id = 'overlay'; document.body.appendChild($o); }
  $o.innerHTML = (state.edit ? sheetHtml() : state.tripEdit ? tripEntrySheetHtml() : state.billEdit ? billSheetHtml() : state.restockEdit ? restockSheetHtml() : state.form ? formSheetHtml() : state.picking ? filterSheetHtml() : '') + (state.toast ? `<div class="toast" role="status">${esc(state.toast)}</div>` : '');
  document.body.classList.toggle('locked', !!(state.edit || state.tripEdit || state.billEdit || state.restockEdit || state.form || state.picking));
}

/**
 * Shows the change at once and saves in the background (the engine takes a few seconds).
 * If saving fails, the screen goes back to how it was and says so.
 */
/** Removes one movement from the month's count, or puts it back. Shown at once; undone with a message if saving fails. */
async function saveRemoval(remove) {
  const ed = state.edit;
  const cycle = state.cycle;
  const before = JSON.stringify(state.data);
  const entry = state.data.entries.find((e) => e.id === ed.id);
  state.edit = null;
  if (!entry) { renderOverlay(); return; }
  entry.kind = remove ? 'removed' : entry.income ? 'income' : 'spend';
  recompute(state.data);
  state.pending += 1;
  showToast(remove ? `${ed.name}: quitado` : `${ed.name}: restaurado`);
  render();
  let failure = '';
  try {
    const out = await sendCommand({ action: remove ? 'removeEntry' : 'restoreEntry', id: ed.id });
    if (!out.ok) failure = out.error === 'unauthorized' ? 'el código de acceso ya no es válido' : out.error === 'unknown action' ? 'tu conexión todavía no lo permite' : out.error;
  } catch {
    failure = 'no hay conexión';
  }
  state.pending -= 1;
  if (failure) {
    if (state.cycle === cycle) state.data = JSON.parse(before);
    showToast(`No se pudo ${remove ? 'quitar' : 'restaurar'} ${ed.name}: ${failure}`, 5000);
    render();
  } else {
    refresh();
  }
}

async function saveCorrection(category, sub, create = false) {
  const ed = state.edit;
  const cycle = state.cycle;
  const before = JSON.stringify(state.data);
  if (create) (state.data.taxonomy[category] = state.data.taxonomy[category] || []).push(sub);
  for (const e of state.data.entries) if (e.shop === ed.shop) { e.category = category; e.sub = sub; }
  state.edit = null;
  state.pending += 1;
  showToast(`${ed.name} → ${SUB_LABELS[sub] || sub}`);
  render();
  let failure = '';
  try {
    const out = await sendCommand({ action: 'correct', shop: ed.shop, category, sub, ...(create ? { create: true } : {}) });
    if (!out.ok) failure = out.error === 'unauthorized' ? 'el código de acceso ya no es válido' : out.error;
  } catch {
    failure = 'no hay conexión';
  }
  state.pending -= 1;
  if (failure) {
    if (state.cycle === cycle) state.data = JSON.parse(before);
    showToast(`No se guardó ${ed.name}: ${failure}`, 5000);
    render();
  } else {
    refresh(); // budgets and totals come back recalculated
  }
}

let toastTimer = 0;
function showToast(text, ms = 2600) {
  state.toast = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toast = ''; renderOverlay(); }, ms);
  renderOverlay();
}

function setupScreen(message) {
  return `
    <div class="center">
      <h1>mis-gastos</h1>
      <p class="note" style="font-size:15px;line-height:21px">${esc(message || 'Para ver tus datos, pegá tu código de acceso. Está en la página donde conectaste tu correo, o en el correo de configuración.')}</p>
      <form id="token-form" style="display:flex;flex-direction:column;gap:10px">
        <label class="lbl" for="token">Código de acceso</label>
        <input id="token" class="field" name="token" autocomplete="off" autocapitalize="off" spellcheck="false" inputmode="text" required>
        <button class="btn" type="submit">Entrar</button>
      </form>
    </div>`;
}

function render() {
  for (const b of document.querySelectorAll('.tab')) {
    if (b.dataset.tab === state.tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  document.querySelector('.tabbar').hidden = !signedIn() || state.error === 'unauthorized';
  if (!signedIn()) { $screen.innerHTML = setupScreen(); return; }
  if (state.error === 'unauthorized') { $screen.innerHTML = setupScreen('Ese código no funcionó o ya no es válido. Pegá el código actual.'); return; }
  const d = state.data && state.data.cycle === state.cycle ? state.data : null;
  if (!d && state.error === 'nodata') {
    // keeps the month arrows, so a month with nothing in it is not a dead end
    $screen.innerHTML = `${header(cap(monthName(state.cycle)), 'Sin datos')}<section class="card pad"><p class="note" style="font-size:15px;line-height:21px">Todavía no hay nada de este mes. Si acabás de conectar tu correo, esperá un par de minutos.</p><button class="btn" type="button" data-act="retry">Reintentar</button></section>`;
    return;
  }
  if (!d) {
    $screen.innerHTML = state.offline || state.error
      ? `<div class="center"><h1>Sin datos</h1><p class="note">${esc(state.error ? `Error: ${state.error}` : 'No hay conexión y todavía no hay datos guardados de este ciclo.')}</p><button class="btn" type="button" data-act="retry">Reintentar</button></div>`
      : `${header(cap(monthName(state.cycle)), 'Cargando…')}<div class="skeleton"></div><div class="skeleton" style="height:300px"></div>`;
    return;
  }
  const view = { inicio, movimientos, presupuesto, viajes, recurrentes }[state.tab];
  const searching = document.activeElement && document.activeElement.id === 'mov-search' && state.tab === 'movimientos' && state.filter !== 'uncat';
  if (searching && document.getElementById('mov-list')) {
    // she is typing in the search box: rebuilding it would drop the keyboard
    document.getElementById('mov-list').innerHTML = movList(d);
    return;
  }
  $screen.innerHTML = view(d);
  // a background refresh must not rebuild the form she is typing in (it would drop her text and the keyboard)
  // nor the restock sheet, whose date she may have just changed
  if (!(state.edit && (state.edit.adding || state.edit.amounting)) && !state.form && !state.restockEdit) renderOverlay();
}

// ---------- events ----------

document.addEventListener('click', (ev) => {
  const tab = ev.target.closest('.tab');
  if (tab) {
    state.tab = tab.dataset.tab;
    state.filter = '';
    state.catFilter = null;
    state.query = '';
    state.trip = null;
    save('mg-tab', state.tab);
    window.scrollTo(0, 0);
    // trips are not of one month: always shown from this month's copy, the freshest one
    if (state.tab === 'viajes' && state.cycle !== state.current) { state.cycle = state.current; refresh(); return; }
    render();
    return;
  }
  const act = ev.target.closest('[data-act]');
  if (!act || act.disabled) return;
  const a = act.dataset.act;
  if (restockClick(a, act)) return;
  if (a === 'copy-code') { copyCode(); return; }
  if (a === 'sync-now') { syncNow(); return; }
  if (a === 'edit') {
    state.edit = { shop: act.dataset.shop, id: act.dataset.id || '', trip: act.dataset.trip || '', income: act.dataset.income === '1', removed: act.dataset.removed === '1', name: act.dataset.name, category: act.dataset.category, sub: act.dataset.sub, error: '' };
    renderOverlay();
    return;
  }
  if (a === 'remove-entry' || a === 'restore-entry') { saveRemoval(a === 'remove-entry'); return; }
  if (a === 'close') { if (!state.saving) { state.edit = null; renderOverlay(); } return; }
  if (a === 'add-cat') { state.edit.adding = true; state.edit.error = ''; renderOverlay(); document.getElementById('nc-sub')?.focus(); return; }
  if (a === 'back') { state.edit.adding = false; state.edit.amounting = false; state.edit.error = ''; renderOverlay(); return; }
  if (a === 'edit-amount') { state.edit.amounting = true; state.edit.error = ''; state.edit.amount = undefined; renderOverlay(); document.getElementById('am-amount')?.select(); return; }
  if (a === 'amount-reset') { saveAmount(null, ''); return; }
  if (a === 'group') {
    // updated in place, not re-rendered, so what she has typed and the keyboard stay put
    for (const chip of document.querySelectorAll('[data-act="group"]')) {
      const on = chip === act;
      chip.classList.toggle('current', on);
      chip.setAttribute('aria-pressed', String(on));
    }
    document.getElementById('nc-cat').value = act.dataset.category;
    const fresh = document.getElementById('nc-new');
    fresh.hidden = act.dataset.category !== '';
    if (!fresh.hidden) fresh.focus();
    return;
  }
  if (a === 'open-trip') {
    state.tab = 'viajes'; state.trip = act.dataset.id; save('mg-tab', state.tab); window.scrollTo(0, 0);
    if (state.cycle !== state.current) { state.cycle = state.current; refresh(); return; }
    render();
    return;
  }
  if (a === 'close-trip') { state.trip = null; render(); window.scrollTo(0, 0); return; }
  if (a === 'edit-trip') { openForm('trip', act.dataset.id); return; }
  if (a === 'trip-entry') { state.tripEdit = { id: act.dataset.id, name: act.dataset.name, part: act.dataset.part }; renderOverlay(); return; }
  if (a === 'close-trip-entry') { state.tripEdit = null; renderOverlay(); return; }
  if (a === 'trip-part') {
    const te = state.tripEdit;
    if (act.dataset.part === te.part) { state.tripEdit = null; renderOverlay(); return; }
    saveTripChoice(te.id, te.name, state.trip, act.dataset.part);
    return;
  }
  if (a === 'casa-in') { saveCasaChoice(state.edit.id, state.edit.name, act.dataset.line); return; }
  if (a === 'casa-out') { saveCasaChoice(state.edit.id, state.edit.name, ''); return; }
  if (a === 'trip-in') { saveTripChoice(state.edit.id, state.edit.name, act.dataset.trip, ''); return; }
  if (a === 'trip-out') { const x = state.tripEdit || state.edit; saveTripChoice(x.id, x.name, '', ''); return; }
  if (a === 'add-manual') { openForm('manual'); return; }
  if (a === 'open-budgets') { state.tab = 'presupuesto'; state.scope = act.dataset.value; save('mg-tab', state.tab); save('mg-scope', state.scope); render(); window.scrollTo(0, 0); return; }
  if (a === 'scope') { state.scope = act.dataset.value; save('mg-scope', state.scope); render(); return; }
  if (a === 'new-bill') { openForm('bill', '', act.dataset.owner); return; }
  if (a === 'edit-bill') { const id = act.dataset.id; state.billEdit = null; openForm('bill', id); return; }
  if (a === 'new-reserve') { openForm('reserve', '', act.dataset.trip); return; }
  if (a === 'edit-reserve') { openForm('reserve', act.dataset.id); return; }
  if (a === 'edit-casa-item') { openForm('casaItem', act.dataset.id); return; }
  if (a === 'edit-split') { openForm('split'); return; }
  if (a === 'split-mode') {
    const el = document.getElementById('setting-form');
    Object.assign(state.form, splitValues(new FormData(el)), { mode: act.dataset.value }, { error: '' });
    renderOverlay();
    return;
  }
  if (a === 'open-bill') { state.billEdit = { id: act.dataset.id, picking: '' }; renderOverlay(); return; }
  if (a === 'close-bill') { state.billEdit = null; renderOverlay(); return; }
  if (a === 'bill-pick') { state.billEdit.picking = act.dataset.mode; renderOverlay(); return; }
  if (a === 'bill-back') { state.billEdit.picking = ''; renderOverlay(); return; }
  if (a === 'bill-link') { linkBill(act.dataset.id, state.billEdit.picking === 'pay'); return; }
  if (['bill-paid', 'bill-unpay', 'bill-unlink', 'bill-delete'].includes(a)) {
    const b = plans.bills.find((x) => x.id === state.billEdit.id);
    if (b && a === 'bill-paid') { b.paid = true; b.paidAt = todayIso(); }
    if (b && a === 'bill-unpay') { b.paid = false; b.paidAt = null; }
    if (b && a === 'bill-unlink') { b.link = null; b.linkName = ''; b.paid = false; }
    if (b && a === 'bill-delete') plans.bills = plans.bills.filter((x) => x !== b);
    savePlans();
    state.billEdit = null;
    if (b) showToast({ 'bill-paid': `${b.name}: pagado`, 'bill-unpay': `${b.name}: sin pagar`, 'bill-unlink': `${b.name}: desvinculado`, 'bill-delete': `${b.name}: borrado` }[a]);
    render();
    return;
  }
  if (a === 'manual-kind') {
    // switched in place so what she typed and the keyboard stay
    const income = act.dataset.value === 'ingreso';
    for (const b of act.parentElement.querySelectorAll('.pick')) { b.classList.toggle('current', b === act); b.setAttribute('aria-pressed', String(b === act)); }
    act.parentElement.querySelector('input[type=hidden]').value = act.dataset.value;
    const box = document.getElementById('f-cat-box');
    box.hidden = income; box.style.display = income ? 'none' : 'flex';
    document.getElementById('f-desc').placeholder = income ? 'Por ejemplo: Me pagó Ana' : 'Por ejemplo: Cena que pagó Ana';
    document.getElementById('f-manual-note').textContent = income ? 'Se suma a lo que te sobra en el mes de esa fecha.' : 'Cuenta como cualquier otra compra, en el mes de esa fecha.';
    return;
  }
  if (a === 'edit-cycle') { openForm('cycle'); return; }
  if (a === 'edit-cut') { openForm('cut'); return; }
  if (a === 'edit-savings') { openForm('savings'); return; }
  if (a === 'edit-budget') { openForm('budget', act.dataset.match); return; }
  if (a === 'new-budget') { openForm('budget', '', act.dataset.category); return; }
  if (a === 'edit-fixed') { openForm('fixed', act.dataset.desc); return; }
  if (a === 'close-form') { state.form = null; renderOverlay(); return; }
  if (a === 'remove-setting' && PLAN_KINDS.includes(state.form.kind)) { removePlan(state.form); return; }
  if (a === 'remove-setting') { if (state.form.kind === 'trip') state.trip = null; saveSetting(removalOf(state.form)); return; }
  if (a === 'seg') {
    // currency switch, updated in place so the typed amount and the keyboard stay
    for (const b of act.parentElement.children) { b.classList.toggle('current', b === act); b.setAttribute('aria-pressed', String(b === act)); }
    act.closest('.amount-row').querySelector('input[type=hidden]').value = act.dataset.value;
    return;
  }
  if (a === 'review') { state.tab = 'movimientos'; state.filter = 'uncat'; render(); window.scrollTo(0, 0); return; }
  if (a === 'clear-filter') { state.filter = ''; state.catFilter = null; render(); window.scrollTo(0, 0); return; }
  if (a === 'open-filter') { state.picking = true; renderOverlay(); return; }
  if (a === 'close-filter') { state.picking = false; renderOverlay(); return; }
  if (a === 'set-filter') {
    const category = act.dataset.category;
    state.picking = false;
    state.tab = 'movimientos';
    state.filter = category ? '' : 'uncat';
    state.catFilter = category ? { category, sub: act.dataset.sub || null } : null;
    save('mg-tab', state.tab);
    render();
    window.scrollTo(0, 0);
    return;
  }
  if (a === 'pick') {
    if (act.dataset.category === state.edit.category && act.dataset.sub === state.edit.sub) { state.edit = null; renderOverlay(); return; }
    saveCorrection(act.dataset.category, act.dataset.sub);
    return;
  }
  if (a === 'toggle') {
    const cat = act.dataset.cat;
    if (state.open.has(cat)) state.open.delete(cat); else state.open.add(cat);
    render();
    return;
  }
  if (a === 'prev') state.cycle = addMonths(state.cycle, -1);
  if (a === 'next' && state.cycle < state.current) state.cycle = addMonths(state.cycle, 1);
  refresh();
});

document.addEventListener('submit', (ev) => {
  if (ev.target.id === 'newcat-form') {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const checked = checkNewCategory(state.data.taxonomy || {}, String(f.get('category') || f.get('newcat') || ''), String(f.get('sub') || ''));
    if (checked.error) {
      state.edit.error = checked.error;
      state.edit.newSub = String(f.get('sub') || '');
      state.edit.category = String(f.get('category') || '');
      renderOverlay();
      document.getElementById('nc-sub')?.focus();
      return;
    }
    saveCorrection(checked.category, checked.sub, true);
    return;
  }
  if (ev.target.id === 'amount-form') {
    ev.preventDefault();
    const text = String(new FormData(ev.target).get('amount') || '').trim();
    const minor = parseTyped(text);
    if (minor === null || minor <= 0) {
      state.edit.amount = text;
      state.edit.error = minor === 0 ? 'El monto debe ser mayor que cero. Si no querés que cuente, quitá el movimiento.' : 'No entendí el monto. Escribilo solo con números, por ejemplo 12,500.';
      renderOverlay();
      document.getElementById('am-amount')?.focus();
      return;
    }
    saveAmount(minor, text);
    return;
  }
  if (ev.target.id === 'setting-form') {
    ev.preventDefault();
    const read = readForm(new FormData(ev.target));
    if (read.error) { state.form.error = read.error; renderOverlay(); return; }
    if (read.local) { read.local(); savePlans(); state.form = null; showToast(read.done); render(); return; }
    saveSetting(read);
    return;
  }
  if (ev.target.id !== 'token-form') return;
  ev.preventDefault();
  const token = new FormData(ev.target).get('token').toString().replace(/\s+/g, '');
  if (!token) return;
  takeCode(token);
  state.error = null;
  refresh();
});

window.addEventListener('hashchange', () => takeTokenFromLink() && refresh());

// Whole-colón amounts (salary, budget limit): she types digits only and the commas appear.
document.addEventListener('input', (ev) => {
  const el = ev.target;
  if (el.id === 'mov-search') {
    state.query = el.value;
    const list = document.getElementById('mov-list');
    if (list && state.data) list.innerHTML = movList(state.data);
    return;
  }
  if (!el.matches || !el.matches('input[data-whole]')) return;
  const digits = el.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  el.value = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.edit && !state.saving) { state.edit = null; renderOverlay(); }
  if (ev.key === 'Escape' && state.tripEdit) { state.tripEdit = null; renderOverlay(); }
  if (ev.key === 'Escape' && state.billEdit) { state.billEdit = null; renderOverlay(); }
  if (ev.key === 'Escape' && state.form) { state.form = null; renderOverlay(); }
  if (ev.key === 'Escape' && state.picking) { state.picking = false; renderOverlay(); }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    const now = todayCycle();
    if (now !== state.current) { state.current = now; state.cycle = now; }
    refresh();
  }
});

// ---------- start ----------

/** A setup link carries the token in the fragment (#t=…), which is never sent to any server. */
/**
 * A code is either an engine token (64 characters, Melanie's own engine) or a family
 * member's Firebase space (twice as long): with a space alone the app talks only to Firebase.
 */
function takeCode(code) {
  const isSpace = code.length >= 100;
  save(TOKEN_KEY, isSpace ? '' : code);
  save(SPACE_KEY, isSpace ? code : ''); // a token may come with a new space; the engine will say
  state.error = null;
}

function takeTokenFromLink() {
  const m = /[#&][ts]=([A-Za-z0-9_-]{16,})/.exec(location.hash);
  if (!m) return false;
  takeCode(m[1]);
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}

(function start() {
  takeTokenFromLink();
  const savedTab = load('mg-tab');
  if (TABS.includes(savedTab)) state.tab = savedTab;
  if (load('mg-scope') === 'casa') state.scope = 'casa';
  state.current = todayCycle();
  state.cycle = state.current;
  if ('serviceWorker' in navigator) {
    // updateViaCache 'none': check sw.js on GitHub itself, never a cached copy. When a new
    // version takes over, reload once so the new files show without a second reopen.
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!reloaded && navigator.serviceWorker.controller) { reloaded = true; location.reload(); }
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then((reg) => document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); }))
      .catch(() => {});
  }
  refresh();
})();
