# Compliance templates (H5)

Starter documents a customer adapts before switching monitoring on. They are templates, not legal advice: the customer's DPO or legal adviser should review them.

| File | Who uses it | When |
|---|---|---|
| [employee-monitoring-notice.md](employee-monitoring-notice.md) | Customer HR, sent to staff | Before the agent is installed |
| [dpia-starter.md](dpia-starter.md) | Customer DPO | Before go-live; review yearly or when settings change |
| [retention-statement.md](retention-statement.md) | Customer DPO, privacy notice | Attach to the privacy notice |

Product controls that back these documents:

- Window titles on or off per company, overridable per team (Settings > Privacy and transparency; Team settings).
- Notification-area icon on or off per company (on by default).
- Screenshots off by default, per company and team, with excluded apps and title keywords (H6).
- Subject access: People > person > "Export all data (subject access)" produces a ZIP of activity events, daily summaries, session events, work-tracker tasks and the screenshot list. Every export is recorded in the access log (`EXPORT_SUBJECT_ACCESS`).
