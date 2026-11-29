// One device record per physical PC (story G3).
import crypto from 'crypto';
import prisma from '../prisma.js';

// The agent sends sha256 of the Windows MachineGuid (never the GUID itself).
// We store sha256(organisationId + that hash), so the same PC enrolled with
// two customers gives two unrelated ids.
export function machineIdFor(organisationId, machineHash) {
  if (!organisationId || typeof machineHash !== 'string' || !/^[a-f0-9]{64}$/i.test(machineHash)) return null;
  return crypto.createHash('sha256').update(`${organisationId}|${machineHash.toLowerCase()}`).digest('hex');
}

// A shared PC keeps at most this many per-user tokens (oldest dropped).
export const MAX_TOKENS_PER_DEVICE = 10;

export async function pruneDeviceTokens(deviceId, max = MAX_TOKENS_PER_DEVICE) {
  const tokens = await prisma.monitoredDeviceToken.findMany({ where: { deviceId }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  if (tokens.length <= max) return 0;
  const drop = tokens.slice(max).map((t) => t.id);
  await prisma.monitoredDeviceToken.deleteMany({ where: { id: { in: drop } } });
  return drop.length;
}
