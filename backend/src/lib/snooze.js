// Snooze for leave, leavers and spare PCs, and company bank holidays (story
// D9). A snoozed person or device, or a whole company on a bank holiday, is
// treated as outside working hours by the liveness monitor, so a PC that is
// not reporting shows OFFLINE_EXPECTED and no alert is raised. When the
// snooze ends (the day after `untilDate`, company time), a PC that is still
// silent goes SILENT on the next working check and alerts as normal.

import prisma from '../prisma.js';
import { localDate } from './monitoring-rollup.js';
import { localMidnightUtc } from './data-gaps.js';

export const SNOOZE_REASONS = ['HOLIDAY', 'SICK', 'SPARE_PC', 'LEAVER', 'OTHER'];
export const REASON_LABEL = { HOLIDAY: 'Holiday', SICK: 'Sick', SPARE_PC: 'Spare PC', LEAVER: 'Leaver', OTHER: 'Other' };
export const HOLIDAY_CALENDARS = ['UK', 'NONE'];

const iso = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
const dow = (s) => new Date(`${s}T00:00:00Z`).getUTCDay(); // 0 = Sunday
const addDays = (s, n) => { const d = new Date(`${s}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Easter Sunday (Gregorian, anonymous algorithm).
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(y, month, day);
}
const firstMonday = (y, m) => { let s = iso(y, m, 1); while (dow(s) !== 1) s = addDays(s, 1); return s; };
const lastMonday = (y, m) => { let s = addDays(iso(y, m + 1, 1), -1); while (dow(s) !== 1) s = addDays(s, -1); return s; };

// Pure: England and Wales bank holidays for a year, with weekend substitutes.
// One-off holidays (coronations, jubilees) are added per company as custom days.
export function ukBankHolidays(year) {
  const out = [];
  let ny = iso(year, 1, 1);
  if (dow(ny) === 6) ny = addDays(ny, 2); else if (dow(ny) === 0) ny = addDays(ny, 1);
  out.push({ date: ny, name: "New Year's Day" });
  const es = easter(year);
  out.push({ date: addDays(es, -2), name: 'Good Friday' }, { date: addDays(es, 1), name: 'Easter Monday' });
  out.push({ date: firstMonday(year, 5), name: 'Early May bank holiday' });
  out.push({ date: lastMonday(year, 5), name: 'Spring bank holiday' });
  out.push({ date: lastMonday(year, 8), name: 'Summer bank holiday' });
  const xmas = iso(year, 12, 25), boxing = iso(year, 12, 26);
  if (dow(xmas) === 6) out.push({ date: addDays(xmas, 2), name: 'Christmas Day (substitute)' }, { date: addDays(boxing, 2), name: 'Boxing Day (substitute)' });
  else if (dow(xmas) === 0) out.push({ date: boxing, name: 'Boxing Day' }, { date: addDays(xmas, 2), name: 'Christmas Day (substitute)' });
  else if (dow(xmas) === 5) out.push({ date: xmas, name: 'Christmas Day' }, { date: addDays(boxing, 2), name: 'Boxing Day (substitute)' });
  else out.push({ date: xmas, name: 'Christmas Day' }, { date: boxing, name: 'Boxing Day' });
  return out;
}

// Pure: is `dateStr` a holiday for a company? calendar: 'UK' | 'NONE';
// custom: [{ date }] the company added.
export function holidayOn(dateStr, calendar = 'UK', custom = []) {
  const c = custom.find((h) => h.date === dateStr);
  if (c) return c;
  if (calendar === 'UK') return ukBankHolidays(Number(dateStr.slice(0, 4))).find((h) => h.date === dateStr) || null;
  return null;
}

// Pure: is a snooze row in force on local date `today`?
export const snoozeActive = (s, today) => !s.endedAt && s.untilDate >= today;

// Pure: validate a snooze request body. Returns { error } or { value }.
export function validateSnooze(body, today) {
  const { employeeId = null, deviceId = null, untilDate, reason = 'OTHER', note = null } = body || {};
  if (!employeeId && !deviceId) return { error: 'Choose a person or a device' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(untilDate || '') || Number.isNaN(Date.parse(untilDate))) return { error: 'untilDate must be YYYY-MM-DD' };
  if (untilDate < today) return { error: 'untilDate is in the past' };
  if (!SNOOZE_REASONS.includes(reason)) return { error: `reason must be one of ${SNOOZE_REASONS.join(', ')}` };
  return { value: { employeeId, deviceId, untilDate, reason, note: note ? String(note).slice(0, 500) : null } };
}

// For the liveness monitor: which companies are on holiday today, and which
// devices and people are snoozed. orgs: [{ id, timezone, bankHolidays }].
export async function loadQuiet(orgs, now = new Date()) {
  const ids = orgs.map((o) => o.id);
  const [snoozes, custom] = await Promise.all([
    // Active snoozes, plus those that ended in the last 8 days (for quietEndedAt).
    prisma.alertSnooze.findMany({ where: { organisationId: { in: ids }, untilDate: { gte: localDate(now.getTime() - 8 * 86400_000, 'UTC') }, OR: [{ endedAt: null }, { endedAt: { gte: new Date(now.getTime() - 8 * 86400_000) } }] } }),
    prisma.companyHoliday.findMany({ where: { organisationId: { in: ids } } }),
  ]);
  const today = new Map(orgs.map((o) => [o.id, localDate(now.getTime(), o.timezone || 'Europe/London')]));
  const holidayOrgs = new Set();
  for (const o of orgs) {
    if (holidayOn(today.get(o.id), o.bankHolidays || 'UK', custom.filter((c) => c.organisationId === o.id))) holidayOrgs.add(o.id);
  }
  const devices = new Set(), employees = new Set();
  // When each person's/device's latest snooze ended (ms). A week of leave
  // must not make the PC STALE (which never alerts): the stale clock starts
  // again when the snooze ends, so alerts resume if it is still silent.
  const quietEndedAt = new Map();
  const tzOf = new Map(orgs.map((o) => [o.id, o.timezone || 'Europe/London']));
  for (const s of snoozes) {
    if (snoozeActive(s, today.get(s.organisationId))) {
      if (s.deviceId) devices.add(s.deviceId);
      if (s.employeeId) employees.add(s.employeeId);
      continue;
    }
    const next = new Date(`${s.untilDate}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
    const end = s.endedAt ? new Date(s.endedAt).getTime() : localMidnightUtc(next.toISOString().slice(0, 10), tzOf.get(s.organisationId));
    for (const k of [s.deviceId, s.employeeId].filter(Boolean)) quietEndedAt.set(k, Math.max(quietEndedAt.get(k) || 0, end));
  }
  return { holidayOrgs, devices, employees, quietEndedAt };
}

// Pure: is this device quiet (holiday, device snooze or person snooze)?
export function isQuiet(quiet, { organisationId, deviceId, employeeId }) {
  if (!quiet) return false;
  return quiet.holidayOrgs.has(organisationId) || (!!deviceId && quiet.devices.has(deviceId)) || (!!employeeId && quiet.employees.has(employeeId));
}

// Pure: latest end of a snooze for this device or person (ms), or null.
export function quietEndedFor(quiet, { deviceId, employeeId }) {
  const m = quiet?.quietEndedAt;
  if (!m) return null;
  const v = Math.max(m.get(deviceId) || 0, m.get(employeeId) || 0);
  return v || null;
}

// For the alert engine: should an alert for this person/device be suppressed?
export async function isSnoozed({ organisationId, employeeId = null, deviceId = null }, now = new Date()) {
  if (!organisationId || (!employeeId && !deviceId)) return false;
  const setting = await prisma.monitoringSetting.findUnique({ where: { organisationId }, select: { timezone: true, bankHolidays: true } });
  const quiet = await loadQuiet([{ id: organisationId, timezone: setting?.timezone, bankHolidays: setting?.bankHolidays }], now);
  return isQuiet(quiet, { organisationId, deviceId, employeeId });
}
