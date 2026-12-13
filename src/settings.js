// App settings editable from the Settings page (stored as one JSON document). Secrets stay in .env.
import { kv } from './db.js';

export const DISPOSITIONS = ['meeting_booked', 'interested', 'callback', 'not_interested', 'no_answer', 'voicemail', 'wrong_number', 'do_not_call'];

const DEFAULTS = {
  brandName: 'Acapella Technologies',
  goals: { dials: 80, conversations: 8, meetings: 2 },
  queue: { tags: ['call list'], autoAdvanceSeconds: 5, cooldownHours: 4 },
  dial: { format: 'national', prefix: '' },          // national = 10 digits, e164 = +1…, eleven = 1…
  compliance: {
    startHour: 8, endHour: 21,                          // allowed calling window in the LEAD's local time
    maxAttemptsPerWeek: 3,
    disclosure: 'This call may be recorded for quality and training purposes.',
  },
  ghl: { pipelineId: '' },
  dispositions: {
    meeting_booked: { label: 'Meeting booked', stageId: '', status: 'open', task: true, taskDays: 0, taskTitle: 'Prep for meeting with {name}', sms: 'Hi {firstName}, thanks for your time today! Looking forward to our meeting. — {agentFirstName}, {brand}', emailSubject: '', emailBody: '' },
    interested: { label: 'Interested', stageId: '', status: 'open', task: true, taskDays: 1, taskTitle: 'Follow up with {name}', sms: '', emailSubject: '', emailBody: '' },
    callback: { label: 'Callback', stageId: '', status: 'open', task: true, taskDays: 1, taskTitle: 'Call back {name}', sms: '', emailSubject: '', emailBody: '' },
    not_interested: { label: 'Not interested', stageId: '', status: 'lost', task: false, taskDays: 0, taskTitle: '', sms: '', emailSubject: '', emailBody: '' },
    no_answer: { label: 'No answer', stageId: '', status: '', task: false, taskDays: 0, taskTitle: '', sms: 'Hi {firstName}, this is {agentFirstName} with {brand} — sorry I missed you. When is a good time to connect?', emailSubject: '', emailBody: '' },
    voicemail: { label: 'Left voicemail', stageId: '', status: '', task: false, taskDays: 0, taskTitle: '', sms: '', emailSubject: '', emailBody: '' },
    wrong_number: { label: 'Wrong number', stageId: '', status: '', task: false, taskDays: 0, taskTitle: '', sms: '', emailSubject: '', emailBody: '' },
    do_not_call: { label: 'Do not call', stageId: '', status: 'lost', task: false, taskDays: 0, taskTitle: '', sms: '', emailSubject: '', emailBody: '' },
  },
  digest: { enabled: false, hour: 7, minute: 45, teamsWebhook: '', slackWebhook: '', emailTo: '' },
  callerIds: {},                                        // optional manual map: { "201": "+16034912450" }
  numberHealth: { minDials: 40, dropRatio: 0.6 },
};

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function merge(base, over) {
  if (!isObj(base)) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = isObj(base[k]) ? merge(base[k], over[k]) : over[k];
  return out;
}

let cache = null;
export function getSettings() { return cache ||= merge(DEFAULTS, kv.get('settings', {})); }

/** Validate and save. Unknown keys are dropped; types are coerced to the defaults' types. */
export function saveSettings(input) {
  const clean = (def, val) => {
    if (isObj(def)) {
      const out = {};
      const keys = Object.keys(def).length ? Object.keys(def) : Object.keys(val || {}); // free-form maps (callerIds)
      for (const k of keys) if (val && val[k] !== undefined) out[k] = isObj(def[k]) || Object.keys(def).length ? clean(def[k] ?? '', val[k]) : String(val[k]).slice(0, 40);
      return out;
    }
    if (Array.isArray(def)) return (Array.isArray(val) ? val : String(val || '').split(',')).map(s => String(s).trim()).filter(Boolean).slice(0, 20);
    if (typeof def === 'number') { const n = Number(val); return Number.isFinite(n) ? n : def; }
    if (typeof def === 'boolean') return val === true || val === 'true';
    return String(val ?? '').slice(0, 2000);
  };
  const next = merge(DEFAULTS, clean(DEFAULTS, input));
  for (const k of ['digest']) for (const h of ['teamsWebhook', 'slackWebhook']) if (next[k][h] && !/^https:\/\//.test(next[k][h])) throw Object.assign(new Error(`${h} must be an https:// URL`), { status: 400 });
  kv.set('settings', next);
  cache = null;
  return getSettings();
}

/** Fill {placeholders} in a template. */
export function fill(tpl, vars) { return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? ''); }
