// Call recordings: find each call's recording in 3CX, keep a copy on the server, and stream it
// to the dashboard's audio player (with seeking). 3CX only serves recordings to signed-in API
// clients, so the browser never talks to 3CX directly: the dashboard fetches with its own token.
//
// Matching: 3CX's recordings list and its call log share no call ID with the CRM journal, so a
// recording is matched to a call by agent extension + external number + time.
// Archive: by default every matched recording is copied to /data/recordings, so it stays playable
// after 3CX archives or purges it. Stops automatically when free disk drops below RECORDINGS_MIN_FREE_GB.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { db, kv, getCall, addColumn } from './db.js';
import { bus } from './bus.js';
import { log, warn, sleep } from './util.js';

const R = config.recordings;
const DIR = path.join(config.dataDir, 'recordings');

addColumn('calls', 'recording_id', "TEXT DEFAULT ''");
addColumn('calls', 'recording_file', "TEXT DEFAULT ''");
addColumn('calls', 'transcript_segments', "TEXT DEFAULT ''");
addColumn('calls', 'transcript_model', "TEXT DEFAULT ''");      // which speech model produced the transcript   // [[startSec, endSec, text], ...] for click-to-seek

export const hasRecording = (c) => Boolean(c && (c.recording_file || c.recording_id || c.recording_url));
export const HAS_RECORDING_SQL = "(recording_url <> '' OR recording_id <> '' OR recording_file <> '')";

