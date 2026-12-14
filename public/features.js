// Sales-floor screens: My Day, Dialer, Best calls, New hires, Caller IDs, Compliance, Settings, TV wallboard.
// Imported by app.js; helpers come back from app.js (the cycle is safe because they're only used inside functions).
import { S, $, esc, api, fmt, go, lineChart, legend, kpi, bindGo, openDrawer, statePill, skillLabel, scheduleRefresh, STATE } from './app.js';

export const DISPO_LABEL = { meeting_booked: 'Meeting booked', interested: 'Interested', callback: 'Callback', not_interested: 'Not interested', no_answer: 'No answer', voicemail: 'Left voicemail', wrong_number: 'Wrong number', do_not_call: 'Do not call' };
const DISPO_ORDER = ['meeting_booked', 'interested', 'callback', 'voicemail', 'no_answer', 'not_interested', 'wrong_number', 'do_not_call'];
const OUT_LABEL = { meeting_booked: 'Meeting booked', interested_follow_up: 'Interested', callback_requested: 'Callback', send_info: 'Send info', not_interested: 'Not interested', do_not_call: 'Do not call', unclear: 'Unclear' };

const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body || {}) });
const del = (url) => api(url, { method: 'DELETE' });
const card = (title, body, sub = '') => `<div class="card"><div class="hd"><h2>${title}</h2>${sub ? `<span class="sub">${sub}</span>` : ''}</div><div class="bd">${body}</div></div>`;
const empty = (msg) => `<div class="empty">${msg}</div>`;
const isStaff = () => ['admin', 'manager'].includes(S.me?.role);
export function toast(msg, kind = '') {
  let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.className = `toast show ${kind}`; t.textContent = msg; clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3500);
}
const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message, 'bad'); } finally { btn.disabled = false; } };
const goalBar = (label, v, goal) => {
  const p = goal ? Math.min(1, v / goal) : 0;
  return `<div class="goal"><div class="goal-row"><span>${label}</span><span class="num"><b>${fmt.n(v)}</b> / ${fmt.n(goal)}</span></div>
    <div class="goal-track"><i style="width:${p * 100}%" class="${p >= 1 ? 'done' : ''}"></i></div></div>`;
};

// ================================================================ Owner (money, pace, follow-through)
const money = (v) => v == null ? '—' : '$' + Math.round(v).toLocaleString('en-US');
const pctOr = (v) => v == null ? '—' : fmt.pct(v);
const mins = (v) => v == null ? '—' : v < 1 ? '<1 min' : v < 90 ? `${Math.round(v)} min` : v < 1440 ? `${(v / 60).toFixed(1)} h` : `${(v / 1440).toFixed(1)} days`;
async function viewOwner(main, r) {
  const d = await api(`/api/owner?from=${r.from}&to=${r.to}`), t = d.totals;
  const pace = t.meetingGoal ? t.meetings / t.meetingGoal : 0;
  const hasGhlData = t.syncedOpps || t.syncedLeads;
  const ghlNote = hasGhlData ? '' : !d.ghlConfigured ? 'Connect GHL to see pipeline, revenue, show rate and speed to lead.' : 'GHL data is syncing (first sync takes a few minutes).';
  main.innerHTML = `
    <h1>Owner view</h1><div class="sub">${esc(rangeText(r))} · sales reps only${ghlNote ? ` · <span class="warnt">${ghlNote}</span>` : ''}</div>
    <div class="section-t" style="margin-top:14px">The daily five</div>
    <div class="grid kpis">
      ${kpi('Meetings booked', `${fmt.n(t.meetings)}<span class="of"> / ${fmt.n(t.meetingGoal)}</span>`, `<div class="goal-track" style="margin:6px 0 4px;width:100%;flex-basis:100%"><i style="width:${Math.min(100, pace * 100)}%" class="${pace >= 1 ? 'done' : ''}"></i></div><span>${fmt.pct(pace)} of goal</span>`, '/calls?outcome=conversation')}
      ${kpi('Meeting rate', pctOr(t.meetingRate), '<span>of real conversations</span>')}
      ${kpi('Asked for the meeting', pctOr(t.askedRate), `<span>${t.scoredCalls ? fmt.n(t.scoredCalls) + ' conversations scored' : 'appears as calls are analyzed'}</span>`)}
      ${kpi('Connect rate', pctOr(t.connectRate), `<span>${fmt.n(t.dials)} dials</span>`)}
      ${kpi('Pipeline created', money(t.pipeline), `<span>${fmt.n(t.opps)} opportunities</span>`)}
    </div>
    <div class="section-t">Money &amp; follow-through</div>
    <div class="grid kpis">
      ${kpi('Revenue won', money(t.won), `<span>${fmt.n(t.wonDeals)} deals</span>`)}
      ${kpi('Show rate', pctOr(t.showRate), `<span>${fmt.n(t.showed)} showed · ${fmt.n(t.noShow)} no-show</span>`)}
      ${kpi('Cost per meeting', t.costSet ? money(t.costPerMeeting) : '—', t.costSet ? '<span>rep pay × time on the phones</span>' : '<span>set hourly cost in Settings → Agents</span>')}
      ${kpi('Speed to lead', mins(t.speedToLeadMin), `<span>${t.leads ? `${pctOr(t.within5)} called within 5 min` : 'no new GHL leads in range'}</span>`)}
      ${kpi('Attempts per lead', t.attemptsPerLead == null ? '—' : t.attemptsPerLead.toFixed(1), `<span>${t.leadsNotCalled ? `${fmt.n(t.leadsNotCalled)} new leads never called` : 'until first conversation'}${t.gaveUpEarly ? ` · ${fmt.n(t.gaveUpEarly)} dropped after ≤2 tries` : ''}</span>`)}
    </div>
    <div class="card"><div class="hd"><h2>By rep</h2><span class="sub">Pipeline and revenue are credited to the rep who first spoke with the contact</span></div>
    <div class="bd tablewrap"><table><thead><tr><th>Rep</th><th class="r">Meetings</th><th class="r">Meeting rate</th><th class="r">Asked %</th><th class="r">Connect %</th><th class="r">Pipeline</th><th class="r">Won</th><th class="r">Show rate</th><th class="r">Cost / mtg</th><th class="r">Speed to lead</th><th class="r">Attempts / lead</th></tr></thead>
    <tbody>${d.agents.map(a => `<tr data-go="/agent/${esc(a.ext)}" tabindex="0" role="link" style="cursor:pointer">
      <td><b>${esc(a.name)}</b></td><td class="r num">${fmt.n(a.meetings)}</td><td class="r num">${pctOr(a.meetingRate)}</td><td class="r num">${pctOr(a.askedRate)}</td>
      <td class="r num">${pctOr(a.connectRate)}</td><td class="r num">${money(a.pipeline)}</td><td class="r num">${money(a.won)}</td><td class="r num">${pctOr(a.showRate)}</td>
      <td class="r num">${a.hasCost ? money(a.costPerMeeting) : '—'}</td><td class="r num">${mins(a.speedToLeadMin)}</td><td class="r num">${a.attemptsPerLead == null ? '—' : a.attemptsPerLead.toFixed(1)}</td></tr>`).join('') || '<tr><td colspan="11" class="tiny">No sales activity in this range.</td></tr>'}</tbody></table></div></div>
    <div class="tiny" style="margin-top:8px">Meeting rate and “asked for the meeting” come from AI review of each conversation (voicemails, gatekeepers and wrong numbers excluded). Show rate uses GHL appointment status (Showed / No-show). Speed to lead counts contacts added to GHL in this range.</div>`;
  bindGo(main);
}
const rangeText = (r) => r.from === r.to ? r.from : `${r.from} → ${r.to}`;

