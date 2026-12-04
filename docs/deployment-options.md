# Deploying the agent: which installer (PT-115)

**Decision (4 Dec 2026):** where the customer has admin rights (their IT or an RMM tool), use the **admin installer**. Use the per-user installer only where nobody has admin rights.

Owner: OrbitSoft delivery (Kashif) for RMM set-up; customer IT for the run.

## The two installers

Both are downloaded from the portal: **Admin > Company enrolment key**.

| | Admin installer (recommended) | Per-user installer |
|---|---|---|
| File | `install-techlogic-productivity-all-users.bat` | `install-techlogic-productivity.bat` |
| Needs admin | Yes (asks for it, or runs silently via RMM with `/quiet`) | No |
| Installs for | Every Windows user on the PC | The signed-in user only |
| Where | `C:\Program Files\Techlogic\Productivity` + service `TechlogicProductivity` | `%LOCALAPPDATA%\TechlogicProductivity` |
| Staff can stop or remove it | No: files are read-only to them, "End task" is refused, uninstall needs admin | Yes (it restarts within a minute; the PC shows as silent if removed) |
| Blocked websites (Settings > Blocked websites) | Yes | No |
| Updates | Automatic once releases are signed (PT-114), by the service | Automatic once releases are signed (PT-114), by the agent |
| Data and history | Kept when replacing a per-user install | n/a |

## Running it

- **By hand:** right-click the admin installer, *Run as administrator*. It shows a success or failure message; details in `C:\ProgramData\TechlogicProductivity\admin-install.log`.
- **RMM / Intune / GPO:** run `install-techlogic-productivity-all-users.bat /quiet` as SYSTEM or an admin account. Exit code 0 = installed; anything else = failed (the reason is in the log and on the portal Devices page under recent installs).
- **MSI directly** (large estates): `msiexec /i TechlogicProductivity.msi SERVER=https://productivity.techlogicservices.co.uk KEY=<company key> /qn`. Same result without the clean-up of per-user copies.

## Checking a PC

- `sc query TechlogicProductivity` shows `RUNNING`.
- Portal Devices shows the PC as Healthy within a few minutes.
- As admin, `"C:\Program Files\Techlogic\Productivity\ProductivityAgent.exe" --service-once` applies the company policy once and prints what it did.

## Limits

- The protection stops ordinary staff, not a determined user with admin rights or special tools. Removing or stopping the agent still shows on the portal as a silent PC and raises the usual alert.
- Website blocking covers Edge, Chrome and Firefox. Other browsers should be removed or blocked by the customer's IT.
