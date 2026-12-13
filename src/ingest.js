// Turns raw 3CX data (CRM journaling posts and call-log rows) into normalized call records.
import { config } from './config.js';
import { saveCall, upsertAgent } from './db.js';
import { bus } from './bus.js';
import { normalizePhone, toMillis, toSeconds, log } from './util.js';

const lc = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase().replace(/[^a-z0-9]/g, ''), v]));
const first = (o, ...keys) => { for (const k of keys) { const v = o[k]; if (v !== undefined && v !== null && String(v).trim() !== '' && String(v) !== '0') return v; } return ''; };

function allowedAgent(ext) {
  return !config.agentExtensions.length || config.agentExtensions.includes(String(ext));
}

function classify(callType, direction, talkSec) {
  const t = String(callType || '').toLowerCase();
  if (t === 'outbound') return { direction: 'outbound', outcome: 'connected', answered: true };
  if (t === 'notanswered') return { direction: 'outbound', outcome: 'no_answer', answered: false };
  if (t === 'inbound') return { direction: 'inbound', outcome: 'answered', answered: true };
  if (t === 'missed') return { direction: 'inbound', outcome: 'missed', answered: false };
  const dir = String(direction || '').toLowerCase().startsWith('in') ? 'inbound' : 'outbound';
  const answered = talkSec > 0;
  return { direction: dir, answered, outcome: dir === 'outbound' ? (answered ? 'connected' : 'no_answer') : (answered ? 'answered' : 'missed') };
}

/** Payload posted by the 3CX CRM template's ReportCall scenario (see 3cx-template/). */
export function ingestJournal(payload) {
  const p = lc(payload);
  const agentExt = String(first(p, 'agent', 'agentextension', 'extension')).trim();
  if (!agentExt) throw Object.assign(new Error('Missing agent extension'), { status: 400 });
  if (!allowedAgent(agentExt)) return { ignored: true, reason: 'agent not in AGENT_EXTENSIONS' };

  upsertAgent({ ext: agentExt, first_name: first(p, 'agentfirstname'), last_name: first(p, 'agentlastname'), email: first(p, 'agentemail') });

  const startMs = toMillis(first(p, 'callstarttimeutcmillis', 'startutcmillis', 'starttime')) || toMillis(first(p, 'datetime')) || Date.now();
  const estMs = toMillis(first(p, 'callestablishedtimeutcmillis', 'establishedutcmillis', 'answertime'));
  const endMs = toMillis(first(p, 'callendtimeutcmillis', 'endutcmillis', 'endtime'));
  let talkSec = estMs && endMs && endMs >= estMs ? Math.round((endMs - estMs) / 1000) : toSeconds(first(p, 'duration', 'talkseconds'));
  const cls = classify(first(p, 'calltype'), first(p, 'calldirection', 'direction'), talkSec);
  if (!cls.answered) talkSec = 0;
  const ringSec = estMs ? Math.max(0, Math.round((estMs - startMs) / 1000)) : (endMs ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0);
  const numberRaw = String(first(p, 'number', 'phonenumber', 'externalnumber'));
  const number = normalizePhone(numberRaw);

  const { call, inserted } = saveCall({
    dedupe_key: `j:${agentExt}:${number || numberRaw}:${Math.round(startMs / 1000)}`,
    source: 'journal',
    agent_ext: agentExt,
    call_type: first(p, 'calltype'),
    ...cls,
    number_e164: number,
    number_raw: numberRaw,
    contact_name: first(p, 'name', 'contactname'),
    queue_ext: first(p, 'queueextension', 'queue'),
    start_ms: startMs,
    answer_ms: estMs || 0,
    end_ms: endMs || 0,
    ring_sec: ringSec,
    talk_sec: talkSec,
    total_sec: endMs ? Math.round((endMs - startMs) / 1000) : ringSec + talkSec,
    recording_url: first(p, 'recordingurl'),
    transcription: first(p, 'transcription'),
    summary: first(p, 'summary'),
    ghl_contact_id: String(first(p, 'entityid')).replace(/\|.*$/, ''),
    raw: JSON.stringify(payload).slice(0, 20000),
  });
  log('journal', `${inserted ? 'new' : 'merged'} call #${call.id} ext ${agentExt} ${call.outcome} ${number || numberRaw} talk ${call.talk_sec}s`);
  bus.emit('call', { id: call.id, agent_ext: call.agent_ext, inserted });
  return { ok: true, id: call.id, inserted };
}

