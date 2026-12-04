import prisma from '../prisma.js';
import { claim as claimDirty, release as releaseDirty } from './rollup-queue.js';
import { gapPeriods, subtractCovered, officeGapSecondsByDate, localMidnightUtc } from './data-gaps.js';
import { attendanceForDay, clipIdleToPresence } from './attendance.js';

// Normalise a date string ("2026-05-25") or Date to UTC midnight of that day.
// Matches the dateOnly() convention used in routes/daily-reports.js.
export function dateOnly(d) {
  if (!d) return null;
  const dt = new Date(d);
  return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
}

// Default productivity weight for a category — used when an admin classifies an
// app without setting a weight explicitly. Keep this the single source of truth.
const CATEGORY_WEIGHT = {
  PRODUCTIVE: 'PRODUCTIVE',
  DEVELOPMENT: 'PRODUCTIVE',
  ADMIN_BACKOFFICE: 'PRODUCTIVE',
  RMM_SUPPORT: 'PRODUCTIVE',
  RESEARCH: 'PRODUCTIVE',
  COMMUNICATION: 'NEUTRAL',
  UNCATEGORISED: 'NEUTRAL',
  SOCIAL: 'NON_PRODUCTIVE',
  ENTERTAINMENT: 'NON_PRODUCTIVE',
  BLOCKED_HIGH_RISK: 'NON_PRODUCTIVE',
};

export function weightForCategory(category) {
  return CATEGORY_WEIGHT[category] || 'NEUTRAL';
}

// Title rules, most-specific (longest keyword) first so they win on overlap.
export async function getTitleRules() {
  const rules = await prisma.titleRule.findMany();
  return rules.sort((a, b) => b.keyword.length - a.keyword.length);
}

// Browsers are one process for every site/tab — unlike any other app, "what
// it's classified as" has to come from the page title, not the process, no
// matter how the company has classified the browser itself. Keep in sync with
// the BROWSERS/BROWSER_PROCESSES sets in the frontend (PortalEmployee.jsx etc.)
// used for the matching display-label logic.
const BROWSER_PROCESSES = new Set(['MSEDGE.EXE', 'CHROME.EXE', 'FIREFOX.EXE', 'BRAVE.EXE', 'OPERA.EXE', 'IEXPLORE.EXE', 'ARC.EXE', 'VIVALDI.EXE']);

// Resolve an event's category/weight from the app catalogue + title rules.
// A PRODUCTIVE app keeps its classification (so a leisure keyword in a code
// file name doesn't flag dev work) UNLESS it's a browser — a browser marked
// Productive (common, since most work happens in one) still has to defer to
// the page title, or every YouTube/social-media tab would silently inherit
// the browser's own Productive rating instead of being caught. Otherwise a
// matching title rule wins, then the app catalogue, then Uncategorised/Neutral.
export function resolveClassification(processName, windowTitle, appByProc, titleRules) {
  const proc = (processName || '').toUpperCase();
  const app = appByProc.get(proc);
  if (app && app.weight === 'PRODUCTIVE' && !BROWSER_PROCESSES.has(proc)) {
    return { category: app.category, weight: app.weight, displayName: app.displayName };
  }
  const title = (windowTitle || '').toLowerCase();
  const rule = (titleRules || []).find((r) => r.keyword && title.includes(r.keyword));
  if (rule) return { category: rule.category, weight: rule.weight, displayName: app?.displayName || processName || '' };
  if (app) return { category: app.category, weight: app.weight, displayName: app.displayName };
  return { category: 'UNCATEGORISED', weight: 'NEUTRAL', displayName: processName || '' };
}

// Build the effective (process-name → classification) map and title-rule list for
// one organisation: the global catalogue/rules with that company's overrides
// layered on top. Used by the timeline endpoint so on-screen classification
// matches what the rollup computed. Pass null for the plain global view.
export async function effectiveClassification(organisationId) {
  const apps = await prisma.monitoredApp.findMany({
    select: { processName: true, displayName: true, weight: true, category: true },
  });
  const byProc = new Map(apps.map((a) => [a.processName.toUpperCase(), a]));
  let rules = await getTitleRules();
  if (organisationId) {
    const ov = await prisma.orgAppClassification.findMany({
      where: { organisationId },
      select: { processName: true, displayName: true, weight: true, category: true, customCategory: true },
    });
    // Effective category folds in a company's custom category name (if set).
    for (const a of ov) byProc.set(a.processName.toUpperCase(), { ...a, category: a.customCategory || a.category });
    const orules = await prisma.orgTitleRule.findMany({
      where: { organisationId },
      select: { keyword: true, weight: true, category: true, customCategory: true },
    });
    // Effective category folds in a company's custom category name (if set),
    // same as the app-classification override above.
    const effOrules = orules.map((r) => ({ ...r, category: r.customCategory || r.category }));
    if (effOrules.length) rules = [...effOrules, ...rules].sort((a, b) => (b.keyword?.length || 0) - (a.keyword?.length || 0));
  }
  return { byProc, titleRules: rules };
}

