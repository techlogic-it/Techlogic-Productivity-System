// Platform incidents (story D7). Two situations look like "hundreds of PCs
// broke" but are really one problem on our side:
//   - more than half of all monitored devices go SILENT at once (server,
//     network or ingest problem), or
//   - the server itself (or its health job) was down, so on return every PC
//     looks like it stopped reporting.
// Either opens one PLATFORM_INCIDENT alert (emailed to Techlogic on-call
// only). While it is open, E3's dispatcher holds every customer alert, and it
// stays open until 30 minutes after the condition clears, so devices that
// come back in that time never cause a customer email.

import prisma from '../prisma.js';
import { openAlert } from './alerts.js';

export const HOLD_MS = 30 * 60_000;
export const SERVER_GAP_MS = 15 * 60_000; // three missed 5-minute health runs
const MIN_DEVICES = Number(process.env.PLATFORM_INCIDENT_MIN_DEVICES) || 5;
const IGNORED = new Set(['DISABLED', 'RETIRED', 'STALE']);

// Pure. states: { HEALTHY: n, SILENT: n, ... } after this run.
// lastHealthOkAt: finish time of the previous successful health job.
export function assessPlatform({ states = {}, lastHealthOkAt = null, now = new Date(), minDevices = MIN_DEVICES }) {
  const eligible = Object.entries(states).filter(([s]) => !IGNORED.has(s)).reduce((n, [, c]) => n + c, 0);
  const silent = states.SILENT || 0;
  if (eligible >= minDevices && silent / eligible > 0.5) {
    return { incident: true, reason: 'MASS_SILENT', summary: `${silent} of ${eligible} devices are silent (${Math.round((silent / eligible) * 100)}%)`, silent, eligible };
  }
  if (lastHealthOkAt && now - new Date(lastHealthOkAt) > SERVER_GAP_MS) {
    const min = Math.round((now - new Date(lastHealthOkAt)) / 60_000);
    return { incident: true, reason: 'SERVER_GAP', summary: `the health check did not run for ${min} minutes (server or job outage)`, silent, eligible };
  }
  return { incident: false, silent, eligible };
}

// Pure: what to do with an open incident given this run's assessment.
// Returns 'open' | 'keep' | 'start-clearing' | 'resolve' | 'none'.
export function incidentAction(open, assessment, now = new Date()) {
  if (assessment.incident) return open ? 'keep' : 'open';
  if (!open) return 'none';
  const clearedAt = open.details?.clearedAt ? new Date(open.details.clearedAt) : null;
  if (!clearedAt) return 'start-clearing';
  return now - clearedAt >= HOLD_MS ? 'resolve' : 'keep';
}

export async function lastHealthOkAt() {
  const r = await prisma.jobRun.findFirst({ where: { name: 'health', status: 'ok' }, orderBy: { finishedAt: 'desc' }, select: { finishedAt: true } });
  return r?.finishedAt ?? null;
}

// Apply the assessment. Called by the health job before alert dispatch.
export async function syncPlatformIncident(assessment, now = new Date()) {
  const open = await prisma.alert.findFirst({ where: { type: 'PLATFORM_INCIDENT', state: { in: ['OPEN', 'ACKNOWLEDGED'] } } });
  const action = incidentAction(open, assessment, now);
  if (action === 'open') {
    console.warn(`[platform] incident: ${assessment.summary}; customer alerts on hold`);
    await openAlert({ organisationId: null, type: 'PLATFORM_INCIDENT', details: { reason: assessment.reason, summary: assessment.summary, startedAt: now }, now });
  } else if (action === 'keep' && open && assessment.incident && open.details?.clearedAt) {
    // Condition came back while clearing: restart the 30-minute hold.
    await prisma.alert.update({ where: { id: open.id }, data: { details: { ...open.details, clearedAt: null } } });
  } else if (action === 'start-clearing') {
    await prisma.alert.update({ where: { id: open.id }, data: { details: { ...open.details, clearedAt: now } } });
  } else if (action === 'resolve') {
    console.log('[platform] incident resolved; customer alerts resume');
    await prisma.alert.update({ where: { id: open.id }, data: { state: 'RESOLVED', resolvedAt: now } });
  }
  return { action, ...assessment };
}
