// Why a monitored employee is inactive, and what happens when their agent
// keeps sending data (story G1).
//
//   UNINSTALLED       the uninstaller retired their device. A reinstall must
//                     bring them back automatically (seat limit permitting).
//   REMOVED_BY_ADMIN  an admin removed them. Stay inactive until re-enabled.
//   SEAT_LIMIT        reserved for G2 (people turned away at the seat limit).
//
// Records deactivated before G1 have no reason; they are treated as
// REMOVED_BY_ADMIN (the safe choice) until scripts/g1-reactivate-uninstalled.js
// classifies them.

export const DEACTIVATION = Object.freeze({
  UNINSTALLED: 'UNINSTALLED',
  REMOVED_BY_ADMIN: 'REMOVED_BY_ADMIN',
  SEAT_LIMIT: 'SEAT_LIMIT',
});

export function deactivationData(reason, now = new Date()) {
  return { isActive: false, deactivatedReason: reason, deactivatedAt: now };
}

export const REACTIVATION_DATA = Object.freeze({ isActive: true, deactivatedReason: null, deactivatedAt: null });

// Inactive employee + upload from their agent: reactivate or reject?
// seats = { seatLimit: number|null, activeCount: number }
export function inactiveUploadDecision(employee, seats) {
  const reason = employee.deactivatedReason ?? DEACTIVATION.REMOVED_BY_ADMIN;
  if (reason !== DEACTIVATION.UNINSTALLED) return { action: 'reject', reason };
  if (seats?.seatLimit != null && seats.activeCount >= seats.seatLimit) {
    return { action: 'reject', reason: DEACTIVATION.SEAT_LIMIT };
  }
  return { action: 'reactivate' };
}

export async function seatState(prisma, organisationId) {
  const org = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { seatLimit: true } });
  const seatLimit = org?.seatLimit ?? null;
  const activeCount = seatLimit == null
    ? 0
    : await prisma.monitoredEmployee.count({ where: { organisationId, isActive: true } });
  return { seatLimit, activeCount };
}

// One-off data fix: classify an employee deactivated before G1 (no reason).
//   adminActionNearDeactivation: an admin MAP_EMPLOYEE action was logged within
//     a few seconds of the deactivation, so an admin removed them.
//   newerDevice: an ACTIVE device in the same company with the same machine
//     name, enrolled after their old device and seen recently (a reinstall).
export function classifyLegacyDeactivation({ adminActionNearDeactivation, primaryDeviceDisabled, newerDevice }) {
  if (adminActionNearDeactivation) return { reason: DEACTIVATION.REMOVED_BY_ADMIN, reactivate: false };
  if (!primaryDeviceDisabled) return { reason: DEACTIVATION.REMOVED_BY_ADMIN, reactivate: false };
  return { reason: DEACTIVATION.UNINSTALLED, reactivate: !!newerDevice };
}
