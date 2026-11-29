import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { findDuplicates, findStale, mergeDevices } from '../src/lib/device-cleanup.js';
import { aggregateEmployeeDay, officeConfig } from '../src/lib/monitoring-rollup.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}
const now = Date.parse('2026-11-30T12:00:00Z');

test('G11: likely duplicates by name, with reasons; keep the one with a machine id', () => {
  const groups = findDuplicates([
    { id: 'old', deviceName: 'LAPTOP-0142', status: 'ACTIVE', enrolledAt: '2026-01-01', lastSeenAt: '2026-06-01', userIds: ['sam'] },
    { id: 'new', deviceName: 'laptop-0142 ', status: 'ACTIVE', enrolledAt: '2026-05-01', lastSeenAt: '2026-11-30', machineId: 'm1', userIds: ['sam'] },
    { id: 'gone', deviceName: 'LAPTOP-0142', status: 'RETIRED', userIds: [] },
    { id: 'x', deviceName: 'DESKTOP-9', status: 'ACTIVE', userIds: [] },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].keepId, 'new');
  assert.deepEqual(groups[0].mergeIds, ['old']);
  assert.deepEqual(groups[0].reasons, ['same PC name', 'same person', 'used at overlapping times']);
});

test('G11: no contact for 60 days is suggested for retirement', () => {
  const stale = findStale([
    { id: 'a', status: 'ACTIVE', lastSeenAt: new Date(now - 61 * 86400_000) },
    { id: 'b', status: 'ACTIVE', lastSeenAt: new Date(now - 10 * 86400_000) },
    { id: 'c', status: 'ACTIVE', lastSeenAt: null, enrolledAt: new Date(now - 90 * 86400_000) },
    { id: 'd', status: 'RETIRED', lastSeenAt: new Date(now - 200 * 86400_000) },
  ], now);
  assert.deepEqual(stale.map((d) => d.id), ['a', 'c']);
});

test('G11 AC: merging two LAPTOP-0142 records leaves one with all history and no double-counted hours', async () => {
  const devices = [
    { id: 'keep', organisationId: 'o1', deviceName: 'LAPTOP-0142', machineId: 'm1', agentTokenHash: 'h-keep', lastSeenAt: new Date(now), enrolledAt: new Date('2026-05-01') },
    { id: 'dup', organisationId: 'o1', deviceName: 'LAPTOP-0142', machineId: null, agentTokenHash: 'h-dup', ownerEmployeeId: 'sam', lastSeenAt: new Date('2026-06-01'), enrolledAt: new Date('2026-01-01') },
  ];
  const t = (h, m) => new Date(Date.UTC(2026, 4, 5, h, m));
  // The same 09:00-10:00 hour was recorded by both records (agent ran twice), plus 10:00-11:00 on the old one.
  const events = [
    { id: 'e1', deviceId: 'keep', employeeId: 'sam', startTime: t(9, 0), endTime: t(10, 0), processName: 'EXCEL.EXE', isIdle: false },
    { id: 'e2', deviceId: 'dup', employeeId: 'sam', startTime: t(9, 0), endTime: t(10, 0), processName: 'EXCEL.EXE', isIdle: false },
    { id: 'e3', deviceId: 'dup', employeeId: 'sam', startTime: t(10, 0), endTime: t(11, 0), processName: 'EXCEL.EXE', isIdle: false },
  ];
  const tokens = [];
  const employees = [{ id: 'sam', primaryDeviceId: 'dup' }];
  const mover = (rows) => ({ updateMany: async ({ where, data }) => { const hit = rows.filter((r) => where.deviceId.in.includes(r.deviceId)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; } });
  const empty = { updateMany: async () => ({ count: 0 }) };
  const tx = {
    activityEvent: mover(events), sessionEvent: empty, activitySummary: empty, monitoredScreenshot: empty, workSession: empty,
    deviceHealthEvent: empty, monitoredDeviceToken: { ...mover(tokens), create: async ({ data }) => tokens.push(data) },
    notMonitoredLog: empty, alertSnooze: empty, alert: empty,
    monitoredEmployee: { updateMany: async ({ where, data }) => { employees.filter((e) => where.primaryDeviceId.in.includes(e.primaryDeviceId)).forEach((e) => Object.assign(e, data)); return { count: 1 }; } },
    deviceHealth: { deleteMany: async () => ({ count: 1 }) },
    monitoredDevice: {
      deleteMany: async ({ where }) => { for (const id of where.id.in) devices.splice(devices.findIndex((d) => d.id === id), 1); return { count: where.id.in.length }; },
      update: async ({ where, data }) => Object.assign(devices.find((d) => d.id === where.id), data),
    },
  };
  let rerolled = false;
  await withFakes({
    monitoredDevice: { findMany: async ({ where }) => devices.filter((d) => where.id.in.includes(d.id)) },
    $transaction: async (fn) => fn(tx),
    monitoredDeviceToken: { findMany: async () => [] },
    $executeRaw: async () => { rerolled = true; return 1; },
  }, async () => {
    const r = await mergeDevices('o1', 'keep', ['dup']);
    assert.equal(r.events, 2);
    assert.equal(r.devicesRemoved, 1);
  });
  assert.deepEqual(devices.map((d) => d.id), ['keep'], 'one record left');
  assert.ok(events.every((e) => e.deviceId === 'keep'), 'all history on the kept record');
  assert.equal(employees[0].primaryDeviceId, 'keep');
  assert.deepEqual(tokens.map((x) => x.tokenHash), ['h-dup'], "the old agent's token still works");
  assert.equal(devices[0].ownerEmployeeId, 'sam');
  assert.equal(devices[0].enrolledAt.toISOString(), new Date('2026-01-01').toISOString());
  assert.ok(rerolled, 'affected days are re-rolled');

  // The rollup counts the overlapping hour once: 2 h, not 3 h.
  const cfg = officeConfig({ officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5,6,7', timezone: 'UTC' });
  const merged = { appMap: new Map([['EXCEL.EXE', { weight: 'PRODUCTIVE', category: 'PRODUCTIVE', displayName: 'Excel' }]]), rules: [] };
  const agg = aggregateEmployeeDay(events.map((e) => ({ ...e, startMs: e.startTime.getTime(), endMs: e.endTime.getTime() })), cfg, merged);
  assert.equal(agg.activeSec, 2 * 3600);
});
