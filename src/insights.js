// Agent "My Day", best-call library, new-hire ramp, caller-ID health, TV wallboard and the morning digest.
import net from 'node:net';
import tls from 'node:tls';
import { config } from './config.js';
import { db, getAgent, agentName, listAgents, kv } from './db.js';
import { bus } from './bus.js';
import { cached } from './cache.js';
import { getSettings } from './settings.js';
import { presence } from './threecx.js';
import { SKILLS } from './ai.js';
import { listUsers } from './auth.js';
import { todayLocal, addDays, localParts, prettyPhone, fmtDur, log, warn } from './util.js';

const CONV = () => config.conversationSeconds;
const names = () => new Map(listAgents().map(a => [a.ext, a.name]));
const pct = (a, b) => (b ? a / b : 0);

// Record which outbound caller ID each call used (manual map in Settings wins over 3CX's per-extension setting).
bus.on('call', (e) => {
  if (!e.inserted) return;
  const c = db.prepare('SELECT agent_ext, caller_id, direction FROM calls WHERE id=?').get(e.id);
  if (!c || c.caller_id || c.direction !== 'outbound') return;
  const cid = getSettings().callerIds[c.agent_ext] || getAgent(c.agent_ext)?.outbound_cid || '';
  if (cid) db.prepare('UPDATE calls SET caller_id=? WHERE id=?').run(cid, e.id);
});

function dayStats(ext, date) {
  const r = db.prepare(`SELECT SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1 AND vm=0) connects, SUM(direction='outbound' AND talk_sec >= ${CONV()} AND vm=0) conversations,
      SUM(talk_sec) talk FROM calls WHERE agent_ext=? AND local_date=?`).get(ext, date);
  const meetings = db.prepare(`SELECT COUNT(DISTINCT COALESCE(NULLIF(d.call_id,0), 'd'||d.id)) n FROM dispositions d WHERE d.agent_ext=? AND d.local_date=? AND d.disposition='meeting_booked'`).get(ext, date).n;
  return { dials: r.dials || 0, connects: r.connects || 0, conversations: r.conversations || 0, talkSec: r.talk || 0, meetings };
}

// ---------------------------------------------------------------- My Day (agent home)
export function myDay(ext) {
  const S = getSettings(), today = todayLocal(), a = getAgent(ext);
  const t = dayStats(ext, today);
  // streak: consecutive past days (with calls) hitting the dial goal
  let streak = 0;
  for (let i = 1; i <= 45; i++) {
    const d = addDays(today, -i), s = dayStats(ext, d);
    if (!s.dials) continue; if (s.dials >= S.goals.dials) streak++; else break;
  }
  if (t.dials >= S.goals.dials) streak++;
  const hours = db.prepare(`SELECT local_hour h, SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1 AND vm=0) connects FROM calls
    WHERE agent_ext=? AND local_date >= ? GROUP BY local_hour HAVING dials >= 15 ORDER BY CAST(connects AS REAL)/dials DESC LIMIT 1`).get(ext, addDays(today, -30));
  const tips = db.prepare(`SELECT data FROM call_analysis WHERE agent_ext=? AND status='done' AND local_date >= ? ORDER BY call_id DESC LIMIT 40`).all(ext, addDays(today, -14))
    .flatMap(r => (JSON.parse(r.data).coaching || []).filter(c => c.priority === 'high'));
  const uniq = [...new Map(tips.map(c => [c.skill, c])).values()];
  const dayIdx = Math.floor(Date.parse(today) / 86400000);
  const tip = uniq.length ? uniq[dayIdx % uniq.length] : null;
  const endOfDay = Date.parse(addDays(today, 1) + 'T00:00:00') + 6 * 3600000;
  const callbacks = db.prepare(`SELECT d.id, d.number_e164, d.contact_id, d.note, d.callback_ms, c.contact_name FROM dispositions d LEFT JOIN calls c ON c.id=d.call_id
      WHERE d.agent_ext=? AND d.disposition='callback' AND d.callback_ms > ? AND d.callback_ms < ?
      AND NOT EXISTS (SELECT 1 FROM calls x WHERE x.number_e164=d.number_e164 AND x.agent_ext=d.agent_ext AND x.start_ms > d.created_ms + 60000)
      ORDER BY d.callback_ms LIMIT 20`).all(ext, Date.now() - 3 * 86400000, endOfDay).map(r => ({ ...r, phone: prettyPhone(r.number_e164), overdue: r.callback_ms < Date.now() }));
  const needsOutcome = db.prepare(`SELECT id, number_e164, contact_name, start_ms, talk_sec, outcome FROM calls WHERE agent_ext=? AND local_date=? AND direction='outbound' AND disposition='' AND answered=1 ORDER BY start_ms DESC LIMIT 10`)
    .all(ext, today).map(r => ({ ...r, phone: prettyPhone(r.number_e164) }));
  const board = listAgents().map(x => ({ ext: x.ext, d: dayStats(x.ext, today).dials })).filter(x => x.d).sort((p, q) => q.d - p.d);
  return {
    agent: { ext, name: agentName(a), first: (agentName(a) || '').split(' ')[0] }, goals: S.goals, today: t, streak,
    bestHour: hours ? { hour: hours.h, rate: pct(hours.connects, hours.dials), dials: hours.dials } : null,
    tip: tip ? { ...tip, label: SKILLS.find(s => s[0] === tip.skill)?.[1] || tip.skill } : null,
    callbacks, needsOutcome, rank: board.findIndex(x => x.ext === ext) + 1, of: board.length,
  };
}

