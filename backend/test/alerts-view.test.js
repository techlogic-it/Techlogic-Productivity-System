import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { alertOrgScope, alertWhere, listAlerts } from '../src/lib/alerts-view.js';
import { renotifyDue, acknowledgeAlert } from '../src/lib/alert-lifecycle.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('E6: scope per role', () => {
  assert.deepEqual(alertOrgScope({ role: 'ORG_ADMIN', organisationId: 'o1' }), { organisationId: 'o1' });
  assert.deepEqual(alertOrgScope({ role: 'PROVIDER_ADMIN' }), {});
  assert.deepEqual(alertOrgScope({ role: 'PROVIDER_SUPPORT', assignedOrgIds: ['o1', 'o2'] }), { organisationId: { in: ['o1', 'o2'] } });
  assert.deepEqual(alertOrgScope({ role: 'PROVIDER_SUPPORT', assignedOrgIds: [] }), { organisationId: { in: ['__none__'] } });
  assert.deepEqual(alertOrgScope({ role: 'PROVIDER_ADMIN' }, 'o9'), { organisationId: 'o9' });
});

test('E6: filters', () => {
  assert.deepEqual(alertWhere({ organisationId: 'o1' }, {}), { organisationId: 'o1', state: { in: ['OPEN', 'ACKNOWLEDGED'] } });
  assert.deepEqual(alertWhere({}, { state: 'resolved', type: 'AGENT_SILENT' }), { state: { in: ['RESOLVED'] }, type: 'AGENT_SILENT' });
  assert.deepEqual(alertWhere({}, { state: 'all' }), {});
  const w = alertWhere({}, { state: 'open', deptEmployeeIds: ['e1'], deptDeviceIds: ['d1'] });
  assert.deepEqual(w.OR, [{ employeeId: { in: ['e1'] } }, { deviceId: { in: ['d1'] } }]);
});

test('E6 AC: acknowledging stops re-notification and shows who and when', async () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const alert = { id: 'a1', organisationId: 'o1', type: 'AGENT_SILENT', state: 'OPEN', lastNotifiedAt: new Date(now - 5 * 3600_000), acknowledgedAt: null, acknowledgedBy: null, firstSeenAt: now, deviceId: 'd1', employeeId: null };
  const rule = { renotifyHours: 4 };
  assert.equal(renotifyDue(alert, rule, now), true);
  await withFakes({
    alert: {
      updateMany: async ({ where, data }) => { if (where.id === alert.id && where.state === 'OPEN') { Object.assign(alert, data); return { count: 1 }; } return { count: 0 }; },
      findMany: async () => [alert],
    },
    monitoredDevice: { findMany: async () => [{ id: 'd1', deviceName: 'LAPTOP-0142', owner: { displayName: 'Sam', groupId: 'g1' } }] },
    monitoredEmployee: { findMany: async () => [] },
    portalUser: { findMany: async () => [{ id: 'u1', name: 'Alex Admin', email: 'alex@acme.test' }] },
    organisation: { findMany: async () => [{ id: 'o1', name: 'Acme' }] },
    group: { findMany: async () => [{ id: 'g1', name: 'Sales' }] },
  }, async () => {
    assert.equal(await acknowledgeAlert('a1', 'o1', 'u1', now), true);
    assert.equal(renotifyDue(alert, rule, new Date(now.getTime() + 10 * 3600_000)), false);
    const [view] = await listAlerts({ id: 'a1' });
    assert.equal(view.state, 'ACKNOWLEDGED');
    assert.equal(view.acknowledgedByName, 'Alex Admin');
    assert.equal(view.acknowledgedAt.toISOString(), now.toISOString());
    assert.equal(view.deviceName, 'LAPTOP-0142');
    assert.equal(view.department, 'Sales');
    assert.equal(view.companyName, 'Acme');
  });
});
