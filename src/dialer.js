// Power-dial queue, compliance guard, one-tap dispositions and the pre-call brief.
// Calls are placed through the agent's own 3CX extension (Call Control API makecall) — not the GHL dialer.
import { config } from './config.js';
import { db, getAgent, agentName, getCall, ghlSyncOn } from './db.js';
import { bus } from './bus.js';
import { getSettings, fill, DISPOSITIONS } from './settings.js';
import { setVoicemail } from './voicemail.js';
// The agent's one-tap outcome is better evidence than transcript detection.
const HUMAN = new Set(['meeting_booked', 'interested', 'callback', 'not_interested', 'wrong_number', 'do_not_call']);
function voicemailFromDisposition(callId, disposition) {
  if (disposition === 'voicemail') setVoicemail(callId, 1, 'agent');
  else if (HUMAN.has(disposition)) setVoicemail(callId, 0, 'agent');
}
import { enqueue, onJob } from './jobs.js';
import { ghlConfigured, contactsByTag, getContact, addTags, addNote, createTask, setOpportunity, sendMessage, ghlUserFor, contactUrl } from './ghl.js';
import { makeCall, hangUp, presence, threecxConfigured } from './threecx.js';
import { ingestJournal } from './ingest.js';
import { normalizePhone, prettyPhone, fmtDur, log, warn } from './util.js';

db.exec(`
CREATE TABLE IF NOT EXISTS dial_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_ext TEXT NOT NULL, source TEXT, contact_id TEXT DEFAULT '',
  name TEXT DEFAULT '', company TEXT DEFAULT '', number_e164 TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  position INTEGER, attempts INTEGER DEFAULT 0, result TEXT DEFAULT '', data TEXT DEFAULT '{}', created_ms INTEGER, updated_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dq_agent ON dial_queue(agent_ext, status, position);
CREATE TABLE IF NOT EXISTS dispositions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_ext TEXT NOT NULL, username TEXT, contact_id TEXT DEFAULT '', number_e164 TEXT DEFAULT '',
  disposition TEXT NOT NULL, note TEXT DEFAULT '', callback_ms INTEGER DEFAULT 0, call_id INTEGER DEFAULT 0, queue_item_id INTEGER DEFAULT 0,
  local_date TEXT, created_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dispo ON dispositions(agent_ext, created_ms);
CREATE INDEX IF NOT EXISTS idx_dispo_num ON dispositions(number_e164, created_ms);
CREATE TABLE IF NOT EXISTS dnc (number_e164 TEXT PRIMARY KEY, reason TEXT DEFAULT '', added_by TEXT DEFAULT '', created_ms INTEGER);
CREATE TABLE IF NOT EXISTS compliance_log (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_ext TEXT, number_e164 TEXT, reason TEXT, created_ms INTEGER);
`);

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

