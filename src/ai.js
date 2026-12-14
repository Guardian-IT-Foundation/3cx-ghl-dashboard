// AI call coaching: per-call sentiment / interest / objection / skill analysis and
// agent- or team-level coaching reports. Works with Claude (Anthropic API, structured
// outputs) or any OpenAI-compatible server (OpenAI, vLLM, Ollama, LM Studio — a local
// GPU box keeps transcripts in-house). In DEMO_MODE without a key, a built-in simulator
// produces realistic sample output so the screens can be previewed.
import { config } from './config.js';
import { db, getCall, listAgents, getAgent, addColumn } from './db.js';
import { bus } from './bus.js';
import { cached } from './cache.js';
import { hasRecording } from './recordings.js';
import { getSettings } from './settings.js';
import { log, warn, sleep, todayLocal, fmtDur } from './util.js';

const A = config.ai;
export const aiConfigured = () => Boolean(A.provider === 'ollama' ? A.baseUrl : (A.apiKey || (A.provider === 'openai' && A.baseUrl)));
export const aiAvailable = () => aiConfigured() || config.demoMode;

export const SKILLS = [
  ['opening', 'Opening & permission'], ['rapport', 'Rapport'], ['discovery', 'Discovery questions'], ['listening', 'Active listening'],
  ['value', 'Value / pitch fit'], ['objections', 'Objection handling'], ['closing', 'Next step / close'], ['tone', 'Tone & pace'],
];
export const OBJECTIONS = [
  ['price', 'Price / budget'], ['timing', 'Bad timing / call back later'], ['no_need', 'No need / happy as is'], ['incumbent', 'Already have a provider'],
  ['contract', 'Locked in a contract'], ['authority', 'Not the decision maker'], ['send_info', '"Just send me info"'], ['trust', 'Trust / who are you?'], ['other', 'Other'],
];
export const OUTCOMES = [
  ['meeting_booked', 'Meeting booked'], ['interested_follow_up', 'Interested — follow up'], ['callback_requested', 'Callback requested'],
  ['send_info', 'Send info'], ['not_interested', 'Not interested'], ['do_not_call', 'Do not call'], ['unclear', 'Unclear'],
];

db.exec(`
CREATE TABLE IF NOT EXISTS call_analysis (
  call_id            INTEGER PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  agent_ext          TEXT, local_date TEXT,
  status             TEXT NOT NULL,          -- queued | done | failed | skipped
  error              TEXT DEFAULT '',
  model              TEXT DEFAULT '',
  analyzed_ms        INTEGER DEFAULT 0,
  overall            INTEGER, caller_start INTEGER, caller_end INTEGER,
  interest_start     INTEGER, interest_end INTEGER,
  outcome            TEXT, call_type TEXT, next_step INTEGER,
  agent_talk_pct     INTEGER, questions_open INTEGER, questions_closed INTEGER,
  objections         INTEGER, objections_handled REAL,
  data               TEXT
);
CREATE INDEX IF NOT EXISTS idx_ca_date ON call_analysis(local_date, agent_ext);
CREATE TABLE IF NOT EXISTS ai_reports (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  scope        TEXT NOT NULL,                -- agent | team
  agent_ext    TEXT DEFAULT '',
  date_from    TEXT, date_to TEXT,
  status       TEXT NOT NULL,                -- running | done | failed
  created_by   TEXT DEFAULT '', created_ms INTEGER, finished_ms INTEGER,
  model        TEXT DEFAULT '', stats TEXT, data TEXT, error TEXT DEFAULT ''
);
`);

// ---------------------------------------------------------------- JSON schemas (structured outputs)
addColumn('call_analysis', 'asked_meeting', 'INTEGER');   // checklist: agent asked for the meeting (null = not scored)
addColumn('call_analysis', 'meeting_set', 'INTEGER');     // checklist: meeting actually set

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const en = (values, description) => ({ type: 'string', enum: values, description });
const arr = (items, description) => ({ type: 'array', items, description });
const obj = (properties, description) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false, ...(description ? { description } : {}) });
const skillKeys = SKILLS.map(s => s[0]);
const quote = str('Short verbatim quote from the transcript (under 25 words)');

