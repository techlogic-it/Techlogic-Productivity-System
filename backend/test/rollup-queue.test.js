import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirtyKeys, cached } from '../src/lib/rollup-queue.js';

test('dirty keys: one per employee and local day (London, winter = UTC)', () => {
  const keys = dirtyKeys([
    { employeeId: 'e1', startTime: new Date('2026-11-30T08:00:00Z') },
    { employeeId: 'e1', startTime: new Date('2026-11-30T17:00:00Z') },
    { employeeId: 'e1', startTime: new Date('2026-12-01T00:30:00Z') },
    { employeeId: 'e2', startTime: new Date('2026-11-30T09:00:00Z') },
  ]);
  assert.equal(keys.length, 3);
  assert.deepEqual(keys.map((k) => `${k.employeeId} ${k.summaryDate.toISOString().slice(0, 10)}`).sort(), ['e1 2026-11-30', 'e1 2026-12-01', 'e2 2026-11-30']);
});

test('cache loads once within the TTL, concurrent callers share one load', async () => {
  let loads = 0;
  const get = cached(60_000, async () => { loads++; await new Promise((r) => setTimeout(r, 10)); return ['app']; });
  const [a, b] = await Promise.all([get(), get()]);
  await get();
  assert.equal(loads, 1);
  assert.deepEqual(a, b);
});

test('cache reloads after the TTL', async () => {
  let loads = 0;
  const get = cached(5, async () => ++loads);
  await get();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(await get(), 2);
});
