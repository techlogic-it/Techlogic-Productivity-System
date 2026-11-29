import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { attendanceForDay, clipIdleToPresence } from '../src/lib/attendance.js';
import { runMonitoringRollup } from '../src/lib/monitoring-rollup.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}
const T = (s) => Date.parse(s);
// London summer time: local = UTC+1.
const day = { dayStartMs: T('2026-07-01T00:00:00+01:00'), dayEndMs: T('2026-07-02T00:00:00+01:00'), nowMs: T('2026-07-03T00:00:00Z') };

test('C3 AC: LOGIN 08:52, LOGOUT 17:31 local; locked time = sum of lock periods', () => {
  const ev = [
    { type: 'LOGIN', occurredAt: '2026-07-01T08:52:00+01:00' },
    { type: 'LOCK', occurredAt: '2026-07-01T10:00:00+01:00' },
    { type: 'UNLOCK', occurredAt: '2026-07-01T10:15:00+01:00' },
    { type: 'LOCK', occurredAt: '2026-07-01T12:30:00+01:00' },
    { type: 'UNLOCK', occurredAt: '2026-07-01T13:15:00+01:00' },
    { type: 'LOGOUT', occurredAt: '2026-07-01T17:31:00+01:00' },
  ];
  const a = attendanceForDay(ev, [], day);
  assert.equal(a.firstSignInAt.toISOString(), '2026-07-01T07:52:00.000Z');
  assert.equal(a.lastSignOutAt.toISOString(), '2026-07-01T16:31:00.000Z');
  assert.equal(a.lockedSec, (15 + 45) * 60);
  assert.equal(a.signInCount, 1);
  assert.equal(a.signInEstimated, false);
  assert.equal(a.lastSessionEvent, 'LOGOUT');
});

test('C3: no LOGIN (agent started late) falls back to first activity, flagged estimated', () => {
  const a = attendanceForDay([{ type: 'AGENT_START', occurredAt: '2026-07-01T09:10:00+01:00' }], [{ startMs: T('2026-07-01T09:11:00+01:00'), endMs: T('2026-07-01T09:20:00+01:00') }], day);
  assert.equal(a.firstSignInAt.toISOString(), '2026-07-01T08:11:00.000Z');
  assert.equal(a.signInEstimated, true);
});

test('C3: a lock carried over midnight and sleep inside a lock count once', () => {
  const ev = [
    { type: 'LOCK', occurredAt: '2026-06-30T22:00:00+01:00' }, // before the day
    { type: 'UNLOCK', occurredAt: '2026-07-01T08:00:00+01:00' },
    { type: 'LOCK', occurredAt: '2026-07-01T12:00:00+01:00' },
    { type: 'SLEEP', occurredAt: '2026-07-01T12:10:00+01:00' },
    { type: 'WAKE', occurredAt: '2026-07-01T12:50:00+01:00' }, // still locked
    { type: 'UNLOCK', occurredAt: '2026-07-01T13:00:00+01:00' },
  ];
  const a = attendanceForDay(ev, [], day);
  assert.equal(a.lockedSec, 8 * 3600 + 3600);
  assert.equal(a.away.length, 2);
});

test('C3: idle time inside a lock is dropped, active kept', () => {
  const away = [{ startMs: 100, endMs: 200 }];
  const out = clipIdleToPresence([{ isIdle: true, startMs: 50, endMs: 250 }, { isIdle: false, startMs: 120, endMs: 130 }], away);
  assert.deepEqual(out.map((p) => [p.isIdle, p.startMs, p.endMs]), [[true, 50, 100], [true, 200, 250], [false, 120, 130]]);
});

test('C3: rollup writes attendance fields, and a day with only session events gets a row', async () => {
  const d = new Date('2026-07-01T00:00:00Z');
  const upserts = [];
  const empty = { findMany: async () => [] };
  await withFakes({
    rollupQueue: { findMany: async ({ where }) => (where?.background ? [] : [{ employeeId: 'e1', summaryDate: d, queuedAt: new Date() }]), deleteMany: async () => ({ count: 1 }) },
    activityEvent: empty,
    sessionEvent: { findMany: async ({ where }) => (where.occurredAt.lt > d ? [
      { employeeId: 'e1', type: 'LOGIN', occurredAt: new Date('2026-07-01T08:52:00+01:00') },
      { employeeId: 'e1', type: 'LOGOUT', occurredAt: new Date('2026-07-01T17:31:00+01:00') },
    ] : []) },
    monitoringSetting: { findMany: async () => [{ organisationId: null, officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' }] },
    group: empty,
    monitoredEmployee: { findMany: async () => [{ id: 'e1', customerId: null, organisationId: 'o1', groupId: null, primaryDeviceId: null }] },
    monitoredApp: empty, titleRule: empty, orgAppClassification: empty, orgTitleRule: empty, deviceHealthEvent: empty,
    activitySummary: { upsert: async (a) => { upserts.push(a); return a.create; } },
  }, async () => {
    await runMonitoringRollup({ mode: 'incremental' });
  });
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].create.firstSignInAt.toISOString(), '2026-07-01T07:52:00.000Z');
  assert.equal(upserts[0].create.lastSignOutAt.toISOString(), '2026-07-01T16:31:00.000Z');
  assert.equal(upserts[0].create.signInCount, 1);
});
