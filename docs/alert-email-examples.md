# Alert email examples

Story E5 (PT-88). Plain-text version of every alert email, with sample data, for review by a non-technical reader. The HTML version has the same wording with a Techlogic header and a button. Generated from `backend/src/lib/alert-templates.js`; regenerate after changing a template.

**Reviewer:** tick each one when it is clear what happened and what to do.

## AGENT_SILENT

- [ ] Reviewed

**Subject:** Agent not reporting: Jane Smith, LAPTOP-0142 (Acme Ltd)

```text
The monitoring agent on Jane Smith, LAPTOP-0142 has stopped reporting during working hours, and the PC did not sign out or shut down cleanly.

Last contact: Mon 30 Nov, 10:00 GMT
Last error: The company proxy is refusing the agent.

Likely cause: Usually the PC lost its network connection, the agent was closed, or it was blocked by security software.

What to do:
1. Check the PC is switched on and connected to the network.
2. Ask the user to sign out of Windows and back in. This restarts the agent.
3. If it stops again, open the device page and download diagnostics, or contact Techlogic support.

Open the device: https://portal.example.com/portal/devices?device=dev-1

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## AGENT_NEVER_REPORTED

- [ ] Reviewed

**Subject:** Agent installed but never reported: Jane Smith, LAPTOP-0142 (Acme Ltd)

```text
LAPTOP-0142 was set up more than 2 working hours ago but has not sent any data yet.

Set up: Mon 30 Nov, 08:00 GMT

Likely cause: The installer may not have finished, the PC may be off, or a firewall or proxy is blocking it.

What to do:
1. Check the PC is on and the user is signed in.
2. Run the company installer again (Devices page, Download installer).
3. If it still does not report, ask your IT team to allow the Techlogic server through the firewall or proxy.

Open devices: https://portal.example.com/portal/devices

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## AGENT_DEGRADED

- [ ] Reviewed

**Subject:** Agent has a problem: Jane Smith, LAPTOP-0142 (Acme Ltd)

```text
The agent on Jane Smith, LAPTOP-0142 is running but something is going wrong.

Problem: The company proxy is refusing the agent.
Since: Mon 30 Nov, 09:00 GMT

Likely cause: The company proxy is refusing the agent.

What to do:
1. Ask your IT team to allow the Techlogic server through the proxy for signed-in users.
2. Activity is saved on the PC meanwhile and uploads once the problem is fixed.

Open the device: https://portal.example.com/portal/devices?device=dev-1

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## EMPLOYEE_NOT_MONITORED

- [ ] Reviewed

**Subject:** Not being monitored: Jane Smith, LAPTOP-0142 (Acme Ltd)

```text
Jane Smith is using LAPTOP-0142, but their activity is not being recorded.

Reason: Company seat limit reached

Likely cause: All licences are in use, so new people are turned away.

What to do:
1. Remove someone who has left (People page) to free a seat, or
2. ask Techlogic to raise your seat limit.

Open People: https://portal.example.com/portal/employees

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## SEAT_LIMIT_NEAR

- [ ] Reviewed

**Subject:** Licences almost used: Acme Ltd

```text
Acme Ltd is using 18 of 20 licences.

In use: 18 of 20

Likely cause: New people are turned away once every licence is in use.

What to do:
1. Remove people who have left (People page), or
2. ask Techlogic for more licences before you run out.

Open People: https://portal.example.com/portal/employees

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## SEAT_LIMIT_REACHED

- [ ] Reviewed

**Subject:** All licences in use: Acme Ltd

```text
Acme Ltd is using all 20 licences. New people will not be monitored.

In use: 18 of 20

Likely cause: Every licence is assigned.

What to do:
1. Remove people who have left (People page) to free a licence, or
2. ask Techlogic to raise your seat limit.

Open People: https://portal.example.com/portal/employees

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## STORAGE_FAILURE

- [ ] Reviewed

**Subject:** Screenshots are not being saved: Acme Ltd

```text
Screenshots for Acme Ltd cannot be stored.

Error: AccessDenied

Likely cause: The screenshot storage settings are wrong or the storage account is unavailable.

What to do:
1. Check the storage settings in Settings, Screenshots.
2. Contact Techlogic support if the settings look right.

Open settings: https://portal.example.com/portal/settings

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## AGENT_OUTDATED

- [ ] Reviewed

**Subject:** PCs on an old agent: Acme Ltd

```text
3 PC(s) at Acme Ltd are running an agent older than the minimum version.

Minimum version: win-0.9.0

Likely cause: Automatic updates have not reached these PCs.

What to do:
1. Run the latest company installer on the listed PCs.

Open devices: https://portal.example.com/portal/devices

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## CLOCK_SKEW

- [ ] Reviewed

**Subject:** PC clock is wrong: Jane Smith, LAPTOP-0142 (Acme Ltd)

```text
The clock on Jane Smith, LAPTOP-0142 is out by 15 minutes, so activity times may be wrong.

Likely cause: Windows time synchronisation is off or failing.

What to do:
1. On the PC: Settings, Time and language, Date and time, turn on "Set time automatically" and click "Sync now".

Open the device: https://portal.example.com/portal/devices?device=dev-1

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## COMPANY_COVERAGE_LOW

- [ ] Reviewed

**Subject:** Few PCs reporting today: Acme Ltd

```text
Only 5 of 10 expected PCs at Acme Ltd have reported by 11:00 today.

Likely cause: Possibly a network or proxy change, or a problem on our side.

What to do:
1. Check the Devices page for PCs marked Not reporting.
2. Contact Techlogic support if many PCs are affected.

Open devices: https://portal.example.com/portal/devices

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## PLATFORM_INCIDENT

- [ ] Reviewed

**Subject:** PLATFORM INCIDENT: 62% of devices silent

```text
Techlogic on-call: the platform health check has failed.

Detail: 62% of devices silent

Likely cause: Over 50% of devices are silent, or the readiness check is failing.

What to do:
1. Check /readyz, the jobs and the database.
2. Customer alerts are on hold until this is resolved.

Open the portal: https://portal.example.com/portal

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

## DEVICE_RECOVERED

- [ ] Reviewed

**Subject:** Resolved: Jane Smith, LAPTOP-0142 is reporting again (Acme Ltd)

```text
The earlier alert for Jane Smith, LAPTOP-0142 is resolved.

Problem: agent silent
Resolved: Mon 30 Nov, 11:10 GMT

Open the device: https://portal.example.com/portal/devices?device=dev-1

Need help? Reply to this email or contact Techlogic support at support@techlogicservices.co.uk.
```