const ANALYSIS_SCHEMA = obj({
  summary: str('2-3 sentence summary of the call'),
  call_type: en(['conversation', 'voicemail', 'gatekeeper', 'wrong_number', 'no_conversation'], 'What kind of call this was'),
  outcome: en(OUTCOMES.map(o => o[0]), 'Sales outcome'),
  sentiment: obj({
    caller_start: int('Prospect sentiment in the first 20% of the call, -100 (hostile) to 100 (delighted)'),
    caller_end: int('Prospect sentiment in the last 20% of the call, -100 to 100'),
    agent: int('Agent warmth/positivity overall, -100 to 100'),
    overall: int('Overall call sentiment, -100 to 100'),
  }),
  interest: obj({
    start: int('Prospect buying interest at the start, 0-100'),
    end: int('Prospect buying interest at the end, 0-100'),
    biggest_driver_up: str('What most increased interest (or "none")'),
    biggest_driver_down: str('What most decreased interest (or "none")'),
  }),
  trajectory: arr(obj({
    at_percent: int('Position in the call, 0-100'),
    caller_interest: int('Prospect interest at this point, 0-100'),
    label: str('3-6 word label of what was happening'),
  }), '5 to 8 points tracing prospect interest across the call, first at 0 and last at 100'),
  talk_ratio_agent_percent: int('Estimated share of talking done by the agent, 0-100'),
  questions: obj({ open: int('Open-ended questions the agent asked'), closed: int('Closed yes/no questions the agent asked') }),
  buying_signals: arr(obj({ quote, meaning: str('Why this signals interest') })),
  objections: arr(obj({
    category: en(OBJECTIONS.map(o => o[0]), 'Objection category'),
    quote,
    handled: en(['yes', 'partially', 'no'], 'Did the agent handle it well?'),
    agent_response: str('What the agent said or did, briefly'),
    better_response: str('A stronger response the agent could use, written as a line they could say'),
  })),
  skills: arr(obj({
    skill: en(skillKeys, 'Skill'),
    score: int('1 (poor) to 5 (excellent); 0 if not applicable on this call'),
    evidence: str('One sentence on why'),
  }), 'One entry for each of the 8 skills'),
  key_moments: arr(obj({
    at_percent: int('Position in the call, 0-100'),
    impact: en(['positive', 'negative'], 'Effect on the prospect'),
    quote,
    why: str('Why it mattered'),
  }), '2 to 5 turning points'),
  checklist: obj({
    introduced: bool('Agent clearly introduced themselves and the company'),
    discovery: bool('Agent asked at least one question about the prospect\'s needs or current setup'),
    asked_for_meeting: bool('Agent explicitly asked for a meeting, demo or appointment'),
    meeting_set: bool('A meeting, demo or appointment was actually scheduled on this call'),
  }, 'Yes/no call checklist (only true when it clearly happened)'),
  next_step: obj({ agreed: bool('Was a concrete next step agreed (date/time, meeting, trial)?'), detail: str('The next step, or what should have been proposed') }),
  strengths: arr(str('Something the agent did well, specific to this call'), '1 to 3 items'),
  coaching: arr(obj({
    skill: en(skillKeys, 'Skill this tip improves'),
    priority: en(['high', 'medium', 'low'], 'Priority'),
    what_happened: str('What the agent did, specifically'),
    try_instead: str('What to do instead and why it raises caller interest'),
    example_line: str('Exact words the agent could say next time'),
  }), '1 to 4 actionable coaching tips, most important first'),
});

const evidence = arr(obj({ call_id: int('Call ID from the data'), quote }));
const REPORT_SCHEMA = obj({
  title: str('Report title'),
  headline: str('One-sentence takeaway'),
  executive_summary: str('4-6 sentence overview of performance, sentiment and caller interest'),
  scorecard_commentary: str('2-4 sentences interpreting the skill scores and trends'),
  strengths: arr(obj({ title: str('Strength'), detail: str('What they do well and its effect'), evidence }), '2 to 4 items'),
  opportunities: arr(obj({
    title: str('Training opportunity'),
    priority: en(['high', 'medium', 'low'], 'Priority'),
    why_it_matters: str('Effect on caller interest / conversions, using the numbers'),
    evidence,
    try_this: str('Specific behavior change'),
    example_talk_track: str('Word-for-word talk track to practice'),
    practice_drill: str('A role-play or exercise for the next coaching session'),
  }), '3 to 5 items, highest impact first'),
  objection_playbook: arr(obj({
    objection: str('Objection'),
    how_often: str('How often it came up'),
    current_handling: str('How it is handled today'),
    recommended_response: str('Recommended response, word for word'),
  }), 'Top objections seen in this period'),
  interest_builders: arr(obj({ technique: str('Technique'), why_it_works: str('Why it raises interest'), example_line: str('Example line') }), '3 to 5 techniques to raise caller interest'),
  goals: arr(obj({ metric: str('Metric'), current: str('Current value'), target: str('Target'), by_when: str('Timeframe') }), '2 to 4 measurable goals'),
  agent_notes: arr(obj({ agent: str('Agent name'), focus: str('This agent\'s top focus area and one tip') }), 'Team reports: one per agent. Agent reports: empty array'),
});

// ---------------------------------------------------------------- LLM call
// ---- Ollama (free, local): native API so we can set the context size and turn off "thinking" output.
let ollamaReady = null;
const ollamaRoot = () => A.baseUrl.replace(/\/v1$/, '');
function ensureOllamaModel(model) {
  if (ollamaReady?.model === model) return ollamaReady.p;
  const p = (async () => {
    const tags = await fetch(`${ollamaRoot()}/api/tags`, { signal: AbortSignal.timeout(15000) }).then(r => r.json()).catch(() => null);
    if (!tags) throw new Error(`Local AI server not reachable at ${A.baseUrl}`);
    const have = (tags.models || []).some(m => m.name === model || m.model === model || m.name === `${model}:latest`);
    if (have) return;
    log('ai', `Downloading local AI model ${model} (first time only, several GB, can take 5-20 minutes)…`);
    const r = await fetch(`${ollamaRoot()}/api/pull`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, stream: false }), signal: AbortSignal.timeout(3 * 3600000) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.error) throw new Error(`Model download failed: ${d.error || r.status}`);
    log('ai', `Local AI model ${model} ready`);
  })();
  ollamaReady = { model, p };
  p.catch(() => { if (ollamaReady?.p === p) ollamaReady = null; });
  return p;
}
export const prepareLocalModel = () => (A.provider === 'ollama' ? ensureOllamaModel(A.model).catch(e => warn('ai', e.message)) : null);

