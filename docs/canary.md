# Canary agent (D8)

A Techlogic-owned Windows VM runs the agent 24/7 so the whole pipeline (agent, network, ingest, rollup) is proven every few minutes, and new agent releases reach it first (F5 ring `canary`).

## How it alerts

The `canary` job runs every 5 minutes (`backend/src/lib/canary.js`). For the company in `CANARY_ORG_ID` it reads:

| Signal | Source | Stage if older than 15 min |
|---|---|---|
| Last check-in | `MonitoredDevice.lastSeenAt` (heartbeat, uploads) | `AGENT`: VM off, agent stopped, network or API down |
| Last activity received | `ActivityEvent.createdAt` | `INGEST`: ingest failing, or the generator stopped |
| Last summary update | `ActivitySummary.updatedAt` | `ROLLUP`: rollup job stuck or failing |

It alerts once when a failure starts (subject "Canary FAILING: <stage> stage"), reminds every 4 hours or when the stage changes, and sends "Canary recovered" when it is fine again. Recipients: `TECHLOGIC_ONCALL_EMAIL` (else `PROVIDER_ALERT_EMAIL`, else `TECHLOGIC_SUPPORT_EMAIL`) and the Teams/Slack channel (E10; `CANARY` is in the default `CHAT_ALERT_TYPES`). Breakage to alert is at most 20 minutes. State: the `CanaryState` row. Job runs are in `JobRun` like every other job (D7 spots the job itself stopping).

## Set it up (once)

### 1. Canary company (portal, provider admin)

1. Create company **Techlogic Canary** (no seat limit needed, 1 seat).
2. Settings: office hours 00:00 to 23:59, all 7 working days, timezone Europe/London. Leave window titles on, screenshots off.
3. Snooze nothing. Alerts for this company itself can stay on; they are a second signal.
4. Copy its organisation id into the backend env as `CANARY_ORG_ID`, and set `TECHLOGIC_ONCALL_EMAIL`. Redeploy.

### 2. VM (Azure)

| Setting | Value |
|---|---|
| Size | B2s (2 vCPU, 4 GB) is plenty |
| Image | Windows 11 Pro 24H2 (matches the test matrix) |
| Auto-shutdown | Off |
| Disk | Standard SSD |
| Network | Outbound only; RDP via Bastion or just-in-time access |

On the VM:

1. Create a local standard user `canary` (not an admin).
2. Power: never sleep, never turn off the screen; screen saver off; lock screen on resume off (`powercfg /change standby-timeout-ac 0`, `powercfg /change monitor-timeout-ac 0`).
3. Automatic sign-in for `canary` with Sysinternals Autologon (stores the password encrypted, LSA secret).
4. Sign in as `canary`, download the per-user installer for **Techlogic Canary** from the portal and run it.
5. Copy `scripts/canary-activity.ps1` to `C:\Canary\` and register it at sign-in for `canary`:
   `schtasks /Create /TN "Canary activity" /SC ONLOGON /RU canary /TR "powershell -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\Canary\canary-activity.ps1" /RL LIMITED` (run once from an admin prompt).
6. Reboot. After sign-in, Notepad and Calculator take turns in front and the Devices page shows the VM **Healthy**.
7. Portal > Agent releases > Update rings: set the VM's device id to ring `canary`.

Leave the VM signed in with the RDP session disconnected, not signed out: disconnecting keeps the session (and the generator) running. If someone signs out, the autologon brings it back on the next reboot only, so prefer "Disconnect".

## When it alerts

| Stage | First checks |
|---|---|
| AGENT | Is the VM running (Azure portal)? Is `/readyz` green? Devices page state of the canary PC. RDP in: is the agent process running, what does `ProductivityAgent.exe --diagnose` say? |
| INGEST | Backend logs for `/api/monitoring/ingest` errors; recent deploys; `RATE_LIMITED` in the agent log; is the generator running (`%LOCALAPPDATA%\TechlogicProductivity\canary-activity.log` has an "alive" line in the last hour)? |
| ROLLUP | `JobRun` rows for `rollup` (errors, duration); database load; recent schema changes. |

An agent release that breaks the canary pauses itself after the rollback (F5) and is also caught here.

## Cost

Roughly GBP 35 to 50 a month for a B2s with the Windows licence, running 24/7 (check the Azure pricing calculator for your region).
