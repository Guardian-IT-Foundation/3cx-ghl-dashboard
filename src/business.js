// Owner metrics: money and follow-through, from GHL (opportunities, appointments, new leads) joined with
// the calls the dashboard already has. GHL data is copied into small local tables every few minutes so the
// Owner page never waits on GHL.
//
// Credit rules (kept simple and explainable):
//  - An opportunity is credited to the agent who first had a live call with that contact (who sourced it);
//    if nobody called them, to the agent whose GHL user it's assigned to.
//  - Show rate: appointments for contacts an agent booked (Meeting booked outcome, or the AI saw a meeting set),
//    counted as showed vs no-show once GHL marks them.
//  - Speed to lead: minutes from a contact being added in GHL to the first outbound call to that number.
import { config } from './config.js';
import { db, listAgents, addColumn } from './db.js';
import { getSettings } from './settings.js';
import { cached, invalidate } from './cache.js';
import { log, warn, sleep, addDays, todayLocal, normalizePhone } from './util.js';

db.exec(`
CREATE TABLE IF NOT EXISTS ghl_opps (id TEXT PRIMARY KEY, contact_id TEXT, assigned_to TEXT, value REAL DEFAULT 0, status TEXT,
  stage_id TEXT, created_ms INTEGER, status_ms INTEGER, synced_ms INTEGER);
CREATE INDEX IF NOT EXISTS idx_opps_created ON ghl_opps(created_ms);
CREATE TABLE IF NOT EXISTS ghl_appts (id TEXT PRIMARY KEY, contact_id TEXT, user_id TEXT, status TEXT, start_ms INTEGER, added_ms INTEGER, synced_ms INTEGER);
CREATE INDEX IF NOT EXISTS idx_appts_contact ON ghl_appts(contact_id, start_ms);
CREATE TABLE IF NOT EXISTS ghl_leads (contact_id TEXT PRIMARY KEY, number_e164 TEXT, created_ms INTEGER, source TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_leads_created ON ghl_leads(created_ms);
CREATE INDEX IF NOT EXISTS idx_calls_contact ON calls(ghl_contact_id, start_ms);
`);
addColumn('agents', 'hourly_cost', 'REAL DEFAULT 0');   // for cost per meeting

const G = config.ghl;
const msOf = (v) => { if (!v) return 0; const n = Number(v); if (Number.isFinite(n) && n > 1e11) return n; const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };

// GHL's newer API generation uses Version "v3" and camelCase parameters; older locations still want the
// 2021-07-28 form. Try the new form first and fall back once.
async function ghlTry(method, path, { body, query, legacyQuery }) {
  const { ghl } = await import('./ghl.js');
  try { return await ghl(method, path, body, query, 'v3'); }
  catch (e) {
    if (![400, 401, 404, 422].includes(e.status)) throw e;
    return ghl(method, path, body, legacyQuery || query);
  }
}

// ---------------------------------------------------------------- sync
async function syncOpportunities() {
  const since = Date.now() - 120 * 86400000, pipelineId = getSettings().ghl.pipelineId || undefined;
  const up = db.prepare(`INSERT INTO ghl_opps(id, contact_id, assigned_to, value, status, stage_id, created_ms, status_ms, synced_ms) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET contact_id=excluded.contact_id, assigned_to=excluded.assigned_to, value=excluded.value, status=excluded.status,
    stage_id=excluded.stage_id, status_ms=excluded.status_ms, synced_ms=excluded.synced_ms`);
  let n = 0;
  for (let page = 1; page <= 50; page++) {
    const d = await ghlTry('GET', '/opportunities/search', {
      query: { locationId: G.locationId, pipelineId, date: String(since), limit: 100, page },
      legacyQuery: { location_id: G.locationId, pipeline_id: pipelineId, date: new Date(since).toISOString().slice(0, 10), limit: 100, page },
    });
    const list = d.opportunities || [];
    const now = Date.now();
    for (const o of list) {
      up.run(String(o.id), o.contactId || o.contact?.id || '', o.assignedTo || '', Number(o.monetaryValue) || 0, String(o.status || ''),
        o.pipelineStageId || '', msOf(o.createdAt), msOf(o.lastStatusChangeAt) || msOf(o.updatedAt), now);
      n++;
    }
    if (list.length < 100) break;
  }
  return n;
}

