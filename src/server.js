// HTTP server: dashboard static files, JSON API, live stream (SSE), 3CX endpoints.
// Security: strict CSP + hardening headers, same-origin check on writes, JSON-only writes,
// signed HttpOnly session cookie, shared-secret (+ optional IP allow-list) on 3CX endpoints.
// Speed: gzip for JSON/static, static files cached in memory with ETags.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { config } from './config.js';
import { login, sessionUser, cookieHeader, checkBridgeKey, tvLogin, tvToken, rotateTvToken, listUsers, saveUser, deleteUser } from './auth.js';
import { getSettings, saveSettings } from './settings.js';
import { loadQueue, queueState, skipItem, dial, hangup, dispose, brief, addDnc, listDnc, removeDnc, complianceLog, checkCompliance } from './dialer.js';
import { listFollowups, actOnFollowup } from './followups.js';
import { myDay, library, pinCall, unpinCall, inLibrary, ramp, numberHealth, wallboard, buildDigest, sendDigest } from './insights.js';
import { jobStats } from './jobs.js';
import { ingestJournal } from './ingest.js';
import { overview, agentDetail, callList, callDetail, parseRange, exportCsv } from './metrics.js';
import { findContactByPhone, contactUrl, ghlConfigured, retryCall, retryAllFailed, listPipelines, ghlUsers } from './ghl.js';
import { aiAvailable, analyzeCall, getAnalysis, queueAnalysis, coachingStats, createReport, listReports, getReport, SKILLS } from './ai.js';
import { presence } from './threecx.js';
import { bus } from './bus.js';
import { invalidate, invalidateNow } from './cache.js';
import { serveRecording } from './recordings.js';
import { setVoicemail } from './voicemail.js';
import { ownerMetrics } from './business.js';
import { db, getCall, listAgents, DASHBOARD_ONLY_MSG } from './db.js';
import { normalizePhone, log, warn } from './util.js';

const PUBLIC = path.join(config.root, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const started = Date.now();
const HTTPS = config.publicUrl.startsWith('https');
const ALLOWED_IPS = (process.env.BRIDGE_ALLOWED_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
const TRUST_PROXY = process.env.TRUST_PROXY === 'true';
const STAFF = new Set(['admin', 'manager']);
const deny = () => Object.assign(new Error('Not allowed for your role'), { status: 403 });

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  ...(HTTPS ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
};

// Behind one trusted proxy (Traefik/nginx) the real client IP is the LAST X-Forwarded-For entry; earlier ones are client-supplied.
// Behind Traefik or a Cloudflare Tunnel the socket address is the proxy's, so use the forwarded client IP
// (the app port is never published, so these headers can only come from our own proxies).
const clientIp = (req) => (TRUST_PROXY && (String(req.headers['cf-connecting-ip'] || '').trim() || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim())) || req.socket.remoteAddress || '';
const wantsGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '');

function send(req, res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  let buf = Buffer.from(isObj ? JSON.stringify(body) : String(body));
  const h = { 'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...headers };
  if (buf.length > 1024 && wantsGzip(req)) { buf = zlib.gzipSync(buf, { level: 5 }); h['Content-Encoding'] = 'gzip'; h.Vary = 'Accept-Encoding'; }
  h['Content-Length'] = buf.length;
  res.writeHead(status, h);
  res.end(buf);
}

async function readJson(req, limit = 2_000_000) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 }); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString('utf8');
  if ((req.headers['content-type'] || '').includes('urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

// ---- static files, cached in memory (raw + gzip) with ETags ----
const staticCache = new Map();
function serveStatic(req, res, url) {
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  if (!/^\/[\w.-]+$/.test(p)) return send(req, res, 404, 'Not found'); // flat public dir, no traversal
  const file = path.join(PUBLIC, p);
  let entry = staticCache.get(file);
  try {
    const st = fs.statSync(file);
    if (!entry || entry.mtime !== st.mtimeMs) {
      const raw = fs.readFileSync(file);
      entry = { mtime: st.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 9 }), etag: '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16) + '"', type: TYPES[path.extname(file)] || 'application/octet-stream' };
      staticCache.set(file, entry);
    }
  } catch { return send(req, res, 404, 'Not found'); }
  const h = { 'Content-Type': entry.type, 'Cache-Control': 'no-cache', ETag: entry.etag, Vary: 'Accept-Encoding', ...SECURITY_HEADERS };
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, h); return res.end(); }
  const gz = wantsGzip(req);
  if (gz) h['Content-Encoding'] = 'gzip';
  res.writeHead(200, h);
  res.end(gz ? entry.gz : entry.raw);
}

