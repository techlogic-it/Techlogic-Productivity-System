# Techlogic Productivity: deployment guide for IT

This page tells you what the agent is, what to allow, how to deploy it and how to check it works. It is also shown in the portal (Admin > Company enrolment key > IT deployment guide) with your server address and enrolment key filled in.

## 1. What gets installed

| Item | Value |
|---|---|
| Program | `ProductivityAgent.exe`, one self-contained file (.NET), about 50 MB |
| Publisher | Techlogic (Authenticode signed; the MSI is signed too) |
| Runs as | The signed-in user, no admin rights, no service, no driver |
| Per-machine install (MSI) | `C:\Program Files\Techlogic\Productivity\` |
| Per-user install (portal installer) | `%LOCALAPPDATA%\TechlogicProductivity\` |
| User data | `%LOCALAPPDATA%\TechlogicProductivity\` (state and queue encrypted with Windows DPAPI, logs) |
| Starts | At sign-in (Run key) plus a scheduled task that restarts it within 2 minutes if it stops |
| Network | Outbound HTTPS (443) only, to your server below. Nothing listens for inbound connections |

What it records: the app in use and for how long, idle and locked time, sign-in and sign-out times, and (only if your admins enable them) window titles and screenshots. It does not record keystrokes, message or document content, audio or webcam. A staff notice template is in the documentation pack (`docs/compliance/employee-monitoring-notice.md`); tell staff before you deploy.

## 2. Allow it through your security tools

### Firewall and proxy

Allow outbound HTTPS to:

| Host | Why |
|---|---|
| `<SERVER_URL>` | All agent traffic: enrolment, uploads, heartbeat, settings, agent download |
| `github.com`, `objects.githubusercontent.com` | Agent updates (only per-user installs update themselves) |

- An authenticating proxy is fine: the agent uses the system proxy and the user's Windows credentials (Kerberos / NTLM). If your proxy only allows named apps, allow `ProductivityAgent.exe` or the User-Agent `TechlogicProductivityAgent/*`.
- If you inspect TLS, the agent trusts the Windows certificate store, so your inspection root must be installed there (it normally is on managed PCs).

### AppLocker or WDAC

Create a **publisher rule** for publisher `Techlogic`, product `Techlogic Productivity` (or the file `ProductivityAgent.exe`), any version. A publisher rule keeps working across updates; a hash rule breaks on every release.

- The MSI installs under Program Files, which the AppLocker default rules already allow.
- The per-user installer runs from `%LOCALAPPDATA%`, which default rules block: add the publisher rule, or use the MSI.
- If the agent is blocked, the installer stops with `BLOCKED_BY_POLICY` and names this rule.

### Microsoft Defender and other antivirus

- Defender: no exclusion is needed for the signed agent. If SmartScreen or Defender flags a download, submit the file to Microsoft as a false positive and tell Techlogic support.
- Other antivirus (some flag the per-user `.bat` installer because it downloads a program and sets it to start at sign-in): allow-list the signed `ProductivityAgent.exe` by publisher, or deploy with the MSI instead of the `.bat`.
- Do not exclude whole folders; a publisher allow-list is enough.

## 3. Deploy

You need the server address and your company enrolment key (portal: Admin > Company enrolment key).

### Option A: Intune (recommended for Entra-joined PCs)

1. Download `TechlogicProductivity-X.Y.Z.msi` (ask Techlogic support, or from the release link they send).
2. Intune admin center > Apps > Windows > Add > **Line-of-business app**, upload the MSI.
3. Command-line arguments: `SERVER=<SERVER_URL> KEY=<ENROLMENT_KEY> /qn`
4. Assign as **Required** to a small pilot device group first, then all devices.
5. Each PC starts reporting when a user next signs in (the agent runs per user). Check the Devices page within the hour.

### Option B: Group Policy

1. Copy the MSI to a share readable by Domain Computers.
2. GPO > Computer Configuration > Policies > Software Settings > Software installation > New > Package, choose the MSI, **Assigned**.
3. Group Policy software installation cannot pass properties, so set the values with Group Policy Preferences > Windows Settings > Registry, key `HKLM\SOFTWARE\Policies\Techlogic\Productivity`:
   - `ServerUrl` (REG_SZ) = `<SERVER_URL>`
   - `EnrollmentKey` (REG_SZ) = `<ENROLMENT_KEY>`
4. Link the GPO to a pilot OU, reboot a test PC, sign in.

### Option C: Any RMM or script

```
msiexec /i TechlogicProductivity-X.Y.Z.msi SERVER=<SERVER_URL> KEY=<ENROLMENT_KEY> /qn /l*v %TEMP%\techlogic-msi.log
```

Exit code 0 is success, 3010 is success with a restart pending.

### Option D: Small sites without central management

Admin > Company enrolment key > **Download installer (.bat)**. The user runs it once; no admin rights needed. It installs per user and starts at sign-in.

### Shared PCs and multiple users

The MSI covers every user of the PC: each user gets their own agent and their own data, and appears as a separate person.

## 4. Check it works

1. Portal > **Devices**: the PC appears within 5 minutes of a user signing in, state **Healthy**.
2. Portal > People: the user appears with their Windows name.
3. On the PC, the notification-area icon shows "Connected" (if your admins left the icon on).
4. Something wrong? Open the device on the Devices page: the state explains the problem and what to do. Support can request diagnostics from there without disturbing the user.
5. On the PC, as the user: `"C:\Program Files\Techlogic\Productivity\ProductivityAgent.exe" --diagnose` tests configuration, network, proxy and server, and writes a report.

| Devices page state | Meaning |
|---|---|
| Healthy | Reporting normally |
| Never reported | Installed but never reached the server: check firewall, proxy, key |
| Not reporting | Was reporting, stopped during working hours |
| Offline (expected) | PC off or user signed out outside working hours |
| Degraded | Reporting, but with errors (for example frequent restarts) |
| Not monitored | Over the seat limit or the user was removed in the portal |

## 5. Update and remove

- **Updates.** MSI installs: deploy the new MSI the same way (values are kept). Per-user installs update themselves after Techlogic tests each release.
- **Remove.** MSI: uninstall from Intune or GPO, or run `msiexec /x TechlogicProductivity-X.Y.Z.msi /qn`. Then retire the PCs on the Devices page (they also go Stale on their own). Per-user installs: Admin > **Download uninstaller (.bat)**.

## 6. Help

Techlogic support: send the device name and, if you can, the diagnose report or a diagnostics bundle (`ProductivityAgent.exe --bundle`, saved on the desktop; it contains no activity data, window titles, screenshots or keys).
