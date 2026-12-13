// 3CX V20 API client: OAuth token, live agent presence (Call Control API WebSocket
// + snapshot polling), agent roster, and call-log reconciliation (XAPI).
import { config } from './config.js';
import { kv, upsertAgent, listAgents } from './db.js';
import { ingestCallLogRow } from './ingest.js';
import { bus } from './bus.js';
import { log, warn, sleep, normalizePhone, prettyPhone } from './util.js';

const T = config.threecx;
export const threecxConfigured = () => Boolean(T.fqdn && T.clientId && T.clientSecret);
const base = () => T.baseUrl || `https://${T.fqdn}`;
export const threecxBase = base;

// ---- token -------------------------------------------------------------------
let token = { value: '', exp: 0 };
let tokenPending = null;
export async function threecxToken() { return getToken(); }
export const threecxApi = (p) => api(p);
// One shared login: 3CX keeps only the newest token valid, so parallel logins would cancel each other.
async function getToken() {
  if (token.value && Date.now() < token.exp - 60000) return token.value;
  if (tokenPending) return tokenPending;
  tokenPending = (async () => {
    try {
      const res = await fetch(`${base()}/connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: T.clientId, client_secret: T.clientSecret, grant_type: 'client_credentials' }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`3CX token request failed: ${res.status} ${await res.text()}`);
      const d = await res.json();
      token = { value: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
      return token.value;
    } finally { tokenPending = null; }
  })();
  return tokenPending;
}

async function api(path, body, retried = false) {
  const res = await fetch(base() + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${await getToken()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(body ? 20000 : 60000),
  });
  if (res.status === 401) { token.value = ''; if (!retried) return api(path, body, true); } // token replaced/expired: log in again once
  if (!res.ok) throw Object.assign(new Error(`3CX ${body ? 'POST' : 'GET'} ${path.slice(0, 120)} → ${res.status} ${(await res.text()).slice(0, 200)}`), { status: res.status });
  const t = await res.text();
  return t ? JSON.parse(t) : {};
}

// ---- click-to-call / hang up (Call Control API) ------------------------------
// Uses the device-level makecall (3CX documents it as the reliable form); falls back to the DN-level call.
export async function makeCall(ext, destination) {
  const devices = await api(`/callcontrol/${encodeURIComponent(ext)}/devices`).catch(() => []);
  const list = Array.isArray(devices) ? devices : devices.value || [];
  const dev = list.find(d => /3CX|Desktop|Web/i.test(d.user_agent || '')) || list[0];
  const body = { destination, timeout: 30, timeoutSec: 30 };
  return dev
    ? api(`/callcontrol/${encodeURIComponent(ext)}/devices/${encodeURIComponent(dev.device_id)}/makecall`, body)
    : api(`/callcontrol/${encodeURIComponent(ext)}/makecall`, body);
}
export async function hangUp(ext) {
  const parts = await api(`/callcontrol/${encodeURIComponent(ext)}/participants`);
  for (const p of (Array.isArray(parts) ? parts : parts.value || [])) await api(`/callcontrol/${encodeURIComponent(ext)}/participants/${p.id}/drop`, {});
}

// ---- roster ------------------------------------------------------------------
export async function syncRoster() {
  try {
    // 3CX returns at most 100 records per request, so page through them.
    let fields = 'Number,FirstName,LastName,EmailAddress,OutboundCallerID', total = 0;
    for (let skip = 0; skip < 10000; skip += 100) {
      let d;
      try { d = await api(`/xapi/v1/Users?$select=${fields}&$top=100&$skip=${skip}`); }
      catch (e) { if (skip === 0 && fields.includes('Outbound')) { fields = 'Number,FirstName,LastName,EmailAddress'; skip -= 100; continue; } throw e; }
      for (const u of d.value || []) upsertAgent({ ext: u.Number, first_name: u.FirstName, last_name: u.LastName, email: u.EmailAddress, outbound_cid: u.OutboundCallerID });
      total += (d.value || []).length;
      if ((d.value || []).length < 100) break;
    }
    log('3cx', `Roster synced: ${total} users`);
    return total;
  } catch (e) { warn('3cx', 'Roster sync failed (needs the Configuration API scope):', e.message); }
}

// ---- live presence -----------------------------------------------------------
// presence[ext] = { state: offline|idle|dialing|ringing|talking, since, number, name }
export const presence = new Map();

function stateFrom(dnEntry) {
  const parts = dnEntry.participants || [];
  if (!parts.length) return { state: (dnEntry.devices || []).length ? 'idle' : 'offline' };
  const rank = { Connected: 3, Dialing: 2, Ringing: 1 };
  const p = [...parts].sort((a, b) => (rank[b.status] || 0) - (rank[a.status] || 0))[0];
  const state = p.status === 'Connected' ? 'talking' : p.status === 'Dialing' ? 'dialing' : p.status === 'Ringing' ? 'ringing' : 'busy';
  const num = normalizePhone(p.party_caller_id);
  return { state, number: num ? prettyPhone(num) : (p.party_caller_id || p.party_dn || ''), name: p.party_caller_name || '', callid: p.callid };
}

export function applySnapshot(list) {
  const seen = new Set();
  let changed = false;
  for (const dn of list || []) {
    if (dn.type && !/extension/i.test(dn.type)) continue;
    const ext = String(dn.dn);
    if (config.agentExtensions.length && !config.agentExtensions.includes(ext)) continue;
    seen.add(ext);
    const next = stateFrom(dn);
    const prev = presence.get(ext);
    if (!prev || prev.state !== next.state || prev.callid !== next.callid) {
      presence.set(ext, { ...next, since: Date.now() });
      changed = true;
    }
  }
  if (changed) bus.emit('presence');
}

let snapshotTimer = null;
// Log repeated failures at most once a minute so the log stays readable.
let lastErr = { msg: '', at: 0 };
function warnOnce(msg) {
  if (msg !== lastErr.msg || Date.now() - lastErr.at > 60000) { warn('3cx', msg); lastErr = { msg, at: Date.now() }; }
}
async function refreshSnapshot() {
  try { applySnapshot(await api('/callcontrol')); if (lastErr.msg) { log('3cx', 'Presence snapshot working again'); lastErr = { msg: '', at: 0 }; } }
  catch (e) {
    const hint = e.status === 403 ? ' — check the 3CX API client: Department scope with System Owner role, Call Control API access ticked, Enterprise license, and Console Restrictions' : '';
    warnOnce(`Presence snapshot failed: ${e.message}${hint}`);
  }
}
function debouncedSnapshot() {
  clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(refreshSnapshot, 150);
}

let wsUp = false;
async function runWebSocket() {
  for (let backoff = 1000; ; backoff = Math.min(backoff * 2, 60000)) {
    try {
      const ws = new WebSocket(`wss://${T.fqdn}/callcontrol/ws`, { headers: { Authorization: `Bearer ${await getToken()}` } });
      await new Promise((resolve, reject) => {
        ws.onopen = () => { if (!wsUp) log('3cx', 'Call Control WebSocket connected'); wsUp = true; backoff = 1000; debouncedSnapshot(); };
        ws.onmessage = (m) => {
          try { const d = JSON.parse(m.data); if (d.event && (d.event.event_type === 0 || d.event.event_type === 1)) debouncedSnapshot(); } catch {}
        };
        ws.onerror = (e) => reject(new Error(e.message || 'websocket error'));
        ws.onclose = () => resolve();
      });
      wsUp = false; log('3cx', 'Call Control WebSocket closed, reconnecting');
    } catch (e) { warn('3cx', 'WebSocket error:', e.message); }
    await sleep(backoff);
  }
}

// ---- call log reconciliation (XAPI) --------------------------------------------
const q = (s) => `'${s}'`;
async function fetchCallLog(fromIso, toIso) {
  const fn = `/xapi/v1/ReportCallLogData/Pbx.GetCallLogData(periodFrom=${fromIso},periodTo=${toIso},sourceType=0,sourceFilter=${q('')},` +
    `destinationType=0,destinationFilter=${q('')},callsType=0,callTimeFilterType=0,callTimeFilterFrom=${q('0:00:0')},callTimeFilterTo=${q('0:00:0')},hidePcalls=true)`;
  const rows = [];
  for (let skip = 0; skip < 50000; skip += 100) {
    const d = await api(`${fn}?$top=100&$skip=${skip}&$orderby=SegmentId%20desc`);
    rows.push(...(d.value || []));
    if ((d.value || []).length < 100) break;
  }
  return rows;
}

export async function syncCallLog(fromMs, toMs = Date.now()) {
  const agentExts = new Set(listAgents().map(a => a.ext));
  let inserted = 0, seen = 0, shown = false;
  // query in 1-day windows: 3CX is slow on large ranges
  for (let start = fromMs; start < toMs; start += 86400000) {
    const end = Math.min(toMs, start + 86400000);
    const rows = await fetchCallLog(new Date(start).toISOString(), new Date(end).toISOString());
    for (const row of rows) {
      seen++;
      if (!shown && !kv.get('xapi_fields_logged')) { log('3cx', `Call-log fields: ${Object.keys(row).join(', ')}`); kv.set('xapi_fields_logged', true); shown = true; }
      try { const r = ingestCallLogRow(row, agentExts); if (r?.inserted) inserted++; } catch (e) { warn('3cx', 'Row skipped:', e.message); }
    }
  }
  return { seen, inserted };
}

async function runCallLogSync() {
  let first = true;
  for (;;) {
    // On every start, rescan the last 24 hours (duplicates merge); afterwards only the last 30 minutes.
    const last = kv.get('xapi_cursor_ms', 0);
    const from = first ? Math.min(last || Date.now(), Date.now() - 24 * 3600 * 1000) : last - 30 * 60 * 1000;
    const now = Date.now();
    try {
      if (first && !listAgents().length) await syncRoster().catch(() => {});
      const r = await syncCallLog(from, now);
      kv.set('xapi_cursor_ms', now);
      if (first || r.inserted) log('3cx', `Call log sync: ${r.seen} call-log rows read, ${r.inserted} new calls imported${first ? ' (last 24 hours)' : ''}`);
      first = false;
    } catch (e) { warn('3cx', 'Call log sync failed:', e.message); }
    await sleep(T.xapiSyncMinutes * 60000);
  }
}

export function startThreeCx() {
  if (!threecxConfigured()) { log('3cx', 'Not configured — live presence and call-log sync are off.'); return; }
  syncRoster();
  setInterval(syncRoster, 60 * 60 * 1000);
  if (T.livePresence) {
    runWebSocket();
    refreshSnapshot();
    setInterval(refreshSnapshot, T.presencePollMs); // safety net in case events are missed
  }
  if (T.xapiSync) runCallLogSync();
}
