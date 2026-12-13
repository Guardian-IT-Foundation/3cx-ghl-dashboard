// Users, roles and sessions.
// Roles: admin (everything + settings), manager (all dashboards/coaching), agent (own data, dialer, library), tv (wallboard only).
// Passwords: scrypt. Sessions: HMAC-signed HttpOnly cookie carrying a per-user session version, so
// disabling a user or changing a password logs them out everywhere immediately.
import crypto from 'node:crypto';
import { config } from './config.js';
import { db, kv } from './db.js';

// Secrets: use the .env / Portainer value if given, otherwise generate once and keep it in the database,
// so sessions and the 3CX bridge key survive restarts with zero configuration.
function persistedSecret(envValue, key) {
  if (envValue) return envValue;
  let v = kv.get(key);
  if (!v) { v = crypto.randomBytes(32).toString('hex'); kv.set(key, v); }
  return v;
}
const secret = persistedSecret(config.sessionSecret, 'session_secret');
export const bridgeSecret = persistedSecret(config.bridgeSecret, 'bridge_secret');
export const ROLES = ['admin', 'manager', 'agent'];

db.exec(`CREATE TABLE IF NOT EXISTS users (
  username    TEXT PRIMARY KEY,
  name        TEXT DEFAULT '',
  role        TEXT NOT NULL CHECK (role IN ('admin','manager','agent')),
  ext         TEXT DEFAULT '',
  pass_hash   TEXT NOT NULL,
  start_date  TEXT DEFAULT '',
  active      INTEGER DEFAULT 1,
  session_ver INTEGER DEFAULT 1,
  created_ms  INTEGER
)`);

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
function verify(pw, stored) {
  if (!stored) { crypto.scryptSync(pw, 'x', 32); return false; } // equal timing for unknown users
  if (!stored.startsWith('scrypt$')) { const a = Buffer.from(pw), b = Buffer.from(stored); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  const [, salt, hash] = stored.split('$');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, salt, 32), Buffer.from(hash, 'hex'));
}

// Accounts from DASHBOARD_USERS (.env) are admins; they also work when the users table is empty.
function envUsers() {
  const m = new Map();
  for (const part of config.dashboardUsers.split(',')) { const i = part.indexOf(':'); if (i > 0) m.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).trim()); }
  if (config.demoMode && !m.has('demo')) m.set('demo', 'demo');
  return m;
}

export function getUser(username) {
  if (!username) return null;
  if (username === 'tv') return { username: 'tv', role: 'tv', name: 'Wallboard', ext: '', ver: tvVersion() };
  const u = db.prepare('SELECT username, name, role, ext, start_date, active, session_ver ver FROM users WHERE username=?').get(username);
  if (u) return u.active ? u : null;
  return envUsers().has(username) ? { username, name: username, role: 'admin', ext: '', ver: 1 } : null;
}

export function listUsers() {
  return db.prepare('SELECT username, name, role, ext, start_date, active, created_ms FROM users ORDER BY role, name').all();
}
const USER_RE = /^[a-z0-9._-]{2,40}$/;
export function saveUser({ username, name, role, ext, password, start_date, active, create }, actor = null) {
  username = String(username || '').trim().toLowerCase();
  if (!USER_RE.test(username) || username === 'tv') throw Object.assign(new Error('Username: 2-40 lowercase letters, numbers, . _ -'), { status: 400 });
  if (!ROLES.includes(role)) throw Object.assign(new Error('Invalid role'), { status: 400 });
  if (role === 'agent' && !/^\d{1,10}$/.test(String(ext || ''))) throw Object.assign(new Error('Agents need their 3CX extension number'), { status: 400 });
  const existing = db.prepare('SELECT * FROM users WHERE username=?').get(username);
  if (!existing && (!password || password.length < 10)) throw Object.assign(new Error('Password must be at least 10 characters'), { status: 400 });
  if (password && password.length < 10) throw Object.assign(new Error('Password must be at least 10 characters'), { status: 400 });
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(start_date || '') ? start_date : '';
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  if (existing && create) throw bad(`A user named "${username}" already exists. Use a different username, or click Edit on that user.`);
  if (existing && existing.role === 'admin' && (role !== 'admin' || active === false)) {
    if (actor && actor === username) throw bad('You can\'t remove your own admin access. Ask another admin.');
    const admins = db.prepare("SELECT COUNT(*) n FROM users WHERE role='admin' AND active=1 AND username<>?").get(username).n;
    if (!admins) throw bad('This is the only admin. Make someone else an admin first.');
  }
  if (existing) {
    const bump = password || (active === false && existing.active) ? 1 : 0;
    db.prepare(`UPDATE users SET name=?, role=?, ext=?, start_date=?, active=?, pass_hash=COALESCE(?, pass_hash), session_ver=session_ver+? WHERE username=?`)
      .run(String(name || ''), role, String(ext || ''), startDate, active === false ? 0 : 1, password ? hashPassword(password) : null, bump, username);
  } else {
    db.prepare(`INSERT INTO users(username, name, role, ext, pass_hash, start_date, created_ms) VALUES(?,?,?,?,?,?,?)`)
      .run(username, String(name || ''), role, String(ext || ''), hashPassword(password), startDate, Date.now());
  }
  return listUsers().find(u => u.username === username);
}
/** Create the admin login from ADMIN_USER / ADMIN_PASSWORD when no active admin exists (first start, or recovery). */
export function ensureInitialAdmin() {
  const user = (process.env.ADMIN_USER || 'admin').trim().toLowerCase();
  const pw = process.env.ADMIN_PASSWORD || '';
  if (db.prepare("SELECT 1 FROM users WHERE role='admin' AND active=1 LIMIT 1").get()) return null;
  if (!pw) return null;
  if (pw.length < 10) { console.warn('[auth] ADMIN_PASSWORD must be at least 10 characters — admin not created'); return null; }
  saveUser({ username: user, name: 'Administrator', role: 'admin', password: pw });
  return user;
}

