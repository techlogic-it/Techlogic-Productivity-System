import { normaliseSites, BLOCKING_MODES } from '../lib/site-blocking.js';
import { findUncategorised } from '../lib/uncategorised.js';
import { OUTSIDE_HOURS_MODES } from '../lib/outside-hours.js';
import crypto from 'crypto';
import { Router } from 'express';
import asyncHandler from 'express-async-handler';

import { buildSubjectAccessExport } from '../lib/subject-access.js';
import { requestBundle } from '../lib/diagnostics.js';
import prisma from '../prisma.js';
import { markOrgDirtyOnSuccess } from '../lib/rollup-queue.js';
import { DEACTIVATION, deactivationData, REACTIVATION_DATA } from '../lib/employee-status.js';
import { openWhere, resolveNotMonitored, summarise } from '../lib/not-monitored.js';
import { authenticatePortal, requirePortalRole, scopeFor, blockReadOnlyProvider, isProviderRole } from '../middleware/portal-auth.js';
import {
  dateOnly,
  weightForCategory,
  getMonitoringSettings,
  resolveClassification,
  effectiveClassification,
  officeConfig,
  officeConfigFor,
  localTimeInfo,
  aggregateHeatmapBuckets,
  employeesWithNoActivity,
  localDate,
} from '../lib/monitoring-rollup.js';
import { generateAgentToken, hashAgentToken } from '../middleware/agent-auth.js';
import { sendDigest, emailConfigured } from '../lib/digests.js';
import { sendEmail } from '../lib/email.js';
import { DEFAULT_RULES, rulesFor } from '../lib/alerts.js';
import { acknowledgeAlert } from '../lib/alert-lifecycle.js';
import { stateMessage, errorMessage } from '../lib/health-messages.js';
import { isOutdated, CURRENT_AGENT_VERSION } from '../lib/gap-report.js';
import { gapPeriods, subtractCovered, coveragePct, localMidnightUtc, localDayWindow, GAP_LABEL } from '../lib/data-gaps.js';
// PT-103: one every 30 s for 24 h; far above any real interval.
const MAX_SCREENSHOTS_PER_DAY = 2880;
import { validateSnooze, REASON_LABEL, ukBankHolidays, HOLIDAY_CALENDARS } from '../lib/snooze.js';
import { coverageOverview } from '../lib/coverage.js';
import { parseRoles } from '../lib/notification-prefs.js';
import { alertOrgScope, alertWhere, listAlerts } from '../lib/alerts-view.js';
import { liveStatus, latestSessionByEmployee } from '../lib/live-status.js';
import { attendanceForDay } from '../lib/attendance.js';
import { attendanceRows, attendanceCsv } from '../lib/attendance-report.js';
import { presenceBoard, latestEventByEmployee, classifierFor } from '../lib/presence.js';
import { validateRange, startRecompute, runWithProgress } from '../lib/recompute.js';
import { bouncesForCompany } from '../lib/email-events.js';
import { cleanupSuggestions, mergeDevices } from '../lib/device-cleanup.js';

// D5: states that need someone to act.
const ATTENTION_STATES = new Set(['SILENT', 'DEGRADED', 'NOT_MONITORED', 'NEVER_REPORTED']);
const HEALTH_SELECT = {
  healthState: true, healthStateSince: true, lastHeartbeatAt: true, lastUploadAt: true, spoolCount: true,
  spoolOldestAt: true, lastErrorType: true, lastErrorMessage: true, lastErrorAt: true, processRestarts: true,
  sessionState: true, clockSkewSec: true, reportedState: true,
};
function healthView(h, device) {
  const state = h?.healthState || (device.status === 'ACTIVE' ? null : device.status);
  const msg = state ? stateMessage(state) : null;
  return {
    state,
    since: h?.healthStateSince ?? null,
    label: msg?.text ?? 'Not checked yet',
    action: msg?.action ?? null,
    needsAttention: ATTENTION_STATES.has(state),
    lastHeartbeatAt: h?.lastHeartbeatAt ?? null,
    lastUploadAt: h?.lastUploadAt ?? null,
    spoolCount: h?.spoolCount ?? 0,
    spoolOldestAt: h?.spoolOldestAt ?? null,
    lastErrorType: h?.lastErrorType ?? null,
    lastErrorAt: h?.lastErrorAt ?? null,
    lastError: errorMessage(h?.lastErrorType),
    restarts: h?.processRestarts ?? 0,
    sessionState: h?.sessionState ?? null,
    outdated: device.agentVersion ? isOutdated(device.agentVersion) : false,
  };
}
import { signedScreenshotUrls, screenshotsAvailableFor, storageStatusFor } from '../lib/screenshots.js';

const router = Router();
router.use(authenticatePortal);
router.use(blockReadOnlyProvider); // PROVIDER_VIEWER may read but never write
// G8: classification or office-hour changes recompute that company's recent days.
router.use(['/apps/classify', '/org-categories', '/title-rules', '/settings', '/group-settings'],
  markOrgDirtyOnSuccess((req) => req.portalUser?.organisationId || req.body?.organisationId || req.query?.organisationId));

// Product dashboard reads. Tenant isolation comes from scopeFor() on every query
// — this is the parallel of the internal monitoring.js dashboard plane, but
// authenticated by PortalUser and scoped to the caller's org/group. The internal
// (Entra) routes are untouched.

// MonitoredDevice has no groupId column, so a group admin's device view is scoped
// via its employees instead of a direct groupId filter.
function deviceWhere(portalUser) {
  const s = scopeFor(portalUser);
  if (s.groupId !== undefined) {
    const { groupId, ...rest } = s;
    return { ...rest, employees: { some: { groupId } } };
  }
  return s;
}

async function logAccess(portalUser, action, extra = {}) {
  await prisma.monitoringAccessLog.create({
    data: {
      portalUserId: portalUser.id,
      organisationId: portalUser.organisationId ?? extra.organisationId ?? null,
      action,
      targetEmployeeId: extra.targetEmployeeId ?? null,
      meta: extra.meta ?? undefined,
    },
  });
}

// ── Reads ────────────────────────────────────────────────────────────────────

// Lets a provider narrow a report to ONE of their companies via ?organisationId
// (validated against what they may reach). Returns the org id to pin to, or null
// (no filter — provider sees all their companies; non-providers are already
// pinned by scopeFor and can't widen).
function providerOrgScope(req) {
  const u = req.portalUser;
  const want = req.query.organisationId;
  if (!want) return null;
  if (u.role === 'PROVIDER_ADMIN') return want;
  if (u.role === 'PROVIDER_SUPPORT' || u.role === 'PROVIDER_VIEWER') {
    return (u.assignedOrgIds || []).includes(want) ? want : null;
  }
  return null;
}

router.get(
  '/summary',
  asyncHandler(async (req, res) => {
    const { fromDate, toDate, employeeId } = req.query;
    const where = { ...scopeFor(req.portalUser) };
    if (employeeId) where.employeeId = employeeId;
    const orgPick = providerOrgScope(req);
    if (orgPick) where.organisationId = orgPick; // provider drilling into one company
    // Department filter — only for company-wide roles (never widens a scoped view).
    if (req.query.groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) {
      where.groupId = req.query.groupId;
    }
    if (fromDate || toDate) {
      where.summaryDate = {};
      if (fromDate) where.summaryDate.gte = dateOnly(fromDate);
      if (toDate) where.summaryDate.lte = dateOnly(toDate);
    }

    const summaries = await prisma.activitySummary.findMany({
      where,
      include: { employee: { select: { id: true, displayName: true, upn: true } } },
      orderBy: { summaryDate: 'asc' },
    });

    const perEmployee = new Map();
    const total = { activeSec: 0, idleSec: 0, productiveSec: 0, neutralSec: 0, nonProductiveSec: 0, overtimeSec: 0, overtimeProductiveSec: 0, noDataSec: 0, lockedSec: 0 };
    for (const s of summaries) {
      total.activeSec += s.activeSec; total.idleSec += s.idleSec;
      total.productiveSec += s.productiveSec; total.neutralSec += s.neutralSec;
      total.nonProductiveSec += s.nonProductiveSec;
      total.overtimeSec += s.overtimeSec || 0; total.overtimeProductiveSec += s.overtimeProductiveSec || 0;
      total.noDataSec += s.noDataSec || 0;
      total.lockedSec += s.lockedSec || 0; // away: locked or asleep (never tracked time)

      const key = s.employeeId;
      if (!perEmployee.has(key)) {
        perEmployee.set(key, {
          employeeId: key,
          displayName: s.employee?.displayName || s.employee?.upn || 'Unknown',
          activeSec: 0, idleSec: 0, productiveSec: 0, neutralSec: 0, nonProductiveSec: 0, overtimeSec: 0, overtimeProductiveSec: 0, noDataSec: 0, lockedSec: 0,
        });
      }
      const e = perEmployee.get(key);
      e.activeSec += s.activeSec; e.idleSec += s.idleSec;
      e.productiveSec += s.productiveSec; e.neutralSec += s.neutralSec;
      e.nonProductiveSec += s.nonProductiveSec;
      e.overtimeSec += s.overtimeSec || 0; e.overtimeProductiveSec += s.overtimeProductiveSec || 0;
      e.noDataSec += s.noDataSec || 0;
      e.lockedSec += s.lockedSec || 0;
    }

    const withPct = (row) => {
      // Productivity = productive ÷ all tracked office time (active + idle), so
      // idle time counts against it (a lot of idle ⇒ lower productivity).
      const present = (row.activeSec || 0) + (row.idleSec || 0);
      return {
        ...row,
        productivityPct: present > 0 ? Math.round((row.productiveSec / present) * 100) : 0,
        // How much of ACTIVE time was productive (focus while at the keyboard).
        activeProductivityPct: row.activeSec > 0 ? Math.round((row.productiveSec / row.activeSec) * 100) : 0,
        // Of the overtime worked, how much was productive.
        overtimePct: row.overtimeSec > 0 ? Math.round((row.overtimeProductiveSec / row.overtimeSec) * 100) : 0,
        // G12: share of office time the agent was reporting. Gaps are never in
        // the productivity % (they have no tracked time). null = nothing to measure.
        coveragePct: coveragePct(present, row.noDataSec),
      };
    };

    if (employeeId) await logAccess(req.portalUser, 'VIEW_EMPLOYEE', { targetEmployeeId: employeeId });

    res.json({
      total: withPct(total),
      employees: [...perEmployee.values()].map(withPct).sort((a, b) => b.activeSec - a.activeSec),
      days: summaries,
    });
  }),
);

