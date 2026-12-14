// Demo-only simulator for AI coaching output (loaded only when DEMO_MODE=true and no AI key is set).
import { getAgent } from './db.js';
import { SKILLS, OBJECTIONS, OUTCOMES } from './ai.js';

// ---------------------------------------------------------------- demo simulator
function rng(seed) { let s = (seed * 2654435761) % 2147483647 || 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; }
const pickOne = (r, xs) => xs[Math.floor(r() * xs.length)];
const DEMO_SKILL = { '201': 0.6, '202': -0.3, '203': 0.9, '204': -0.6, '205': 0.2, '206': 0 };
const OBJ_LINES = {
  price: ['We already pay less than that, I think.', 'Honestly, money is tight this year.', 'How much is this going to cost me?'],
  timing: ["Can you call me back after the holidays?", "Now's really not a good time.", "We're slammed this month."],
  no_need: ['Our phones work fine.', "I don't think we need anything new.", "We're pretty happy with what we have."],
  incumbent: ['We use Comcast for all of that.', 'We have a guy who handles our phones.', 'We just switched to RingCentral last year.'],
  contract: ["We're in a contract until next fall.", "I think we signed for three years."],
  authority: ['You would need to talk to the owner.', "That's my partner's call, not mine."],
  send_info: ['Just email me something.', 'Can you send me a brochure?'],
  trust: ['How did you get this number?', 'Who did you say you were with?'],
};
export function fakeAnalysis(c) {
  const r = rng(c.id * 31 + 7);
  const k = DEMO_SKILL[c.agent_ext] ?? 0;
  const long = c.talk_sec > 240;
  const iStart = Math.round(15 + r() * 30);
  const lift = Math.round((k * 22) + (long ? 14 : -4) + (r() - 0.5) * 30);
  const iEnd = Math.max(3, Math.min(97, iStart + lift));
  const sent = Math.max(-80, Math.min(90, Math.round(k * 30 + (iEnd - 40) * 0.9 + (r() - 0.5) * 30)));
  const score = (bias) => Math.max(1, Math.min(5, Math.round(3 + k * 1.4 + bias + (r() - 0.5) * 1.6)));
  const nObj = r() < 0.75 ? 1 + Math.floor(r() * 2.2) : 0;
  const cats = Object.keys(OBJ_LINES);
  const objections = Array.from({ length: nObj }, () => {
    const cat = pickOne(r, ['price', 'timing', 'no_need', 'incumbent', 'incumbent', 'contract', 'authority', 'send_info', 'trust', 'price', 'timing']);
    const h = r() + k * 0.35; const handled = h > 0.7 ? 'yes' : h > 0.4 ? 'partially' : 'no';
    return { category: cat, quote: pickOne(r, OBJ_LINES[cat]), handled,
      agent_response: handled === 'yes' ? 'Acknowledged it, asked a follow-up question, and tied the answer to a cost saving.' : handled === 'partially' ? 'Acknowledged it but moved straight back into the pitch.' : 'Agreed and moved on without exploring it.',
      better_response: { price: '"Totally fair — most offices we talk to are surprised they\'re paying for lines they don\'t use. If I could show you the side-by-side on your current bill in 10 minutes, would that be worth a look?"',
        timing: '"I hear you — what does next Tuesday or Wednesday morning look like for 10 minutes? I\'ll send a calendar invite so it\'s off your plate."',
        no_need: '"Glad it\'s working. Out of curiosity, what happens to your calls when someone\'s out of the office or the internet drops?"',
        incumbent: '"Makes sense, a lot of our clients came from them. What\'s one thing you\'d change about it if you could?"',
        contract: '"Good to know — when does it end? Most people like to have a comparison ready 60 days before so they\'re not auto-renewed."',
        authority: '"Got it. What would you want to see before bringing it to them? Could we set 10 minutes with the three of us?"',
        send_info: '"Happy to — so I send the right thing, what matters most to you: cost, reliability, or features like texting from your business number?"',
        trust: '"Fair question — I\'m with a local Lakes Region IT company; we work with a lot of businesses around Laconia. I called because…"' }[cat] };
  });
  const outcome = iEnd > 70 ? (r() < 0.6 ? 'meeting_booked' : 'interested_follow_up') : iEnd > 45 ? pickOne(r, ['interested_follow_up', 'callback_requested', 'send_info']) : pickOne(r, ['not_interested', 'send_info', 'callback_requested', 'not_interested']);
  const pts = [0, 15, 35, 55, 75, 100];
  const trajectory = pts.map((p, i) => ({ at_percent: p, caller_interest: Math.max(2, Math.min(98, Math.round(iStart + (iEnd - iStart) * (i / 5) + (r() - 0.5) * 14 - (nObj && i === 2 ? 10 : 0)))),
    label: ['Introduction', 'Permission to talk', nObj ? 'Objection raised' : 'Discovery questions', 'Value discussion', 'Proposing next step', 'Wrap-up'][i] }));
  const skills = SKILLS.map(([key], i) => ({ skill: key, score: score([0.3, 0.2, -0.5, -0.2, 0, -0.6, -0.4, 0.4][i]),
    evidence: ['Clear intro with a reason for the call.', 'Used the prospect\'s name and local references.', 'Asked mostly closed questions about current setup.', 'Paraphrased the prospect\'s main concern.', 'Connected features to the prospect\'s situation.', 'Responded to the objection quickly.', 'Asked for a follow-up meeting.', 'Calm, steady pace.'][i] }));
  const weakest = [...skills].sort((a, b) => a.score - b.score).slice(0, 2);
  const TIPS = {
    opening: ['Jumped into the pitch in the first 10 seconds.', 'Earn permission first — it lowers defenses and raises willingness to keep talking.', '"I know I\'m calling out of the blue — can I take 30 seconds to tell you why, and you can tell me if it\'s worth continuing?"'],
    rapport: ['Stayed scripted and didn\'t react to small talk.', 'Mirror their language and reference something local or specific to them.', '"Sounds like the winter rush has you busy — is that typical this time of year for you?"'],
    discovery: ['Asked mostly yes/no questions, so the prospect never described a problem.', 'Use open questions to get the prospect talking about their own pain — interest rises when they hear themselves describe it.', '"Walk me through what happens today when a customer calls and no one picks up."'],
    listening: ['Talked over the prospect twice when they started describing an issue.', 'Pause two seconds after they finish and summarize what you heard before responding.', '"So if I heard you right, the biggest headache is missed calls after 4 PM — did I get that right?"'],
    value: ['Listed features generally instead of tying them to what the prospect said.', 'Link one benefit directly to the problem they described.', '"Since you said missed calls cost you jobs, the after-hours auto-attendant alone usually pays for the switch."'],
    objections: ['Accepted the objection and moved on.', 'Acknowledge, ask a question to understand it, then respond — this keeps the conversation alive.', '"That makes sense. Can I ask what you\'re comparing it to, so I give you a fair answer?"'],
    closing: ['Ended with "I\'ll send some info" and no date.', 'Always propose a specific next step with two time options — booked next steps are the strongest predictor of a sale.', '"Would Tuesday at 10 or Thursday at 2 work for a quick 15-minute look at your bill?"'],
    tone: ['Pace sped up noticeably when the prospect pushed back.', 'Slow down and lower your pitch slightly on objections — it signals confidence.', '"(slower) Totally understand — let me ask you one quick question…"'],
  };
  return {
    summary: `${c.contact_name || 'The prospect'} discussed their current phone setup with the agent. ${nObj ? `They raised ${objections.map(o => OBJECTIONS.find(x => x[0] === o.category)[1].toLowerCase()).join(' and ')}. ` : ''}${OUTCOMES.find(o => o[0] === outcome)[1]}.`,
    call_type: 'conversation', outcome,
    checklist: { introduced: r() < 0.85, discovery: r() < 0.6, asked_for_meeting: outcome === 'meeting_booked' || r() < 0.4, meeting_set: outcome === 'meeting_booked' },
    sentiment: { caller_start: Math.round(sent - lift * 0.5), caller_end: sent, agent: Math.round(40 + k * 30), overall: sent },
    interest: { start: iStart, end: iEnd, biggest_driver_up: lift > 0 ? 'Agent tied the after-hours auto-attendant to missed jobs' : 'none', biggest_driver_down: lift <= 0 ? 'Pitch started before learning about the prospect' : 'none' },
    trajectory, talk_ratio_agent_percent: Math.round(62 - k * 12 + (r() - 0.5) * 16),
    questions: { open: Math.max(0, Math.round(2 + k * 3 + r() * 2)), closed: Math.round(4 + r() * 5 - k * 2) },
    buying_signals: iEnd > 55 ? [{ quote: pickOne(r, ['How long does it take to switch over?', 'Would we keep our same number?', 'Can it ring my cell too?']), meaning: 'Asking about implementation means they are picturing using it.' }] : [],
    objections, skills,
    key_moments: [
      { at_percent: 12, impact: k > 0 ? 'positive' : 'negative', quote: k > 0 ? 'I\'ll be quick — can I ask how you\'re handling calls when you\'re out on a job?' : 'So we have a great new phone system I want to tell you about.', why: k > 0 ? 'Earned permission and made it about them.' : 'Pitch before permission put the prospect on guard.' },
      ...(nObj ? [{ at_percent: 40, impact: objections[0].handled === 'yes' ? 'positive' : 'negative', quote: objections[0].quote, why: objections[0].handled === 'yes' ? 'Objection explored and answered.' : 'Objection was not explored, interest dropped.' }] : []),
      { at_percent: 88, impact: iEnd > 55 ? 'positive' : 'negative', quote: iEnd > 55 ? 'Does Thursday at 2 work for a 15-minute look?' : "Okay, I'll just send you some info then.", why: iEnd > 55 ? 'Specific time-bound next step.' : 'No concrete next step.' },
    ],
    next_step: { agreed: outcome === 'meeting_booked' || (outcome === 'callback_requested' && r() < 0.5), detail: outcome === 'meeting_booked' ? '15-minute bill review Thursday 2 PM' : 'Should have proposed a specific time for a short bill review' },
    strengths: [skills.sort((a, b) => b.score - a.score)[0].evidence],
    coaching: weakest.map((s, i) => ({ skill: s.skill, priority: i === 0 ? 'high' : 'medium', what_happened: TIPS[s.skill][0], try_instead: TIPS[s.skill][1], example_line: TIPS[s.skill][2] })),
  };
}

