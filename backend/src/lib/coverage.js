// Company and provider health overview (story D6). Coverage today = devices
// reporting / devices expected:
//   expected      active devices, minus retired, disabled, stale and snoozed (D9)
//   not reporting SILENT, NEVER_REPORTED, NOT_MONITORED
//   coverage %    (expected - not reporting) / expected
// A company below 90% on one of its working days is highlighted, and an open
// COMPANY_COVERAGE_LOW alert (fed by runAlertChecks) lists it on the Alerts page.

import prisma from '../prisma.js';
import { getMonitoringSettings, localDate } from './monitoring-rollup.js';
import { isWorkingTime } from './liveness.js';
import { loadQuiet, holidayOn } from './snooze.js';

export const NOT_REPORTING = new Set(['SILENT', 'NEVER_REPORTED', 'NOT_MONITORED']);
const NOT_EXPECTED = new Set(['RETIRED', 'DISABLED', 'STALE']);
export const LOW_COVERAGE_PCT = 90;

// Pure. devices: [{ state, quiet }]. workingDay: is today a working day there.
export function companyCoverage(devices, { workingDay = true, thresholdPct = LOW_COVERAGE_PCT } = {}) {
  const byState = {};
  let expected = 0, notReporting = 0;
  for (const d of devices) {
    const state = d.state || 'UNKNOWN';
    byState[state] = (byState[state] || 0) + 1;
    if (NOT_EXPECTED.has(state) || d.quiet) continue;
    expected++;
    if (NOT_REPORTING.has(state)) notReporting++;
  }
  const reporting = expected - notReporting;
  const coveragePct = expected ? Math.round((reporting / expected) * 100) : null;
  return { expected, reporting, notReporting, coveragePct, byState, workingDay, low: workingDay && coveragePct != null && coveragePct < thresholdPct };
}

// Pure: sort worst first (lowest coverage; companies with nothing expected last).
export function sortWorstFirst(rows) {
  return [...rows].sort((a, b) => (a.coveragePct ?? 101) - (b.coveragePct ?? 101) || a.name.localeCompare(b.name));
}

// Pure: is `now` on a working day for this company (ignores office hours)?
export function isWorkingDay(setting, now = new Date(), customHolidays = []) {
  const tz = setting?.timezone || 'Europe/London';
  if (holidayOn(localDate(now.getTime(), tz), setting?.bankHolidays || 'UK', customHolidays)) return false;
  return isWorkingTime({ ...setting, timezone: tz, officeStart: '00:00', officeEnd: '23:59' }, now);
}

// Coverage per company for the companies in `orgWhere` (a Prisma where on Organisation).
export async function coverageOverview(orgWhere = {}, now = new Date()) {
  const orgs = await prisma.organisation.findMany({ where: { ...orgWhere, status: 'ACTIVE' }, select: { id: true, name: true } });
  if (!orgs.length) return [];
  const ids = orgs.map((o) => o.id);
  const [devices, holidays] = await Promise.all([
    prisma.monitoredDevice.findMany({ where: { organisationId: { in: ids }, status: 'ACTIVE' }, select: { id: true, organisationId: true, ownerEmployeeId: true, health: { select: { healthState: true } } } }),
    prisma.companyHoliday.findMany({ where: { organisationId: { in: ids } }, select: { organisationId: true, date: true, name: true } }),
  ]);
  const settings = new Map();
  for (const id of ids) settings.set(id, await getMonitoringSettings(id));
  const quiet = await loadQuiet(ids.map((id) => ({ id, timezone: settings.get(id)?.timezone, bankHolidays: settings.get(id)?.bankHolidays })), now);
  return sortWorstFirst(orgs.map((o) => {
    const list = devices.filter((d) => d.organisationId === o.id).map((d) => ({
      state: d.health?.healthState,
      quiet: quiet.devices.has(d.id) || (d.ownerEmployeeId && quiet.employees.has(d.ownerEmployeeId)),
    }));
    const workingDay = isWorkingDay(settings.get(o.id), now, holidays.filter((h) => h.organisationId === o.id));
    return { organisationId: o.id, name: o.name, ...companyCoverage(list, { workingDay }) };
  }));
}
