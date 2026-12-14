// SQLite storage (Node's built-in node:sqlite — no native modules to compile).
// WAL mode: the dashboard can read while the ingest path writes.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';
import { localParts } from './util.js';

fs.mkdirSync(config.dataDir, { recursive: true });
export const dbPath = path.join(config.dataDir, 'calls.db');
export const db = new DatabaseSync(dbPath);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA cache_size = -32000;
PRAGMA temp_store = MEMORY;
PRAGMA mmap_size = 268435456;

CREATE TABLE IF NOT EXISTS agents (
  ext            TEXT PRIMARY KEY,
  first_name     TEXT DEFAULT '',
  last_name      TEXT DEFAULT '',
  email          TEXT DEFAULT '',
  ghl_user_id    TEXT DEFAULT '',
  active         INTEGER DEFAULT 1,
  updated_ms     INTEGER
);

CREATE TABLE IF NOT EXISTS calls (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key          TEXT UNIQUE NOT NULL,
  source              TEXT NOT NULL,            -- journal | xapi | demo
  threecx_call_id     TEXT DEFAULT '',
  agent_ext           TEXT NOT NULL,
  direction           TEXT NOT NULL,            -- outbound | inbound
  call_type           TEXT DEFAULT '',          -- 3CX CallType: Outbound, Inbound, Missed, Notanswered
  outcome             TEXT NOT NULL,            -- connected | no_answer | answered | missed
  answered            INTEGER NOT NULL DEFAULT 0,
  number_e164         TEXT DEFAULT '',
  number_raw          TEXT DEFAULT '',
  contact_name        TEXT DEFAULT '',
  queue_ext           TEXT DEFAULT '',
  start_ms            INTEGER NOT NULL,
  answer_ms           INTEGER DEFAULT 0,
  end_ms              INTEGER DEFAULT 0,
  ring_sec            INTEGER DEFAULT 0,
  talk_sec            INTEGER DEFAULT 0,
  total_sec           INTEGER DEFAULT 0,
  local_date          TEXT NOT NULL,            -- YYYY-MM-DD in TIMEZONE
  local_hour          INTEGER NOT NULL,         -- 0-23 in TIMEZONE
  recording_url       TEXT DEFAULT '',
  transcription       TEXT DEFAULT '',
  summary             TEXT DEFAULT '',
  ghl_contact_id      TEXT DEFAULT '',
  ghl_contact_created INTEGER DEFAULT 0,
  ghl_status          TEXT DEFAULT 'pending',   -- pending | synced | failed | skipped
  ghl_error           TEXT DEFAULT '',
  ghl_attempts        INTEGER DEFAULT 0,
  ghl_next_attempt_ms INTEGER DEFAULT 0,
  ghl_synced_ms       INTEGER DEFAULT 0,
  created_ms          INTEGER NOT NULL,
  updated_ms          INTEGER NOT NULL,
  raw                 TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_calls_agent_start ON calls(agent_ext, start_ms);
CREATE INDEX IF NOT EXISTS idx_calls_number ON calls(number_e164, start_ms);
CREATE INDEX IF NOT EXISTS idx_calls_ghl ON calls(ghl_status, ghl_next_attempt_ms);

CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
`);

export const kv = {
  get(k, d = null) { const r = db.prepare('SELECT value FROM kv WHERE key=?').get(k); return r ? JSON.parse(r.value) : d; },
  set(k, v) { db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, JSON.stringify(v)); },
};

export function upsertAgent({ ext, first_name, last_name, email, outbound_cid }) {
  if (!ext) return;
  const now = Date.now();
  db.prepare(`INSERT INTO agents(ext, first_name, last_name, email, updated_ms) VALUES(?,?,?,?,?)
    ON CONFLICT(ext) DO UPDATE SET
      first_name = CASE WHEN excluded.first_name <> '' THEN excluded.first_name ELSE agents.first_name END,
      last_name  = CASE WHEN excluded.last_name  <> '' THEN excluded.last_name  ELSE agents.last_name  END,
      email      = CASE WHEN excluded.email      <> '' THEN excluded.email      ELSE agents.email      END,
      updated_ms = excluded.updated_ms`)
    .run(String(ext), first_name || '', last_name || '', email || '', now);
  if (outbound_cid) db.prepare('UPDATE agents SET outbound_cid=? WHERE ext=?').run(String(outbound_cid), String(ext));
}

export function agentName(a) {
  if (!a) return '';
  const n = `${a.first_name || ''} ${a.last_name || ''}`.trim();
  return n || `Ext ${a.ext}`;
}

export function listAgents() {
  return db.prepare('SELECT * FROM agents ORDER BY first_name, last_name, ext').all()
    .map(a => ({ ...a, name: agentName(a) }));
}
export function getAgent(ext) {
  const a = db.prepare('SELECT * FROM agents WHERE ext=?').get(String(ext));
  return a ? { ...a, name: agentName(a) } : null;
}

/**
 * Insert or merge a normalized call. The same call can arrive from 3CX journaling
 * and from the 3CX call-log sync; they're merged when agent + number match and the
 * start times are within 15 seconds.
 * Returns { call, inserted }.
 */
export function saveCall(c) {
  const now = Date.now();
  const lp = localParts(c.start_ms);
  const existing =
    db.prepare('SELECT * FROM calls WHERE dedupe_key=?').get(c.dedupe_key) ||
    (c.number_e164
      ? db.prepare(`SELECT * FROM calls WHERE agent_ext=? AND number_e164=? AND ABS(start_ms-?) <= 15000 ORDER BY ABS(start_ms-?) LIMIT 1`)
          .get(c.agent_ext, c.number_e164, c.start_ms, c.start_ms)
      : null);

  if (existing) {
    // Merge: keep the richer value of each field. Journal data wins for type/outcome.
    const pick = (k) => (c[k] !== undefined && c[k] !== '' && c[k] !== 0 && c[k] !== null) ? c[k] : existing[k];
    // Journal data beats call-log data; between two journal posts, keep the first unless the new one is more complete.
    const journalWins = c.source === 'journal' && (existing.source !== 'journal' || (!existing.answer_ms && Boolean(c.answer_ms)));
    const merged = {
      threecx_call_id: pick('threecx_call_id'),
      contact_name: pick('contact_name'),
      queue_ext: pick('queue_ext'),
      recording_url: pick('recording_url'),
      transcription: pick('transcription'),
      summary: pick('summary'),
      answer_ms: pick('answer_ms'),
      end_ms: pick('end_ms'),
      ring_sec: journalWins ? pick('ring_sec') : existing.ring_sec,
      talk_sec: journalWins ? pick('talk_sec') : existing.talk_sec,
      total_sec: journalWins ? pick('total_sec') : existing.total_sec,
      call_type: journalWins ? pick('call_type') : existing.call_type,
      outcome: journalWins ? c.outcome : existing.outcome,
      answered: journalWins ? (c.answered ? 1 : 0) : existing.answered,
    };
    db.prepare(`UPDATE calls SET threecx_call_id=?, contact_name=?, queue_ext=?, recording_url=?, transcription=?, summary=?,
      answer_ms=?, end_ms=?, ring_sec=?, talk_sec=?, total_sec=?, call_type=?, outcome=?, answered=?, updated_ms=? WHERE id=?`)
      .run(merged.threecx_call_id, merged.contact_name, merged.queue_ext, merged.recording_url, merged.transcription, merged.summary,
        merged.answer_ms, merged.end_ms, merged.ring_sec, merged.talk_sec, merged.total_sec, merged.call_type, merged.outcome,
        merged.answered, now, existing.id);
    // A call first recovered from the call log (not pushed) becomes pushable once 3CX journals it.
    if (c.source === 'journal' && existing.ghl_status === 'skipped' && existing.number_e164 && ghlSyncOn(existing.agent_ext)) {
      db.prepare(`UPDATE calls SET ghl_status='pending', ghl_error='', ghl_next_attempt_ms=0 WHERE id=?`).run(existing.id);
    }
    return { call: getCall(existing.id), inserted: false };
  }

  const dashOnly = !ghlSyncOn(c.agent_ext);
  const ghlStatus = dashOnly ? 'skipped' : (c.ghl_status || (c.number_e164 ? 'pending' : 'skipped'));
  const r = db.prepare(`INSERT INTO calls(dedupe_key, source, threecx_call_id, agent_ext, direction, call_type, outcome, answered,
      number_e164, number_raw, contact_name, queue_ext, start_ms, answer_ms, end_ms, ring_sec, talk_sec, total_sec, local_date, local_hour,
      recording_url, transcription, summary, ghl_contact_id, ghl_status, ghl_error, created_ms, updated_ms, raw)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(c.dedupe_key, c.source, c.threecx_call_id || '', c.agent_ext, c.direction, c.call_type || '', c.outcome, c.answered ? 1 : 0,
      c.number_e164 || '', c.number_raw || '', c.contact_name || '', c.queue_ext || '', c.start_ms, c.answer_ms || 0, c.end_ms || 0,
      c.ring_sec || 0, c.talk_sec || 0, c.total_sec || 0, lp.date, lp.hour, c.recording_url || '', c.transcription || '', c.summary || '',
      c.ghl_contact_id || '', ghlStatus, ghlStatus === 'skipped' ? (dashOnly ? DASHBOARD_ONLY_MSG : c.number_e164 ? 'Recovered from 3CX call log (not pushed to GHL)' : 'No external number') : '', now, now, c.raw || '');
  return { call: getCall(Number(r.lastInsertRowid)), inserted: true };
}

