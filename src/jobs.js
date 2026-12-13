// Tiny durable job queue (SQLite) with retries/backoff — used for GHL side effects
// (disposition actions, follow-up messages) so a GHL hiccup never loses an agent's action.
import { db } from './db.js';
import { warn, sleep } from './util.js';

db.exec(`CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER DEFAULT 0, next_ms INTEGER DEFAULT 0,
  error TEXT DEFAULT '', created_ms INTEGER, done_ms INTEGER
); CREATE INDEX IF NOT EXISTS idx_jobs_q ON jobs(status, next_ms);`);

const handlers = new Map();
let wake = null;
export function onJob(kind, fn) { handlers.set(kind, fn); }
export function enqueue(kind, payload) {
  const r = db.prepare('INSERT INTO jobs(kind, payload, created_ms) VALUES(?,?,?)').run(kind, JSON.stringify(payload), Date.now());
  if (wake) wake();
  return Number(r.lastInsertRowid);
}

export async function startJobs() {
  db.exec(`UPDATE jobs SET status='queued' WHERE status='running'`);
  for (;;) {
    const j = db.prepare(`UPDATE jobs SET status='running' WHERE id=(SELECT id FROM jobs WHERE status='queued' AND next_ms<=? ORDER BY id LIMIT 1) RETURNING *`).get(Date.now());
    if (!j) { await new Promise(r => { wake = r; setTimeout(r, 5000); }); continue; }
    try {
      const fn = handlers.get(j.kind);
      if (!fn) throw Object.assign(new Error(`No handler for ${j.kind}`), { permanent: true });
      await fn(JSON.parse(j.payload));
      db.prepare(`UPDATE jobs SET status='done', done_ms=?, error='' WHERE id=?`).run(Date.now(), j.id);
    } catch (e) {
      const attempts = j.attempts + 1;
      const permanent = e.permanent || (e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status));
      const failed = permanent || attempts >= 6;
      db.prepare(`UPDATE jobs SET status=?, attempts=?, next_ms=?, error=? WHERE id=?`)
        .run(failed ? 'failed' : 'queued', attempts, Date.now() + Math.min(3600000, 10000 * 2 ** attempts), String(e.message).slice(0, 400), j.id);
      warn('jobs', `#${j.id} ${j.kind} ${failed ? 'failed' : 'retrying'}: ${e.message}`);
      await sleep(200);
    }
  }
}
export function jobStats() { return Object.fromEntries(db.prepare(`SELECT status, COUNT(*) n FROM jobs WHERE created_ms > ? GROUP BY status`).all(Date.now() - 7 * 86400000).map(r => [r.status, r.n])); }
