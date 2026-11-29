import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { ukBankHolidays, holidayOn, snoozeActive, validateSnooze, isQuiet, isSnoozed } from '../src/lib/snooze.js';
import { classifyDevice, isWorkingTime } from '../src/lib/liveness.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('D9: UK bank holidays 2026 and 2027 (with substitutes)', () => {
  assert.deepEqual(ukBankHolidays(2026).map((h) => h.date), ['2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28']);
  assert.deepEqual(ukBankHolidays(2027).map((h) => h.date), ['2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28']);
  assert.equal(holidayOn('2026-12-28', 'UK').name, 'Boxing Day (substitute)');
  assert.equal(holidayOn('2026-12-28', 'NONE'), null);
  assert.equal(holidayOn('2026-06-15', 'NONE', [{ date: '2026-06-15', name: 'Company day' }]).name, 'Company day');
});

test('D9: snooze validation', () => {
  assert.match(validateSnooze({ untilDate: '2026-12-04' }, '2026-11-30').error, /person or a device/);
  assert.match(validateSnooze({ employeeId: 'e1', untilDate: '2026-11-01' }, '2026-11-30').error, /past/);
  assert.match(validateSnooze({ employeeId: 'e1', untilDate: '2026-12-04', reason: 'NAP' }, '2026-11-30').error, /reason/);
  assert.equal(validateSnooze({ employeeId: 'e1', untilDate: '2026-12-04', reason: 'HOLIDAY' }, '2026-11-30').value.reason, 'HOLIDAY');
});

test('D9 AC: snoozed until Friday -> OFFLINE_EXPECTED all week, SILENT again on Monday', () => {
  const snooze = { employeeId: 'e1', untilDate: '2026-12-04', endedAt: null }; // Friday
  const office = { officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' };
  const lastContact = new Date('2026-11-27T17:00:00Z'); // Friday before
  const device = (now, quiet, quietEndedAt = null) => classifyDevice({
    status: 'ACTIVE', lastHeartbeatAt: lastContact, lastSeenAt: lastContact, enrolledAt: new Date('2026-01-01'),
    working: isWorkingTime(office, now), quiet, quietEndedAt, previous: null,
  }, now);
  for (const day of ['2026-11-30', '2026-12-02', '2026-12-04']) {
    const now = new Date(`${day}T11:00:00Z`);
    const quiet = { holidayOrgs: new Set(), devices: new Set(), employees: new Set(snoozeActive(snooze, day) ? ['e1'] : []) };
    assert.equal(device(now, isQuiet(quiet, { organisationId: 'o1', deviceId: 'd1', employeeId: 'e1' })), 'OFFLINE_EXPECTED', day);
  }
  const monday = '2026-12-07';
  assert.equal(snoozeActive(snooze, monday), false);
  // 10 days since last contact, but the snooze ended at Saturday 00:00: not STALE, SILENT.
  assert.equal(device(new Date(`${monday}T11:00:00Z`), false, Date.parse('2026-12-05T00:00:00Z')), 'SILENT');
  // Without D9's stale-clock reset it would have been STALE (which never alerts).
  assert.equal(device(new Date(`${monday}T11:00:00Z`), false), 'STALE');
});

test('D9: ending a snooze early stops it', () => {
  assert.equal(snoozeActive({ untilDate: '2026-12-04', endedAt: new Date() }, '2026-12-01'), false);
});

test('D9: isSnoozed reads snoozes and the bank holiday calendar', async () => {
  const snoozes = [{ organisationId: 'o1', deviceId: 'spare', untilDate: '2099-01-01', endedAt: null }];
  await withFakes({
    monitoringSetting: { findUnique: async () => ({ timezone: 'Europe/London', bankHolidays: 'UK' }) },
    alertSnooze: { findMany: async () => snoozes },
    companyHoliday: { findMany: async () => [] },
  }, async () => {
    const workday = new Date('2026-12-01T10:00:00Z');
    assert.equal(await isSnoozed({ organisationId: 'o1', deviceId: 'spare' }, workday), true);
    assert.equal(await isSnoozed({ organisationId: 'o1', deviceId: 'other' }, workday), false);
    assert.equal(await isSnoozed({ organisationId: 'o1', deviceId: 'other' }, new Date('2026-12-25T10:00:00Z')), true, 'Christmas Day');
  });
});