// ---------------------------------------------------------------- time zones & calling window
const STATE_TZ = {
  CT: 'America/New_York', DE: 'America/New_York', DC: 'America/New_York', FL: 'America/New_York', GA: 'America/New_York', IN: 'America/Indiana/Indianapolis',
  KY: 'America/New_York', ME: 'America/New_York', MD: 'America/New_York', MA: 'America/New_York', MI: 'America/Detroit', NH: 'America/New_York', NJ: 'America/New_York',
  NY: 'America/New_York', NC: 'America/New_York', OH: 'America/New_York', PA: 'America/New_York', RI: 'America/New_York', SC: 'America/New_York', VT: 'America/New_York',
  VA: 'America/New_York', WV: 'America/New_York', AL: 'America/Chicago', AR: 'America/Chicago', IL: 'America/Chicago', IA: 'America/Chicago', KS: 'America/Chicago',
  LA: 'America/Chicago', MN: 'America/Chicago', MS: 'America/Chicago', MO: 'America/Chicago', NE: 'America/Chicago', ND: 'America/Chicago', OK: 'America/Chicago',
  SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', WI: 'America/Chicago', AZ: 'America/Phoenix', CO: 'America/Denver', ID: 'America/Boise',
  MT: 'America/Denver', NM: 'America/Denver', UT: 'America/Denver', WY: 'America/Denver', CA: 'America/Los_Angeles', NV: 'America/Los_Angeles', OR: 'America/Los_Angeles',
  WA: 'America/Los_Angeles', AK: 'America/Anchorage', HI: 'Pacific/Honolulu', PR: 'America/Puerto_Rico',
};
const STATE_NAMES = { 'new hampshire': 'NH', massachusetts: 'MA', maine: 'ME', vermont: 'VT', 'new york': 'NY', connecticut: 'CT', 'rhode island': 'RI', california: 'CA', texas: 'TX', florida: 'FL' };
function leadTz(c) {
  if (c?.timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: c.timezone }); return { tz: c.timezone, guessed: false }; } catch {} }
  const st = String(c?.state || '').trim(); const code = st.length === 2 ? st.toUpperCase() : STATE_NAMES[st.toLowerCase()];
  if (code && STATE_TZ[code]) return { tz: STATE_TZ[code], guessed: false };
  return { tz: config.timezone, guessed: true };
}
function hourIn(tz) { return parseInt(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date()), 10); }
const timeIn = (tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date());

// ---------------------------------------------------------------- compliance guard
const isDncTag = (tags) => (tags || []).some(t => /^(dnc|do not call|do-not-call)$/i.test(String(t)));
export function checkCompliance(number, contact = {}) {
  const s = getSettings().compliance, block = [], warnings = [];
  if (!number) block.push('No valid phone number');
  if (number && db.prepare('SELECT 1 FROM dnc WHERE number_e164=?').get(number)) block.push('Number is on your do-not-call list');
  if (contact.dnd || isDncTag(contact.tags)) block.push('Contact is marked Do Not Disturb / DNC in GHL');
  const { tz, guessed } = leadTz(contact); const h = hourIn(tz);
  if (h < s.startHour || h >= s.endHour) block.push(`Outside calling hours — it's ${timeIn(tz)} for this lead (allowed ${s.startHour}:00–${s.endHour}:00)`);
  if (guessed) warnings.push(`Lead time zone unknown — assumed ${tz.split('/').pop().replace('_', ' ')}`);
  if (number) {
    const n = db.prepare(`SELECT COUNT(*) n FROM calls WHERE number_e164=? AND direction='outbound' AND start_ms > ?`).get(number, Date.now() - 7 * 86400000).n;
    if (s.maxAttemptsPerWeek && n >= s.maxAttemptsPerWeek) block.push(`Already called ${n}× this week (limit ${s.maxAttemptsPerWeek})`);
    const last = db.prepare(`SELECT MAX(start_ms) t FROM calls WHERE number_e164=? AND direction='outbound'`).get(number).t;
    const cool = getSettings().queue.cooldownHours;
    if (last && Date.now() - last < cool * 3600000) warnings.push(`Called ${fmtDur((Date.now() - last) / 1000)} ago`);
  }
  return { ok: !block.length, block, warnings, leadTime: timeIn(tz), tz };
}
function logBlock(ext, number, reasons) {
  db.prepare('INSERT INTO compliance_log(agent_ext, number_e164, reason, created_ms) VALUES(?,?,?,?)').run(ext, number || '', reasons.join('; ').slice(0, 300), Date.now());
}
export function addDnc(number, reason, by) {
  const n = normalizePhone(number); if (!n) throw err('Invalid number');
  db.prepare('INSERT INTO dnc(number_e164, reason, added_by, created_ms) VALUES(?,?,?,?) ON CONFLICT(number_e164) DO NOTHING').run(n, String(reason || '').slice(0, 200), by || '', Date.now());
  db.prepare(`UPDATE dial_queue SET status='skipped', result='dnc' WHERE number_e164=? AND status='pending'`).run(n);
  return n;
}
export const listDnc = () => db.prepare('SELECT * FROM dnc ORDER BY created_ms DESC LIMIT 1000').all();
export const removeDnc = (n) => db.prepare('DELETE FROM dnc WHERE number_e164=?').run(normalizePhone(n) || n);
export const complianceLog = (limit = 100) => db.prepare('SELECT * FROM compliance_log ORDER BY id DESC LIMIT ?').all(limit);