// ---------------------------------------------------------------- best-call library
db.exec(`CREATE TABLE IF NOT EXISTS library (call_id INTEGER PRIMARY KEY, skill TEXT DEFAULT '', note TEXT DEFAULT '', pinned_by TEXT, created_ms INTEGER)`);
export function library({ skill } = {}) {
  const nm = names();
  const pinned = db.prepare(`SELECT l.*, c.agent_ext, c.start_ms, c.talk_sec, c.recording_url, c.recording_id, c.recording_file, a.data FROM library l JOIN calls c ON c.id=l.call_id LEFT JOIN call_analysis a ON a.call_id=l.call_id ORDER BY l.created_ms DESC`).all();
  const auto = db.prepare(`SELECT a.call_id, c.agent_ext, c.start_ms, c.talk_sec, c.recording_url, c.recording_id, c.recording_file, a.data, a.interest_end - a.interest_start lift FROM call_analysis a JOIN calls c ON c.id=a.call_id
    WHERE a.status='done' AND a.call_type='conversation' AND a.local_date >= ? AND (a.interest_end - a.interest_start) >= 30 AND a.outcome IN ('meeting_booked','interested_follow_up')
    ORDER BY lift DESC LIMIT 60`).all(addDays(todayLocal(), -90));
  const shape = (r, isPinned) => {
    const d = JSON.parse(r.data || '{}');
    const top = (d.skills || []).filter(s => s.score === 5).map(s => s.skill);
    return { call_id: r.call_id, agent: nm.get(r.agent_ext) || `Ext ${r.agent_ext}`, start_ms: r.start_ms, talk_sec: r.talk_sec, hasRecording: Boolean(r.recording_url || r.recording_id || r.recording_file),
      summary: d.summary || '', interest: d.interest ? `${d.interest.start}→${d.interest.end}` : '', outcome: d.outcome || '', topSkills: top, skill: r.skill || top[0] || '',
      moment: (d.key_moments || []).find(m => m.impact === 'positive') || null, pinned: isPinned, note: r.note || '' };
  };
  const seen = new Set(); const out = [];
  for (const r of pinned) { seen.add(r.call_id); out.push(shape(r, true)); }
  for (const r of auto) if (!seen.has(r.call_id)) out.push(shape(r, false));
  return (skill ? out.filter(x => x.skill === skill || x.topSkills.includes(skill)) : out).slice(0, 40);
}
export function pinCall(user, { call_id, skill, note }) {
  if (!db.prepare('SELECT 1 FROM calls WHERE id=?').get(Number(call_id))) throw Object.assign(new Error('Call not found'), { status: 404 });
  db.prepare(`INSERT INTO library(call_id, skill, note, pinned_by, created_ms) VALUES(?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET skill=excluded.skill, note=excluded.note`)
    .run(Number(call_id), SKILLS.some(s => s[0] === skill) ? skill : '', String(note || '').slice(0, 300), user.username, Date.now());
}
export const unpinCall = (id) => db.prepare('DELETE FROM library WHERE call_id=?').run(Number(id));
export function inLibrary(callId) {
  if (db.prepare('SELECT 1 FROM library WHERE call_id=?').get(Number(callId))) return true;
  return library().some(x => x.call_id === Number(callId));
}