async function syncAppointments() {
  const { ghlUsers } = await import('./ghl.js');
  const users = await ghlUsers();
  const start = Date.now() - 60 * 86400000, end = Date.now() + 45 * 86400000;
  const up = db.prepare(`INSERT INTO ghl_appts(id, contact_id, user_id, status, start_ms, added_ms, synced_ms) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET status=excluded.status, start_ms=excluded.start_ms, user_id=excluded.user_id, synced_ms=excluded.synced_ms`);
  let n = 0;
  for (const u of users) {
    const d = await ghlTry('GET', '/calendars/events', { query: { locationId: G.locationId, userId: u.id, startTime: String(start), endTime: String(end) } }).catch(() => null);
    const now = Date.now();
    for (const e of d?.events || []) {
      if (!e.contactId) continue;
      up.run(String(e.id || e.eventId || `${e.contactId}:${e.startTime}`), e.contactId, e.assignedUserId || u.id, String(e.appointmentStatus || '').toLowerCase(),
        msOf(e.startTime), msOf(e.dateAdded), now);
      n++;
    }
  }
  return n;
}

async function syncLeads() {
  const since = new Date(Date.now() - 45 * 86400000).toISOString();
  const up = db.prepare(`INSERT OR IGNORE INTO ghl_leads(contact_id, number_e164, created_ms, source) VALUES(?,?,?,?)`);
  let n = 0;
  for (let page = 1; page <= 20; page++) {
    const { ghl } = await import('./ghl.js');
    const d = await ghl('POST', '/contacts/search', {
      locationId: G.locationId, pageLimit: 100, page,
      filters: [{ field: 'dateAdded', operator: 'range', value: { gte: since } }],
      sort: [{ field: 'dateAdded', direction: 'desc' }],
    });
    const list = d.contacts || [];
    for (const c of list) {
      const num = normalizePhone(c.phone); if (!num) continue;
      if (up.run(String(c.id), num, msOf(c.dateAdded), String(c.source || '').slice(0, 80)).changes) n++;
    }
    if (list.length < 100) break;
  }
  return n;
}

export function startBusinessSync() {
  if (!(G.enabled && G.token && G.locationId)) return;
  const loop = async function loop(name, fn, everyMin) {
    await sleep(20000 + Math.random() * 20000);
    let warned = false;
    for (;;) {
      try { const n = await fn(); if (n) { invalidate(); if (!loop.logged?.[name]) { log('owner', `${name}: ${n} synced from GHL`); (loop.logged ||= {})[name] = true; } } warned = false; }
      catch (e) { if (!warned) warn('owner', `${name} sync failed: ${e.message}${e.status === 401 || e.status === 403 ? ' (add the read scope for it to your GHL Private Integration)' : ''}`); warned = true; }
      await sleep(everyMin * 60000);
    }
  };
  loop('New leads', syncLeads, 5);
  loop('Opportunities', syncOpportunities, 15);
  loop('Appointments', syncAppointments, 30);
}

// ---------------------------------------------------------------- metrics
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const rate = (a, b) => (b ? a / b : null);
const weekdays = (from, to) => { let n = 0; for (let d = from; d <= to; d = addDays(d, 1)) { const w = new Date(d + 'T12:00:00Z').getUTCDay(); if (w && w < 6) n++; } return Math.max(1, n); };