export function deleteUser(username) { db.prepare('DELETE FROM users WHERE username=?').run(String(username)); }

// ---- login & sessions ----
const attempts = new Map(); // ip -> { n, until }
setInterval(() => { const now = Date.now(); for (const [k, v] of attempts) if (v.until < now && v.n < 5) attempts.delete(k); }, 600000).unref();
export function login(user, pw, ip) {
  const a = attempts.get(ip);
  if (a && a.until > Date.now()) return { error: 'Too many attempts. Try again in a few minutes.' };
  const username = String(user || '').trim().toLowerCase();
  const row = db.prepare('SELECT pass_hash, active, session_ver FROM users WHERE username=?').get(username);
  const ok = row ? (row.active && verify(String(pw || ''), row.pass_hash)) : verify(String(pw || ''), envUsers().get(username));
  if (!ok) {
    const n = (a?.n || 0) + 1;
    attempts.set(ip, { n, until: n >= 5 ? Date.now() + 5 * 60000 : 0 });
    return { error: 'Wrong username or password.' };
  }
  attempts.delete(ip);
  return { cookie: sign(username, row?.session_ver || 1) };
}

// Wallboard (TV) access: a long random token in the URL, rotated from Settings.
function tvVersion() { return kv.get('tv_token_ver', 1); }
export function tvToken() {
  let t = kv.get('tv_token');
  if (!t) { t = crypto.randomBytes(24).toString('base64url'); kv.set('tv_token', t); }
  return t;
}
export function rotateTvToken() { kv.set('tv_token', crypto.randomBytes(24).toString('base64url')); kv.set('tv_token_ver', tvVersion() + 1); return tvToken(); }
export function tvLogin(token) {
  const want = Buffer.from(tvToken()), got = Buffer.from(String(token || ''));
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? { cookie: sign('tv', tvVersion()) } : { error: 'Invalid wallboard link' };
}

function sign(user, ver) {
  const payload = Buffer.from(JSON.stringify({ u: user, v: ver, e: Date.now() + config.sessionHours * 3600000 })).toString('base64url');
  return `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

/** Returns the full user ({ username, role, ext, name }) for a valid session, else null. */
export function sessionUser(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [payload, mac] = m[1].split('.');
  if (!payload || !mac) return null;
  const want = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  if (want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!(d.e > Date.now())) return null;
    const u = getUser(d.u);
    return u && (u.ver || 1) === (d.v || 1) ? u : null;
  } catch { return null; }
}

export function cookieHeader(value, maxAgeSec) {
  const secure = config.publicUrl.startsWith('https') ? '; Secure' : '';
  return `sid=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure}`;
}

export function checkBridgeKey(url, req) {
  const k = url.searchParams.get('key') || req.headers['x-bridge-key'] || '';
  const a = Buffer.from(String(k)), b = Buffer.from(bridgeSecret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
