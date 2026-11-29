// Background jobs run exactly once per cycle across all server instances
// (story G7), and every run is recorded in JobRun for /readyz (D7) and the
// provider Jobs page.
//
// The lock is a Postgres transaction-level advisory lock held by one
// interactive transaction for the length of the job, so it is always taken and
// released on the same connection (a session lock through a connection pool
// can be released on a different connection and stay held for ever).

import crypto from 'crypto';
import prisma from '../prisma.js';

export function lockKey(name) {
  // Stable 32-bit key per job name.
  return crypto.createHash('sha1').update(`job:${name}`).digest().readInt32BE(0);
}

const MAX_JOB_MS = 15 * 60_000;

// Runs fn() if no other instance is running the same job. Returns
// { ran: false } when skipped, else { ran: true, result }. Never throws.
export async function runJob(name, fn, { record = true } = {}) {
  const started = new Date();
  let outcome = { ran: false };
  try {
    await prisma.$transaction(async (tx) => {
      const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${lockKey(name)}) AS locked`;
      if (!locked) return;
      let status = 'ok', result = null, error = null;
      try {
        result = await fn();
      } catch (e) {
        status = 'error';
        error = String(e?.message || e).slice(0, 1000);
        console.error(`[job ${name}] failed: ${error}`);
      }
      outcome = { ran: true, status, result };
      if (record) {
        await prisma.jobRun.create({
          data: { name, startedAt: started, finishedAt: new Date(), status, result: toJson(result), error },
        }).catch((e) => console.error(`[job ${name}] could not record run: ${e.message}`));
      }
    }, { maxWait: 10_000, timeout: MAX_JOB_MS });
  } catch (e) {
    console.error(`[job ${name}] lock/transaction error: ${e.message}`);
  }
  return outcome;
}

function toJson(v) {
  if (v === undefined || v === null) return undefined;
  try { return JSON.parse(JSON.stringify(v)); } catch { return undefined; }
}

// Latest run per job, for /readyz and the Jobs page.
export async function latestRuns() {
  const rows = await prisma.$queryRaw`
    SELECT DISTINCT ON (name) name, "startedAt", "finishedAt", status, error
    FROM "JobRun" ORDER BY name, "startedAt" DESC`;
  return rows;
}

export async function pruneJobRuns(days = 14) {
  const r = await prisma.jobRun.deleteMany({ where: { startedAt: { lt: new Date(Date.now() - days * 86400_000) } } });
  return { deleted: r.count };
}

// Expected cadence per job, used by D7 to spot a job that stopped running.
export const JOB_SCHEDULE = {
  rollup: 5 * 60_000,
  retention: 24 * 3600_000,
  'screenshot-retention': 24 * 3600_000,
  'diagnostics-retention': 24 * 3600_000,
  canary: 5 * 60_000,
  digests: 15 * 60_000,
  health: 5 * 60_000,
  'email-outbox': 30_000,
  'not-monitored-alerts': 15 * 60_000,
  'ops-summary': 15 * 60_000,
};
