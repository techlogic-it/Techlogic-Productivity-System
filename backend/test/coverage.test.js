import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { companyCoverage, sortWorstFirst, isWorkingDay, coverageOverview } from '../src/lib/coverage.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}
const many = (n, state) => Array.from({ length: n }, () => ({ state }));

test('D6 AC: 4 of 20 expected devices SILENT -> 80% and highlighted', () => {
  const c = companyCoverage([...many(16, 'HEALTHY'), ...many(4, 'SILENT')], { workingDay: true });
  assert.equal(c.expected, 20);
  assert.equal(c.coveragePct, 80);
  assert.equal(c.low, true);
  assert.equal(c.byState.SILENT, 4);
});

test('D6: retired, stale, disabled and snoozed devices are not expected; offline-expected counts as fine', () => {
  const c = companyCoverage([...many(9, 'HEALTHY'), { state: 'OFFLINE_EXPECTED' }, { state: 'RETIRED' }, { state: 'STALE' }, { state: 'SILENT', quiet: true }]);
  assert.equal(c.expected, 10);
  assert.equal(c.coveragePct, 100);
});

test('D6: not highlighted on a non-working day; nothing expected gives null', () => {
  assert.equal(companyCoverage(many(5, 'SILENT'), { workingDay: false }).low, false);
  assert.equal(companyCoverage([]).coveragePct, null);
});

test('D6: worst first', () => {
  const rows = sortWorstFirst([{ name: 'A', coveragePct: 95 }, { name: 'B', coveragePct: null }, { name: 'C', coveragePct: 70 }]);
  assert.deepEqual(rows.map((r) => r.name), ['C', 'A', 'B']);
});

test('D6: working day honours weekends and bank holidays', () => {
  const s = { workingDays: '1,2,3,4,5', timezone: 'Europe/London', bankHolidays: 'UK' };
  assert.equal(isWorkingDay(s, new Date('2026-12-01T10:00:00Z')), true);
  assert.equal(isWorkingDay(s, new Date('2026-12-05T10:00:00Z')), false); // Saturday
  assert.equal(isWorkingDay(s, new Date('2026-12-25T10:00:00Z')), false); // Christmas
});

test('D6: overview per company from device health', async () => {
  const devices = [
    ...Array.from({ length: 16 }, (_, i) => ({ id: `a${i}`, organisationId: 'o1', ownerEmployeeId: null, health: { healthState: 'HEALTHY' } })),
    ...Array.from({ length: 4 }, (_, i) => ({ id: `s${i}`, organisationId: 'o1', ownerEmployeeId: null, health: { healthState: 'SILENT' } })),
    { id: 'b1', organisationId: 'o2', ownerEmployeeId: null, health: { healthState: 'HEALTHY' } },
  ];
  await withFakes({
    organisation: { findMany: async () => [{ id: 'o1', name: 'Acme' }, { id: 'o2', name: 'Beta' }] },
    monitoredDevice: { findMany: async () => devices },
    companyHoliday: { findMany: async () => [] },
    alertSnooze: { findMany: async () => [] },
    monitoringSetting: { findUnique: async () => ({ workingDays: '1,2,3,4,5', timezone: 'Europe/London', bankHolidays: 'UK' }) },
  }, async () => {
    const rows = await coverageOverview({}, new Date('2026-12-01T10:00:00Z'));
    assert.deepEqual(rows.map((r) => [r.name, r.coveragePct, r.low]), [['Acme', 80, true], ['Beta', 100, false]]);
  });
});
