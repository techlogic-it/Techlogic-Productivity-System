// "Inactive too long" alert (PT-112). Optional per company (off by default):
// during office hours, a person shown as Idle (away from the keyboard) or
// Locked for longer than the threshold (default 90 minutes) gets one
// INACTIVE_TOO_LONG alert, emailed to their department manager and the
// admins. It closes quietly when they are back or office hours end.
// Snoozed people and company holidays are skipped.

import prisma from '../prisma.js';
import { liveStatus, latestSessionByEmployee } from './live-status.js';
import { officeConfigFor } from './monitoring-rollup.js';
import { isOfficeTime } from './outside-hours.js';
import { loadQuiet, isQuiet } from './snooze.js';

const AWAY = new Set(['idle', 'locked']);

// Pure: is this person away for longer than the threshold right now?
// status = liveStatus(...) result.
export function awayTooLong(status, now, thresholdMinutes) {
  if (!status || !AWAY.has(status.key) || !status.since) return false;
  return now.getTime() - new Date(status.since).getTime() >= thresholdMinutes * 60_000;
}

// Runs inside runAlertChecks for one company. openAlert is passed in to
// avoid an import cycle with alerts.js.
export async function checkInactivity({ org, rule, now = new Date(), openAlert }) {
  const minutes = Number(rule.thresholdMinutes) || 90;
  const employees = await prisma.monitoredEmployee.findMany({
    where: { organisationId: org.id, isActive: true },
    select: { id: true, groupId: true, primaryDeviceId: true, primaryDevice: { select: { health: { select: { healthState: true, healthStateSince: true, sessionState: true, sessionStateSince: true, lastHeartbeatAt: true } } } } },
  });
  if (!employees.length) return { opened: 0 };
  const lastSession = await latestSessionByEmployee(prisma, employees.map((e) => e.id)).catch(() => new Map());
  const setting = await prisma.monitoringSetting.findUnique({ where: { organisationId: org.id }, select: { timezone: true, bankHolidays: true } });
  const quiet = await loadQuiet([{ id: org.id, timezone: setting?.timezone || 'Europe/London', bankHolidays: setting?.bankHolidays }], now);
  const cfgCache = new Map();
  const back = [];
  let opened = 0;
  for (const e of employees) {
    const key = e.groupId || '';
    if (!cfgCache.has(key)) cfgCache.set(key, await officeConfigFor(org.id, e.groupId));
    const status = liveStatus(e.primaryDevice?.health ?? null, lastSession.get(e.id) ?? null);
    const tooLong = isOfficeTime(now.getTime(), cfgCache.get(key)) && awayTooLong(status, now, minutes)
      && !isQuiet(quiet, { organisationId: org.id, employeeId: e.id, deviceId: e.primaryDeviceId });
    if (tooLong) {
      const a = await openAlert({ organisationId: org.id, type: 'INACTIVE_TOO_LONG', employeeId: e.id, details: { employeeId: e.id, status: status.status, since: status.since, minutes }, now });
      if (a) opened++;
    } else {
      back.push(e.id);
    }
  }
  // Back at the keyboard, or office hours over: close quietly.
  if (back.length) {
    await prisma.alert.updateMany({ where: { organisationId: org.id, type: 'INACTIVE_TOO_LONG', employeeId: { in: back }, state: { in: ['OPEN', 'ACKNOWLEDGED'] } }, data: { state: 'RESOLVED', resolvedAt: now } });
  }
  return { opened };
}