// Minutes-since-midnight → "HH:mm".
function fmtMins(min) {
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// GET /late-report — per-person late-arrival summary over a date range. "Late" =
// the first activity of a working day starts after the company's office-start.
router.get(
  '/late-report',
  asyncHandler(async (req, res) => {
    const empWhere = { ...scopeFor(req.portalUser), isActive: true };
    const orgPick = providerOrgScope(req);
    if (orgPick) empWhere.organisationId = orgPick;
    if (req.query.groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) {
      empWhere.groupId = req.query.groupId;
    }
    const employees = await prisma.monitoredEmployee.findMany({
      where: empWhere,
      select: { id: true, displayName: true, upn: true, organisationId: true, groupId: true },
    });
    if (employees.length === 0) return res.json({ rows: [] });

    // Date window (default last 7 days), as UTC midnights.
    const end = req.query.toDate ? dateOnly(req.query.toDate) : dateOnly(new Date());
    const start = req.query.fromDate ? dateOnly(req.query.fromDate) : new Date(end);
    if (!req.query.fromDate) start.setUTCDate(start.getUTCDate() - 6);
    const days = [];
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) days.push(new Date(d));
    if (days.length === 0 || days.length > 92) return res.status(400).json({ error: 'Pick a range of up to ~3 months.' });

    // Office config per (org, team), cached — drives office-start, working days,
    // timezone. A team's own hours override its company's.
    const cfgCache = new Map();
    const cfgFor = async (orgId, groupId) => {
      const key = `${orgId || '__none__'}|${groupId || ''}`;
      if (!cfgCache.has(key)) cfgCache.set(key, await officeConfigFor(orgId, groupId));
      return cfgCache.get(key);
    };

    const rows = [];
    for (const emp of employees) {
      const cfg = await cfgFor(emp.organisationId, emp.groupId);
      let worked = 0, late = 0, totalLate = 0, worst = 0, totalArrival = 0;
      const dayList = []; // every worked day: when they started, and how late
      for (const day of days) {
        const dayEnd = new Date(day); dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
        const first = await prisma.activityEvent.findFirst({
          where: { employeeId: emp.id, isIdle: false, startTime: { gte: day, lt: dayEnd } },
          orderBy: { startTime: 'asc' },
          select: { startTime: true },
        });
        if (!first) continue;
        const { dayNum, minutesOfDay } = localTimeInfo(first.startTime, cfg.timezone);
        if (!cfg.days.has(dayNum)) continue; // non-working day → ignore
        worked += 1;
        totalArrival += minutesOfDay;
        const lateBy = minutesOfDay - cfg.startMin;
        if (lateBy > 0) { late += 1; totalLate += lateBy; worst = Math.max(worst, lateBy); }
        dayList.push({ date: day.toISOString().slice(0, 10), start: fmtMins(minutesOfDay), lateBy: Math.max(0, lateBy) });
      }
      if (worked === 0) continue;
      rows.push({
        employeeId: emp.id,
        displayName: emp.displayName || emp.upn || 'Unnamed',
        officeStart: fmtMins(cfg.startMin),
        worked, late,
        onTimePct: Math.round(((worked - late) / worked) * 100),
        avgStart: fmtMins(Math.round(totalArrival / worked)), // typical start time
        avgLateMin: late ? Math.round(totalLate / late) : 0,
        worstLateMin: worst,
        days: dayList, // per-day start timestamps
      });
    }
    rows.sort((a, b) => b.late - a.late || b.avgLateMin - a.avgLateMin);
    await logAccess(req.portalUser, 'VIEW_LATE_REPORT', {});
    res.json({ rows });
  }),
);

// GET /no-activity?fromDate=&toDate=[&groupId=] — employees with at least one
// working day in range where NOTHING was logged at all (not even idle time) —
// as opposed to /late-report, which only looks at days they did show up.
// Zero-row days mean either they were off, or the agent/installer on their PC
// has a problem; "last seen" is the hint for telling those two apart. Reads
// ActivitySummary (same table /summary uses) rather than raw events — a
// summary row only ever exists for a day that had ≥1 event, and it's kept
// fresh by the 5-minute rollup, so this is both cheap and current.
router.get(
  '/no-activity',
  asyncHandler(async (req, res) => {
    const empWhere = { ...scopeFor(req.portalUser), isActive: true };
    const orgPick = providerOrgScope(req);
    if (orgPick) empWhere.organisationId = orgPick;
    if (req.query.groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) {
      empWhere.groupId = req.query.groupId;
    }
    const employees = await prisma.monitoredEmployee.findMany({
      where: empWhere,
      select: { id: true, displayName: true, upn: true, organisationId: true, groupId: true, createdAt: true, primaryDevice: { select: { health: { select: { healthState: true } } } } },
    });
    if (employees.length === 0) return res.json({ rows: [] });

    const end = req.query.toDate ? dateOnly(req.query.toDate) : dateOnly(new Date());
    const start = req.query.fromDate ? dateOnly(req.query.fromDate) : new Date(end);
    if (!req.query.fromDate) start.setUTCDate(start.getUTCDate() - 6);
    const dayCount = Math.round((end - start) / 86400000) + 1;
    if (dayCount < 1 || dayCount > 92) return res.status(400).json({ error: 'Pick a range of up to ~3 months.' });

    const empById = new Map(employees.map((e) => [e.id, e]));
    const missing = await employeesWithNoActivity(employees, start, end);
    const rows = missing.map((m) => ({
      ...m,
      displayName: empById.get(m.employeeId)?.displayName || empById.get(m.employeeId)?.upn || 'Unnamed',
      // G12: agent not reporting (a monitoring gap) vs a PC that reported but was not used.
      agentNotReporting: ['SILENT', 'NEVER_REPORTED', 'NOT_MONITORED', 'STALE'].includes(empById.get(m.employeeId)?.primaryDevice?.health?.healthState),
    })).sort((a, b) => b.missingCount - a.missingCount);

    await logAccess(req.portalUser, 'VIEW_NO_ACTIVITY_REPORT', {});
    res.json({ rows });
  }),
);

// GET /heatmap?employeeId=&fromDate=&toDate=  — one employee's day-of-week ×
// hour-of-day productivity grid, for the heatmap report + PDF export.
// GET /heatmap?groupId=&fromDate=&toDate=     — team report: a grid aggregated
// across every active member of the group, plus each member's own grid.
router.get(
  '/heatmap',
  asyncHandler(async (req, res) => {
    const { employeeId, groupId, fromDate, toDate } = req.query;
    if (!employeeId && !groupId) return res.status(400).json({ error: 'employeeId or groupId is required' });

    const end = toDate ? dateOnly(toDate) : dateOnly(new Date());
    const start = fromDate ? dateOnly(fromDate) : new Date(end);
    if (!fromDate) start.setUTCDate(start.getUTCDate() - 27); // default: last 4 weeks
    const rangeDays = Math.round((end - start) / 86400000) + 1;
    if (rangeDays < 1 || rangeDays > 92) return res.status(400).json({ error: 'Pick a range of up to ~3 months.' });
    const rangeEnd = new Date(end); rangeEnd.setUTCDate(rangeEnd.getUTCDate() + 1);

    let employees;
    if (employeeId) {
      const emp = await prisma.monitoredEmployee.findFirst({
        where: { id: employeeId, ...scopeFor(req.portalUser) },
        select: { id: true, displayName: true, upn: true, organisationId: true },
      });
      if (!emp) return res.status(404).json({ error: 'Employee not found in your scope' });
      employees = [emp];
    } else {
      const empWhere = { ...scopeFor(req.portalUser), isActive: true };
      // Same department-widening rule as /late-report: only company-wide roles
      // may target an explicit groupId — a GROUP_ADMIN/VIEWER is already pinned
      // to their own group by scopeFor, so their own query param is ignored.
      if (['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) {
        empWhere.groupId = groupId;
      }
      const orgPick = providerOrgScope(req);
      if (orgPick) empWhere.organisationId = orgPick;
      employees = await prisma.monitoredEmployee.findMany({
        where: empWhere,
        select: { id: true, displayName: true, upn: true, organisationId: true },
      });
      if (employees.length === 0) return res.json({ team: null, members: [] });
    }

    // Office timezone drives which local hour/day a segment falls in — cached
    // per org since a team report can (rarely) span employees in different
    // companies if a provider views a cross-org group filter.
    const cfgCache = new Map();
    const tzFor = async (orgId) => {
      const key = orgId || '__none__';
      if (!cfgCache.has(key)) cfgCache.set(key, officeConfig(await getMonitoringSettings(orgId)).timezone);
      return cfgCache.get(key);
    };

    const members = [];
    for (const emp of employees) {
      const events = await prisma.activityEvent.findMany({
        where: { employeeId: emp.id, startTime: { gte: start, lt: rangeEnd } },
        select: { startTime: true, endTime: true, isIdle: true, processName: true, windowTitle: true },
        take: 20000,
      });
      const { byProc, titleRules } = await effectiveClassification(emp.organisationId);
      const timezone = await tzFor(emp.organisationId);
      const buckets = aggregateHeatmapBuckets(events, timezone, { appMap: byProc, rules: titleRules });
      members.push({ employeeId: emp.id, displayName: emp.displayName || emp.upn || 'Unnamed', buckets });
    }

    const range = { fromDate: start.toISOString().slice(0, 10), toDate: end.toISOString().slice(0, 10) };

    if (employeeId) {
      await logAccess(req.portalUser, 'VIEW_HEATMAP', { targetEmployeeId: employeeId, meta: { fromDate, toDate } });
      return res.json({ employee: members[0], ...range });
    }

    // Team aggregate — sum every member's buckets into one combined grid.
    const teamMap = new Map();
    for (const m of members) {
      for (const b of m.buckets) {
        const key = `${b.dayNum}-${b.hour}`;
        const t = teamMap.get(key) || { dayNum: b.dayNum, hour: b.hour, activeSec: 0, productiveSec: 0 };
        t.activeSec += b.activeSec; t.productiveSec += b.productiveSec;
        teamMap.set(key, t);
      }
    }
    await logAccess(req.portalUser, 'VIEW_TEAM_HEATMAP', { meta: { groupId, fromDate, toDate } });
    res.json({ team: { buckets: [...teamMap.values()] }, members, ...range });
  }),
);

// Browsers are one process for every tab, so a per-process total would just say
// "Microsoft Edge" — label those rows by the window-title's first segment
// instead (e.g. "YouTube", "ChatGPT"), same convention as the single-day
// app/site breakdown on the employee page.
const BROWSER_PROCESSES = new Set(['MSEDGE.EXE', 'CHROME.EXE', 'FIREFOX.EXE', 'BRAVE.EXE', 'OPERA.EXE', 'IEXPLORE.EXE', 'ARC.EXE', 'VIVALDI.EXE']);

// GET /top-apps?employeeId=&fromDate=&toDate=            — one employee's
// app/site usage over a period, ranked by time.
// GET /top-apps?[groupId=]&fromDate=&toDate=              — company/department
// -wide, summed across every active member in scope (groupId narrows to one
// department; omitted, it's the caller's whole scope — same as /summary).
// Mirrors the employee page's client-side single-day breakdown, but aggregated
// server-side over a date range — a month of raw events is too much to ship to
// the browser for client-side aggregation the way a single day's is.
router.get(
  '/top-apps',
  asyncHandler(async (req, res) => {
    const { employeeId, groupId, fromDate, toDate } = req.query;

    const end = toDate ? dateOnly(toDate) : dateOnly(new Date());
    const start = fromDate ? dateOnly(fromDate) : new Date(end);
    if (!fromDate) start.setUTCDate(start.getUTCDate() - 29); // default: last 30 days
    const rangeDays = Math.round((end - start) / 86400000) + 1;
    if (rangeDays < 1 || rangeDays > 92) return res.status(400).json({ error: 'Pick a range of up to ~3 months.' });
    const rangeEnd = new Date(end); rangeEnd.setUTCDate(rangeEnd.getUTCDate() + 1);
    const range = { fromDate: start.toISOString().slice(0, 10), toDate: end.toISOString().slice(0, 10) };

    let employees;
    if (employeeId) {
      const emp = await prisma.monitoredEmployee.findFirst({
        where: { id: employeeId, ...scopeFor(req.portalUser) },
        select: { id: true, organisationId: true },
      });
      if (!emp) return res.status(404).json({ error: 'Employee not found in your scope' });
      employees = [emp];
    } else {
      const empWhere = { ...scopeFor(req.portalUser), isActive: true };
      // Same department-widening rule as /summary and /late-report: groupId is
      // optional here (unlike /heatmap's team mode, where it's mandatory), so
      // guard on it being present too, not just the role.
      if (groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) {
        empWhere.groupId = groupId;
      }
      const orgPick = providerOrgScope(req);
      if (orgPick) empWhere.organisationId = orgPick;
      employees = await prisma.monitoredEmployee.findMany({ where: empWhere, select: { id: true, organisationId: true } });
      if (employees.length === 0) return res.json({ apps: [], totalSec: 0, ...range });
    }

    // Classification (app catalogue + title rules) is per-org — cached since a
    // team report only ever touches one org in practice, but a provider's group
    // filter could theoretically span more than one.
    const classCache = new Map();
    const classFor = async (orgId) => {
      const key = orgId || '__none__';
      if (!classCache.has(key)) classCache.set(key, await effectiveClassification(orgId));
      return classCache.get(key);
    };

    const usage = new Map(); // label (lowercased) -> { label, sec, weightSec, categorySec }
    let totalSec = 0;
    for (const emp of employees) {
      const events = await prisma.activityEvent.findMany({
        where: { employeeId: emp.id, startTime: { gte: start, lt: rangeEnd }, isIdle: false },
        select: { processName: true, windowTitle: true, durationSec: true },
        take: 20000,
      });
      const { byProc, titleRules } = await classFor(emp.organisationId);
      for (const e of events) {
        const sec = e.durationSec || 0;
        if (!sec) continue;
        const proc = (e.processName || '').toUpperCase();
        const cls = resolveClassification(e.processName, e.windowTitle, byProc, titleRules);
        const label = (BROWSER_PROCESSES.has(proc) && e.windowTitle)
          ? (e.windowTitle.split(/\s[-–|]\s/)[0].trim() || cls.displayName || e.processName)
          : (cls.displayName || e.processName || 'Unknown');
        const key = label.toLowerCase();
        const row = usage.get(key) || { label, sec: 0, weightSec: {}, categorySec: {} };
        row.sec += sec;
        row.weightSec[cls.weight] = (row.weightSec[cls.weight] || 0) + sec;
        row.categorySec[cls.category] = (row.categorySec[cls.category] || 0) + sec;
        usage.set(key, row);
        totalSec += sec;
      }
    }

    const topKey = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1])[0]?.[0];
    const apps = [...usage.values()]
      .map((r) => ({
        label: r.label, sec: r.sec,
        weight: topKey(r.weightSec) || 'NEUTRAL',
        category: topKey(r.categorySec) || 'UNCATEGORISED',
        pct: totalSec ? Math.round((r.sec / totalSec) * 100) : 0,
      }))
      .sort((a, b) => b.sec - a.sec)
      .slice(0, 25);

    if (employeeId) await logAccess(req.portalUser, 'VIEW_TOP_APPS', { targetEmployeeId: employeeId, meta: { fromDate, toDate } });
    else await logAccess(req.portalUser, 'VIEW_TEAM_TOP_APPS', { meta: { groupId, fromDate, toDate } });

    res.json({ apps, totalSec, ...range });
  }),
);