async function ollamaJson({ system, user, schema, model, maxTokens }) {
  await ensureOllamaModel(model);
  const post = (think) => fetch(`${ollamaRoot()}/api/chat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, stream: false, format: schema, keep_alive: '24h', ...(think === false ? { think: false } : {}),
      options: { temperature: 0.2, num_ctx: A.contextTokens, num_predict: maxTokens },
      messages: [{ role: 'system', content: `${system}\nReply only with JSON that matches the required schema.` }, { role: 'user', content: user }],
    }),
    signal: AbortSignal.timeout(A.localTimeoutMin * 60000),
  });
  let res = await post(false);
  let d = await res.json().catch(() => ({}));
  if (res.status === 400 && /think/i.test(d.error || '')) { res = await post(undefined); d = await res.json().catch(() => ({})); } // model without a thinking switch
  if (!res.ok || d.error) throw new Error(`Local AI ${res.status}: ${String(d.error || '').slice(0, 300)}`);
  return parseJson(d.message?.content);
}

export async function llmJson({ system, user, schema, model, maxTokens = 4000 }) {
  if (A.provider === 'ollama') return ollamaJson({ system, user, schema, model, maxTokens });
  if (A.provider === 'openai') {
    const res = await fetch(`${A.baseUrl || 'https://api.openai.com/v1'}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(A.apiKey ? { Authorization: `Bearer ${A.apiKey}` } : {}) },
      body: JSON.stringify({
        model, max_tokens: maxTokens, temperature: 0.2,
        response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(180000),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`AI ${res.status}: ${JSON.stringify(d.error || d).slice(0, 300)}`);
    return parseJson(d.choices?.[0]?.message?.content);
  }
  const res = await fetch(`${A.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': A.apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model, max_tokens: maxTokens, system,
      messages: [{ role: 'user', content: user }],
      output_config: { format: { type: 'json_schema', schema } },
    }),
    signal: AbortSignal.timeout(180000),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(`AI ${res.status}: ${d.error?.message || JSON.stringify(d).slice(0, 300)}`); e.status = res.status; throw e; }
  if (d.stop_reason === 'refusal') throw new Error('Model declined to analyze this transcript');
  return parseJson((d.content || []).find(b => b.type === 'text')?.text);
}
function parseJson(t) {
  if (!t) throw new Error('Empty AI response');
  try { return JSON.parse(t); } catch { const m = /\{[\s\S]*\}/.exec(t); if (m) return JSON.parse(m[0]); throw new Error('AI response was not JSON'); }
}

// ---------------------------------------------------------------- per-call analysis
const ANALYST_SYSTEM = () => `You are an expert B2B outbound sales coach reviewing recorded phone calls to find training opportunities.
Score honestly and specifically; cite what was actually said. Judge the agent, not the prospect.
"Caller interest" means the prospect's buying interest. Coaching tips must be concrete and include words the agent can say.
The transcript may lack speaker labels; infer speakers from context (the agent is the one selling). Lines may be timestamped [m:ss]; a new line often means the other person is speaking.
Phone audio can be imperfect: if a word looks mis-transcribed, judge by the obvious meaning and don't penalize the agent for transcription errors.
${A.companyContext ? `About the company and the goal of these calls: ${A.companyContext}` : ''}`;

// One timestamped line per spoken segment helps the model follow the back-and-forth (who said what).
function transcriptForAi(c) {
  let segs = []; try { segs = JSON.parse(c.transcript_segments || '[]'); } catch {}
  if (!segs.length) return c.transcription;
  const ts = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
  return segs.map(([st, , t]) => `[${ts(st)}] ${t}`).join('\n');
}

export function eligible(c) {
  return c && c.transcription && c.transcription.length >= 80 && c.talk_sec >= A.minTalkSeconds;
}

function analysisUser(c) {
  const agent = getAgent(c.agent_ext);
  return `Call metadata:
- Agent: ${agent?.name || 'Ext ' + c.agent_ext}
- Direction: ${c.direction}; talk time ${fmtDur(c.talk_sec)}; 3CX outcome ${c.outcome}
- Prospect: ${c.contact_name || 'unknown'}
${c.summary ? `- 3CX summary: ${c.summary}\n` : ''}
Transcript:
"""
${transcriptForAi(c).slice(0, 60000)}
"""`;
}

export function saveAnalysis(c, a, model) {
  const handledVals = (a.objections || []).map(o => o.handled === 'yes' ? 1 : o.handled === 'partially' ? 0.5 : 0);
  db.prepare(`INSERT INTO call_analysis(call_id, agent_ext, local_date, status, error, model, analyzed_ms, overall, caller_start, caller_end,
      interest_start, interest_end, outcome, call_type, next_step, agent_talk_pct, questions_open, questions_closed, objections, objections_handled, data)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(call_id) DO UPDATE SET status=excluded.status, error='', model=excluded.model, analyzed_ms=excluded.analyzed_ms, overall=excluded.overall,
      caller_start=excluded.caller_start, caller_end=excluded.caller_end, interest_start=excluded.interest_start, interest_end=excluded.interest_end,
      outcome=excluded.outcome, call_type=excluded.call_type, next_step=excluded.next_step, agent_talk_pct=excluded.agent_talk_pct,
      questions_open=excluded.questions_open, questions_closed=excluded.questions_closed, objections=excluded.objections,
      objections_handled=excluded.objections_handled, data=excluded.data`)
    .run(c.id, c.agent_ext, c.local_date, 'done', '', model, Date.now(), clamp(a.sentiment?.overall, -100, 100), clamp(a.sentiment?.caller_start, -100, 100),
      clamp(a.sentiment?.caller_end, -100, 100), clamp(a.interest?.start, 0, 100), clamp(a.interest?.end, 0, 100), String(a.outcome || '').toLowerCase(),
      String(a.call_type || '').toLowerCase(), a.next_step?.agreed ? 1 : 0, clamp(a.talk_ratio_agent_percent, 0, 100), a.questions?.open ?? 0,
      a.questions?.closed ?? 0, handledVals.length, handledVals.length ? handledVals.reduce((s, v) => s + v, 0) / handledVals.length : null, JSON.stringify(a));
  const ck = a.checklist;
  if (ck) db.prepare('UPDATE call_analysis SET asked_meeting=?, meeting_set=? WHERE call_id=?').run(ck.asked_for_meeting ? 1 : 0, ck.meeting_set || a.outcome === 'meeting_booked' ? 1 : 0, c.id);
}
const clamp = (v, lo, hi) => (v == null || !Number.isFinite(+v)) ? null : Math.max(lo, Math.min(hi, Math.round(+v)));

export async function analyzeCall(id) {
  let c = getCall(id);
  if (!c) throw new Error('Call not found');
  if (needsTranscript(c)) c = await transcribe(c);
  if (!eligible(c)) {
    db.prepare(`INSERT INTO call_analysis(call_id, agent_ext, local_date, status, error) VALUES(?,?,?,?,?) ON CONFLICT(call_id) DO UPDATE SET status='skipped', error=excluded.error`)
      .run(c.id, c.agent_ext, c.local_date, 'skipped', c.transcription ? `Shorter than ${A.minTalkSeconds}s of talk` : 'No transcript (turn on 3CX transcription or STT_ENABLED)');
    return getAnalysis(id);
  }
  let a, model;
  if (aiConfigured()) { model = A.model; a = await llmJson({ system: ANALYST_SYSTEM(), user: analysisUser(c), schema: ANALYSIS_SCHEMA, model }); }
  else if (config.demoMode) { model = 'demo-simulator'; a = (await import('./demo-ai.js')).fakeAnalysis(c); }
  else {
    db.prepare(`UPDATE call_analysis SET status='skipped', error=? WHERE call_id=?`).run('Transcribed. AI coaching is off (add AI_API_KEY or a local model).', c.id);
    bus.emit('analysis', { call_id: c.id, agent_ext: c.agent_ext });
    return getAnalysis(id);
  }
  saveAnalysis(c, a, model);
  bus.emit('analysis', { call_id: c.id, agent_ext: c.agent_ext });
  return getAnalysis(id);
}

export function getAnalysis(id) {
  const r = db.prepare('SELECT * FROM call_analysis WHERE call_id=?').get(Number(id));
  if (!r) return null;
  return { ...r, data: r.data ? JSON.parse(r.data) : null };
}

// Optional speech-to-text for recordings 3CX didn't transcribe (OpenAI-compatible /audio/transcriptions:
// the bundled Speaches container, any self-hosted Whisper server, or OpenAI).
let sttReady = null;
function ensureSttModel() {
  // Speaches only serves models that were downloaded first (POST /v1/models/{id}); other servers ignore this.
  if (sttReady) return sttReady;
  sttReady = (async () => {
    if (/api\.openai\.com/.test(A.stt.baseUrl)) return;
    const h = A.stt.apiKey ? { Authorization: `Bearer ${A.stt.apiKey}` } : {};
    try {
      const list = await fetch(`${A.stt.baseUrl}/models`, { headers: h, signal: AbortSignal.timeout(15000) }).then(r => r.ok ? r.json() : null);
      if (list?.data?.some(m => m.id === A.stt.model)) return;
      log('ai', `Downloading transcription model ${A.stt.model} (first time only, can take a few minutes)…`);
      const r = await fetch(`${A.stt.baseUrl}/models/${A.stt.model}`, { method: 'POST', headers: h, signal: AbortSignal.timeout(30 * 60000) });
      if (r.ok) log('ai', `Transcription model ${A.stt.model} ready`);
    } catch (e) { sttReady = null; warn('ai', `Transcription server not reachable at ${A.stt.baseUrl}: ${e.message}`); }
  })();
  return sttReady;
}

// A short vocabulary hint (company and product names) fixes the words Whisper mishears most.
// Kept brief on purpose: long prompts make Whisper invent text.
function sttHint() {
  if (A.stt.prompt) return A.stt.prompt.slice(0, 300);
  const brand = getSettings().brandName || '';
  return `Sales call${brand ? ` from ${brand}` : ''}. 3CX, VoIP, GoHighLevel.`;
}

// Whisper's known failure modes: repeating a line over and over, and inventing text after the audio ends.
function cleanSegments(d) {
  const dur = Number(d.duration) || Infinity;
  const out = [];
  for (const x of Array.isArray(d.segments) ? d.segments : []) {
    const t = String(x.text || '').trim();
    if (!t || x.start > dur + 1) continue;
    const prev = out[out.length - 1], prev2 = out[out.length - 2];
    if (prev && prev[2].toLowerCase() === t.toLowerCase() && prev2 && prev2[2].toLowerCase() === t.toLowerCase()) continue; // 3rd+ repeat
    out.push([Math.round(x.start * 10) / 10, Math.round(x.end * 10) / 10, t]);
  }
  return out;
}
const needsTranscript = (c) => A.stt.enabled && hasRecording(c) && (!c.transcription || c.transcript_model !== A.stt.model);

async function transcribe(c) {
  await ensureSttModel();
  const { recordingBlob } = await import('./recordings.js');
  const audio = await recordingBlob(c.id);
  const form = new FormData();
  form.append('file', audio.blob, audio.name);
  form.append('model', A.stt.model);
  if (A.stt.language) form.append('language', A.stt.language);
  form.append('temperature', '0');                     // most literal transcription
  const hint = sttHint(); if (hint) form.append('prompt', hint);
  const t0 = Date.now();
  const post = async (fmt) => {
    const f = new FormData(); for (const [k, v] of form.entries()) f.append(k, v);
    f.append('response_format', fmt);
    return fetch(`${A.stt.baseUrl}/audio/transcriptions`, { method: 'POST', headers: A.stt.apiKey ? { Authorization: `Bearer ${A.stt.apiKey}` } : {}, body: f, signal: AbortSignal.timeout(30 * 60000) });
  };
  let res = await post('verbose_json');                       // with timestamps, for click-to-seek
  if (res.status === 400) res = await post('json');           // some models only return plain text
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Transcription failed: ${res.status} ${JSON.stringify(d).slice(0, 200)}`);
  const segments = cleanSegments(d);
  const text = segments.length ? segments.map(x => x[2]).join(' ') : String(d.text || '').trim();
  db.prepare('UPDATE calls SET transcription=?, transcript_segments=?, transcript_model=? WHERE id=?').run(text, segments.length ? JSON.stringify(segments) : '', A.stt.model, c.id);
  log('ai', `call #${c.id}: transcribed ${fmtDur(c.talk_sec)} of audio in ${Math.round((Date.now() - t0) / 1000)}s`);
  bus.emit('transcript', { call_id: c.id, agent_ext: c.agent_ext });
  return getCall(c.id);
}

