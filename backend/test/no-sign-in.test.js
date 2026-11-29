import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { checkDue, notSignedIn, checkNoSignIn } from '../src/lib/attendance-alerts.js';
import { mergeRule } from '../src/lib/alerts.js';
import { renderAlert } from '../src/lib/alert-templates.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}
const setting = { timezone: 'Europe/London', bankHolidays: 'UK' };

test('C6: off by default; company turns it on with its own time', () => {
  assert.equal(mergeRule('NO_SIGN_IN_BY', null).enabled, false);
  const r = mergeRule('NO_SIGN_IN_BY', { enabled: true, threshold: { time: '09:30', days: '1,2,3,4' } });
  assert.equal(r.enabled, true);
  assert.equal(r.time, '09:30');
  assert.deepEqual(r.roles, ['ORG_ADMIN', 'GROUP_ADMIN']);
});

test('C6: due from the set time on configured working days, not on holidays', () => {
  const rule = { enabled: true, time: '10:00', days: '1,2,3,4,5' };
  assert.equal(checkDue(rule, setting, new Date('2026-12-01T09:59:00Z')), false); // Tue 09:59
  assert.equal(checkDue(rule, setting, new Date('2026-12-01T10:00:00Z')), true);
  assert.equal(checkDue(rule, setting, new Date('2026-12-05T11:00:00Z')), false); // Saturday
  assert.equal(checkDue(rule, setting, new Date('2026-12-25T11:00:00Z')), false); // Christmas
  assert.equal(checkDue({ ...rule, enabled: false }, setting, new Date('2026-12-01T11:00:00Z')), false);
});

test('C6: snoozed people are skipped', () => {
  const quiet = { holidayOrgs: new Set(), devices: new Set(), employees: new Set(['onleave']) };
  const out = notSignedIn([{ id: 'late' }, { id: 'onleave' }, { id: 'here' }], new Set(['here']), quiet, 'o1');
  assert.deepEqual(out.map((e) => e.id), ['late']);
});

test('C6 AC: rule at 10:00, no LOGIN by then on a working day -> one alert for that person, not repeated', async () => {
  const alerts = [];
  const openAlert = async (a) => { if (alerts.some((x) => x.employeeId === a.employeeId && x.state === 'OPEN')) return null; const row = { ...a, state: 'OPEN' }; alerts.push(row); return row; };
  const fakes = {
    monitoringSetting: { findUnique: async () => setting },
    alert: { updateMany: async () => ({ count: 0 }) },
    companyHoliday: { findMany: async () => [] },
    monitoredEmployee: { findMany: async () => [{ id: 'sam', primaryDeviceId: 'd1' }, { id: 'ann', primaryDeviceId: 'd2' }] },
    sessionEvent: { findMany: async () => [{ employeeId: 'ann' }] },
    activityEvent: { findMany: async () => [] },
    alertSnooze: { findMany: async () => [] },
  };
  const rule = { enabled: true, time: '10:00', days: '1,2,3,4,5' };
  const now = new Date('2026-12-01T10:05:00Z');
  await withFakes(fakes, async () => {
    const r1 = await checkNoSignIn({ org: { id: 'o1' }, rule, now, openAlert });
    const r2 = await checkNoSignIn({ org: { id: 'o1' }, rule, now: new Date('2026-12-01T10:10:00Z'), openAlert });
    assert.equal(r1.opened, 1);
    assert.equal(r2.opened, 0);
  });
  assert.deepEqual(alerts.map((a) => [a.employeeId, a.type, a.details.time]), [['sam', 'NO_SIGN_IN_BY', '10:00']]);
  const mail = renderAlert('NO_SIGN_IN_BY', { person: { name: 'Sam' }, details: alerts[0].details, company: { name: 'Acme' } });
  assert.match(mail.subject, /Sam has not signed in by 10:00/);
});
