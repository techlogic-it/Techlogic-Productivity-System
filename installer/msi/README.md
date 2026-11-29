# Per-machine MSI (F7)

For customers who deploy with Intune, Group Policy or another RMM. Small customers without central management keep using the per-user installer from the portal.

## Install

```
msiexec /i TechlogicProductivity-X.Y.Z.msi SERVER=https://productivity.techlogicservices.co.uk KEY=<company enrolment key> /qn
```

| Property | Required | Meaning |
|---|---|---|
| `SERVER` | Yes (first install) | Backend URL |
| `KEY` | Yes (first install) | Company enrolment key from the portal (Admin > Enrolment keys). Not written to the MSI log |
| `CLAIM` | No | Claim code to bind the PC to a pre-created person |

Upgrades: install the newer MSI with no properties; the existing values are kept. Pass new values to change them.

## What it does

- Installs `C:\Program Files\Techlogic\Productivity\ProductivityAgent.exe` (allowed by AppLocker default rules; signed by Techlogic for publisher rules).
- Writes `ServerUrl`, `EnrollmentKey`, `ClaimCode` to `HKLM\SOFTWARE\Techlogic\Productivity`. Group Policy can override them under `HKLM\SOFTWARE\Policies\Techlogic\Productivity`.
- `HKLM\...\Run\TechlogicProductivity` starts the agent for every user at sign-in.
- Scheduled task `TechlogicProductivity Logon` (Users group, at logon after 1 minute, then every minute) runs the watchdog: starts the agent if it is not running, restarts it if frozen.
- Each user's state, spool and logs: `%LOCALAPPDATA%\TechlogicProductivity` (DPAPI-encrypted per user). Every user of a shared PC is monitored separately.
- Auto-update (F5) does not apply: the folder is not user-writable. Deploy new MSIs from Intune / GPO.

## Uninstall

`msiexec /x TechlogicProductivity-X.Y.Z.msi /qn` closes running agents and removes the exe, task, Run key and HKLM values. Device retirement on the portal is not automatic for per-machine uninstalls (each user's token is encrypted for that user and the uninstaller runs as SYSTEM): the devices go Stale and are cleaned up by the stale-device job, or retire them on the Devices page.

## Build

```
dotnet build installer/msi -c Release -p:AgentExe=<signed ProductivityAgent.exe> -p:ProductVersion=X.Y.Z
```

CI (`release-agent.yml`) builds and signs it on every `agent-vX.Y.Z` tag and attaches it to the GitHub release.