// ================================================================ Review (admin): calls starred for follow-up
async function viewReview(main) {
  const rows = await api('/api/review');
  const OUT = { connected: 'Connected', no_answer: 'No answer', answered: 'Answered (in)', missed: 'Missed (in)' };
  main.innerHTML = `
    <h1>★ Review</h1><div class="sub">Calls starred for review, newest first. Star any call from All calls or an agent’s page; click the star here to clear it.</div>
    ${!rows.length ? `<div style="margin-top:14px">${empty('Nothing to review. Click the ☆ next to any call in All calls to add it here.')}</div>` : `
    <div class="review-list">${rows.map(c => `
      <div class="card review-item" data-id="${c.id}" tabindex="0" role="button" aria-label="Open call">
        <button class="star on" data-unstar="${c.id}" title="Done reviewing: remove star" aria-label="Remove star">★</button>
        <div class="ri-main">
          <div class="ri-hd"><b>${esc(c.contact_name || fmt.phone(c.number_e164) || 'Unknown caller')}</b>
            <span class="tiny">${esc(c.agent_name)} · ${c.direction === 'outbound' ? 'Outbound' : 'Inbound'} · ${fmt.dt(c.start_ms)} · ${c.vm ? 'Voicemail' : esc(OUT[c.outcome] || c.outcome)}${c.talk_sec ? ' · ' + fmt.dur(c.talk_sec) : ''}${c.has_recording ? ' · 🎧' : ''}</span></div>
          ${c.star_note ? `<div class="ri-note">${esc(c.star_note)}</div>` : '<div class="tiny">No note yet. Open the call to add one.</div>'}
          ${c.summary ? `<div class="ri-sum">${esc(c.summary)}</div>` : ''}
          <div class="tiny">Starred by ${esc(c.starred_by)} · ${fmt.dt(c.starred_ms)}${c.interest_end != null ? ` · Interest ${c.interest_start} → ${c.interest_end}` : ''}</div>
        </div>
      </div>`).join('')}</div>`}`;
  main.querySelectorAll('.review-item').forEach(el => {
    el.onclick = (e) => { if (!e.target.closest('[data-unstar]')) openDrawer(el.dataset.id); };
    el.onkeydown = (e) => { if (e.key === 'Enter' && !e.target.closest('[data-unstar]')) openDrawer(el.dataset.id); };
  });
  main.querySelectorAll('[data-unstar]').forEach(b => b.onclick = (e) => busy(b, async () => {
    e.stopPropagation();
    await post(`/api/calls/${b.dataset.unstar}/star`, { starred: false });
    const item = b.closest('.review-item'); item.classList.add('leaving');
    setTimeout(() => { item.remove(); if (!main.querySelector('.review-item')) scheduleRefresh(0); }, 250);
    toast('Removed from Review', 'good');
  }));
}