// ─── Office hours ──────────────────────────────────────────────────────────
// Activity inside office hours on a working day counts toward active/productive
// time (and the productivity %); activity outside it is tallied as overtime.
// Settings live in the MonitoringSetting singleton (admin-editable); env vars
// provide the initial defaults.
const DEFAULT_SETTINGS = {
  officeStart: process.env.MON_OFFICE_START || '08:00',
  officeEnd: process.env.MON_OFFICE_END || '18:00',
  workingDays: process.env.MON_OFFICE_DAYS || '1,2,3,4,5', // 1=Mon … 7=Sun
  timezone: process.env.MON_OFFICE_TZ || 'Europe/London',
  outsideHours: 'OVERTIME', // OH1
  screenshotsEnabled: false,
  screenshotIntervalSec: 300,
  workTrackerEnabled: false,
};

// Load the settings row. With an organisationId, returns that org's row (product
// build), falling back to the global singleton / defaults if the org hasn't set
// its own. Without one, returns the global singleton (internal build), creating
// it with defaults on first use.
export async function getMonitoringSettings(organisationId = null) {
  if (organisationId) {
    const orgRow = await prisma.monitoringSetting.findUnique({ where: { organisationId } });
    if (orgRow) return orgRow;
    const global = await prisma.monitoringSetting.findUnique({ where: { id: 'singleton' } });
    return global || { id: 'singleton', ...DEFAULT_SETTINGS };
  }
  const existing = await prisma.monitoringSetting.findUnique({ where: { id: 'singleton' } });
  if (existing) return existing;
  try {
    return await prisma.monitoringSetting.create({ data: { id: 'singleton', ...DEFAULT_SETTINGS } });
  } catch {
    return { id: 'singleton', ...DEFAULT_SETTINGS };
  }
}

// Team (Group) overrides sit on top of the company's settings: a null field on
// the group inherits the company value. Timezone is deliberately company-wide.
export function applyGroupOverrides(orgSettings, group) {
  const base = orgSettings || DEFAULT_SETTINGS;
  if (!group) return base;
  return {
    ...base,
    officeStart: group.officeStart ?? base.officeStart,
    officeEnd: group.officeEnd ?? base.officeEnd,
    workingDays: group.workingDays ?? base.workingDays,
  };
}

// Whether screenshots are on for a person in `group`: the team's explicit
// on/off wins, otherwise the company setting.
export function effectiveScreenshotsEnabled(orgSettings, group) {
  return group?.screenshotsEnabled ?? !!orgSettings?.screenshotsEnabled;
}

// Office config for one employee's team (or the company's, if the team has no
// overrides). Cache the result per (org, group) when calling in a loop.
export async function officeConfigFor(organisationId, groupId) {
  const settings = await getMonitoringSettings(organisationId);
  const group = groupId
    ? await prisma.group.findUnique({ where: { id: groupId }, select: { officeStart: true, officeEnd: true, workingDays: true } })
    : null;
  return officeConfig(applyGroupOverrides(settings, group));
}

// Shared by the "Not seen" portal report and the daily/weekly digest email:
// which of `employees` had a working day in [start, end] (inclusive, UTC
// calendar dates) with NOTHING logged at all — not even idle time. Reads
// ActivitySummary (kept fresh by the 5-minute rollup; a row only ever exists
// for a day that had ≥1 raw event), so this never scans raw ActivityEvent.
// `employees` needs id, organisationId, groupId, createdAt. Returns one entry
// per employee who has ≥1 missing working day; employees with none are
// omitted entirely.
export async function employeesWithNoActivity(employees, start, end) {
  if (employees.length === 0) return [];

  const summaries = await prisma.activitySummary.findMany({
    where: { employeeId: { in: employees.map((e) => e.id) }, summaryDate: { gte: start, lte: end } },
    select: { employeeId: true, summaryDate: true },
  });
  const seenByEmp = new Map();
  for (const s of summaries) {
    const set = seenByEmp.get(s.employeeId) || new Set();
    set.add(s.summaryDate.toISOString().slice(0, 10));
    seenByEmp.set(s.employeeId, set);
  }

  const cfgCache = new Map();
  const cfgFor = async (orgId, groupId) => {
    const key = `${orgId || '__none__'}|${groupId || ''}`;
    if (!cfgCache.has(key)) cfgCache.set(key, await officeConfigFor(orgId, groupId));
    return cfgCache.get(key);
  };

  const today = dateOnly(new Date());
  const out = [];
  for (const emp of employees) {
    const cfg = await cfgFor(emp.organisationId, emp.groupId);
    const seen = seenByEmp.get(emp.id) || new Set();
    const joined = dateOnly(emp.createdAt);
    const missing = [];
    let workingDays = 0;
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      if (d > today || d < joined) continue; // never flag the future, or before they were enrolled
      const noon = new Date(d.getTime() + 12 * 60 * 60 * 1000); // avoid timezone date-boundary shift
      if (!cfg.days.has(localTimeInfo(noon, cfg.timezone).dayNum)) continue; // non-working day
      workingDays += 1;
      const key = d.toISOString().slice(0, 10);
      if (!seen.has(key)) missing.push(key);
    }
    if (missing.length === 0) continue;

    const last = await prisma.activityEvent.findFirst({
      where: { employeeId: emp.id },
      orderBy: { startTime: 'desc' },
      select: { startTime: true },
    });

    out.push({ employeeId: emp.id, workingDays, missingDays: missing, missingCount: missing.length, lastSeenAt: last?.startTime || null });
  }
  return out;
}