// ---------------------------------------------------------------- download / local copy
const TYPES = { 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm', 'audio/mp4': 'm4a' };
const MIME = { wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', m4a: 'audio/mp4' };
const inflight = new Map();

async function threecxFetch(url) {
  const { threecxToken } = await import('./threecx.js');
  const go = async () => fetch(url, { headers: { Authorization: `Bearer ${await threecxToken()}` }, signal: AbortSignal.timeout(180000) });
  return go();
}

function freeGb() {
  try { const s = fs.statfsSync(config.dataDir); return (s.bavail * s.bsize) / 1e9; } catch { return Infinity; }
}

/** Returns the absolute path of the call's recording on this server, downloading it from 3CX first if needed. */
export function ensureRecordingFile(callId) {
  const key = Number(callId);
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const c = getCall(key);
    if (!c) throw Object.assign(new Error('call not found'), { status: 404 });
    if (c.recording_file) {
      const abs = path.join(DIR, c.recording_file);
      if (fs.existsSync(abs)) return abs;
    }
    let res;
    const { threecxBase } = await import('./threecx.js');
    if (c.recording_id) res = await threecxFetch(`${threecxBase()}/xapi/v1/Recordings/Pbx.DownloadRecording(recId=${encodeURIComponent(c.recording_id)})`);
    else if (c.recording_url && config.threecx.fqdn && c.recording_url.includes(config.threecx.fqdn)) res = await threecxFetch(c.recording_url);
    else if (/^https:\/\//.test(c.recording_url)) res = await fetch(c.recording_url, { signal: AbortSignal.timeout(180000) });
    else throw Object.assign(new Error('No recording for this call'), { status: 404 });
    if (!res.ok) throw Object.assign(new Error(`3CX would not provide the recording (${res.status} ${(await res.text()).slice(0, 120)})`), { status: 502 });
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (type.includes('json') || type.includes('html')) throw Object.assign(new Error(`3CX returned ${type} instead of audio`), { status: 502 });
    const buf = Buffer.from(await res.arrayBuffer());
    const ext = TYPES[type] || (buf.subarray(0, 4).toString() === 'RIFF' ? 'wav' : buf.subarray(0, 3).toString() === 'ID3' ? 'mp3' : 'wav');
    const rel = path.join(c.local_date.slice(0, 7), `${c.id}.${ext}`);
    const abs = path.join(DIR, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs + '.part', buf);
    fs.renameSync(abs + '.part', abs);
    db.prepare('UPDATE calls SET recording_file=? WHERE id=?').run(rel, c.id);
    return abs;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Stream the recording with HTTP Range support so the audio player can seek. */
export async function serveRecording(req, res, callId, securityHeaders) {
  const abs = await ensureRecordingFile(callId);
  const size = fs.statSync(abs).size;
  const ext = path.extname(abs).slice(1);
  const h = { ...securityHeaders, 'Content-Type': MIME[ext] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': `inline; filename="call-${Number(callId)}.${ext}"` };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(size - 1, end);
    if (start > end) { res.writeHead(416, { ...h, 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...h, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(abs, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...h, 'Content-Length': size });
  fs.createReadStream(abs).pipe(res);
}

/** Audio bytes for transcription. */
export async function recordingBlob(callId) {
  const abs = await ensureRecordingFile(callId);
  const ext = path.extname(abs).slice(1);
  return { blob: new Blob([fs.readFileSync(abs)], { type: MIME[ext] || 'audio/wav' }), name: path.basename(abs) };
}

// ---------------------------------------------------------------- matching 3CX recordings to calls
const SKIP_KEY = /time|date|duration|size|length|^id$|recid$|recordingid$|callid$|segmentid$|historyid$|cdrid$/i;
const digits = (v) => String(v ?? '').replace(/\D/g, '');
function collectTokens(v, out, depth = 0) {
  if (v == null || depth > 3) return out;
  if (Array.isArray(v)) { for (const x of v) collectTokens(x, out, depth + 1); return out; }
  if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) if (!SKIP_KEY.test(k) || typeof x === 'object') collectTokens(x, out, depth + 1); return out; }
  const d = digits(v);
  if (d.length >= 2 && d.length <= 15) { out.add(d); if (d.length > 10) out.add(d.slice(-10)); }
  return out;
}
function firstTime(row, re) {
  for (const [k, v] of Object.entries(row)) if (re.test(k) && typeof v === 'string') { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  return null;
}

const findCandidates = db.prepare(`SELECT id, agent_ext, number_e164, start_ms, answer_ms, end_ms, talk_sec FROM calls
  WHERE start_ms BETWEEN ? AND ? AND answered=1 AND recording_id='' AND recording_file='' ORDER BY start_ms`);

/** Match one 3CX recordings-list row to a call. Returns the call id or null. */
export function matchRecording(row) {
  const recId = row.Id ?? row.id ?? row.RecId ?? row.RecordingId;
  if (recId == null) return null;
  if (db.prepare('SELECT 1 FROM calls WHERE recording_id=?').get(String(recId))) return null; // already matched
  const start = firstTime(row, /start/i) ?? firstTime(row, /time|date/i);
  if (!start) return null;
  const tokens = collectTokens(row, new Set());
  let best = null, bestGap = Infinity;
  for (const c of findCandidates.all(start - 15 * 60000, start + 3 * 60000)) {
    if (!tokens.has(digits(c.agent_ext))) continue;
    const num = digits(c.number_e164).slice(-10);
    if (num && !tokens.has(num)) continue;
    const gap = Math.abs((c.answer_ms || c.start_ms) - start);
    if (gap < bestGap) { best = c; bestGap = gap; }
  }
  if (!best) return null;
  db.prepare('UPDATE calls SET recording_id=? WHERE id=?').run(String(recId), best.id);
  return best.id;
}

async function listRecordings(sinceId) {
  const { threecxApi } = await import('./threecx.js');
  const rows = [];
  for (let skip = 0; skip < 5000; skip += 100) {
    const d = await threecxApi(`/xapi/v1/Recordings?$top=100&$skip=${skip}&$orderby=Id%20desc`);
    const page = d.value || [];
    for (const r of page) { if (sinceId && Number(r.Id) <= sinceId) return rows; rows.push(r); }
    if (page.length < 100) break;
  }
  return rows;
}

async function syncOnce() {
  const sinceId = kv.get('rec_cursor_id', 0);
  const rows = await listRecordings(sinceId);
  if (rows.length && !kv.get('rec_fields_logged')) { log('rec', `Recording fields: ${Object.keys(rows[0]).join(', ')}`); kv.set('rec_fields_logged', true); }
  let matched = 0, unmatched = 0;
  for (const r of rows.reverse()) {
    const id = matchRecording(r);
    if (id) { matched++; bus.emit('recording', { call_id: id }); } else unmatched++;
  }
  const maxId = rows.reduce((m, r) => Math.max(m, Number(r.Id) || 0), sinceId);
  // Keep the cursor a little behind so recordings whose call is imported a few minutes late still match.
  if (maxId > sinceId) kv.set('rec_cursor_id', Math.max(sinceId, maxId - 200));
  if (matched || (!sinceId && rows.length)) log('rec', `Recordings: ${matched} matched to calls${unmatched ? `, ${unmatched} not matched (internal calls or calls not in the dashboard)` : ''}`);
}

// ---------------------------------------------------------------- archive worker
async function archiveWorker() {
  for (;;) {
    const next = db.prepare(`SELECT id FROM calls WHERE recording_file='' AND (recording_id <> '' OR recording_url <> '') AND id NOT IN (SELECT CAST(substr(key, 9) AS INTEGER) FROM kv WHERE key LIKE 'recfail:%') ORDER BY id DESC LIMIT 1`).get();
    if (!next) { await new Promise(r => { archiveWake = r; setTimeout(r, 60000); }); continue; }
    if (freeGb() < R.minFreeGb) { warn('rec', `Less than ${R.minFreeGb} GB free disk — pausing recording archive`); await sleep(30 * 60000); continue; }
    try { await ensureRecordingFile(next.id); }
    catch (e) { kv.set(`recfail:${next.id}`, e.message.slice(0, 200)); warn('rec', `call #${next.id}: ${e.message}`); }
    await sleep(500);
  }
}
let archiveWake = null;

function pruneOld() {
  if (!R.keepDays) return;
  const cutoff = Date.now() - R.keepDays * 86400000;
  const old = db.prepare(`SELECT id, recording_file FROM calls WHERE recording_file <> '' AND start_ms < ?`).all(cutoff);
  for (const r of old) { try { fs.unlinkSync(path.join(DIR, r.recording_file)); } catch {} }
  if (old.length) { db.prepare(`UPDATE calls SET recording_file='' WHERE recording_file <> '' AND start_ms < ?`).run(cutoff); log('rec', `Removed ${old.length} local recordings older than ${R.keepDays} days`); }
}

export function startRecordings() {
  const T = config.threecx;
  if (!R.enabled || !(T.fqdn && T.clientId && T.clientSecret)) { log('rec', 'Recording sync off (needs 3CX API settings).'); return; }
  log('rec', `Recording sync on${R.archive ? `, keeping copies in /data/recordings${R.keepDays ? ` for ${R.keepDays} days` : ''}` : ''}`);
  bus.on('recording', () => archiveWake && archiveWake());
  (async () => {
    for (;;) {
      try { await syncOnce(); } catch (e) { warn('rec', `Recording sync failed: ${e.message}${e.status === 403 ? ' (give the 3CX API client access to recordings)' : ''}`); }
      await sleep(R.syncMinutes * 60000);
    }
  })();
  if (R.archive) archiveWorker();
  pruneOld(); setInterval(pruneOld, 24 * 3600000).unref();
}