// ---------------------------------------------------------------- queue worker
let wake = null;
export const kickAnalysis = () => wake && wake();

export function queueAnalysis({ from, to, agent, ids, force = false }) {
  let rows;
  if (ids) rows = ids.map(Number);
  else {
    const p = [from, to]; let w = 'c.local_date BETWEEN ? AND ?';
    if (agent) { w += ' AND c.agent_ext=?'; p.push(agent); }
    rows = db.prepare(`SELECT c.id FROM calls c LEFT JOIN call_analysis a ON a.call_id=c.id
      WHERE ${w} AND c.talk_sec >= ? AND (length(c.transcription) >= 80 ${A.stt.enabled ? "OR c.recording_url <> '' OR c.recording_id <> '' OR c.recording_file <> ''" : ''}) ${force ? '' : "AND (a.call_id IS NULL OR a.status='failed')"}`)
      .all(...p, A.minTalkSeconds).map(r => r.id);
  }
  const ins = db.prepare(`INSERT INTO call_analysis(call_id, agent_ext, local_date, status) SELECT id, agent_ext, local_date, 'queued' FROM calls WHERE id=?
    ON CONFLICT(call_id) DO UPDATE SET status='queued', error=''`);
  for (const id of rows) ins.run(id);
  kickAnalysis();
  return rows.length;
}