// Build a map of organisationId → officeConfig for the rollup, plus the default
// config used for employees whose org hasn't customised office hours (and for the
// internal build, where organisationId is null). byGroup holds the config for
// each team that overrides its company's office hours.
export async function loadOrgConfigs() {
  const rows = await prisma.monitoringSetting.findMany();
  const byOrg = new Map();
  const rowByOrg = new Map();
  let global = null;
  for (const r of rows) {
    if (r.organisationId) { byOrg.set(r.organisationId, officeConfig(r)); rowByOrg.set(r.organisationId, r); }
    else global = officeConfig(r);
  }
  const overriding = await prisma.group.findMany({
    where: { OR: [{ officeStart: { not: null } }, { officeEnd: { not: null } }, { workingDays: { not: null } }] },
    select: { id: true, organisationId: true, officeStart: true, officeEnd: true, workingDays: true },
  });
  const byGroup = new Map();
  for (const g of overriding) byGroup.set(g.id, officeConfig(applyGroupOverrides(rowByOrg.get(g.organisationId), g)));
  return { byOrg, byGroup, defaultCfg: global || officeConfig(DEFAULT_SETTINGS) };
}

function parseHHMM(value, fallbackMin) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((value || '').trim());
  if (!m) return fallbackMin;
  return Number(m[1]) * 60 + Number(m[2]);
}

// Derive computed config (minutes, day-set, tz) from a settings row.
export function officeConfig(settings) {
  const s = settings || DEFAULT_SETTINGS;
  return {
    startMin: parseHHMM(s.officeStart, 8 * 60),
    endMin: parseHHMM(s.officeEnd, 18 * 60),
    days: new Set(String(s.workingDays || '').split(',').map((d) => Number(d.trim())).filter((n) => n >= 1 && n <= 7)),
    timezone: s.timezone || 'Europe/London',
  };
}

const WEEKDAY_NUM = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

// Local weekday + minutes-since-midnight for an instant, in the office timezone.
export function localTimeInfo(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit',
  }).formatToParts(date);
  const v = (t) => parts.find((p) => p.type === t)?.value;
  return { dayNum: WEEKDAY_NUM[v('weekday')] || 0, minutesOfDay: Number(v('hour')) * 60 + Number(v('minute')) };
}

// G9: the local calendar date (YYYY-MM-DD) of an instant in `timezone`.
export function localDate(ms, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const v = (t) => parts.find((p) => p.type === t)?.value;
  return `${v('year')}-${v('month')}-${v('day')}`;
}

// G9: split [startMs, endMs) at local midnights, so a segment that crosses
// midnight counts on both days. Returns [{ startMs, endMs, date }].
export function splitAtLocalMidnight(startMs, endMs, timezone) {
  const out = [];
  let cursor = startMs;
  let guard = 0;
  while (cursor < endMs && guard++ < 400) {
    const { minutesOfDay } = localTimeInfo(new Date(cursor), timezone);
    const secOfDay = minutesOfDay * 60 + Math.floor(cursor / 1000) % 60;
    const toMidnight = (86400 - secOfDay) * 1000 - (cursor % 1000);
    const boundary = Math.min(endMs, cursor + Math.max(1000, toMidnight));
    out.push({ startMs: cursor, endMs: boundary, date: localDate(cursor, timezone) });
    cursor = boundary;
  }
  return out;
}

// Split an interval's seconds into "inside office hours" vs "overtime".
// Non-working days are entirely overtime. Intervals are short, so we treat the
// whole interval as starting at its local start time (no DST split mid-interval).
export function splitOfficeOvertime(startTime, durationSec, cfg) {
  const sec = durationSec || 0;
  const c = cfg || officeConfig(DEFAULT_SETTINGS);
  const { dayNum, minutesOfDay } = localTimeInfo(startTime, c.timezone);
  if (!c.days.has(dayNum)) return { officeSec: 0, overtimeSec: sec };
  const startMin = minutesOfDay;
  const endMin = startMin + sec / 60;
  const overlapMin = Math.max(0, Math.min(endMin, c.endMin) - Math.max(startMin, c.startMin));
  const officeSec = Math.min(sec, Math.round(overlapMin * 60));
  return { officeSec, overtimeSec: sec - officeSec };
}