router.get(
  '/devices',
  asyncHandler(async (req, res) => {
    const orgPick = providerOrgScope(req);
    const where = { ...deviceWhere(req.portalUser), ...(orgPick ? { organisationId: orgPick } : {}) };
    const devices = await prisma.monitoredDevice.findMany({
      where,
      orderBy: { lastSeenAt: 'desc' },
      include: {
        _count: { select: { events: true } },
        organisation: { select: { id: true, name: true } },
        employees: { select: { id: true, displayName: true, upn: true, isActive: true }, orderBy: { updatedAt: 'desc' } },
        owner: { select: { id: true, displayName: true, upn: true } },
        health: { select: HEALTH_SELECT },
      },
    });
    const out = devices.map((d) => {
      const { employees, owner, agentTokenHash, health, ...rest } = d; // never send token material to the browser
      const users = employees.map((e) => ({ id: e.id, name: e.displayName || e.upn || 'Unnamed', isActive: e.isActive }));
      return { ...rest, users, primaryEmployee: employees[0] || null, owner: owner ? { id: owner.id, name: owner.displayName || owner.upn || 'Unnamed' } : null, health: healthView(health, d) };
    });
    res.json(out);
  }),
);

// D5: counts for the nav badge and the "Needs attention" filter.
router.get(
  '/health/summary',
  asyncHandler(async (req, res) => {
    const orgPick = providerOrgScope(req);
    const rows = await prisma.monitoredDevice.findMany({
      where: { ...deviceWhere(req.portalUser), ...(orgPick ? { organisationId: orgPick } : {}), status: 'ACTIVE' },
      select: { health: { select: { healthState: true } } },
    });
    const byState = {};
    for (const r of rows) { const s = r.health?.healthState || 'UNKNOWN'; byState[s] = (byState[s] || 0) + 1; }
    const needsAttention = Object.entries(byState).filter(([s]) => ATTENTION_STATES.has(s)).reduce((n, [, c]) => n + c, 0);
    res.json({ needsAttention, byState, currentAgentVersion: CURRENT_AGENT_VERSION });
  }),
);

// D6: coverage today per company in the caller's scope, worst first. Provider
// support and viewer see only their assigned companies; company users see
// their own company.
router.get(
  '/health/overview',
  asyncHandler(async (req, res) => {
    const u = req.portalUser;
    let orgWhere;
    if (u.role === 'PROVIDER_ADMIN') orgWhere = {};
    else if (u.role === 'PROVIDER_SUPPORT' || u.role === 'PROVIDER_VIEWER') orgWhere = { id: { in: u.assignedOrgIds?.length ? u.assignedOrgIds : ['__none__'] } };
    else orgWhere = { id: u.organisationId || '__none__' };
    const pick = providerOrgScope(req);
    if (pick) orgWhere = { ...orgWhere, AND: [{ id: pick }] };
    res.json(await coverageOverview(orgWhere));
  }),
);

// F3: installer runs in the last 30 days, with whether the PC has reported since.
router.get(
  '/install-reports',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const orgId = req.portalUser.organisationId || req.query.organisationId || null;
    if (!orgId) return res.json([]);
    if (req.portalUser.organisationId && orgId !== req.portalUser.organisationId) return res.status(403).json({ error: 'Forbidden' });
    const reports = await prisma.installReport.findMany({
      where: { organisationId: orgId, createdAt: { gte: new Date(Date.now() - 30 * 86400_000) } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    // Latest report per PC; is there data from that PC since?
    const latest = new Map();
    for (const r of reports) if (!latest.has(r.deviceName.toUpperCase())) latest.set(r.deviceName.toUpperCase(), r);
    const devices = await prisma.monitoredDevice.findMany({
      where: { organisationId: orgId, deviceName: { in: [...new Set(reports.map((r) => r.deviceName))], mode: 'insensitive' } },
      select: { deviceName: true, lastSeenAt: true },
    });
    const seen = new Map();
    for (const d of devices) {
      const k = d.deviceName.toUpperCase();
      if (d.lastSeenAt && (!seen.get(k) || d.lastSeenAt > seen.get(k))) seen.set(k, d.lastSeenAt);
    }
    res.json([...latest.values()].map((r) => {
      const lastSeen = seen.get(r.deviceName.toUpperCase());
      const reporting = !!lastSeen && lastSeen >= r.createdAt;
      return {
        id: r.id, deviceName: r.deviceName, userName: r.userName, result: r.result, errorCode: r.errorCode,
        error: r.error, warnings: r.warnings, at: r.createdAt,
        status: r.result === 'failed' ? 'Install failed' : reporting ? 'Installed and reporting' : 'Installed, waiting for first data',
      };
    }));
  }),
);

// D5: one device's health and the last 30 days of history.
router.get(
  '/devices/:id/health',
  asyncHandler(async (req, res) => {
    const device = await prisma.monitoredDevice.findFirst({
      where: { id: req.params.id, ...deviceWhere(req.portalUser) },
      select: { id: true, organisationId: true, deviceName: true, status: true, agentVersion: true, lastSeenAt: true, health: { select: { ...HEALTH_SELECT, lastErrorMessage: true, osVersion: true, uptimeSec: true, proxyDetected: true } } },
    });
    if (!device) return res.status(404).json({ error: 'Device not found in your scope' });
    const events = await prisma.deviceHealthEvent.findMany({
      where: { deviceId: device.id, at: { gte: new Date(Date.now() - 30 * 86400_000) } },
      orderBy: { at: 'desc' },
      take: 300,
    });
    res.json({
      device: { id: device.id, organisationId: device.organisationId, deviceName: device.deviceName, agentVersion: device.agentVersion, lastSeenAt: device.lastSeenAt },
      health: { ...healthView(device.health, device), lastErrorMessage: device.health?.lastErrorMessage ?? null, osVersion: device.health?.osVersion ?? null, proxyDetected: device.health?.proxyDetected ?? false },
      history: events.map((e) => ({
        at: e.at, source: e.source, state: e.state,
        label: e.source === 'monitor' ? stateMessage(e.state).text : (e.detail?.lastErrorType ? errorMessage(e.detail.lastErrorType)?.text : `Agent reported ${e.state.toLowerCase()}${e.detail?.sessionState ? `, ${e.detail.sessionState}` : ''}`),
      })),
    });
  }),
);

// I4: remote diagnostics. Request (company admin, provider admin/support),
// list on the drawer, download (logged).
const DIAG_ROLES = new Set(['ORG_ADMIN', 'PROVIDER_SUPPORT', 'PROVIDER_ADMIN']);
const canDiagnose = (u) => DIAG_ROLES.has(u.role);

router.post(
  '/devices/:id/diagnostics',
  asyncHandler(async (req, res) => {
    if (!canDiagnose(req.portalUser)) return res.status(403).json({ error: 'Insufficient permissions' });
    const device = await prisma.monitoredDevice.findFirst({ where: { id: req.params.id, ...deviceWhere(req.portalUser) }, select: { id: true, organisationId: true } });
    if (!device) return res.status(404).json({ error: 'Device not found in your scope' });
    const r = await requestBundle({ device, portalUserId: req.portalUser.id });
    await logAccess(req.portalUser, 'REQUEST_DIAGNOSTICS', { organisationId: device.organisationId, meta: { deviceId: device.id, bundleId: r.id } });
    res.status(r.alreadyRequested ? 200 : 201).json(r);
  }),
);

router.get(
  '/devices/:id/diagnostics',
  asyncHandler(async (req, res) => {
    if (!canDiagnose(req.portalUser)) return res.json([]);
    const device = await prisma.monitoredDevice.findFirst({ where: { id: req.params.id, ...deviceWhere(req.portalUser) }, select: { id: true } });
    if (!device) return res.status(404).json({ error: 'Device not found in your scope' });
    res.json(await prisma.diagnosticBundle.findMany({
      where: { deviceId: device.id },
      orderBy: { requestedAt: 'desc' },
      take: 10,
      select: { id: true, status: true, requestedAt: true, uploadedAt: true, sizeBytes: true, expiresAt: true },
    }));
  }),
);

router.get(
  '/diagnostics/:bundleId/download',
  asyncHandler(async (req, res) => {
    if (!canDiagnose(req.portalUser)) return res.status(403).json({ error: 'Insufficient permissions' });
    const b = await prisma.diagnosticBundle.findUnique({ where: { id: req.params.bundleId } });
    const device = b && await prisma.monitoredDevice.findFirst({ where: { id: b.deviceId, ...deviceWhere(req.portalUser) }, select: { id: true, deviceName: true, organisationId: true } });
    if (!b || !device) return res.status(404).json({ error: 'Bundle not found in your scope' });
    if (b.status !== 'UPLOADED' || !b.data) return res.status(409).json({ error: 'The PC has not uploaded this bundle yet' });
    await logAccess(req.portalUser, 'DOWNLOAD_DIAGNOSTICS', { organisationId: device.organisationId, meta: { deviceId: device.id, bundleId: b.id } });
    const safe = (device.deviceName || 'device').replace(/[^\w.-]+/g, '_');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="diagnostics-${safe}-${b.uploadedAt.toISOString().slice(0, 16).replace(':', '')}.zip"`);
    res.send(Buffer.from(b.data));
  }),
);

// D5: health of a person's PC(s), for the banner on their page.
router.get(
  '/employees/:id/device-health',
  asyncHandler(async (req, res) => {
    const emp = await prisma.monitoredEmployee.findFirst({ where: { id: req.params.id, ...scopeFor(req.portalUser) }, select: { primaryDeviceId: true } });
    if (!emp) return res.status(404).json({ error: 'Employee not found in your scope' });
    if (!emp.primaryDeviceId) return res.json(null);
    const d = await prisma.monitoredDevice.findUnique({ where: { id: emp.primaryDeviceId }, select: { id: true, deviceName: true, status: true, agentVersion: true, health: { select: HEALTH_SELECT } } });
    res.json(d ? { id: d.id, deviceName: d.deviceName, ...healthView(d.health, d) } : null);
  }),
);

router.get(
  '/employees',
  asyncHandler(async (req, res) => {
    const where = { ...scopeFor(req.portalUser) };
    if (req.query.activeOnly === 'true') where.isActive = true;
    if (req.query.claimStatus) where.claimStatus = req.query.claimStatus;
    const employees = await prisma.monitoredEmployee.findMany({
      where,
      include: {
        group: { select: { id: true, name: true } },
        organisation: { select: { id: true, name: true } },
        primaryDevice: { select: { enrolledAt: true, lastSeenAt: true, deviceName: true, health: { select: { healthState: true, healthStateSince: true, sessionState: true, sessionStateSince: true, lastHeartbeatAt: true } } } },
      },
      orderBy: { displayName: 'asc' },
    });
    // C4: live status per person (Active, Idle, Locked, Signed out, Offline, Not reporting).
    const lastSession = await latestSessionByEmployee(prisma, employees.map((e) => e.id)).catch(() => new Map());
    res.json(employees.map((e) => {
      const { health, ...primaryDevice } = e.primaryDevice || {};
      return { ...e, primaryDevice: e.primaryDevice ? primaryDevice : null, live: liveStatus(health, lastSession.get(e.id)) };
    }));
  }),
);

// GET /employees/:id — a single employee's own identity (name, group, company).
// The employee detail page needs this independent of /summary or /timeline,
// since those come back empty on a day with no tracked activity and would
// otherwise leave the page with no name to show at all.
router.get(
  '/employees/:id',
  asyncHandler(async (req, res) => {
    const employee = await prisma.monitoredEmployee.findFirst({
      where: { id: req.params.id, ...scopeFor(req.portalUser) },
      include: {
        group: { select: { id: true, name: true } },
        organisation: { select: { id: true, name: true } },
      },
    });
    if (!employee) return res.status(404).json({ error: 'Employee not found in your scope' });
    res.json(employee);
  }),
);

// GET /employees/:id/export (H5): subject access. A ZIP of everything held
// about one person. Company admins and provider admin/support only; every
// export is written to the access log.
router.get(
  '/employees/:id/export',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    if (req.portalUser.role === 'PROVIDER_VIEWER') return res.status(403).json({ error: 'Insufficient permissions' });
    const inScope = await prisma.monitoredEmployee.findFirst({
      where: { id: req.params.id, ...scopeFor(req.portalUser) },
      select: { id: true, organisationId: true },
    });
    if (!inScope) return res.status(404).json({ error: 'Employee not found in your scope' });
    const result = await buildSubjectAccessExport(prisma, inScope.id);
    await logAccess(req.portalUser, 'EXPORT_SUBJECT_ACCESS', { organisationId: inScope.organisationId, targetEmployeeId: inScope.id, meta: result.counts });
    const day = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="subject-access-${inScope.id.slice(0, 8)}-${day}.zip"`);
    res.send(result.zip);
  }),
);

