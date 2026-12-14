// Shared result cache for dashboard aggregates.
//
// Every live call event makes every open browser refresh at the same moment. Without this,
// each of those refreshes recomputes the same team totals. With it, the first request computes
// and the rest are served from memory until data in that date range changes.
//
// Invalidation is date-aware: a new or updated call only dirties cached results whose date range
// covers that call's day, so last month's numbers stay cached while today keeps ticking.
// Long ranges may be served up to a few seconds stale while calls are streaming in, which keeps
// a busy floor from recomputing a year of history on every call.
import { bus } from './bus.js';
import { db } from './db.js';

const store = new Map();          // key -> { v, t, lo, hi, dirty }
const MAX_ENTRIES = 400;
const MAX_AGE = 10 * 60000;       // safety net: never older than 10 minutes

// How stale a dirtied result may be served, by range length.
const graceFor = (days) => (days <= 1 ? 0 : days <= 31 ? 3000 : 15000);

/**
 * cached(key, { lo, hi, days }, fn)
 * lo/hi: inclusive YYYY-MM-DD span the result depends on (omit for "depends on everything").
 */
export function cached(key, span, fn) {
  const now = Date.now(), e = store.get(key);
  if (e && now - e.t < MAX_AGE && (!e.dirty || now - e.t < graceFor(e.days))) {
    store.delete(key); store.set(key, e);                 // LRU touch
    return e.v;
  }
  const v = fn();
  store.set(key, { v, t: now, lo: span?.lo || '', hi: span?.hi || '9999', days: span?.days ?? 9999, dirty: false });
  if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value);
  return v;
}

/** Mark results covering `date` (or everything if no date) as changed. */
export function invalidate(date) {
  for (const e of store.values()) if (!date || (date >= e.lo && date <= e.hi)) e.dirty = true;
}

/** Drop results covering `date` right away (no grace period): for changes a person just made and expects to see. */
export function invalidateNow(date) {
  for (const [k, e] of store) if (!date || (date >= e.lo && date <= e.hi)) store.delete(k);
}

export const cacheStats = () => ({ entries: store.size });

const dateOfCall = db.prepare('SELECT local_date FROM calls WHERE id=?');
bus.on('call', (e) => invalidate(e?.id ? dateOfCall.get(Number(e.id))?.local_date : undefined));
bus.on('analysis', (e) => invalidate(e?.call_id ? dateOfCall.get(Number(e.call_id))?.local_date : undefined));
for (const ev of ['disposition', 'report', 'settings']) bus.on(ev, () => invalidate());
