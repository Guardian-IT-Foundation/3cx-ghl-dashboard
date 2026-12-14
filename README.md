# 3CX V20 → GoHighLevel call sync + live agent dashboard

Logs every outbound (and inbound) 3CX call into GoHighLevel without the GHL dialer, keeps a permanent call history, and serves a live, drill-down dashboard per agent.

- **No dependencies.** Plain Node.js 22.13+ (uses the built-in `node:sqlite`, `fetch` and `WebSocket`). Nothing to `npm install`.
- **Nothing gets lost.** Each call is written to SQLite first, then pushed to GHL from a retry queue. If GHL is down or rate-limits, calls wait and go through later.
- **Lean and secure.** About 2,000 lines of server code in total, with strict security headers, protection against cross-site requests, and signed sessions (see Security).
- **Live.** New calls and agent status changes are pushed to open dashboards (Server-Sent Events), usually in well under a second. Live timers tick every second.

## Quick start (Docker + Portainer)

Everything runs as **one Portainer stack**: the app plus Traefik for HTTPS. There are no config files to edit; you fill in a short form in Portainer.

**1. On a Debian 13 server: install Docker and Portainer**
```bash
curl -fsSL https://get.docker.com | sudo sh
sudo docker volume create portainer_data
sudo docker run -d --name portainer --restart=always -p 9443:9443 \
  -v /var/run/docker.sock:/var/run/docker.sock -v portainer_data:/data portainer/portainer-ce:lts
```
Open `https://<server-ip>:9443` (accept the certificate warning) and create your Portainer admin user within 5 minutes.

**2. Create one GitHub token.** On GitHub, go to **Settings → Developer settings → Personal access tokens → Tokens (classic)** and create a token with the **`repo`** and **`read:packages`** scopes. Portainer uses it to read this private repo and pull the app image.

**3. In Portainer, add the image registry:** go to **Registries → Add registry → Custom registry**. Enter URL `ghcr.io`, turn on authentication, and enter your GitHub username plus the token.

**4. Deploy the stack:** go to **Stacks → Add stack**, name it `calls`, and choose **Repository**:
- Repository URL: `https://github.com/Guardian-IT-Foundation/3cx-ghl-dashboard`
- Repository reference: `refs/heads/main` · Compose path: `docker-compose.yml`
- Authentication: on, with your GitHub username and token
- **Environment variables:**