// ---------------------------------------------------------------- new-hire ramp
function weekly(ext, startDate, weeks = 12) {
  const rows = db.prepare(`SELECT CAST((julianday(local_date) - julianday(?)) / 7 AS INTEGER) + 1 wk, SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1 AND vm=0) connects,
      SUM(direction='outbound' AND talk_sec >= ${CONV()} AND vm=0) conv FROM calls WHERE agent_ext=? AND local_date >= ? GROUP BY wk HAVING wk BETWEEN 1 AND ?`).all(startDate, ext, startDate, weeks);
  const meet = new Map(db.prepare(`SELECT CAST((julianday(local_date) - julianday(?)) / 7 AS INTEGER) + 1 wk, COUNT(*) n FROM dispositions WHERE agent_ext=? AND disposition='meeting_booked' AND local_date >= ? GROUP BY wk`).all(startDate, ext, startDate).map(r => [r.wk, r.n]));
  const skill = new Map();
  for (const r of db.prepare(`SELECT CAST((julianday(local_date) - julianday(?)) / 7 AS INTEGER) + 1 wk, data FROM call_analysis WHERE agent_ext=? AND status='done' AND local_date >= ?`).all(startDate, ext, startDate)) {
    const sc = (JSON.parse(r.data).skills || []).filter(s => s.score).map(s => s.score);
    if (!sc.length) continue; const e = skill.get(r.wk) || []; e.push(sc.reduce((a, b) => a + b, 0) / sc.length); skill.set(r.wk, e);
  }
  const m = new Map(rows.map(r => [r.wk, r]));
  const cur = Math.min(weeks, Math.floor((Date.parse(todayLocal()) - Date.parse(startDate)) / (7 * 86400000)) + 1);
  return Array.from({ length: Math.max(0, cur) }, (_, i) => {
    const r = m.get(i + 1) || {}; const sk = skill.get(i + 1);
    return { week: i + 1, dials: r.dials || 0, connectRate: pct(r.connects || 0, r.dials || 0), conversations: r.conv || 0, meetings: meet.get(i + 1) || 0, skill: sk ? sk.reduce((a, b) => a + b, 0) / sk.length : null };
  });
}
export function ramp() { return cached('ramp', { days: 9999 }, rampData); }
function rampData() {
  const users = new Map(listUsers().filter(u => u.role === 'agent').map(u => [u.ext, u]));
  const nm = names();
  const firstCall = new Map(db.prepare(`SELECT agent_ext, MIN(local_date) d FROM calls GROUP BY agent_ext`).all().map(r => [r.agent_ext, r.d]));
  const agents = [...nm.keys()].filter(ext => firstCall.has(ext)).map(ext => {
    const start = users.get(ext)?.start_date || firstCall.get(ext);
    return { ext, name: nm.get(ext), start, weeks: weekly(ext, start) };
  });
  const topExt = db.prepare(`SELECT agent_ext, COUNT(*) n FROM dispositions WHERE disposition='meeting_booked' AND created_ms > ? GROUP BY agent_ext ORDER BY n DESC LIMIT 1`).get(Date.now() - 90 * 86400000)?.agent_ext
    || db.prepare(`SELECT agent_ext FROM calls WHERE talk_sec >= ? GROUP BY agent_ext ORDER BY COUNT(*) DESC LIMIT 1`).get(CONV())?.agent_ext;
  const bench = agents.find(a => a.ext === topExt);
  const newHires = agents.filter(a => users.get(a.ext)?.start_date && Date.parse(todayLocal()) - Date.parse(a.start) <= 12 * 7 * 86400000);
  return { agents, newHires: newHires.map(a => a.ext), benchmark: bench ? { ext: bench.ext, name: bench.name, weeks: bench.weeks } : null };
}