function analyzedToday() {
  return db.prepare(`SELECT COUNT(*) n FROM call_analysis WHERE status='done' AND analyzed_ms >= ? AND model <> 'demo-simulator'`).get(Date.parse(todayLocal() + 'T00:00:00')).n;
}

// Always the best model: when the speech or AI model changes, recent calls are redone automatically
// in the background (last 14 days, newest first). New calls have higher IDs, so they're still processed first.
function upgradeRecentCalls() {
  const since = Date.now() - 14 * 86400000, ids = new Set();
  if (A.stt.enabled) for (const r of db.prepare(`SELECT id FROM calls WHERE start_ms > ? AND talk_sec >= ? AND (recording_id <> '' OR recording_file <> '' OR recording_url <> '')
      AND transcript_model <> ? ORDER BY id DESC LIMIT 400`).all(since, A.minTalkSeconds, A.stt.model)) ids.add(r.id);
  if (aiConfigured()) for (const r of db.prepare(`SELECT a.call_id id FROM call_analysis a JOIN calls c ON c.id=a.call_id WHERE c.start_ms > ? AND a.status='done'
      AND (a.model <> ? OR a.asked_meeting IS NULL) AND a.model <> 'demo-simulator' ORDER BY a.call_id DESC LIMIT 400`).all(since, A.model)) ids.add(r.id);
  if (!ids.size) return;
  queueAnalysis({ ids: [...ids], force: true });
  log('ai', `Upgrading ${ids.size} recent call(s) to ${A.stt.enabled ? A.stt.model : ''}${A.stt.enabled && aiConfigured() ? ' + ' : ''}${aiConfigured() ? A.model : ''} in the background`);
}

