// Aggregations behind the dashboard. All date filters use the business-local date.
import { db, listAgents, getAgent, getCall } from './db.js';
import { config } from './config.js';
import { presence } from './threecx.js';
import { contactUrl } from './ghl.js';
import { addDays, todayLocal } from './util.js';

const CONV = () => config.conversationSeconds;

const totalsSql = () => `
  COUNT(*)                                                         AS calls,
  SUM(direction='outbound')                                        AS dials,
  SUM(direction='outbound' AND answered=1)                         AS connects,
  SUM(direction='outbound' AND talk_sec >= ${CONV()})              AS conversations,
  SUM(direction='inbound')                                         AS inbound,
  SUM(direction='inbound' AND answered=1)                          AS inbound_answered,
  SUM(outcome='missed')                                            AS missed,
  COALESCE(SUM(talk_sec),0)                                        AS talk_sec,
  COALESCE(SUM(CASE WHEN direction='outbound' THEN talk_sec END),0) AS out_talk_sec,
  MAX(talk_sec)                                                    AS longest_sec,
  COUNT(DISTINCT CASE WHEN direction='outbound' THEN number_e164 END) AS unique_numbers,
  COUNT(DISTINCT local_date)                                       AS active_days,
  COUNT(DISTINCT local_date || '-' || local_hour)                  AS active_hours,
  MIN(start_ms)                                                    AS first_ms,
  MAX(start_ms)                                                    AS last_ms`;

function finish(t) {
  const n = (k) => Number(t?.[k] || 0);
  const answered = n('connects') + n('inbound_answered');
  return {
    calls: n('calls'), dials: n('dials'), connects: n('connects'), conversations: n('conversations'),
    inbound: n('inbound'), inboundAnswered: n('inbound_answered'), missed: n('missed'),
    talkSec: n('talk_sec'), outTalkSec: n('out_talk_sec'), longestSec: n('longest_sec'),
    uniqueNumbers: n('unique_numbers'), activeDays: n('active_days'), activeHours: n('active_hours'),
    firstMs: n('first_ms'), lastMs: n('last_ms'),
    connectRate: n('dials') ? n('connects') / n('dials') : 0,
    conversationRate: n('dials') ? n('conversations') / n('dials') : 0,
    avgTalkSec: answered ? Math.round(n('talk_sec') / answered) : 0,
    dialsPerHour: n('active_hours') ? n('dials') / n('active_hours') : 0,
  };
}

export function parseRange(qs) {
  const today = todayLocal();
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  let from = ok(qs.get('from')) ? qs.get('from') : today;
  let to = ok(qs.get('to')) ? qs.get('to') : from;
  if (to < from) [from, to] = [to, from];
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  return { from, to, days, prevFrom: addDays(from, -days), prevTo: addDays(from, -1) };
}

function where(range, ext, prev = false) {
  const p = [prev ? range.prevFrom : range.from, prev ? range.prevTo : range.to];
  let w = 'local_date BETWEEN ? AND ?';
  if (ext) { w += ' AND agent_ext = ?'; p.push(String(ext)); }
  return { w, p };
}

function totals(range, ext, prev) {
  const { w, p } = where(range, ext, prev);
  return finish(db.prepare(`SELECT ${totalsSql()} FROM calls WHERE ${w}`).get(...p));
}

function trend(range, ext) {
  const { w, p } = where(range, ext);
  if (range.days === 1) {
    const rows = db.prepare(`SELECT local_hour k, SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1) connects,
      SUM(direction='outbound' AND talk_sec >= ${CONV()}) conversations FROM calls WHERE ${w} GROUP BY local_hour`).all(...p);
    const m = new Map(rows.map(r => [r.k, r]));
    const lo = Math.min(7, ...rows.map(r => r.k)), hi = Math.max(18, ...rows.map(r => r.k));
    const out = [];
    for (let h = lo; h <= hi; h++) out.push({ key: String(h), label: hourLabel(h), dials: m.get(h)?.dials || 0, connects: m.get(h)?.connects || 0, conversations: m.get(h)?.conversations || 0 });
    return { unit: 'hour', points: out };
  }
  const rows = db.prepare(`SELECT local_date k, SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1) connects,
    SUM(direction='outbound' AND talk_sec >= ${CONV()}) conversations FROM calls WHERE ${w} GROUP BY local_date`).all(...p);
  const m = new Map(rows.map(r => [r.k, r]));
  const out = [];
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
    out.push({ key: d, label: d.slice(5).replace('-', '/'), dials: m.get(d)?.dials || 0, connects: m.get(d)?.connects || 0, conversations: m.get(d)?.conversations || 0 });
    if (out.length > 400) break;
  }
  return { unit: 'day', points: out };
}