router.get(
  '/timeline',
  asyncHandler(async (req, res) => {
    const { employeeId, date } = req.query;
    if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });

    // Enforce scope: the employee must be visible to this caller.
    const inScope = await prisma.monitoredEmployee.findFirst({
      where: { id: employeeId, ...scopeFor(req.portalUser) },
      select: { id: true, organisationId: true },
    });
    if (!inScope) return res.status(404).json({ error: 'Employee not found in your scope' });

    const where = { employeeId };
    if (date) {
      const start = dateOnly(date);
      const end = new Date(start); end.setUTCDate(end.getUTCDate() + 1);
      where.startTime = { gte: start, lt: end };
    }

    const events = await prisma.activityEvent.findMany({
      where,
      orderBy: { startTime: 'desc' },
      take: 2000,
    });

    const { byProc, titleRules } = await effectiveClassification(inScope.organisationId);
    const resolved = events.map((e) => {
      const c = resolveClassification(e.processName, e.windowTitle, byProc, titleRules);
      return { ...e, resolvedDisplayName: c.displayName || e.processName, resolvedCategory: c.category, resolvedWeight: c.weight };
    });

    await logAccess(req.portalUser, 'VIEW_TIMELINE', { targetEmployeeId: employeeId, meta: { date } });
    res.json(resolved);
  }),
);

// G12: GET /timeline/gaps?employeeId=&date=YYYY-MM-DD. Periods of that local
// day when the person's PC was not reporting (hatched "No data" on the
// timeline), minus any time covered by uploaded activity.
router.get(
  '/timeline/gaps',
  asyncHandler(async (req, res) => {
    const { employeeId, date } = req.query;
    if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'employeeId and date (YYYY-MM-DD) are required' });
    const emp = await prisma.monitoredEmployee.findFirst({
      where: { id: employeeId, ...scopeFor(req.portalUser) },
      select: { id: true, organisationId: true, groupId: true, primaryDeviceId: true },
    });
    if (!emp) return res.status(404).json({ error: 'Employee not found in your scope' });
    const cfg = await officeConfigFor(emp.organisationId, emp.groupId);
    const fromMs = localMidnightUtc(date, cfg.timezone);
    const next = new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    const toMs = localMidnightUtc(next.toISOString().slice(0, 10), cfg.timezone);
    const summary = await prisma.activitySummary.findUnique({ where: { employeeId_summaryDate: { employeeId, summaryDate: new Date(`${date}T00:00:00Z`) } } });
    const tracked = (summary?.activeSec || 0) + (summary?.idleSec || 0);
    if (!emp.primaryDeviceId) return res.json({ gaps: [], noDataSec: summary?.noDataSec || 0, coveragePct: coveragePct(tracked, summary?.noDataSec) });
    const [inside, before, events] = await Promise.all([
      prisma.deviceHealthEvent.findMany({ where: { deviceId: emp.primaryDeviceId, source: 'monitor', at: { gte: new Date(fromMs), lt: new Date(toMs) } }, select: { at: true, state: true } }),
      prisma.deviceHealthEvent.findFirst({ where: { deviceId: emp.primaryDeviceId, source: 'monitor', at: { lt: new Date(fromMs) } }, orderBy: { at: 'desc' }, select: { at: true, state: true } }),
      prisma.activityEvent.findMany({ where: { employeeId, startTime: { gte: new Date(fromMs - 86400_000), lt: new Date(toMs) } }, select: { startTime: true, durationSec: true } }),
    ]);
    const covered = events.map((e) => { const s = new Date(e.startTime).getTime(); return { startMs: s, endMs: s + (e.durationSec || 0) * 1000 }; });
    const gaps = subtractCovered(gapPeriods([...(before ? [before] : []), ...inside], fromMs, toMs), covered)
      .map((g) => ({ start: new Date(g.startMs), end: new Date(g.endMs), state: g.state, label: GAP_LABEL }));
    res.json({ gaps, noDataSec: summary?.noDataSec || 0, coveragePct: coveragePct(tracked, summary?.noDataSec) });
  }),
);

// C4: GET /timeline/sessions?employeeId=&date=YYYY-MM-DD. The day's session
// events (markers), locked or asleep periods (shaded) and the day header.
router.get(
  '/timeline/sessions',
  asyncHandler(async (req, res) => {
    const { employeeId, date } = req.query;
    if (!employeeId || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'employeeId and date (YYYY-MM-DD) are required' });
    const emp = await prisma.monitoredEmployee.findFirst({ where: { id: employeeId, ...scopeFor(req.portalUser) }, select: { id: true, organisationId: true, groupId: true } });
    if (!emp) return res.status(404).json({ error: 'Employee not found in your scope' });
    const cfg = await officeConfigFor(emp.organisationId, emp.groupId);
    const dayStartMs = localMidnightUtc(date, cfg.timezone);
    const next = new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    const dayEndMs = localMidnightUtc(next.toISOString().slice(0, 10), cfg.timezone);
    const [events, before, summary] = await Promise.all([
      prisma.sessionEvent.findMany({ where: { employeeId, occurredAt: { gte: new Date(dayStartMs), lt: new Date(dayEndMs) } }, orderBy: { occurredAt: 'asc' }, select: { type: true, occurredAt: true } }),
      prisma.sessionEvent.findFirst({ where: { employeeId, occurredAt: { lt: new Date(dayStartMs), gte: new Date(dayStartMs - 7 * 86400_000) } }, orderBy: { occurredAt: 'desc' }, select: { type: true, occurredAt: true } }),
      prisma.activitySummary.findUnique({ where: { employeeId_summaryDate: { employeeId, summaryDate: new Date(`${date}T00:00:00Z`) } } }),
    ]);
    const att = attendanceForDay([...(before ? [before] : []), ...events], [], { dayStartMs, dayEndMs });
    await logAccess(req.portalUser, 'VIEW_SESSIONS', { targetEmployeeId: employeeId, meta: { date } });
    res.json({
      events: events.map((e) => ({ type: e.type, at: e.occurredAt })),
      away: att.away.map((p) => ({ start: new Date(p.startMs), end: new Date(p.endMs) })),
      firstSignInAt: summary?.firstSignInAt ?? att.firstSignInAt,
      signInEstimated: summary ? summary.signInEstimated : att.signInEstimated,
      lastSignOutAt: summary?.lastSignOutAt ?? att.lastSignOutAt,
      lockedSec: summary?.lockedSec ?? att.lockedSec,
    });
  }),
);

// C5: GET /presence[?organisationId][&groupId]. Who is signed in right now,
// by department: status, app category (never the window title) and time in
// that state. The portal refreshes it every 60 s.
router.get(
  '/presence',
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'Choose a company' });
    const where = { ...scopeFor(req.portalUser), organisationId: orgId, isActive: true };
    if (req.query.groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) where.groupId = String(req.query.groupId);
    const employees = await prisma.monitoredEmployee.findMany({
      where,
      select: { id: true, displayName: true, upn: true, group: { select: { id: true, name: true } }, primaryDevice: { select: { health: { select: { healthState: true, healthStateSince: true, sessionState: true, sessionStateSince: true, lastHeartbeatAt: true } } } } },
    });
    const ids = employees.map((e) => e.id);
    const [lastSession, lastEvent, cls] = await Promise.all([
      latestSessionByEmployee(prisma, ids).catch(() => new Map()),
      latestEventByEmployee(prisma, ids).catch(() => new Map()),
      effectiveClassification(orgId),
    ]);
    await logAccess(req.portalUser, 'VIEW_PRESENCE', { organisationId: orgId });
    res.json({ at: new Date(), groups: presenceBoard(employees, { lastSession, lastEvent, classify: classifierFor(cls) }) });
  }),
);

// C4: GET /attendance?fromDate&toDate[&groupId][&organisationId][&format=csv].
// Every monitored person in scope with first sign-in, last sign-out, time
// away and days present. The CSV is built from the same rows as the screen.
router.get(
  '/attendance',
  asyncHandler(async (req, res) => {
    const empWhere = { ...scopeFor(req.portalUser), isActive: true };
    const orgPick = providerOrgScope(req);
    if (orgPick) empWhere.organisationId = orgPick;
    if (req.query.groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) empWhere.groupId = req.query.groupId;
    const to = req.query.toDate ? dateOnly(req.query.toDate) : dateOnly(new Date());
    const from = req.query.fromDate ? dateOnly(req.query.fromDate) : new Date(to);
    if ((to - from) / 86400_000 > 92 || to < from) return res.status(400).json({ error: 'Pick a range of up to about 3 months.' });
    const employees = await prisma.monitoredEmployee.findMany({ where: empWhere, select: { id: true, displayName: true, upn: true, organisationId: true, group: { select: { name: true } } } });
    const summaries = employees.length ? await prisma.activitySummary.findMany({
      where: { employeeId: { in: employees.map((e) => e.id) }, summaryDate: { gte: from, lte: to } },
      select: { employeeId: true, summaryDate: true, firstSignInAt: true, signInEstimated: true, lastSignOutAt: true, lockedSec: true, activeSec: true, idleSec: true },
    }) : [];
    const tzByOrg = new Map();
    for (const orgId of new Set(employees.map((e) => e.organisationId))) tzByOrg.set(orgId, (await getMonitoringSettings(orgId))?.timezone || 'Europe/London');
    const orgOf = new Map(employees.map((e) => [e.id, e.organisationId]));
    const rows = attendanceRows(employees, summaries, (id) => tzByOrg.get(orgOf.get(id)));
    const multiDay = to > from;
    await logAccess(req.portalUser, req.query.format === 'csv' ? 'EXPORT_ATTENDANCE' : 'VIEW_ATTENDANCE', { meta: { fromDate: req.query.fromDate, toDate: req.query.toDate, rows: rows.length } });
    if (req.query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="attendance.csv"');
      return res.send(attendanceCsv(rows, { multiDay }));
    }
    res.json({ rows, multiDay });
  }),
);