export async function startAiWorker() {
  if (A.stt.enabled) { log('ai', `Transcription on — ${A.stt.baseUrl} / ${A.stt.model}`); ensureSttModel(); }
  if (!aiAvailable() && !A.stt.enabled) { log('ai', 'AI coaching off (set AI_API_KEY to enable call sentiment & coaching).'); return; }
  prepareLocalModel();
  log('ai', aiConfigured() ? `AI coaching on — ${A.provider} / ${A.model}${A.provider === 'ollama' ? ' (free, runs on this server)' : ''}` : config.demoMode ? 'AI coaching in demo-simulator mode' : 'AI coaching off — calls will be transcribed only');
  bus.on('call', (e) => {
    if (!e.inserted || !A.autoAnalyze) return;
    const c = getCall(e.id);
    if (eligible(c) || (A.stt.enabled && hasRecording(c) && c.talk_sec >= A.minTalkSeconds)) queueAnalysis({ ids: [e.id] });
  });
  // A recording matched after the call was logged: transcribe/analyze it now.
  bus.on('recording', (e) => {
    if (!A.autoAnalyze || !A.stt.enabled) return;
    const c = getCall(e.call_id);
    if (c && !c.transcription && c.talk_sec >= A.minTalkSeconds) queueAnalysis({ ids: [c.id] });
  });
  const lane = async () => {
    for (;;) {
      const next = db.prepare(`UPDATE call_analysis SET status='running' WHERE call_id = (SELECT call_id FROM call_analysis WHERE status='queued' ORDER BY call_id DESC LIMIT 1) RETURNING call_id`).get();
      if (!next) { await new Promise(r => { wake = r; setTimeout(r, 15000); }); continue; }
      if (aiConfigured() && analyzedToday() >= A.maxPerDay) {
        db.prepare(`UPDATE call_analysis SET status='queued' WHERE call_id=?`).run(next.call_id);
        warn('ai', `Daily cap AI_MAX_CALLS_PER_DAY=${A.maxPerDay} reached; resuming tomorrow`); await sleep(15 * 60000); continue;
      }
      try { await analyzeCall(next.call_id); }
      catch (e) {
        warn('ai', `call #${next.call_id}: ${e.message}`);
        db.prepare(`UPDATE call_analysis SET status='failed', error=? WHERE call_id=?`).run(e.message.slice(0, 400), next.call_id);
        bus.emit('analysis', { call_id: next.call_id });
        if (e.status === 429 || e.status === 529) await sleep(30000);
      }
    }
  };
  db.exec(`UPDATE call_analysis SET status='queued' WHERE status='running'`); // resume after restart
  upgradeRecentCalls();
  for (let i = 0; i < Math.max(1, A.concurrency); i++) lane();
}

// ---------------------------------------------------------------- aggregation (coaching page + report input)
export function coachingStats({ from, to, agent }) {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  return cached(`co:${from}:${to}:${agent || ''}`, { lo: from, hi: to, days }, () => coachingData({ from, to, agent }));
}

