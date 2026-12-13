// Voicemail tagging. 3CX reports a call as answered whether a person or a voicemail system picked
// up, so the dashboard decides separately, from the best evidence available:
//   manual  - a manager or the agent corrected it on the call      (always wins)
//   agent   - the agent tapped "Left voicemail" / a human outcome
//   ai      - AI call review classified the call
//   auto    - greeting phrases in the transcript, followed by the agent leaving a message
// Calls tagged vm=1 show as "Voicemail" and no longer count as connects or conversations.
import { db, getCall, addColumn } from './db.js';
import { bus } from './bus.js';
import { log } from './util.js';

addColumn('calls', 'vm', 'INTEGER DEFAULT 0');           // 1 = we left a voicemail
addColumn('calls', 'vm_source', "TEXT DEFAULT ''");      // auto | ai | agent | manual

const RANK = { '': 0, auto: 1, ai: 2, agent: 3, manual: 4 };

export function setVoicemail(id, vm, source) {
  const c = getCall(id);
  if (!c || c.direction !== 'outbound' || !c.answered) return false;
  if ((RANK[source] || 0) < (RANK[c.vm_source] || 0)) return false;      // weaker evidence never overrides stronger
  if (c.vm === (vm ? 1 : 0) && c.vm_source === source) return false;
  db.prepare('UPDATE calls SET vm=?, vm_source=? WHERE id=?').run(vm ? 1 : 0, source, c.id);
  bus.emit('call', { id: c.id, agent_ext: c.agent_ext, inserted: false });
  return true;
}

// Phrases a voicemail greeting or carrier mailbox uses.
const GREETING = /leave (me |us )?(a|your)( brief| short)? (message|name)|after the (tone|beep)|at the (tone|beep)|record your message|(the )?voice ?mail( box)? (of|for)|voice messaging system|you('ve| have) reached|(is|are) (not|un)available|can'?t (come to|get to|take|answer) (the|your|my) (phone|call)|unable to (take|answer) (your|the) call|not able to (take|answer)|reached (the )?(voicemail|mailbox|the desk of)|please leave|when you have finished recording|press (pound|#|one|1) for more options/gi;
const NO_MESSAGE = /mail ?box is full|has not (yet )?been set up|not been set up|cannot accept (any )?(new )?messages/i;

/** 'left' (greeting + agent message), 'none' (greeting, no message), or null (no greeting found). */
export function classifyTranscript(text) {
  if (!text) return null;
  const head = text.slice(0, 700);                 // greetings come first
  if (NO_MESSAGE.test(head)) return 'none';
  let last = -1, m;
  GREETING.lastIndex = 0;
  while ((m = GREETING.exec(head))) last = m.index + m[0].length;
  if (last < 0) return null;
  const after = text.slice(last).replace(/^[^a-z]*(beep|tone)?[^a-z]*/i, '');
  const words = after.split(/\s+/).filter(w => /[a-z]/i.test(w)).length;
  return words >= 12 ? 'left' : 'none';
}

function autoDetect(id) {
  const c = getCall(id);
  if (!c?.transcription || c.direction !== 'outbound' || !c.answered || RANK[c.vm_source] > RANK.auto) return;
  const r = classifyTranscript(c.transcription);
  if (r === 'left') setVoicemail(c.id, 1, 'auto');
  else if (c.vm && c.vm_source === 'auto') setVoicemail(c.id, 0, 'auto');
}

bus.on('transcript', (e) => autoDetect(e.call_id));
bus.on('call', (e) => { if (e?.inserted) autoDetect(e.id); });   // 3CX's own transcript arrives with the call
bus.on('analysis', (e) => {
  const a = db.prepare(`SELECT call_type FROM call_analysis WHERE call_id=? AND status='done'`).get(e.call_id);
  if (!a?.call_type) return;
  if (a.call_type === 'voicemail') {
    const c = getCall(e.call_id);
    // The AI says a machine answered; only count it as "left" if the agent actually spoke a message.
    setVoicemail(e.call_id, classifyTranscript(c?.transcription) !== 'none', 'ai');
  } else if (['conversation', 'gatekeeper', 'wrong_number'].includes(a.call_type)) setVoicemail(e.call_id, 0, 'ai');
});

// Tag existing calls that already have transcripts (runs once per start, cheap).
export function backfillVoicemail() {
  const rows = db.prepare(`SELECT id FROM calls WHERE direction='outbound' AND answered=1 AND vm_source IN ('', 'auto') AND transcription <> ''`).all();
  let n = 0;
  for (const r of rows) { const before = getCall(r.id).vm; autoDetect(r.id); if (getCall(r.id).vm !== before) n++; }
  if (n) log('vm', `Tagged ${n} existing calls as voicemail from their transcripts`);
}