const hourLabel = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'a' : 'p'}`;

function hourly(range, ext) {
  const { w, p } = where(range, ext);
  const rows = db.prepare(`SELECT local_hour h, SUM(direction='outbound') dials, SUM(direction='outbound' AND answered=1) connects
    FROM calls WHERE ${w} GROUP BY local_hour`).all(...p);
  const m = new Map(rows.map(r => [r.h, r]));
  const lo = Math.min(7, ...rows.map(r => r.h)), hi = Math.max(18, ...rows.map(r => r.h));
  const out = [];
  for (let h = lo; h <= hi; h++) {
    const r = m.get(h); out.push({ hour: h, label: hourLabel(h), dials: r?.dials || 0, connects: r?.connects || 0, rate: r?.dials ? r.connects / r.dials : 0 });
  }
  return out;
}

function syncStats() {
  const r = db.prepare(`SELECT ghl_status s, COUNT(*) n FROM calls WHERE start_ms > ? GROUP BY ghl_status`).all(Date.now() - 7 * 86400000);
  return Object.fromEntries(r.map(x => [x.s, x.n]));
}

function presenceFor(ext) {
  const p = presence.get(String(ext));
  return p ? { state: p.state, since: p.since, number: p.number || '', name: p.name || '' } : { state: 'unknown' };
}

export function overview(range) {
  const { w, p } = where(range);
  const rows = db.prepare(`SELECT agent_ext, ${totalsSql()} FROM calls WHERE ${w} GROUP BY agent_ext`).all(...p);
  const prevRows = db.prepare(`SELECT agent_ext, ${totalsSql()} FROM calls WHERE ${where(range, null, true).w} GROUP BY agent_ext`).all(...where(range, null, true).p);
  const byExt = new Map(rows.map(r => [r.agent_ext, finish(r)]));
  const prevByExt = new Map(prevRows.map(r => [r.agent_ext, finish(r)]));
  const agents = listAgents()
    .filter(a => byExt.has(a.ext) || presence.has(a.ext) || a.active)
    .filter(a => !config.agentExtensions.length || config.agentExtensions.includes(a.ext))
    .map(a => ({ ext: a.ext, name: a.name, presence: presenceFor(a.ext), ...(byExt.get(a.ext) || finish({})), prevDials: prevByExt.get(a.ext)?.dials || 0 }))
    .filter(a => a.calls > 0 || a.presence.state !== 'unknown' || config.agentExtensions.includes(a.ext));
  return { range, totals: totals(range), prev: totals(range, null, true), trend: trend(range), hourly: hourly(range), agents, sync: syncStats(), conversationSeconds: CONV() };
}

export function agentDetail(ext, range) {
  const agent = getAgent(ext);
  if (!agent) return null;
  const { w, p } = where(range, ext);
  const outcomes = db.prepare(`SELECT outcome, COUNT(*) n, SUM(talk_sec) talk FROM calls WHERE ${w} GROUP BY outcome`).all(...p);
  const buckets = db.prepare(`SELECT
      SUM(direction='outbound' AND answered=0) b_none,
      SUM(direction='outbound' AND answered=1 AND talk_sec < 30) b_lt30,
      SUM(direction='outbound' AND talk_sec >= 30 AND talk_sec < 60) b_30_60,
      SUM(direction='outbound' AND talk_sec >= 60 AND talk_sec < 180) b_1_3,
      SUM(direction='outbound' AND talk_sec >= 180 AND talk_sec < 600) b_3_10,
      SUM(direction='outbound' AND talk_sec >= 600) b_10p
    FROM calls WHERE ${w}`).get(...p);
  const topNumbers = db.prepare(`SELECT number_e164 number, MAX(contact_name) name, MAX(ghl_contact_id) contact_id, COUNT(*) attempts,
      SUM(answered) answered, SUM(talk_sec) talk, MAX(start_ms) last_ms
    FROM calls WHERE ${w} AND number_e164 <> '' GROUP BY number_e164 ORDER BY attempts DESC, last_ms DESC LIMIT 10`).all(...p)
    .map(r => ({ ...r, contactUrl: contactUrl(r.contact_id) }));
  // team averages for comparison
  const team = overview(range).agents.filter(a => a.dials > 0);
  const avg = (k) => team.length ? team.reduce((s, a) => s + a[k], 0) / team.length : 0;
  return {
    range, agent, presence: presenceFor(ext), totals: totals(range, ext), prev: totals(range, ext, true),
    trend: trend(range, ext), hourly: hourly(range, ext), outcomes,
    talkBuckets: [
      { label: 'No answer', n: buckets.b_none || 0 }, { label: '< 30s', n: buckets.b_lt30 || 0 }, { label: '30–60s', n: buckets.b_30_60 || 0 },
      { label: '1–3m', n: buckets.b_1_3 || 0 }, { label: '3–10m', n: buckets.b_3_10 || 0 }, { label: '10m+', n: buckets.b_10p || 0 },
    ],
    topNumbers,
    teamAvg: { dials: avg('dials'), connectRate: avg('connectRate'), conversations: avg('conversations'), avgTalkSec: avg('avgTalkSec'), talkSec: avg('talkSec') },
    conversationSeconds: CONV(),
  };
}

const SORTS = { start: 'start_ms', talk: 'talk_sec', ring: 'ring_sec', number: 'number_e164', agent: 'agent_ext', outcome: 'outcome' };

export function callList(qs, range) {
  const conds = ['local_date BETWEEN ? AND ?']; const p = [range.from, range.to];
  if (qs.get('agent')) { conds.push('agent_ext = ?'); p.push(qs.get('agent')); }
  if (qs.get('direction')) { conds.push('direction = ?'); p.push(qs.get('direction')); }
  if (qs.get('outcome') === 'conversation') { conds.push(`talk_sec >= ${CONV()}`); }
  else if (qs.get('outcome')) { conds.push('outcome = ?'); p.push(qs.get('outcome')); }
  if (qs.get('hour')) { conds.push('local_hour = ?'); p.push(Number(qs.get('hour'))); }
  if (qs.get('date')) { conds.push('local_date = ?'); p.push(qs.get('date')); }
  if (qs.get('ghl')) { conds.push('ghl_status = ?'); p.push(qs.get('ghl')); }
  if (qs.get('number')) { conds.push('number_e164 = ?'); p.push(qs.get('number')); }
  if (qs.get('q')) {
    const digits = qs.get('q').replace(/\D/g, '');
    conds.push(`(contact_name LIKE ? ${digits ? 'OR number_e164 LIKE ?' : ''})`);
    p.push(`%${qs.get('q')}%`); if (digits) p.push(`%${digits}%`);
  }
  const w = conds.join(' AND ');
  const sort = SORTS[qs.get('sort')] || 'start_ms';
  const dir = qs.get('dir') === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.min(500, Math.max(1, parseInt(qs.get('limit') || '50', 10)));
  const offset = Math.max(0, parseInt(qs.get('offset') || '0', 10));
  const total = db.prepare(`SELECT COUNT(*) n FROM calls WHERE ${w}`).get(...p).n;
  const rows = db.prepare(`SELECT id, agent_ext, direction, outcome, answered, number_e164, contact_name, start_ms, ring_sec, talk_sec,
      recording_url <> '' has_recording, summary <> '' has_summary, ghl_status, ghl_contact_id, source
    FROM calls WHERE ${w} ORDER BY ${sort} ${dir}, id DESC LIMIT ? OFFSET ?`).all(...p, limit, offset);
  const names = new Map(listAgents().map(a => [a.ext, a.name]));
  return { total, rows: rows.map(r => ({ ...r, agent_name: names.get(r.agent_ext) || `Ext ${r.agent_ext}` })) };
}

export function callDetail(id) {
  const c = getCall(id);
  if (!c) return null;
  const history = c.number_e164
    ? db.prepare(`SELECT id, agent_ext, direction, outcome, start_ms, talk_sec FROM calls WHERE number_e164=? AND id<>? ORDER BY start_ms DESC LIMIT 25`).all(c.number_e164, c.id)
    : [];
  const names = new Map(listAgents().map(a => [a.ext, a.name]));
  return {
    ...c, raw: undefined, agent: getAgent(c.agent_ext), contactUrl: contactUrl(c.ghl_contact_id), conversation: c.talk_sec >= CONV(),
    history: history.map(h => ({ ...h, agent_name: names.get(h.agent_ext) || `Ext ${h.agent_ext}` })),
  };
}

export function exportCsv(qs, range) {
  const all = new URLSearchParams(qs); all.set('limit', '500');
  const out = [['Call ID', 'Date/time', 'Agent', 'Ext', 'Direction', 'Outcome', 'Number', 'Contact', 'Ring (s)', 'Talk (s)', 'GHL status', 'GHL contact']];
  for (let off = 0; ; off += 500) {
    all.set('offset', String(off));
    const { rows } = callList(all, range);
    for (const r of rows) out.push([r.id, new Date(r.start_ms).toLocaleString('en-US', { timeZone: config.timezone }), r.agent_name, r.agent_ext, r.direction, r.outcome, r.number_e164, r.contact_name, r.ring_sec, r.talk_sec, r.ghl_status, r.ghl_contact_id]);
    if (rows.length < 500 || off > 200000) break;
  }
  // Prefix cells that spreadsheets would treat as formulas (CSV injection).
  const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s) && !/^\+\d+$/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  return out.map(r => r.map(cell).join(',')).join('\r\n');
}