function coachingData({ from, to, agent }) {
  const p = [from, to]; let w = 'a.local_date BETWEEN ? AND ?';
  if (agent) { w += ' AND a.agent_ext=?'; p.push(String(agent)); }
  const rows = db.prepare(`SELECT a.*, c.talk_sec, c.start_ms, c.number_e164, c.contact_name FROM call_analysis a JOIN calls c ON c.id=a.call_id WHERE ${w} AND a.status='done'`).all(...p);
  const eligibleCount = db.prepare(`SELECT COUNT(*) n FROM calls c WHERE c.local_date BETWEEN ? AND ? ${agent ? 'AND c.agent_ext=?' : ''} AND c.talk_sec >= ? AND (length(c.transcription) >= 80 ${A.stt.enabled ? "OR c.recording_url <> '' OR c.recording_id <> '' OR c.recording_file <> ''" : ''})`).get(...p, A.minTalkSeconds).n;
  const st = db.prepare(`SELECT status, COUNT(*) n FROM call_analysis a WHERE ${w} GROUP BY status`).all(...p);
  const status = Object.fromEntries(st.map(r => [r.status, r.n]));
  const names = new Map(listAgents().map(a => [a.ext, a.name]));
  const convs = rows.filter(r => r.call_type === 'conversation');
  const avg = (xs) => xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : null;
  const num = (xs) => xs.filter(v => v != null && Number.isFinite(v));

  const kpis = {
    analyzed: rows.length,
    conversations: convs.length,
    avgSentiment: avg(num(convs.map(r => r.overall))),
    avgCallerEnd: avg(num(convs.map(r => r.caller_end))),
    avgInterestStart: avg(num(convs.map(r => r.interest_start))),
    avgInterestEnd: avg(num(convs.map(r => r.interest_end))),
    interestLift: avg(num(convs.map(r => r.interest_end - r.interest_start))),
    nextStepRate: convs.length ? convs.filter(r => r.next_step).length / convs.length : null,
    objectionHandleRate: avg(num(convs.filter(r => r.objections).map(r => r.objections_handled))),
    agentTalkPct: avg(num(convs.map(r => r.agent_talk_pct))),
    openQuestions: avg(num(convs.map(r => r.questions_open))),
    meetings: rows.filter(r => r.outcome === 'meeting_booked').length,
  };

  // skills per agent
  const skillAgg = new Map(); // ext -> skill -> [scores]
  const objAgg = new Map(); const outcomeAgg = new Map(); const coachAgg = new Map();
  const daily = new Map();
  for (const r of rows) {
    const d = JSON.parse(r.data || '{}');
    if (!skillAgg.has(r.agent_ext)) skillAgg.set(r.agent_ext, new Map());
    for (const s of d.skills || []) {
      if (!s.score) continue;
      const m = skillAgg.get(r.agent_ext); const k = String(s.skill).toLowerCase();
      if (!m.has(k)) m.set(k, []); m.get(k).push(s.score);
    }
    for (const o of d.objections || []) {
      const k = String(o.category).toLowerCase();
      const e = objAgg.get(k) || { n: 0, handled: 0, examples: [] };
      e.n++; e.handled += o.handled === 'yes' ? 1 : o.handled === 'partially' ? 0.5 : 0;
      if (e.examples.length < 4) e.examples.push({ call_id: r.call_id, quote: o.quote, handled: o.handled, better: o.better_response });
      objAgg.set(k, e);
    }
    outcomeAgg.set(r.outcome, (outcomeAgg.get(r.outcome) || 0) + 1);
    for (const t of d.coaching || []) { const k = String(t.skill).toLowerCase(); coachAgg.set(k, (coachAgg.get(k) || 0) + (t.priority === 'high' ? 2 : 1)); }
    if (r.call_type === 'conversation') {
      const e = daily.get(r.local_date) || { s: [], a: [], b: [], n: 0 };
      e.s.push(r.overall); e.a.push(r.interest_start); e.b.push(r.interest_end); e.n++; daily.set(r.local_date, e);
    }
  }
  const skillRows = [...skillAgg.entries()].map(([ext, m]) => ({
    ext, name: names.get(ext) || `Ext ${ext}`, n: rows.filter(r => r.agent_ext === ext).length,
    scores: Object.fromEntries(SKILLS.map(([k]) => [k, m.has(k) ? avg(m.get(k)) : null])),
  })).sort((a, b) => a.name.localeCompare(b.name));
  const teamSkills = Object.fromEntries(SKILLS.map(([k]) => {
    const all = [...skillAgg.values()].flatMap(m => m.get(k) || []); return [k, all.length ? avg(all) : null];
  }));
  const objections = OBJECTIONS.map(([k, label]) => ({ key: k, label, ...(objAgg.get(k) || { n: 0, handled: 0, examples: [] }) }))
    .filter(o => o.n).map(o => ({ ...o, handleRate: o.handled / o.n })).sort((a, b) => b.n - a.n);
  const outcomes = OUTCOMES.map(([k, label]) => ({ key: k, label, n: outcomeAgg.get(k) || 0 })).filter(o => o.n);
  const focus = [...coachAgg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, w]) => ({ key: k, label: SKILLS.find(s => s[0] === k)?.[1] || k, weight: w }));
  const trend = [...daily.entries()].sort().map(([date, e]) => ({ key: date, label: date.slice(5).replace('-', '/'), sentiment: Math.round(avg(e.s)), interestStart: Math.round(avg(e.a)), interestEnd: Math.round(avg(e.b)), n: e.n }));

  // notable calls
  const rank = convs.map(r => ({ call_id: r.call_id, agent: names.get(r.agent_ext) || r.agent_ext, ext: r.agent_ext, start_ms: r.start_ms, talk_sec: r.talk_sec,
    contact: r.contact_name, number: r.number_e164, outcome: r.outcome, sentiment: r.overall, interest_start: r.interest_start, interest_end: r.interest_end,
    lift: r.interest_end - r.interest_start, summary: JSON.parse(r.data || '{}').summary || '' }));
  const best = [...rank].sort((a, b) => b.lift - a.lift || b.interest_end - a.interest_end).slice(0, 5);
  const worst = [...rank].sort((a, b) => a.lift - b.lift || a.interest_end - b.interest_end).slice(0, 5);

  return { coverage: { eligible: eligibleCount, analyzed: rows.length, queued: (status.queued || 0) + (status.running || 0), failed: status.failed || 0, skipped: status.skipped || 0 },
    kpis, skills: SKILLS.map(([key, label]) => ({ key, label })), skillRows, teamSkills, objections, outcomes, focus, trend, best, worst, rows };
}