// GET /screenshots?employeeId=&date=YYYY-MM-DD — that day's captures, as
// short-lived signed URLs (never a public bucket). Viewing screenshots is
// logged just like the timeline, since it's the most sensitive read this
// product offers.
//
// Techlogic provider staff (PROVIDER_ADMIN/SUPPORT/VIEWER) manage every
// company's account but are not the client's management chain — they should
// be able to see THAT a screenshot was captured (the thumbnail slot, the
// time) without being able to open the client's actual screen content. So
// for provider roles we return the metadata only and never mint a signed
// URL; the portal renders those as a locked placeholder instead of an image.
router.get(
  '/screenshots',
  asyncHandler(async (req, res) => {
    const { employeeId, date } = req.query;
    if (!employeeId) return res.status(400).json({ error: 'employeeId is required' });

    const inScope = await prisma.monitoredEmployee.findFirst({
      where: { id: employeeId, ...scopeFor(req.portalUser) },
      select: { id: true, organisationId: true },
    });
    if (!inScope) return res.status(404).json({ error: 'Employee not found in your scope' });

    // PT-103: the whole local day (company time zone), not the first 500 of a
    // UTC day: oldest-first with a 500 cap hid every afternoon screenshot.
    const where = { employeeId };
    if (date) {
      const tz = (await getMonitoringSettings(inScope.organisationId))?.timezone || 'Europe/London';
      const { start, end } = localDayWindow(String(date).slice(0, 10), tz);
      where.capturedAt = { gte: start, lt: end };
    }

    const shots = await prisma.monitoredScreenshot.findMany({
      where,
      orderBy: { capturedAt: 'asc' },
      take: MAX_SCREENSHOTS_PER_DAY,
    });

    const providerCaller = isProviderRole(req.portalUser.role);
    const urls = providerCaller ? shots.map(() => null) : await signedScreenshotUrls(shots);
    const out = shots.map((s, i) => ({ id: s.id, capturedAt: s.capturedAt, url: urls[i] }));

    await logAccess(req.portalUser, 'VIEW_SCREENSHOTS', { targetEmployeeId: employeeId, meta: { date, count: out.length, imagesVisible: !providerCaller } });
    res.json(out);
  }),
);

router.get(
  '/export',
  asyncHandler(async (req, res) => {
    const { fromDate, toDate } = req.query;
    const where = { ...scopeFor(req.portalUser) };
    const orgPick = providerOrgScope(req);
    if (orgPick) where.organisationId = orgPick;
    if (req.query.groupId && ['PROVIDER_ADMIN', 'PROVIDER_SUPPORT', 'ORG_ADMIN', 'MANAGER'].includes(req.portalUser.role)) {
      where.groupId = req.query.groupId;
    }
    if (fromDate || toDate) {
      where.summaryDate = {};
      if (fromDate) where.summaryDate.gte = dateOnly(fromDate);
      if (toDate) where.summaryDate.lte = dateOnly(toDate);
    }
    const rows = await prisma.activitySummary.findMany({
      where,
      include: { employee: { select: { displayName: true, upn: true } } },
      orderBy: [{ summaryDate: 'asc' }],
    });

    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Date', 'Employee', 'Active (s)', 'Idle (s)', 'Productive (s)', 'Neutral (s)', 'Non-productive (s)', 'Overtime (s)', 'Productive overtime (s)', 'Productivity %', 'No data: agent not reporting (s)', 'Coverage %'];
    const lines = [header.map(esc).join(',')];
    for (const r of rows) {
      const present = (r.activeSec || 0) + (r.idleSec || 0);
      const pct = present > 0 ? Math.round((r.productiveSec / present) * 100) : 0;
      lines.push([
        r.summaryDate.toISOString().slice(0, 10),
        r.employee?.displayName || r.employee?.upn || 'Unknown',
        r.activeSec, r.idleSec, r.productiveSec, r.neutralSec, r.nonProductiveSec, r.overtimeSec || 0, r.overtimeProductiveSec || 0, pct,
        r.noDataSec || 0, coveragePct(present, r.noDataSec) ?? '',
      ].map(esc).join(','));
    }

    await logAccess(req.portalUser, 'EXPORT_CSV', { meta: { fromDate, toDate, rows: rows.length } });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="productivity.csv"');
    res.send(lines.join('\n'));
  }),
);

// ── App categorisation: global catalogue + per-company overrides ─────────────
const APP_CATEGORIES = ['PRODUCTIVE', 'COMMUNICATION', 'DEVELOPMENT', 'ADMIN_BACKOFFICE', 'RMM_SUPPORT', 'RESEARCH', 'SOCIAL', 'ENTERTAINMENT', 'UNCATEGORISED', 'BLOCKED_HIGH_RISK'];
const WEIGHTS = ['PRODUCTIVE', 'NEUTRAL', 'NON_PRODUCTIVE'];

// The global catalogue, each app annotated with this company's effective
// classification (its override if any, else the global default).
router.get('/apps', asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  const apps = await prisma.monitoredApp.findMany({ orderBy: { displayName: 'asc' } });
  const overrides = orgId ? await prisma.orgAppClassification.findMany({ where: { organisationId: orgId } }) : [];
  const ovByProc = new Map(overrides.map((o) => [o.processName.toUpperCase(), o]));
  const effCat = (o) => o.customCategory || o.category; // custom category wins
  const out = apps.map((a) => {
    const ov = ovByProc.get(a.processName.toUpperCase());
    return {
      processName: a.processName,
      displayName: a.displayName,
      category: ov ? effCat(ov) : a.category,
      weight: ov?.weight ?? a.weight,
      isOverride: !!ov,
      globalCategory: a.category,
      globalWeight: a.weight,
    };
  });
  // Company-only apps (overrides for a process not in the global catalogue).
  const known = new Set(apps.map((a) => a.processName.toUpperCase()));
  for (const o of overrides) {
    if (!known.has(o.processName.toUpperCase())) {
      out.push({ processName: o.processName, displayName: o.displayName || o.processName, category: effCat(o), weight: o.weight, isOverride: true, globalCategory: null, globalWeight: null });
    }
  }
  res.json(out.sort((a, b) => (a.displayName || a.processName).localeCompare(b.displayName || b.processName)));
}));

// Set (or clear) this company's classification for an app. `category` may be a
// built-in AppCategory OR one of the company's custom category names.
// PT-109: apps and sites used in the last 30 days that nobody has classified.
router.get('/apps/uncategorised', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
  res.json(await findUncategorised(orgId));
}));

router.put('/apps/classify', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
  const processName = String(req.body?.processName || '').trim().toUpperCase();
  if (!processName) return res.status(400).json({ error: 'processName is required' });
  const category = String(req.body?.category || '');
  let weight = req.body?.weight;

  // Built-in category → store the enum; otherwise it must be one of this company's
  // custom categories (category stays UNCATEGORISED, the name goes in customCategory).
  const data = { displayName: String(req.body?.displayName || '').trim() || null };
  if (APP_CATEGORIES.includes(category)) {
    data.category = category;
    data.customCategory = null;
  } else {
    const custom = await prisma.orgCategory.findUnique({ where: { organisationId_name: { organisationId: orgId, name: category } } });
    if (!custom) return res.status(400).json({ error: 'Invalid category' });
    data.category = 'UNCATEGORISED';
    data.customCategory = custom.name;
    if (!WEIGHTS.includes(weight)) weight = custom.weight; // default to the category's weight
  }
  if (!WEIGHTS.includes(weight)) return res.status(400).json({ error: 'Invalid weight' });
  data.weight = weight;

  const row = await prisma.orgAppClassification.upsert({
    where: { organisationId_processName: { organisationId: orgId, processName } },
    update: data,
    create: { organisationId: orgId, processName, ...data },
  });
  res.json(row);
}));

// ── Custom per-company app categories ────────────────────────────────────────
router.get('/org-categories', asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  if (!orgId) return res.json([]);
  const cats = await prisma.orgCategory.findMany({ where: { organisationId: orgId }, orderBy: { name: 'asc' } });
  res.json(cats);
}));

router.post('/org-categories', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
  const name = String(req.body?.name || '').trim();
  const weight = WEIGHTS.includes(req.body?.weight) ? req.body.weight : 'NEUTRAL';
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  if (APP_CATEGORIES.includes(name.toUpperCase().replace(/[\s-]+/g, '_'))) {
    return res.status(409).json({ error: 'That matches a built-in category — pick a different name' });
  }
  try {
    const row = await prisma.orgCategory.create({ data: { organisationId: orgId, name, weight } });
    res.status(201).json(row);
  } catch (e) {
    if (e.code === 'P2002') return res.status(409).json({ error: 'That category already exists' });
    throw e;
  }
}));

router.delete('/org-categories/:id', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  const cat = await prisma.orgCategory.findFirst({ where: { id: req.params.id, organisationId: orgId } });
  if (!cat) return res.status(404).json({ error: 'Category not found' });
  // Un-file any apps/title rules using it (back to Uncategorised; weight is kept).
  await prisma.orgAppClassification.updateMany({
    where: { organisationId: orgId, customCategory: cat.name },
    data: { customCategory: null, category: 'UNCATEGORISED' },
  });
  await prisma.orgTitleRule.updateMany({
    where: { organisationId: orgId, customCategory: cat.name },
    data: { customCategory: null, category: 'UNCATEGORISED' },
  });
  await prisma.orgCategory.delete({ where: { id: cat.id } });
  res.json({ ok: true });
}));

// Revert an app to the global default (delete the company override).
router.delete('/apps/classify/:processName', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
  await prisma.orgAppClassification.deleteMany({ where: { organisationId: orgId, processName: String(req.params.processName).toUpperCase() } });
  res.json({ ok: true });
}));

// Title rules: this company's rules plus the read-only global defaults.
// `category` may be a built-in AppCategory OR one of this company's custom
// category names (same rule as /apps/classify) — returns the {category,
// customCategory} pair to store, or null if it matches neither.
async function resolveTitleCategory(orgId, category) {
  if (APP_CATEGORIES.includes(category)) return { category, customCategory: null };
  const custom = await prisma.orgCategory.findUnique({ where: { organisationId_name: { organisationId: orgId, name: category } } });
  if (!custom) return null;
  return { category: 'UNCATEGORISED', customCategory: custom.name, defaultWeight: custom.weight };
}

router.get('/title-rules', asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  const orgRulesRaw = orgId ? await prisma.orgTitleRule.findMany({ where: { organisationId: orgId }, orderBy: { keyword: 'asc' } }) : [];
  // Effective category folds in a custom category name, same as GET /apps.
  const orgRules = orgRulesRaw.map((r) => ({ ...r, category: r.customCategory || r.category }));
  const globalRules = await prisma.titleRule.findMany({ orderBy: { keyword: 'asc' } });
  res.json({ orgRules, globalRules });
}));

router.post('/title-rules', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
  const keyword = String(req.body?.keyword || '').trim().toLowerCase();
  if (!keyword) return res.status(400).json({ error: 'keyword is required' });
  const resolved = await resolveTitleCategory(orgId, String(req.body?.category || 'SOCIAL'));
  if (!resolved) return res.status(400).json({ error: 'Invalid category' });
  const weight = WEIGHTS.includes(req.body?.weight) ? req.body.weight : (resolved.defaultWeight || 'NON_PRODUCTIVE');
  try {
    const row = await prisma.orgTitleRule.create({
      data: { organisationId: orgId, keyword, category: resolved.category, customCategory: resolved.customCategory, weight },
    });
    res.status(201).json(row);
  } catch (e) {
    if (e.code === 'P2002') return res.status(409).json({ error: 'That keyword already exists for this company' });
    throw e;
  }
}));