// ---------------------------------------------------------------- queue
function contactRow(c) {
  const name = `${c.firstName || ''} ${c.lastName || ''}`.trim() || c.contactName || c.companyName || '';
  return { contact_id: c.id || '', name, company: c.companyName || '', number_e164: normalizePhone(c.phone),
    data: JSON.stringify({ firstName: c.firstName || '', email: c.email || '', state: c.state || '', city: c.city || '', timezone: c.timezone || '', tags: c.tags || [], dnd: Boolean(c.dnd), source: c.source || '' }) };
}

export async function loadQueue(user, tag) {
  if (!user.ext) throw err('Your user has no 3CX extension');
  tag = String(tag || '').trim().slice(0, 60);
  if (!tag) throw err('Choose a list (GHL tag)');
  let contacts;
  if (ghlConfigured()) contacts = await contactsByTag(tag, 300);
  else if (config.demoMode) contacts = demoContacts(user.ext);
  else throw err('GoHighLevel is not configured');
  const now = Date.now(), skipped = { noPhone: 0, dnc: 0, limit: 0 };
  db.exec('BEGIN');
  db.prepare(`UPDATE dial_queue SET status='skipped', result='replaced' WHERE agent_ext=? AND status IN ('pending','active')`).run(user.ext);
  const ins = db.prepare(`INSERT INTO dial_queue(agent_ext, source, contact_id, name, company, number_e164, position, data, created_ms, updated_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`);
  let pos = 0;
  for (const c of contacts) {
    const r = contactRow(c);
    if (!r.number_e164) { skipped.noPhone++; continue; }
    const chk = checkCompliance(r.number_e164, JSON.parse(r.data));
    if (chk.block.some(b => /do-not-call|DNC/.test(b))) { skipped.dnc++; continue; }
    if (chk.block.some(b => /this week/.test(b))) { skipped.limit++; continue; }
    ins.run(user.ext, tag, r.contact_id, r.name, r.company, r.number_e164, ++pos, r.data, now, now);
  }
  db.exec('COMMIT');
  bus.emit('queue', { ext: user.ext });
  return { loaded: pos, skipped };
}

export function queueState(ext) {
  const items = db.prepare(`SELECT * FROM dial_queue WHERE agent_ext=? AND status IN ('active','dialing','pending') ORDER BY CASE status WHEN 'dialing' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, position LIMIT 8`).all(ext)
    .map(i => ({ ...i, data: JSON.parse(i.data || '{}'), phone: prettyPhone(i.number_e164) }));
  const counts = Object.fromEntries(db.prepare(`SELECT status, COUNT(*) n FROM dial_queue WHERE agent_ext=? AND created_ms > ? GROUP BY status`).all(ext, Date.now() - 86400000).map(r => [r.status, r.n]));
  const tag = db.prepare(`SELECT source FROM dial_queue WHERE agent_ext=? ORDER BY id DESC LIMIT 1`).get(ext)?.source || '';
  return { items, counts, tag, settings: { tags: getSettings().queue.tags, autoAdvanceSeconds: getSettings().queue.autoAdvanceSeconds, disclosure: getSettings().compliance.disclosure } };
}

function ownItem(ext, id) {
  const it = db.prepare('SELECT * FROM dial_queue WHERE id=? AND agent_ext=?').get(Number(id), ext);
  if (!it) throw err('Queue item not found', 404);
  return { ...it, data: JSON.parse(it.data || '{}') };
}
export function skipItem(user, id) {
  ownItem(user.ext, id);
  db.prepare(`UPDATE dial_queue SET status='skipped', result='skipped', updated_ms=? WHERE id=?`).run(Date.now(), Number(id));
  bus.emit('queue', { ext: user.ext });
}

