import * as F from './features.js';
// Sales call dashboard — vanilla JS, no build step.
// Views: #/ (team overview) → #/agent/:ext (drill-down) → call drawer; #/calls (all calls).
// Live: Server-Sent Events push new calls and agent presence; views refetch within ~300 ms.

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');
const tip = $('#tooltip');

const S = {
  me: null,
  presence: {},
  live: false,
  lastUpdate: 0,
  table: {},          // per-view table state
  drawerId: null,
};

// ---------------------------------------------------------------- formatting
const fmt = {
  n: (v) => Math.round(v || 0).toLocaleString('en-US'),
  pct: (v) => `${(100 * (v || 0)).toFixed(v && v < 0.1 ? 1 : 0)}%`,
  dur(sec) {
    sec = Math.round(sec || 0);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  },
  clock(sec) { sec = Math.max(0, Math.round(sec)); const m = Math.floor(sec / 60), s = sec % 60; return `${m}:${String(s).padStart(2, '0')}`; },
  time: (ms) => ms ? new Date(ms).toLocaleTimeString('en-US', { timeZone: S.me?.timezone, hour: 'numeric', minute: '2-digit' }) : '—',
  dt: (ms) => ms ? new Date(ms).toLocaleString('en-US', { timeZone: S.me?.timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—',
  full: (ms) => ms ? new Date(ms).toLocaleString('en-US', { timeZone: S.me?.timezone, dateStyle: 'full', timeStyle: 'medium' }) : '—',
  phone(e) { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e || ''); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e || '—'); },
  initials: (n) => String(n || '?').split(' ').map(x => x[0]).join('').slice(0, 2).toUpperCase(),
};
const safeUrl = (u) => /^https?:\/\//i.test(u || '') ? u : '';
const OUTCOME = { connected: 'Connected', voicemail: 'Voicemail', no_answer: 'No answer', answered: 'Answered (in)', missed: 'Missed (in)' };
const isAdmin = () => S.me?.role === 'admin';
const outcomeOf = (c) => (c.vm ? 'voicemail' : c.outcome);
const VM_SRC = { auto: 'detected from the transcript', ai: 'detected by AI review', agent: 'marked by the agent', manual: 'set manually' };
const STATE = { talking: 'On a call', dialing: 'Dialing', ringing: 'Ringing', idle: 'Available', busy: 'Busy', offline: 'Offline', unknown: 'No live data' };
const ICON = {
  talking: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1z"/></svg>',
  dialing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  ringing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3a6 6 0 0 0-6 6c0 5-2 6-2 7h16c0-1-2-2-2-7a6 6 0 0 0-6-6zM10 20a2 2 0 0 0 4 0"/></svg>',
  idle: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="12" r="5"/></svg>',
  offline: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><circle cx="12" cy="12" r="6"/></svg>',
};
ICON.busy = ICON.talking; ICON.unknown = ICON.offline;

function statePill(p) {
  const st = p?.state || 'unknown';
  const live = ['talking', 'dialing', 'ringing'].includes(st) && p.since;
  return `<span class="pill ${st}" data-since="${live ? p.since : ''}">${ICON[st] || ''}${STATE[st] || st}${live ? ` <span class="num tm">${fmt.clock((Date.now() - p.since) / 1000)}</span>` : ''}</span>`;
}
function syncPill(s) {
  const label = { synced: 'In GHL', pending: 'Queued', failed: 'Failed', skipped: 'Not sent' }[s] || s;
  return `<span class="pill ${esc(s)}">${esc(label)}</span>`;
}
function delta(cur, prev, { invert = false, pct = false } = {}) {
  if (!prev && !cur) return '<span class="delta flat">—</span>';
  if (!prev) return '<span class="delta flat">new</span>';
  const d = pct ? (cur - prev) * 100 : ((cur - prev) / prev) * 100;
  const good = invert ? d < 0 : d > 0;
  const cls = Math.abs(d) < 0.5 ? 'flat' : good ? 'up' : 'down';
  const arrow = Math.abs(d) < 0.5 ? '→' : d > 0 ? '▲' : '▼';
  return `<span class="delta ${cls}" title="vs previous period">${arrow} ${Math.abs(d).toFixed(pct ? 1 : 0)}${pct ? ' pts' : '%'}</span>`;
}

// ---------------------------------------------------------------- dates & routing
const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: S.me?.timezone });
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const PRESETS = [
  ['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', '7 days'], ['30d', '30 days'], ['month', 'This month'], ['lastmonth', 'Last month'],
];
function presetRange(p) {
  const t = todayStr();
  switch (p) {
    case 'yesterday': return { from: addDays(t, -1), to: addDays(t, -1) };
    case '7d': return { from: addDays(t, -6), to: t };
    case '30d': return { from: addDays(t, -29), to: t };
    case 'month': return { from: t.slice(0, 8) + '01', to: t };
    case 'lastmonth': { const first = t.slice(0, 8) + '01'; const end = addDays(first, -1); return { from: end.slice(0, 8) + '01', to: end }; }
    default: return { from: t, to: t };
  }
}

function route() {
  const h = location.hash.replace(/^#/, '') || '/';
  const [path, qs] = h.split('?');
  const q = new URLSearchParams(qs || '');
  const preset = q.get('range') || (q.get('from') ? 'custom' : 'today');
  const r = preset === 'custom' ? { from: q.get('from') || todayStr(), to: q.get('to') || q.get('from') || todayStr() } : presetRange(preset);
  return { path, q, preset, ...r };
}
function go(path, extra = {}) {
  const r = route();
  const q = new URLSearchParams();
  const preset = extra.range ?? r.preset;
  if (preset === 'custom') { q.set('from', extra.from ?? r.from); q.set('to', extra.to ?? r.to); } else if (preset !== 'today') q.set('range', preset);
  for (const [k, v] of Object.entries(extra)) if (!['range', 'from', 'to'].includes(k) && v != null && v !== '') q.set(k, v);
  location.hash = `#${path}${q.toString() ? '?' + q : ''}`;
}
const rangeQS = (r = route()) => `from=${r.from}&to=${r.to}`;
const rangeLabel = (r = route()) => {
  const p = PRESETS.find(x => x[0] === r.preset);
  if (p) return p[1];
  return r.from === r.to ? r.from : `${r.from} → ${r.to}`;
};

// ---------------------------------------------------------------- api
async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: 'same-origin', ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  if (res.status === 401 && !path.includes('/login')) { S.me = null; renderLogin(); throw new Error('login required'); }
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || res.statusText);
  return d;
}

// ---------------------------------------------------------------- live stream
let es = null, refreshTimer = null;
function connectStream() {
  if (es) es.close();
  es = new EventSource('/api/stream');
  es.onopen = () => { S.live = true; paintLive(); };
  es.onerror = () => { S.live = false; paintLive(); };
  es.addEventListener('presence', (e) => { S.presence = JSON.parse(e.data); paintPresence(); F.onPresence(); });
  es.addEventListener('call', () => scheduleRefresh());
  es.addEventListener('analysis', (e) => { const d = JSON.parse(e.data); if (S.drawerId && +S.drawerId === d.call_id) openDrawer(S.drawerId, true); if (route().path.startsWith('/coaching')) scheduleRefresh(1500); });
  es.addEventListener('report', () => { const p = route().path; if (p.startsWith('/coaching') || p.startsWith('/report')) scheduleRefresh(200); });
  es.addEventListener('disposition', (e) => { F.onDisposition(JSON.parse(e.data)); const p = route().path; if (['/tv', '/me', '/'].includes(p)) scheduleRefresh(400); });
  es.addEventListener('queue', () => { if (route().path === '/dial' || route().path === '/me') scheduleRefresh(150); });
  es.addEventListener('followup', () => { if (route().path === '/me') scheduleRefresh(300); });
}
// Hidden tabs don't refresh; they catch up once when shown. Only one refresh runs at a time,
// and changes that arrive mid-refresh trigger exactly one more.
let stale = false, loading = false, again = false;
function scheduleRefresh(ms = 300) {
  if (document.hidden && route().path !== '/tv') { stale = true; return; }
  clearTimeout(refreshTimer); refreshTimer = setTimeout(quietLoad, ms);
}
async function quietLoad() {
  if (loading) { again = true; return; }
  loading = true;
  try { await loadView({ quiet: true }); } finally { loading = false; if (again) { again = false; scheduleRefresh(150); } }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && stale && S.me) { stale = false; scheduleRefresh(50); } });
setInterval(() => { if (!S.live && S.me) scheduleRefresh(0); }, 30000); // fallback if the stream drops
setInterval(() => { // tick live timers
  document.querySelectorAll('[data-since]').forEach(el => {
    const s = +el.dataset.since; const tm = el.querySelector('.tm'); if (s && tm) tm.textContent = fmt.clock((Date.now() - s) / 1000);
  });
  const u = $('#updated'); if (u && S.lastUpdate) { const s = Math.round((Date.now() - S.lastUpdate) / 1000); u.textContent = `Updated ${s < 5 ? 'just now' : s + 's ago'}`; }
}, 1000);
function paintLive() { const el = $('#live'); if (el) { el.classList.toggle('on', S.live); el.querySelector('span').textContent = S.live ? 'Live' : 'Reconnecting…'; } }
function paintPresence() {
  document.querySelectorAll('[data-presence]').forEach(el => {
    const ext = el.dataset.presence; const p = S.presence[ext] || { state: 'unknown' };
    el.innerHTML = statePill(p);
    const tile = el.closest('.agent-tile, .agent-head');
    if (tile) { tile.className = tile.className.replace(/\bst-\w+/g, '') + ` st-${p.state}`; const nb = tile.querySelector('.livenum'); if (nb) nb.textContent = p.number ? `${p.number}${p.name ? ' · ' + p.name : ''}` : ''; }
  });
  const c = $('#oncount'); if (c) c.textContent = Object.values(S.presence).filter(p => p.state === 'talking').length;
}