| Name | Value |
|---|---|
| `DOMAIN` | `calls.yourdomain.com`, or the server IP to test before DNS is ready |
| `ACME_EMAIL` | your email (for Let's Encrypt) |
| `ADMIN_PASSWORD` | your dashboard admin password (10+ characters); the username is `admin` |
| `GHL_PRIVATE_TOKEN`, `GHL_LOCATION_ID` | from GHL → Settings → Private Integrations (optional at first) |
| `THREECX_FQDN`, `THREECX_CLIENT_ID`, `THREECX_CLIENT_SECRET` | from 3CX → Integrations → API (optional at first) |
| `DEMO_MODE` | `true` to try it with sample data (login `demo` / `demo`) |

Click **Deploy the stack**.

**5. Router and DNS.** Point an A record for `DOMAIN` at your public IP, and forward **TCP 80 and 443** to the server. On a UniFi UDM, that's under Settings → Policy Engine → Port Forwarding. The certificate is issued automatically within about a minute.

**6. Connect 3CX.** In Portainer, open **Containers → calls-app-1 → Logs** and copy the line `Bridge key for the 3CX CRM template: …`. In 3CX, upload `3cx-template/GHL-Call-Bridge.xml` under **Admin → Integrations → CRM**, and set the Bridge URL to `https://DOMAIN` and the Bridge key to that value.

**Updating:** in the stack, click **Pull and redeploy** (turn on "Re-pull image"). GitHub builds a fresh image automatically on every change. Your data stays in the `app-data` volume.

> Need several companies on one server, or a ready-made Proxmox VM? See [`deploy/DEPLOY.md`](deploy/DEPLOY.md).

## How the data flows

```
3CX V20 ──(CRM template "ReportCall", after each call)──▶  /api/3cx/journal ─┐
3CX V20 ──(Call Control API WebSocket, real time)───────▶  live agent status  ├─▶ SQLite ─▶ dashboard (SSE live)
3CX V20 ──(XAPI call log, every 5 min)──────────────────▶  reconciliation    ─┘     │
                                                                                    └─▶ GHL outbox ─▶ GoHighLevel
GHL contact lookup ◀──(CRM template lookup)── 3CX client shows the caller's GHL name + "open contact"
```

What lands in GHL for each call with an external number:

1. The contact is found by phone (or created, `GHL_CREATE_CONTACTS=true`).
2. Tags: `3cx outbound` / `3cx inbound`, the outcome (`3cx connected`, `3cx no answer`, `3cx missed`, `3cx answered`), and `3cx conversation` when the talk time is at least `CONVERSATION_SECONDS`. These tags can start GHL workflows, such as a follow-up task after a conversation or an SMS after a no-answer.
3. A note with the agent, number, time, ring and talk time, queue, recording link, the 3CX AI summary or transcript (if 3CX AI is on), and a link back to the call in the dashboard. Notes are attributed to the agent's GHL user, matched by email or name, or through `GHL_AGENT_USER_MAP`.
4. Optional custom fields: last call time, agent, outcome, and total calls.

## Manual setup (without Portainer)


### 1. Server
Any always-on Linux host with Node 22.13+ or Docker. A small VPS is plenty. Use HTTPS, because 3CX has to reach it over the internet.

```bash
cp .env.example .env              # then fill it in (see below)
npm run hash-password -- 'S3cret!'   # paste the output into DASHBOARD_USERS as  matt:<hash>
npm start                          # or: docker compose -f deploy/docker-compose.yml up -d --build
```
Put nginx or Caddy in front for TLS. `deploy/nginx.conf` includes the setting that keeps the live stream unbuffered. There is also a systemd unit in `deploy/`.

**Preview without any credentials:** `npm run demo`, then open http://localhost:8080 and sign in with `demo` / `demo`. Demo mode loads 45 days of sample calls and simulated live status.

### 2. GoHighLevel
In the sub-account, go to **Settings → Private Integrations → Create** and grant the scopes `contacts.readonly`, `contacts.write`, and `users.readonly`. Put the token in `GHL_PRIVATE_TOKEN` and the sub-account (location) ID in `GHL_LOCATION_ID`.

### 3. 3CX: call journaling (the core of the integration)
1. Go to **Admin → Integrations → CRM** and upload `3cx-template/GHL-Call-Bridge.xml`.
2. Set **Bridge URL** to your `PUBLIC_URL`, and **Bridge key** to your `BRIDGE_SECRET`.
3. Tick **Enable call journaling**, and enable it for outbound, inbound, missed and not-answered calls.
4. Test the lookup with the CRM test button. Then place a real external call and watch the server log for `[journal] new call`. Journaling only fires after a real external call ends, and the test tool can't trigger it.

> 3CX allows **one** server-side CRM integration. If GHL lookups are already handled by another template, keep this template anyway: it's the one that writes to GHL.

### 4. 3CX: API client (live status, roster, call-log reconciliation)
Go to **Admin → Integrations → API → Add**. Enable the **3CX Configuration API** and the **3CX Call Control API**, and give the client the **System Owner** role so it covers every extension. Copy the client ID and secret into `THREECX_CLIENT_ID` / `THREECX_CLIENT_SECRET`, and set `THREECX_FQDN` (include `:port` if your web client uses one).

This client:
- streams **live agent status** (on a call, dialing, ringing, available) through the Call Control WebSocket, with a snapshot every 5 s as a safety net,
- syncs agent **names and emails** from 3CX users,
- every 5 minutes, **reconciles** against the 3CX call log, so a call that journaling missed still shows up in the dashboard. Those calls aren't pushed to GHL unless `XAPI_PUSH_TO_GHL=true`.

To import older history: `npm run backfill -- 2026-10-01`.

## The dashboard
- **Team:** KPI tiles (dials, connects, connect rate, conversations, talk time, inbound, GHL sync health), each comparing against the previous period. Below them are the live floor board, the daily or hourly trend, best hours to call, and a sortable agent leaderboard.
- **Agent drill-down:** KPIs against the team average, trend, talk-time mix, dials and connects by hour, most-dialed numbers, and a filterable, sortable call list with CSV export.
- **Call detail:** outcome, timing, recording, AI summary and transcript, GHL status with a link to the contact, a one-click resend to GHL, and every other call to the same number.
- Everything is clickable: a chart point opens that day, an hour bar lists those calls, a tile filters the call list. Every view is a shareable URL (for example `#/agent/201?range=30d`).

**Metric definitions:** *Dial* = an outbound call. *Connect* = an answered outbound call. *Conversation* = an outbound call with talk time ≥ `CONVERSATION_SECONDS` (default 60 s). *Dials per active hour* = dials divided by the number of distinct hours the agent made calls.

## AI call coaching (sentiment and training)
Each conversation with a transcript is analyzed automatically. The analysis covers:
- Caller sentiment at the start and end of the call, and caller interest (0–100) traced across the call.
- Talk share, open versus closed questions, and buying signals.
- Each objection: its category, whether it was handled, and a better response written word for word.
- 8 skill scores from 1 to 5: opening, rapport, discovery, listening, value, objections, close, tone.
- Key moments with quotes, plus coaching tips that include the exact words to try next time.

**Coaching tab:** sentiment and interest KPIs, a skill scorecard heatmap (agents × skills), objections with handle rates and recommended responses, how interest moves over time, AI outcomes, and the calls that built or lost interest (useful for coaching sessions).

**Coaching reports:** a written training plan for one agent or the whole team over any date range, generated on demand. It covers strengths, prioritized training opportunities with call evidence, talk tracks, role-play drills, an objection playbook, techniques to raise caller interest, and measurable goals. It's printable or can be saved as a PDF.

**In GHL:** after analysis, an "AI call review" note (interest, next step, objections, buying signals) and a `3cx interest high/medium/low` tag are added to the contact. You can build Smart Lists and workflows from those tags.

**Setup:**
- **Transcripts:** turn on 3CX call transcription (requires the 3CX AI Edition), or set `STT_ENABLED=true` to transcribe 3CX recordings with any Whisper-compatible service.
- **AI model:** set `AI_API_KEY` for Claude. Or set `AI_PROVIDER=openai` with `AI_BASE_URL` to use OpenAI or a **local model server** (vLLM, Ollama, LM Studio), which keeps call transcripts on your own hardware.
- **Company context:** set `AI_COMPANY_CONTEXT` to what you sell and the goal of a call. This sharpens the coaching.
- **Spending guard:** `AI_MAX_CALLS_PER_DAY`. The 3CX transcription and AI provider costs are billed separately by those providers.

> Recording consent: New Hampshire requires every party's consent to record a call. Make sure your calls include a recording disclosure before you record and analyze them.

## Security
- **Dashboard:** scrypt-hashed passwords, an HMAC-signed HttpOnly session cookie (Secure over HTTPS, SameSite=Lax), and login rate limiting.
- **Headers:** a strict Content-Security-Policy (no inline scripts, no third-party resources), HSTS, X-Frame-Options DENY, nosniff, no-referrer.
- **Writes:** must be same-origin JSON, which blocks cross-site form posts. Request size limits and timeouts apply.
- **3CX endpoints:** a timing-safe shared key, plus an optional IP allow-list (`BRIDGE_ALLOWED_IPS`) set to your PBX's IP.
- **Output safety:** all output is HTML-escaped, links are restricted to http(s), and CSV exports are protected against formula injection.
- **Network exposure:** `/api/health` exposes no data. Set `BIND_ADDRESS=127.0.0.1` so only nginx can reach the app.
- **Secrets:** keep `.env` readable only by the service user (`chmod 600 .env`).

**Speed:** JSON and static files are gzipped, static files are cached in memory with ETags, and SQLite runs in WAL mode with indexes on every dashboard query. The demo simulator is only loaded in demo mode.

## Storage and availability
- The data lives in `DATA_DIR/calls.db` (SQLite, WAL mode). A consistent backup is written to `DATA_DIR/backups/` every night, and 30 days are kept. On Docker, the data is a named volume.
- Run the service under systemd or Docker with automatic restart. `/api/health` reports uptime, call count, and the time of the last call received, which suits an uptime monitor.

## Notes and limits
- 3CX doesn't put its internal call ID into journaling data. When the same call arrives twice (journaling and the call log), the two copies are merged if the agent and number match and the start times are within 15 s.
- The XAPI call-log endpoint (`ReportCallLogData`) isn't officially documented by 3CX. The parser reads field names defensively. If your build names them differently, journaling still works and only reconciliation is affected.
- Recording links point at 3CX and need a 3CX sign-in to play.

## Free call transcription

The stack includes **Speaches** (open-source Whisper server), so recorded calls are transcribed on your own server at no cost. It's on by default (`STT_ENABLED=true`).

- **Needs:** call recording turned on in 3CX, and the CRM template set up (that's how the dashboard learns each call's recording link).
- **First run:** the Whisper model (~500 MB) downloads automatically. Watch the app logs for `Transcription model … ready`.
- **Where transcripts show up:** in the call drawer on the dashboard, and as a "Call transcript" note on the GHL contact.
- **Faster/more accurate:** run Speaches on a GPU machine (`ghcr.io/speaches-ai/speaches:latest-cuda`) and set `STT_BASE_URL=http://<gpu-host>:8000/v1`. With a GPU you can use `STT_MODEL=Systran/faster-whisper-large-v3`.
- **AI coaching is free by default:** the stack includes **Ollama** running `qwen3:8b` (downloads automatically, ~5 GB). Needs about 16 GB RAM and 8+ vCPUs for the whole VM; in Proxmox set the VM's CPU type to **host**. On CPU each call takes a few minutes to analyze, one at a time.
- **Faster later:** run Ollama on a GPU machine and set `AI_BASE_URL=http://<gpu-host>:11434`.
- **Use Claude instead:** `AI_PROVIDER=anthropic`, `AI_MODEL=claude-sonnet-5-5`, `AI_API_KEY=sk-ant-...`.

## Voicemail tracking

Outbound calls where the agent left a voicemail show as **Voicemail** instead of **Connected**, and don't count as connects or conversations, so connect rate reflects real people. Each call is tagged from the best evidence available, strongest first:

1. **Manual:** a manager or the agent clicks "Mark as Voicemail" / "Mark as Connected" on the call.
2. **Agent outcome:** the agent's "Left voicemail" tap (or any human outcome, which marks it Connected).
3. **AI review:** if AI coaching is on, its call-type label.
4. **Transcript:** a voicemail greeting ("leave a message", "after the tone"…) followed by the agent speaking a message.

Reaching a voicemail box without leaving a message stays **Connected**. Automatic tagging needs a transcript (recordings + transcription, or 3CX's own transcription).

## Owner view

`#/owner` (managers and admins): meetings vs goal, meeting rate on real conversations, "asked for the meeting" %, connect rate, pipeline created, revenue won, show rate, cost per meeting, speed to lead, and attempts per lead, overall and per rep. Support techs set to "dashboard only" are left out.

- **AI checklist:** every analyzed conversation is scored yes/no on introduced, asked about needs, asked for the meeting, meeting set.
- **From GHL** (synced every 5–30 minutes): opportunities (pipeline/revenue, credited to the rep who first spoke with the contact), calendar appointments (Showed / No-show), new contacts (speed to lead). Your GHL Private Integration needs read access to Opportunities, Calendars/Events, Contacts and Users.
- **Cost per meeting:** set each rep's hourly cost in Settings → Agents.