// Aggregate one employee-day's events into active/idle/productive totals, DE-DUPED
// across devices: if a person is tracked on two machines at once, overlapping
// wall-clock time is counted ONCE, so a day can never exceed real elapsed time.
// A sweep line attributes each instant to the highest-priority concurrent event
// (active beats idle; among active, more-productive wins).
export function aggregateEmployeeDay(rawEvents, cfg, merged) {
  const acc = { activeSec: 0, idleSec: 0, productiveSec: 0, neutralSec: 0, nonProductiveSec: 0, overtimeSec: 0, overtimeProductiveSec: 0, byCategory: {}, appSec: new Map() };
  const evs = rawEvents
    .map((e) => {
      const cls = e.isIdle ? null : resolveClassification(e.processName, e.windowTitle, merged.appMap, merged.rules);
      const weight = cls?.weight || 'NEUTRAL';
      return {
        startMs: e.startMs, endMs: e.endMs, isIdle: e.isIdle, processName: e.processName,
        weight, category: cls?.category || 'UNCATEGORISED',
        displayName: cls?.displayName || merged.appMap.get((e.processName || '').toUpperCase())?.displayName || e.processName,
        // priority: active beats idle; among active, productive < neutral < non-productive.
        pr: e.isIdle ? 100 : (weight === 'PRODUCTIVE' ? 0 : weight === 'NEUTRAL' ? 1 : 2),
      };
    })
    .filter((e) => e.endMs > e.startMs);
  if (!evs.length) return acc;

  const starts = evs.slice().sort((a, b) => a.startMs - b.startMs);
  const bounds = [...new Set(evs.flatMap((e) => [e.startMs, e.endMs]))].sort((a, b) => a - b);
  let si = 0;
  const active = new Set();
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i], b = bounds[i + 1];
    while (si < starts.length && starts[si].startMs <= a) { active.add(starts[si]); si++; }
    for (const e of active) if (e.endMs <= a) active.delete(e);
    if (active.size === 0) continue;
    // Every still-active event spans [a,b] (b is the next boundary), so just pick the winner.
    let win = null;
    for (const e of active) if (!win || e.pr < win.pr || (e.pr === win.pr && e.startMs < win.startMs)) win = e;
    const durSec = (b - a) / 1000;
    const { officeSec, overtimeSec } = splitOfficeOvertime(new Date(a), durSec, cfg);
    if (win.isIdle) { acc.idleSec += officeSec; continue; }
    acc.overtimeSec += overtimeSec; acc.activeSec += officeSec;
    if (win.weight === 'PRODUCTIVE') { acc.productiveSec += officeSec; acc.overtimeProductiveSec += overtimeSec; }
    else if (win.weight === 'NON_PRODUCTIVE') acc.nonProductiveSec += officeSec;
    else acc.neutralSec += officeSec;
    acc.byCategory[win.category] = (acc.byCategory[win.category] || 0) + officeSec;
    const prev = acc.appSec.get(win.processName) || { processName: win.processName, displayName: win.displayName, sec: 0 };
    prev.sec += durSec;
    acc.appSec.set(win.processName, prev);
  }
  // Counts are seconds; round the fractional sweep results for integer columns.
  for (const k of ['activeSec', 'idleSec', 'productiveSec', 'neutralSec', 'nonProductiveSec', 'overtimeSec', 'overtimeProductiveSec']) acc[k] = Math.round(acc[k]);
  for (const k of Object.keys(acc.byCategory)) acc.byCategory[k] = Math.round(acc.byCategory[k]);
  return acc;
}

// Split [startMs, endMs) into segments aligned to local clock-hour boundaries
// in `timezone`, calling emit(segStartMs, segEndMs) for each. Most activity
// segments are far shorter than an hour so this usually emits once, but a long
// idle-free stretch (one app left running for hours) can straddle several —
// each needs to land in its own (day, hour) bucket. A minute's seconds-of are
// timezone-invariant (real-world UTC offsets are whole minutes), so only the
// minute-of-hour needs the timezone-aware lookup; DST's rare fractional-hour
// shift is not worth correcting for in a reporting heatmap.
function forEachHourSegment(startMs, endMs, timezone, emit) {
  let cursor = startMs;
  while (cursor < endMs) {
    const { minutesOfDay } = localTimeInfo(new Date(cursor), timezone);
    const secIntoHour = (minutesOfDay % 60) * 60 + Math.floor((cursor / 1000) % 60);
    const boundary = Math.min(endMs, cursor + Math.max(1, 3600 - secIntoHour) * 1000);
    emit(cursor, boundary);
    cursor = boundary;
  }
}

