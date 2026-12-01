# Support runbook: Productivity Agent

For Techlogic support engineers. One entry per portal state and per agent log code: likely causes, checks, fix, and when to escalate. Story I5 (PT-49).

Applies to agent **win-0.8.2 and later** (R1). Agents older than that have no log file; see [Interim fixes for old agents](#interim-fixes-for-old-agents-before-r1-is-installed).

## How to use this runbook

1. Find the PC in the portal: **Devices**, then check its status and "last seen".
2. Check the **People** page for a "not being monitored" banner.
3. Get the agent log from the PC (see [Getting the log](#getting-the-log)) and search it for `ERROR` and `WARN`.
4. Look up the portal state or log code below and follow the entry.
5. Escalate to engineering (Jira project PT, label `agent-support`) with the log file attached if the entry says so, or if the fix does not work within one working day.

## Where things live on the PC

Everything is per Windows user, under `%LOCALAPPDATA%\TechlogicProductivity\`:

| Item | Path | Notes |
|---|---|---|
| Agent | `ProductivityAgent.exe` | Started at login by `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `TechlogicProductivity` |
| State | `agent.state.json` | Device ID, token, last policy. Contains a secret token: never ask the customer to email it |
| Offline spool | `agent.spool.jsonl` | Activity not yet uploaded. Never delete unless an entry says so |
| Logs | `logs\agent-YYYYMMDD.log` | Up to 5 files of 5 MB. No window titles, tokens or keys are logged |

## Getting the log

Ask the user (or use your RMM tool) to zip `%LOCALAPPDATA%\TechlogicProductivity\logs` and attach it to the ticket. Each line is:

```
2026-11-29T10:27:00.970Z WARN  win-0.8.2 POLICY_FETCH_FAILED policy fetch returned HTTP 500
<UTC time>               level version   code                message
```

Useful first lines to read:

- `STARTUP network:`: whether the PC goes direct or through a proxy, and which one.
- `STARTUP display:`: monitors and DPI mode (screenshot problems).
- `IDENTITY`: which Windows user and PC, and whether it is enrolled.
- `POLICY starting with ... policy`: what the agent is configured to do.

For more detail, have the user restart the agent with debug logging: add `--debug` to the Run key command, or ask engineering to set `debugLogging: true` in the company policy. Turn it off afterwards.

## Portal states

| State | Where you see it | Likely causes | Checks | Fix | Escalate when |
|---|---|---|---|---|---|
| **Active, last seen recently** (under 15 min) | Devices | Normal | None | None | Never |
| **Active, last seen hours or days ago** | Devices | PC off or asleep; user not logged in; agent not starting; network blocked | Is the PC on and the user logged in? Is `ProductivityAgent.exe` running in Task Manager (Details tab)? Does today's log exist? | Not running: run the company installer again (safe, keeps data). Running but no uploads: follow the log codes below, usually a network code | Running, logging, and no network code explains it |
| **Retired** | Devices, "Show retired" | An admin clicked Retire; the person was removed; the agent was uninstalled | Ask the admin which. The log shows `DEVICE_DISABLED` | Admin clicks **Restore**. The agent resumes within 15 minutes, no visit needed | Restore done and nothing after 30 minutes |
| **Re-enrolling…** | Devices | An admin clicked Force re-enrol | Log shows `TOKEN_REJECTED` then `ENROLL` | Wait: normally back within 2 minutes of the PC's next upload | Still re-enrolling after 1 hour with the PC on (see `ENROLL_FAILED`) |
| **Not being monitored: seat limit reached** | Dashboard and People banner; provider overview "Not monitored" column; email to admins | Company has used all its licences and a new Windows user signed in | People page: seats used against limit | Admin removes someone who has left, or provider raises the seat limit (Companies, Company details). Data starts on the next upload | Never; commercial decision |
| **Not being monitored: removed, agent still sending** | Banner | An admin removed the person but the agent is still installed and in use | Confirm with the admin they meant to remove them | Either **Re-enable** in the banner, or uninstall the agent from that PC with the company uninstaller | Never |
| **No data: agent not reporting** (hatched on the timeline; "Why" column on Reports, Not seen; Coverage below 100%) | Employee page, Reports, digest email | The PC was SILENT, NEVER_REPORTED or NOT_MONITORED in that period (G12). It is a monitoring gap, not time off, and is left out of productivity | Devices: the PC's health history for that day. A laptop that was offline but kept recording fills the gap once it reconnects | Fix the device using its health state and log codes. Nothing to fix in the report: figures update by themselves when late data arrives | Coverage stays low for a company with every PC showing Healthy |
| **Alerts snoozed until <date>** (person page, device drawer, Settings, Leave and holidays) | Employee page, Devices drawer, Settings | An admin or manager snoozed the person or PC for holiday, sickness, a spare PC or a leaver (D9). The PC shows Offline (expected) and raises no alerts. Company holidays (UK bank holidays by default, plus any added in Settings) do the same for the whole company | Settings, Leave and holidays: who is snoozed and until when | **End now** on the snooze if alerts are wanted again. Alerts resume by themselves the day after the end date if the PC is still silent | Never |
| **Coverage below 90%** (red row or tile; `COMPANY_COVERAGE_LOW` alert) | Provider Overview "Health today", company Dashboard tile, Alerts | More than 1 in 10 expected PCs are Silent, Never reported or Not monitored on a working day (D6). Retired, stale and snoozed PCs are not expected | Click the company: Devices, Needs attention filter | Work through the PCs by health state and log codes. Snooze spare PCs and people on leave so they stop counting | Several companies drop at once (likely ours: check `/readyz`) |
| **People list "Now" column**: Active, Idle, Locked, Signed out, Offline, Not reporting (C4) | People, Now board | From the newest of the PC's last heartbeat and the person's last session event. Not reporting = the PC is Silent, Never reported or Not monitored | A wrong Locked or Signed out usually means an agent older than C1 (no session events): it then relies on the 5-minute heartbeat | Not reporting: treat as the device health state. Others are information only | Status does not change for over 10 minutes while the person is clearly working on a C1 agent |
| **"Some alert emails are not being delivered"** (red box) | Notifications page (company admins); email to the other admins; Email log status Hard bounce | An alert or digest address bounced (E8): mistyped, mailbox deleted, or the domain refuses mail | Email log: search the address, read the bounce reason | Correct the address (Admin for a login, Notifications for extra addresses), then **Fixed, clear warning** | Several addresses at one company bounce at once (their mail server may be blocking us) |
| **Same PC listed twice** / **"Clean up duplicate and old PCs"** (G11) | Devices | Records made before G3 (reinstall with lost state, extra Windows users, VDI). PCs with no contact for 60 days are listed for retirement | The panel shows each record's enrol date, last seen, people and record count | **Merge into one** keeps the record with a machine id (else the newest) and moves all history, summaries, screenshots and agent tokens to it; days are re-rolled within minutes and overlapping hours count once. **Retire** for old PCs | Never; merging cannot be undone, so check the list first |
| **Person missing entirely** | People | User never signed in on a monitored PC; agent on a different company's key | Devices: is their PC listed, under which company? | Run the right company's installer on the PC | PC listed under the right company, person still missing after 1 hour of use |

Health states from the heartbeat (Healthy, Degraded, Offline, Stale, story D3) will be added here when they ship in R2.

## Agent log codes

Informational codes (`STARTUP`, `SHUTDOWN`, `CONFIG`, `IDENTITY`, `ENROLL`, `POLICY`, `UPLOAD`, `STATE`, `SCREENSHOT`, `POWER`, `SESSION`) are normal. `SESSION` lines record sign-in, sign-out, lock, unlock, sleep, wake, shutdown and agent start/stop (C1). The rest are listed by area.

### Startup and configuration

| Code | Meaning | Likely causes | Fix | Escalate when |
|---|---|---|---|---|
| `ALREADY_RUNNING` (Info) | A second copy started and exited | Login started it while one was running; user double-clicked | None. This is the protection working | Never |
| `CONFIG_INVALID` (Error, agent exits) | No enrolment key and not enrolled, or a bad config file | Exe started by hand without `--key`; Run key edited; broken `agent.config.json` | Run the company installer again | Still happens after a reinstall |
| `FATAL` (Error, agent exits) | Startup could not continue | Usually follows `CONFIG_INVALID` or, with `--once`, a failed enrolment | Fix the code logged just before it | Any `FATAL` not explained by the line before |
| `UNHANDLED` (Error) | An unexpected exception was caught and logged | A bug | Restart the agent (log out and in) | Always: attach the log |
| `LOOP_ERROR` (Error) | One step (sample, upload, screenshot) failed; the agent carried on. Logged on the 1st and every 20th failure | Depends on the step named in the message | If it repeats (count in the message keeps rising), restart the agent | Count above 100, or it returns after a restart |
| `WATCHDOG` (Warn) | The watchdog task (D3) found the agent stopped or frozen and restarted it; restarts are counted in `agent.watchdog.json` | A crash, a kill from Task Manager, or a freeze | None if rare. More than 3 in an hour marks the PC Degraded | Repeated restarts: send the logs and `agent.watchdog.json` |
| `LOOP_STALLED` (Error, agent exits with code 3) | A capture or upload loop froze (D4); the agent exits so it is restarted | A bug or a stuck Windows call | None: the watchdog (D3) or the next sign-in restarts it | More than once a day on one PC: send the log |
| `SPOOL_TRUNCATED` | The offline spool hit 50 MB or 14 days and the oldest events were dropped (A8) | PC offline for a long time | Get the PC online | Always: data was lost |
| `EVENTS_REJECTED` / `EVENTS_QUARANTINED` | The server refused some events as invalid; they were moved to `agent.quarantine.jsonl` (A9) | A bug, or a badly wrong PC clock | Check the PC clock | Always: attach `agent.quarantine.jsonl` |
| `LOOP_RESTARTED` (Error) | The capture loop crashed and was restarted after 10 s | A bug | None needed; tracking continues | More than 3 a day on one PC |

### Enrolment and authentication

| Code | Meaning | Likely causes | Fix | Escalate when |
|---|---|---|---|---|
| `ENROLL_FAILED` | Enrolment request failed or was refused | Network (see network codes on the same line); enrolment key revoked or company key regenerated | Network: see below. `HTTP 401 Invalid or inactive enrollment key`: download a fresh installer from the portal and run it | Fresh installer still gives 401 |
| `POLICY_FETCH_FAILED` | Could not download the company policy; the agent keeps its last known policy and retries | Network (see the code on the same line); server error | Network: see below. Widget or screenshots missing on a new PC: wait for the retry (up to 5 min) | Fails for more than an hour with the network working |
| `TOKEN_REJECTED` | Server refused the device token; the agent re-enrols by itself with its saved key | Force re-enrol; database restore; token copied to another PC | None: watch for `ENROLL ... enrolled` within minutes. Activity is kept | Repeats more than 4 times an hour (key also revoked); see `ENROLL_FAILED` |
| `DEVICE_DISABLED` | Device is retired or disabled in the portal; capture is paused and the agent checks every 15 min | Admin Retire; person removed | Admin clicks Restore (device) or re-enables the person. The log then shows "device re-enabled" | Restored and still disabled after 30 min |
| `DEVICE_RETIRED` | Server answered 410: the device was retired for good. Spool deleted, agent idle | Device permanently retired on the server | Uninstall, then run the company installer to enrol as a new device | Never expected in normal use: report it |

### Network

All network codes mean the agent is still recording; activity is spooled and uploaded when the connection works.

| Code | Meaning | Likely causes | Checks | Fix | Escalate when |
|---|---|---|---|---|---|
| `OFFLINE` / `UPLOAD_FAILED` | Upload failed. `OFFLINE` lines carry the cause; `UPLOAD_FAILED` is an HTTP error from the server | No network; server down; server error | Message shows HTTP status or a specific code below | Wait for the network; for HTTP 5xx check the service status | HTTP 5xx for more than 15 minutes across customers |
| `PROXY_AUTH_REQUIRED` | The proxy refused the user's Windows credentials (HTTP 407) | Proxy needs Basic auth or a different domain; user not in the allowed group | `STARTUP network:` line shows the proxy | Customer IT: allow the backend host for authenticated users, or exempt User-Agent `TechlogicProductivityAgent/*` | IT confirms the exemption and it still fails |
| `PROXY_ERROR` | The proxy could not reach the server | Backend host blocked on the proxy | Same | Customer IT: allow the backend host | Same |
| `DNS_FAILURE` | The server name did not resolve | No network; internal DNS cannot resolve public names; wrong server URL in the Run key | `nslookup <backend host>` on the PC | Fix DNS; reinstall if the URL is wrong | DNS works and it still fails |
| `TLS_ERROR` | The secure connection failed | TLS inspection (firewall replacing certificates); clock badly wrong; very old Windows | Is there an SSL-inspecting firewall? Is the PC clock right? | Customer IT: exclude the backend host from TLS inspection; fix the clock | Exclusion in place and it still fails |
| `CONNECTION_FAILED` | Connection refused or dropped | Firewall blocking outbound 443; VPN; server down | Browse to the backend URL from the PC | Customer IT: allow outbound 443 to the backend host | Reachable in a browser but the agent fails |
| `TIMEOUT` | No answer within 30 s (60 s for uploads) | Slow link; proxy holding connections; server overloaded | Repeats or one-off? | One-off: none. Repeats: as for `CONNECTION_FAILED` | Many customers at once |
| `RATE_LIMITED` | The server answered HTTP 429; the agent sends nothing until the time in `Retry-After` (60 s if none, at most 1 h). Events stay on disk | Many PCs behind one IP (H4 rate limits), or a retry storm after an outage | One-off: none, it recovers by itself. Check `RL_*` env values against the site size | Raise the limit for that customer's IP range if a large site hits it daily | Many customers at once (limit set too low) |
| `UPDATE` | Agent auto-update (F5): download, install, confirm, or a rollback by the update guard | A new release reached this PC | Normal unless it says "rolled back" | Rolled back: request diagnostics, check the release on Agent releases (it pauses itself after rollbacks) | Several PCs rolled back the same version |
| `UPDATE_REFUSED` | A downloaded update failed the SHA-256 or signature check and was not installed | Proxy or antivirus altering downloads; a wrong hash registered; unsigned build | The reason in the log line | Hash mismatch on one PC: proxy/AV. On many: re-check the registered hash | Many PCs, or "not Techlogic" signer |
| `NETWORK_ERROR` | Other network failure | Rare | Message shows the underlying error | Send the log | Always |

### Local files

| Code | Meaning | Likely causes | Fix | Escalate when |
|---|---|---|---|---|
| `STATE_WRITE_FAILED` | Could not save `agent.state.json` | Disk full; antivirus lock; folder permissions | Free disk space; exclude `%LOCALAPPDATA%\TechlogicProductivity\` from antivirus scanning | Persists with space and exclusion in place |
| `SPOOL_LOCKED` | Could not read or write the offline spool; events are kept in memory meanwhile | Antivirus or backup locking the file | Antivirus exclusion as above | Persists more than a day |
| `SPOOL_CORRUPT` | Some spool lines were unreadable and skipped | Power loss while writing | None: only the damaged lines are lost | Repeats |

### Capture and screenshots

| Code | Meaning | Likely causes | Fix | Escalate when |
|---|---|---|---|---|
| `ACTIVITY_GAP` (Info) | A gap was found (sleep, clock change, or no sample) and the open activity was closed so the gap is not counted | Lid closed; hibernate; clock changed | None: this is correct behaviour | Many gaps a day on a PC that never sleeps |
| `SCREENSHOT_CAPTURE_FAILED` | Screenshot could not be taken | Locked screen; no desktop session (RDP disconnected); secure desktop | None for locked or disconnected sessions | Fails while the user is active |
| `SCREENSHOT_UPLOAD_FAILED` | Screenshot upload failed | Network; storage misconfigured for the company (HTTP 503); image too large (413) | 503: check the company's screenshot storage in Settings. Network: see above | 503 with storage configured |
| `HEARTBEAT` | The 5-minute health report (D1) failed; logged on the 1st and about hourly while failing. Activity is still recorded | Same causes as the network codes; the line shows which | Fix the network cause. The portal shows the device as SILENT once heartbeats stop for 30 min in working hours | Heartbeats fail while uploads work |
| `WORKTRACKER_FAILED` | The work-tracker widget could not load or save data | Network; policy just changed | Usually recovers on the next action; restart the agent if the widget is stuck | Widget unusable after a restart |

### Server answers the agent may log

Documented in `docs/agent-auth-errors.md`: `token_invalid` (401), `device_disabled` (403), `device_retired` (410). They appear inside `TOKEN_REJECTED`, `DEVICE_DISABLED` and `DEVICE_RETIRED` lines.

## Interim fixes for old agents (before R1 is installed)

Agents older than win-0.8.2 have no log and exit on several errors. Until each PC has R1:

| Symptom | Fix |
|---|---|
| PC stopped reporting after a token problem, database restore or "Rotate token" | On the PC: end `ProductivityAgent.exe`, delete `%LOCALAPPDATA%\TechlogicProductivity\agent.state.json` (not the spool), log out and in. It enrols as a new device |
| Person stopped appearing after an uninstall and reinstall | Portal, People: find them (show inactive), click Restore. After the G1 data fix this happens automatically |
| Person removed and re-added, PC still not reporting | Portal, Devices, Show retired: Restore their PC |
| New users not appearing | Check seats used against limit on the People page; free a seat or raise the limit |
| Nothing reaches the server on a corporate network | Check for a proxy: old agents cannot authenticate to one. Install R1, or ask customer IT for a proxy exemption for the backend host |
| Laptops not reporting after boot until next login | Old agents give up if the network is not ready at login. Log out and in once connected, or install R1 |

Best fix for all of these: run the latest company installer on the PC. It keeps the device and spool.

## Server health (D7)

- `GET /healthz`: the process is up. Use it for the hosting platform's restart check.
- `GET /readyz`: 200 when everything below passes, 503 otherwise, with a JSON `checks` object saying which part failed:
  - `database`: `SELECT 1` within 3 seconds.
  - `job:rollup`, `job:health`: last successful run in the last 15 minutes (from `JobRun`).
  - `storage`: the platform screenshot bucket answers (passes when not configured).
  - `email`: the Brevo API answers (passes in log mode).
  - `schema`: every table and column the code expects exists in the database. Fails when a deploy's `prisma db push` did not apply (the start command carries on so the site stays up). `detail` names what is missing.
- **Schema behind (`schema` failing, or `P2022 ... does not exist` in the logs):** every request touching the missing column fails, including agent sign-in. Fix: `railway ssh -- sh -c "cd /app/backend && npx prisma db push"`. If it refuses with a data-loss warning, read the warning: adding a unique constraint on a new or empty column is safe to accept with `--accept-data-loss`; dropping or changing a column with data is not, so stop and plan it. No restart needed. Then recompute the affected days (portal, Recompute).
- **Uptime monitor (set up once, outside the code):** Better Stack or UptimeRobot, HTTP check on `https://<api host>/readyz` every 1 minute, alert after 1 failed check, notify Techlogic on-call by email and phone. That gives an alert within 2 minutes of the database going down.
- **Platform incident:** if more than half of all monitored devices (at least 5, `PLATFORM_INCIDENT_MIN_DEVICES`) are SILENT at once, or the health job did not run for over 15 minutes (server outage), the server opens one `PLATFORM_INCIDENT` alert and emails `TECHLOGIC_ONCALL_EMAIL` (else `TECHLOGIC_SUPPORT_EMAIL`). All customer alert emails are held while it is open. It closes by itself 30 minutes after the condition clears; customer alerts for devices that recovered in the meantime are never sent.
- What to check: `/readyz` output, the Jobs list (`JobRun`), the database, then the ingest logs. If customers report missing data after an incident, the agents' spools upload it when the server is back.

## Escalation

- **Jira:** project PT, label `agent-support`. Include the company, PC name, Windows user, agent version (from the log), the portal state, and the zipped logs.
- **Never** attach `agent.state.json` or ask for it by email: it holds the device token.
- **Data protection:** logs contain process names and the PC and user name, but no window titles, keystrokes or screenshots. Store them only in the ticket.

## Keeping this runbook current

Every new `LogCode` or portal state must add a row here in the same PR (the codes are a stable contract, see `AgentLog.cs`). A support engineer reviews changes to this file.
