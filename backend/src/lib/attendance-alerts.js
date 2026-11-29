// "Not signed in by" alert (story C6). Optional per company (off by default):
// at the configured time on the configured days, anyone with no sign-in yet
// today gets one NO_SIGN_IN_BY alert, sent to their department manager and
// the admins (E4 recipients). Snoozed people and company holidays are skipped
// (D9). A sign-in counts as a LOGIN session event or, for agents that do not
// send session events, any activity today.

import prisma from '../prisma.js';
import { localDate, localTimeInfo } from './monitoring-rollup.js';
import { localMidnightUtc } from './data-gaps.js';
import { holidayOn, loadQuiet, isQuiet } from './snooze.js';

const toMin = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

// Pure: should the check run now for this company? rule: { enabled, time, days }.
export function checkDue(rule, setting, now = new Date(), customHolidays = []) {
  if (!rule?.enabled) return false;
  const tz = setting?.timezone || 'Europe/London';
  const { dayNum, minutesOfDay } = localTimeInfo(now, tz);
  const days = new Set(String(rule.days || '1,2,3,4,5').split(',').map((d) => Number(d.trim())));
  if (!days.has(dayNum)) return false;
  if (holidayOn(localDate(now.getTime(), tz), setting?.bankHolidays || 'UK', customHolidays)) return false;
  const at = toMin(rule.time);
  return at != null && minutesOfDay >= at;
}

// Pure: people with no sign-in today. signedIn: Set of employee ids seen today.
export function notSignedIn(employees, signedIn, quiet, organisationId) {
  return employees.filter((e) => !signedIn.has(e.id) && !isQuiet(quiet, { organisationId, employeeId: e.id, deviceId: e.primaryDeviceId }));
}

// Runs inside runAlertChecks for one company. openAlert is passed in to avoid
// an import cycle with alerts.js.
export async function checkNoSignIn({ org, rule, now = new Date(), openAlert }) {
  const setting = await prisma.monitoringSetting.findUnique({ where: { organisationId: org.id }, select: { timezone: true, bankHolidays: true } });
  const tz = setting?.timezone || 'Europe/London';
  const today = localDate(now.getTime(), tz);

  // Yesterday's (or older) open alerts close quietly: each day stands alone.
  await prisma.alert.updateMany({
    where: { organisationId: org.id, type: 'NO_SIGN_IN_BY', state: { in: ['OPEN', 'ACKNOWLEDGED'] }, firstSeenAt: { lt: new Date(localMidnightUtc(today, tz)) } },
    data: { state: 'RESOLVED', resolvedAt: now },
  });

  const holidays = await prisma.companyHoliday.findMany({ where: { organisationId: org.id }, select: { date: true, name: true } });
  if (!checkDue(rule, setting, now, holidays)) return { checked: false };

  const dayStart = new Date(localMidnightUtc(today, tz));
  const employees = await prisma.monitoredEmployee.findMany({ where: { organisationId: org.id, isActive: true }, select: { id: true, primaryDeviceId: true } });
  if (!employees.length) return { checked: true, opened: 0 };
  const ids = employees.map((e) => e.id);
  const [logins, activity] = await Promise.all([
    prisma.sessionEvent.findMany({ where: { employeeId: { in: ids }, type: 'LOGIN', occurredAt: { gte: dayStart, lte: now } }, select: { employeeId: true }, distinct: ['employeeId'] }),
    prisma.activityEvent.findMany({ where: { employeeId: { in: ids }, startTime: { gte: dayStart, lte: now } }, select: { employeeId: true }, distinct: ['employeeId'] }),
  ]);
  const signedIn = new Set([...logins, ...activity].map((r) => r.employeeId));
  const quiet = await loadQuiet([{ id: org.id, timezone: tz, bankHolidays: setting?.bankHolidays }], now);
  let opened = 0;
  for (const e of notSignedIn(employees, signedIn, quiet, org.id)) {
    const a = await openAlert({ organisationId: org.id, type: 'NO_SIGN_IN_BY', employeeId: e.id, details: { date: today, time: rule.time, employeeId: e.id }, now });
    if (a) opened++;
  }
  // People who have signed in since: close their alert for today, quietly.
  if (signedIn.size) {
    await prisma.alert.updateMany({ where: { organisationId: org.id, type: 'NO_SIGN_IN_BY', employeeId: { in: [...signedIn] }, state: { in: ['OPEN', 'ACKNOWLEDGED'] } }, data: { state: 'RESOLVED', resolvedAt: now } });
  }
  return { checked: true, opened };
}
