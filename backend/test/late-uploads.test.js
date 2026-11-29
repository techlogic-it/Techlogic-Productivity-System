import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { dirtyKeys } from '../src/lib/rollup-queue.js';
import { eventWindows, runMonitoringRollup } from '../src/lib/monitoring-rollup.js';
import { validateActivityEvents } from '../src/lib/activity-events.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

const DAY = 86400_000;
const utcMidnight = (ms) => { const d = new Date(ms); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())); };

test('G10: an event 12 days old is accepted and marks its own day dirty', () => {
  const now = new Date();
  const start = new Date(utcMidnight(now.getTime() - 12 * DAY).getTime() + 10 * 3600_000);
  const { valid, rejected } = validateActivityEvents([
    { clientEventId: 'x1', processName: 'excel.exe', startTime: start.toISOString(), endTime: new Date(start.getTime() + 600_000).toISOString() },
  ], { now, maxAgeDays: 90 });
  assert.equal(rejected.length, 0);
  const keys = dirtyKeys(valid.map((e) => ({ ...e, employeeId: 'e1' })), 'UTC');
  assert.deepEqual(keys.map((k) => k.summaryDate.toISOString()), [utcMidnight(start.getTime()).toISOString()]);
});

test('G10: events older than retention are still refused', () => {
  const now = new Date();
  const start = new Date(now.getTime() - 91 * DAY);
  const { rejected } = validateActivityEvents([
    { clientEventId: 'x1', startTime: start.toISOString(), endTime: new Date(start.getTime() + 60_000).toISOString() },
  ], { now, maxAgeDays: 90 });
  assert.match(rejected[0].reason, /retention/);
});

test('G10: event windows are per employee and per day, merged when adjacent', () => {
  const d = (s) => new Date(`${s}T00:00:00Z`);
  const w = eventWindows([
    { employeeId: 'e1', summaryDate: d('2026-11-01') },
    { employeeId: 'e1', summaryDate: d('2026-11-29') },
    { employeeId: 'e1', summaryDate: d('2026-11-30') },
    { employeeId: 'e2', summaryDate: d('2026-11-29') },
  ]);
  const show = w.map((x) => `${x.employeeId} ${x.startTime.gte.toISOString().slice(0, 10)}..${x.startTime.lt.toISOString().slice(0, 10)}`);
  assert.deepEqual(show, ['e1 2026-10-30..2026-11-04', 'e1 2026-11-27..2026-12-03', 'e2 2026-11-27..2026-12-02']);
});

test('G10 AC: a dirty day 12 days old is summarised on the next rollup run', async () => {
  const day = utcMidnight(Date.now() - 12 * DAY);
  const start = new Date(day.getTime() + 10 * 3600_000);
  const events = [
    { employeeId: 'e1', processName: 'EXCEL.EXE', windowTitle: 'Budget', isIdle: false, startTime: start, endTime: new Date(start.getTime() + 1800_000), durationSec: 1800 },
  ];
  const queue = [{ employeeId: 'e1', summaryDate: day, queuedAt: new Date() }];
  const upserts = [];
  let eventQuery = null;
  const empty = { findMany: async () => [] };
  await withFakes({
    rollupQueue: { findMany: async ({ where }) => (where?.background ? [] : queue.slice()), deleteMany: async ({ where }) => { const i = queue.findIndex((q) => q.employeeId === where.employeeId); if (i >= 0) queue.splice(i, 1); return { count: 1 }; } },
    activityEvent: { findMany: async ({ where }) => { eventQuery = where; return events; } },
    monitoringSetting: { findMany: async () => [{ organisationId: null, officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5,6,7', timezone: 'UTC' }] },
    group: empty,
    monitoredEmployee: { findMany: async () => [{ id: 'e1', customerId: null, organisationId: 'o1', groupId: null, primaryDeviceId: 'dev1' }] },
    // G12: SILENT declared 12:30 (backdated to 12:00), back at 15:00.
    deviceHealthEvent: { findMany: async ({ where }) => (where.at.gte ? [{ deviceId: 'dev1', at: new Date(day.getTime() + 12.5 * 3600_000), state: 'SILENT' }, { deviceId: 'dev1', at: new Date(day.getTime() + 15 * 3600_000), state: 'HEALTHY' }] : []) },
    monitoredApp: { findMany: async () => [{ processName: 'EXCEL.EXE', displayName: 'Excel', weight: 'PRODUCTIVE', category: 'PRODUCTIVE' }] },
    titleRule: empty, orgAppClassification: empty, orgTitleRule: empty,
    activitySummary: { upsert: async (a) => { upserts.push(a); return a.create; } },
  }, async () => {
    const r = await runMonitoringRollup({ mode: 'incremental' });
    assert.equal(r.summariesUpserted, 1);
  });
  assert.equal(upserts[0].create.summaryDate.toISOString(), day.toISOString());
  assert.equal(upserts[0].create.productiveSec, 1800);
  assert.equal(upserts[0].create.noDataSec, 3 * 3600, 'G12: gap in office hours recorded');
  assert.equal(eventQuery.OR.length, 1);
  assert.equal(queue.length, 0, 'processed day is released from the queue');
});
