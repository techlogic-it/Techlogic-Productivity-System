// Alerts page (story E6): filters, scope and display fields for the portal.

import prisma from '../prisma.js';
import { CRITICAL_TYPES } from './notification-prefs.js';

export const STATE_FILTERS = { open: ['OPEN'], acknowledged: ['ACKNOWLEDGED'], active: ['OPEN', 'ACKNOWLEDGED'], resolved: ['RESOLVED'], all: null };

// Pure: organisation filter for the caller. orgPick: a company the caller
// may see (already validated), or null for "everything in my scope".
export function alertOrgScope(user, orgPick = null) {
  if (orgPick) return { organisationId: orgPick };
  if (user.role === 'PROVIDER_ADMIN') return {};
  if (user.role === 'PROVIDER_SUPPORT' || user.role === 'PROVIDER_VIEWER') return { organisationId: { in: user.assignedOrgIds?.length ? user.assignedOrgIds : ['__none__'] } };
  return { organisationId: user.organisationId || '__none__' };
}

// Pure: Prisma where from query filters. deptEmployeeIds/deptDeviceIds: the
// people and PCs in the chosen department (null = no department filter).
export function alertWhere(scope, { state = 'active', type, deptEmployeeIds = null, deptDeviceIds = null } = {}) {
  const where = { ...scope };
  const states = STATE_FILTERS[state] === undefined ? STATE_FILTERS.active : STATE_FILTERS[state];
  if (states) where.state = { in: states };
  if (type) where.type = type;
  if (deptEmployeeIds) where.OR = [{ employeeId: { in: deptEmployeeIds } }, { deviceId: { in: deptDeviceIds || [] } }];
  return where;
}

const typeLabel = (t) => t.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

// Load and enrich alerts for display.
export async function listAlerts(where, take = 300) {
  const alerts = await prisma.alert.findMany({ where, orderBy: { firstSeenAt: 'desc' }, take });
  const ids = (k) => [...new Set(alerts.map((a) => a[k]).filter(Boolean))];
  const [devices, people, users, orgs] = await Promise.all([
    prisma.monitoredDevice.findMany({ where: { id: { in: ids('deviceId') } }, select: { id: true, deviceName: true, owner: { select: { displayName: true, groupId: true } } } }),
    prisma.monitoredEmployee.findMany({ where: { id: { in: ids('employeeId') } }, select: { id: true, displayName: true, upn: true, groupId: true } }),
    prisma.portalUser.findMany({ where: { id: { in: ids('acknowledgedBy') } }, select: { id: true, name: true, email: true } }),
    prisma.organisation.findMany({ where: { id: { in: ids('organisationId') } }, select: { id: true, name: true } }),
  ]);
  const groupIds = [...new Set([...people.map((p) => p.groupId), ...devices.map((d) => d.owner?.groupId)].filter(Boolean))];
  const groups = new Map((await prisma.group.findMany({ where: { id: { in: groupIds } }, select: { id: true, name: true } })).map((g) => [g.id, g.name]));
  const dev = new Map(devices.map((d) => [d.id, d]));
  const ppl = new Map(people.map((p) => [p.id, p]));
  const usr = new Map(users.map((u) => [u.id, u]));
  const org = new Map(orgs.map((o) => [o.id, o.name]));
  return alerts.map((a) => {
    const d = dev.get(a.deviceId), p = ppl.get(a.employeeId);
    const groupId = p?.groupId || d?.owner?.groupId || null;
    return {
      ...a,
      label: typeLabel(a.type),
      critical: CRITICAL_TYPES.has(a.type),
      companyName: org.get(a.organisationId) ?? (a.organisationId ? null : 'Techlogic platform'),
      deviceName: d?.deviceName ?? null,
      personName: p ? (p.displayName || p.upn) : (d?.owner?.displayName ?? null),
      department: groupId ? groups.get(groupId) ?? null : null,
      acknowledgedByName: a.acknowledgedBy ? (usr.get(a.acknowledgedBy)?.name || usr.get(a.acknowledgedBy)?.email || 'Unknown user') : null,
    };
  });
}