router.patch('/title-rules/:id', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  const target = await prisma.orgTitleRule.findFirst({ where: { id: req.params.id, organisationId: orgId } });
  if (!target) return res.status(404).json({ error: 'Rule not found' });
  const data = {};
  if (req.body?.keyword !== undefined) data.keyword = String(req.body.keyword).trim().toLowerCase();
  if (req.body?.category !== undefined) {
    const resolved = await resolveTitleCategory(orgId, String(req.body.category));
    if (!resolved) return res.status(400).json({ error: 'Invalid category' });
    data.category = resolved.category;
    data.customCategory = resolved.customCategory;
  }
  if (req.body?.weight !== undefined && WEIGHTS.includes(req.body.weight)) data.weight = req.body.weight;
  const row = await prisma.orgTitleRule.update({ where: { id: target.id }, data });
  res.json(row);
}));

router.delete('/title-rules/:id', requirePortalRole('ORG_ADMIN'), asyncHandler(async (req, res) => {
  const orgId = targetOrgId(req);
  const target = await prisma.orgTitleRule.findFirst({ where: { id: req.params.id, organisationId: orgId } });
  if (!target) return res.status(404).json({ error: 'Rule not found' });
  await prisma.orgTitleRule.delete({ where: { id: target.id } });
  res.json({ ok: true });
}));

// ── Per-organisation settings (office hours) ─────────────────────────────────

function targetOrgId(req) {
  const u = req.portalUser;
  // Provider admin may inspect any org via ?organisationId.
  if (u.role === 'PROVIDER_ADMIN') return req.query.organisationId || req.body?.organisationId || null;
  // Scoped provider staff may inspect any company they're assigned to.
  if (u.role === 'PROVIDER_SUPPORT' || u.role === 'PROVIDER_VIEWER') {
    const want = req.query.organisationId || req.body?.organisationId || null;
    return want && (u.assignedOrgIds || []).includes(want) ? want : null;
  }
  // Everyone else is pinned to their own org.
  return u.organisationId;
}

router.get(
  '/settings',
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    const settings = await getMonitoringSettings(orgId);
    res.json({
      ...settings,
      screenshotsAvailable: await screenshotsAvailableFor(orgId),
      screenshotStorage: await storageStatusFor(orgId), // where this company's screenshots are kept
    });
  }),
);

router.put(
  '/settings',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });

    const {
      officeStart, officeEnd, workingDays, timezone, idleThresholdSec,
      dailyDigest, weeklyDigest, digestRecipients,
      screenshotsEnabled, screenshotIntervalSec, workTrackerEnabled,
      screenshotExcludedApps, screenshotExcludedKeywords,
      collectWindowTitles, showTrayIcon, outsideHours, screenshotStart, screenshotEnd,
      blockingEnabled, blockingMode, blockedSites,
    } = req.body || {};
    const hhmm = /^([01]?\d|2[0-3]):[0-5]\d$/;
    const data = {};
    if (screenshotsEnabled !== undefined) {
      if (screenshotsEnabled && !(await screenshotsAvailableFor(orgId))) {
        return res.status(400).json({ error: 'Screenshot storage is not configured on this server yet — ask your provider to set it up first.' });
      }
      data.screenshotsEnabled = !!screenshotsEnabled;
    }
    if (workTrackerEnabled !== undefined) data.workTrackerEnabled = !!workTrackerEnabled;
    // H6: screenshot exclusions (comma or line separated).
    if (screenshotExcludedApps !== undefined) data.screenshotExcludedApps = String(screenshotExcludedApps || '').slice(0, 4000) || null;
    if (collectWindowTitles !== undefined) data.collectWindowTitles = !!collectWindowTitles; // H5
    if (showTrayIcon !== undefined) data.showTrayIcon = !!showTrayIcon; // H5
    if (screenshotStart !== undefined || screenshotEnd !== undefined) { // PT-104: both or neither
      const st = screenshotStart || null, en = screenshotEnd || null;
      if ((st == null) !== (en == null)) return res.status(400).json({ error: 'Set both screenshot start and end times, or neither.' });
      if (st != null && (!hhmm.test(st) || !hhmm.test(en))) return res.status(400).json({ error: 'Screenshot times must be HH:mm' });
      if (st != null && st.padStart(5, '0') >= en.padStart(5, '0')) return res.status(400).json({ error: 'Screenshot end must be after start.' });
      data.screenshotStart = st; data.screenshotEnd = en;
    }
    // PT-110: website blocking.
    if (blockingEnabled !== undefined) data.blockingEnabled = !!blockingEnabled;
    if (blockingMode !== undefined) {
      if (!BLOCKING_MODES.includes(blockingMode)) return res.status(400).json({ error: 'blockingMode must be ALWAYS or OFFICE_HOURS' });
      data.blockingMode = blockingMode;
    }
    if (blockedSites !== undefined) data.blockedSites = normaliseSites(blockedSites).join('\n') || null;
    if (outsideHours !== undefined) { // OH1
      if (!OUTSIDE_HOURS_MODES.includes(outsideHours)) return res.status(400).json({ error: 'outsideHours must be OVERTIME or IGNORE' });
      data.outsideHours = outsideHours;
    }
    if (screenshotExcludedKeywords !== undefined) data.screenshotExcludedKeywords = String(screenshotExcludedKeywords || '').slice(0, 4000) || null;
    if (screenshotIntervalSec !== undefined) {
      const n = Number(screenshotIntervalSec);
      if (!Number.isInteger(n) || n < 60 || n > 3600) {
        return res.status(400).json({ error: 'Screenshot interval must be 60–3600 seconds.' });
      }
      data.screenshotIntervalSec = n;
    }
    if (idleThresholdSec !== undefined) {
      const n = idleThresholdSec === null || idleThresholdSec === '' ? null : Number(idleThresholdSec);
      if (n !== null && (!Number.isInteger(n) || n < 30 || n > 7200)) {
        return res.status(400).json({ error: 'Idle timeout must be 30–7200 seconds (or blank for the default).' });
      }
      data.idleThresholdSec = n;
    }
    if (dailyDigest !== undefined) data.dailyDigest = !!dailyDigest;
    if (weeklyDigest !== undefined) data.weeklyDigest = !!weeklyDigest;
    if (digestRecipients !== undefined) {
      const cleaned = String(digestRecipients || '').split(',').map((s) => s.trim()).filter(Boolean);
      const bad = cleaned.find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
      if (bad) return res.status(400).json({ error: `"${bad}" is not a valid email address` });
      data.digestRecipients = cleaned.join(', ') || null;
    }
    if (officeStart !== undefined) {
      if (!hhmm.test(officeStart)) return res.status(400).json({ error: 'officeStart must be HH:mm' });
      data.officeStart = officeStart;
    }
    if (officeEnd !== undefined) {
      if (!hhmm.test(officeEnd)) return res.status(400).json({ error: 'officeEnd must be HH:mm' });
      data.officeEnd = officeEnd;
    }
    if (workingDays !== undefined) {
      const days = Array.isArray(workingDays) ? workingDays : String(workingDays).split(',');
      const norm = [...new Set(days.map((d) => Number(d)).filter((n) => n >= 1 && n <= 7))].sort((a, b) => a - b);
      if (norm.length === 0) return res.status(400).json({ error: 'workingDays must include at least one day (1=Mon … 7=Sun)' });
      data.workingDays = norm.join(',');
    }
    if (timezone !== undefined) {
      try { new Intl.DateTimeFormat('en-GB', { timeZone: timezone }); }
      catch { return res.status(400).json({ error: 'Invalid timezone' }); }
      data.timezone = timezone;
    }
    if (Object.keys(data).length === 0) return res.status(400).json({ error: 'Nothing to update' });

    const settings = await prisma.monitoringSetting.upsert({
      where: { organisationId: orgId },
      update: data,
      create: { id: crypto.randomUUID(), organisationId: orgId, officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London', ...data },
    });
    res.json(settings);
  }),
);

// PUT /group-settings/:groupId — a team's overrides of the company settings.
// Body: { useCompanyHours: true } clears the team's hours back to the company's,
// otherwise { officeStart, officeEnd, workingDays } sets all three together.
// { screenshotsEnabled: true | false | null } — null inherits the company setting.
// The list of teams (with these fields) comes from GET /orgs/organisations/:id/groups.
router.put(
  '/group-settings/:groupId',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const group = await prisma.group.findFirst({ where: { id: req.params.groupId, organisationId: orgId } });
    if (!group) return res.status(404).json({ error: 'Team not found' });

    const { useCompanyHours, officeStart, officeEnd, workingDays, screenshotsEnabled, collectWindowTitles } = req.body || {};
    const hhmm = /^([01]?\d|2[0-3]):[0-5]\d$/;
    const data = {};

    if (useCompanyHours === true) {
      data.officeStart = null; data.officeEnd = null; data.workingDays = null;
    } else if (officeStart !== undefined || officeEnd !== undefined || workingDays !== undefined) {
      if (!hhmm.test(officeStart || '') || !hhmm.test(officeEnd || '')) {
        return res.status(400).json({ error: 'Set both a start and end time (HH:mm).' });
      }
      const days = Array.isArray(workingDays) ? workingDays : String(workingDays || '').split(',');
      const norm = [...new Set(days.map((d) => Number(d)).filter((n) => n >= 1 && n <= 7))].sort((a, b) => a - b);
      if (norm.length === 0) return res.status(400).json({ error: 'Pick at least one working day.' });
      data.officeStart = officeStart; data.officeEnd = officeEnd; data.workingDays = norm.join(',');
    }

    if (screenshotsEnabled !== undefined) {
      if (screenshotsEnabled === true && !(await screenshotsAvailableFor(orgId))) {
        return res.status(400).json({ error: 'Screenshot storage is not configured on this server yet — ask your provider to set it up first.' });
      }
      data.screenshotsEnabled = screenshotsEnabled === null ? null : !!screenshotsEnabled;
    }
    // H5: window titles for this team; null follows the company.
    if (collectWindowTitles !== undefined) data.collectWindowTitles = collectWindowTitles === null ? null : !!collectWindowTitles;

    if (Object.keys(data).length === 0) return res.status(400).json({ error: 'Nothing to update' });
    res.json(await prisma.group.update({ where: { id: group.id }, data }));
  }),
);

// Send a digest right now to the caller, so they can preview it. ?type=daily|weekly.
router.post(
  '/digests/test',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    if (!req.portalUser.email) return res.status(400).json({ error: 'Your account has no email address to send a test to.' });
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { id: true, name: true } });
    if (!org) return res.status(404).json({ error: 'Company not found' });
    const setting = await getMonitoringSettings(orgId);
    const type = req.query.type === 'weekly' ? 'weekly' : 'daily';
    // ?to=me sends only to the caller (quiet preview); default sends to the REAL
    // recipient list (admins/managers + extras) so delivery to everyone is tested.
    const toCaller = req.query.to === 'me';
    const result = await sendDigest({ org, setting, type, to: toCaller ? req.portalUser.email : undefined });
    res.json({
      ok: true,
      type,
      recipients: result.recipients || [],
      emailConfigured,
      mode: result.mode, // 'queued' (sent by the outbox job), 'logmode' until a key is set, 'skipped' = no recipients
      error: result.error || null,
    });
  }),
);

