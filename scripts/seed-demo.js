// Fills ./data with ~45 days of realistic sample calls so the dashboard can be previewed.
import { db, upsertAgent, saveCall } from '../src/db.js';
const agents = [
  ['201', 'Cheska', 'Ramos'], ['202', 'Derek', 'Lavoie'], ['203', 'Priya', 'Shah'],
  ['204', 'Tom', 'Bergeron'], ['205', 'Alyssa', 'Moreau'], ['206', 'Jordan', 'Ellis'],
];
const skill = { '201': 1.15, '202': 0.9, '203': 1.3, '204': 0.75, '205': 1.0, '206': 0.95 };
// new hires: Tom started 33 days ago, Jordan 19 days ago — they ramp up week by week
const startDaysAgo = { '204': 33, '206': 19 };
const callerId = { '201': '+16034910101', '202': '+16034910102', '203': '+16034910103', '204': '+16034910104', '205': '+16034910105', '206': '+16034910106' };
const names = ['Lakes Region Law', 'Granite Dental', 'Winnipesaukee Marine', 'Meredith Auto', 'Belknap HVAC', 'Concord Title Co', 'Gilford Realty', 'Tilton Pharmacy', 'Plymouth Vet Clinic', 'Laconia Roofing'];
db.exec("DELETE FROM calls WHERE source='demo'");
for (const [ext, f, l] of agents) upsertAgent({ ext, first_name: f, last_name: l, email: `${f.toLowerCase()}@example.com` });
let seed = 42; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const numbers = Array.from({ length: 900 }, () => `+1603${String(Math.floor(2000000 + rnd() * 7999999))}`);
const now = Date.now(); let n = 0;
for (let d = 45; d >= 0; d--) {
  const day = new Date(now - d * 86400000);
  const dow = new Date(day.toLocaleString('en-US', { timeZone: 'America/New_York' })).getDay();
  if ((dow === 0 || dow === 6) && d !== 0) continue; // keep "today" populated for the demo even on weekends
  for (const [ext] of agents) {
    if (startDaysAgo[ext] && d > startDaysAgo[ext]) continue;
    if (rnd() < 0.06 && d !== 0) continue; // day off
    const ramp = startDaysAgo[ext] ? Math.min(1, 0.45 + 0.55 * ((startDaysAgo[ext] - d) / 35)) : 1;
    const k = skill[ext] * ramp;
    const dials = Math.round((45 + rnd() * 40) * (0.8 + k * 0.25));
    for (let i = 0; i < dials; i++) {
      const hour = 8 + Math.floor(rnd() * 9); const min = Math.floor(rnd() * 60);
      const local = new Date(day.toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const offset = day.getTime() - local.getTime();
      local.setHours(hour, min, Math.floor(rnd() * 60), 0);
      const start = local.getTime() + offset;
      if (start > now) continue;
      const inbound = rnd() < 0.08;
      const spam = ext === '205' && d <= 2 ? 0.3 : 1; // Alyssa's caller ID starts getting labeled "Spam Likely"
      const answered = rnd() < (inbound ? 0.85 : (0.22 * k + (hour >= 10 && hour <= 11 ? 0.06 : 0) - (hour === 12 ? 0.05 : 0)) * spam);
      const talk = answered ? Math.round(rnd() < 0.45 ? 8 + rnd() * 50 : 60 + Math.pow(rnd(), 1.6) * 900 * k) : 0;
      const ring = Math.round(4 + rnd() * 22);
      const num = numbers[Math.floor(rnd() * numbers.length)];
      const contact = rnd() < 0.5 ? names[Math.floor(rnd() * names.length)] : '';
      const r = rnd();
      saveCall({
        dedupe_key: `demo:${ext}:${start}:${i}`, source: 'demo', agent_ext: ext,
        direction: inbound ? 'inbound' : 'outbound', call_type: inbound ? (answered ? 'Inbound' : 'Missed') : (answered ? 'Outbound' : 'Notanswered'),
        outcome: inbound ? (answered ? 'answered' : 'missed') : (answered ? 'connected' : 'no_answer'), answered,
        number_e164: num, number_raw: num, contact_name: contact, start_ms: start, answer_ms: answered ? start + ring * 1000 : 0,
        end_ms: start + (ring + talk) * 1000, ring_sec: ring, talk_sec: talk, total_sec: ring + talk,
        recording_url: answered ? `https://pbx.example.com/recordings/${start}.wav` : '',
        summary: talk > 120 ? 'Prospect interested in a hosted VoIP quote; asked for pricing on 12 seats and a follow-up next week.' : '',
        ghl_contact_id: `demo${Math.floor(rnd() * 1e8)}`,
        ghl_status: r < 0.97 ? 'synced' : r < 0.99 ? 'pending' : 'failed',
      });
      n++;
    }
  }
}
db.exec("UPDATE calls SET ghl_synced_ms = updated_ms WHERE source='demo' AND ghl_status='synced'");
db.exec("UPDATE calls SET ghl_error = 'GHL POST /contacts/upsert → 422: phone is invalid' WHERE source='demo' AND ghl_status='failed'");
console.log(`Seeded ${n} demo calls for ${agents.length} agents.`);

// ---- AI coaching demo data: sample transcripts + simulated analyses ----
const { saveAnalysis } = await import('../src/ai.js');
const { fakeAnalysis } = await import('../src/demo-ai.js');
db.exec("DELETE FROM call_analysis; DELETE FROM ai_reports;");
const lines = [
  ['Agent', "Hi, this is {agent} with Lakes Region Tech — did I catch you at an okay time?"],
  ['Prospect', "Uh, I've got a minute. What's this about?"],
  ['Agent', "We help local offices cut their phone bill and stop missing calls. How are you handling calls when you're away from the desk?"],
  ['Prospect', "Mostly they go to voicemail. We already have a provider though."],
  ['Agent', "Makes sense. What's one thing you'd change about your current setup if you could?"],
  ['Prospect', "Honestly the bill keeps going up, and customers complain they can't reach us after four."],
  ['Agent', "That's exactly what we fix. Would Tuesday at 10 or Thursday at 2 work for a 15-minute look at your bill?"],
  ['Prospect', "Thursday could work. Send me an invite."],
];
const agentsByExt = Object.fromEntries(agents.map(([e, f]) => [e, f]));
const elig = db.prepare("SELECT * FROM calls WHERE source='demo' AND talk_sec >= 60 AND direction='outbound'").all();
const upd = db.prepare('UPDATE calls SET transcription=? WHERE id=?');
db.exec('BEGIN');
for (const c of elig) {
  const t = lines.map(([who, l]) => `${who}: ${l.replace('{agent}', agentsByExt[c.agent_ext])}`).join('\n');
  upd.run(t, c.id); c.transcription = t;
  saveAnalysis(c, fakeAnalysis(c), 'demo-simulator');
}
db.exec('COMMIT');
console.log(`Simulated AI analysis for ${elig.length} conversations.`);

// ---- Sales-floor features demo data ----
const { saveUser } = await import('../src/auth.js');
const { draftFor } = await import('../src/followups.js');
const { addDnc } = await import('../src/dialer.js');
const { localParts } = await import('../src/util.js');
await import('../src/insights.js');
db.exec(`DELETE FROM dispositions; DELETE FROM followups; DELETE FROM library; DELETE FROM dial_queue; DELETE FROM compliance_log; DELETE FROM dnc; DELETE FROM users;`);
for (const [ext, f, l] of agents) {
  db.prepare("UPDATE calls SET caller_id=? WHERE agent_ext=? AND direction='outbound'").run(callerId[ext], ext);
  db.prepare('UPDATE agents SET outbound_cid=? WHERE ext=?').run(callerId[ext], ext);
  const start = startDaysAgo[ext] ? new Date(Date.now() - startDaysAgo[ext] * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) : '';
  saveUser({ username: f.toLowerCase(), name: `${f} ${l}`, role: 'agent', ext, password: 'agentdemo1', start_date: start });
}
saveUser({ username: 'matt', name: 'Matt (manager)', role: 'manager', password: 'managerdemo1' });
// one-tap outcomes for past calls (from the AI outcome where available)
const map = { meeting_booked: 'meeting_booked', interested_follow_up: 'interested', callback_requested: 'callback', send_info: 'interested', not_interested: 'not_interested' };
const insD = db.prepare(`INSERT INTO dispositions(agent_ext, username, contact_id, number_e164, disposition, note, callback_ms, call_id, local_date, created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`);
const setD = db.prepare('UPDATE calls SET disposition=? WHERE id=?');
const rows = db.prepare(`SELECT c.id, c.agent_ext, c.number_e164, c.ghl_contact_id, c.start_ms, c.talk_sec, c.answered, c.local_date, a.outcome FROM calls c LEFT JOIN call_analysis a ON a.call_id=c.id WHERE c.source='demo' AND c.direction='outbound'`).all();
db.exec('BEGIN');
for (const c of rows) {
  const r2 = rnd();
  let d = c.outcome ? (c.outcome === 'interested_follow_up' && r2 < 0.45 ? 'meeting_booked' : map[c.outcome]) : c.answered ? (r2 < 0.5 ? 'not_interested' : r2 < 0.8 ? 'callback' : 'wrong_number') : (r2 < 0.7 ? 'no_answer' : 'voicemail');
  if (!d || (c.local_date === localParts(Date.now()).date && c.answered && r2 < 0.25)) continue; // leave a few of today's calls without an outcome
  const cb = d === 'callback' ? c.start_ms + (1 + Math.floor(rnd() * 3)) * 86400000 : 0;
  insD.run(c.agent_ext, '', c.ghl_contact_id, c.number_e164, d, '', cb, c.id, c.local_date, c.start_ms + (c.talk_sec + 20) * 1000);
  setD.run(d, c.id);
}
// callbacks due today for every agent
for (const [ext] of agents) for (let i = 0; i < 3; i++) {
  const t = Date.now() + (i - 1) * 2 * 3600000;
  insD.run(ext, '', '', `+1603555${String(1000 + Number(ext) * 10 + i)}`, 'callback', i === 0 ? 'Asked to call after lunch' : 'Wants pricing for 8 seats', t, 0, localParts(Date.now() - 86400000).date, Date.now() - 86400000);
}
db.exec('COMMIT');
// AI follow-up drafts for each agent's latest analyzed conversations
for (const [ext] of agents) {
  const latest = db.prepare(`SELECT a.call_id FROM call_analysis a JOIN calls c ON c.id=a.call_id WHERE a.agent_ext=? AND a.status='done' AND a.outcome IN ('meeting_booked','interested_follow_up','callback_requested') ORDER BY c.start_ms DESC LIMIT 3`).all(ext);
  for (const r of latest) await draftFor(r.call_id);
}
// pin a few great calls into the library
const best = db.prepare(`SELECT call_id, data FROM call_analysis WHERE status='done' ORDER BY interest_end - interest_start DESC LIMIT 4`).all();
const skillsPick = ['discovery', 'objections', 'closing', 'opening'];
best.forEach((b, i) => db.prepare(`INSERT OR REPLACE INTO library(call_id, skill, note, pinned_by, created_ms) VALUES(?,?,?,?,?)`).run(b.call_id, skillsPick[i], ['Listen to how she uncovers two problems before pitching.', 'Textbook "already have a provider" turnaround.', 'Two-time-options close at the end.', 'Permission-based opener that keeps them on the line.'][i], 'matt', Date.now()));
addDnc('+16035550188', 'Requested no further calls', 'matt');
addDnc('+16035550199', 'Existing customer — do not prospect', 'matt');
db.prepare('INSERT INTO compliance_log(agent_ext, number_e164, reason, created_ms) VALUES(?,?,?,?)').run('204', '+13105550123', "Outside calling hours — it's 7:42 AM PST for this lead (allowed 8:00–21:00)", Date.now() - 3600000);
console.log('Seeded users (agents: cheska/derek/priya/tom/alyssa/jordan, password agentdemo1; manager: matt / managerdemo1), outcomes, callbacks, follow-ups and library.');
