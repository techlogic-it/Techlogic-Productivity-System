// I4: remote diagnostics. Support requests a bundle from the device drawer;
// the next heartbeat (every 5 min) tells the agent to upload its redacted
// support bundle (logs, diagnose report, redacted state; no activity data).
// Bundles are small, so they live in the database (no dependency on screenshot
// object storage being configured) and are deleted after 14 days.
import prisma from '../prisma.js';

export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
export const KEEP_DAYS = 14;
export const REQUEST_EXPIRY_HOURS = 48; // a PC that never came back

// The open request for a device, if any (what the heartbeat answers with).
export async function pendingRequest(deviceId, now = new Date(), db = prisma) {
  return db.diagnosticBundle.findFirst({
    where: { deviceId, status: 'REQUESTED', requestedAt: { gte: new Date(now.getTime() - REQUEST_EXPIRY_HOURS * 3600_000) } },
    orderBy: { requestedAt: 'desc' },
    select: { id: true },
  });
}

export async function requestBundle({ device, portalUserId }, db = prisma) {
  const open = await pendingRequest(device.id, new Date(), db);
  if (open) return { id: open.id, alreadyRequested: true };
  const row = await db.diagnosticBundle.create({
    data: { deviceId: device.id, organisationId: device.organisationId ?? null, requestedById: portalUserId ?? null, status: 'REQUESTED' },
    select: { id: true },
  });
  return { id: row.id, alreadyRequested: false };
}

// Stores an upload against the open request. Returns { ok, status, error }.
export async function storeBundle(deviceId, buffer, now = new Date(), db = prisma) {
  if (!buffer?.length) return { ok: false, status: 400, error: 'empty bundle' };
  if (buffer.length > MAX_BUNDLE_BYTES) return { ok: false, status: 413, error: 'bundle exceeds 10 MB' };
  if (buffer.readUInt32LE(0) !== 0x04034b50) return { ok: false, status: 400, error: 'not a ZIP file' };
  const open = await pendingRequest(deviceId, now, db);
  if (!open) return { ok: false, status: 409, error: 'no diagnostics were requested for this device' };
  await db.diagnosticBundle.update({
    where: { id: open.id },
    data: { status: 'UPLOADED', uploadedAt: now, sizeBytes: buffer.length, data: buffer, expiresAt: new Date(now.getTime() + KEEP_DAYS * 86400_000) },
  });
  return { ok: true, id: open.id };
}

// Daily: delete expired bundles and requests no PC answered.
export async function runDiagnosticsRetention(now = new Date(), db = prisma) {
  const [uploaded, unanswered] = await Promise.all([
    db.diagnosticBundle.deleteMany({ where: { status: 'UPLOADED', expiresAt: { lt: now } } }),
    db.diagnosticBundle.deleteMany({ where: { status: 'REQUESTED', requestedAt: { lt: new Date(now.getTime() - KEEP_DAYS * 86400_000) } } }),
  ]);
  return { deletedBundles: uploaded.count, deletedRequests: unanswered.count };
}