// E1: "Send test email" in Settings, to the caller only. Queued like every
// email; it arrives within about 30 s when the provider is configured.
router.post(
  '/email/test',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    if (!req.portalUser.email) return res.status(400).json({ error: 'Your account has no email address to send a test to.' });
    const result = await sendEmail({
      to: req.portalUser.email,
      subject: 'Test email from Techlogic Productivity',
      text: 'This is a test email from Techlogic Productivity. If you can read it, email delivery is working.',
      html: '<p>This is a test email from <strong>Techlogic Productivity</strong>.</p><p>If you can read it, email delivery is working.</p>',
      tags: ['test'],
      template: 'test',
      organisationId: req.portalUser.organisationId ?? null,
    });
    res.json({ ok: true, mode: result.mode, recipients: result.recipients, emailConfigured });
  }),
);

// ── Alerts (E2, E6) ─────────────────────────────────────────────────────────
// E6: the Alerts page. ?state=open|acknowledged|active|resolved|all,
// ?type=, ?groupId= (department), ?organisationId= (provider narrowing to one
// company). Without organisationId a provider sees every company in scope.
router.get(
  '/alerts',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const u = req.portalUser;
    const orgPick = isProviderRole(u.role) ? providerOrgScope(req) : null;
    if (isProviderRole(u.role) && req.query.organisationId && !orgPick) return res.status(403).json({ error: 'Company not in your scope' });
    let deptEmployeeIds = null, deptDeviceIds = null;
    if (req.query.groupId) {
      const emps = await prisma.monitoredEmployee.findMany({ where: { groupId: String(req.query.groupId), ...scopeFor(u) }, select: { id: true, primaryDeviceId: true } });
      deptEmployeeIds = emps.map((e) => e.id);
      deptDeviceIds = emps.map((e) => e.primaryDeviceId).filter(Boolean);
    }
    const where = alertWhere(alertOrgScope(u, orgPick), { state: req.query.state || 'active', type: req.query.type || undefined, deptEmployeeIds, deptDeviceIds });
    res.json(await listAlerts(where));
  }),
);

// E6: open count for the nav badge.
router.get(
  '/alerts/count',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const open = await prisma.alert.count({ where: { ...alertOrgScope(req.portalUser), state: 'OPEN' } });
    res.json({ open });
  }),
);

// E3/E6: acknowledge an alert, with an optional note. Stops re-notification;
// it still resolves (and sends the recovery email) when the problem clears.
router.post(
  '/alerts/:id/acknowledge',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const alert = await prisma.alert.findFirst({ where: { id: req.params.id, ...alertOrgScope(req.portalUser) }, select: { id: true, organisationId: true } });
    if (!alert) return res.status(404).json({ error: 'Alert not found' });
    const ok = await acknowledgeAlert(alert.id, alert.organisationId, req.portalUser.id);
    if (!ok) return res.status(409).json({ error: 'Only an open alert can be acknowledged' });
    const note = String(req.body?.note || '').trim().slice(0, 1000);
    if (note) await prisma.alert.update({ where: { id: alert.id }, data: { note } });
    await logAccess(req.portalUser, 'ACK_ALERT', { organisationId: alert.organisationId, meta: { alertId: alert.id } });
    const [view] = await listAlerts({ id: alert.id }, 1);
    res.json(view);
  }),
);

// E6: add or change the note on any alert in scope.
router.patch(
  '/alerts/:id',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const alert = await prisma.alert.findFirst({ where: { id: req.params.id, ...alertOrgScope(req.portalUser) }, select: { id: true } });
    if (!alert) return res.status(404).json({ error: 'Alert not found' });
    await prisma.alert.update({ where: { id: alert.id }, data: { note: String(req.body?.note || '').trim().slice(0, 1000) || null } });
    const [view] = await listAlerts({ id: alert.id }, 1);
    res.json(view);
  }),
);

// Effective alert rules (defaults plus this company's changes).
router.get(
  '/alert-rules',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    res.json(Object.values(await rulesFor(orgId)));
  }),
);

// Change one rule: { enabled?, threshold?, extraRecipients? }.
router.put(
  '/alert-rules/:type',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    const type = req.params.type;
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    if (!DEFAULT_RULES[type]) return res.status(404).json({ error: 'Unknown alert rule' });
    if (DEFAULT_RULES[type].locked) return res.status(403).json({ error: 'This rule is managed by Techlogic' });
    const { enabled, threshold, extraRecipients, roles } = req.body || {};
    // C6: "not signed in by" takes a time (HH:MM) and working days (1=Mon .. 7=Sun).
    if (type === 'NO_SIGN_IN_BY' && threshold) {
      if (threshold.time !== undefined && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(threshold.time))) return res.status(400).json({ error: 'time must be HH:MM' });
      if (threshold.days !== undefined && !/^[1-7](,[1-7])*$/.test(String(threshold.days))) return res.status(400).json({ error: 'days must be like 1,2,3,4,5' });
    }
    // PT-112: "inactive too long" takes a time limit in minutes.
    if (type === 'INACTIVE_TOO_LONG' && threshold && threshold.thresholdMinutes !== undefined) {
      const n = Number(threshold.thresholdMinutes);
      if (!Number.isInteger(n) || n < 15 || n > 480) return res.status(400).json({ error: 'The time limit must be 15 to 480 minutes.' });
      threshold.thresholdMinutes = n;
    }
    const data = {
      // E4: roles that get this rule; [] or '' resets to the default.
      ...(roles !== undefined ? { roles: parseRoles(roles).join(',') || null } : {}),
      ...(enabled !== undefined ? { enabled: !!enabled } : {}),
      ...(threshold && typeof threshold === 'object' ? { threshold } : {}),
      ...(extraRecipients !== undefined ? { extraRecipients: String(extraRecipients || '').slice(0, 1000) } : {}),
    };
    await prisma.alertRule.upsert({
      where: { organisationId_type: { organisationId: orgId, type } },
      create: { organisationId: orgId, type, enabled: data.enabled ?? !DEFAULT_RULES[type].defaultOff, threshold: data.threshold, extraRecipients: data.extraRecipients, roles: data.roles },
      update: data,
    });
    res.json((await rulesFor(orgId))[type]);
  }),
);

// E7: provider search over EmailLog. ?q= (recipient or subject contains),
// status, template prefix, organisationId. Provider support and viewer see
// only their assigned companies; provider admin also sees platform emails.
router.get(
  '/email-log',
  asyncHandler(async (req, res) => {
    const u = req.portalUser;
    if (!isProviderRole(u.role)) return res.status(403).json({ error: 'Techlogic staff only' });
    const where = {};
    if (u.role !== 'PROVIDER_ADMIN') where.organisationId = { in: u.assignedOrgIds?.length ? u.assignedOrgIds : ['__none__'] };
    const pick = providerOrgScope(req);
    if (pick) where.organisationId = pick;
    if (req.query.status) where.status = String(req.query.status);
    if (req.query.template) where.template = { startsWith: String(req.query.template) };
    const q = String(req.query.q || '').trim();
    if (q) where.OR = [{ recipient: { contains: q, mode: 'insensitive' } }, { subject: { contains: q, mode: 'insensitive' } }, { providerMessageId: q }];
    const rows = await prisma.emailLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(500, Number(req.query.limit) || 200) });
    const orgIds = [...new Set(rows.map((r) => r.organisationId).filter(Boolean))];
    const orgs = new Map((await prisma.organisation.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } })).map((o) => [o.id, o.name]));
    await logAccess(u, 'VIEW_EMAIL_LOG', { meta: { q: q || undefined, status: req.query.status || undefined } });
    res.json(rows.map((r) => ({ ...r, organisationName: orgs.get(r.organisationId) ?? null })));
  }),
);

// E8: addresses that are bouncing, for the company's Notifications page.
router.get(
  '/email-bounces',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    res.json(await bouncesForCompany(orgId));
  }),
);

// E8: clear a flag once the address is fixed (sending resumes normally).
router.post(
  '/email-bounces/:id/clear',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const visible = (await bouncesForCompany(orgId)).some((b) => b.id === req.params.id);
    if (!visible) return res.status(404).json({ error: 'Not found' });
    await prisma.emailBounce.update({ where: { id: req.params.id }, data: { clearedAt: new Date(), clearedBy: req.portalUser.id } });
    res.json({ ok: true });
  }),
);

// ── G11: duplicate and stale devices (company admin and provider staff) ─────

router.get(
  '/devices/cleanup',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    res.json(await cleanupSuggestions(orgId));
  }),
);

// { keepId, mergeIds: [] }: move everything to keepId and remove the others.
router.post(
  '/devices/merge',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const { keepId, mergeIds } = req.body || {};
    if (!keepId || !Array.isArray(mergeIds) || !mergeIds.length) return res.status(400).json({ error: 'keepId and mergeIds are required' });
    try {
      const result = await mergeDevices(orgId, String(keepId), mergeIds.map(String));
      await logAccess(req.portalUser, 'MERGE_DEVICES', { organisationId: orgId, meta: { keepId, mergeIds, ...result } });
      res.json({ ok: true, ...result });
    } catch (e) {
      if (e.status) return res.status(e.status).json({ error: e.message });
      throw e;
    }
  }),
);

// ── G13: recompute history (provider admin and support only) ────────────────

const canRecompute = (u) => u.role === 'PROVIDER_ADMIN' || u.role === 'PROVIDER_SUPPORT';

// Start: { organisationId, fromDate, toDate } (local dates, up to 90 days back).
router.post(
  '/recompute',
  asyncHandler(async (req, res) => {
    if (!canRecompute(req.portalUser)) return res.status(403).json({ error: 'Techlogic admin or support only' });
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required (and must be in your scope)' });
    const tz = (await getMonitoringSettings(orgId))?.timezone || 'Europe/London';
    const v = validateRange(req.body?.fromDate, req.body?.toDate, localDate(Date.now(), tz));
    if (v.error) return res.status(400).json({ error: v.error });
    const run = await startRecompute({ organisationId: orgId, fromStr: req.body.fromDate, toStr: req.body.toDate, requestedBy: req.portalUser.id });
    await logAccess(req.portalUser, 'RECOMPUTE_HISTORY', { organisationId: orgId, meta: { runId: run.id, fromDate: req.body.fromDate, toDate: req.body.toDate, days: v.days, queued: run.queuedDays } });
    res.status(202).json(await runWithProgress(run));
  }),
);

// Recent runs for a company, with progress and who ran them.
router.get(
  '/recompute',
  asyncHandler(async (req, res) => {
    if (!canRecompute(req.portalUser)) return res.status(403).json({ error: 'Techlogic admin or support only' });
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required (and must be in your scope)' });
    const runs = await prisma.recomputeRun.findMany({ where: { organisationId: orgId }, orderBy: { createdAt: 'desc' }, take: 10 });
    const users = new Map((await prisma.portalUser.findMany({ where: { id: { in: runs.map((r) => r.requestedBy) } }, select: { id: true, name: true, email: true } })).map((u) => [u.id, u.name || u.email]));
    const out = [];
    for (const r of runs) out.push({ ...(await runWithProgress(r)), requestedByName: users.get(r.requestedBy) || 'Unknown' });
    res.json(out);
  }),
);

// ── D9: snooze and company holidays ─────────────────────────────────────────

async function orgToday(orgId) {
  const s = await getMonitoringSettings(orgId);
  return { today: localDate(Date.now(), s?.timezone || 'Europe/London'), setting: s };
}

// Active and future snoozes for the company (optionally one person/device).
router.get(
  '/snoozes',
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const { today } = await orgToday(orgId);
    const where = { organisationId: orgId, endedAt: null, untilDate: { gte: today } };
    if (req.query.employeeId) where.employeeId = req.query.employeeId;
    if (req.query.deviceId) where.deviceId = req.query.deviceId;
    const rows = await prisma.alertSnooze.findMany({ where, orderBy: { untilDate: 'asc' } });
    const [emps, devs] = await Promise.all([
      prisma.monitoredEmployee.findMany({ where: { id: { in: rows.map((r) => r.employeeId).filter(Boolean) }, ...scopeFor(req.portalUser) }, select: { id: true, displayName: true, upn: true } }),
      prisma.monitoredDevice.findMany({ where: { id: { in: rows.map((r) => r.deviceId).filter(Boolean) }, organisationId: orgId }, select: { id: true, deviceName: true } }),
    ]);
    const empName = new Map(emps.map((e) => [e.id, e.displayName || e.upn]));
    const devName = new Map(devs.map((d) => [d.id, d.deviceName]));
    res.json(rows
      .filter((r) => !r.employeeId || empName.has(r.employeeId)) // group-scoped users only see their people
      .map((r) => ({ ...r, reasonLabel: REASON_LABEL[r.reason] || r.reason, employeeName: empName.get(r.employeeId) ?? null, deviceName: devName.get(r.deviceId) ?? null })));
  }),
);