// Aggregate one employee's raw events into a day-of-week × hour-of-day grid —
// powers the productivity heatmap report. Same cross-device dedup sweep line
// as aggregateEmployeeDay (active beats idle; among active, most-productive
// wins) but a winning segment is split at local hour boundaries and added to
// its bucket instead of one running total. Deliberately does NOT gate on
// office hours the way the daily rollup does — the heatmap's whole point is
// showing the real pattern across evenings/weekends too, not just the
// office-hours slice, so its numbers are a superset view, not the same
// "productive %" figure shown elsewhere.
export function aggregateHeatmapBuckets(rawEvents, timezone, merged) {
  const buckets = new Map(); // "dayNum-hour" -> { dayNum, hour, activeSec, productiveSec }
  const bucket = (dayNum, hour) => {
    const key = `${dayNum}-${hour}`;
    if (!buckets.has(key)) buckets.set(key, { dayNum, hour, activeSec: 0, productiveSec: 0 });
    return buckets.get(key);
  };

  const evs = rawEvents
    .map((e) => {
      const cls = e.isIdle ? null : resolveClassification(e.processName, e.windowTitle, merged.appMap, merged.rules);
      const weight = cls?.weight || 'NEUTRAL';
      return {
        startMs: new Date(e.startTime).getTime(), endMs: new Date(e.endTime).getTime(),
        isIdle: e.isIdle, weight,
        pr: e.isIdle ? 100 : (weight === 'PRODUCTIVE' ? 0 : weight === 'NEUTRAL' ? 1 : 2),
      };
    })
    .filter((e) => e.endMs > e.startMs);
  if (!evs.length) return [...buckets.values()];

  const starts = evs.slice().sort((a, b) => a.startMs - b.startMs);
  const bounds = [...new Set(evs.flatMap((e) => [e.startMs, e.endMs]))].sort((a, b) => a - b);
  let si = 0;
  const active = new Set();
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i], b = bounds[i + 1];
    while (si < starts.length && starts[si].startMs <= a) { active.add(starts[si]); si++; }
    for (const e of active) if (e.endMs <= a) active.delete(e);
    if (active.size === 0) continue;
    let win = null;
    for (const e of active) if (!win || e.pr < win.pr || (e.pr === win.pr && e.startMs < win.startMs)) win = e;
    if (win.isIdle) continue; // the heatmap only shows active/productive time

    forEachHourSegment(a, b, timezone, (segStart, segEnd) => {
      const { dayNum, minutesOfDay } = localTimeInfo(new Date(segStart), timezone);
      const bk = bucket(dayNum, Math.floor(minutesOfDay / 60));
      const durSec = (segEnd - segStart) / 1000;
      bk.activeSec += durSec;
      if (win.weight === 'PRODUCTIVE') bk.productiveSec += durSec;
    });
  }
  for (const bk of buckets.values()) { bk.activeSec = Math.round(bk.activeSec); bk.productiveSec = Math.round(bk.productiveSec); }
  return [...buckets.values()];
}

// Trailing days recomputed by MON_ROLLUP_MODE=full only. The default
// incremental mode has no age limit (G10): a late upload dirties its own day
// however old it is, up to the raw-event retention below.
const ROLLUP_WINDOW_DAYS = Number(process.env.MON_ROLLUP_WINDOW_DAYS) || 7;

// Raw-event retention. Daily ActivitySummary rows are kept longer (they're the
// aggregate that powers trends); raw events are pruned. ICO: configurable.
const RETENTION_DAYS = Number(process.env.MON_RETENTION_DAYS) || 90;

// Recompute ActivitySummary for every (employee, day) touched in the trailing
// window. Idempotent: re-running produces the same rows (upsert on the unique
// [employeeId, summaryDate]).
//
// G8: incremental by default. Only the (employee, day) pairs in RollupQueue
// (marked by ingest, rule changes and the daily sweep) are recomputed.
// MON_ROLLUP_MODE=full restores the old whole-window recompute.
export async function runMonitoringRollup({ mode = process.env.MON_ROLLUP_MODE || 'incremental' } = {}) {
  if (mode === 'full') {
    const windowStart = dateOnly(new Date());
    windowStart.setUTCDate(windowStart.getUTCDate() - (ROLLUP_WINDOW_DAYS - 1));
    const events = await prisma.activityEvent.findMany({ where: { startTime: { gte: windowStart } } });
    return { mode, ...(await rollupEvents(events)) };
  }
  const dirty = await claimDirty();
  if (!dirty.length) return { mode, dirtyDays: 0, eventsProcessed: 0, summariesUpserted: 0 };
  const keys = new Set(dirty.map((r) => `${r.employeeId}|${dateOnly(r.summaryDate).toISOString()}`));
  // G10: a late upload can dirty a day weeks old alongside today. Load each
  // employee's dirty days as their own small ranges, not one span from the
  // oldest to the newest day across everyone.
  const events = await prisma.activityEvent.findMany({ where: { OR: eventWindows(dirty) } });
  const result = await rollupEvents(events, keys);
  await releaseDirty(dirty);
  return { mode, dirtyDays: dirty.length, ...result };
}