// ---------------------------------------------------------------- shell
function shell() {
  const r = route();
  if (r.path === '/tv') { app.innerHTML = '<main id="main" class="tv"></main><div id="drawer-root"></div>'; return; }
  const rq = r.preset === 'custom' ? `from=${r.from}&to=${r.to}` : r.preset !== 'today' ? `range=${r.preset}` : '';
  const role = S.me?.role;
  const links = role === 'agent'
    ? [['/me', 'My Day'], ['/dial', 'Dialer'], ['/library', 'Best calls'], [`/agent/${S.me.ext}`, 'My calls']]
    : [['/', 'Team'], ['/owner', 'Owner'], ['/calls', 'All calls'], ['/coaching', 'Coaching'], ['/library', 'Best calls'], ['/ramp', 'New hires'], ['/numbers', 'Caller IDs'], ['/compliance', 'Compliance'],
       ...(S.me?.ext ? [['/dial', 'Dialer']] : []), ...(role === 'admin' ? [['/review', '★ Review'], ['/settings', 'Settings']] : [])];
  const active = (path) => path === '/' ? (r.path === '/' || r.path === '') : r.path.startsWith(path) || (path === '/coaching' && r.path.startsWith('/report'));
  const noRange = ['/me', '/dial', '/library', '/ramp', '/numbers', '/compliance', '/settings', '/review'].some(x => r.path.startsWith(x)) || r.path.startsWith('/report');
  app.innerHTML = `
  <header class="topbar">
    <div class="brand"><span class="logo">${ICON.talking.replace('currentColor', '#fff').replace('<svg', '<svg width="16" height="16"')}</span>${esc(S.me?.brand || 'Sales')} <span class="tiny" style="font-weight:500">Sales</span></div>
    <nav class="nav">${links.map(([path, label]) => `<a href="#${path}${rq ? '?' + rq : ''}" class="${active(path) ? 'active' : ''}">${label}</a>`).join('')}</nav>
    <div class="spacer"></div>
    <span id="live" class="live ${S.live ? 'on' : ''}"><i class="dot"></i><span>${S.live ? 'Live' : 'Connecting…'}</span></span>
    <span class="tiny">${esc(S.me?.name || S.me?.user || '')}</span>
    <button class="btn small" id="logout">Sign out</button>
  </header>
  ${S.me?.demo ? '<div class="banner">Demo mode — sample data and simulated live status.</div>' : ''}
  ${S.me && !S.me.ghlConfigured && !S.me.demo ? '<div class="banner">GoHighLevel isn\'t configured yet — calls are being stored but not pushed to GHL.</div>' : ''}
  <div class="filters" ${noRange ? 'hidden' : ''}>
    <div class="seg" id="presets">${PRESETS.map(([k, l]) => `<button data-p="${k}" class="${r.preset === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div class="daterange"><input type="date" id="from" value="${r.from}" aria-label="From"> <span class="tiny">to</span> <input type="date" id="to" value="${r.to}" aria-label="To"></div>
    <span class="updated" id="updated"></span>
  </div>
  <main id="main"><div class="empty">Loading…</div></main>
  <div id="drawer-root"></div>`;
  $('#logout').onclick = async () => { await api('/api/logout', { method: 'POST' }).catch(() => {}); es?.close(); S.me = null; renderLogin(); };
  $('#presets').onclick = (e) => { const b = e.target.closest('button'); if (b) go(r.path, { range: b.dataset.p }); };
  const onDate = () => go(r.path, { range: 'custom', from: $('#from').value, to: $('#to').value });
  $('#from').onchange = onDate; $('#to').onchange = onDate;
}

// ---------------------------------------------------------------- tooltip
function showTip(html, x, y) {
  tip.innerHTML = html; tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let left = x + 14, top = y - h - 10;
  if (left + w > innerWidth - 8) left = x - w - 14;
  if (top < 8) top = y + 16;
  tip.style.left = left + 'px'; tip.style.top = top + 'px';
}
const hideTip = () => { tip.hidden = true; };

// ---------------------------------------------------------------- charts (SVG)
function niceMax(v) { // max that splits into 4 round steps
  const raw = Math.max(1, v) / 4, p = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / p;
  return 4 * (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/** Line chart: same-unit series over categorical x. Crosshair + tooltip, click to drill. */
function lineChart(el, { points, series, height = 230, onClick, hint, max: fixedMax }) {
  const W = Math.max(320, el.clientWidth), H = height, m = { t: 12, r: 16, b: 26, l: 40 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const max = fixedMax || niceMax(Math.max(1, ...points.flatMap(p => series.map(s => p[s.key]))));
  const x = (i) => m.l + (points.length === 1 ? iw / 2 : (i / (points.length - 1)) * iw);
  const y = (v) => m.t + ih - (v / max) * ih;
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  const every = Math.ceil(points.length / Math.max(2, Math.floor(iw / 56)));
  let svg = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(series.map(s => s.label).join(' and '))} trend">`;
  for (const t of ticks) svg += `<line class="gridline" x1="${m.l}" x2="${m.l + iw}" y1="${y(t)}" y2="${y(t)}"/><text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end">${fmt.n(t)}</text>`;
  points.forEach((p, i) => { if (i % every === 0 || i === points.length - 1) svg += `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(p.label)}</text>`; });
  for (const s of series) {
    const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[s.key]).toFixed(1)}`).join('');
    svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    if (points.length <= 31) points.forEach((p, i) => { svg += `<circle cx="${x(i)}" cy="${y(p[s.key])}" r="3" fill="${s.color}" stroke="var(--surface-1)" stroke-width="2"/>`; });
      }
  svg += `<line id="xh" class="axis" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden" stroke-dasharray="3 3"/>`;
  svg += `<rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent" style="cursor:${onClick ? 'pointer' : 'default'}"/></svg>`;
  el.innerHTML = `<div class="chart">${svg}</div>`;
  const svgEl = el.querySelector('svg'), xh = el.querySelector('#xh'), hit = el.querySelector('rect');
  const idxAt = (evt) => { const b = svgEl.getBoundingClientRect(); const px = ((evt.clientX - b.left) / b.width) * W; return Math.max(0, Math.min(points.length - 1, Math.round(((px - m.l) / iw) * (points.length - 1)))); };
  hit.onmousemove = (evt) => {
    const i = idxAt(evt), p = points[i];
    xh.setAttribute('x1', x(i)); xh.setAttribute('x2', x(i)); xh.setAttribute('visibility', 'visible');
    const rows = series.map(s => `<div class="row"><span><i style="background:${s.color}"></i>${esc(s.label)}</span><b class="num">${fmt.n(p[s.key])}</b></div>`).join('');
    const rate = p.dials ? `<div class="row"><span>Connect rate</span><b class="num">${fmt.pct(p.connects / p.dials)}</b></div>` : p.extra || '';
    showTip(`<div class="t">${esc(p.tipLabel || p.label)}</div>${rows}${rate}${onClick ? `<div class="hint">${esc(hint || 'Click to drill in')}</div>` : ''}`, evt.clientX, evt.clientY);
  };
  hit.onmouseleave = () => { xh.setAttribute('visibility', 'hidden'); hideTip(); };
  if (onClick) hit.onclick = (evt) => { hideTip(); onClick(points[idxAt(evt)]); };
}

/** Grouped vertical bars (e.g., dials & connects by hour). */
function barChart(el, { points, series, height = 220, onClick, hint }) {
  const W = Math.max(320, el.clientWidth), H = height, m = { t: 10, r: 8, b: 26, l: 40 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const max = niceMax(Math.max(1, ...points.flatMap(p => series.map(s => p[s.key]))));
  const band = iw / points.length, gap = 2, inner = Math.min(46, band * 0.78);
  const bw = Math.max(3, (inner - gap * (series.length - 1)) / series.length);
  const y = (v) => m.t + ih - (v / max) * ih;
  let svg = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(series.map(s => s.label).join(' and '))} by group">`;
  for (const t of [0, max / 4, max / 2, (3 * max) / 4, max]) svg += `<line class="gridline" x1="${m.l}" x2="${m.l + iw}" y1="${y(t)}" y2="${y(t)}"/><text x="${m.l - 8}" y="${y(t) + 4}" text-anchor="end">${fmt.n(t)}</text>`;
  points.forEach((p, i) => {
    const gx = m.l + i * band + (band - inner) / 2;
    series.forEach((s, j) => {
      const v = p[s.key]; if (!v) return;
      const h = Math.max(2, (v / max) * ih), bx = gx + j * (bw + gap), by = m.t + ih - h, r = Math.min(4, bw / 2, h);
      svg += `<path d="M${bx},${by + h}V${by + r}Q${bx},${by} ${bx + r},${by}H${bx + bw - r}Q${bx + bw},${by} ${bx + bw},${by + r}V${by + h}Z" fill="${s.color}"/>`;
    });
    svg += `<text x="${m.l + i * band + band / 2}" y="${H - 6}" text-anchor="middle">${esc(p.label)}</text>`;
    svg += `<rect data-i="${i}" x="${m.l + i * band}" y="${m.t}" width="${band}" height="${ih}" fill="transparent" style="cursor:${onClick ? 'pointer' : 'default'}"/>`;
  });
  svg += `<line class="axis" x1="${m.l}" x2="${m.l + iw}" y1="${m.t + ih}" y2="${m.t + ih}"/></svg>`;
  el.innerHTML = `<div class="chart">${svg}</div>`;
  el.querySelectorAll('rect[data-i]').forEach(r => {
    const p = points[+r.dataset.i];
    r.onmousemove = (evt) => {
      const rows = series.map(s => `<div class="row"><span><i style="background:${s.color}"></i>${esc(s.label)}</span><b class="num">${fmt.n(p[s.key])}</b></div>`).join('');
      const rate = p.dials ? `<div class="row"><span>Connect rate</span><b class="num">${fmt.pct(p.connects / p.dials)}</b></div>` : '';
      showTip(`<div class="t">${esc(p.tipLabel || p.label)}</div>${rows}${rate}${onClick ? `<div class="hint">${esc(hint || 'Click to see these calls')}</div>` : ''}`, evt.clientX, evt.clientY);
      r.setAttribute('fill', 'color-mix(in srgb, var(--text-primary) 5%, transparent)');
    };
    r.onmouseleave = () => { hideTip(); r.setAttribute('fill', 'transparent'); };
    if (onClick) r.onclick = () => { hideTip(); onClick(p); };
  });
}

/** Horizontal bars, single series (talk-time distribution). */
function hbars(el, items, { color = 'var(--series-1)', onClick, labelWidth = 78 } = {}) {
  const max = Math.max(1, ...items.map(i => i.n)), total = items.reduce((s, i) => s + i.n, 0) || 1;
  el.innerHTML = items.map((it, i) => `
    <div data-i="${i}" style="display:grid;grid-template-columns:${labelWidth}px 1fr 64px;gap:10px;align-items:center;padding:5px 0;${onClick ? 'cursor:pointer' : ''}">
      <span class="tiny">${esc(it.label)}</span>
      <span style="height:14px;background:var(--grid);border-radius:4px;overflow:hidden"><i style="display:block;height:100%;width:${(it.n / max) * 100}%;background:${it.color || color};border-radius:0 4px 4px 0"></i></span>
      <span class="num" style="text-align:right">${fmt.n(it.n)} <span class="tiny">${fmt.pct(it.n / total)}</span></span>
    </div>`).join('');
  if (onClick) el.querySelectorAll('[data-i]').forEach(r => r.onclick = () => onClick(items[+r.dataset.i]));
}

const SERIES = [
  { key: 'dials', label: 'Dials', color: 'var(--series-1)' },
  { key: 'connects', label: 'Connects', color: 'var(--series-2)' },
  { key: 'conversations', label: 'Conversations', color: 'var(--series-3)' },
];
const legend = (ss) => `<div class="legend">${ss.map(s => `<span><i style="background:${s.color}"></i>${s.label}</span>`).join('')}</div>`;

