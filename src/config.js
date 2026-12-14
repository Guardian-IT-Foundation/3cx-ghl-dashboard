// Loads settings from .env (if present) and the process environment.
// Zero dependencies: a tiny .env parser lives here.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    else val = val.startsWith('#') ? '' : val.replace(/\s+#.*$/, ''); // inline comment
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv(path.join(ROOT, '.env'));

const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const bool = (k, d = false) => { const v = env(k, d ? 'true' : 'false').toLowerCase(); return v === 'true' || v === '1' || v === 'yes'; };
const int = (k, d) => { const n = parseInt(env(k, String(d)), 10); return Number.isFinite(n) ? n : d; };
const json = (k, d) => { const v = env(k); if (!v) return d; try { return JSON.parse(v); } catch { console.warn(`[config] ${k} is not valid JSON, ignoring`); return d; } };

export const config = {
  root: ROOT,
  port: int('PORT', 8080),
  publicUrl: env('PUBLIC_URL', 'http://localhost:8080').replace(/\/$/, ''),
  dataDir: path.resolve(ROOT, env('DATA_DIR', './data')),
  timezone: env('TIMEZONE', 'America/New_York'),
  demoMode: bool('DEMO_MODE'),

  // Dashboard login. DASHBOARD_USERS = "matt:<hash>,admin:<hash>" (hashes from `npm run hash-password`)
  dashboardUsers: env('DASHBOARD_USERS', ''),
  sessionSecret: env('SESSION_SECRET', ''),
  sessionHours: int('SESSION_HOURS', 24 * 14),

  // Shared secret 3CX sends with every journaling/lookup request (?key=...)
  bridgeSecret: env('BRIDGE_SECRET', ''),

  // Business rules
  conversationSeconds: int('CONVERSATION_SECONDS', 60), // talk time that counts as a real conversation
  defaultCountryCode: env('DEFAULT_COUNTRY_CODE', '1'),
  agentExtensions: env('AGENT_EXTENSIONS', '').split(',').map(s => s.trim()).filter(Boolean), // optional allow-list

  threecx: {
    fqdn: env('THREECX_FQDN', '').replace(/^https?:\/\//, '').replace(/\/$/, ''),
    baseUrl: env('THREECX_BASE_URL', '').replace(/\/$/, ''),   // testing only; normally https://THREECX_FQDN
    clientId: env('THREECX_CLIENT_ID', ''),
    clientSecret: env('THREECX_CLIENT_SECRET', ''),
    livePresence: bool('THREECX_LIVE_PRESENCE', true),
    presencePollMs: int('THREECX_PRESENCE_POLL_MS', 5000),
    xapiSync: bool('THREECX_XAPI_SYNC', true),           // reconcile from 3CX call log
    xapiSyncMinutes: int('THREECX_XAPI_SYNC_MINUTES', 5),
  },

  ghl: {
    token: env('GHL_PRIVATE_TOKEN', ''),
    locationId: env('GHL_LOCATION_ID', ''),
    apiBase: env('GHL_API_BASE', 'https://services.leadconnectorhq.com'),
    apiVersion: env('GHL_API_VERSION', '2021-07-28'),
    appUrl: env('GHL_APP_URL', 'https://app.gohighlevel.com').replace(/\/$/, ''),
    enabled: bool('GHL_SYNC_ENABLED', true),
    createContacts: bool('GHL_CREATE_CONTACTS', true),
    addNotes: bool('GHL_ADD_NOTES', true),
    addAiNotes: bool('GHL_ADD_AI_NOTES', true),        // AI review note + interest tag after analysis
    tagPrefix: env('GHL_TAG_PREFIX', '3cx'),
    assignToAgent: bool('GHL_ASSIGN_CONTACT_TO_AGENT', false),
    // {"101":"ghlUserId"} — optional; otherwise agents are matched by email automatically
    agentUserMap: json('GHL_AGENT_USER_MAP', {}),
    // Optional custom field IDs to keep updated on the contact
    fieldLastCallAt: env('GHL_FIELD_LAST_CALL_AT', ''),
    fieldLastCallAgent: env('GHL_FIELD_LAST_CALL_AGENT', ''),
    fieldLastCallOutcome: env('GHL_FIELD_LAST_CALL_OUTCOME', ''),
    fieldTotalCalls: env('GHL_FIELD_TOTAL_CALLS', ''),
    maxPerSecond: int('GHL_MAX_REQUESTS_PER_SECOND', 6),
  },

  ai: {
    provider: env('AI_PROVIDER', 'anthropic'),            // anthropic | ollama (free, local) | openai (any OpenAI-compatible server: OpenAI, vLLM, LM Studio)
    apiKey: env('AI_API_KEY', ''),
    baseUrl: env('AI_BASE_URL', '').replace(/\/$/, ''),   // e.g. http://192.168.1.50:11434/v1 for a local model
    model: env('AI_MODEL', 'claude-sonnet-5-5'),          // per-call analysis
    reportModel: env('AI_REPORT_MODEL', ''),             // coaching reports (defaults to AI_MODEL)
    autoAnalyze: bool('AI_AUTO_ANALYZE', true),
    minTalkSeconds: int('AI_MIN_TALK_SECONDS', 30),
    maxPerDay: int('AI_MAX_CALLS_PER_DAY', 500),          // spending guard
    concurrency: int('AI_CONCURRENCY', 2),
    companyContext: env('AI_COMPANY_CONTEXT', ''),        // what you sell / ideal customer / call goal
    contextTokens: int('AI_CONTEXT_TOKENS', 16384),      // local models: how much transcript fits (more = more RAM)
    localTimeoutMin: int('AI_LOCAL_TIMEOUT_MINUTES', 30), // local models on CPU are slow; allow time per call
    stt: {
      enabled: bool('STT_ENABLED', false),                // transcribe recordings when 3CX didn't
      baseUrl: env('STT_BASE_URL', 'https://api.openai.com/v1').replace(/\/$/, ''),
      apiKey: env('STT_API_KEY', ''),
      model: env('STT_MODEL', 'whisper-1'),
      language: env('STT_LANGUAGE', 'en'),                // blank = auto-detect
      prompt: env('STT_PROMPT', ''),                      // extra words Whisper should know (names, products); keep it short
    },
  },

  recordings: {
    enabled: bool('RECORDINGS_SYNC', true),              // find each call's recording in 3CX
    archive: bool('RECORDINGS_ARCHIVE', true),           // keep a copy on this server (plays even after 3CX purges it)
    keepDays: int('RECORDINGS_KEEP_DAYS', 0),            // 0 = keep forever
    minFreeGb: int('RECORDINGS_MIN_FREE_GB', 5),         // pause archiving when the disk gets this full
    syncMinutes: int('RECORDINGS_SYNC_MINUTES', 2),
  },

  backup: {
    enabled: bool('BACKUP_ENABLED', true),
    hourLocal: int('BACKUP_HOUR', 2),
    keepDays: int('BACKUP_KEEP_DAYS', 30),
  },
};

export function configWarnings() {
  const w = [];
  if (!config.threecx.fqdn || !config.threecx.clientId) w.push('THREECX_* not set — live presence and call-log sync are off.');
  if (!config.ghl.token || !config.ghl.locationId) w.push('GHL_PRIVATE_TOKEN / GHL_LOCATION_ID not set — calls are stored but not pushed to GHL.');
  return w;
}