// ---------------------------------------------------------------- caller-ID health ("Spam Likely" early warning)
export function numberHealth() {
  const S = getSettings().numberHealth, today = todayLocal();
  const rows = db.prepare(`SELECT caller_id, local_date, COUNT(*) dials, SUM(answered) ans FROM calls WHERE direction='outbound' AND caller_id <> '' AND local_date >= ? GROUP BY caller_id, local_date`).all(addDays(today, -13));
  const by = new Map();
  for (const r of rows) { if (!by.has(r.caller_id)) by.set(r.caller_id, []); by.get(r.caller_id).push(r); }
  const usedBy = new Map();
  for (const r of db.prepare(`SELECT caller_id, agent_ext FROM calls WHERE caller_id <> '' AND local_date >= ? GROUP BY caller_id, agent_ext`).all(addDays(today, -13))) {
    if (!usedBy.has(r.caller_id)) usedBy.set(r.caller_id, []); usedBy.get(r.caller_id).push(names().get(r.agent_ext) || r.agent_ext);
  }
  return [...by.entries()].map(([cid, days]) => {
    const recentFrom = addDays(today, -2);
    const recent = days.filter(d => d.local_date >= recentFrom), base = days.filter(d => d.local_date < recentFrom);
    const sum = (xs, k) => xs.reduce((s, x) => s + x[k], 0);
    const rRate = pct(sum(recent, 'ans'), sum(recent, 'dials')), bRate = pct(sum(base, 'ans'), sum(base, 'dials'));
    let status = 'healthy', note = '';
    if (sum(recent, 'dials') >= S.minDials && sum(base, 'dials') >= S.minDials && rRate < bRate * S.dropRatio) { status = 'flagged'; note = `Answer rate fell from ${Math.round(bRate * 100)}% to ${Math.round(rRate * 100)}% in the last 3 days — this number may be labeled "Spam Likely". Consider rotating it and registering it with the carriers' caller-ID portals.`; }
    else if (sum(recent, 'dials') >= S.minDials && rRate < 0.08) { status = 'watch'; note = `Low answer rate (${Math.round(rRate * 100)}%).`; }
    const series = Array.from({ length: 14 }, (_, i) => { const d = addDays(today, i - 13); const x = days.find(y => y.local_date === d); return { date: d, dials: x?.dials || 0, rate: x?.dials ? x.ans / x.dials : null }; });
    return { callerId: cid, phone: prettyPhone(cid) || cid, usedBy: usedBy.get(cid) || [], recentRate: rRate, baselineRate: bRate, recentDials: sum(recent, 'dials'), status, note, series };
  }).sort((a, b) => ({ flagged: 0, watch: 1, healthy: 2 }[a.status] - { flagged: 0, watch: 1, healthy: 2 }[b.status]));
}

// ---------------------------------------------------------------- TV wallboard (no phone numbers or names of prospects)
export function wallboard() {
  const S = getSettings(), today = todayLocal();
  const agents = listAgents().map(a => ({ ext: a.ext, name: a.name, ...dayStats(a.ext, today), state: presence.get(a.ext)?.state || 'unknown', since: presence.get(a.ext)?.since || 0 }))
    .filter(a => a.dials || ['talking', 'dialing', 'ringing', 'idle'].includes(a.state))
    .sort((a, b) => b.meetings - a.meetings || b.conversations - a.conversations || b.dials - a.dials);
  const totals = agents.reduce((t, a) => ({ dials: t.dials + a.dials, conversations: t.conversations + a.conversations, meetings: t.meetings + a.meetings }), { dials: 0, conversations: 0, meetings: 0 });
  const n = Math.max(1, agents.filter(a => a.dials).length);
  const recent = db.prepare(`SELECT agent_ext, created_ms FROM dispositions WHERE local_date=? AND disposition='meeting_booked' ORDER BY id DESC LIMIT 6`).all(today)
    .map(r => ({ agent: names().get(r.agent_ext) || r.agent_ext, at: r.created_ms }));
  return { brand: S.brandName, agents: agents.map(({ ext, ...a }) => ({ id: ext, ...a })), totals, goals: { dials: S.goals.dials * n, conversations: S.goals.conversations * n, meetings: S.goals.meetings * n }, recent };
}