// ---------------------------------------------------------------- KPI tiles
function kpi(label, value, meta, onclickAttr) {
  return `<div class="card kpi" ${onclickAttr ? `data-go="${esc(onclickAttr)}" tabindex="0" role="link"` : ''}><div class="label">${label}</div><div class="value num">${value}</div><div class="meta">${meta || ''}</div></div>`;
}
function bindGo(root) {
  root.querySelectorAll('[data-go]').forEach(el => {
    const fire = () => { const [path, qs] = el.dataset.go.split('?'); go(path, Object.fromEntries(new URLSearchParams(qs || ''))); };
    el.onclick = fire; el.onkeydown = (e) => { if (e.key === 'Enter') fire(); };
  });
}

// ---------------------------------------------------------------- views
async function loadView({ quiet = false } = {}) {
  const r = route();
  const main = $('#main'); if (!main) return;
  const scroll = scrollY;
  try {
    if (r.path === '/' || r.path === '') { if (S.me.role === 'agent') return go('/me'); await viewTeam(main, r, quiet); }
    else if (F.VIEWS[r.path.split('/')[1]]) await F.VIEWS[r.path.split('/')[1]](main, r, quiet);
    else if (r.path.startsWith('/agent/')) await viewAgent(main, r, decodeURIComponent(r.path.split('/')[2]), quiet);
    else if (r.path.startsWith('/calls')) await viewCalls(main, r, quiet);
    else if (r.path.startsWith('/coaching')) await viewCoaching(main, r, quiet);
    else if (r.path.startsWith('/report/')) await viewReport(main, r, r.path.split('/')[2]);
    else if (r.path.startsWith('/call/')) { go('/calls'); openDrawer(r.path.split('/')[2]); return; }
    S.lastUpdate = Date.now();
    if (quiet) scrollTo(0, scroll);
    if (S.drawerId && quiet) openDrawer(S.drawerId, true);
  } catch (e) {
    if (e.message === 'Not allowed for your role' && !loadView._recheck) {
      loadView._recheck = true;                       // our role may have changed since the page loaded
      try { const me = await api('/api/me'); if (me.role !== S.me.role) { S.me = me; shell(); return loadView(); } } finally { setTimeout(() => { loadView._recheck = false; }, 5000); }
    }
    if (e.message !== 'login required') main.innerHTML = `<div class="empty">Couldn't load: ${esc(e.message)}</div>`;
  }
}

async function viewTeam(main, r, quiet) {
  const d = await api(`/api/overview?${rangeQS(r)}`);
  const t = d.totals, p = d.prev;
  const ts = (S.table.team ||= { sort: 'dials', dir: 'desc' });
  const agents = [...d.agents].sort((a, b) => {
    const k = ts.sort; const av = k === 'name' ? a.name : a[k], bv = k === 'name' ? b.name : b[k];
    return (av > bv ? 1 : av < bv ? -1 : 0) * (ts.dir === 'asc' ? 1 : -1);
  });
  const maxDials = Math.max(1, ...agents.map(a => a.dials));
  const failed = d.sync.failed || 0, pending = d.sync.pending || 0;
  const cols = [
    ['name', 'Agent'], ['presence', 'Now', true], ['dials', 'Dials'], ['connects', 'Connects'], ['connectRate', 'Connect %'], ['conversations', `Conv. ≥${d.conversationSeconds}s`], ['voicemails', 'Voicemails'],
    ['talkSec', 'Talk time'], ['avgTalkSec', 'Avg talk'], ['dialsPerHour', 'Dials / hr'], ['inbound', 'Inbound'], ['lastMs', 'Last call'],
  ];
  main.innerHTML = `
    <h1>Team performance</h1>
    <div class="sub">${esc(rangeLabel(r))} · ${agents.length} agents · <span id="oncount">${Object.values(S.presence).filter(x => x.state === 'talking').length}</span> on a call now</div>
    <div class="grid kpis">
      ${kpi('Dials', fmt.n(t.dials), `${delta(t.dials, p.dials)} <span>${fmt.n(t.uniqueNumbers)} unique numbers</span>`, `/calls?direction=outbound`)}
      ${kpi('Connects', fmt.n(t.connects), `${delta(t.connects, p.connects)}`, `/calls?outcome=connected`)}
      ${kpi('Connect rate', fmt.pct(t.connectRate), delta(t.connectRate, p.connectRate, { pct: true }), `/calls?direction=outbound`)}
      ${kpi('Conversations', fmt.n(t.conversations), `${delta(t.conversations, p.conversations)} <span>≥ ${d.conversationSeconds}s talk</span>`, `/calls?outcome=conversation`)}
      ${kpi('Voicemails left', fmt.n(t.voicemails), `${delta(t.voicemails, p.voicemails)} <span>${fmt.pct(t.voicemailRate)} of dials</span>`, `/calls?outcome=voicemail`)}
      ${kpi('Talk time', fmt.dur(t.talkSec), `${delta(t.talkSec, p.talkSec)} <span>avg ${fmt.dur(t.avgTalkSec)}</span>`, `/calls?sort=talk`)}
      ${kpi('Agent inbound', fmt.n(t.inbound), `<span>${fmt.n(t.missed)} missed legs</span>`, `/calls?direction=inbound`)}
      ${kpi('GHL sync', failed ? `${fmt.n(failed)} failed` : pending ? `${fmt.n(pending)} queued` : 'Healthy', `<span>${fmt.n(d.sync.synced || 0)} synced in last 7 days</span>`, failed ? `/calls?ghl=failed` : pending ? `/calls?ghl=pending` : `/calls`)}
      ${kpi('Inbound calls', fmt.n(d.inboundTeam.calls), `${delta(d.inboundTeam.calls, d.prevInboundTeam.calls)} <span>${fmt.n(d.inboundTeam.answered)} answered · ${fmt.n(d.inboundTeam.missed)} missed${d.inboundTeam.calls ? ` · ${fmt.pct(d.inboundTeam.answerRate)} answered` : ''}</span>`, `/calls?direction=inbound`)}
    </div>
    <div class="card" style="margin-bottom:16px">
      <div class="hd"><h2>Live floor</h2><span class="sub">Click an agent to drill in</span></div>
      <div class="bd"><div class="board">
        ${agents.length ? [...agents].sort((a, b) => a.name.localeCompare(b.name)).map(a => {
          const pr = S.presence[a.ext] || a.presence;
          return `<div class="agent-tile st-${pr.state}" data-go="/agent/${esc(a.ext)}">
            <div class="avatar">${fmt.initials(a.name)}<i class="ring"></i></div>
            <div class="who"><div class="nm">${esc(a.name)}</div>
              <div data-presence="${esc(a.ext)}">${statePill(pr)}</div>
              <div class="tiny livenum">${esc(pr.number ? `${pr.number}${pr.name ? ' · ' + pr.name : ''}` : '')}</div></div>
            <div style="text-align:right"><div class="num" style="font-weight:700">${fmt.n(a.dials)}</div><div class="tiny">dials</div></div>
          </div>`; }).join('') : '<div class="empty">No agents yet — calls will appear here as 3CX reports them.</div>'}
      </div></div>
    </div>
    <div class="grid two" style="margin-bottom:16px">
      <div class="card"><div class="hd"><h2>${d.trend.unit === 'hour' ? 'Today by hour' : 'Daily trend'}</h2><span class="sub">${legend(SERIES)}</span></div><div class="bd" id="trend"></div></div>
      <div class="card"><div class="hd"><h2>Best hours to call</h2><span class="sub">${legend(SERIES.slice(0, 2))}</span></div><div class="bd" id="hourly"></div></div>
    </div>
    <div class="card">
      <div class="hd"><h2>Agent leaderboard</h2><span class="sub">Click a row for the agent's full drill-down</span></div>
      <div class="bd tablewrap"><table id="lb">
        <thead><tr>${cols.map(([k, l, nosort]) => `<th data-k="${nosort ? '' : k}" class="${['name', 'presence'].includes(k) ? '' : 'r'}">${l} ${ts.sort === k ? `<span class="arr">${ts.dir === 'asc' ? '▲' : '▼'}</span>` : ''}</th>`).join('')}</tr></thead>
        <tbody>${agents.map(a => `<tr data-go="/agent/${esc(a.ext)}">
          <td><b>${esc(a.name)}</b> <span class="tiny">x${esc(a.ext)}</span></td>
          <td data-presence="${esc(a.ext)}">${statePill(S.presence[a.ext] || a.presence)}</td>
          <td class="r"><div class="bar-cell"><span class="num">${fmt.n(a.dials)}</span><span class="minibar"><i style="width:${(a.dials / maxDials) * 100}%"></i></span></div></td>
          <td class="r num">${fmt.n(a.connects)}</td>
          <td class="r"><div class="bar-cell"><span class="num">${fmt.pct(a.connectRate)}</span><span class="minibar s2"><i style="width:${Math.min(100, a.connectRate * 100 / 0.5)}%"></i></span></div></td>
          <td class="r num">${fmt.n(a.conversations)}</td>
          <td class="r num">${fmt.n(a.voicemails)}</td>
          <td class="r num">${fmt.dur(a.talkSec)}</td>
          <td class="r num">${fmt.dur(a.avgTalkSec)}</td>
          <td class="r num">${a.dialsPerHour ? a.dialsPerHour.toFixed(1) : '—'}</td>
          <td class="r num">${fmt.n(a.inbound)}</td>
          <td class="r num">${a.lastMs ? (r.from === r.to ? fmt.time(a.lastMs) : fmt.dt(a.lastMs)) : '—'}</td>
        </tr>`).join('') || `<tr><td colspan="${cols.length}" class="empty">No calls in this range.</td></tr>`}</tbody>
      </table></div>
    </div>`;
  bindGo(main);
  main.querySelectorAll('#lb th[data-k]').forEach(th => th.onclick = () => {
    const k = th.dataset.k; if (!k) return;
    ts.dir = ts.sort === k && ts.dir === 'desc' ? 'asc' : 'desc'; ts.sort = k; viewTeam(main, r, true);
  });
  const trendPts = d.trend.points.map(pt => ({ ...pt, tipLabel: d.trend.unit === 'hour' ? pt.label : new Date(pt.key + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) }));
  lineChart($('#trend'), {
    points: trendPts, series: SERIES,
    onClick: (pt) => d.trend.unit === 'hour' ? go('/calls', { hour: pt.key }) : go('/', { range: 'custom', from: pt.key, to: pt.key }),
    hint: d.trend.unit === 'hour' ? 'Click to see calls in this hour' : 'Click to open this day',
  });
  barChart($('#hourly'), { points: d.hourly.map(h => ({ ...h, key: h.hour, tipLabel: `${h.label}m hour` })), series: SERIES.slice(0, 2), onClick: (pt) => go('/calls', { hour: pt.hour }) });
}