export function fakeReport(rep, stats) {
  const who = rep.agent_ext ? getAgent(rep.agent_ext)?.name : 'the team';
  const first = rep.agent_ext ? who.split(' ')[0] : 'The team';
  const k = stats.kpis;
  const sk = Object.entries(stats.teamSkills).filter(([, v]) => v != null).sort((a, b) => a[1] - b[1]);
  const lbl = (key) => SKILLS.find(s => s[0] === key)?.[1] || key;
  const ex = (o) => o.examples.slice(0, 2).map(e => ({ call_id: e.call_id, quote: e.quote }));
  const topObj = stats.objections.slice(0, 4);
  const worst = stats.worst.slice(0, 2).map(w => ({ call_id: w.call_id, quote: w.summary.slice(0, 120) }));
  const best = stats.best.slice(0, 2).map(w => ({ call_id: w.call_id, quote: w.summary.slice(0, 120) }));
  const pct = (v) => v == null ? '—' : `${Math.round(v * 100)}%`;
  return {
    title: `${rep.agent_ext ? who : 'Team'} coaching report · ${rep.date_from} to ${rep.date_to}`,
    headline: `${first} ${rep.agent_ext ? 'builds' : 'build'} interest when ${rep.agent_ext ? 'they slow down and ask' : 'agents ask'} open questions; the biggest gain available is converting interest into booked next steps.`,
    executive_summary: `${stats.kpis.analyzed} conversations were analyzed. Average prospect interest moved from ${Math.round(k.avgInterestStart)} to ${Math.round(k.avgInterestEnd)} (lift ${k.interestLift > 0 ? '+' : ''}${Math.round(k.interestLift)}), and average sentiment was ${Math.round(k.avgSentiment)}. A concrete next step was agreed on ${pct(k.nextStepRate)} of conversations and ${pct(k.objectionHandleRate)} of objections were handled well. Agents talked ${Math.round(k.agentTalkPct)}% of the time on average and asked about ${k.openQuestions?.toFixed(1)} open questions per call. The weakest skills were ${lbl(sk[0][0]).toLowerCase()} and ${lbl(sk[1][0]).toLowerCase()}; the strongest was ${lbl(sk[sk.length - 1][0]).toLowerCase()}.`,
    scorecard_commentary: `${lbl(sk[sk.length - 1][0])} (${sk[sk.length - 1][1].toFixed(1)}/5) is the strongest skill. ${lbl(sk[0][0])} (${sk[0][1].toFixed(1)}/5) and ${lbl(sk[1][0])} (${sk[1][1].toFixed(1)}/5) are where interest is being lost — calls with low scores here show interest flattening or dropping after the first objection.`,
    strengths: [
      { title: lbl(sk[sk.length - 1][0]), detail: 'Prospects stay on the line longer and sentiment rises in the first minute when this is done well.', evidence: best },
      { title: 'Warm, steady tone', detail: 'Calls rarely turn negative even when prospects push back; that keeps doors open for a second call.', evidence: best.slice(0, 1) },
    ],
    opportunities: [
      { title: 'Always propose a specific next step', priority: 'high', why_it_matters: `Only ${pct(k.nextStepRate)} of conversations end with a booked next step, even though many end with interest above 50.`, evidence: worst,
        try_this: 'End every interested call by offering two specific times for a short follow-up instead of offering to send information.', example_talk_track: '"It sounds like this could really help with the after-hours calls. Would Tuesday at 10 or Thursday at 2 work for a 15-minute look at your current bill?"', practice_drill: 'Role-play 10 call endings in a row: the partner says "just send me something", and the agent must pivot to two time options each time.' },
      { title: `Improve ${lbl(sk[0][0]).toLowerCase()}`, priority: 'high', why_it_matters: `${lbl(sk[0][0])} averages ${sk[0][1].toFixed(1)}/5 and low scores line up with the calls where interest drops.`, evidence: worst.slice(0, 1),
        try_this: 'Ask at least three open questions before describing the product.', example_talk_track: '"Walk me through what happens today when a customer calls and nobody can pick up."', practice_drill: 'Discovery ladder: the partner plays a busy office manager; the agent may not pitch until they\'ve uncovered two problems in the prospect\'s own words.' },
      ...(topObj[0] ? [{ title: `Handle "${topObj[0].label}" with a question first`, priority: 'medium', why_it_matters: `It came up ${topObj[0].n} times and was handled well ${pct(topObj[0].handleRate)} of the time.`, evidence: ex(topObj[0]),
        try_this: 'Acknowledge, ask one question to understand the objection, then answer it.', example_talk_track: topObj[0].examples[0]?.better || '"That makes sense — can I ask what you\'re comparing it to?"', practice_drill: 'Objection rapid-fire: 15 objections in 10 minutes; score each response on acknowledge → ask → answer.' }] : []),
      { title: 'Let the prospect talk more', priority: 'medium', why_it_matters: `Agents talk about ${Math.round(k.agentTalkPct)}% of the time; on the highest-interest calls the prospect talks more than half the time.`, evidence: best.slice(0, 1),
        try_this: 'After each question, wait two full seconds after the prospect stops before responding.', example_talk_track: '"Tell me more about that."', practice_drill: 'Listen-and-summarize: after each prospect answer, the agent repeats it back in one sentence before continuing.' },
    ],
    objection_playbook: topObj.map(o => ({ objection: o.label, how_often: `${o.n} times`, current_handling: o.handleRate > 0.6 ? 'Usually explored and answered' : 'Often accepted without a follow-up question', recommended_response: o.examples[0]?.better || '' })),
    interest_builders: [
      { technique: 'Permission-based opener', why_it_works: 'Lowers defenses so the prospect listens instead of looking for a way off the call.', example_line: '"Can I take 30 seconds to tell you why I called, and you can tell me if it\'s worth continuing?"' },
      { technique: 'Make it local and specific', why_it_works: 'Relevance builds trust faster than features.', example_line: '"We help a lot of contractors around the Lakes Region who were losing jobs to missed calls."' },
      { technique: 'Tie one benefit to their words', why_it_works: 'Prospects believe what they said themselves.', example_line: '"You mentioned missing calls on job sites — that\'s exactly what the mobile app fixes."' },
      { technique: 'Use a low-commitment next step', why_it_works: 'A 15-minute bill review feels easy to say yes to.', example_line: '"No pressure — just a 15-minute look so you know where you stand."' },
    ],
    goals: [
      { metric: 'Conversations with a booked next step', current: pct(k.nextStepRate), target: pct(Math.min(0.6, (k.nextStepRate || 0) + 0.12)), by_when: 'Next 30 days' },
      { metric: 'Objections handled well', current: pct(k.objectionHandleRate), target: pct(Math.min(0.85, (k.objectionHandleRate || 0) + 0.15)), by_when: 'Next 30 days' },
      { metric: 'Agent talk share', current: `${Math.round(k.agentTalkPct)}%`, target: '50% or less', by_when: 'Next 2 weeks' },
    ],
    agent_notes: rep.agent_ext ? [] : stats.skillRows.map(a => {
      const w = Object.entries(a.scores).filter(([, v]) => v != null).sort((x, y) => x[1] - y[1])[0];
      return { agent: a.name, focus: `${lbl(w[0])} (${w[1].toFixed(1)}/5) — ${{ opening: 'ask permission before pitching', rapport: 'react to what the prospect says before moving on', discovery: 'ask three open questions before the pitch', listening: 'summarize what you heard before answering', value: 'tie one benefit to the prospect\'s own words', objections: 'ask a question before answering an objection', closing: 'offer two specific times for the next step', tone: 'slow down when the prospect pushes back' }[w[0]]}.` };
    }),
  };
}