// ================================================================ My Day (agent home)
async function viewMe(main, r, quiet) {
  if (!S.me.ext) { main.innerHTML = empty('Your login has no 3CX extension. Ask an admin to add it in Settings → Users.'); return; }
  const [d, fu] = await Promise.all([api('/api/agent/day'), api('/api/agent/followups').catch(() => [])]);
  const t = d.today, g = d.goals;
  main.innerHTML = `
    <h1>Good ${new Date().getHours() < 12 ? 'morning' : new Date().getHours() < 17 ? 'afternoon' : 'evening'}${d.agent.first ? ', ' + esc(d.agent.first) : ''}</h1>
    <div class="sub">${d.rank ? `#${d.rank} of ${d.of} on the floor today` : 'Make your first dial to get on the board'}${d.streak ? ` · 🔥 ${d.streak}-day dial-goal streak` : ''}</div>
    <div class="grid two" style="margin:14px 0 16px">
      ${card('Today’s goals', goalBar('Dials', t.dials, g.dials) + goalBar('Conversations', t.conversations, g.conversations) + goalBar('Meetings booked', t.meetings, g.meetings) +
        `<div class="tiny" style="margin-top:8px">${fmt.n(t.connects)} connects · ${fmt.dur(t.talkSec)} talk time</div>`)}
      ${card('Your edge today', `
        ${d.bestHour ? `<div class="edge"><b>Best hour: ${hourLabel(d.bestHour.hour)}</b><span class="tiny">You connect ${fmt.pct(d.bestHour.rate)} of the time then (last 30 days)</span></div>` : ''}
        ${d.tip ? `<div class="edge"><b>Focus: ${esc(d.tip.label)}</b><span>${esc(d.tip.try_instead || '')}</span>${d.tip.example_line ? `<span class="say">Try saying: “${esc(d.tip.example_line.replace(/^["“]+|["”]+$/g, ""))}”</span>` : ''}</div>` : ''}
        ${!d.bestHour && !d.tip ? '<div class="tiny">Tips appear here once you have a few analyzed calls.</div>' : ''}
        <div style="margin-top:10px"><a class="btn" href="#/dial">Open the dialer →</a></div>`)}
    </div>
    <div class="grid two" style="margin-bottom:16px">
      ${card('Callbacks due', d.callbacks.length ? `<table><tbody>${d.callbacks.map(c => `<tr>
          <td><b>${esc(c.contact_name || c.phone)}</b><div class="tiny">${esc(c.note || '')}</div></td>
          <td class="num ${c.overdue ? 'warnt' : ''}">${fmt.time(c.callback_ms)}${c.overdue ? ' · due' : ''}</td>
          <td class="r"><button class="btn small primary" data-call="${esc(c.number_e164)}">Call</button></td></tr>`).join('')}</tbody></table>` : '<div class="tiny">No callbacks due today.</div>')}
      ${card('Calls that need an outcome', d.needsOutcome.length ? `<div class="tiny" style="margin-bottom:6px">One tap logs it in GHL (stage, task, follow-up text).</div>${d.needsOutcome.map(c => `
          <div class="needs"><div><b>${esc(c.contact_name || c.phone)}</b> <span class="tiny">${fmt.time(c.start_ms)} · ${fmt.dur(c.talk_sec)}</span></div>
          <div class="dispos small">${DISPO_ORDER.slice(0, 6).map(k => `<button class="btn small" data-dispo="${k}" data-num="${esc(c.number_e164)}">${DISPO_LABEL[k]}</button>`).join('')}</div></div>`).join('')}` : '<div class="tiny">All caught up.</div>')}
    </div>
    ${fu.length ? card('Follow-ups ready to send', fu.map(f => `
      <div class="fu" data-id="${f.id}"><div class="fu-hd"><b>${esc(f.name || fmt.phone(f.number_e164))}</b> <span class="tiny">${fmt.dt(f.start_ms)}</span></div>
        <label class="tiny">Text message</label><textarea data-k="sms" rows="2">${esc(f.sms)}</textarea>
        <label class="tiny">Email subject</label><input data-k="email_subject" value="${esc(f.email_subject)}">
        <label class="tiny">Email</label><textarea data-k="email_body" rows="4">${esc(f.email_body)}</textarea>
        <div class="row-actions"><button class="btn small primary" data-act="sms">Send text</button><button class="btn small" data-act="email">Send email</button><button class="btn small" data-act="both">Send both</button><span class="spacer"></span><button class="btn small" data-act="dismiss">Dismiss</button></div></div>`).join(''), 'AI-drafted from your calls. Edit before sending.') : ''}`;
  main.querySelectorAll('[data-call]').forEach(b => b.onclick = () => busy(b, async () => { const x = await post('/api/agent/dial', { number: b.dataset.call }); toast(`Calling ${fmt.phone(x.number)} on your 3CX phone…`); }));
  main.querySelectorAll('[data-dispo]').forEach(b => b.onclick = () => busy(b, async () => { await post('/api/agent/dispose', { number: b.dataset.num, disposition: b.dataset.dispo }); toast(`Logged: ${DISPO_LABEL[b.dataset.dispo]}`, 'good'); scheduleRefresh(100); }));
  main.querySelectorAll('.fu [data-act]').forEach(b => b.onclick = () => busy(b, async () => {
    const box = b.closest('.fu'), v = (k) => box.querySelector(`[data-k="${k}"]`).value;
    await post(`/api/agent/followups/${box.dataset.id}`, { action: b.dataset.act, sms: v('sms'), email_subject: v('email_subject'), email_body: v('email_body') });
    toast(b.dataset.act === 'dismiss' ? 'Dismissed' : 'Sending through GHL', 'good'); scheduleRefresh(100);
  }));
}
const hourLabel = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`;

// ================================================================ Dialer
let dialState = { itemId: null, brief: null, timer: null };
async function viewDial(main, r, quiet) {
  if (!S.me.ext) { main.innerHTML = empty('Your login has no 3CX extension. Ask an admin to add it in Settings → Users.'); return; }
  const q = await api('/api/agent/queue');
  const cur = q.items[0];
  const inProgress = ['dialing'].includes(cur?.status);
  if (cur && dialState.itemId !== cur.id) { dialState.itemId = cur.id; dialState.brief = await api(`/api/agent/brief?itemId=${cur.id}`).catch(() => null); }
  const b = cur ? dialState.brief : null;
  const notes = quiet ? $('#dnote')?.value || '' : '';
  main.innerHTML = `
    <h1>Dialer</h1><div class="sub">Calls go out from your 3CX extension. Outcomes post to GHL automatically.</div>
    <div class="card" style="margin:14px 0 16px"><div class="bd dial-load">
      <label class="tiny" for="dtag">Call list (GHL tag)</label>
      <input id="dtag" list="dtags" value="${esc(q.tag || q.settings.tags[0] || '')}" placeholder="e.g. call list">
      <datalist id="dtags">${q.settings.tags.map(t => `<option value="${esc(t)}">`).join('')}</datalist>
      <button class="btn primary" id="dload">${q.items.length ? 'Reload list' : 'Load list'}</button>
      <span class="tiny">${fmt.n(q.counts.pending || 0)} waiting · ${fmt.n(q.counts.done || 0)} done today${q.counts.skipped ? ` · ${fmt.n(q.counts.skipped)} skipped` : ''}</span>
    </div></div>
    ${!cur ? empty('No one in your queue. Load a GHL list above. Contacts on the do-not-call list or over the weekly attempt limit are skipped automatically.') : `
    <div class="grid dial-grid">
      <div class="card dial-now"><div class="bd">
        <div class="tiny">${inProgress ? '<span class="pill talking">Dialing…</span>' : 'Up next'}</div>
        <h2 class="dial-name">${esc(cur.name || cur.company || cur.phone)}</h2>
        <div class="sub">${esc(cur.company && cur.name ? cur.company + ' · ' : '')}${esc(cur.phone)}${b?.contact?.city ? ' · ' + esc(b.contact.city + (b.contact.state ? ', ' + b.contact.state : '')) : ''}</div>
        ${b ? `<div class="tiny" style="margin:6px 0">Their time: ${esc(b.compliance.leadTime)} · ${b.attempts ? `${b.attempts} earlier attempt${b.attempts > 1 ? 's' : ''}` : 'first call'}${b.contactUrl ? ` · <a href="${esc(b.contactUrl)}" target="_blank" rel="noopener">Open in GHL</a>` : ''}</div>` : ''}
        ${b && !b.compliance.ok ? `<div class="block-box">⛔ ${b.compliance.block.map(esc).join('<br>')}</div>` : ''}
        ${b?.compliance.warnings.length ? `<div class="warn-box">${b.compliance.warnings.map(esc).join('<br>')}</div>` : ''}
        <div class="dial-actions">
          ${inProgress ? '<button class="btn danger big" id="dhang">Hang up</button>' : `<button class="btn primary big" id="dcall" ${b && !b.compliance.ok ? 'disabled' : ''}>Call ${esc(cur.phone)}</button>`}
          <button class="btn" id="dskip">Skip</button>
        </div>
        <div class="section-t">Outcome</div>
        <div class="dispos">${DISPO_ORDER.map(k => `<button class="btn" data-dispo="${k}">${DISPO_LABEL[k]}</button>`).join('')}</div>
        <div class="dial-extra"><input id="dnote" placeholder="Note (optional)" value="${esc(notes)}"><input id="dcb" type="datetime-local" title="Callback time (for Callback)"></div>
        ${q.settings.disclosure ? `<div class="tiny" style="margin-top:10px">Say on every call: “${esc(q.settings.disclosure)}”</div>` : ''}
      </div></div>
      <div class="card"><div class="hd"><h2>Pre-call brief</h2></div><div class="bd">
        ${b ? `<div class="opener"><div class="tiny">Suggested opener</div>${esc(b.opener)}</div>
          ${b.lastDisposition ? `<div class="tiny" style="margin-top:8px">Last outcome: <b>${esc(DISPO_LABEL[b.lastDisposition.disposition] || b.lastDisposition.disposition)}</b> by ${esc(b.lastDisposition.agent || '')} · ${fmt.dt(b.lastDisposition.created_ms)}${b.lastDisposition.note ? ` — ${esc(b.lastDisposition.note)}` : ''}</div>` : ''}
          ${b.lastSummary ? `<div class="section-t">Last conversation</div><div class="box">${esc(b.lastSummary.summary)}</div>` : ''}
          ${b.objections.length ? `<div class="section-t">Objections they’ve raised</div>${b.objections.map(o => `<div class="obj"><b>${esc(o.label)}</b>${o.quote ? ` <span class="tiny">“${esc(o.quote)}”</span>` : ''}${o.response ? `<div class="say">Try: ${esc(o.response)}</div>` : ''}</div>`).join('')}` : ''}
          ${b.history.length ? `<div class="section-t">History</div><table><tbody>${b.history.slice(0, 6).map(h => `<tr><td class="num">${fmt.dt(h.start_ms)}</td><td>${esc(h.agent)}</td><td>${esc(DISPO_LABEL[h.disposition] || h.outcome)}</td><td class="r num">${h.talk_sec ? fmt.dur(h.talk_sec) : '—'}</td></tr>`).join('')}</tbody></table>` : '<div class="tiny" style="margin-top:8px">No earlier calls with this number.</div>'}` : '<div class="tiny">Loading brief…</div>'}
      </div></div>
    </div>
    ${q.items.length > 1 ? card('Coming up', `<table><tbody>${q.items.slice(1).map(i => `<tr><td><b>${esc(i.name || i.company || i.phone)}</b> <span class="tiny">${esc(i.company && i.name ? i.company : '')}</span></td><td class="num">${esc(i.phone)}</td></tr>`).join('')}</tbody></table>`) : ''}`}`;
  $('#dload').onclick = (e) => busy(e.target, async () => { const x = await post('/api/agent/queue', { tag: $('#dtag').value }); dialState.itemId = null; toast(`Loaded ${x.loaded} contacts${x.skipped.dnc || x.skipped.limit ? ` (skipped ${x.skipped.dnc} DNC, ${x.skipped.limit} over the limit)` : ''}`, 'good'); scheduleRefresh(50); });
  if (!cur) return;
  const call = $('#dcall'); if (call) call.onclick = () => busy(call, async () => { const x = await post('/api/agent/dial', { itemId: cur.id }); if (x.warnings?.length) toast(x.warnings.join(' · ')); scheduleRefresh(50); });
  const hang = $('#dhang'); if (hang) hang.onclick = () => busy(hang, () => post('/api/agent/hangup'));
  $('#dskip').onclick = (e) => busy(e.target, async () => { await post(`/api/agent/queue/${cur.id}/skip`); dialState.itemId = null; scheduleRefresh(50); });
  main.querySelectorAll('[data-dispo]').forEach(btn => btn.onclick = () => busy(btn, async () => {
    const k = btn.dataset.dispo, cb = $('#dcb').value;
    if (k === 'callback' && !cb) { toast('Pick a callback time first'); $('#dcb').focus(); return; }
    if (inProgress) await post('/api/agent/hangup').catch(() => {});
    await post('/api/agent/dispose', { itemId: cur.id, disposition: k, note: $('#dnote').value, callbackAt: k === 'callback' ? new Date(cb).toISOString() : '' });
    toast(`Logged: ${DISPO_LABEL[k]}`, 'good'); dialState.itemId = null; scheduleRefresh(50);
  }));
}

// ================================================================ Best calls
async function viewLibrary(main, r) {
  const skill = r.q.get('skill') || '';
  const items = await api(`/api/library${skill ? `?skill=${encodeURIComponent(skill)}` : ''}`);
  const skills = S.me.skills || [];
  main.innerHTML = `
    <h1>Best calls</h1><div class="sub">Calls worth learning from: pinned by managers, plus AI-picked calls where interest rose and a meeting or follow-up was agreed (last 90 days).</div>
    <div class="chips" style="margin:14px 0">${[['', 'All'], ...skills].map(([k, l]) => `<button class="fchip ${k === skill ? 'on' : ''}" data-skill="${esc(k)}">${esc(l)}</button>`).join('')}</div>
    ${!items.length ? empty(`No best calls yet${skill ? ' for this skill' : ''}. They appear once calls are transcribed and analyzed. Managers can also pin any call from its details panel (“Add to Best calls”).`) : `
    <div class="lib">${items.map(c => `
      <div class="card lib-card" data-id="${c.call_id}" tabindex="0" role="button">
        <div class="lib-hd"><b>${esc(c.agent)}</b><span class="tiny">${fmt.dt(c.start_ms)} · ${fmt.dur(c.talk_sec)}</span>${c.pinned ? '<span class="pill pin">📌 Pinned</span>' : '<span class="pill">AI pick</span>'}</div>
        <div class="lib-meta">${c.outcome ? `<span class="pill synced">${esc(OUT_LABEL[c.outcome] || c.outcome)}</span>` : ''}${c.interest ? `<span class="tiny">Interest ${esc(c.interest)}</span>` : ''}${c.hasRecording ? '<span class="tiny">🎧 Recording</span>' : ''}</div>
        ${c.note ? `<div class="lib-note">“${esc(c.note)}”</div>` : ''}
        <div class="lib-sum">${esc(c.summary)}</div>
        ${c.moment ? `<div class="lib-moment"><div class="tiny">Key moment</div>“${esc(c.moment.quote || '')}”${c.moment.why ? `<div class="tiny">${esc(c.moment.why)}</div>` : ''}</div>` : ''}
        <div class="lib-skills">${(c.topSkills.length ? c.topSkills : c.skill ? [c.skill] : []).map(s => `<span class="fchip sm">${esc(skillLabel(s))}</span>`).join('')}</div>
        ${isStaff() && c.pinned ? `<button class="linkbtn tiny" data-unpin="${c.call_id}">Unpin</button>` : ''}
      </div>`).join('')}</div>`}`;
  main.querySelectorAll('[data-skill]').forEach(b => b.onclick = () => go('/library', { skill: b.dataset.skill }));
  main.querySelectorAll('.lib-card').forEach(el => { el.onclick = (e) => { if (!e.target.closest('[data-unpin]')) openDrawer(el.dataset.id); }; el.onkeydown = (e) => { if (e.key === 'Enter') openDrawer(el.dataset.id); }; });
  main.querySelectorAll('[data-unpin]').forEach(b => b.onclick = () => busy(b, async () => { await del(`/api/library/${b.dataset.unpin}`); scheduleRefresh(50); }));
}

// ================================================================ New hires (ramp)
// Formatters are wrapped so nothing from app.js is touched while the modules are still loading.
const RAMP_METRICS = [['dials', 'Dials / week', (v) => fmt.n(v)], ['connectRate', 'Connect rate', (v) => fmt.pct(v)], ['conversations', 'Conversations / week', (v) => fmt.n(v)], ['meetings', 'Meetings / week', (v) => fmt.n(v)], ['skill', 'Avg skill score (1–5)', (v) => v == null ? '—' : v.toFixed(1)]];
async function viewRamp(main, r) {
  const d = await api('/api/ramp');
  const metric = RAMP_METRICS.find(m => m[0] === r.q.get('m')) || RAMP_METRICS[0];
  const list = [...d.agents].sort((a, b) => (d.newHires.includes(b.ext) - d.newHires.includes(a.ext)) || a.name.localeCompare(b.name));
  main.innerHTML = `
    <h1>New hires</h1><div class="sub">Weekly ramp from each agent’s start date${d.benchmark ? `, compared with ${esc(d.benchmark.name)} (top performer) at the same week` : ''}. Set start dates in Settings → Users.</div>
    <div class="seg" style="margin:14px 0">${RAMP_METRICS.map(([k, l]) => `<button data-m="${k}" class="${k === metric[0] ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${!list.length ? empty('No agents with calls yet.') : `<div class="ramp">${list.map(a => {
      const last = a.weeks[a.weeks.length - 1];
      return `<div class="card"><div class="hd"><h2>${esc(a.name)}${d.newHires.includes(a.ext) ? ' <span class="pill pin">New hire</span>' : ''}</h2><span class="sub">Started ${esc(a.start)} · week ${a.weeks.length || 1}</span></div>
        <div class="bd">${a.weeks.length ? `<div class="chart" data-ext="${esc(a.ext)}"></div><div class="tiny">This week: <b>${metric[2](last?.[metric[0]])}</b>${d.benchmark && d.benchmark.ext !== a.ext ? ` · ${esc(d.benchmark.name.split(' ')[0])} at week ${a.weeks.length}: <b>${metric[2](d.benchmark.weeks[a.weeks.length - 1]?.[metric[0]])}</b>` : ''}</div>` : '<div class="tiny">Starts this week.</div>'}</div></div>`;
    }).join('')}</div>`}`;
  main.querySelectorAll('[data-m]').forEach(b => b.onclick = () => go('/ramp', { m: b.dataset.m }));
  const k = metric[0];
  for (const a of list) {
    const el = main.querySelector(`.chart[data-ext="${CSS.escape(a.ext)}"]`); if (!el) continue;
    const showBench = d.benchmark && d.benchmark.ext !== a.ext;
    const scale = k === 'connectRate' ? 100 : 1;
    const points = a.weeks.map((w, i) => ({ label: `W${w.week}`, me: (w[k] ?? 0) * scale, bench: showBench ? (d.benchmark.weeks[i]?.[k] ?? 0) * scale : 0 }));
    const series = [{ key: 'me', label: a.name.split(' ')[0], color: 'var(--series-1)' }, ...(showBench ? [{ key: 'bench', label: d.benchmark.name.split(' ')[0] + ' (benchmark)', color: 'var(--series-4, #9aa1ab)' }] : [])];
    lineChart(el, { points, series, height: 170, max: k === 'skill' ? 5 : undefined });
    el.insertAdjacentHTML('afterbegin', legend(series));
  }
}

