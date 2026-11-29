import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { validateRange, progress, startRecompute } from '../src/lib/recompute.js';
import { rangeKeys, claim, BACKGROUND_PER_RUN } from '../src/lib/rollup-queue.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('G13: range validation (90 days of raw data, no future)', () => {
  assert.equal(validateRange('2026-11-01', '2026-11-30', '2026-11-30').days, 30);
  assert.match(validateRange('2026-08-01', '2026-11-30', '2026-11-30').error, /90 days/);
  assert.match(validateRange('2026-11-01', '2026-12-01', '2026-11-30').error, /future/);
  assert.match(validateRange('2026-11-10', '2026-11-01', '2026-11-30').error, /after/);
  assert.match(validateRange('x', '2026-11-01', '2026-11-30').error, /YYYY-MM-DD/);
});

test('G13: keys cover every person and day; progress', () => {
  const keys = rangeKeys(['e1', 'e2'], '2026-11-01', '2026-11-30');
  assert.equal(keys.length, 60);
  assert.deepEqual(progress({ queuedDays: 60 }, 15), { total: 60, remaining: 15, done: 45, pct: 75, finished: false });
  assert.equal(progress({ queuedDays: 60 }, 0).finished, true);
});

test('G13 AC: a 30-day recompute queues only that company, as background work', async () => {
  const queued = [];
  let run;
  await withFakes({
    monitoredEmployee: { findMany: async ({ where }) => (where.organisationId === 'acme' ? [{ id: 'a1' }, { id: 'a2' }] : [{ id: 'other' }]) },
    $executeRaw: async (strings, emp, days) => { emp.forEach((e, i) => queued.push({ employeeId: e, summaryDate: days[i] })); return emp.length; },
    recomputeRun: { create: async ({ data }) => (run = { id: 'r1', ...data }) },
  }, async () => {
    await startRecompute({ organisationId: 'acme', fromStr: '2026-11-01', toStr: '2026-11-30', requestedBy: 'u1' });
  });
  assert.equal(queued.length, 60);
  assert.ok(queued.every((k) => k.employeeId !== 'other'), 'no other company is touched');
  assert.equal(run.queuedDays, 60);
  assert.equal(run.requestedBy, 'u1');
});

test('G13: fresh uploads are claimed before background recompute rows', async () => {
  const rows = [
    ...Array.from({ length: 3 }, (_, i) => ({ employeeId: `bg${i}`, background: true, queuedAt: new Date(1000 + i) })),
    { employeeId: 'fresh', background: false, queuedAt: new Date(5000) },
  ];
  await withFakes({
    rollupQueue: { findMany: async ({ where, take }) => rows.filter((r) => r.background === where.background).slice(0, take) },
  }, async () => {
    const got = await claim(2);
    assert.deepEqual(got.map((r) => r.employeeId), ['fresh', 'bg0']);
  });
  assert.ok(BACKGROUND_PER_RUN > 0);
});