// Snooze a person or device: { employeeId | deviceId, untilDate, reason, note }.
router.post(
  '/snoozes',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const { today } = await orgToday(orgId);
    const v = validateSnooze(req.body, today);
    if (v.error) return res.status(400).json({ error: v.error });
    if (v.value.employeeId) {
      const ok = await prisma.monitoredEmployee.findFirst({ where: { id: v.value.employeeId, organisationId: orgId, ...scopeFor(req.portalUser) }, select: { id: true } });
      if (!ok) return res.status(404).json({ error: 'Person not found in your scope' });
    }
    if (v.value.deviceId) {
      const ok = await prisma.monitoredDevice.findFirst({ where: { id: v.value.deviceId, organisationId: orgId }, select: { id: true } });
      if (!ok) return res.status(404).json({ error: 'Device not found in your scope' });
    }
    const row = await prisma.alertSnooze.create({ data: { organisationId: orgId, ...v.value, createdBy: req.portalUser.id } });
    await logAccess(req.portalUser, 'SNOOZE', { organisationId: orgId, targetEmployeeId: v.value.employeeId, meta: { deviceId: v.value.deviceId, untilDate: v.value.untilDate, reason: v.value.reason } });
    res.status(201).json(row);
  }),
);

// End a snooze now.
router.delete(
  '/snoozes/:id',
  requirePortalRole('MANAGER'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const r = await prisma.alertSnooze.updateMany({ where: { id: req.params.id, organisationId: orgId, endedAt: null }, data: { endedAt: new Date() } });
    if (!r.count) return res.status(404).json({ error: 'Snooze not found' });
    await logAccess(req.portalUser, 'END_SNOOZE', { organisationId: orgId, meta: { snoozeId: req.params.id } });
    res.json({ ok: true });
  }),
);

// Company holidays: the calendar setting plus the next 12 months of days.
router.get(
  '/holidays',
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const { today, setting } = await orgToday(orgId);
    const calendar = setting?.bankHolidays || 'UK';
    const custom = await prisma.companyHoliday.findMany({ where: { organisationId: orgId, date: { gte: today } }, orderBy: { date: 'asc' } });
    const until = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
    const year = Number(today.slice(0, 4));
    const bank = calendar === 'UK' ? [...ukBankHolidays(year), ...ukBankHolidays(year + 1)].filter((h) => h.date >= today && h.date <= until) : [];
    const days = [...bank.map((h) => ({ ...h, source: 'bank' })), ...custom.map((h) => ({ id: h.id, date: h.date, name: h.name, source: 'company' }))]
      .sort((a, b) => a.date.localeCompare(b.date));
    res.json({ calendar, calendars: HOLIDAY_CALENDARS, days });
  }),
);

router.put(
  '/holidays',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const calendar = req.body?.calendar;
    if (!HOLIDAY_CALENDARS.includes(calendar)) return res.status(400).json({ error: `calendar must be one of ${HOLIDAY_CALENDARS.join(', ')}` });
    await prisma.monitoringSetting.upsert({ where: { organisationId: orgId }, create: { id: crypto.randomUUID(), organisationId: orgId, bankHolidays: calendar }, update: { bankHolidays: calendar } });
    res.json({ calendar });
  }),
);

router.post(
  '/holidays',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const { date, name } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || !String(name || '').trim()) return res.status(400).json({ error: 'date (YYYY-MM-DD) and name are required' });
    const row = await prisma.companyHoliday.upsert({
      where: { organisationId_date: { organisationId: orgId, date } },
      create: { organisationId: orgId, date, name: String(name).trim().slice(0, 100) },
      update: { name: String(name).trim().slice(0, 100) },
    });
    res.status(201).json(row);
  }),
);

router.delete(
  '/holidays/:id',
  requirePortalRole('ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const orgId = targetOrgId(req);
    if (!orgId) return res.status(400).json({ error: 'organisationId is required' });
    const r = await prisma.companyHoliday.deleteMany({ where: { id: req.params.id, organisationId: orgId } });
    if (!r.count) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ ok: true });
  }),
);

// ── Admin actions ────────────────────────────────────────────────────────────

// Map a captured employee (Path B) to a name/group, or activate/deactivate.
// GROUP_ADMIN can only place employees into their own group.
router.patch(
  '/employees/:id',
  requirePortalRole('GROUP_ADMIN', 'ORG_ADMIN'),
  asyncHandler(async (req, res) => {
    const target = await prisma.monitoredEmployee.findFirst({
      where: { id: req.params.id, ...scopeFor(req.portalUser) },
    });
    if (!target) return res.status(404).json({ error: 'Employee not found in your scope' });

    const { displayName, isActive, outsideHours } = req.body || {};
    const data = {};
    if (displayName !== undefined) data.displayName = displayName?.trim() || null;
    // OH1: per-person outside-hours choice (null = follow the company). Company admins only.
    if (outsideHours !== undefined) {
      if (req.portalUser.role === 'GROUP_ADMIN') return res.status(403).json({ error: 'Only a company admin can change this.' });
      if (outsideHours !== null && !OUTSIDE_HOURS_MODES.includes(outsideHours)) return res.status(400).json({ error: 'outsideHours must be OVERTIME, IGNORE or null' });
      data.outsideHours = outsideHours;
    }
    if (isActive !== undefined) {
      // Reactivating a removed user takes a seat — enforce the company limit.
      if (isActive && !target.isActive && target.organisationId) {
        const org = await prisma.organisation.findUnique({ where: { id: target.organisationId }, select: { seatLimit: true } });
        if (org?.seatLimit != null) {
          const active = await prisma.monitoredEmployee.count({ where: { organisationId: target.organisationId, isActive: true } });
          if (active >= org.seatLimit) return res.status(409).json({ error: `Seat limit reached (${org.seatLimit}). Remove a monitored user first.` });
        }
      }
      // G1: record why, so a reinstall does not bring an admin-removed person back.
      if (isActive && !target.isActive) Object.assign(data, REACTIVATION_DATA);
      else if (!isActive && target.isActive) Object.assign(data, deactivationData(DEACTIVATION.REMOVED_BY_ADMIN));
      else data.isActive = !!isActive;
    }
    if (req.body?.groupId !== undefined) {
      if (req.portalUser.role === 'GROUP_ADMIN') data.groupId = req.portalUser.groupId;
      else data.groupId = req.body.groupId || null;
    }
    // Mapping a captured account assigns it a person; mark it claimed.
    if ((data.displayName || data.groupId) && target.claimStatus === 'UNMAPPED') {
      data.claimStatus = 'CLAIMED';
    }

    const employee = await prisma.monitoredEmployee.update({
      where: { id: target.id },
      data,
      include: { group: { select: { id: true, name: true } } },
    });
    // Removing a user retires their device too, so an uninstalled / removed laptop
    // drops out of the active-device count.
    if (data.isActive === false && target.primaryDeviceId) {
      await prisma.monitoredDevice.updateMany({
        where: { id: target.primaryDeviceId, status: 'ACTIVE', ...deviceWhere(req.portalUser) },
        data: { status: 'DISABLED', disabledReason: 'PERSON_REMOVED' },
      });
    }
    // G5: re-enabling the person restores the device their removal disabled
    // (not one an admin retired on purpose or that was uninstalled). The agent
    // notices within 15 minutes (A2) and resumes.
    if (data.isActive === true && target.primaryDeviceId) {
      await prisma.monitoredDevice.updateMany({
        where: { id: target.primaryDeviceId, status: 'DISABLED', disabledReason: 'PERSON_REMOVED', ...deviceWhere(req.portalUser) },
        data: { status: 'ACTIVE', disabledReason: null },
      });
    }
    if (data.isActive === true) await resolveNotMonitored(employee.organisationId, employee.localAccountKey);
    await logAccess(req.portalUser, 'MAP_EMPLOYEE', { targetEmployeeId: employee.id, meta: { groupId: employee.groupId, ...(isActive !== undefined ? { isActive: !!isActive } : {}) } });
    res.json(employee);
  }),
);

// People whose agent is sending but who are not monitored (G2): over the seat
// limit or removed by an admin. Drives the Dashboard/People banner.
router.get(
  '/not-monitored',
  asyncHandler(async (req, res) => {
    const orgId = req.portalUser.organisationId || req.query.organisationId || null;
    if (!orgId) return res.json({ count: 0, headline: '', byReason: {}, people: [], seats: null });
    if (req.portalUser.organisationId && orgId !== req.portalUser.organisationId) return res.status(403).json({ error: 'Forbidden' });
    const rows = await prisma.notMonitoredLog.findMany({
      where: openWhere(orgId),
      include: { device: { select: { deviceName: true } } },
      orderBy: { lastSeenAt: 'desc' },
    });
    const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { seatLimit: true } });
    const active = await prisma.monitoredEmployee.count({ where: { organisationId: orgId, isActive: true } });
    res.json({
      ...summarise(rows),
      seats: { limit: org?.seatLimit ?? null, used: active },
      people: rows.map((r) => ({
        id: r.id,
        name: r.displayName || r.localAccountKey,
        deviceName: r.device?.deviceName ?? null,
        reason: r.reason,
        employeeId: r.employeeId,
        firstSeenAt: r.firstSeenAt,
        lastSeenAt: r.lastSeenAt,
        count: r.count,
      })),
    });
  }),
);

router.patch(
  '/devices/:id',
  requirePortalRole('MANAGER'), // staff management: MANAGER and above may retire devices
  asyncHandler(async (req, res) => {
    const target = await prisma.monitoredDevice.findFirst({
      where: { id: req.params.id, ...deviceWhere(req.portalUser) },
    });
    if (!target) return res.status(404).json({ error: 'Device not found in your scope' });

    const { status, rotateToken, forceReenrol, deviceName, ownerEmployeeId } = req.body || {};
    const data = {};
    if (status) {
      if (!['ACTIVE', 'DISABLED', 'RETIRED'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
      data.status = status;
      data.disabledReason = status === 'ACTIVE' ? null : 'BY_ADMIN';
    }
    if (typeof deviceName === 'string' && deviceName.trim()) data.deviceName = deviceName.trim();
    // Assign (or clear) the device's owner — must be an employee in the same company.
    if (ownerEmployeeId !== undefined) {
      if (ownerEmployeeId === null || ownerEmployeeId === '') {
        data.ownerEmployeeId = null;
      } else {
        const emp = await prisma.monitoredEmployee.findFirst({ where: { id: ownerEmployeeId, organisationId: target.organisationId } });
        if (!emp) return res.status(400).json({ error: 'Owner must be a person in this device’s company.' });
        data.ownerEmployeeId = emp.id;
      }
    }
    // G5 "Force re-enrol" (replaces "Rotate token", whose new token could never
    // reach the agent): clear the token; the agent gets 401 token_invalid,
    // re-enrols with its key onto this same record (A2) within ~2 minutes.
    // No token is ever returned to the browser. `rotateToken` is accepted as
    // an alias for older clients.
    if (forceReenrol || rotateToken) {
      data.agentTokenHash = null;
      data.reenrolRequestedAt = new Date();
      await prisma.monitoredDeviceToken.deleteMany({ where: { deviceId: target.id } }); // G3: every user's token on this PC
    }
    const updated = await prisma.monitoredDevice.update({ where: { id: target.id }, data });
    const { agentTokenHash, ...device } = updated;
    if (forceReenrol || rotateToken) await logAccess(req.portalUser, 'FORCE_REENROL', { meta: { deviceId: target.id } });
    res.json({ device });
  }),
);

export default router;