// ================================================================ Caller IDs
async function viewNumbers(main) {
  const rows = await api('/api/number-health');
  const pill = { flagged: '<span class="pill failed">Possible spam label</span>', watch: '<span class="pill pending">Watch</span>', healthy: '<span class="pill synced">Healthy</span>' };
  main.innerHTML = `
    <h1>Caller IDs</h1><div class="sub">Answer rate per outbound caller ID, last 14 days. A sudden drop usually means carriers started showing “Spam Likely”.</div>
    ${!rows.length ? `<div style="margin-top:14px">${empty('No outbound calls with a known caller ID yet. Caller IDs come from each 3CX user’s outbound caller ID (synced from 3CX). You can also set them per extension in Settings → Agents.')}</div>` : `
    <div class="card" style="margin-top:14px"><div class="bd tablewrap"><table>
      <thead><tr><th>Caller ID</th><th>Status</th><th>Used by</th><th class="r">Answer rate (3 days)</th><th class="r">Before</th><th class="r">Dials (3 days)</th><th>14-day answer rate</th></tr></thead>
      <tbody>${rows.map(n => `<tr>
        <td class="num"><b>${esc(n.phone)}</b></td><td>${pill[n.status]}</td><td>${esc(n.usedBy.join(', '))}</td>
        <td class="r num">${fmt.pct(n.recentRate)}</td><td class="r num">${n.baselineRate ? fmt.pct(n.baselineRate) : '—'}</td><td class="r num">${fmt.n(n.recentDials)}</td>
        <td>${spark(n.series)}</td></tr>${n.note ? `<tr class="note-row"><td colspan="7" class="tiny">${esc(n.note)}</td></tr>` : ''}`).join('')}</tbody>
    </table></div></div>
    <div class="tiny" style="margin-top:8px">Flagged numbers: register them with the free caller-ID portals (Free Caller Registry covers AT&T, T-Mobile and Verizon), and rotate in a fresh number while they recover.</div>`}`;
}
function spark(series) {
  const W = 150, H = 28, max = Math.max(0.01, ...series.map(s => s.rate || 0));
  const pts = series.map((s, i) => s.rate == null ? null : `${(i / (series.length - 1)) * W},${H - 3 - (s.rate / max) * (H - 6)}`).filter(Boolean);
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-label="14-day answer rate trend"><polyline fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" points="${pts.join(' ')}"/></svg>`;
}

