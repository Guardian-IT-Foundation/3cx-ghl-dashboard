// AI follow-up drafts: after a connected call is analyzed, draft a personal SMS + email from the
// transcript. The agent reviews/edits and sends with one tap (via GHL Conversations).
import { config } from './config.js';
import { db, getCall, getAgent, agentName, ghlSyncOn } from './db.js';
import { bus } from './bus.js';
import { getSettings } from './settings.js';
import { getAnalysis, aiConfigured, llmJson } from './ai.js';
import { enqueue, onJob } from './jobs.js';
import { ghlConfigured, sendMessage, getContact } from './ghl.js';
import { prettyPhone, warn } from './util.js';

db.exec(`CREATE TABLE IF NOT EXISTS followups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, call_id INTEGER UNIQUE, agent_ext TEXT, contact_id TEXT DEFAULT '', number_e164 TEXT DEFAULT '', name TEXT DEFAULT '',
  sms TEXT DEFAULT '', email_subject TEXT DEFAULT '', email_body TEXT DEFAULT '', status TEXT DEFAULT 'draft', sent_channel TEXT DEFAULT '',
  error TEXT DEFAULT '', created_ms INTEGER, sent_ms INTEGER DEFAULT 0
); CREATE INDEX IF NOT EXISTS idx_fu ON followups(agent_ext, status);`);

const SCHEMA = { type: 'object', additionalProperties: false, required: ['sms', 'email_subject', 'email_body'], properties: {
  sms: { type: 'string', description: 'Friendly follow-up text message under 300 characters, signed with the agent first name' },
  email_subject: { type: 'string', description: 'Short, specific email subject' },
  email_body: { type: 'string', description: 'Plain-text email under 150 words: thank them, recap what THEY said in their words, confirm the next step, sign off with agent name and company' },
} };
const SKIP = new Set(['not_interested', 'do_not_call', 'unclear']);

export async function draftFor(callId) {
  const c = getCall(callId), a = getAnalysis(callId);
  if (!c || a?.status !== 'done' || c.direction !== 'outbound' || a.data?.call_type !== 'conversation' || SKIP.has(a.data?.outcome)) return;
  if (db.prepare('SELECT 1 FROM followups WHERE call_id=?').get(callId)) return;
  const agent = getAgent(c.agent_ext), me = agentName(agent), S = getSettings();
  const first = (c.contact_name || '').split(' ')[0];
  let d;
  if (aiConfigured() && a.model !== 'demo-simulator') {
    d = await llmJson({
      system: `You write short, warm, human follow-ups for a B2B sales rep at ${S.brandName}. Never invent facts, prices or promises. Use the prospect's own words. ${config.ai.companyContext || ''}`,
      user: `Rep: ${me}\nProspect: ${c.contact_name || 'unknown'}\nOutcome: ${a.data.outcome}\nNext step: ${a.data.next_step?.detail || 'none'}\nSummary: ${a.data.summary}\nBuying signals: ${(a.data.buying_signals || []).map(b => b.quote).join(' | ')}\nTranscript:\n${(c.transcription || '').slice(0, 20000)}`,
      schema: SCHEMA, model: config.ai.model, maxTokens: 800,
    });
  } else {
    const ns = a.data.next_step?.agreed ? a.data.next_step.detail : 'a quick 15-minute look at your current phone bill';
    d = { sms: `Hi${first ? ' ' + first : ''}, thanks for taking my call today! As promised, here's my direct line if anything comes up before ${ns.toLowerCase()}. — ${me.split(' ')[0]}, ${S.brandName}`,
      email_subject: `Great talking today${first ? ', ' + first : ''}`,
      email_body: `Hi${first ? ' ' + first : ''},\n\nThanks for your time today. You mentioned calls going to voicemail when no one can pick up, and the bill creeping up — both are very fixable.\n\nNext step: ${ns}.\n\nTalk soon,\n${me}\n${S.brandName}` };
  }
  db.prepare(`INSERT OR IGNORE INTO followups(call_id, agent_ext, contact_id, number_e164, name, sms, email_subject, email_body, created_ms) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(callId, c.agent_ext, c.ghl_contact_id || '', c.number_e164, c.contact_name || '', String(d.sms).slice(0, 600), String(d.email_subject).slice(0, 200), String(d.email_body).slice(0, 4000), Date.now());
  bus.emit('followup', { ext: c.agent_ext });
}
bus.on('analysis', (e) => draftFor(e.call_id).catch(err => warn('followup', `call #${e.call_id}: ${err.message}`)));

export function listFollowups(ext, status = 'draft') {
  return db.prepare(`SELECT f.*, c.start_ms, c.talk_sec FROM followups f JOIN calls c ON c.id=f.call_id WHERE f.agent_ext=? AND f.status=? ORDER BY f.id DESC LIMIT 30`).all(ext, status)
    .map(f => ({ ...f, phone: prettyPhone(f.number_e164) }));
}

export function actOnFollowup(user, id, { action, sms, email_subject, email_body }) {
  const f = db.prepare('SELECT * FROM followups WHERE id=? AND agent_ext=?').get(Number(id), user.ext);
  if (!f) throw Object.assign(new Error('Not found'), { status: 404 });
  if (f.status !== 'draft') throw Object.assign(new Error('Already handled'), { status: 409 });
  if (action === 'dismiss') { db.prepare(`UPDATE followups SET status='dismissed' WHERE id=?`).run(f.id); return { ok: true }; }
  if (!['sms', 'email', 'both'].includes(action)) throw Object.assign(new Error('Unknown action'), { status: 400 });
  db.prepare(`UPDATE followups SET sms=?, email_subject=?, email_body=?, status='sending', sent_channel=? WHERE id=?`)
    .run(String(sms ?? f.sms).slice(0, 600), String(email_subject ?? f.email_subject).slice(0, 200), String(email_body ?? f.email_body).slice(0, 4000), action, f.id);
  if (ghlConfigured() && f.contact_id && ghlSyncOn(f.agent_ext)) enqueue('followup', { id: f.id });
  else db.prepare(`UPDATE followups SET status='sent', sent_ms=?, error=? WHERE id=?`).run(Date.now(), config.demoMode ? 'Demo: not actually sent' : 'GHL not configured', f.id);
  bus.emit('followup', { ext: user.ext });
  return { ok: true };
}

onJob('followup', async ({ id }) => {
  const f = db.prepare('SELECT * FROM followups WHERE id=?').get(id);
  if (!f || f.status !== 'sending') return;
  const c = await getContact(f.contact_id);
  if (c?.dnd) { db.prepare(`UPDATE followups SET status='failed', error='Contact is Do Not Disturb' WHERE id=?`).run(id); return; }
  if ((f.sent_channel === 'sms' || f.sent_channel === 'both') && c?.phone) await sendMessage({ type: 'SMS', contactId: f.contact_id, message: f.sms });
  if ((f.sent_channel === 'email' || f.sent_channel === 'both') && c?.email) await sendMessage({ type: 'Email', contactId: f.contact_id, subject: f.email_subject, html: f.email_body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') });
  db.prepare(`UPDATE followups SET status='sent', sent_ms=? WHERE id=?`).run(Date.now(), id);
  bus.emit('followup', { ext: f.agent_ext });
});