// ---- live stream ----
const clients = new Map(); // res -> user
const MAX_CLIENTS = 200;
const presencePayload = (redact) => Object.fromEntries([...presence.entries()].map(([ext, p]) => [ext, { state: p.state, since: p.since, number: redact ? '' : p.number || '', name: redact ? '' : p.name || '' }]));
// Events are only signals ("something changed, refetch"); clients re-request data with their own permissions.
function broadcast(event, data, filter = () => true) {
  for (const [res, u] of clients) if (filter(u)) res.write(`event: ${event}\ndata: ${JSON.stringify(typeof data === 'function' ? data(u) : data)}\n\n`);
}
const staffOrOwner = (ext) => (u) => STAFF.has(u.role) || u.ext === ext;
bus.on('call', (e) => broadcast('call', { id: e.id, agent_ext: e.agent_ext }, (u) => u.role !== 'tv' || e.inserted));
bus.on('analysis', (e) => broadcast('analysis', { call_id: e.call_id }, staffOrOwner(e.agent_ext)));
bus.on('report', (e) => broadcast('report', e, (u) => STAFF.has(u.role)));
bus.on('presence', () => broadcast('presence', (u) => presencePayload(u.role === 'tv')));
bus.on('disposition', (e) => broadcast('disposition', { agent: e.agent, disposition: e.disposition, ext: e.ext }));
bus.on('queue', (e) => broadcast('queue', { ext: e.ext }, (u) => u.ext === e.ext));
bus.on('followup', (e) => broadcast('followup', { ext: e.ext }, (u) => u.ext === e.ext));
setInterval(() => { for (const res of clients.keys()) res.write(': ping\n\n'); }, 20000).unref();