// G10: Prisma where-clauses that load the raw events needed to recompute the
// dirty (employee, day) rows. A local day can start up to 14 h either side of
// UTC midnight and a segment may begin the evening before (G9), so each day
// loads a 2-day margin each side; rollupEvents keeps only the dirty local
// days. Overlapping ranges for one employee are merged.
export function eventWindows(dirty, marginDays = 2) {
  const byEmp = new Map();
  for (const r of dirty) {
    const t = dateOnly(r.summaryDate).getTime();
    if (!byEmp.has(r.employeeId)) byEmp.set(r.employeeId, []);
    byEmp.get(r.employeeId).push([t - marginDays * 86400_000, t + (marginDays + 1) * 86400_000]);
  }
  const out = [];
  for (const [employeeId, ranges] of byEmp) {
    ranges.sort((a, b) => a[0] - b[0]);
    let cur = null;
    for (const r of ranges) {
      if (cur && r[0] <= cur[1]) cur[1] = Math.max(cur[1], r[1]);
      else { if (cur) out.push(cur); cur = [...r, employeeId]; }
    }
    if (cur) out.push(cur);
  }
  return out.map(([from, to, employeeId]) => ({ employeeId, startTime: { gte: new Date(from), lt: new Date(to) } }));
}

// Recompute ActivitySummary rows for the employee-days present in `events`.
async function rollupEvents(events, onlyKeys = null) {
  const { byOrg, byGroup, defaultCfg } = await loadOrgConfigs();

  // Resolve each employee's tenant once: drives both the per-org office-hours
  // split below and the denormalised columns on each summary row.
  // C3: dirty days with only session events (no activity) still get a row.
  const keyEmployees = onlyKeys ? [...onlyKeys].map((k) => k.split('|')[0]) : [];
  const employeeIds = [...new Set([...events.map((e) => e.employeeId), ...keyEmployees])];
  const employees = await prisma.monitoredEmployee.findMany({
    where: { id: { in: employeeIds } },
    select: { id: true, customerId: true, organisationId: true, groupId: true, primaryDeviceId: true },
  });
  const metaByEmp = new Map(employees.map((e) => [e.id, e]));
  const cfgForEmp = (employeeId) => {
    const meta = metaByEmp.get(employeeId);
    if (meta?.groupId && byGroup.has(meta.groupId)) return byGroup.get(meta.groupId);
    return (meta?.organisationId && byOrg.get(meta.organisationId)) || defaultCfg;
  };

  // Resolve category/weight from the CURRENT catalogue keyed by process name,
  // not from the appId stamped at upload time. This makes (re)classifying an app
  // apply to every user and retroactively to existing events in the rollup window.
  const apps = await prisma.monitoredApp.findMany({
    select: { processName: true, displayName: true, weight: true, category: true },
  });
  const appByProc = new Map(apps.map((a) => [a.processName.toUpperCase(), a]));
  const titleRules = await getTitleRules();

  // Per-company overrides, layered over the global catalogue/rules. Present for an
  // org ⇒ wins for that org; absent ⇒ the global default applies.
  const orgAppRows = await prisma.orgAppClassification.findMany({
    select: { organisationId: true, processName: true, displayName: true, weight: true, category: true, customCategory: true },
  });
  const orgAppByOrg = new Map();
  for (const r of orgAppRows) {
    if (!orgAppByOrg.has(r.organisationId)) orgAppByOrg.set(r.organisationId, new Map());
    // Effective category folds in the company's custom category name (if set).
    orgAppByOrg.get(r.organisationId).set(r.processName.toUpperCase(), { ...r, category: r.customCategory || r.category });
  }
  const orgTitleRows = await prisma.orgTitleRule.findMany({
    select: { organisationId: true, keyword: true, weight: true, category: true },
  });
  const orgTitleByOrg = new Map();
  for (const r of orgTitleRows) {
    if (!orgTitleByOrg.has(r.organisationId)) orgTitleByOrg.set(r.organisationId, []);
    orgTitleByOrg.get(r.organisationId).push(r);
  }
  // Effective (merged) maps per org, cached. Company override wins; company title
  // rules take precedence and the longest keyword matches first.
  const mergedCache = new Map();
  const mergedFor = (orgId) => {
    const key = orgId || '__global__';
    if (mergedCache.has(key)) return mergedCache.get(key);
    let appMap = appByProc;
    const ov = orgId && orgAppByOrg.get(orgId);
    if (ov && ov.size) { appMap = new Map(appByProc); for (const [p, a] of ov) appMap.set(p, a); }
    let rules = titleRules;
    const orules = orgId && orgTitleByOrg.get(orgId);
    if (orules && orules.length) {
      rules = [...orules, ...titleRules].sort((a, b) => (b.keyword?.length || 0) - (a.keyword?.length || 0));
    }
    const merged = { appMap, rules };
    mergedCache.set(key, merged);
    return merged;
  };

  // Collect each employee-day's raw events; the per-day aggregation (with
  // cross-device de-dup) happens after, in aggregateEmployeeDay.
  // group key = `${employeeId}|${YYYY-MM-DD}`
  // G9: grouped by the LOCAL date in the employee's timezone, and split at
  // local midnight, so 23:30-00:30 counts half on each day. summaryDate is the
  // local date stored as UTC midnight of that date.
  const groups = new Map();
  for (const e of events) {
    const tz = cfgForEmp(e.employeeId).timezone || 'Europe/London';
    const startMs = new Date(e.startTime).getTime();
    const sec = Math.max(1, e.durationSec || 0);
    for (const piece of splitAtLocalMidnight(startMs, startMs + sec * 1000, tz)) {
      const day = new Date(`${piece.date}T00:00:00Z`);
      const key = `${e.employeeId}|${day.toISOString()}`;
      if (onlyKeys && !onlyKeys.has(key)) continue;
      if (!groups.has(key)) groups.set(key, { employeeId: e.employeeId, summaryDate: day, raw: [] });
      groups.get(key).raw.push({ processName: e.processName, windowTitle: e.windowTitle, isIdle: e.isIdle, startMs: piece.startMs, endMs: piece.endMs });
      if (!groups.get(key).deviceId) groups.get(key).deviceId = e.deviceId;
    }
  }

  // C3: session events for these people, for attendance figures. Days that
  // were dirtied only by session events get an (activity-free) group.
  const sessionsByEmp = await loadSessionEvents(groups, onlyKeys, employeeIds);
  if (onlyKeys) {
    for (const key of onlyKeys) {
      if (groups.has(key)) continue;
      const [employeeId, iso] = key.split('|');
      if (!sessionsByEmp.get(employeeId)?.length) continue;
      groups.set(key, { employeeId, summaryDate: new Date(iso), raw: [] });
    }
  }

  // G12: office-hours seconds per employee-day where the agent was not
  // reporting (SILENT, NEVER_REPORTED, NOT_MONITORED), minus time covered by
  // uploaded activity. Uses the person's primary device, else the device of
  // that day's events.
  const healthByDevice = await loadHealthTransitions(groups.values(), metaByEmp);

  // Tenant + customer are denormalised onto each summary (resolved above via
  // metaByEmp) so dashboard reads filter without joins and `scopeFor` applies.
  let summariesUpserted = 0;
  for (const g of groups.values()) {
    const meta = metaByEmp.get(g.employeeId);
    const merged = mergedFor(meta?.organisationId);
    // C3: attendance for the local day; idle time while locked or asleep is dropped.
    const tz = cfgForEmp(g.employeeId).timezone || 'Europe/London';
    const date = g.summaryDate.toISOString().slice(0, 10);
    const next = new Date(g.summaryDate); next.setUTCDate(next.getUTCDate() + 1);
    const att = attendanceForDay(sessionsByEmp.get(g.employeeId) || [], g.raw, { dayStartMs: localMidnightUtc(date, tz), dayEndMs: localMidnightUtc(next.toISOString().slice(0, 10), tz) });
    const agg = aggregateEmployeeDay(clipIdleToPresence(g.raw, att.away), cfgForEmp(g.employeeId), merged);
    const topApps = [...agg.appSec.values()].sort((a, b) => b.sec - a.sec).slice(0, 5);
    const fields = {
      customerId: meta?.customerId ?? null,
      organisationId: meta?.organisationId ?? null,
      groupId: meta?.groupId ?? null,
      activeSec: agg.activeSec, idleSec: agg.idleSec,
      productiveSec: agg.productiveSec, neutralSec: agg.neutralSec, nonProductiveSec: agg.nonProductiveSec,
      overtimeSec: agg.overtimeSec, overtimeProductiveSec: agg.overtimeProductiveSec,
      byCategory: agg.byCategory, topApps,
      noDataSec: noDataSecFor(g, meta, healthByDevice, cfgForEmp(g.employeeId)),
      firstSignInAt: att.firstSignInAt, signInEstimated: att.signInEstimated, lastSignOutAt: att.lastSignOutAt,
      lockedSec: att.lockedSec, signInCount: att.signInCount, lastSessionEvent: att.lastSessionEvent,
    };
    await prisma.activitySummary.upsert({
      where: { employeeId_summaryDate: { employeeId: g.employeeId, summaryDate: g.summaryDate } },
      update: fields,
      create: { employeeId: g.employeeId, summaryDate: g.summaryDate, ...fields },
    });
    summariesUpserted++;
  }

  return { eventsProcessed: events.length, summariesUpserted };
}

