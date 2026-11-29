// Incremental rollup queue (story G8). Ingest marks each (employee, day) it
// touched as dirty; the rollup job recomputes only those, instead of every
// employee-day of the last 7 days every 5 minutes. Rule and office-hours
// changes mark a whole company's window dirty; a daily safety-net sweep marks
// everything in the window, so a missed hook can never leave a summary stale
// for more than a day.

import prisma from '../prisma.js';

export const WINDOW_DAYS = Number(process.env.MON_ROLLUP_WINDOW_DAYS) || 7;

const dayUtc = (d) => { const x = new Date(d); return new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())); };

// Pure: distinct (employeeId, UTC day) pairs from activity rows.
export function dirtyKeys(rows) {
  const seen = new Map();
  for (const r of rows) {
    const day = dayUtc(r.startTime);
    seen.set(`${r.employeeId}|${day.toISOString()}`, { employeeId: r.employeeId, summaryDate: day });
  }
  return [...seen.values()];
}

// Upsert keys with queuedAt = now, so a day dirtied again while it is being
// processed is picked up by the next run.
export async function enqueue(keys) {
  if (!keys.length) return 0;
  const emp = keys.map((k) => k.employeeId);
  const days = keys.map((k) => k.summaryDate);
  return prisma.$executeRaw`
    INSERT INTO "RollupQueue" ("employeeId", "summaryDate", "queuedAt")
    SELECT * , now() FROM unnest(${emp}::text[], ${days}::timestamp[])
    ON CONFLICT ("employeeId", "summaryDate") DO UPDATE SET "queuedAt" = now()`;
}

// Every employee-day with events in the window, optionally for one company.
export async function enqueueWindow(organisationId = null, days = WINDOW_DAYS) {
  const since = dayUtc(Date.now() - (days - 1) * 86400_000);
  if (organisationId) {
    return prisma.$executeRaw`
      INSERT INTO "RollupQueue" ("employeeId", "summaryDate", "queuedAt")
      SELECT DISTINCT e."employeeId", date_trunc('day', e."startTime"), now()
      FROM "ActivityEvent" e JOIN "MonitoredEmployee" m ON m.id = e."employeeId"
      WHERE m."organisationId" = ${organisationId} AND e."startTime" >= ${since}
      ON CONFLICT ("employeeId", "summaryDate") DO UPDATE SET "queuedAt" = now()`;
  }
  return prisma.$executeRaw`
    INSERT INTO "RollupQueue" ("employeeId", "summaryDate", "queuedAt")
    SELECT DISTINCT e."employeeId", date_trunc('day', e."startTime"), now()
    FROM "ActivityEvent" e WHERE e."startTime" >= ${since}
    ON CONFLICT ("employeeId", "summaryDate") DO UPDATE SET "queuedAt" = now()`;
}

// Claim up to `limit` dirty days (oldest first).
export async function claim(limit = 5000) {
  return prisma.rollupQueue.findMany({ orderBy: { queuedAt: 'asc' }, take: limit });
}

// Remove processed rows, unless they were dirtied again after we read them.
export async function release(rows) {
  for (const r of rows) {
    await prisma.rollupQueue.deleteMany({ where: { employeeId: r.employeeId, summaryDate: r.summaryDate, queuedAt: { lte: r.queuedAt } } });
  }
}

// Express middleware: after a successful change to classification rules or
// office hours, recompute that company's recent days.
export function markOrgDirtyOnSuccess(orgIdOf) {
  return (req, res, next) => {
    if (req.method === 'GET') return next();
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const orgId = orgIdOf(req);
      enqueueWindow(orgId || null).catch((e) => console.error(`[rollup-queue] could not mark company ${orgId} dirty: ${e.message}`));
    });
    next();
  };
}

// Small time-limited cache (ingest app catalogue, G8).
export function cached(ttlMs, load) {
  let value = null, at = 0, pending = null;
  return async () => {
    if (value && Date.now() - at < ttlMs) return value;
    if (!pending) pending = load().then((v) => { value = v; at = Date.now(); return v; }).finally(() => { pending = null; });
    return pending;
  };
}