export function getCall(id) {
  return db.prepare('SELECT * FROM calls WHERE id=?').get(Number(id)) || null;
}

// ---- lightweight migrations ----
export function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('calls', 'caller_id', "TEXT DEFAULT ''");      // outbound caller ID used (for number-health tracking)
addColumn('calls', 'disposition', "TEXT DEFAULT ''");    // agent's one-tap outcome
addColumn('agents', 'outbound_cid', "TEXT DEFAULT ''");
addColumn('agents', 'ghl_sync', 'INTEGER DEFAULT 1');          // 0 = dashboard only: never send this agent's calls to GHL
export const DASHBOARD_ONLY_MSG = 'Not sent: this agent is set to dashboard only (Settings → Agents)';
export const ghlSyncOn = (ext) => (db.prepare('SELECT ghl_sync FROM agents WHERE ext=?').get(String(ext))?.ghl_sync ?? 1) !== 0;
addColumn('calls', 'vm', 'INTEGER DEFAULT 0');                 // voicemail left (see voicemail.js)
addColumn('calls', 'starred', 'INTEGER DEFAULT 0');            // admin bookmark: flagged for review
addColumn('calls', 'star_note', "TEXT DEFAULT ''");
addColumn('calls', 'starred_by', "TEXT DEFAULT ''");
addColumn('calls', 'starred_ms', 'INTEGER DEFAULT 0');
addColumn('calls', 'vm_source', "TEXT DEFAULT ''");
// Covering indexes: dashboard aggregates read only these narrow indexes, never the wide rows (raw 3CX data, transcripts).
db.exec(`CREATE INDEX IF NOT EXISTS idx_calls_agg2 ON calls(local_date, agent_ext, direction, answered, vm, talk_sec, outcome, local_hour, number_e164, start_ms, ghl_status);
CREATE INDEX IF NOT EXISTS idx_calls_agent_date2 ON calls(agent_ext, local_date, local_hour, direction, answered, vm, talk_sec, outcome, start_ms, number_e164);
DROP INDEX IF EXISTS idx_calls_agg; DROP INDEX IF EXISTS idx_calls_agent_date; DROP INDEX IF EXISTS idx_calls_date_agent;`);
// Keep the query planner's statistics fresh (cheap; SQLite only re-analyzes what changed).
db.exec('PRAGMA optimize=0x10002');
setInterval(() => { try { db.exec('PRAGMA optimize'); } catch {} }, 6 * 3600000).unref();