function ownerData(range) {
  const S = getSettings(), from = range.from, to = range.to;
  const fromMs = Date.parse(from + 'T00:00:00') - 14 * 3600000, toMs = Date.parse(addDays(to, 1) + 'T00:00:00') + 14 * 3600000; // padded; exact day comes from local_date
  // Sales reps only: agents set to "dashboard only" (support techs) are left out of owner numbers.
  const all_ = listAgents(), skip = new Set(all_.filter(a => a.ghl_sync === 0).map(a => a.ext));
  const agents = all_.filter(a => !skip.has(a.ext));
  const byExt = new Map(agents.map(a => [a.ext, { ext: a.ext, name: a.name, hourlyCost: a.hourly_cost || 0 }]));
  const sink = {};   // rows for skipped agents go nowhere
  const row = (ext) => { if (skip.has(ext)) return sink; if (!byExt.has(ext)) byExt.set(ext, { ext, name: `Ext ${ext}`, hourlyCost: 0 }); return byExt.get(ext); };

  // calls: dials, connects, active days/hours for cost
  for (const r of db.prepare(`SELECT agent_ext ext, SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1 AND vm=0) connects
      FROM calls WHERE local_date BETWEEN ? AND ? GROUP BY agent_ext`).all(from, to)) Object.assign(row(r.ext), { dials: r.dials || 0, connects: r.connects || 0 });
  for (const r of db.prepare(`SELECT agent_ext ext, SUM((mx - mn) / 3600000.0) hrs FROM (SELECT agent_ext, local_date, MIN(start_ms) mn, MAX(start_ms + talk_sec * 1000) mx
      FROM calls WHERE local_date BETWEEN ? AND ? AND direction='outbound' GROUP BY agent_ext, local_date) GROUP BY agent_ext`).all(from, to))
    row(r.ext).phoneHours = Math.max(0, r.hrs || 0);

  // conversations & checklist (analyzed calls only)
  for (const r of db.prepare(`SELECT a.agent_ext ext, COUNT(*) conv, SUM(a.asked_meeting IS NOT NULL) scored, SUM(a.asked_meeting=1) asked,
      SUM(a.meeting_set=1 OR c.disposition='meeting_booked') meet_conv
      FROM call_analysis a JOIN calls c ON c.id=a.call_id WHERE a.local_date BETWEEN ? AND ? AND a.status='done' AND a.call_type='conversation' AND c.direction='outbound'
      GROUP BY a.agent_ext`).all(from, to)) Object.assign(row(r.ext), { realConversations: r.conv, scored: r.scored, asked: r.asked, meetingsOnConversations: r.meet_conv });

  // meetings booked: agent outcome taps, plus calls where the AI saw a meeting set (counted once per call)
  for (const r of db.prepare(`SELECT ext, COUNT(*) n FROM (
        SELECT d.agent_ext ext, COALESCE(NULLIF(d.call_id, 0), -d.id) k FROM dispositions d WHERE d.local_date BETWEEN ? AND ? AND d.disposition='meeting_booked'
        UNION SELECT a.agent_ext, a.call_id FROM call_analysis a WHERE a.local_date BETWEEN ? AND ? AND a.meeting_set=1)
      GROUP BY ext`).all(from, to, from, to)) row(r.ext).meetings = r.n;

  // show rate: appointments for contacts each agent booked in the range
  const booked = db.prepare(`SELECT DISTINCT ext, contact_id, t FROM (
      SELECT d.agent_ext ext, COALESCE(NULLIF(d.contact_id, ''), c.ghl_contact_id) contact_id, d.created_ms t FROM dispositions d LEFT JOIN calls c ON c.id=d.call_id
        WHERE d.local_date BETWEEN ? AND ? AND d.disposition='meeting_booked'
      UNION SELECT c.agent_ext, c.ghl_contact_id, c.start_ms FROM call_analysis a JOIN calls c ON c.id=a.call_id WHERE a.local_date BETWEEN ? AND ? AND a.meeting_set=1)
    WHERE contact_id <> ''`).all(from, to, from, to);
  const apptFor = db.prepare(`SELECT status FROM ghl_appts WHERE contact_id=? AND start_ms >= ? ORDER BY start_ms LIMIT 1`);
  for (const b of booked) {
    const st = apptFor.get(b.contact_id, b.t - 3600000)?.status; const r = row(b.ext);
    if (st === 'showed') r.showed = (r.showed || 0) + 1;
    else if (st === 'noshow') r.noShow = (r.noShow || 0) + 1;
  }

  // pipeline & revenue, credited to the agent who first spoke with the contact (else the assigned GHL user)
  const firstConnect = db.prepare(`SELECT agent_ext FROM calls WHERE ghl_contact_id=? AND answered=1 AND vm=0 AND start_ms <= ? ORDER BY start_ms LIMIT 1`);
  const userExt = new Map(agents.filter(a => a.ghl_user_id).map(a => [a.ghl_user_id, a.ext]));
  const credit = (o) => (o.contact_id && firstConnect.get(o.contact_id, o.created_ms + 86400000)?.agent_ext) || userExt.get(o.assigned_to) || null;
  let unattributedPipeline = 0, unattributedWon = 0;
  for (const o of db.prepare(`SELECT * FROM ghl_opps WHERE created_ms BETWEEN ? AND ?`).all(fromMs, toMs)) {
    if (o.created_ms < Date.parse(from + 'T00:00:00') || o.created_ms >= Date.parse(addDays(to, 1) + 'T00:00:00')) continue;
    const ext = credit(o); if (!ext) { unattributedPipeline += o.value; continue; }
    const r = row(ext); r.pipeline = (r.pipeline || 0) + o.value; r.opps = (r.opps || 0) + 1;
  }
  for (const o of db.prepare(`SELECT * FROM ghl_opps WHERE status='won' AND status_ms BETWEEN ? AND ?`).all(Date.parse(from + 'T00:00:00'), Date.parse(addDays(to, 1) + 'T00:00:00') - 1)) {
    const ext = credit(o); if (!ext) { unattributedWon += o.value; continue; }
    const r = row(ext); r.won = (r.won || 0) + o.value; r.wonDeals = (r.wonDeals || 0) + 1;
  }

  // speed to lead & attempts per lead (leads added in the range)
  const leads = db.prepare(`SELECT * FROM ghl_leads WHERE created_ms BETWEEN ? AND ?`).all(Date.parse(from + 'T00:00:00'), Date.parse(addDays(to, 1) + 'T00:00:00') - 1);
  const callsTo = db.prepare(`SELECT agent_ext, start_ms, answered, vm FROM calls WHERE number_e164=? AND direction='outbound' AND start_ms >= ? ORDER BY start_ms LIMIT 50`);
  const team = { speeds: [], within5: 0, called: 0, attempts: [], connected: 0, gaveUpEarly: 0 };
  for (const l of leads) {
    const cs = callsTo.all(l.number_e164, l.created_ms - 60000);
    if (!cs.length) continue;
    const first = cs[0], r = row(first.agent_ext), mins = Math.max(0, (first.start_ms - l.created_ms) / 60000);
    team.called++; team.speeds.push(mins); if (mins <= 5) team.within5++;
    (r.speeds ||= []).push(mins);
    const conn = cs.findIndex(c => c.answered && !c.vm);
    const attempts = conn >= 0 ? conn + 1 : cs.length;
    team.attempts.push(attempts); (r.attempts ||= []).push(attempts);
    if (conn >= 0) team.connected++;
    else if (cs.length <= 2 && Date.now() - cs[cs.length - 1].start_ms > 3 * 86400000) team.gaveUpEarly++;
  }

  const finish = (r) => {
    const cost = (r.hourlyCost || 0) * (r.phoneHours || 0);
    return { ext: r.ext, name: r.name, dials: r.dials || 0, connects: r.connects || 0, connectRate: rate(r.connects || 0, r.dials || 0),
      meetings: r.meetings || 0, realConversations: r.realConversations || 0,
      meetingRate: rate(r.meetingsOnConversations || 0, r.realConversations || 0), askedRate: rate(r.asked || 0, r.scored || 0),
      showRate: rate(r.showed || 0, (r.showed || 0) + (r.noShow || 0)), showed: r.showed || 0, noShow: r.noShow || 0,
      pipeline: r.pipeline || 0, opps: r.opps || 0, won: r.won || 0, wonDeals: r.wonDeals || 0,
      cost, costPerMeeting: r.hourlyCost && r.meetings ? cost / r.meetings : null, hasCost: Boolean(r.hourlyCost),
      speedToLeadMin: median(r.speeds || []), attemptsPerLead: r.attempts?.length ? r.attempts.reduce((a, b) => a + b, 0) / r.attempts.length : null };
  };
  const rows = [...byExt.values()].map(finish).filter(r => r.dials || r.meetings || r.pipeline || r.won);
  const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
  const all = { dials: sum('dials'), connects: sum('connects'), meetings: sum('meetings'), realConversations: sum('realConversations') };
  const raw = [...byExt.values()];
  const rs = (k) => raw.reduce((s, r) => s + (r[k] || 0), 0);
  const totalCost = rows.reduce((s, r) => s + r.cost, 0), costedMeetings = rows.filter(r => r.hasCost).reduce((s, r) => s + r.meetings, 0);
  const activeAgents = rows.filter(r => r.dials).length;
  return {
    range, ghlConfigured: Boolean(G.enabled && G.token && G.locationId),
    totals: {
      meetings: all.meetings, meetingGoal: S.goals.meetings * Math.max(1, activeAgents) * weekdays(from, to),
      meetingRate: rate(rs('meetingsOnConversations'), rs('realConversations')), askedRate: rate(rs('asked'), rs('scored')), scoredCalls: rs('scored'),
      connectRate: rate(all.connects, all.dials), dials: all.dials,
      pipeline: sum('pipeline') + unattributedPipeline, opps: sum('opps'), won: sum('won') + unattributedWon, wonDeals: sum('wonDeals'),
      showRate: rate(rs('showed'), rs('showed') + rs('noShow')), showed: rs('showed'), noShow: rs('noShow'),
      costPerMeeting: costedMeetings ? totalCost / costedMeetings : null, costSet: rows.some(r => r.hasCost),
      speedToLeadMin: median(team.speeds), within5: rate(team.within5, team.called), leads: leads.length, leadsCalled: team.called, leadsNotCalled: leads.length - team.called,
      attemptsPerLead: team.attempts.length ? team.attempts.reduce((a, b) => a + b, 0) / team.attempts.length : null, gaveUpEarly: team.gaveUpEarly,
      syncedOpps: db.prepare('SELECT COUNT(*) n FROM ghl_opps').get().n, syncedLeads: db.prepare('SELECT COUNT(*) n FROM ghl_leads').get().n,
    },
    agents: rows.sort((a, b) => b.meetings - a.meetings || b.pipeline - a.pipeline || b.dials - a.dials),
  };
}

export function ownerMetrics(range) {
  return cached(`owner:${range.from}:${range.to}`, { lo: range.from, hi: range.to, days: range.days }, () => ownerData(range));
}

/** Run every GHL sync once (startup check and tests). */
export async function syncBusinessNow() {
  const out = {};
  for (const [k, fn] of [['leads', syncLeads], ['opportunities', syncOpportunities], ['appointments', syncAppointments]]) {
    try { out[k] = await fn(); } catch (e) { out[k] = `error: ${e.message}`; }
  }
  invalidate();
  return out;
}