// C3: session events per employee over the span of the days being rolled up
// (2-day margin each side covers any timezone), plus each person's last event
// before that span so a day that starts locked is known.
async function loadSessionEvents(groups, onlyKeys, employeeIds) {
  const byEmp = new Map();
  const times = [...groups.values()].map((g) => g.summaryDate.getTime());
  if (onlyKeys) for (const k of onlyKeys) times.push(new Date(k.split('|')[1]).getTime());
  if (!times.length || !employeeIds.length) return byEmp;
  const from = new Date(Math.min(...times) - 2 * 86400_000);
  const to = new Date(Math.max(...times) + 3 * 86400_000);
  try {
    const [inside, before] = await Promise.all([
      prisma.sessionEvent.findMany({ where: { employeeId: { in: employeeIds }, occurredAt: { gte: from, lt: to } }, select: { employeeId: true, type: true, occurredAt: true } }),
      prisma.sessionEvent.findMany({ where: { employeeId: { in: employeeIds }, occurredAt: { lt: from, gte: new Date(from.getTime() - 7 * 86400_000) } }, orderBy: { occurredAt: 'desc' }, distinct: ['employeeId'], select: { employeeId: true, type: true, occurredAt: true } }),
    ]);
    for (const e of [...before, ...inside]) {
      if (!byEmp.has(e.employeeId)) byEmp.set(e.employeeId, []);
      byEmp.get(e.employeeId).push(e);
    }
  } catch (e) {
    console.error(`[rollup] could not load session events: ${e.message}`);
  }
  return byEmp;
}