// ================================================================ Compliance
async function viewCompliance(main) {
  const d = await api('/api/compliance');
  const s = d.settings, admin = S.me.role === 'admin';
  main.innerHTML = `
    <h1>Compliance</h1><div class="sub">Every dial from the dashboard is checked against these rules before it goes out.</div>
    <div class="grid kpis small" style="margin:14px 0 16px">
      ${kpi('Calling window', `${s.startHour}:00–${s.endHour}:00`, '<span>in the lead’s local time</span>')}
      ${kpi('Attempt limit', `${s.maxAttemptsPerWeek} / week`, '<span>per number</span>')}
      ${kpi('Do-not-call list', fmt.n(d.dnc.length), '<span>numbers</span>')}
      ${kpi('Blocked dials', fmt.n(d.log.length), '<span>recent</span>')}
    </div>
    ${s.disclosure ? `<div class="box" style="margin-bottom:16px"><span class="tiny">Recording disclosure shown to agents:</span> “${esc(s.disclosure)}”${admin ? ' <a href="#/settings" class="tiny">Edit</a>' : ''}</div>` : ''}
    <div class="grid two" style="margin-bottom:16px">
      ${card('Check a number', `<div class="inline-form"><input id="cnum" placeholder="(603) 555-0123"><button class="btn primary" id="ccheck">Check</button></div><div id="cres" style="margin-top:10px"></div>`)}
      ${card('Add to do-not-call', `<div class="inline-form"><input id="dnum" placeholder="Phone number"><input id="dreason" placeholder="Reason (optional)"><button class="btn primary" id="dadd">Add</button></div>
        <div class="tiny" style="margin-top:6px">Agents’ “Do not call” outcome adds numbers here automatically and tags the contact DNC in GHL.</div>`)}
    </div>
    <div class="grid two">
      ${card('Do-not-call list', d.dnc.length ? `<div class="tablewrap" style="max-height:420px"><table><tbody>${d.dnc.map(x => `<tr><td class="num"><b>${esc(fmt.phone(x.number_e164))}</b></td><td class="tiny">${esc(x.reason)}</td><td class="tiny">${esc(x.added_by)} · ${fmt.dt(x.created_ms)}</td>${admin ? `<td class="r"><button class="linkbtn tiny" data-rm="${esc(x.number_e164)}">Remove</button></td>` : ''}</tr>`).join('')}</tbody></table></div>` : '<div class="tiny">Empty.</div>')}
      ${card('Blocked dial attempts', d.log.length ? `<div class="tablewrap" style="max-height:420px"><table><tbody>${d.log.map(x => `<tr><td class="num">${fmt.dt(x.created_ms)}</td><td>Ext ${esc(x.agent_ext)}</td><td class="num">${esc(fmt.phone(x.number_e164))}</td><td class="tiny">${esc(x.reason)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="tiny">No blocked attempts.</div>')}
    </div>`;
  $('#ccheck').onclick = (e) => busy(e.target, async () => {
    const x = await api(`/api/compliance/check?number=${encodeURIComponent($('#cnum').value)}`);
    $('#cres').innerHTML = (x.ok ? '<div class="ok-box">✓ OK to call</div>' : `<div class="block-box">⛔ ${x.block.map(esc).join('<br>')}</div>`) + (x.warnings.length ? `<div class="warn-box">${x.warnings.map(esc).join('<br>')}</div>` : '') + `<div class="tiny">Their time: ${esc(x.leadTime)}</div>`;
  });
  $('#dadd').onclick = (e) => busy(e.target, async () => { const x = await post('/api/compliance/dnc', { number: $('#dnum').value, reason: $('#dreason').value }); toast(`${fmt.phone(x.number)} added to do-not-call`, 'good'); scheduleRefresh(50); });
  main.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => busy(b, async () => { if (!confirmInline(b)) return; await del(`/api/compliance/dnc/${encodeURIComponent(b.dataset.rm)}`); scheduleRefresh(50); }));
}
// Two-step confirm without browser dialogs (they block the page): first click arms, second click acts.
function confirmInline(btn) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1'; const t = btn.textContent; btn.textContent = 'Click again to confirm';
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = t; }, 4000);
  return false;
}