// ---------------------------------------------------------------- coaching reports
const REPORT_SYSTEM = () => `You are a senior sales enablement coach writing a training report for a sales manager.
Base every claim on the data provided. Reference call IDs in evidence. Prioritize what will most increase prospect interest and booked next steps.
Talk tracks must be natural, concise and ready to role-play. Be direct and encouraging.
${A.companyContext ? `About the company and the goal of these calls: ${A.companyContext}` : ''}`;

function reportInput(scope, agentExt, range, stats) {
  const agent = agentExt ? getAgent(agentExt) : null;
  const pick = [...stats.rows].sort((a, b) => (a.interest_end - a.interest_start) - (b.interest_end - b.interest_start));
  const sample = [...pick.slice(0, 15), ...pick.slice(-10), ...pick.filter(r => r.objections && r.objections_handled < 1).slice(0, 15)];
  const seen = new Set(); const calls = [];
  for (const r of sample) {
    if (seen.has(r.call_id)) continue; seen.add(r.call_id);
    const d = JSON.parse(r.data || '{}');
    calls.push({ call_id: r.call_id, agent: getAgent(r.agent_ext)?.name, outcome: r.outcome, interest: `${r.interest_start}→${r.interest_end}`, sentiment: r.overall,
      agent_talk_pct: r.agent_talk_pct, summary: d.summary, skills: (d.skills || []).map(s => `${s.skill}:${s.score}`).join(' '),
      objections: (d.objections || []).map(o => ({ category: o.category, quote: o.quote, handled: o.handled })),
      moments: (d.key_moments || []).map(m => `${m.impact}: "${m.quote}" — ${m.why}`), coaching: (d.coaching || []).map(t => `${t.skill}/${t.priority}: ${t.what_happened}`) });
    if (calls.length >= 40) break;
  }
  return `Write a ${scope === 'team' ? 'TEAM' : 'individual'} coaching report${agent ? ` for ${agent.name}` : ''} covering ${range.from} to ${range.to}.

Aggregate metrics (sentiment -100..100, interest 0..100, skills 1..5):
${JSON.stringify({ kpis: stats.kpis, teamSkills: stats.teamSkills, perAgentSkills: stats.skillRows, objections: stats.objections.map(o => ({ objection: o.label, count: o.n, handleRate: o.handleRate })), outcomes: stats.outcomes, mostFrequentCoachingThemes: stats.focus }, null, 1)}

Representative analyzed calls (weakest, strongest, and unhandled objections):
${JSON.stringify(calls, null, 1).slice(0, 70000)}`;
}

export function createReport({ scope, agent, from, to, user }) {
  const r = db.prepare(`INSERT INTO ai_reports(scope, agent_ext, date_from, date_to, status, created_by, created_ms) VALUES(?,?,?,?,?,?,?)`)
    .run(scope, agent || '', from, to, 'running', user || '', Date.now());
  const id = Number(r.lastInsertRowid);
  runReport(id).catch(() => {});
  return id;
}

async function runReport(id) {
  const rep = db.prepare('SELECT * FROM ai_reports WHERE id=?').get(id);
  const range = { from: rep.date_from, to: rep.date_to };
  try {
    const stats = coachingStats({ ...range, agent: rep.agent_ext || null });
    if (stats.rows.length < 3) throw new Error(`Only ${stats.rows.length} analyzed calls in this range — analyze more calls first (at least 3).`);
    let data, model;
    if (aiConfigured()) { model = A.reportModel || A.model; data = await llmJson({ system: REPORT_SYSTEM(), user: reportInput(rep.scope, rep.agent_ext, range, stats), schema: REPORT_SCHEMA, model, maxTokens: 8000 }); }
    else { model = 'demo-simulator'; data = (await import('./demo-ai.js')).fakeReport(rep, stats); await sleep(1500); }
    const { rows, ...keep } = stats;
    db.prepare(`UPDATE ai_reports SET status='done', finished_ms=?, model=?, stats=?, data=? WHERE id=?`).run(Date.now(), model, JSON.stringify(keep), JSON.stringify(data), id);
    log('ai', `report #${id} done`);
  } catch (e) {
    db.prepare(`UPDATE ai_reports SET status='failed', finished_ms=?, error=? WHERE id=?`).run(Date.now(), e.message.slice(0, 500), id);
    warn('ai', `report #${id} failed: ${e.message}`);
  }
  bus.emit('report', { id });
}

export function listReports(limit = 50) {
  const names = new Map(listAgents().map(a => [a.ext, a.name]));
  return db.prepare(`SELECT id, scope, agent_ext, date_from, date_to, status, created_by, created_ms, finished_ms, error, json_extract(data, '$.headline') headline FROM ai_reports ORDER BY id DESC LIMIT ?`)
    .all(limit).map(r => ({ ...r, agent_name: r.agent_ext ? names.get(r.agent_ext) || `Ext ${r.agent_ext}` : 'Whole team' }));
}
export function getReport(id) {
  const r = db.prepare('SELECT * FROM ai_reports WHERE id=?').get(Number(id));
  if (!r) return null;
  return { ...r, agent_name: r.agent_ext ? getAgent(r.agent_ext)?.name : 'Whole team', stats: r.stats ? JSON.parse(r.stats) : null, data: r.data ? JSON.parse(r.data) : null };
}