function dialString(e164) {
  const d = getSettings().dial; const digits = e164.replace(/\D/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  const s = d.format === 'e164' ? e164 : d.format === 'eleven' ? '1' + national : national;
  return (d.prefix || '') + s;
}

/** Dial a queue item or a raw number (click-to-call). Compliance is enforced server-side. */
export async function dial(user, { itemId, number }) {
  if (!user.ext) throw err('Your user has no 3CX extension');
  let item = null, contact = {};
  if (itemId) { item = ownItem(user.ext, itemId); number = item.number_e164; contact = item.data; }
  number = normalizePhone(number);
  const chk = checkCompliance(number, contact);
  if (!chk.ok) { logBlock(user.ext, number, chk.block); throw Object.assign(err(chk.block.join(' · '), 409), { compliance: chk }); }
  if (item) db.prepare(`UPDATE dial_queue SET status='dialing', attempts=attempts+1, updated_ms=? WHERE id=?`).run(Date.now(), item.id);
  try {
    if (config.demoMode && !threecxConfigured()) simulateCall(user.ext, number, item);
    else await makeCall(user.ext, dialString(number));
  } catch (e) {
    if (item) db.prepare(`UPDATE dial_queue SET status='active', updated_ms=? WHERE id=?`).run(Date.now(), item.id);
    throw err(`3CX could not place the call: ${e.message}`, 502);
  }
  log('dialer', `ext ${user.ext} dialing ${number}`);
  bus.emit('queue', { ext: user.ext });
  return { ok: true, number, warnings: chk.warnings };
}
export async function hangup(user) {
  if (!user.ext) throw err('No extension');
  if (config.demoMode && !threecxConfigured()) return endSimulated(user.ext);
  await hangUp(user.ext);
}

// ---------------------------------------------------------------- dispositions
export function dispose(user, { itemId, number, contactId, disposition, note, callbackAt }) {
  if (!user.ext) throw err('Your user has no 3CX extension');
  if (!DISPOSITIONS.includes(disposition)) throw err('Unknown outcome');
  let item = null;
  if (itemId) { item = ownItem(user.ext, itemId); number = item.number_e164; contactId = item.contact_id; }
  number = normalizePhone(number);
  const cbMs = callbackAt ? Date.parse(callbackAt) : 0;
  const now = Date.now();
  const call = number ? db.prepare(`SELECT id FROM calls WHERE agent_ext=? AND number_e164=? AND start_ms > ? ORDER BY start_ms DESC LIMIT 1`).get(user.ext, number, now - 20 * 60000) : null;
  if (!contactId && call) contactId = getCall(call.id)?.ghl_contact_id || '';
  const date = new Date(now).toLocaleDateString('en-CA', { timeZone: config.timezone });
  const r = db.prepare(`INSERT INTO dispositions(agent_ext, username, contact_id, number_e164, disposition, note, callback_ms, call_id, queue_item_id, local_date, created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(user.ext, user.username, contactId || '', number || '', disposition, String(note || '').slice(0, 1000), Number.isFinite(cbMs) ? cbMs : 0, call?.id || 0, item?.id || 0, date, now);
  if (call) { db.prepare('UPDATE calls SET disposition=? WHERE id=?').run(disposition, call.id); voicemailFromDisposition(call.id, disposition); }
  if (item) db.prepare(`UPDATE dial_queue SET status='done', result=?, updated_ms=? WHERE id=?`).run(disposition, now, item.id);
  if (disposition === 'do_not_call' && number) addDnc(number, 'Agent marked Do not call', user.username);
  const id = Number(r.lastInsertRowid);
  if (contactId && ghlConfigured() && ghlSyncOn(user.ext)) enqueue('dispo', { id });
  bus.emit('disposition', { id, ext: user.ext, agent: agentName(getAgent(user.ext)) || user.name, disposition });
  bus.emit('queue', { ext: user.ext });
  return { id };
}

// Link a disposition saved before 3CX journaled the call.
bus.on('call', (e) => {
  if (!e.inserted) return;
  const c = getCall(e.id); if (!c?.number_e164) return;
  const d = db.prepare(`SELECT id, disposition FROM dispositions WHERE agent_ext=? AND number_e164=? AND call_id=0 AND created_ms > ? ORDER BY id DESC LIMIT 1`).get(c.agent_ext, c.number_e164, Date.now() - 20 * 60000);
  if (d) { db.prepare('UPDATE dispositions SET call_id=? WHERE id=?').run(c.id, d.id); db.prepare('UPDATE calls SET disposition=? WHERE id=?').run(d.disposition, c.id); voicemailFromDisposition(c.id, d.disposition); }
});

// GHL side effects for a disposition (runs in the durable job queue).
onJob('dispo', async ({ id }) => {
  const d = db.prepare('SELECT * FROM dispositions WHERE id=?').get(id); if (!d?.contact_id || !ghlSyncOn(d.agent_ext)) return;
  const S = getSettings(), cfg = S.dispositions[d.disposition] || {};
  const agent = getAgent(d.agent_ext); const userId = await ghlUserFor(agent);
  const c = await getContact(d.contact_id);
  const vars = { firstName: c?.firstName || 'there', name: `${c?.firstName || ''} ${c?.lastName || ''}`.trim() || c?.companyName || prettyPhone(d.number_e164),
    company: c?.companyName || '', agentName: agentName(agent), agentFirstName: (agentName(agent) || '').split(' ')[0], brand: S.brandName,
    callbackTime: d.callback_ms ? new Date(d.callback_ms).toLocaleString('en-US', { timeZone: config.timezone, dateStyle: 'medium', timeStyle: 'short' }) : '' };
  const prefix = config.ghl.tagPrefix ? `${config.ghl.tagPrefix} ` : '';
  await addTags(d.contact_id, [`${prefix}${(cfg.label || d.disposition).toLowerCase()}`, ...(d.disposition === 'do_not_call' ? ['DNC'] : [])]);
  await addNote(d.contact_id, `☎️ Outcome: ${cfg.label || d.disposition} — ${vars.agentName}${d.note ? `\n${d.note}` : ''}${vars.callbackTime ? `\nCallback: ${vars.callbackTime}` : ''}`, userId);
  if (S.ghl.pipelineId && (cfg.stageId || cfg.status)) await setOpportunity({ contactId: d.contact_id, pipelineId: S.ghl.pipelineId, stageId: cfg.stageId, status: cfg.status || 'open', name: vars.name, assignedTo: userId });
  if (cfg.task) {
    const due = d.callback_ms || Date.now() + (cfg.taskDays || 0) * 86400000 + 3600000;
    await createTask(d.contact_id, { title: fill(cfg.taskTitle || `Follow up with {name}`, vars), body: d.note || '', dueDate: new Date(due).toISOString(), assignedTo: userId });
  }
  const canMessage = c && !c.dnd && d.disposition !== 'do_not_call' && d.disposition !== 'wrong_number';
  if (canMessage && cfg.sms && c.phone) await sendMessage({ type: 'SMS', contactId: d.contact_id, message: fill(cfg.sms, vars) });
  if (canMessage && cfg.emailSubject && cfg.emailBody && c.email) await sendMessage({ type: 'Email', contactId: d.contact_id, subject: fill(cfg.emailSubject, vars), html: fill(cfg.emailBody, vars).replace(/\n/g, '<br>') });
});

// ---------------------------------------------------------------- pre-call brief
const OBJ = { price: 'price', timing: 'timing', no_need: 'no need', incumbent: 'already has a provider', contract: 'in a contract', authority: 'not the decision maker', send_info: '"send me info"', trust: 'trust' };
export async function brief(user, { itemId, number, contactId }) {
  let item = null, contact = {};
  if (itemId) { item = ownItem(user.ext, itemId); number = item.number_e164; contactId = item.contact_id; contact = { ...item.data, name: item.name, company: item.company }; }
  number = normalizePhone(number);
  if (!number) throw err('Invalid number');
  if (!item && contactId && ghlConfigured()) { try { const c = await getContact(contactId); contact = { ...c, name: `${c.firstName || ''} ${c.lastName || ''}`.trim(), company: c.companyName }; } catch {} }
  const history = db.prepare(`SELECT c.id, c.agent_ext, c.direction, c.outcome, c.start_ms, c.talk_sec, c.disposition, c.contact_name, c.ghl_contact_id, a.data adata
    FROM calls c LEFT JOIN call_analysis a ON a.call_id=c.id AND a.status='done' WHERE c.number_e164=? ORDER BY c.start_ms DESC LIMIT 10`).all(number);
  const lastDispo = db.prepare(`SELECT disposition, note, callback_ms, created_ms, agent_ext FROM dispositions WHERE number_e164=? ORDER BY id DESC LIMIT 1`).get(number);
  const analyses = history.filter(h => h.adata).map(h => ({ id: h.id, ...JSON.parse(h.adata) }));
  const last = analyses[0];
  const objections = []; const seen = new Set();
  for (const a of analyses) for (const o of a.objections || []) if (!seen.has(o.category)) { seen.add(o.category); objections.push({ category: o.category, label: OBJ[o.category] || o.category, quote: o.quote, handled: o.handled, response: o.better_response }); }
  const S = getSettings(); const me = agentName(getAgent(user.ext)) || user.name || '';
  const first = contact.firstName || (contact.name || history[0]?.contact_name || '').split(' ')[0] || '';
  let opener;
  if (lastDispo?.disposition === 'callback') opener = `Hi${first ? ' ' + first : ''}, it's ${me.split(' ')[0]} from ${S.brandName} — you asked me to call back${lastDispo.callback_ms ? ' around now' : ''}. Is this still a good time?`;
  else if (last?.next_step?.detail && !last.next_step.agreed) opener = `Hi${first ? ' ' + first : ''}, ${me.split(' ')[0]} from ${S.brandName} following up on our last chat. ${last.interest?.biggest_driver_up && last.interest.biggest_driver_up !== 'none' ? 'You mentioned that ' + last.interest.biggest_driver_up.toLowerCase().replace(/^agent /, '') + ' — ' : ''}do you have two minutes?`;
  else if (history.some(h => h.outcome === 'connected')) opener = `Hi${first ? ' ' + first : ''}, it's ${me.split(' ')[0]} with ${S.brandName} — we spoke a little while back. I'll be quick: is now an okay time?`;
  else opener = `Hi${first ? ' ' + first : ''}, this is ${me.split(' ')[0]} with ${S.brandName}. I know I'm calling out of the blue — can I take 30 seconds to tell you why, and you tell me if it's worth continuing?`;
  const names = new Map(db.prepare('SELECT ext FROM agents').all().map(a => [a.ext, agentName(getAgent(a.ext))]));
  return {
    number, phone: prettyPhone(number), contact: { id: contactId || history.find(h => h.ghl_contact_id)?.ghl_contact_id || '', name: contact.name || history[0]?.contact_name || '', company: contact.company || '', email: contact.email || '', city: contact.city || '', state: contact.state || '' },
    contactUrl: contactUrl(contactId || history.find(h => h.ghl_contact_id)?.ghl_contact_id || ''),
    compliance: checkCompliance(number, contact), disclosure: S.compliance.disclosure,
    attempts: history.filter(h => h.direction === 'outbound').length,
    history: history.map(h => ({ id: h.id, agent: names.get(h.agent_ext) || `Ext ${h.agent_ext}`, outcome: h.outcome, disposition: h.disposition, start_ms: h.start_ms, talk_sec: h.talk_sec })),
    lastDisposition: lastDispo ? { ...lastDispo, agent: names.get(lastDispo.agent_ext) } : null,
    lastSummary: last ? { summary: last.summary, interest: last.interest?.end, nextStep: last.next_step, signals: last.buying_signals || [] } : null,
    objections, opener,
  };
}

// ---------------------------------------------------------------- demo: simulated calls (DEMO_MODE without 3CX)
export const demoBusy = new Set();
const sims = new Map();
const DEMO_BIZ = ['Belknap Dental Group', 'Lakeside Realty', 'Gilford Auto Body', 'Weirs Beach Marina', 'Tilton Family Law', 'Meredith Bay Bakery', 'Franklin Plumbing', 'Alton Chiropractic', 'Sanbornton Vet', 'Wolfeboro Inn', 'Plymouth Print Shop', 'Concord Accounting', 'Bristol Hardware', 'Ashland Pediatrics', 'Moultonborough Electric', 'Holderness Landscaping'];
const FIRST = ['Karen', 'Mike', 'Dana', 'Steve', 'Lisa', 'Paul', 'Rachel', 'Tom', 'Erin', 'Greg', 'Nicole', 'Brian', 'Amy', 'Scott', 'Julie', 'Mark'];
function demoContacts(ext) {
  return DEMO_BIZ.map((b, i) => ({ id: `demo-${ext}-${i}`, firstName: FIRST[i], lastName: '', companyName: b, phone: `+1603${String(5550100 + i * 37 + Number(ext) % 7)}`, state: 'NH', city: 'Laconia', email: `${FIRST[i].toLowerCase()}@example.com`, tags: ['call list'] }));
}
function setPresence(ext, state, number) { presence.set(ext, { state, since: Date.now(), number: number ? prettyPhone(number) : '' }); bus.emit('presence'); }
function simulateCall(ext, number, item) {
  demoBusy.add(ext); setPresence(ext, 'dialing', number);
  const connect = Math.random() < 0.45;
  const start = Date.now();
  const t1 = setTimeout(() => {
    if (!connect) return endSimulated(ext);
    setPresence(ext, 'talking', number);
    sims.get(ext).answered = Date.now();
    sims.get(ext).t2 = setTimeout(() => endSimulated(ext), 20000 + Math.random() * 25000);
  }, 3500 + Math.random() * 3000);
  sims.set(ext, { number, start, t1, item, name: item?.name || '' });
}
function endSimulated(ext) {
  const s = sims.get(ext); if (!s) { demoBusy.delete(ext); return; }
  clearTimeout(s.t1); clearTimeout(s.t2); sims.delete(ext);
  const end = Date.now(), a = getAgent(ext);
  const talk = s.answered ? Math.round((end - s.answered) / 1000) : 0;
  const transcript = talk >= 15 ? [
    `Agent: Hi, this is ${(agentName(a) || '').split(' ')[0]} with ${getSettings().brandName} — did I catch you at an okay time?`,
    'Prospect: I have a minute. What is it about?',
    'Agent: We help local offices stop missing calls and lower their phone bill. How do you handle calls when nobody can pick up?',
    'Prospect: They go to voicemail, honestly. And our bill went up again this year.',
    'Agent: That is exactly what we fix. Would Tuesday at 10 or Thursday at 2 work for a 15-minute look at your bill?',
    'Prospect: Thursday at 2 works.',
  ].join('\n') : '';
  setPresence(ext, 'idle');
  demoBusy.delete(ext);
  try {
    ingestJournal({ callType: s.answered ? 'Outbound' : 'Notanswered', number: s.number, name: s.name, agent: ext, callStartTimeUTCMillis: s.start,
      callEstablishedTimeUTCMillis: s.answered || 0, callEndTimeUTCMillis: end, transcription: talk >= 30 ? transcript : '', entityId: s.item?.contact_id || '' });
    if (!ghlConfigured()) db.prepare(`UPDATE calls SET ghl_status='synced', ghl_synced_ms=? WHERE agent_ext=? AND number_e164=? AND ghl_status='pending'`).run(Date.now(), ext, s.number);
  } catch (e) { warn('demo', e.message); }
}