// G12: monitor transitions for the devices behind `groups`, over the span of
// their days (plus the last transition before it, for the starting state).
async function loadHealthTransitions(groups, metaByEmp) {
  const list = [...groups];
  const byDevice = new Map();
  if (!list.length) return byDevice;
  const deviceIds = [...new Set(list.map((g) => metaByEmp.get(g.employeeId)?.primaryDeviceId || g.deviceId).filter(Boolean))];
  if (!deviceIds.length) return byDevice;
  const times = list.map((g) => g.summaryDate.getTime());
  const from = new Date(Math.min(...times) - 2 * 86400_000);
  const to = new Date(Math.max(...times) + 3 * 86400_000);
  try {
    const [inside, before] = await Promise.all([
      prisma.deviceHealthEvent.findMany({ where: { deviceId: { in: deviceIds }, source: 'monitor', at: { gte: from, lt: to } }, select: { deviceId: true, at: true, state: true } }),
      prisma.deviceHealthEvent.findMany({ where: { deviceId: { in: deviceIds }, source: 'monitor', at: { lt: from } }, orderBy: { at: 'desc' }, distinct: ['deviceId'], select: { deviceId: true, at: true, state: true } }),
    ]);
    for (const e of [...before, ...inside]) {
      if (!byDevice.has(e.deviceId)) byDevice.set(e.deviceId, []);
      byDevice.get(e.deviceId).push(e);
    }
  } catch (e) {
    console.error(`[rollup] could not load device health for gaps: ${e.message}`);
  }
  return byDevice;
}

function noDataSecFor(g, meta, healthByDevice, cfg) {
  const deviceId = meta?.primaryDeviceId || g.deviceId;
  const transitions = deviceId && healthByDevice.get(deviceId);
  if (!transitions?.length) return 0;
  const date = g.summaryDate.toISOString().slice(0, 10);
  // Wide window, then keep only this local date's office seconds.
  const fromMs = g.summaryDate.getTime() - 86400_000;
  const toMs = g.summaryDate.getTime() + 2 * 86400_000;
  const gaps = subtractCovered(gapPeriods(transitions, fromMs, toMs), g.raw);
  return officeGapSecondsByDate(gaps, cfg).get(date) || 0;
}

// Delete raw events older than the retention window. Summaries are untouched.
export async function runMonitoringRetention() {
  const cutoff = dateOnly(new Date());
  cutoff.setUTCDate(cutoff.getUTCDate() - RETENTION_DAYS);

  const [act, sess] = await Promise.all([
    prisma.activityEvent.deleteMany({ where: { startTime: { lt: cutoff } } }),
    prisma.sessionEvent.deleteMany({ where: { occurredAt: { lt: cutoff } } }),
  ]);

  return { deletedEvents: act.count, deletedSessionEvents: sess.count };
}
