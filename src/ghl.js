// GoHighLevel (LeadConnector API v2) client + durable sync worker.
// Every call is saved locally first, then pushed from an outbox with retries,
// so a GHL outage or rate limit never loses a call.
import { config } from './config.js';
import { db, getCall, getAgent, listAgents, agentName, ghlSyncOn, DASHBOARD_ONLY_MSG } from './db.js';
import { bus } from './bus.js';
import { log, warn, sleep, prettyPhone, fmtDur } from './util.js';
import { getAnalysis } from './ai.js';

const G = config.ghl;
export const ghlConfigured = () => Boolean(G.enabled && G.token && G.locationId);

// ---- rate-limited request helper -------------------------------------------
let lastSlots = [];
async function throttle() {
  const windowMs = 1000;
  for (;;) {
    const now = Date.now();
    lastSlots = lastSlots.filter(t => now - t < windowMs);
    if (lastSlots.length < G.maxPerSecond) { lastSlots.push(now); return; }
    await sleep(windowMs - (now - lastSlots[0]) + 5);
  }
}

export async function ghl(method, path, body, query, version) {
  await throttle();
  const url = new URL(G.apiBase + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${G.token}`,
      Version: version || G.apiVersion,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`GHL ${method} ${path} → ${res.status}: ${(data.message || data.error || text || '').toString().slice(0, 300)}`);
    err.status = res.status;
    err.data = data;
    err.retryAfter = parseInt(res.headers.get('retry-after') || '0', 10);
    throw err;
  }
  return data;
}

export const contactUrl = (id) => id ? `${G.appUrl}/v2/location/${G.locationId}/contacts/detail/${id}` : '';

// ---- GHL users ↔ 3CX agents --------------------------------------------------
let usersCache = { at: 0, users: [] };
export async function ghlUsers() {
  if (Date.now() - usersCache.at < 30 * 60 * 1000) return usersCache.users;
  try {
    const d = await ghl('GET', '/users/', null, { locationId: G.locationId });
    usersCache = { at: Date.now(), users: d.users || [] };
  } catch (e) { warn('ghl', 'Could not list users (needs users.readonly scope):', e.message); usersCache.at = Date.now(); }
  return usersCache.users;
}

async function ghlUserFor(agent) {
  if (!agent) return '';
  if (G.agentUserMap[agent.ext]) return G.agentUserMap[agent.ext];
  if (agent.ghl_user_id) return agent.ghl_user_id;
  const users = await ghlUsers();
  const email = (agent.email || '').toLowerCase();
  const name = agentName(agent).toLowerCase();
  const u = users.find(x => email && (x.email || '').toLowerCase() === email)
        || users.find(x => (x.name || `${x.firstName || ''} ${x.lastName || ''}`).trim().toLowerCase() === name);
  if (u) db.prepare('UPDATE agents SET ghl_user_id=? WHERE ext=?').run(u.id, agent.ext);
  return u?.id || '';
}

// ---- contact lookup (also used by the 3CX caller-ID lookup) ------------------
export async function findContactByPhone(e164) {
  if (!e164) return null;
  try {
    const d = await ghl('GET', '/contacts/search/duplicate', null, { locationId: G.locationId, number: e164 });
    if (d.contact?.id) return d.contact;
  } catch (e) { if (e.status !== 404 && e.status !== 400) throw e; }
  const d2 = await ghl('POST', '/contacts/search', { locationId: G.locationId, pageLimit: 1, query: e164.replace(/^\+1/, '') });
  return d2.contacts?.[0] || null;
}

// ---- push one call -----------------------------------------------------------
function outcomeLabel(c) {
  return { connected: 'Connected', no_answer: 'No answer', answered: 'Answered', missed: 'Missed' }[c.outcome] || c.outcome;
}

function noteBody(c, agent) {
  const when = new Date(c.start_ms).toLocaleString('en-US', { timeZone: config.timezone, dateStyle: 'medium', timeStyle: 'short' });
  const lines = [
    `📞 3CX ${c.direction === 'outbound' ? 'Outbound' : 'Inbound'} call — ${outcomeLabel(c)}`,
    `Agent: ${agentName(agent)} (ext ${c.agent_ext})`,
    `Number: ${prettyPhone(c.number_e164)}`,
    `When: ${when}`,
    `Talk time: ${c.talk_sec ? fmtDur(c.talk_sec) : '—'}${c.ring_sec ? `  ·  Ring: ${c.ring_sec}s` : ''}`,
  ];
  if (c.queue_ext) lines.push(`Queue: ${c.queue_ext}`);
  if (c.recording_url) lines.push(`Recording: ${c.recording_url}`);
  if (c.summary) lines.push('', `Summary: ${c.summary}`);
  if (c.transcription) lines.push('', 'Transcript:', c.transcription.slice(0, 4000));
  lines.push('', `Dashboard: ${config.publicUrl}/#/call/${c.id}`);
  return lines.join('\n');
}

async function pushCall(c) {
  const agent = getAgent(c.agent_ext);
  const userId = await ghlUserFor(agent);
  const tagBase = G.tagPrefix ? `${G.tagPrefix} ` : '';
  const tags = [`${tagBase}${c.direction}`, `${tagBase}${c.outcome.replace('_', ' ')}`];
  if (c.talk_sec >= config.conversationSeconds) tags.push(`${tagBase}conversation`);

  // 1) find or create the contact
  let contactId = c.ghl_contact_id;
  let created = 0;
  if (!contactId) {
    const found = await findContactByPhone(c.number_e164);
    if (found) contactId = found.id;
  }
  if (!contactId) {
    if (!G.createContacts) return { skipped: 'No matching GHL contact (GHL_CREATE_CONTACTS=false)' };
    const body = { locationId: G.locationId, phone: c.number_e164, source: '3CX', tags };
    if (c.contact_name) { const [f, ...rest] = c.contact_name.split(' '); body.firstName = f; if (rest.length) body.lastName = rest.join(' '); }
    if (G.assignToAgent && userId) body.assignedTo = userId;
    const d = await ghl('POST', '/contacts/upsert', body);
    contactId = d.contact?.id || d.id;
    created = d.new ? 1 : 0;
    if (!contactId) throw new Error('Upsert returned no contact id');
  } else {
    await ghl('POST', `/contacts/${contactId}/tags`, { tags });
  }

  // 2) note with the call details
  if (G.addNotes) {
    await ghl('POST', `/contacts/${contactId}/notes`, { body: noteBody(c, agent), ...(userId ? { userId } : {}) });
  }

  // 3) optional custom fields / assignment
  const customFields = [];
  if (G.fieldLastCallAt) customFields.push({ id: G.fieldLastCallAt, field_value: new Date(c.start_ms).toISOString() });
  if (G.fieldLastCallAgent) customFields.push({ id: G.fieldLastCallAgent, field_value: agentName(agent) });
  if (G.fieldLastCallOutcome) customFields.push({ id: G.fieldLastCallOutcome, field_value: outcomeLabel(c) });
  if (G.fieldTotalCalls) {
    const n = db.prepare('SELECT COUNT(*) n FROM calls WHERE number_e164=?').get(c.number_e164).n;
    customFields.push({ id: G.fieldTotalCalls, field_value: n });
  }
  const update = {};
  if (customFields.length) update.customFields = customFields;
  if (G.assignToAgent && userId && !created) update.assignedTo = userId;
  if (Object.keys(update).length) await ghl('PUT', `/contacts/${contactId}`, update);

  return { contactId, created };
}

// ---- outbox worker -----------------------------------------------------------
const MAX_ATTEMPTS = 8;
let running = false;
let wake = null;

export function kickSync() { if (wake) wake(); }

async function processOne(c) {
  if (!ghlSyncOn(c.agent_ext)) { // checked at send time too, so retries and late setting changes are covered
    db.prepare(`UPDATE calls SET ghl_status='skipped', ghl_error=?, updated_ms=? WHERE id=?`).run(DASHBOARD_ONLY_MSG, Date.now(), c.id);
    return;
  }
  try {
    const r = await pushCall(c);
    if (r.skipped) {
      db.prepare(`UPDATE calls SET ghl_status='skipped', ghl_error=?, updated_ms=? WHERE id=?`).run(r.skipped, Date.now(), c.id);
    } else {
      db.prepare(`UPDATE calls SET ghl_status='synced', ghl_error='', ghl_contact_id=?, ghl_contact_created=?, ghl_synced_ms=?, ghl_attempts=ghl_attempts+1, updated_ms=? WHERE id=?`)
        .run(r.contactId, r.created, Date.now(), Date.now(), c.id);
      log('ghl', `call #${c.id} → contact ${r.contactId}${r.created ? ' (new)' : ''}`);
    }
  } catch (e) {
    const attempts = c.ghl_attempts + 1;
    const permanent = e.status && e.status >= 400 && e.status < 500 && e.status !== 429 && e.status !== 408;
    const delay = e.retryAfter ? e.retryAfter * 1000 : Math.min(60 * 60 * 1000, 15000 * 2 ** (attempts - 1));
    const failed = permanent || attempts >= MAX_ATTEMPTS;
    db.prepare(`UPDATE calls SET ghl_status=?, ghl_error=?, ghl_attempts=?, ghl_next_attempt_ms=?, updated_ms=? WHERE id=?`)
      .run(failed ? 'failed' : 'pending', e.message.slice(0, 500), attempts, Date.now() + delay, Date.now(), c.id);
    warn('ghl', `call #${c.id} attempt ${attempts} ${failed ? 'FAILED' : 'will retry'}: ${e.message}`);
  }
  bus.emit('call', { id: c.id, agent_ext: c.agent_ext, inserted: false });
}

export async function startGhlWorker() {
  if (running) return;
  running = true;
  if (!ghlConfigured()) { log('ghl', 'GHL sync disabled or not configured — calls are stored locally only.'); return; }
  // Catch up: call-log calls from the last 24 hours that were held back while history pushing was off.
  if (process.env.XAPI_PUSH_TO_GHL !== 'false') {
    const n = db.prepare(`UPDATE calls SET ghl_status='pending', ghl_error='', ghl_next_attempt_ms=0
      WHERE ghl_status='skipped' AND source='xapi' AND number_e164 <> '' AND start_ms > ? AND ghl_error LIKE 'Recovered from 3CX call log%'`).run(Date.now() - 86400000).changes;
    if (n) log('ghl', `Queued ${n} call(s) from the 3CX call log (last 24 hours) for GHL`);
  }
  log('ghl', `Sync worker started for location ${G.locationId}`);
  bus.on('call', (e) => { if (e.inserted) kickSync(); });
  bus.on('transcript', (e) => pushTranscript(e.call_id).catch(err => warn('ghl', `Transcript note for call #${e.call_id}: ${err.message}`)));
  if (G.addAiNotes) bus.on('analysis', (e) => pushAiReview(e.call_id).catch(err => warn('ghl', `AI note for call #${e.call_id}: ${err.message}`)));
  for (;;) {
    const batch = db.prepare(`SELECT * FROM calls WHERE ghl_status='pending' AND ghl_next_attempt_ms <= ? ORDER BY start_ms LIMIT 20`).all(Date.now());
    for (const c of batch) await processOne(c);
    if (!batch.length) await new Promise(r => { wake = r; setTimeout(r, 10000); });
    wake = null;
  }
}

// When a recording is transcribed after the call was already logged, add the transcript as its own note.
async function pushTranscript(callId) {
  const c = getCall(callId);
  if (!c?.ghl_contact_id || c.ghl_status !== 'synced' || !c.transcription) return;
  if (db.prepare('SELECT 1 FROM kv WHERE key=?').get(`txnote:${callId}`)) return;
  db.prepare('INSERT OR IGNORE INTO kv(key,value) VALUES(?,?)').run(`txnote:${callId}`, '1');
  await ghl('POST', `/contacts/${c.ghl_contact_id}/notes`, { body: `📝 Call transcript — ext ${c.agent_ext}, ${c.local_date}\n\n${c.transcription.slice(0, 20000)}\n\nFull call: ${config.publicUrl}/#/call/${callId}` });
}

// After AI analysis, add a short review note + interest tag to the GHL contact (once per call).
const OUT = { meeting_booked: 'Meeting booked', interested_follow_up: 'Interested — follow up', callback_requested: 'Callback requested', send_info: 'Send info', not_interested: 'Not interested', do_not_call: 'Do not call', unclear: 'Unclear' };
async function pushAiReview(callId) {
  const c = getCall(callId), a = getAnalysis(callId);
  if (!c?.ghl_contact_id || c.ghl_status !== 'synced' || a?.status !== 'done' || a.model === 'demo-simulator') return;
  if (db.prepare('SELECT 1 FROM kv WHERE key=?').get(`ainote:${callId}`)) return;
  const d = a.data, tagBase = G.tagPrefix ? `${G.tagPrefix} ` : '';
  const level = d.interest.end >= 70 ? 'high' : d.interest.end >= 40 ? 'medium' : 'low';
  const body = [`🤖 AI call review — ${OUT[d.outcome] || d.outcome}`, `Interest: ${d.interest.start} → ${d.interest.end} / 100 (${level})  ·  Sentiment: ${d.sentiment.caller_end > 0 ? '+' : ''}${d.sentiment.caller_end}`,
    `Next step: ${d.next_step.agreed ? d.next_step.detail : 'none agreed — ' + d.next_step.detail}`, '', d.summary,
    ...(d.objections || []).map(o => `Objection: "${o.quote}" (${o.handled === 'yes' ? 'handled' : 'open'})`),
    ...(d.buying_signals || []).map(b => `Buying signal: "${b.quote}"`), '', `Full review: ${config.publicUrl}/#/call/${callId}`].join('\n');
  await ghl('POST', `/contacts/${c.ghl_contact_id}/notes`, { body });
  await ghl('POST', `/contacts/${c.ghl_contact_id}/tags`, { tags: [`${tagBase}interest ${level}`, ...(d.outcome === 'meeting_booked' ? [`${tagBase}meeting booked`] : [])] });
  db.prepare('INSERT OR IGNORE INTO kv(key,value) VALUES(?,?)').run(`ainote:${callId}`, '1');
}

// ---- helpers for the dialer / dispositions / follow-ups ----
export async function contactsByTag(tag, limit = 200) {
  const d = await ghl('POST', '/contacts/search', { locationId: G.locationId, pageLimit: Math.min(500, limit), filters: [{ field: 'tags', operator: 'eq', value: tag }], sort: [{ field: 'dateUpdated', direction: 'asc' }] });
  return d.contacts || [];
}
export async function getContact(id) { return (await ghl('GET', `/contacts/${id}`)).contact; }
export const addTags = (id, tags) => ghl('POST', `/contacts/${id}/tags`, { tags });
export const addNote = (id, body, userId) => ghl('POST', `/contacts/${id}/notes`, { body, ...(userId ? { userId } : {}) });
export const createTask = (id, { title, body, dueDate, assignedTo }) => ghl('POST', `/contacts/${id}/tasks`, { title, body: body || '', dueDate, completed: false, ...(assignedTo ? { assignedTo } : {}) });
export async function setOpportunity({ contactId, pipelineId, stageId, status, name, assignedTo }) {
  const body = { pipelineId, locationId: G.locationId, name, status: status || 'open', contactId, ...(stageId ? { pipelineStageId: stageId } : {}), ...(assignedTo ? { assignedTo } : {}) };
  try { return await ghl('POST', '/opportunities/', body); }
  catch (e) {
    const existing = e.data?.meta?.existingId;
    if (e.status === 400 && existing) return ghl('PUT', `/opportunities/${existing}`, { ...(stageId ? { pipelineStageId: stageId } : {}), status: body.status });
    throw e;
  }
}
export const sendMessage = ({ type, contactId, message, subject, html }) =>
  ghl('POST', '/conversations/messages', { type, contactId, ...(message ? { message } : {}), ...(subject ? { subject } : {}), ...(html ? { html } : {}) }, null, '2021-04-15');
export async function listPipelines() { return (await ghl('GET', '/opportunities/pipelines', null, { locationId: G.locationId })).pipelines || []; }
export { ghlUserFor };

export function retryCall(id) {
  db.prepare(`UPDATE calls SET ghl_status='pending', ghl_next_attempt_ms=0, ghl_attempts=0, ghl_error='' WHERE id=? AND number_e164<>''`).run(Number(id));
  kickSync();
  return getCall(id);
}
export function retryAllFailed() {
  const r = db.prepare(`UPDATE calls SET ghl_status='pending', ghl_next_attempt_ms=0, ghl_attempts=0 WHERE ghl_status='failed'`).run();
  kickSync();
  return r.changes;
}

export { listAgents };
