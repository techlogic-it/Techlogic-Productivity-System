// Duplicate and stale devices (story G11). G3 stops new duplicates; this
// cleans up the ones made before it: likely duplicates (same PC name, same
// people, overlapping use) can be merged into one record, moving all events,
// summaries, screenshots and tokens, and PCs with no contact for 60 days are
// suggested for retirement. After a merge the affected days are re-rolled;
// the rollup already de-duplicates a person's overlapping time across devices,
// so hours are never counted twice.

import prisma from '../prisma.js';
import { pruneDeviceTokens } from './device-identity.js';

export const STALE_DAYS = 60;
const DAY = 86400_000;

const norm = (s) => String(s || '').trim().toUpperCase();
const lastContact = (d) => (d.lastSeenAt ? new Date(d.lastSeenAt).getTime() : null);
const range = (d) => [new Date(d.enrolledAt || d.createdAt || 0).getTime(), lastContact(d) ?? new Date(d.enrolledAt || d.createdAt || 0).getTime()];

// Pure. devices: [{ id, deviceName, status, enrolledAt, lastSeenAt, machineId,
// userIds: [employeeId] }]. Groups non-retired devices with the same name.
// keepId = the one to keep (has a machine id, then most recently seen).
export function findDuplicates(devices) {
  const groups = new Map();
  for (const d of devices) {
    if (d.status === 'RETIRED') continue;
    const k = norm(d.deviceName);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(d);
  }
  const out = [];
  for (const [name, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => (b.machineId ? 1 : 0) - (a.machineId ? 1 : 0) || (lastContact(b) ?? 0) - (lastContact(a) ?? 0));
    const keep = sorted[0];
    const reasons = ['same PC name'];
    const users = list.map((d) => new Set(d.userIds || []));
    if (users.some((u, i) => users.some((v, j) => j > i && [...u].some((x) => v.has(x))))) reasons.push('same person');
    const ranges = list.map(range);
    if (ranges.some((r, i) => ranges.some((s, j) => j > i && r[0] <= s[1] && s[0] <= r[1]))) reasons.push('used at overlapping times');
    out.push({ name, keepId: keep.id, mergeIds: sorted.slice(1).map((d) => d.id), reasons, devices: sorted });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// Pure: active devices with no contact for STALE_DAYS (or never, enrolled that long ago).
export function findStale(devices, now = Date.now(), days = STALE_DAYS) {
  const cutoff = now - days * DAY;
  return devices.filter((d) => d.status !== 'RETIRED' && (lastContact(d) ?? new Date(d.enrolledAt || 0).getTime()) < cutoff);
}

export async function cleanupSuggestions(organisationId, now = Date.now()) {
  const devices = await prisma.monitoredDevice.findMany({
    where: { organisationId },
    select: { id: true, deviceName: true, status: true, enrolledAt: true, lastSeenAt: true, machineId: true, agentVersion: true, employees: { select: { id: true, displayName: true } }, _count: { select: { events: true } } },
  });
  const rows = devices.map((d) => ({ ...d, userIds: d.employees.map((e) => e.id), users: d.employees.map((e) => e.displayName).filter(Boolean), events: d._count.events }));
  return { duplicates: findDuplicates(rows), stale: findStale(rows, now) };
}

// Merge `mergeIds` into `keepId` (all in one company). Returns counts.
export async function mergeDevices(organisationId, keepId, mergeIds) {
  const ids = [...new Set(mergeIds)].filter((id) => id && id !== keepId);
  if (!ids.length) throw Object.assign(new Error('Nothing to merge'), { status: 400 });
  const all = await prisma.monitoredDevice.findMany({ where: { id: { in: [keepId, ...ids] }, organisationId } });
  if (all.length !== ids.length + 1) throw Object.assign(new Error('Devices not found in this company'), { status: 404 });
  const keep = all.find((d) => d.id === keepId);
  const others = all.filter((d) => d.id !== keepId);

  const moved = await prisma.$transaction(async (tx) => {
    const where = { deviceId: { in: ids } };
    const data = { deviceId: keepId };
    const counts = {
      events: (await tx.activityEvent.updateMany({ where, data })).count,
      sessionEvents: (await tx.sessionEvent.updateMany({ where, data })).count,
      summaries: (await tx.activitySummary.updateMany({ where, data })).count,
      screenshots: (await tx.monitoredScreenshot.updateMany({ where, data })).count,
      workSessions: (await tx.workSession.updateMany({ where, data })).count,
      healthEvents: (await tx.deviceHealthEvent.updateMany({ where, data })).count,
      tokens: (await tx.monitoredDeviceToken.updateMany({ where, data })).count,
    };
    await tx.notMonitoredLog.updateMany({ where, data });
    await tx.alertSnooze.updateMany({ where, data });
    // The merged records' open alerts close; the kept device's state decides.
    await tx.alert.updateMany({ where: { deviceId: { in: ids }, state: { in: ['OPEN', 'ACKNOWLEDGED'] } }, data: { state: 'RESOLVED', resolvedAt: new Date() } });
    await tx.alert.updateMany({ where, data });
    await tx.monitoredEmployee.updateMany({ where: { primaryDeviceId: { in: ids } }, data: { primaryDeviceId: keepId } });

    // Keep the merged agents working: their single-token hashes become extra tokens.
    const legacyTokens = others.map((o) => o.agentTokenHash).filter(Boolean);
    const machineId = keep.machineId || others.find((o) => o.machineId)?.machineId || null;
    const owner = keep.ownerEmployeeId || others.find((o) => o.ownerEmployeeId)?.ownerEmployeeId || null;
    const lastSeen = [keep, ...others].map((d) => d.lastSeenAt).filter(Boolean).sort((a, b) => b - a)[0] ?? null;
    const enrolled = [keep, ...others].map((d) => d.enrolledAt).filter(Boolean).sort((a, b) => a - b)[0] ?? keep.enrolledAt;
    await tx.deviceHealth.deleteMany({ where: { deviceId: { in: ids } } });
    await tx.monitoredDevice.deleteMany({ where: { id: { in: ids } } });
    for (const tokenHash of legacyTokens) await tx.monitoredDeviceToken.create({ data: { deviceId: keepId, tokenHash } });
    await tx.monitoredDevice.update({ where: { id: keepId }, data: { machineId, ownerEmployeeId: owner, lastSeenAt: lastSeen, enrolledAt: enrolled } });
    return { ...counts, tokens: counts.tokens + legacyTokens.length, devicesRemoved: ids.length };
  }, { timeout: 120_000 });

  await pruneDeviceTokens(keepId).catch(() => {});
  // Re-roll every day the kept device has events for (G8 queue), so summaries
  // are rebuilt from the combined history with cross-device de-duplication.
  await prisma.$executeRaw`
    INSERT INTO "RollupQueue" ("employeeId", "summaryDate", "queuedAt", "background")
    SELECT DISTINCT e."employeeId", d.day, now(), false
    FROM "ActivityEvent" e
    CROSS JOIN LATERAL (VALUES (date_trunc('day', e."startTime") - interval '1 day'), (date_trunc('day', e."startTime")), (date_trunc('day', e."startTime") + interval '1 day')) AS d(day)
    WHERE e."deviceId" = ${keepId}
    ON CONFLICT ("employeeId", "summaryDate") DO UPDATE SET "queuedAt" = now(), "background" = false`;
  return moved;
}
