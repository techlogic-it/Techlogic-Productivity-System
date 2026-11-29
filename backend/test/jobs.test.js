import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { runJob, lockKey } from '../src/lib/jobs.js';

// Fake Postgres: a transaction-level advisory lock held until the transaction ends.
function fakeDb() {
  const held = new Set(); const runs = [];
  return {
    runs,
    $transaction: async (fn) => {
      const mine = [];
      const tx = { $queryRaw: async (strings, key) => { if (held.has(key)) return [{ locked: false }]; held.add(key); mine.push(key); return [{ locked: true }]; } };
      try { return await fn(tx); } finally { mine.forEach((k) => held.delete(k)); }
    },
    jobRun: { create: async ({ data }) => { runs.push(data); return data; } },
  };
}
async function withDb(db, fn) {
  const keys = ['$transaction', 'jobRun']; const saved = {};
  for (const k of keys) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: db[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of keys) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('AC: two instances in the same cycle run the job once, recorded in JobRun', async () => {
  const db = fakeDb();
  let calls = 0;
  const job = async () => { calls++; await new Promise((r) => setTimeout(r, 30)); return { done: true }; };
  const [a, b] = await withDb(db, () => Promise.all([runJob('rollup', job), runJob('rollup', job)]));
  assert.equal(calls, 1);
  assert.equal([a, b].filter((r) => r.ran).length, 1);
  assert.equal(db.runs.length, 1);
  assert.equal(db.runs[0].name, 'rollup');
  assert.equal(db.runs[0].status, 'ok');
});

test('different jobs do not block each other; the next cycle runs again', async () => {
  const db = fakeDb();
  const r = await withDb(db, async () => [await runJob('a', async () => 1), await runJob('b', async () => 2), await runJob('a', async () => 3)]);
  assert.deepEqual(r.map((x) => x.ran), [true, true, true]);
});

test('a failing job is recorded as error and does not throw', async () => {
  const db = fakeDb();
  const r = await withDb(db, () => runJob('boom', async () => { throw new Error('kaput'); }));
  assert.equal(r.status, 'error');
  assert.equal(db.runs[0].error, 'kaput');
});

test('lock keys are stable and distinct', () => {
  assert.equal(lockKey('rollup'), lockKey('rollup'));
  assert.notEqual(lockKey('rollup'), lockKey('digests'));
});