async function viewAgent(main, r, ext, quiet) {
  const d = await api(`/api/agents/${encodeURIComponent(ext)}?${rangeQS(r)}`);
  const t = d.totals, p = d.prev, a = d.agent, avg = d.teamAvg;
  const pr = S.presence[ext] || d.presence;
  const vs = (cur, team, f = fmt.n) => team ? `<span class="vs">team avg ${f(team)}</span>` : '';
  main.innerHTML = `
    <div class="crumbs">${S.me.role === 'agent' ? '<a href="#/me">My Day</a>' : `<a href="#/?${new URLSearchParams(location.hash.split('?')[1] || '')}">Team</a>`} › ${esc(a.name)}</div>
    <div class="agent-head st-${pr.state}">
      <div class="avatar">${fmt.initials(a.name)}<i class="ring"></i></div>
      <div><h1>${esc(a.name)}</h1><div class="sub">Ext ${esc(a.ext)}${a.email ? ' · ' + esc(a.email) : ''} · ${esc(rangeLabel(r))}</div></div>
      <div data-presence="${esc(ext)}">${statePill(pr)}</div><span class="tiny livenum">${esc(pr.number ? `${pr.number}${pr.name ? ' · ' + pr.name : ''}` : '')}</span>
      <div class="spacer"></div>
      <a class="btn" href="/api/calls.csv?${rangeQS(r)}&agent=${encodeURIComponent(ext)}">Export CSV</a>
    </div>
    <div class="grid kpis">
      ${kpi('Dials', fmt.n(t.dials), `${delta(t.dials, p.dials)} ${vs(t.dials, avg.dials)}`, '')}
      ${kpi('Connects', fmt.n(t.connects), `${delta(t.connects, p.connects)}`, '')}
      ${kpi('Connect rate', fmt.pct(t.connectRate), `${delta(t.connectRate, p.connectRate, { pct: true })} ${vs(t.connectRate, avg.connectRate, fmt.pct)}`, '')}
      ${kpi('Conversations', fmt.n(t.conversations), `${delta(t.conversations, p.conversations)} ${vs(t.conversations, avg.conversations)}`, '')}
      ${kpi('Voicemails left', fmt.n(t.voicemails), `${delta(t.voicemails, p.voicemails)} <span>${fmt.pct(t.voicemailRate)} of dials</span>`, '')}
      ${kpi('Talk time', fmt.dur(t.talkSec), `${delta(t.talkSec, p.talkSec)} ${vs(t.talkSec, avg.talkSec, fmt.dur)}`, '')}
      ${kpi('Avg talk', fmt.dur(t.avgTalkSec), `${vs(t.avgTalkSec, avg.avgTalkSec, fmt.dur)}`, '')}
      ${kpi('Dials / active hr', t.dialsPerHour ? t.dialsPerHour.toFixed(1) : '—', `<span>${t.activeHours} active hours</span>`, '')}
      ${kpi('First → last call', t.firstMs ? `${fmt.time(t.firstMs)}` : '—', t.lastMs ? `<span>last ${r.from === r.to ? fmt.time(t.lastMs) : fmt.dt(t.lastMs)} · longest ${fmt.dur(t.longestSec)}</span>` : '', '')}
    </div>
    <div class="grid two" style="margin-bottom:16px">
      <div class="card"><div class="hd"><h2>${d.trend.unit === 'hour' ? 'By hour' : 'Daily trend'}</h2><span class="sub">${legend(SERIES)}</span></div><div class="bd" id="trend"></div></div>
      <div class="card"><div class="hd"><h2>Talk-time mix</h2><span class="sub">Outbound</span></div><div class="bd" id="buckets"></div></div>
    </div>
    <div class="grid half" style="margin-bottom:16px">
      <div class="card"><div class="hd"><h2>Dials &amp; connects by hour of day</h2><span class="sub">${legend(SERIES.slice(0, 2))}</span></div><div class="bd" id="hourly"></div></div>
      <div class="card"><div class="hd"><h2>Most-dialed numbers</h2><span class="sub">Click to filter calls</span></div><div class="bd tablewrap">
        <table><thead><tr><th>Number</th><th>Contact</th><th class="r">Attempts</th><th class="r">Answered</th><th class="r">Talk</th></tr></thead>
        <tbody>${d.topNumbers.map(n => `<tr data-num="${esc(n.number)}"><td class="num">${fmt.phone(n.number)}</td><td>${n.contactUrl ? `<a href="${esc(n.contactUrl)}" target="_blank" rel="noopener">${esc(n.name || 'Open in GHL')}</a>` : esc(n.name || '—')}</td><td class="r num">${n.attempts}</td><td class="r num">${n.answered}</td><td class="r num">${fmt.dur(n.talk)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No calls.</td></tr>'}</tbody></table>
      </div></div>
    </div>
    <div class="card" style="margin-bottom:16px" id="coachcard"></div>
    <div class="card"><div class="hd"><h2>Calls</h2></div><div class="bd" id="calls"></div></div>`;
  bindGo(main);
  agentCoaching($('#coachcard'), r, ext);
  const tkey = `agent:${ext}`;
  main.querySelectorAll('tr[data-num]').forEach(tr => tr.onclick = (e) => { if (e.target.closest('a')) return; (S.table[tkey] ||= {}).number = tr.dataset.num; S.table[tkey].offset = 0; renderCallsTable($('#calls'), r, tkey, { agent: ext }); $('#calls').scrollIntoView({ behavior: 'smooth' }); });
  const trendPts = d.trend.points.map(pt => ({ ...pt, tipLabel: d.trend.unit === 'hour' ? pt.label : new Date(pt.key + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }) }));
  lineChart($('#trend'), {
    points: trendPts, series: SERIES,
    onClick: (pt) => d.trend.unit === 'hour' ? setTableFilter(tkey, r, ext, { hour: pt.key }) : go(`/agent/${ext}`, { range: 'custom', from: pt.key, to: pt.key }),
    hint: d.trend.unit === 'hour' ? 'Click to list these calls' : 'Click to open this day',
  });
  barChart($('#hourly'), { points: d.hourly.map(h => ({ ...h, tipLabel: `${h.label}m hour` })), series: SERIES.slice(0, 2), onClick: (pt) => setTableFilter(tkey, r, ext, { hour: pt.hour }) });
  hbars($('#buckets'), d.talkBuckets.map((b, i) => ({ ...b, color: i === 0 ? 'var(--neutral)' : 'var(--series-1)' })), {
    onClick: (b) => setTableFilter(tkey, r, ext, { outcome: b.label === 'No answer' ? 'no_answer' : 'connected' }),
  });
  renderCallsTable($('#calls'), r, tkey, { agent: ext });
}
function setTableFilter(tkey, r, ext, f) {
  S.table[tkey] = { ...(S.table[tkey] || {}), ...f, offset: 0 };
  renderCallsTable($('#calls'), r, tkey, { agent: ext });
  $('#calls').scrollIntoView({ behavior: 'smooth' });
}

async function viewCalls(main, r, quiet) {
  const tkey = 'calls';
  const fromUrl = Object.fromEntries([...r.q.entries()].filter(([k]) => ['direction', 'outcome', 'hour', 'ghl', 'rec', 'starred', 'number', 'agent', 'q', 'sort'].includes(k)));
  if (!quiet) S.table[tkey] = { ...fromUrl };
  if (!quiet || !$('#calls')) {
    main.innerHTML = `<h1>All calls</h1><div class="sub">${esc(rangeLabel(r))}</div>
      <div class="card" style="margin-top:14px"><div class="bd" style="padding-top:14px" id="calls"></div></div>`;
  }
  await renderCallsTable($('#calls'), r, tkey, {}, true);
}

async function renderCallsTable(el, r, tkey, fixed = {}, showAgent = !fixed.agent) {
  const st = (S.table[tkey] ||= {});
  const q = new URLSearchParams({ from: r.from, to: r.to, limit: 50, offset: st.offset || 0, sort: st.sort || 'start', dir: st.dir || 'desc', ...fixed });
  for (const k of ['direction', 'outcome', 'hour', 'ghl', 'rec', 'starred', 'number', 'agent', 'q']) if (st[k] !== undefined && st[k] !== '' && !fixed[k]) q.set(k, st[k]);
  const [d, agents] = await Promise.all([api(`/api/calls?${q}`), showAgent ? api(`/api/overview?${rangeQS(r)}`).then(o => o.agents) : Promise.resolve([])]);
  const chips = [];
  if (st.hour !== undefined && st.hour !== '') chips.push(['hour', `Hour: ${((+st.hour + 11) % 12) + 1}${+st.hour < 12 ? 'am' : 'pm'}`]);
  if (st.number) chips.push(['number', `Number: ${fmt.phone(st.number)}`]);
  const sortTh = (k, l, cls = '') => `<th data-sort="${k}" class="${cls}">${l} ${(st.sort || 'start') === k ? `<span class="arr">${(st.dir || 'desc') === 'asc' ? '▲' : '▼'}</span>` : ''}</th>`;
  const off = st.offset || 0;
  el.innerHTML = `
    <div class="tablefilters">
      ${showAgent ? `<select data-f="agent"><option value="">All agents</option>${agents.map(a => `<option value="${esc(a.ext)}" ${st.agent === a.ext ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>` : ''}
      <select data-f="direction"><option value="">In + out</option><option value="outbound" ${st.direction === 'outbound' ? 'selected' : ''}>Outbound</option><option value="inbound" ${st.direction === 'inbound' ? 'selected' : ''}>Inbound</option></select>
      <select data-f="outcome"><option value="">Any outcome</option>${[['connected', 'Connected'], ['voicemail', 'Voicemail'], ['no_answer', 'No answer'], ['conversation', 'Conversations'], ['answered', 'Answered (in)'], ['missed', 'Missed (in)']].map(([v, l]) => `<option value="${v}" ${st.outcome === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <select data-f="ghl"><option value="">Any GHL status</option>${[['synced', 'In GHL'], ['pending', 'Queued'], ['failed', 'Failed'], ['skipped', 'Not sent']].map(([v, l]) => `<option value="${v}" ${st.ghl === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      ${isAdmin() ? `<select data-f="starred" aria-label="Starred"><option value="">All calls</option><option value="1" ${st.starred === '1' ? 'selected' : ''}>★ Starred for review</option></select>` : ''}
      <select data-f="rec"><option value="">Any recording</option><option value="1" ${st.rec === '1' ? 'selected' : ''}>Has recording</option><option value="0" ${st.rec === '0' ? 'selected' : ''}>No recording</option></select>
      <input data-f="q" type="search" placeholder="Search number or name" value="${esc(st.q || '')}">
      ${chips.map(([k, l]) => `<span class="chip">${esc(l)} <button data-clear="${k}" aria-label="Remove filter">✕</button></span>`).join('')}
      <span class="spacer"></span>
      <a class="btn small" href="/api/calls.csv?${q}">Export CSV</a>
    </div>
    <div class="tablewrap"><table>
      <thead><tr>${isAdmin() ? '<th class="star-col" aria-label="Starred"></th>' : ''}${sortTh('start', 'When')}${showAgent ? sortTh('agent', 'Agent') : ''}<th>Dir</th>${sortTh('outcome', 'Outcome')}${sortTh('number', 'Number')}<th>Contact</th>${sortTh('ring', 'Ring', 'r')}${sortTh('talk', 'Talk', 'r')}<th>Extras</th><th>GHL</th></tr></thead>
      <tbody>${d.rows.map(c => `<tr data-id="${c.id}"${c.starred ? ' class="is-starred"' : ''}>
        ${isAdmin() ? `<td class="star-col"><button class="star ${c.starred ? 'on' : ''}" data-star="${c.id}" aria-pressed="${c.starred ? 'true' : 'false'}" title="${c.starred ? esc(c.star_note || 'Starred for review') + ' (click to remove)' : 'Star for review'}" aria-label="${c.starred ? 'Remove star' : 'Star for review'}">${c.starred ? '★' : '☆'}</button></td>` : ''}
        <td class="num">${fmt.dt(c.start_ms)}</td>
        ${showAgent ? `<td>${esc(c.agent_name)}</td>` : ''}
        <td class="tiny">${c.direction === 'outbound' ? 'Out' : 'In'}</td>
        <td>${c.vm ? '<span class="pill vm">Voicemail</span>' : esc(OUTCOME[c.outcome] || c.outcome)}</td>
        <td class="num">${fmt.phone(c.number_e164)}</td>
        <td>${esc(c.contact_name || '')}</td>
        <td class="r num">${c.ring_sec ? c.ring_sec + 's' : '—'}</td>
        <td class="r num">${c.talk_sec ? fmt.dur(c.talk_sec) : '—'}</td>
        <td class="tiny">${c.has_recording ? '🎧 ' : ''}${c.has_summary ? '📝' : ''}</td>
        <td>${syncPill(c.ghl_status)}</td></tr>`).join('') || `<tr><td colspan="11" class="empty">No calls match.</td></tr>`}</tbody>
    </table></div>
    <div class="pager"><span>${d.total ? `${off + 1}–${Math.min(off + 50, d.total)} of ${fmt.n(d.total)}` : ''}</span>
      <button class="btn small" data-page="-1" ${off <= 0 ? 'disabled' : ''}>‹ Prev</button><button class="btn small" data-page="1" ${off + 50 >= d.total ? 'disabled' : ''}>Next ›</button></div>`;
  const rerender = () => renderCallsTable(el, r, tkey, fixed, showAgent);
  el.querySelectorAll('[data-f]').forEach(inp => {
    const h = () => { st[inp.dataset.f] = inp.value; st.offset = 0; rerender(); };
    if (inp.tagName === 'INPUT') { let t; inp.oninput = () => { clearTimeout(t); t = setTimeout(h, 350); }; } else inp.onchange = h;
  });
  el.querySelectorAll('[data-clear]').forEach(b => b.onclick = () => { delete st[b.dataset.clear]; st.offset = 0; rerender(); });
  el.querySelectorAll('[data-star]').forEach(b => b.onclick = async (e) => {
    e.stopPropagation();                                   // don't open the call
    const on = !b.classList.contains('on');
    b.classList.toggle('on', on); b.textContent = on ? '★' : '☆'; b.setAttribute('aria-pressed', String(on)); b.closest('tr').classList.toggle('is-starred', on);
    try {
      await api(`/api/calls/${b.dataset.star}/star`, { method: 'POST', body: JSON.stringify({ starred: on }) });
      // In the Starred view, an unstarred call leaves the list right away.
      if (!on && st.starred === '1') {
        const tr = b.closest('tr'); tr.classList.add('leaving');
        setTimeout(() => { tr.remove(); if (!el.querySelector('tbody tr[data-id]')) scheduleRefresh(0); }, 250);
      }
    } catch { b.classList.toggle('on', !on); b.textContent = on ? '☆' : '★'; }
  });
  el.querySelectorAll('[data-sort]').forEach(th => th.onclick = () => { const k = th.dataset.sort; st.dir = (st.sort || 'start') === k && (st.dir || 'desc') === 'desc' ? 'asc' : 'desc'; st.sort = k; rerender(); });
  el.querySelectorAll('[data-page]').forEach(b => b.onclick = () => { st.offset = Math.max(0, off + 50 * +b.dataset.page); rerender(); });
  el.querySelectorAll('tr[data-id]').forEach(tr => tr.onclick = () => openDrawer(tr.dataset.id));
}

// ---------------------------------------------------------------- coaching (AI sentiment & training)
const OBJ_LABEL = { price: 'Price / budget', timing: 'Bad timing', no_need: 'No need', incumbent: 'Has a provider', contract: 'In a contract', authority: 'Not decision maker', send_info: '"Send me info"', trust: 'Trust', other: 'Other' };
const OUT_LABEL = { meeting_booked: 'Meeting booked', interested_follow_up: 'Interested', callback_requested: 'Callback', send_info: 'Send info', not_interested: 'Not interested', do_not_call: 'Do not call', unclear: 'Unclear' };
const SHORT_SKILL = { opening: 'Opening', rapport: 'Rapport', discovery: 'Discovery', listening: 'Listening', value: 'Value', objections: 'Objections', closing: 'Close', tone: 'Tone' };
const skillLabel = (k) => (S.me?.skills || []).find(s => s[0] === k)?.[1] || k;
const sgn = (v) => v == null ? '—' : `${v > 0 ? '+' : ''}${Math.round(v)}`;
const sentWord = (v) => v == null ? '' : v >= 40 ? 'Positive' : v >= 10 ? 'Warm' : v > -10 ? 'Neutral' : v > -40 ? 'Cool' : 'Negative';
/** Score cell for the 1–5 skill heatmap: one-hue ramp, text flips to white on dark steps. */
function heat(v) {
  if (v == null) return '<td class="r tiny">—</td>';
  const pct = Math.round(((v - 1) / 4) * 85 + 8);
  return `<td class="r num heat" style="background:color-mix(in srgb, var(--series-1) ${pct}%, var(--surface-1));${pct > 55 ? 'color:#fff' : ''}">${v.toFixed(1)}</td>`;
}
function skillBars(scores, team) {
  return (S.me?.skills || []).map(([k, l]) => {
    const v = scores[k], t = team?.[k];
    return `<div class="skillrow"><span class="tiny">${esc(l)}</span>
      <span class="track">${v != null ? `<i style="width:${(v / 5) * 100}%"></i>` : ''}${t != null ? `<b title="Team average ${t.toFixed(1)}" style="left:${(t / 5) * 100}%"></b>` : ''}</span>
      <span class="num">${v != null ? v.toFixed(1) : '—'}</span></div>`;
  }).join('') + (team ? '<div class="tiny" style="margin-top:6px">▮ bar = score out of 5 · ┃ marker = team average</div>' : '');
}

async function viewCoaching(main, r, quiet) {
  const agent = r.q.get('agent') || '';
  const [d, reports, ov] = await Promise.all([api(`/api/coaching?${rangeQS(r)}${agent ? `&agent=${encodeURIComponent(agent)}` : ''}`), api('/api/reports'), api(`/api/overview?${rangeQS(r)}`)]);
  const k = d.kpis, cov = d.coverage;
  const pending = Math.max(0, cov.eligible - cov.analyzed - cov.queued);
  main.innerHTML = `
    <div class="agent-head"><div><h1>Coaching &amp; call sentiment</h1>
      <div class="sub">${esc(rangeLabel(r))} · ${fmt.n(cov.analyzed)} of ${fmt.n(cov.eligible)} transcribed conversations analyzed${cov.queued ? ` · <b>${fmt.n(cov.queued)} analyzing…</b>` : ''}${cov.failed ? ` · ${cov.failed} failed` : ''}</div></div>
      <span class="spacer"></span>
      <select id="cagent" class="btn"><option value="">Whole team</option>${ov.agents.map(a => `<option value="${esc(a.ext)}" ${a.ext === agent ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>
      ${d.ai ? `${pending ? `<button class="btn" id="analyze">Analyze ${fmt.n(pending)} calls</button>` : ''}<button class="btn primary" id="genrep">Generate coaching report</button>` : '<span class="tiny">Set AI_API_KEY to enable AI coaching</span>'}
    </div>
    ${!cov.analyzed ? `<div class="card" style="margin-top:14px"><div class="empty">No analyzed conversations in this range yet. Calls are analyzed automatically when they have a transcript (3CX AI transcription, or STT_ENABLED). ${pending ? 'Click “Analyze” to process existing calls.' : ''}</div></div>` : `
    <div class="grid kpis">
      ${kpi('Caller sentiment', `${sgn(k.avgSentiment)}`, `<span>${sentWord(k.avgSentiment)} · scale −100 to +100</span>`)}
      ${kpi('Interest lift', sgn(k.interestLift), `<span>${Math.round(k.avgInterestStart)} → ${Math.round(k.avgInterestEnd)} out of 100</span>`)}
      ${kpi('Next step booked', fmt.pct(k.nextStepRate), `<span>${fmt.n(k.meetings)} meetings</span>`)}
      ${kpi('Objections handled', fmt.pct(k.objectionHandleRate), `<span>${fmt.n(d.objections.reduce((s, o) => s + o.n, 0))} objections</span>`)}
      ${kpi('Agent talk share', `${Math.round(k.agentTalkPct)}%`, `<span>aim for ≤ 50%</span>`)}
      ${kpi('Open questions / call', k.openQuestions?.toFixed(1), `<span>aim for 4+</span>`)}
    </div>
    ${d.focus.length ? `<div class="card focus"><b>Top training focus:</b> ${d.focus.map((f, i) => `<span class="pill ${i ? '' : 'pending'}">${i + 1}. ${esc(f.label)}</span>`).join(' ')} <span class="tiny">— the skills that come up most often in coaching tips</span></div>` : ''}
    <div class="grid two" style="margin:16px 0">
      <div class="card"><div class="hd"><h2>Skill scorecard</h2><span class="sub">Average score 1–5 · click an agent</span></div><div class="bd tablewrap">
        <table class="heatmap"><thead><tr><th>Agent</th>${d.skills.map(s => `<th class="r" title="${esc(s.label)}">${esc(SHORT_SKILL[s.key] || s.key)}</th>`).join('')}<th class="r">Calls</th></tr></thead>
        <tbody>${d.skillRows.map(a => `<tr data-agent="${esc(a.ext)}"><td><b>${esc(a.name)}</b></td>${d.skills.map(s => heat(a.scores[s.key])).join('')}<td class="r num">${a.n}</td></tr>`).join('')}
        ${!agent ? `<tr class="teamrow"><td><b>Team average</b></td>${d.skills.map(s => heat(d.teamSkills[s.key])).join('')}<td></td></tr>` : ''}</tbody></table></div></div>
      <div class="card"><div class="hd"><h2>Caller interest over time</h2><span class="sub">${legend([{ label: 'Start of call', color: 'var(--neutral)' }, { label: 'End of call', color: 'var(--series-1)' }])}</span></div><div class="bd" id="itrend"></div></div>
    </div>
    <div class="grid two" style="margin-bottom:16px">
      <div class="card"><div class="hd"><h2>Objections</h2><span class="sub">How often · % handled well · click for the recommended response</span></div><div class="bd" id="objs">
        ${d.objections.map((o, i) => `<div class="objrow" data-i="${i}">
          <span>${esc(o.label)}</span><span class="track"><i style="width:${(o.n / d.objections[0].n) * 100}%"></i></span><span class="num">${o.n}</span>
          <span class="num ${o.handleRate < 0.5 ? 'warnt' : ''}">${fmt.pct(o.handleRate)}</span></div>
          <div class="objdetail" hidden>${o.examples.slice(0, 3).map(e => `<div class="tiny">“${esc(e.quote)}” — <a href="#" data-call="${e.call_id}">call #${e.call_id}</a> · ${esc(e.handled)}</div>`).join('')}
          ${o.examples[0]?.better ? `<div class="box" style="margin-top:6px"><b>Try:</b> ${esc(o.examples[0].better)}</div>` : ''}</div>`).join('') || '<div class="empty">No objections recorded.</div>'}
      </div></div>
      <div class="card"><div class="hd"><h2>Outcomes</h2><span class="sub">AI-classified</span></div><div class="bd" id="outs"></div></div>
    </div>
    <div class="grid half" style="margin-bottom:16px">
      ${['best', 'worst'].map(kind => `<div class="card"><div class="hd"><h2>${kind === 'best' ? 'Calls that built interest' : 'Calls where interest dropped'}</h2><span class="sub">Use these in coaching sessions</span></div><div class="bd">
        ${d[kind].map(c => `<div class="callpick" data-call="${c.call_id}"><div><b>${esc(c.agent)}</b> · ${fmt.dt(c.start_ms)} · ${fmt.dur(c.talk_sec)}<div class="tiny">${esc(c.summary)}</div></div>
          <div class="num lift ${c.lift >= 0 ? 'up' : 'down'}">${c.interest_start}→${c.interest_end}</div></div>`).join('') || '<div class="empty">—</div>'}</div></div>`).join('')}
    </div>`}
    <div class="card"><div class="hd"><h2>Coaching reports</h2><span class="sub">AI-written training plans with talk tracks and drills</span></div><div class="bd tablewrap">
      <table><thead><tr><th>Created</th><th>For</th><th>Period</th><th>Headline</th><th>Status</th></tr></thead>
      <tbody>${reports.map(x => `<tr data-report="${x.id}" class="${x.status === 'done' ? '' : 'muted'}"><td class="num">${fmt.dt(x.created_ms)}</td><td>${esc(x.agent_name)}</td><td class="num">${x.date_from} → ${x.date_to}</td>
        <td style="white-space:normal">${esc(x.headline || x.error || '')}</td><td>${x.status === 'running' ? '<span class="pill pending">Writing…</span>' : x.status === 'failed' ? '<span class="pill failed">Failed</span>' : '<span class="pill synced">Ready</span>'}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No reports yet.</td></tr>'}</tbody></table></div></div>`;

  $('#cagent').onchange = (e) => go('/coaching', { agent: e.target.value });
  const ab = $('#analyze'); if (ab) ab.onclick = async () => { ab.disabled = true; const x = await api(`/api/coaching/analyze?${rangeQS(r)}`, { method: 'POST', body: JSON.stringify({ agent }) }); ab.textContent = `Queued ${x.queued}`; scheduleRefresh(1500); };
  const gb = $('#genrep'); if (gb) gb.onclick = async () => { gb.disabled = true; gb.textContent = 'Writing report…'; const x = await api(`/api/reports?${rangeQS(r)}`, { method: 'POST', body: JSON.stringify({ agent }) }).catch(e => ({ error: e.message })); if (x.error) { gb.textContent = x.error; return; } go(`/report/${x.id}`); };
  main.querySelectorAll('tr[data-agent]').forEach(tr => tr.onclick = () => go(`/agent/${tr.dataset.agent}`));
  main.querySelectorAll('[data-report]').forEach(tr => tr.onclick = () => go(`/report/${tr.dataset.report}`));
  main.querySelectorAll('[data-call]').forEach(el => el.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openDrawer(el.dataset.call); });
  main.querySelectorAll('.objrow').forEach(row => row.onclick = () => { const det = row.nextElementSibling; det.hidden = !det.hidden; });
  if (!cov.analyzed) return;
  if ($('#itrend') && d.trend.length) lineChart($('#itrend'), {
    points: d.trend.map(t => ({ ...t, tipLabel: t.key, extra: `<div class="row"><span>Sentiment</span><b class="num">${sgn(t.sentiment)}</b></div><div class="row"><span>Conversations</span><b class="num">${t.n}</b></div>` })),
    series: [{ key: 'interestStart', label: 'Interest at start', color: 'var(--neutral)' }, { key: 'interestEnd', label: 'Interest at end', color: 'var(--series-1)' }], max: 100,
  });
  hbars($('#outs'), d.outcomes.map(o => ({ label: o.label, n: o.n, color: o.key === 'meeting_booked' ? 'var(--series-3)' : 'var(--series-1)' })), { labelWidth: 150 });
}

async function viewReport(main, r, id) {
  const rep = await api(`/api/reports/${id}`);
  if (rep.status === 'running') { main.innerHTML = `<div class="card" style="margin-top:20px"><div class="empty">Writing the coaching report for ${esc(rep.agent_name)}… this page updates automatically.</div></div>`; return; }
  if (rep.status === 'failed') { main.innerHTML = `<div class="card" style="margin-top:20px"><div class="empty">Report failed: ${esc(rep.error)}</div></div>`; return; }
  const d = rep.data, st = rep.stats || {}, k = st.kpis || {};
  const ev = (list) => (list || []).map(e => `<div class="ev">“${esc(e.quote)}” <a href="#" data-call="${e.call_id}">call #${e.call_id}</a></div>`).join('');
  main.innerHTML = `<article class="report card">
    <div class="noprint" style="display:flex;gap:8px;margin-bottom:8px"><a href="#/coaching">‹ Coaching</a><span class="spacer"></span><button class="btn small" id="print">Print / save PDF</button></div>
    <div class="tiny">Coaching report · ${esc(rep.agent_name)} · ${rep.date_from} → ${rep.date_to} · ${fmt.n(k.analyzed)} conversations analyzed</div>
    <h1>${esc(d.title)}</h1>
    <p class="lead">${esc(d.headline)}</p>
    <div class="grid kpis small">
      ${kpi('Sentiment', sgn(k.avgSentiment), sentWord(k.avgSentiment))}${kpi('Interest', `${Math.round(k.avgInterestStart)}→${Math.round(k.avgInterestEnd)}`, `lift ${sgn(k.interestLift)}`)}
      ${kpi('Next step booked', fmt.pct(k.nextStepRate), '')}${kpi('Objections handled', fmt.pct(k.objectionHandleRate), '')}${kpi('Agent talk share', `${Math.round(k.agentTalkPct)}%`, '')}
    </div>
    <h2>Summary</h2><p>${esc(d.executive_summary)}</p>
    <h2>Skill scorecard</h2><div class="cols"><div>${skillBars(rep.agent_ext ? (st.skillRows?.[0]?.scores || {}) : (st.teamSkills || {}))}</div><p>${esc(d.scorecard_commentary)}</p></div>
    <h2>Strengths</h2>${d.strengths.map(x => `<div class="item good"><h3>${esc(x.title)}</h3><p>${esc(x.detail)}</p>${ev(x.evidence)}</div>`).join('')}
    <h2>Training opportunities</h2>${d.opportunities.map((x, i) => `<div class="item"><h3>${i + 1}. ${esc(x.title)} <span class="pill ${x.priority === 'high' ? 'failed' : 'pending'}">${esc(x.priority)}</span></h3>
      <p><b>Why it matters:</b> ${esc(x.why_it_matters)}</p>${ev(x.evidence)}<p><b>Try this:</b> ${esc(x.try_this)}</p>
      <div class="box"><b>Talk track:</b> ${esc(x.example_talk_track)}</div><p><b>Practice drill:</b> ${esc(x.practice_drill)}</p></div>`).join('')}
    ${d.objection_playbook.length ? `<h2>Objection playbook</h2><table><thead><tr><th>Objection</th><th>How often</th><th>Today</th><th>Recommended response</th></tr></thead><tbody>
      ${d.objection_playbook.map(o => `<tr><td><b>${esc(o.objection)}</b></td><td>${esc(o.how_often)}</td><td style="white-space:normal">${esc(o.current_handling)}</td><td style="white-space:normal">${esc(o.recommended_response)}</td></tr>`).join('')}</tbody></table>` : ''}
    <h2>Ways to raise caller interest</h2>${d.interest_builders.map(x => `<div class="item"><h3>${esc(x.technique)}</h3><p>${esc(x.why_it_works)}</p><div class="box">${esc(x.example_line)}</div></div>`).join('')}
    <h2>Goals</h2><table><thead><tr><th>Metric</th><th>Now</th><th>Target</th><th>By</th></tr></thead><tbody>${d.goals.map(g => `<tr><td>${esc(g.metric)}</td><td class="num">${esc(g.current)}</td><td class="num"><b>${esc(g.target)}</b></td><td>${esc(g.by_when)}</td></tr>`).join('')}</tbody></table>
    ${d.agent_notes?.length ? `<h2>Per-agent focus</h2>${d.agent_notes.map(a => `<p><b>${esc(a.agent)}:</b> ${esc(a.focus)}</p>`).join('')}` : ''}
    <p class="tiny" style="margin-top:20px">Generated ${fmt.full(rep.finished_ms)} · model ${esc(rep.model)} · AI-generated; review before sharing with the agent.</p>
  </article>`;
  $('#print').onclick = () => print();
  main.querySelectorAll('[data-call]').forEach(el => el.onclick = (e) => { e.preventDefault(); openDrawer(el.dataset.call); });
}

/** AI section inside the call drawer. */
function aiSection(c) {
  const a = c.analysis;
  const btn = S.me?.ai ? `<button class="btn small" id="danalyze">${a?.status === 'done' ? 'Re-analyze' : 'Analyze this call'}</button>` : '';
  if (!a || a.status !== 'done') {
    const msg = !a ? (c.transcription ? 'Not analyzed yet.' : 'No transcript for this call yet.') : a.status === 'queued' || a.status === 'running' ? 'Analyzing…' : esc(a.error || a.status);
    return `<div class="section-t">AI call coaching</div><div class="tiny" style="margin-bottom:8px">${msg}</div>${c.transcription || a ? btn : ''}`;
  }
  const d = a.data;
  const scores = Object.fromEntries((d.skills || []).map(s => [s.skill, s.score || null]));
  return `<div class="section-t">AI call coaching ${btn}</div>
    <div class="grid aikpis">
      <div><div class="tiny">Caller sentiment</div><b class="num">${sgn(d.sentiment.caller_start)} → ${sgn(d.sentiment.caller_end)}</b><div class="tiny">${sentWord(d.sentiment.caller_end)}</div></div>
      <div><div class="tiny">Interest</div><b class="num">${d.interest.start} → ${d.interest.end}</b><div class="tiny">out of 100</div></div>
      <div><div class="tiny">Outcome</div><b>${esc(OUT_LABEL[d.outcome] || d.outcome)}</b><div class="tiny">${d.next_step.agreed ? 'Next step booked' : 'No next step'}</div></div>
      <div><div class="tiny">Talk share</div><b class="num">${d.talk_ratio_agent_percent}%</b><div class="tiny">${d.questions.open} open questions</div></div>
    </div>
    ${d.checklist ? `<div class="checklist">${[['introduced', 'Introduced'], ['discovery', 'Asked about needs'], ['asked_for_meeting', 'Asked for the meeting'], ['meeting_set', 'Meeting set']]
      .map(([k, l]) => `<span class="ck ${d.checklist[k] ? 'yes' : 'no'}">${d.checklist[k] ? '✓' : '✗'} ${l}</span>`).join('')}</div>` : ''}
    <div class="box" style="margin:8px 0">${esc(d.summary)}</div>
    <div class="tiny" style="margin-top:10px">Caller interest through the call</div><div id="traj"></div>
    ${d.interest.biggest_driver_up && d.interest.biggest_driver_up !== 'none' ? `<div class="tiny">▲ ${esc(d.interest.biggest_driver_up)}</div>` : ''}
    ${d.interest.biggest_driver_down && d.interest.biggest_driver_down !== 'none' ? `<div class="tiny">▼ ${esc(d.interest.biggest_driver_down)}</div>` : ''}
    <div class="section-t">Coaching tips</div>
    ${(d.coaching || []).map(t => `<div class="item"><h3>${esc(skillLabel(t.skill))} <span class="pill ${t.priority === 'high' ? 'failed' : 'pending'}">${esc(t.priority)}</span></h3>
      <p><b>What happened:</b> ${esc(t.what_happened)}</p><p><b>Try instead:</b> ${esc(t.try_instead)}</p><div class="box">${esc(t.example_line)}</div></div>`).join('')}
    ${d.strengths?.length ? `<div class="tiny"><b>Did well:</b> ${d.strengths.map(esc).join(' · ')}</div>` : ''}
    ${d.objections?.length ? `<div class="section-t">Objections</div>${d.objections.map(o => `<div class="item"><h3>${esc(OBJ_LABEL[o.category] || o.category)} <span class="pill ${o.handled === 'yes' ? 'synced' : o.handled === 'partially' ? 'pending' : 'failed'}">${o.handled === 'yes' ? 'Handled' : o.handled === 'partially' ? 'Partly handled' : 'Not handled'}</span></h3>
      <p>“${esc(o.quote)}”</p><p class="tiny">Agent: ${esc(o.agent_response)}</p><div class="box"><b>Better:</b> ${esc(o.better_response)}</div></div>`).join('')}` : ''}
    <div class="section-t">Key moments</div>${(d.key_moments || []).map(m => `<div class="moment ${m.impact}"><span class="num tiny">${m.at_percent}%</span><div>“${esc(m.quote)}”<div class="tiny">${esc(m.why)}</div></div></div>`).join('')}
    ${d.buying_signals?.length ? `<div class="section-t">Buying signals</div>${d.buying_signals.map(b => `<p>“${esc(b.quote)}” <span class="tiny">— ${esc(b.meaning)}</span></p>`).join('')}` : ''}
    <div class="section-t">Skills</div>${skillBars(scores)}
    ${c.transcription ? `<details style="margin-top:12px"${segs(c).length ? ' open' : ''}><summary class="tiny">Transcript</summary>${transcriptHtml(c)}</details>` : ''}`;
}
function bindAiSection(c, id) {
  const d = c.analysis?.data;
  if (d?.trajectory?.length && $('#traj')) lineChart($('#traj'), { points: d.trajectory.map(t => ({ label: `${t.at_percent}%`, tipLabel: t.label, interest: t.caller_interest })), series: [{ key: 'interest', label: 'Interest', color: 'var(--series-1)' }], max: 100, height: 150 });
  const b = $('#danalyze'); if (b) b.onclick = async () => { b.disabled = true; b.textContent = 'Analyzing…'; await api(`/api/calls/${id}/analyze`, { method: 'POST', body: '{}' }).catch(e => { b.textContent = e.message; }); openDrawer(id, true); };
}

async function agentCoaching(el, r, ext) {
  if (!S.me?.ai) { el.remove(); return; }
  const [d, team] = await Promise.all([api(`/api/coaching?${rangeQS(r)}&agent=${encodeURIComponent(ext)}`), S.me.role === 'agent' ? Promise.resolve(null) : api(`/api/coaching?${rangeQS(r)}`)]);
  const k = d.kpis, row = d.skillRows[0];
  el.innerHTML = `<div class="hd"><h2>Coaching &amp; sentiment</h2><span class="sub">${fmt.n(d.coverage.analyzed)} analyzed conversations</span>
    ${S.me.role === 'agent' ? '' : `<button class="btn small" id="arep">Generate coaching report</button> <a class="btn small" href="#/coaching?${rangeQS(r)}&agent=${encodeURIComponent(ext)}">Open coaching</a>`}</div>
    <div class="bd">${!row ? '<div class="empty">No analyzed conversations in this range.</div>' : `<div class="grid half">
      <div>${skillBars(row.scores, team?.teamSkills)}</div>
      <div><div class="grid aikpis">
        <div><div class="tiny">Sentiment</div><b class="num">${sgn(k.avgSentiment)}</b><div class="tiny">${team ? `team ${sgn(team.kpis.avgSentiment)}` : 'last 30 days'}</div></div>
        <div><div class="tiny">Interest lift</div><b class="num">${sgn(k.interestLift)}</b><div class="tiny">${team ? `team ${sgn(team.kpis.interestLift)}` : 'last 30 days'}</div></div>
        <div><div class="tiny">Next step</div><b class="num">${fmt.pct(k.nextStepRate)}</b><div class="tiny">${team ? `team ${fmt.pct(team.kpis.nextStepRate)}` : 'last 30 days'}</div></div>
        <div><div class="tiny">Objections handled</div><b class="num">${fmt.pct(k.objectionHandleRate)}</b><div class="tiny">${team ? `team ${fmt.pct(team.kpis.objectionHandleRate)}` : 'last 30 days'}</div></div></div>
        ${d.focus.length ? `<div style="margin-top:12px"><b>Focus areas:</b> ${d.focus.map((f, i) => `<span class="pill ${i ? '' : 'pending'}">${esc(f.label)}</span>`).join(' ')}</div>` : ''}
        ${d.objections.length ? `<div class="tiny" style="margin-top:10px">Most common objection: <b>${esc(d.objections[0].label)}</b> (${d.objections[0].n}×, ${fmt.pct(d.objections[0].handleRate)} handled well)</div>` : ''}
      </div></div>`}</div>`;
  if ($('#arep')) $('#arep').onclick = async (e) => { e.target.disabled = true; const x = await api(`/api/reports?${rangeQS(r)}`, { method: 'POST', body: JSON.stringify({ agent: ext }) }).catch(er => ({ error: er.message })); if (x.error) { e.target.textContent = x.error; return; } go(`/report/${x.id}`); };
}

// ---------------------------------------------------------------- call drawer
async function openDrawer(id, quiet = false) {
  S.drawerId = id;
  const root = $('#drawer-root'); if (!root) return;
  if (!quiet) root.innerHTML = `<div class="scrim"></div><aside class="drawer" role="dialog" aria-label="Call details"><div class="empty">Loading…</div></aside>`;
  const c = await api(`/api/calls/${id}`).catch(e => ({ error: e.message }));
  if (S.drawerId !== id) return;
  const dw = root.querySelector('.drawer');
  if (!dw) return;
  if (c.error) { dw.innerHTML = `<div class="empty">${esc(c.error)}</div>`; return; }
  const keepAudio = quiet ? dw.querySelector('#daudio') : null; // live refreshes must not interrupt playback
  dw.innerHTML = `
    <div style="display:flex;align-items:start;gap:10px">
      <div><div class="tiny">${c.direction === 'outbound' ? 'Outbound' : 'Inbound'} call #${c.id}</div><h2>${fmt.phone(c.number_e164) || esc(c.number_raw)}</h2>
      <div class="sub">${esc(c.contact_name || '')}</div></div>
      <span class="spacer"></span><button class="btn small" id="dclose" aria-label="Close">✕</button>
    </div>
    ${isAdmin() ? `<div class="review ${c.starred ? 'on' : ''}">
      <button class="star big ${c.starred ? 'on' : ''}" id="dstar" aria-pressed="${c.starred ? 'true' : 'false'}">${c.starred ? '★ Starred for review' : '☆ Star for review'}</button>
      ${c.starred ? `<span class="tiny">by ${esc(c.starred_by || '')} · ${fmt.dt(c.starred_ms)}</span>
        <textarea id="dstarnote" rows="2" placeholder="Note for the review (e.g. Discuss pricing objection with Matt)">${esc(c.star_note || '')}</textarea>
        <div class="row-actions" style="margin-top:4px"><button class="btn small" id="dstarsave">Save note</button></div>` : ''}
    </div>` : ''}
    ${(c.recording_id || c.recording_file || c.recording_url) ? `<div class="rec">
      <audio controls preload="metadata" src="/api/calls/${c.id}/recording" id="daudio"></audio>
      <div class="rec-row tiny"><span id="drecmsg">Call recording</span><span class="spacer"></span>
        <button class="btn small" data-skip="-10" title="Back 10 seconds" aria-label="Back 10 seconds">↺ 10</button><button class="btn small" data-skip="10" title="Forward 10 seconds" aria-label="Forward 10 seconds">10 ↻</button>
        <span class="sep"></span>
        <button class="btn small" data-rate="1">1×</button><button class="btn small" data-rate="1.5">1.5×</button><button class="btn small" data-rate="2">2×</button>
        <a class="btn small" href="/api/calls/${c.id}/recording" download="call-${c.id}">Download</a></div></div>` : ''}
    <dl class="kv">
      <dt>Outcome</dt><dd><b>${esc(OUTCOME[outcomeOf(c)] || c.outcome)}</b>${c.conversation ? ' · conversation' : ''}
        ${c.vm ? `<span class="tiny"> · ${esc(VM_SRC[c.vm_source] || '')}</span>` : ''}
        ${c.direction === 'outbound' && c.answered ? `<div class="vm-fix tiny">${c.vm ? 'Wrong?' : 'Left a voicemail?'}
          <button class="btn small" id="dvm" data-vm="${c.vm ? 0 : 1}">${c.vm ? 'Mark as Connected' : 'Mark as Voicemail'}</button></div>` : ''}</dd>
      <dt>Agent</dt><dd><a href="#/agent/${esc(c.agent_ext)}" id="dagent">${esc(c.agent?.name || 'Ext ' + c.agent_ext)}</a> (ext ${esc(c.agent_ext)})</dd>
      <dt>Started</dt><dd>${fmt.full(c.start_ms)}</dd>
      <dt>Ring time</dt><dd class="num">${c.ring_sec ? c.ring_sec + ' s' : '—'}</dd>
      <dt>Talk time</dt><dd class="num">${c.talk_sec ? fmt.dur(c.talk_sec) : '—'}</dd>
      ${c.queue_ext ? `<dt>Queue</dt><dd>${esc(c.queue_ext)}</dd>` : ''}
      ${c.disposition ? `<dt>Agent outcome</dt><dd><b>${esc(F.DISPO_LABEL[c.disposition] || c.disposition)}</b></dd>` : ''}
      <dt>3CX type</dt><dd>${esc(c.call_type || '—')} <span class="tiny">via ${esc(c.source)}</span></dd>
      <dt>GoHighLevel</dt><dd>${syncPill(c.ghl_status)} ${c.contactUrl ? `<a href="${esc(c.contactUrl)}" target="_blank" rel="noopener">Open contact</a>` : ''} ${c.ghl_contact_created ? '<span class="tiny">(created by this call)</span>' : ''}
        ${c.ghl_error ? `<div class="tiny" style="color:var(--critical-text);margin-top:4px">${esc(c.ghl_error)}</div>` : ''}
        ${['failed', 'skipped'].includes(c.ghl_status) && c.number_e164 && c.agent?.ghl_sync !== 0 ? '<div style="margin-top:6px"><button class="btn small" id="dretry">Send to GHL now</button></div>' : ''}</dd>
    </dl>
    ${c.summary && c.analysis?.status !== 'done' ? `<div class="section-t">3CX summary</div><div class="box">${esc(c.summary)}</div>` : ''}
    ${aiSection(c)}
    ${c.transcription && c.analysis?.status !== 'done' ? `<div class="section-t">Transcript</div>${transcriptHtml(c)}` : ''}
    <div class="section-t">Other calls with this number</div>
    ${c.history.length ? `<table><tbody>${c.history.map(h => `<tr data-id="${h.id}"><td class="num">${fmt.dt(h.start_ms)}</td><td>${esc(h.agent_name)}</td><td>${esc(OUTCOME[h.outcome] || h.outcome)}</td><td class="r num">${h.talk_sec ? fmt.dur(h.talk_sec) : '—'}</td></tr>`).join('')}</tbody></table>` : '<div class="tiny">None — first contact.</div>'}`;
  const close = () => { S.drawerId = null; root.innerHTML = ''; };
  $('#dclose').onclick = close; root.querySelector('.scrim').onclick = close;
  $('#dagent').onclick = () => close();
  document.onkeydown = (e) => { if (e.key === 'Escape' && S.drawerId) close(); };
  const rb = $('#dretry'); if (rb) rb.onclick = async () => { rb.disabled = true; await api(`/api/calls/${id}/retry`, { method: 'POST' }); openDrawer(id, true); };
  dw.querySelectorAll('tr[data-id]').forEach(tr => tr.onclick = () => openDrawer(tr.dataset.id));
  bindAiSection(c, id);
  bindPlayer(dw, keepAudio);
  const sb = $('#dstar'); if (sb) sb.onclick = async () => { sb.disabled = true; await api(`/api/calls/${id}/star`, { method: 'POST', body: JSON.stringify({ starred: !c.starred }) }); openDrawer(id, true); scheduleRefresh(50); };
  const ss = $('#dstarsave'); if (ss) ss.onclick = async () => { ss.disabled = true; await api(`/api/calls/${id}/star`, { method: 'POST', body: JSON.stringify({ starred: true, note: $('#dstarnote').value }) }); F.toast('Note saved', 'good'); ss.disabled = false; };
  const vb = $('#dvm'); if (vb) vb.onclick = async () => { vb.disabled = true; await api(`/api/calls/${id}/voicemail`, { method: 'POST', body: JSON.stringify({ vm: vb.dataset.vm === '1' }) }); openDrawer(id, true); };
  F.drawerExtras(dw, c, id);
}

// Transcript segments with timestamps (from speech-to-text) make each line clickable.
const segs = (c) => { try { return JSON.parse(c.transcript_segments || '[]'); } catch { return []; } };
const ts = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
function transcriptHtml(c) {
  const list = segs(c), playable = Boolean(c.recording_id || c.recording_file || c.recording_url);
  if (!list.length) return `<div class="box" style="max-height:320px;overflow:auto">${esc(c.transcription)}</div>`;
  return `<div class="box tx" id="dtx" style="max-height:360px;overflow:auto">${list.map(([st, en, t], i) =>
    `<div class="tx-line${playable ? ' seek' : ''}" data-i="${i}" data-s="${st}" data-e="${en}" ${playable ? 'role="button" tabindex="0"' : ''}><span class="tx-t num">${ts(st)}</span><span>${esc(t)}</span></div>`).join('')}</div>
    ${playable ? '<div class="tiny" style="margin-top:4px">Click a line to hear that moment.</div>' : ''}`;
}

let savedRate = 1; try { savedRate = +localStorage.getItem('rec-rate') || 1; } catch {}
function bindPlayer(dw, keep) {
  let au = dw.querySelector('#daudio'); if (!au) return;
  if (keep) { au.replaceWith(keep); au = keep; } else au.playbackRate = savedRate;
  const msg = dw.querySelector('#drecmsg');
  const paintRate = () => dw.querySelectorAll('[data-rate]').forEach(x => x.classList.toggle('on', +x.dataset.rate === au.playbackRate));
  paintRate();
  au.onratechange = () => { paintRate(); savedRate = au.playbackRate; try { localStorage.setItem('rec-rate', String(savedRate)); } catch {} };
  dw.querySelectorAll('[data-rate]').forEach(b => b.onclick = () => { au.playbackRate = +b.dataset.rate; });
  dw.querySelectorAll('[data-skip]').forEach(b => b.onclick = () => { au.currentTime = Math.max(0, Math.min(au.duration || Infinity, au.currentTime + +b.dataset.skip)); });
  // transcript sync
  const tx = dw.querySelector('#dtx'), lines = tx ? [...tx.querySelectorAll('.tx-line')] : [];
  let cur = -1;
  const seekTo = (el) => { au.currentTime = +el.dataset.s; au.play().catch(() => {}); };
  lines.forEach(el => { if (!el.classList.contains('seek')) return; el.onclick = () => seekTo(el); el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); seekTo(el); } }; });
  au.ontimeupdate = () => {
    if (!lines.length) return;
    const t = au.currentTime;
    const i = lines.findIndex(el => t >= +el.dataset.s && t < +el.dataset.e);
    if (i === cur) return;
    lines[cur]?.classList.remove('now'); cur = i;
    if (i < 0) return;
    const el = lines[i]; el.classList.add('now');
    if (!au.paused) { const top = el.offsetTop - tx.offsetTop; if (top < tx.scrollTop || top > tx.scrollTop + tx.clientHeight - 40) tx.scrollTo({ top: top - 40, behavior: 'smooth' }); }
  };
  au.onerror = async () => {
    msg.textContent = 'Couldn\'t load the recording';
    const r = await fetch(au.src, { headers: { Range: 'bytes=0-1' } }).catch(() => null);
    if (r?.ok) { msg.textContent = 'This browser can\'t play this recording format. Use Download.'; return; }
    const d = r ? await r.json().catch(() => null) : null;
    if (d?.error) msg.textContent = d.error;
  };
  au.onwaiting = () => { if (au.currentTime === 0) msg.textContent = 'Fetching recording from 3CX…'; };
  au.onplaying = () => { msg.textContent = 'Call recording'; };
}

// ---------------------------------------------------------------- login & boot
function renderLogin(msg = '') {
  app.innerHTML = `<div class="login"><form class="card" id="lf">
    <div class="brand"><span class="logo">${ICON.talking.replace('currentColor', '#fff').replace('<svg', '<svg width="16" height="16"')}</span>Sales Call Dashboard</div>
    <div class="sub">Sign in to view live call activity.</div>
    <input name="username" placeholder="Username" autocomplete="username" required autofocus>
    <input name="password" type="password" placeholder="Password" autocomplete="current-password" required>
    <div class="err" id="lerr">${esc(msg)}</div>
    <button class="btn primary" type="submit">Sign in</button></form></div>`;
  $('#lf').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try { await api('/api/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(f)) }); boot(); }
    catch (err) { $('#lerr').textContent = err.message; }
  };
}

let lastPath = null;
window.addEventListener('hashchange', () => {
  if (!S.me) return;
  const r = route();
  if (r.path.startsWith('/call/')) { openDrawer(r.path.split('/')[2]); return; }
  S.drawerId = null;
  shell(); paintLive(); loadView(); lastPath = r.path;
});
let resizeT; window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => S.me && loadView({ quiet: true }), 200); });

async function boot() {
  const tvTok = /^#\/tv\?token=([\w-]+)/.exec(location.hash)?.[1];
  if (tvTok) { history.replaceState(null, '', '#/tv'); await fetch('/api/tv-login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tvTok }) }); }
  try { S.me = await api('/api/me'); } catch { return; }
  const r = route();
  const deepCall = r.path.startsWith('/call/') ? r.path.split('/')[2] : null;
  if (deepCall) history.replaceState(null, '', '#/calls');
  if (S.me.role === 'tv' && route().path !== '/tv') history.replaceState(null, '', '#/tv');
  if (S.me.role === 'agent' && (route().path === '/' || route().path === '')) history.replaceState(null, '', '#/me');
  shell(); connectStream(); await loadView();
  if (deepCall) openDrawer(deepCall);
}
boot();

export { S, $, esc, api, fmt, go, route, rangeQS, rangeLabel, lineChart, barChart, hbars, kpi, bindGo, openDrawer, statePill, legend, SERIES, safeUrl, skillLabel, scheduleRefresh, ICON, STATE, OUTCOME };
