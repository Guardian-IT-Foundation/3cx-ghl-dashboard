// Import historical calls from the 3CX call log.  Usage: npm run backfill -- 2026-11-01 [2026-12-01]
import { syncRoster, syncCallLog, threecxConfigured } from '../src/threecx.js';
const [from, to] = process.argv.slice(2);
if (!threecxConfigured() || !from) { console.error('Set THREECX_* in .env, then: npm run backfill -- YYYY-MM-DD [YYYY-MM-DD]'); process.exit(1); }
await syncRoster();
const r = await syncCallLog(Date.parse(from + 'T00:00:00'), to ? Date.parse(to + 'T23:59:59') : Date.now());
console.log(`Done: ${r.seen} call-log rows read, ${r.inserted} new calls stored.`);
process.exit(0);
