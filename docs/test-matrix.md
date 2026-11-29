# Windows test matrix (F9)

Every agent release is tested on the machine types customers use before it goes to more than 10% of devices. The portal enforces this: on **Agent releases**, rollout above 10% is blocked until someone clicks **Record** and links the completed results.

Owner: release manager for the version. Time: about half a day with the PCs ready.

## Machines

Keep these as VMs (Azure or Hyper-V) with snapshots, plus one physical laptop for sleep and Wi-Fi.

| ID | Windows | Join | Scaling | Notes |
|---|---|---|---|---|
| W10-DOM-100 | Windows 10 22H2 | Domain joined | 100% | Standard user |
| W10-ENTRA-150 | Windows 10 22H2 | Entra joined | 150% | |
| W11-ENTRA-150 | Windows 11 24H2 | Entra joined | 150% | Two monitors (100% + 150%) |
| W11-DOM-100 | Windows 11 24H2 | Domain joined | 100% | Behind the authenticating proxy |
| W11-LAPTOP | Windows 11 24H2 | Entra joined | 125% | Physical, Wi-Fi, VPN client, used for sleep tests |

All test users are **standard users** (not local admins) unless a case says otherwise.

## How to run

1. Install the release on each machine: per-user installer (all machines) and, from F7, the MSI on W11-DOM-100.
2. On each machine run the automated checks as the test user:
   `powershell -ExecutionPolicy Bypass -File scripts\agent-smoke.ps1 -ExpectVersion X.Y.Z -Case <ID>`
   It appends a result block to `agent-smoke-results.md` on the desktop (install, autostart, watchdog, one agent running, version, signature, fresh health file, diagnose report).
3. Run the manual cases below and fill in the results table.
4. Put both in one file (template at the end) in the GitHub release or a Confluence page, then **Record** the test pass on the release with that link.

A FAIL in a P1 case blocks the release. A FAIL in a P2 case needs a written decision on the release (ship with known issue, or fix).

## Cases

| # | Case | Machines | How | Expected | P |
|---|---|---|---|---|---|
| 1 | Automated smoke | All | `agent-smoke.ps1` | All checks PASS | 1 |
| 2 | Fresh install as standard user | All | Run the company installer, no admin prompt | Installer reports success; PC appears on Devices within 5 min, Healthy | 1 |
| 3 | Upgrade in place | W11-ENTRA-150 | Install previous version, then this one (installer, and auto-update from F5 on the canary ring) | Same device row, no duplicate person, no data gap beyond 2 min | 1 |
| 4 | Activity accuracy | W11-ENTRA-150 | 10 min scripted: Excel 4 min, Chrome 4 min, idle 2 min | Timeline within 30 s per app; idle shown as idle | 1 |
| 5 | Scaling and multi-monitor | W10-ENTRA-150, W11-ENTRA-150 | Screenshots on for the test company; move a window across monitors | Screenshot covers the full desktop at the right size on both monitors | 1 |
| 6 | Wi-Fi late connect | W11-LAPTOP | Sign in with Wi-Fi off, work 5 min, turn Wi-Fi on | Agent runs offline, uploads the backlog within 2 min of connecting, no gap | 1 |
| 7 | Authenticating proxy | W11-DOM-100 | Proxy requires Windows auth; no direct route | Uploads succeed; diagnose shows the proxy route; no `PROXY_AUTH_REQUIRED` | 1 |
| 8 | VPN | W11-LAPTOP | Connect and disconnect the VPN during work | No data loss; at most one failed upload logged per switch | 2 |
| 9 | Sleep and resume | W11-LAPTOP | Work, close lid 15 min, open | Sleep not counted as active or idle; agent resumes within 1 min; `POWER` events in log | 1 |
| 10 | Lock and unlock | All | Win+L for 5 min | 5 min shown as locked/away; session events LOCK/UNLOCK on the timeline | 1 |
| 11 | Fast user switching | W11-ENTRA-150 | Sign in user A, switch to user B, work, switch back | Both users monitored separately; one agent per session; no mixed data | 1 |
| 12 | Sign out and shut down | W10-DOM-100 | Work, sign out; next day shut down | Last activity uploaded before exit (spool empty next start) | 1 |
| 13 | Agent killed | W10-ENTRA-150 | End task in Task Manager | Watchdog restarts it within 2 min; `WATCHDOG` in log | 1 |
| 14 | Server down | Any | Point at a stopped staging server for 30 min, then restore | Spool grows, nothing lost; backlog uploads after restore; tray shows "Offline since" | 1 |
| 15 | Rate limited | Any | Staging with a low `RL_*` limit | Agent backs off (`RATE_LIMITED`), recovers without loss | 2 |
| 16 | Tray icon and widget | W11-ENTRA-150 | Check tray status text; open the widget from the tray | Status matches reality; widget opens | 2 |
| 17 | Privacy settings | Any | Turn window titles off for the test company; add an excluded app | Within 15 min titles stop; excluded app never captured | 1 |
| 18 | Remote diagnostics | Any | Request diagnostics from the device drawer | Bundle downloadable within 10 min; no secrets inside | 2 |
| 19 | Uninstall | W10-DOM-100 | Run the uninstaller | Agent, Run key and watchdog task gone; device retired on the portal | 1 |
| 20 | AppLocker / WDAC | W11-DOM-100 | Default AppLocker rules plus the Techlogic publisher rule (F8 guide) | Agent runs; without the rule the installer reports `BLOCKED_BY_POLICY` | 2 |

## Results template

```markdown
# Test pass: agent X.Y.Z

Tester: <name>    Dates: <from> to <to>    Server: staging (<url>)

## Automated (agent-smoke.ps1)
<paste each machine's block from agent-smoke-results.md>

## Manual
| # | Case | Machine(s) | Result | Notes / evidence |
|---|---|---|---|---|
| 2 | Fresh install as standard user | all | PASS | |
| ... | | | | |

## Decision
- [ ] All P1 cases PASS
- [ ] P2 failures accepted in writing: <list or none>
- Approved for rollout above 10% by <name>, <date>
```