// ---------------------------------------------------------------- morning digest
export function buildDigest() {
  let day = addDays(todayLocal(), -1);
  for (let i = 0; i < 7 && !db.prepare('SELECT 1 FROM calls WHERE local_date=? LIMIT 1').get(day); i++) day = addDays(day, -1);
  const nm = names(), S = getSettings();
  const per = listAgents().map(a => ({ ext: a.ext, name: a.name, ...dayStats(a.ext, day) })).filter(a => a.dials);
  const tot = per.reduce((t, a) => ({ dials: t.dials + a.dials, conv: t.conv + a.conversations, meet: t.meet + a.meetings }), { dials: 0, conv: 0, meet: 0 });
  const avg7 = db.prepare(`SELECT COUNT(*)*1.0/COUNT(DISTINCT local_date) d FROM calls WHERE direction='outbound' AND local_date BETWEEN ? AND ?`).get(addDays(day, -7), addDays(day, -1)).d || 0;
  const top = [...per].sort((a, b) => b.meetings - a.meetings || b.conversations - a.conversations)[0];
  let coach = null;
  for (const a of per) {
    const rows = db.prepare(`SELECT data FROM call_analysis WHERE agent_ext=? AND status='done' AND local_date BETWEEN ? AND ?`).all(a.ext, addDays(day, -6), day);
    if (rows.length < 5) continue;
    const agg = {}; for (const r of rows) for (const s of JSON.parse(r.data).skills || []) if (s.score) (agg[s.skill] ||= []).push(s.score);
    for (const [k, v] of Object.entries(agg)) { const m = v.reduce((x, y) => x + y, 0) / v.length; if (!coach || m < coach.score) coach = { name: a.name, skill: SKILLS.find(s => s[0] === k)?.[1] || k, score: m }; }
  }
  const issues = [];
  const failed = db.prepare(`SELECT COUNT(*) n FROM calls WHERE ghl_status='failed' AND start_ms > ?`).get(Date.now() - 2 * 86400000).n;
  if (failed) issues.push(`${failed} calls failed to sync to GHL`);
  for (const h of numberHealth().filter(h => h.status === 'flagged')) issues.push(`Caller ID ${h.phone} may be flagged as spam`);
  const low = per.filter(a => a.dials < S.goals.dials * 0.5).map(a => a.name.split(' ')[0]);
  if (low.length) issues.push(`Under half of dial goal: ${low.join(', ')}`);
  const label = new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const lines = [
    `📞 ${tot.dials} dials · ${tot.conv} conversations · ${tot.meet} meetings booked${avg7 ? ` (7-day avg ${Math.round(avg7)} dials)` : ''}`,
    top ? `🏆 Top: ${top.name} — ${top.meetings} meetings, ${top.conversations} conversations` : '🏆 No calls',
    coach ? `🎯 Coach: ${coach.name} on ${coach.skill.toLowerCase()} (${coach.score.toFixed(1)}/5)` : '🎯 Not enough analyzed calls for coaching flags',
    issues.length ? `⚠️ ${issues.join(' · ')}` : '✅ No issues',
    `🔗 ${config.publicUrl}`,
  ];
  return { title: `${S.brandName} sales — ${label}`, lines, text: lines.join('\n') };
}

