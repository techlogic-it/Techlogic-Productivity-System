# Email setup (Brevo)

Story E1 (PT-83). All product email (invites, password resets, digests, alerts) goes through an outbox table and is delivered by Brevo.

## How it works

1. Code calls `sendEmail()` (`backend/src/lib/email.js`). It writes the email to `EmailOutbox` and returns at once; a web request never waits on email.
2. A job delivers due emails every 30 s through Brevo's transactional API.
3. Provider errors (5xx, 429, timeouts) are retried 4 times, waiting 1, 3, 9 and 27 minutes, so an outage of about 40 minutes loses nothing. Each row is claimed before sending, so it goes out once even with several server instances.
4. A permanent error (4xx, for example an unverified sender) marks the row `FAILED` with the reason in `lastError`.
5. With no key set, emails are written to the server log and nothing fails (local development).

## Environment (Railway variables only, never in the repo)

| Variable | Example | Notes |
|---|---|---|
| `BREVO_API_KEY` | `xkeysib-...` | Brevo, SMTP & API, API keys. Required to send |
| `MAIL_FROM` | `alerts@alerts.techlogicservices.co.uk` | Must be a verified sender in Brevo. `Name <address>` also accepted |
| `MAIL_FROM_NAME` | `Techlogic Productivity` | Display name |
| `MAIL_REPLY_TO` | `support@techlogicservices.co.uk` | Where replies go |
| `RESEND_API_KEY` | | Optional fallback, used only when `BREVO_API_KEY` is not set |
| `PORTAL_URL` | `https://productivity.techlogicservices.co.uk` | Base of the links in invite and password-reset emails (falls back to `FRONTEND_URL`) |

## Email log (E7)

Every email is logged in `EmailLog`, one row per recipient: template (`invite`, `password-reset`, `digest-daily`, `alert:AGENT_SILENT`, ...), company, related alert, Brevo message id and status (`QUEUED`, `SENT` once Brevo accepts it, `FAILED`, or `LOGGED` in log mode). Techlogic staff search it in the portal under **Email log**. Invites and password resets are emailed; the portal still shows the link as a fallback.

The server logs `[email] provider: brevo` at startup when configured.

## Sending domain

Recommended (open decision in the plan): a dedicated subdomain `alerts.techlogicservices.co.uk`, so alert reputation is separate from the CRM.

1. Brevo, Senders, Domains and dedicated IPs: add the domain.
2. Add the DNS records Brevo shows: the Brevo verification TXT, the DKIM record(s), and include Brevo in SPF (`v=spf1 include:spf.brevo.com ~all`, merged with any existing SPF record for that name).
3. Add DMARC for the domain, starting with monitoring: `_dmarc.alerts` TXT `v=DMARC1; p=none; rua=mailto:dmarc@techlogicservices.co.uk`. Move to `p=quarantine` once reports are clean.
4. Wait for Brevo to show the domain as authenticated, then add the sender address.

## Check it works

- Portal, Settings, **Send test email**: arrives within a minute. In the received message, the headers should show `spf=pass` and `dkim=pass`.
- Failed emails: `SELECT subject, attempts, "lastError" FROM "EmailOutbox" WHERE status = 'FAILED' ORDER BY "createdAt" DESC;`

## Bounces and spam reports (E8)

1. Set `BREVO_WEBHOOK_SECRET` (a long random string) in Railway.
2. Brevo, Transactional, Settings, Webhook, add: URL `https://<api host>/api/webhooks/brevo?token=<BREVO_WEBHOOK_SECRET>`, events Delivered, Soft bounce, Hard bounce, Invalid email, Spam, Blocked, Error.
3. Each event updates that recipient's `EmailLog` row (DELIVERED, SOFT_BOUNCE, HARD_BOUNCE, SPAM, BLOCKED, FAILED). A late "delivered" never overwrites a bounce.
4. A hard bounce or invalid address is flagged in `EmailBounce`, shown to company admins on the portal's **Notifications** page, and the company's other admins get one email about it. An admin clears the flag after fixing the address.

Test: send a test alert to a made-up address at a real domain; within a few minutes the Email log shows Hard bounce and the Notifications page shows the warning.

## Teams or Slack channel for on-call (E10)

| Variable | Notes |
|---|---|
| `TEAMS_WEBHOOK_URL` | Teams: in the on-call channel, Workflows, "Post to a channel when a webhook request is received", copy the URL. A legacy incoming webhook URL also works |
| `SLACK_WEBHOOK_URL` | Slack incoming webhook for the on-call channel |
| `CHAT_ALERT_TYPES` | Alert types to post, comma-separated. Default `PLATFORM_INCIDENT,STORAGE_FAILURE`; add e.g. `AGENT_SILENT` to see every silent PC |

Posts go out when the alert is first sent (and on each reminder), even if no email address is set. Failures are retried twice and logged as `[chat]`. Customers never see these channels.

## Alert recipients (E2)

| Variable | Used for |
|---|---|
| `PROVIDER_ALERT_EMAIL` | E4: Techlogic support distribution address for the rules marked support, for every company. Takes priority over `TECHLOGIC_SUPPORT_EMAIL` |
| `TECHLOGIC_SUPPORT_EMAIL` | Techlogic support copy of AGENT_SILENT, AGENT_NEVER_REPORTED, STORAGE_FAILURE, AGENT_OUTDATED, COMPANY_COVERAGE_LOW; also the support address shown in emails (`SUPPORT_EMAIL` overrides that) |
| `TECHLOGIC_ACCOUNTS_EMAIL` | Account owner copy of SEAT_LIMIT_NEAR and SEAT_LIMIT_REACHED |
| `OPS_SUMMARY_EMAIL` | E9: the 08:30 UK daily operations summary (working days). Falls back to `PROVIDER_ALERT_EMAIL`, then `TECHLOGIC_SUPPORT_EMAIL`. Comma-separated list allowed |
| `TECHLOGIC_ONCALL_EMAIL` | PLATFORM_INCIDENT (falls back to the support address) |

**Recipients and preferences (E4).** Per company and rule, the admin picks which roles get it (Admins, Managers, Department managers; a department manager only hears about PCs and people in their own department) plus extra addresses, on the portal's **Notifications** page. Each user can turn off non-critical rules there, or with the one-click link in every alert email (signed with `UNSUBSCRIBE_SECRET`, else `PORTAL_JWT_SECRET`). Critical rules (AGENT_SILENT, AGENT_NEVER_REPORTED, SEAT_LIMIT_REACHED, STORAGE_FAILURE, PLATFORM_INCIDENT) cannot be turned off. Each company can have its own Techlogic account owner address (Companies, Company details), used instead of `TECHLOGIC_ACCOUNTS_EMAIL`.

By default, company admins (active ORG_ADMIN portal users) get the company's alerts. Companies can turn rules off, change thresholds and add extra recipients through `GET/PUT /api/portal/monitoring/alert-rules`; PLATFORM_INCIDENT cannot be changed.