// ---- router ----
export function createServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    try {
      // 3CX endpoints: shared secret (+ optional IP allow-list)
      if (p === '/api/3cx/journal' || p === '/api/3cx/lookup') {
        if (ALLOWED_IPS.length && !ALLOWED_IPS.includes(clientIp(req).replace(/^::ffff:/, ''))) return send(req, res, 403, { error: 'forbidden' });
        if (!checkBridgeKey(url, req)) return send(req, res, 401, { error: 'bad key' });
        if (p === '/api/3cx/journal') {
          const body = req.method === 'POST' ? await readJson(req, 500_000) : Object.fromEntries(url.searchParams);
          delete body.key;
          return send(req, res, 200, ingestJournal(body));
        }
        const number = normalizePhone(url.searchParams.get('number'));
        if (!number || !ghlConfigured()) return send(req, res, 200, {});
        const c = await findContactByPhone(number).catch(e => { warn('lookup', e.message); return null; });
        return send(req, res, 200, c ? { contactId: c.id, firstName: c.firstName || '', lastName: c.lastName || '', companyName: c.companyName || '', email: c.email || '', phone: c.phone || number, contactUrl: contactUrl(c.id) } : {});
      }
      if (p === '/api/health') return send(req, res, 200, { ok: true, uptimeSec: Math.round((Date.now() - started) / 1000) });

      if (p.startsWith('/api/')) {
        // Writes must be same-origin JSON (blocks cross-site form posts / CSRF).
        if (req.method !== 'GET') {
          const origin = req.headers.origin;
          if (origin && new URL(origin).host !== req.headers.host) return send(req, res, 403, { error: 'cross-origin request blocked' });
          if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(req, res, 415, { error: 'JSON required' });
        }
        if (p === '/api/login' && req.method === 'POST') {
          const b = await readJson(req, 4096);
          const r = login(b.username, b.password, clientIp(req));
          if (r.error) return send(req, res, 401, { error: r.error });
          return send(req, res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(r.cookie, config.sessionHours * 3600) });
        }
        if (p === '/api/logout') return send(req, res, 200, { ok: true }, { 'Set-Cookie': cookieHeader('', 0) });

        if (p === '/api/tv-login' && req.method === 'POST') {
          const b = await readJson(req, 1024);
          const r = tvLogin(b.token);
          if (r.error) return send(req, res, 401, { error: r.error });
          return send(req, res, 200, { ok: true }, { 'Set-Cookie': cookieHeader(r.cookie, 365 * 86400) });
        }

        const user = sessionUser(req);
        if (!user) return send(req, res, 401, { error: 'login required' });
        const range = parseRange(url.searchParams);
        const post = req.method === 'POST', del = req.method === 'DELETE';
        const staff = STAFF.has(user.role), admin = user.role === 'admin', agent = user.role === 'agent';
        const need = (ok) => { if (!ok) throw deny(); };
        const body = () => readJson(req, 64_000);
        let m;

        if (p === '/api/me') return send(req, res, 200, { user: user.username, name: user.name, role: user.role, ext: user.ext, timezone: config.timezone, demo: config.demoMode, ghlConfigured: ghlConfigured(), ai: aiAvailable(), skills: SKILLS, brand: getSettings().brandName });
        if (p === '/api/stream') {
          if (clients.size >= MAX_CLIENTS) return send(req, res, 503, { error: 'too many live connections' });
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS });
          res.write(`retry: 2000\nevent: presence\ndata: ${JSON.stringify(presencePayload(user.role === 'tv'))}\n\n`);
          clients.set(res, user); req.on('close', () => clients.delete(res));
          return;
        }
        if (p === '/api/wallboard') return send(req, res, 200, wallboard());
        need(user.role !== 'tv');

        // ---- agent workspace (own extension only) ----
        if (p.startsWith('/api/agent/')) {
          need(Boolean(user.ext));
          if (p === '/api/agent/day') return send(req, res, 200, myDay(user.ext));
          if (p === '/api/agent/queue' && !post) return send(req, res, 200, queueState(user.ext));
          if (p === '/api/agent/queue' && post) return send(req, res, 200, await loadQueue(user, (await body()).tag));
          if (post && (m = /^\/api\/agent\/queue\/(\d+)\/skip$/.exec(p))) { skipItem(user, m[1]); return send(req, res, 200, { ok: true }); }
          if (post && p === '/api/agent/dial') {
            try { return send(req, res, 200, await dial(user, await body())); }
            catch (e) { if (e.compliance) return send(req, res, 409, { error: e.message, compliance: e.compliance }); throw e; }
          }
          if (post && p === '/api/agent/hangup') { await hangup(user); return send(req, res, 200, { ok: true }); }
          if (post && p === '/api/agent/dispose') return send(req, res, 200, dispose(user, await body()));
          if (p === '/api/agent/brief') return send(req, res, 200, await brief(user, Object.fromEntries(url.searchParams)));
          if (p === '/api/agent/followups') return send(req, res, 200, listFollowups(user.ext, url.searchParams.get('status') || 'draft'));
          if (post && (m = /^\/api\/agent\/followups\/(\d+)$/.exec(p))) return send(req, res, 200, actOnFollowup(user, m[1], await body()));
          return send(req, res, 404, { error: 'not found' });
        }
        if (p === '/api/library' && !post) return send(req, res, 200, library({ skill: url.searchParams.get('skill') || '' }));

        // ---- shared views; agents are scoped to their own extension ----
        if (p === '/api/overview') { need(staff); return send(req, res, 200, overview(range)); }
        if ((m = /^\/api\/agents\/([\w-]{1,20})$/.exec(p))) { need(staff || m[1] === user.ext); const d = agentDetail(m[1], range); return d ? send(req, res, 200, d) : send(req, res, 404, { error: 'agent not found' }); }
        if (p === '/api/calls' || p === '/api/calls.csv') {
          const qs = new URLSearchParams(url.searchParams); if (!staff) qs.set('agent', user.ext);
          if (!admin) qs.delete('starred');                       // stars are an admin-only review tool
          if (p === '/api/calls') { const d = callList(qs, range); return send(req, res, 200, admin ? d : { ...d, rows: d.rows.map(({ starred, star_note, ...r }) => r) }); }
          return send(req, res, 200, exportCsv(qs, range), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="calls-${range.from}-to-${range.to}.csv"` });
        }
        if ((m = /^\/api\/calls\/(\d+)\/recording$/.exec(p)) && !post) {
          const c = getCall(m[1]); if (!c) return send(req, res, 404, { error: 'call not found' });
          need(staff || c.agent_ext === user.ext || inLibrary(c.id));
          try { return await serveRecording(req, res, c.id, SECURITY_HEADERS); }
          catch (e) { return send(req, res, e.status || 502, { error: e.message }); }
        }
        if (p === '/api/review' && !post) {
          need(admin);
          const names = new Map(listAgents().map(a => [a.ext, a.name]));
          const rows = db.prepare(`SELECT c.id, c.agent_ext, c.direction, c.outcome, c.vm, c.number_e164, c.contact_name, c.start_ms, c.talk_sec, c.star_note, c.starred_by, c.starred_ms,
              (c.recording_url <> '' OR c.recording_id <> '' OR c.recording_file <> '') has_recording, json_extract(a.data, '$.summary') summary, a.interest_start, a.interest_end
            FROM calls c LEFT JOIN call_analysis a ON a.call_id = c.id AND a.status = 'done' WHERE c.starred = 1 ORDER BY c.starred_ms DESC LIMIT 500`).all();
          return send(req, res, 200, rows.map(r => ({ ...r, agent_name: names.get(r.agent_ext) || `Ext ${r.agent_ext}` })));
        }
        if ((m = /^\/api\/calls\/(\d+)\/star$/.exec(p)) && post) {
          need(admin);
          const c = getCall(m[1]); if (!c) return send(req, res, 404, { error: 'call not found' });
          const b = await body(), on = b.starred === undefined ? Boolean(c.starred) : Boolean(b.starred);
          const note = b.note === undefined ? (on ? c.star_note : '') : String(b.note).slice(0, 1000);
          db.prepare('UPDATE calls SET starred=?, star_note=?, starred_by=?, starred_ms=? WHERE id=?')
            .run(on ? 1 : 0, on ? note : '', on ? (c.starred ? c.starred_by : user.name || user.username) : '', on ? (c.starred ? c.starred_ms : Date.now()) : 0, c.id);
          invalidateNow(c.local_date);                                                 // show the change immediately, no cache grace
          bus.emit('call', { id: c.id, agent_ext: c.agent_ext, inserted: false });   // refresh lists for everyone viewing
          return send(req, res, 200, { starred: on, note: on ? note : '' });
        }
        if ((m = /^\/api\/calls\/(\d+)\/voicemail$/.exec(p)) && post) {
          const c = getCall(m[1]); if (!c) return send(req, res, 404, { error: 'call not found' });
          need(staff || c.agent_ext === user.ext);
          setVoicemail(c.id, Boolean((await body()).vm), 'manual');
          return send(req, res, 200, { ok: true });
        }
        if ((m = /^\/api\/calls\/(\d+)(?:\/(retry|analyze))?$/.exec(p))) {
          const c = getCall(m[1]); if (!c) return send(req, res, 404, { error: 'call not found' });
          need(staff || c.agent_ext === user.ext || (!post && inLibrary(c.id)));
          if (post && m[2] === 'retry') { retryCall(m[1]); return send(req, res, 200, { ok: true }); }
          if (post && m[2] === 'analyze') { if (!aiAvailable()) return send(req, res, 400, { error: 'AI is not configured' }); return send(req, res, 200, await analyzeCall(m[1])); }
          const d = callDetail(m[1]);
          if (d && !admin) { delete d.starred; delete d.star_note; delete d.starred_by; delete d.starred_ms; }
          if (!staff && c.agent_ext !== user.ext) { d.number_e164 = ''; d.number_raw = ''; d.contact_name = ''; d.history = []; d.contactUrl = ''; d.ghl_contact_id = ''; } // library view: no prospect contact details
          return send(req, res, 200, { ...d, analysis: getAnalysis(m[1]) });
        }
        if (p === '/api/coaching') { const a = url.searchParams.get('agent') || null; need(staff || a === user.ext); const { rows, ...s } = coachingStats({ ...range, agent: a }); return send(req, res, 200, { range, ai: aiAvailable(), ...s }); }

        // ---- managers ----
        need(staff);
        if (post && p === '/api/sync/retry-failed') return send(req, res, 200, { requeued: retryAllFailed() });
        if (post && p === '/api/coaching/analyze') { const b = await body(); return send(req, res, 200, { queued: queueAnalysis({ ...range, agent: b.agent || null, force: Boolean(b.force) }) }); }
        if (p === '/api/reports' && !post) return send(req, res, 200, listReports());
        if (p === '/api/reports' && post) {
          if (!aiAvailable()) return send(req, res, 400, { error: 'AI is not configured' });
          const b = await body();
          return send(req, res, 200, { id: createReport({ scope: b.agent ? 'agent' : 'team', agent: b.agent ? String(b.agent) : '', from: range.from, to: range.to, user: user.username }) });
        }
        if ((m = /^\/api\/reports\/(\d+)$/.exec(p))) { const r = getReport(m[1]); return r ? send(req, res, 200, r) : send(req, res, 404, { error: 'not found' }); }
        if (p === '/api/library' && post) { pinCall(user, await body()); return send(req, res, 200, { ok: true }); }
        if (del && (m = /^\/api\/library\/(\d+)$/.exec(p))) { unpinCall(m[1]); return send(req, res, 200, { ok: true }); }
        if (p === '/api/owner') return send(req, res, 200, ownerMetrics(range));
        if (p === '/api/ramp') return send(req, res, 200, ramp());
        if (p === '/api/number-health') return send(req, res, 200, numberHealth());
        if (p === '/api/compliance') return send(req, res, 200, { dnc: listDnc(), log: complianceLog(), settings: getSettings().compliance });
        if (post && p === '/api/compliance/dnc') { const b = await body(); return send(req, res, 200, { number: addDnc(b.number, b.reason, user.username) }); }
        if (p === '/api/compliance/check') return send(req, res, 200, checkCompliance(normalizePhone(url.searchParams.get('number')), {}));
        if (p === '/api/digest/preview') return send(req, res, 200, buildDigest());

        // ---- admins ----
        need(admin);
        if (del && (m = /^\/api\/compliance\/dnc\/([+\d]{4,16})$/.exec(p))) { removeDnc(m[1]); return send(req, res, 200, { ok: true }); }
        if (post && p === '/api/digest/send') return send(req, res, 200, await sendDigest());
        if (p === '/api/admin/settings' && !post) return send(req, res, 200, getSettings());
        if (p === '/api/admin/settings' && post) { const r = saveSettings(await body()); invalidate(); return send(req, res, 200, r); }
        if (p === '/api/admin/users' && !post) return send(req, res, 200, listUsers());
        if (p === '/api/admin/users' && post) { const r = saveUser(await body(), user.username); invalidate(); return send(req, res, 200, r); }
        if (del && (m = /^\/api\/admin\/users\/([a-z0-9._-]{2,40})$/.exec(p))) { need(m[1] !== user.username); deleteUser(m[1]); return send(req, res, 200, { ok: true }); }
        if (p === '/api/admin/tv') return send(req, res, 200, { url: `${config.publicUrl}/#/tv?token=${post ? rotateTvToken() : tvToken()}` });
        if (p === '/api/admin/ghl') {
          if (!ghlConfigured()) return send(req, res, 200, { configured: false, pipelines: [], users: [] });
          const [pipelines, users] = await Promise.all([listPipelines().catch(e => ({ error: e.message })), ghlUsers()]);
          return send(req, res, 200, { configured: true, pipelines, users: users.map(u => ({ id: u.id, name: u.name, email: u.email })) });
        }
        if (p === '/api/admin/status') return send(req, res, 200, { jobs: jobStats() });
        if (p === '/api/admin/agents' && !post) return send(req, res, 200, listAgents().map(a => ({ ext: a.ext, name: a.name, email: a.email, ghl_user_id: a.ghl_user_id || '', ghl_sync: a.ghl_sync !== 0, hourly_cost: a.hourly_cost || 0, outbound_cid: a.outbound_cid || '', mapped_by_env: Boolean(config.ghl.agentUserMap[a.ext]) })));
        if (post && (m = /^\/api\/admin\/agents\/([\w-]{1,20})$/.exec(p))) {
          const b = await body();
          const off = b.ghl_user_id === '__off';
          if (b.ghl_user_id !== undefined) db.prepare('UPDATE agents SET ghl_user_id=?, ghl_sync=? WHERE ext=?').run(off ? '' : String(b.ghl_user_id || '').slice(0, 60), off ? 0 : 1, m[1]);
          if (b.hourly_cost !== undefined) db.prepare('UPDATE agents SET hourly_cost=? WHERE ext=?').run(Math.max(0, Math.min(1000, Number(b.hourly_cost) || 0)), m[1]);
          invalidate();
          // Dashboard-only: anything still waiting to go to GHL for this agent is cancelled.
          if (off) db.prepare(`UPDATE calls SET ghl_status='skipped', ghl_error=? WHERE agent_ext=? AND ghl_status IN ('pending','failed')`).run(DASHBOARD_ONLY_MSG, m[1]);
          return send(req, res, 200, { ok: true });
        }
        return send(req, res, 404, { error: 'not found' });
      }
      if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url);
      send(req, res, 405, 'Method not allowed');
    } catch (e) {
      warn('http', `${req.method} ${p}:`, e.message);
      if (!res.headersSent) send(req, res, e.status || 500, { error: e.status ? e.message : 'Server error' });
    }
  });
  server.headersTimeout = 15000;
  server.requestTimeout = 30000;
  return server;
}

export function startServer() {
  const s = createServer();
  s.listen(config.port, process.env.BIND_ADDRESS || '0.0.0.0', () => log('http', `Dashboard on ${config.publicUrl} (port ${config.port})`));
  return s;
}