async function postJson(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${new URL(url).host} → ${r.status}`);
}

// Minimal SMTP client (STARTTLS on 587 or implicit TLS on 465) — no dependencies.
function smtpSend({ to, subject, text }) {
  const { SMTP_HOST: host, SMTP_PORT, SMTP_USER: user, SMTP_PASS: pass, SMTP_FROM } = process.env;
  const port = Number(SMTP_PORT || 587), from = SMTP_FROM || user;
  if (!host || !user || !pass) return Promise.reject(new Error('SMTP_HOST / SMTP_USER / SMTP_PASS not set'));
  return new Promise((resolve, reject) => {
    let sock = port === 465 ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buf = '', waiter = null;
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('SMTP timeout')); }, 30000);
    const onData = (d) => { buf += d; const m = /(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/.exec(buf); if (m && waiter) { const w = waiter; waiter = null; const out = buf; buf = ''; w(out); } };
    sock.on('data', onData); sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    const read = () => new Promise(r => { waiter = r; if (/(?:^|\r\n)\d{3} [^\r\n]*\r\n$/.test(buf)) onData(''); });
    const cmd = async (line, ok) => { if (line != null) sock.write(line + '\r\n'); const r = await read(); if (!ok.test(r)) throw new Error(`SMTP: ${r.trim().split('\r\n').pop()}`); return r; };
    (async () => {
      await cmd(null, /^220/m);
      await cmd(`EHLO ${new URL(config.publicUrl).hostname}`, /^250 /m);
      if (port !== 465) {
        await cmd('STARTTLS', /^220/m);
        sock.removeListener('data', onData);
        sock = tls.connect({ socket: sock, servername: host });
        sock.on('data', onData); sock.on('error', (e) => reject(e));
        await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
        await cmd(`EHLO ${new URL(config.publicUrl).hostname}`, /^250 /m);
      }
      await cmd('AUTH LOGIN', /^334/m); await cmd(Buffer.from(user).toString('base64'), /^334/m); await cmd(Buffer.from(pass).toString('base64'), /^235/m);
      await cmd(`MAIL FROM:<${from}>`, /^250/m);
      for (const r of to) await cmd(`RCPT TO:<${r}>`, /^25[01]/m);
      await cmd('DATA', /^354/m);
      const msg = [`From: ${from}`, `To: ${to.join(', ')}`, `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`, 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', `Date: ${new Date().toUTCString()}`, '', Buffer.from(text).toString('base64').replace(/(.{76})/g, '$1\r\n')].join('\r\n');
      await cmd(msg + '\r\n.', /^250/m);
      sock.write('QUIT\r\n'); sock.end(); clearTimeout(timer); resolve();
    })().catch((e) => { clearTimeout(timer); sock.destroy(); reject(e); });
  });
}

export async function sendDigest() {
  const D = getSettings().digest, d = buildDigest(), sent = [], errors = [];
  if (D.teamsWebhook) {
    try {
      await postJson(D.teamsWebhook, { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
        body: [{ type: 'TextBlock', text: d.title, weight: 'Bolder', size: 'Medium', wrap: true }, ...d.lines.map(l => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'Small' }))] } }] });
      sent.push('Teams');
    } catch (e) { errors.push(`Teams: ${e.message}`); }
  }
  if (D.slackWebhook) { try { await postJson(D.slackWebhook, { text: `*${d.title}*\n${d.text}` }); sent.push('Slack'); } catch (e) { errors.push(`Slack: ${e.message}`); } }
  const to = String(D.emailTo || '').split(',').map(s => s.trim()).filter(s => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s));
  if (to.length) { try { await smtpSend({ to, subject: d.title, text: d.text }); sent.push('Email'); } catch (e) { errors.push(`Email: ${e.message}`); } }
  if (!sent.length && !errors.length) errors.push('No digest destinations configured');
  log('digest', `sent to ${sent.join(', ') || 'nothing'}${errors.length ? ' — ' + errors.join('; ') : ''}`);
  return { sent, errors, digest: d };
}

export function startDigestScheduler() {
  setInterval(() => {
    const D = getSettings().digest; if (!D.enabled) return;
    const now = new Date(), { date, hour } = localParts(now.getTime());
    const minute = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, minute: 'numeric' }).format(now), 10);
    if (hour !== D.hour || minute < D.minute || kv.get('digest_sent') === date) return;
    kv.set('digest_sent', date);
    sendDigest().catch(e => warn('digest', e.message));
  }, 60000).unref();
}
