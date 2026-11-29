# Customer communication: agent reliability fixes

Story I6 (PT-52). Owner: Techlogic account owner. Goal: every active customer gets their gap report and the first update within 5 working days of the remediation plan being approved, then a short weekly update until Release 2 ships.

## Steps

1. **Run the gap report (read-only)** on production, with a provider account's database access:
   ```
   cd backend
   node scripts/i6-gap-report.js            # last 30 days, all active companies
   node scripts/i6-gap-report.js --org <id> # one company
   ```
   It writes one Markdown file per company and `all-findings.csv` to `backend/gap-reports/<date>/`. Do not commit these: they contain customer staff names.
2. **Review each company's report** before sending. Remove anything you cannot explain, and check that the "PCs not seen" list is not just people on leave.
3. **Send the first email** using [`first-email.md`](first-email.md). Fill every `[placeholder]`. Attach the company's report, or paste its summary table.
4. **Log it** on the customer's record: date sent, who to, and the PCs they were asked to act on.
5. **Weekly update** every [day] using [`weekly-update.md`](weekly-update.md) until Release 2 is live for that customer. Re-run the report each week, so the numbers show progress.
6. **Stop** the weekly updates once Release 2 is installed and the gap report is clean for two weeks in a row; send the closing note at the end of `weekly-update.md`.

## Rules

- Send from a named person, not a no-reply address.
- Use the customer's own words for their people and PCs (names from the report).
- Do not promise dates that are not in the release plan. If a date moves, say so in the next weekly update.
- Never send the CSV to a customer: it covers all companies.
- Keep reports inside OrbitSoft-approved storage; they contain personal data (staff names).

## Tracking

| Company | Report run | First email sent | Contact | Actions asked | Weekly updates | Closed |
|---|---|---|---|---|---|---|
| | | | | | | |
