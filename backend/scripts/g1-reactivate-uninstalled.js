// One-off data fix for story G1 (PT-37). Provider-approved run only.
//
// Before G1, uninstalling the agent deactivated the person with no reason
// recorded, and a reinstall could never bring them back. This script:
//   1. finds employees deactivated before G1 (isActive=false, no reason)
//   2. classifies each one:
//        REMOVED_BY_ADMIN  an admin MAP_EMPLOYEE action was logged within 10 s
//                          of the deactivation, or their device is not disabled
//        UNINSTALLED       otherwise (deactivated by /retire)
//   3. for UNINSTALLED people with a newer ACTIVE device (same company, same
//      machine name, enrolled later, seen in the last 30 days), reactivates
//      them on that device, within the company's seat limit
//   4. records the reason on everyone else, so future reinstalls work
//
// Dry run by default. Usage:
//   node scripts/g1-reactivate-uninstalled.js            # report only
//   node scripts/g1-reactivate-uninstalled.js --apply    # make the changes
import prisma from '../src/prisma.js';
import { DEACTIVATION, REACTIVATION_DATA, classifyLegacyDeactivation } from '../src/lib/employee-status.js';

const APPLY = process.argv.includes('--apply');
const NEAR_MS = 10_000;
const RECENT_MS = 30 * 24 * 3600 * 1000;

async function main() {
  const legacy = await prisma.monitoredEmployee.findMany({
    where: { isActive: false, deactivatedReason: null, organisationId: { not: null } },
    include: { primaryDevice: true, organisation: { select: { id: true, name: true, seatLimit: true } } },
  });

  const perOrg = new Map();
  const row = (org) => {
    if (!perOrg.has(org.id)) perOrg.set(org.id, { company: org.name, seatLimit: org.seatLimit, reactivated: 0, markedUninstalled: 0, markedRemovedByAdmin: 0, blockedBySeatLimit: 0, active: null });
    return perOrg.get(org.id);
  };

  for (const emp of legacy) {
    const r = row(emp.organisation);
    const at = emp.updatedAt.getTime();
    const adminLog = await prisma.monitoringAccessLog.findFirst({
      where: { action: 'MAP_EMPLOYEE', targetEmployeeId: emp.id, createdAt: { gte: new Date(at - NEAR_MS), lte: new Date(at + NEAR_MS) } },
      select: { id: true },
    });
    const newerDevice = emp.primaryDevice
      ? await prisma.monitoredDevice.findFirst({
        where: {
          organisationId: emp.organisationId,
          status: 'ACTIVE',
          deviceName: emp.primaryDevice.deviceName,
          enrolledAt: { gt: emp.primaryDevice.enrolledAt },
          lastSeenAt: { gte: new Date(Date.now() - RECENT_MS) },
        },
        orderBy: { lastSeenAt: 'desc' },
      })
      : null;

    const c = classifyLegacyDeactivation({
      adminActionNearDeactivation: !!adminLog,
      primaryDeviceDisabled: emp.primaryDevice?.status === 'DISABLED',
      newerDevice: !!newerDevice,
    });

    if (c.reason === DEACTIVATION.REMOVED_BY_ADMIN) {
      r.markedRemovedByAdmin++;
      if (APPLY) await prisma.monitoredEmployee.update({ where: { id: emp.id }, data: { deactivatedReason: c.reason, deactivatedAt: emp.updatedAt } });
      continue;
    }

    if (c.reactivate) {
      if (r.active === null) r.active = await prisma.monitoredEmployee.count({ where: { organisationId: emp.organisationId, isActive: true } });
      if (r.seatLimit == null || r.active < r.seatLimit) {
        r.reactivated++;
        r.active++;
        if (APPLY) await prisma.monitoredEmployee.update({ where: { id: emp.id }, data: { ...REACTIVATION_DATA, primaryDeviceId: newerDevice.id } });
        continue;
      }
      r.blockedBySeatLimit++;
    }
    r.markedUninstalled++;
    if (APPLY) await prisma.monitoredEmployee.update({ where: { id: emp.id }, data: { deactivatedReason: DEACTIVATION.UNINSTALLED, deactivatedAt: emp.updatedAt } });
  }

  console.log(`${APPLY ? 'APPLIED' : 'DRY RUN (use --apply to change data)'}: ${legacy.length} employee(s) deactivated before G1`);
  console.table([...perOrg.values()].map(({ active, ...r }) => r));
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
