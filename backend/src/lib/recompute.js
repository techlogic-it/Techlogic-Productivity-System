// Recompute history (story G13): a provider re-runs the rollup for one
// company and date range, e.g. after G9 or a rule change. Days are queued as
// background work (G8 queue), so only that company's summaries are rewritten
// and other companies' fresh uploads are always processed first.

import prisma from '../prisma.js';
import { enqueueBackground, rangeKeys } from './rollup-queue.js';

export const MAX_DAYS = Number(process.env.MON_RETENTION_DAYS) || 90; // raw events kept this long

// Pure: validate a request. today: YYYY-MM-DD.
export function validateRange(fromStr, toStr, today) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(fromStr || '') || !re.test(toStr || '')) return { error: 'fromDate and toDate must be YYYY-MM-DD' };
  if (fromStr > toStr) return { error: 'fromDate is after toDate' };
  if (toStr > today) return { error: 'toDate is in the future' };
  const oldest = new Date(`${today}T00:00:00Z`); oldest.setUTCDate(oldest.getUTCDate() - (MAX_DAYS - 1));
  if (fromStr < oldest.toISOString().slice(0, 10)) return { error: `Raw data is only kept for ${MAX_DAYS} days; the earliest date is ${oldest.toISOString().slice(0, 10)}` };
  const days = Math.round((Date.parse(toStr) - Date.parse(fromStr)) / 86400_000) + 1;
  return { days };
}

// Pure: progress of a run from the rows still waiting.
export function progress(run, remaining) {
  const total = run.queuedDays || 0;
  const done = Math.max(0, total - remaining);
  return { total, remaining, done, pct: total ? Math.round((done / total) * 100) : 100, finished: remaining === 0 };
}

export async function startRecompute({ organisationId, fromStr, toStr, requestedBy }) {
  const employees = await prisma.monitoredEmployee.findMany({ where: { organisationId }, select: { id: true } });
  const keys = rangeKeys(employees.map((e) => e.id), fromStr, toStr);
  await enqueueBackground(keys);
  return prisma.recomputeRun.create({
    data: { organisationId, fromDate: new Date(`${fromStr}T00:00:00Z`), toDate: new Date(`${toStr}T00:00:00Z`), queuedDays: keys.length, requestedBy },
  });
}

export async function runWithProgress(run) {
  const employees = await prisma.monitoredEmployee.findMany({ where: { organisationId: run.organisationId }, select: { id: true } });
  const remaining = employees.length ? await prisma.rollupQueue.count({
    where: { employeeId: { in: employees.map((e) => e.id) }, summaryDate: { gte: run.fromDate, lte: run.toDate } },
  }) : 0;
  return { ...run, ...progress(run, remaining) };
}