// ================================================================ Settings (admin)
async function viewSettings(main) {
  const [st, users, agents, ghl, tv, status] = await Promise.all([api('/api/admin/settings'), api('/api/admin/users'), api('/api/admin/agents'), api('/api/admin/ghl').catch(() => ({ configured: false, users: [], pipelines: [] })), api('/api/admin/tv').catch(() => ({})), api('/api/admin/status').catch(() => ({}))]);
  const pipelines = Array.isArray(ghl.pipelines) ? ghl.pipelines : [];
  const pipe = pipelines.find(p => p.id === st.ghl.pipelineId);
  const f = (path, label, val, type = 'text', extra = '') => `<label class="fld"><span>${label}</span><input data-path="${path}" type="${type}" value="${esc(val ?? '')}" ${extra}></label>`;
  const chk = (path, label, val) => `<label class="fld chk"><input data-path="${path}" type="checkbox" ${val ? 'checked' : ''}><span>${label}</span></label>`;
  main.innerHTML = `
    <h1>Settings</h1><div class="sub">Changes apply immediately. Secrets (API keys, passwords) stay in the stack’s environment variables.</div>
    <div class="settings">
      ${card('General & daily goals', `<div class="fgrid">
        ${f('brandName', 'Company name', st.brandName)}
        ${f('goals.dials', 'Dials per agent per day', st.goals.dials, 'number', 'min="0"')}
        ${f('goals.conversations', 'Conversations per day', st.goals.conversations, 'number', 'min="0"')}
        ${f('goals.meetings', 'Meetings per day', st.goals.meetings, 'number', 'min="0"')}</div>`)}
      ${card('Dialer', `<div class="fgrid">
        ${f('queue.tags', 'GHL tags agents can load (comma-separated)', st.queue.tags.join(', '))}
        ${f('queue.cooldownHours', 'Warn if called within (hours)', st.queue.cooldownHours, 'number', 'min="0"')}
        <label class="fld"><span>Number format sent to 3CX</span><select data-path="dial.format">${[['national', '10 digits (6035550123)'], ['eleven', '11 digits (16035550123)'], ['e164', '+1 format (+16035550123)']].map(([v, l]) => `<option value="${v}" ${st.dial.format === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        ${f('dial.prefix', 'Dial prefix (e.g. 9), if your 3CX needs one', st.dial.prefix)}</div>`)}
      ${card('Compliance', `<div class="fgrid">
        ${f('compliance.startHour', 'Earliest call (lead’s local hour, 0–23)', st.compliance.startHour, 'number', 'min="0" max="23"')}
        ${f('compliance.endHour', 'Latest call (hour, calls must start before)', st.compliance.endHour, 'number', 'min="1" max="24"')}
        ${f('compliance.maxAttemptsPerWeek', 'Max attempts per number per week (0 = off)', st.compliance.maxAttemptsPerWeek, 'number', 'min="0"')}
        ${f('compliance.disclosure', 'Recording disclosure agents see', st.compliance.disclosure)}</div>`)}
      ${card('Morning digest', `<div class="fgrid">
        ${chk('digest.enabled', 'Send a summary of yesterday every weekday morning', st.digest.enabled)}
        ${f('digest.hour', 'Hour (0–23)', st.digest.hour, 'number', 'min="0" max="23"')}
        ${f('digest.minute', 'Minute', st.digest.minute, 'number', 'min="0" max="59"')}
        ${f('digest.teamsWebhook', 'Microsoft Teams webhook URL', st.digest.teamsWebhook)}
        ${f('digest.slackWebhook', 'Slack webhook URL', st.digest.slackWebhook)}
        ${f('digest.emailTo', 'Email to (needs SMTP settings in the stack)', st.digest.emailTo)}</div>
        <div class="row-actions"><button class="btn small" id="dprev">Preview</button><button class="btn small" id="dsend">Send now</button></div><pre id="dout" class="box" hidden></pre>`)}
      ${card('Outcomes → GoHighLevel', `${!ghl.configured ? '<div class="warn-box">Connect GHL (token + location ID in the stack) to pick pipeline stages.</div>' : ''}
        <label class="fld"><span>Pipeline for opportunities</span><select data-path="ghl.pipelineId"><option value="">None (don’t create opportunities)</option>${pipelines.map(p => `<option value="${esc(p.id)}" ${p.id === st.ghl.pipelineId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <div class="tablewrap"><table class="dispo-tbl"><thead><tr><th>Outcome</th><th>Move to stage</th><th>Status</th><th>Create task</th><th>Auto text message (blank = none)</th></tr></thead><tbody>
        ${Object.entries(st.dispositions).map(([k, c]) => `<tr>
          <td><input data-path="dispositions.${k}.label" value="${esc(c.label)}" aria-label="Label"></td>
          <td><select data-path="dispositions.${k}.stageId" aria-label="Stage"><option value="">—</option>${(pipe?.stages || []).map(s => `<option value="${esc(s.id)}" ${s.id === c.stageId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></td>
          <td><select data-path="dispositions.${k}.status" aria-label="Status">${['', 'open', 'won', 'lost', 'abandoned'].map(v => `<option value="${v}" ${v === c.status ? 'selected' : ''}>${v || '—'}</option>`).join('')}</select></td>
          <td><input type="checkbox" data-path="dispositions.${k}.task" ${c.task ? 'checked' : ''} aria-label="Create task"></td>
          <td><input data-path="dispositions.${k}.sms" value="${esc(c.sms)}" placeholder="Hi {firstName}, …" aria-label="Text message"></td></tr>`).join('')}
        </tbody></table></div><div class="tiny">Placeholders: {firstName} {name} {company} {agentFirstName} {brand} {callbackTime}</div>`)}
      <div class="save-bar"><button class="btn primary" id="ssave">Save settings</button><span class="tiny" id="smsg"></span></div>

      ${card('Agents: 3CX extension → GHL user', `<div class="tiny" style="margin-bottom:8px">Each call’s notes, tasks and opportunities are assigned to this GHL user. “Automatic” matches by email, then by name. Choose “Don’t send to GHL” for people without a GHL login (support techs): their calls still count on the dashboard but never create or touch GHL contacts, and they’re left out of the Owner page. Hourly cost (pay + overhead) powers “cost per meeting”.</div>
        <div class="tablewrap"><table><thead><tr><th>Ext</th><th>Agent</th><th>GHL user</th><th>Outbound caller ID</th><th>Hourly cost ($)</th></tr></thead><tbody>
        ${agents.map(a => `<tr><td class="num">${esc(a.ext)}</td><td>${esc(a.name)}<div class="tiny">${esc(a.email || '')}</div></td>
          <td>${a.mapped_by_env ? '<span class="tiny">Set in GHL_AGENT_USER_MAP</span>' : `<select data-agent="${esc(a.ext)}"><option value="">Automatic</option><option value="__off" ${a.ghl_sync ? '' : 'selected'}>Don’t send to GHL (dashboard only)</option>${ghl.users.map(u => `<option value="${esc(u.id)}" ${u.id === a.ghl_user_id ? 'selected' : ''}>${esc(u.name)}${u.email ? ' · ' + esc(u.email) : ''}</option>`).join('')}</select>`}</td>
          <td><input data-cid="${esc(a.ext)}" value="${esc(st.callerIds[a.ext] || '')}" placeholder="${esc(a.outbound_cid ? fmt.phone(a.outbound_cid) + ' (from 3CX)' : 'From 3CX')}"></td>
          <td><input data-cost="${esc(a.ext)}" type="number" min="0" step="0.5" value="${a.hourly_cost || ''}" placeholder="e.g. 22" style="width:90px" aria-label="Hourly cost"></td></tr>`).join('') || '<tr><td colspan="5" class="tiny">No agents yet. They appear after the first 3CX roster sync.</td></tr>'}
        </tbody></table></div><div class="row-actions"><button class="btn small primary" id="asave">Save agents</button></div>`)}

      ${card('Users & logins', `<div class="tablewrap"><table><thead><tr><th>Username</th><th>Name</th><th>Role</th><th>Ext</th><th>Start date</th><th>Active</th><th></th></tr></thead><tbody>
        ${users.map(u => `<tr><td><b>${esc(u.username)}</b></td><td>${esc(u.name)}</td><td>${esc(u.role)}</td><td class="num">${esc(u.ext || '—')}</td><td class="num">${esc(u.start_date || '—')}</td><td>${u.active ? '✓' : '—'}</td>
          <td class="r"><button class="linkbtn tiny" data-edit="${esc(u.username)}">Edit</button>${u.username !== S.me.user ? ` <button class="linkbtn tiny" data-udel="${esc(u.username)}">Delete</button>` : ''}</td></tr>`).join('')}
        </tbody></table></div>
        <div class="section-t" id="uform-t">Add a user</div>
        <div class="fgrid" id="uform">
          <label class="fld"><span>Username</span><input data-u="username" name="new-user-name" autocomplete="off" data-lpignore="true" data-1p-ignore></label>
          <label class="fld"><span>Full name</span><input data-u="name"></label>
          <label class="fld"><span>Role</span><select data-u="role"><option value="agent">Agent (own calls only)</option><option value="manager">Manager (all calls)</option><option value="admin">Admin (plus settings)</option></select></label>
          <label class="fld"><span>3CX extension</span><input data-u="ext"></label>
          <label class="fld"><span>Start date (new-hire ramp)</span><input data-u="start_date" type="date"></label>
          <label class="fld"><span>Password (10+ characters; blank = keep)</span><input data-u="password" type="password" autocomplete="new-password"></label>
          <label class="fld chk"><input data-u="active" type="checkbox" checked><span>Active</span></label>
        </div><div class="row-actions"><button class="btn small primary" id="usave">Save user</button><button class="btn small" id="uclear">Clear</button></div>`)}

      ${card('Office TV wallboard', `<div class="tiny">Open this link on the TV’s browser. It shows today’s numbers and live status only, no prospect names or numbers, and stays signed in.</div>
        <div class="inline-form" style="margin-top:8px"><input id="tvurl" readonly value="${esc(tv.url || '')}"><button class="btn small" id="tvcopy">Copy</button><button class="btn small" id="tvrot">New link</button></div>
        <div class="tiny" style="margin-top:4px">“New link” signs out any TV using the old one.</div>`)}
      ${status.jobs ? card('System', `<div class="tiny">GHL background jobs, last 7 days: ${Object.keys(status.jobs).length ? Object.entries(status.jobs).map(([k, v]) => `${esc(v)} ${esc(k)}`).join(' · ') : 'none yet'}</div>`) : ''}
    </div>`;

  // ---- settings form
  const setPath = (o, path, v) => { const ks = path.split('.'); let x = o; for (const k of ks.slice(0, -1)) x = (x[k] ||= {}); x[ks.at(-1)] = v; };
  $('#ssave').onclick = (e) => busy(e.target, async () => {
    const out = structuredClone(st);
    main.querySelectorAll('[data-path]').forEach(el => setPath(out, el.dataset.path, el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value));
    out.queue.tags = String(out.queue.tags).split(',').map(s => s.trim()).filter(Boolean);
    await post('/api/admin/settings', out);
    $('#smsg').textContent = 'Saved ✓'; toast('Settings saved', 'good');
  });
  main.querySelector('[data-path="ghl.pipelineId"]').onchange = () => toast('Save, then reopen Settings to pick stages for this pipeline');
  $('#dprev').onclick = (e) => busy(e.target, async () => { const d = await api('/api/digest/preview'); const o = $('#dout'); o.hidden = false; o.textContent = d.text || JSON.stringify(d, null, 2); });
  $('#dsend').onclick = (e) => busy(e.target, async () => { const d = await post('/api/digest/send'); toast(d.sent ? `Digest sent (${[].concat(d.sent).join(', ')})` : 'Sent', 'good'); });

  // ---- agents
  $('#asave').onclick = (e) => busy(e.target, async () => {
    for (const a of agents) {
      const sel = main.querySelector(`[data-agent="${CSS.escape(a.ext)}"]`), cost = main.querySelector(`[data-cost="${CSS.escape(a.ext)}"]`);
      await post(`/api/admin/agents/${encodeURIComponent(a.ext)}`, { ...(sel ? { ghl_user_id: sel.value } : {}), hourly_cost: cost ? cost.value : 0 });
    }
    const callerIds = {}; main.querySelectorAll('[data-cid]').forEach(i => { if (i.value.trim()) callerIds[i.dataset.cid] = i.value.trim(); });
    await post('/api/admin/settings', { ...st, callerIds });
    toast('Agents saved', 'good');
  });

  // ---- users
  const uf = (k) => main.querySelector(`[data-u="${k}"]`);
  const fillUser = (u) => { for (const k of ['username', 'name', 'role', 'ext', 'start_date']) uf(k).value = u?.[k] || (k === 'role' ? 'agent' : ''); uf('password').value = ''; uf('active').checked = u ? Boolean(u.active) : true; uf('username').readOnly = Boolean(u); $('#uform-t').textContent = u ? `Edit ${u.username}` : 'Add a user'; };
  main.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => { fillUser(users.find(u => u.username === b.dataset.edit)); uf('name').focus(); });
  $('#uclear').onclick = () => fillUser(null);
  $('#usave').onclick = (e) => busy(e.target, async () => {
    const u = { username: uf('username').value.trim().toLowerCase(), name: uf('name').value, role: uf('role').value, ext: uf('ext').value.trim(), start_date: uf('start_date').value, active: uf('active').checked, create: !uf('username').readOnly };
    if (uf('password').value) u.password = uf('password').value;
    await post('/api/admin/users', u); toast(`Saved ${u.username}`, 'good'); scheduleRefresh(50);
  });
  main.querySelectorAll('[data-udel]').forEach(b => b.onclick = () => busy(b, async () => { if (!confirmInline(b)) return; await del(`/api/admin/users/${encodeURIComponent(b.dataset.udel)}`); scheduleRefresh(50); }));

  // ---- TV
  $('#tvcopy').onclick = async () => { try { await navigator.clipboard.writeText($('#tvurl').value); toast('Copied', 'good'); } catch { $('#tvurl').select(); } };
  $('#tvrot').onclick = (e) => busy(e.target, async () => { if (!confirmInline(e.target)) return; const x = await post('/api/admin/tv'); $('#tvurl').value = x.url; toast('New TV link created', 'good'); });
}

// ================================================================ TV wallboard
async function viewTv(main) {
  const d = await api('/api/wallboard');
  const pct = (v, g) => g ? Math.min(100, (v / g) * 100) : 0;
  main.innerHTML = `
    <div class="tv-head"><h1>${esc(d.brand)}</h1><span class="tv-clock" id="tvclock"></span></div>
    <div class="tv-totals">${[['Dials', d.totals.dials, d.goals.dials], ['Conversations', d.totals.conversations, d.goals.conversations], ['Meetings booked', d.totals.meetings, d.goals.meetings]].map(([l, v, g]) => `
      <div class="tv-total"><div class="tv-l">${l}</div><div class="tv-v num">${fmt.n(v)}<span> / ${fmt.n(g)}</span></div><div class="goal-track"><i style="width:${pct(v, g)}%" class="${v >= g ? 'done' : ''}"></i></div></div>`).join('')}</div>
    <div class="tv-grid">${d.agents.map((a, i) => `
      <div class="tv-agent st-${esc(a.state)}"><div class="tv-rank">${i + 1}</div><div class="tv-name">${esc(a.name)}</div>${statePill({ state: a.state, since: a.since })}
        <div class="tv-stats"><span><b class="num">${fmt.n(a.dials)}</b> dials</span><span><b class="num">${fmt.n(a.conversations)}</b> conv.</span><span><b class="num">${fmt.n(a.meetings)}</b> mtgs</span></div></div>`).join('') || '<div class="empty">Waiting for the first dial of the day…</div>'}</div>
    ${d.recent.length ? `<div class="tv-ticker">🎉 ${d.recent.map(x => `${esc(x.agent)} booked a meeting at ${fmt.time(x.at)}`).join('  ·  ')}</div>` : ''}`;
  const tick = () => { const c = $('#tvclock'); if (c) c.textContent = new Date().toLocaleTimeString('en-US', { timeZone: S.me?.timezone, hour: 'numeric', minute: '2-digit' }); };
  tick(); clearInterval(viewTv._t); viewTv._t = setInterval(() => { if (location.hash.startsWith('#/tv')) { tick(); } else clearInterval(viewTv._t); }, 15000);
  clearInterval(viewTv._r); viewTv._r = setInterval(() => { if (location.hash.startsWith('#/tv')) scheduleRefresh(0); else clearInterval(viewTv._r); }, 60000);
}

export const VIEWS = { review: viewReview, owner: viewOwner, me: viewMe, dial: viewDial, library: viewLibrary, ramp: viewRamp, numbers: viewNumbers, compliance: viewCompliance, settings: viewSettings, tv: viewTv };

// ---- live hooks called by app.js
export function onDisposition(e) {
  if (e?.disposition === 'meeting_booked' && e.agent) toast(`🎉 ${e.agent} booked a meeting!`, 'good');
}
export function onPresence() {
  if (location.hash.startsWith('#/tv')) scheduleRefresh(800);
}
// Extra actions in the call drawer: pin to Best calls (managers).
export function drawerExtras(dw, c, id) {
  if (!isStaff()) return;
  const skills = S.me.skills || [];
  dw.insertAdjacentHTML('beforeend', `<div class="section-t">Best calls</div>
    <div class="inline-form"><select id="pskill"><option value="">Skill it shows (optional)</option>${skills.map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('')}</select>
    <input id="pnote" placeholder="Why it’s worth hearing (optional)"><button class="btn small" id="ppin">Add to Best calls</button></div>`);
  $('#ppin').onclick = (e) => busy(e.target, async () => { await post('/api/library', { call_id: id, skill: $('#pskill').value, note: $('#pnote').value }); toast('Added to Best calls', 'good'); });
}
