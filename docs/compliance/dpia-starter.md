# DPIA starter: workplace activity monitoring

**Controller:** [Company name] | **Processor:** Techlogic (OrbitSoft platform) | **Owner:** [DPO] | **Date:** [date] | **Review:** yearly or when settings change

## 1. Processing

| Item | Detail |
|---|---|
| Data subjects | Employees and contractors using company Windows PCs |
| Data | App name, window title (if enabled), active / idle / locked times, sign-in and sign-out times, device name, Windows account and UPN; screenshots (if enabled); work-tracker tasks (if enabled) |
| Special category data | Not intended. Risk of incidental capture in window titles and screenshots (health, union, personal matters); see mitigations |
| Source | Agent on company PCs, uploads over HTTPS |
| Storage | UK / EU hosted database; screenshots in object storage [platform or company's own bucket] |
| Recipients | Company admins and managers (scoped by team); Techlogic support for fault fixing |

## 2. Necessity and proportionality

- Purpose: [fill in].
- Lawful basis: legitimate interests; a legitimate interests assessment is attached as [ref].
- Less intrusive options considered: [e.g. self-reported timesheets; titles off; screenshots off].
- Staff informed via the monitoring notice before go-live; tray icon visible.

## 3. Risks and mitigations

| Risk | Likelihood / impact | Mitigation in product | Residual |
|---|---|---|---|
| Window titles reveal personal or sensitive content | Medium / Medium | Titles can be off per company or team; server drops titles when off | [ ] |
| Screenshots capture banking, health or HR content | Medium / High | Off by default; excluded apps and keywords skip the capture; 30-day deletion | [ ] |
| Covert monitoring | Low / High | Tray icon on by default; notice template | [ ] |
| Excessive access by managers | Medium / Medium | Role and team scoping; every view and export logged | [ ] |
| Data kept too long | Low / Medium | Raw events deleted after 90 days, screenshots after 30 | [ ] |
| Breach of stored data | Low / High | HTTPS in transit, encrypted at rest, agent tokens hashed, local spool encrypted with Windows DPAPI | [ ] |
| Subject access request cannot be met | Low / Medium | One-click export ZIP per person, logged | [ ] |

## 4. Sign-off

| Role | Name | Decision | Date |
|---|---|---|---|
| DPO | | | |
| Data owner | | | |