/**
 * A row from 3CX XAPI ReportCallLogData/Pbx.GetCallLogData (Call Reports data).
 * Field names follow the V20 call report; we read defensively because 3CX
 * doesn't publish a schema for this endpoint.
 */
export function ingestCallLogRow(row, agentExts) {
  const r = lc(row);
  const srcDn = String(first(r, 'sourcedn', 'srcdn')), dstDn = String(first(r, 'destinationdn', 'dstdn'));
  const actDn = String(first(r, 'actiondndn', 'actiondn'));
  const srcType = String(first(r, 'sourcetype', 'srcdntype')).toLowerCase();
  const dstType = String(first(r, 'destinationtype', 'dstdntype')).toLowerCase();
  const isExt = (dn, type) => agentExts.has(dn) || /extension/.test(type);

  let direction, agentExt, numberRaw;
  if (isExt(srcDn, srcType) && !isExt(dstDn, dstType)) {
    direction = 'outbound'; agentExt = srcDn; numberRaw = first(r, 'destinationcallerid', 'dstcallerid', 'destinationdn');
  } else if (!isExt(srcDn, srcType) && (isExt(dstDn, dstType) || isExt(actDn, ''))) {
    direction = 'inbound'; agentExt = isExt(dstDn, dstType) ? dstDn : actDn; numberRaw = first(r, 'sourcecallerid', 'srccallerid', 'sourcedn');
  } else return null; // internal ext-to-ext or system legs

  if (!agentExt || !allowedAgent(agentExt)) return null;
  const number = normalizePhone(numberRaw);
  if (!number) return null;

  const startMs = toMillis(first(r, 'starttime', 'segmentstarttime', 'callstarttime'));
  if (!startMs) return null;
  const talkSec = toSeconds(first(r, 'talkingduration', 'talkduration', 'duration'));
  const ringSec = toSeconds(first(r, 'ringingduration', 'ringduration'));
  const answered = String(first(r, 'answered')).toLowerCase() === 'true' || talkSec > 0;
  const cls = classify('', direction, answered ? Math.max(1, talkSec) : 0);
  const callId = String(first(r, 'callid', 'mainCallRowId'.toLowerCase(), 'segmentid'));
  // ID shared by every leg of one caller's call (ring group / queue / transfers), used to count each caller once.
  const groupId = String(first(r, 'maincallhistoryid', 'callhistoryid', 'maincallrowid', 'callid') || callId);

  if (direction === 'inbound') {
    const nm = String(first(r, 'destinationdisplayname', 'dstdisplayname')).split(' ');
    upsertAgent({ ext: agentExt, first_name: nm[0] || '', last_name: nm.slice(1).join(' ') });
  } else {
    const nm = String(first(r, 'sourcedisplayname', 'srcdisplayname')).split(' ');
    upsertAgent({ ext: agentExt, first_name: nm[0] || '', last_name: nm.slice(1).join(' ') });
  }

  const { call, inserted } = saveCall({
    dedupe_key: `x:${callId}:${agentExt}:${Math.round(startMs / 1000)}`,
    source: 'xapi',
    threecx_call_id: groupId,
    agent_ext: agentExt,
    ...cls,
    call_type: '',
    number_e164: number,
    number_raw: String(numberRaw),
    start_ms: startMs,
    ring_sec: ringSec,
    talk_sec: cls.answered ? talkSec : 0,
    total_sec: ringSec + talkSec,
    recording_url: first(r, 'recordingurl'),
    // Calls found in the 3CX call log are pushed to GHL too (the only source until the CRM template is set up).
    // A call 3CX also journals later merges into the same row, so it is never posted twice. XAPI_PUSH_TO_GHL=false turns this off.
    ghl_status: process.env.XAPI_PUSH_TO_GHL === 'false' ? 'skipped' : undefined,
    raw: JSON.stringify(row).slice(0, 20000),
  });
  if (inserted) bus.emit('call', { id: call.id, agent_ext: call.agent_ext, inserted });
  return { call, inserted };
}
