// Entry point: storage, HTTP/dashboard, GHL sync worker, 3CX presence + call-log sync, backups.
import fs from 'node:fs';
import path from 'node:path';
import { config, configWarnings } from './config.js';
import { db } from './db.js';
import { ensureInitialAdmin, bridgeSecret, listUsers } from './auth.js';
import { startServer } from './server.js';
import { startGhlWorker } from './ghl.js';
import { startAiWorker } from './ai.js';
import { startJobs } from './jobs.js';
import { demoBusy } from './dialer.js';
import './followups.js';
import { startDigestScheduler } from './insights.js';
import { startThreeCx, applySnapshot } from './threecx.js';
import { startRecordings } from './recordings.js';
import { backfillVoicemail } from './voicemail.js';
import { startBusinessSync } from './business.js';
import { log, warn, localParts } from './util.js';

for (const w of configWarnings()) warn('config', w);

// Demo mode on an empty database: load the sample data automatically.
if (config.demoMode && !db.prepare('SELECT 1 FROM calls LIMIT 1').get()) {
  log('demo', 'Empty database — loading demo data (takes a few seconds)…');
  await import('../scripts/seed-demo.js');
}
const created = ensureInitialAdmin();
if (created) log('auth', `Created admin login "${created}" from ADMIN_PASSWORD`);
if (!listUsers().some(u => u.role === 'admin') && !config.dashboardUsers && !config.demoMode) warn('auth', 'No admin login yet — set ADMIN_PASSWORD (10+ characters) and restart.');
log('3cx', `Bridge key for the 3CX CRM template: ${bridgeSecret}`);

startServer();
startGhlWorker().catch(e => warn('ghl', 'worker crashed:', e.message));
startThreeCx();
startRecordings();
backfillVoicemail();
startBusinessSync();
startAiWorker().catch(e => warn('ai', 'worker crashed:', e.message));
startJobs().catch(e => warn('jobs', 'worker crashed:', e.message));
startDigestScheduler();

// ---- nightly SQLite backup (VACUUM INTO keeps a consistent copy while running) ----
if (config.backup.enabled) {
  const dir = path.join(config.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  setInterval(() => {
    const lp = localParts(Date.now());
    const file = path.join(dir, `calls-${lp.date}.db`);
    if (lp.hour !== config.backup.hourLocal || fs.existsSync(file)) return;
    try {
      db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
      log('backup', `Wrote ${file}`);
      const cutoff = Date.now() - config.backup.keepDays * 86400000;
      for (const f of fs.readdirSync(dir)) { const fp = path.join(dir, f); if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp); }
    } catch (e) { warn('backup', e.message); }
  }, 10 * 60 * 1000);
}

// ---- demo: simulate live agent states so the dashboard can be previewed ----
if (config.demoMode) {
  const exts = db.prepare('SELECT ext FROM agents ORDER BY ext').all().map(r => r.ext);
  const states = ['idle', 'idle', 'dialing', 'talking', 'talking', 'ringing'];
  const cur = new Map();
  const tick = () => {
    for (const ext of exts) {
      if (demoBusy.has(ext)) { cur.delete(ext); continue; }
      if (cur.has(ext) && Math.random() < 0.7) continue;
      const st = states[Math.floor(Math.random() * states.length)];
      cur.set(ext, { dn: ext, type: 'Wextension', devices: [{}], participants: st === 'idle' ? [] : [{ status: st === 'talking' ? 'Connected' : st === 'dialing' ? 'Dialing' : 'Ringing', party_caller_id: `+1603${Math.floor(2000000 + Math.random() * 7000000)}`, callid: Math.random() }] });
    }
    applySnapshot([...cur.values()].filter(d => !demoBusy.has(String(d.dn))));
  };
  tick(); setInterval(tick, 4000);
  log('demo', 'DEMO_MODE on — simulated live presence, login demo/demo if DASHBOARD_USERS is empty');
}

process.on('SIGTERM', () => { log('app', 'Shutting down'); try { db.close(); } catch {} process.exit(0); });
process.on('SIGINT', () => process.emit('SIGTERM'));
