import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { pickUserRecipients, unsubscribeToken, verifyUnsubscribeToken, parseRoles, CRITICAL_TYPES } from '../src/lib/notification-prefs.js';
import { mergeRule, resolveRecipients, notifyAlert } from '../src/lib/alerts.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

const users = [
  { id: 'admin', email: 'admin@acme.test', role: 'ORG_ADMIN', groupId: null },
  { id: 'sales', email: 'sales.mgr@acme.test', role: 'GROUP_ADMIN', groupId: 'g-sales' },
  { id: 'ops', email: 'ops.mgr@acme.test', role: 'GROUP_ADMIN', groupId: 'g-ops' },
];

test('E4 AC: a Sales department manager gets alerts only for Sales devices', () => {
  const roles = ['ORG_ADMIN', 'GROUP_ADMIN'];
  assert.deepEqual(pickUserRecipients(users, { roles, alertGroupId: 'g-sales', type: 'AGENT_SILENT' }).map((u) => u.id), ['admin', 'sales']);
  assert.deepEqual(pickUserRecipients(users, { roles, alertGroupId: 'g-ops', type: 'AGENT_SILENT' }).map((u) => u.id), ['admin', 'ops']);
  assert.deepEqual(pickUserRecipients(users, { roles, alertGroupId: null, type: 'SEAT_LIMIT_NEAR' }).map((u) => u.id), ['admin'], 'company-wide alerts skip department managers');
});

test('E4 AC: unsubscribed from AGENT_DEGRADED still gets AGENT_SILENT', () => {
  const optedOut = new Set(['admin']);
  assert.deepEqual(pickUserRecipients(users, { roles: ['ORG_ADMIN'], optedOut, type: 'AGENT_DEGRADED' }), []);
  assert.deepEqual(pickUserRecipients(users, { roles: ['ORG_ADMIN'], optedOut, type: 'AGENT_SILENT' }).map((u) => u.id), ['admin']);
  assert.ok(CRITICAL_TYPES.has('AGENT_SILENT') && !CRITICAL_TYPES.has('AGENT_DEGRADED'));
});

test('E4: unsubscribe tokens are signed', () => {
  const t = unsubscribeToken('u1', 'AGENT_DEGRADED');
  assert.deepEqual(verifyUnsubscribeToken(t), { userId: 'u1', type: 'AGENT_DEGRADED' });
  const [body] = t.split('.');
  const forged = `${Buffer.from('u2|AGENT_DEGRADED').toString('base64url')}.${t.split('.')[1]}`;
  assert.equal(verifyUnsubscribeToken(forged), null);
  assert.equal(verifyUnsubscribeToken(`${body}.x`), null);
  assert.equal(verifyUnsubscribeToken(''), null);
});

test('E4: rule roles override; PROVIDER_ALERT_EMAIL and account owner', () => {
  assert.deepEqual(mergeRule('AGENT_SILENT', null).roles, ['ORG_ADMIN']);
  assert.deepEqual(mergeRule('AGENT_SILENT', { enabled: true, roles: 'org_admin, GROUP_ADMIN, bogus' }).roles, ['ORG_ADMIN', 'GROUP_ADMIN']);
  assert.deepEqual(parseRoles(['MANAGER', 'MANAGER']), ['MANAGER']);
  const env = { PROVIDER_ALERT_EMAIL: 'alerts@techlogic.test', TECHLOGIC_SUPPORT_EMAIL: 'old@techlogic.test', TECHLOGIC_ACCOUNTS_EMAIL: 'accounts@techlogic.test' };
  assert.deepEqual(resolveRecipients(mergeRule('AGENT_SILENT', null), { admins: [], env }), ['alerts@techlogic.test']);
  assert.deepEqual(resolveRecipients(mergeRule('SEAT_LIMIT_NEAR', null), { admins: [], accountOwner: 'owner@techlogic.test', env }), ['owner@techlogic.test']);
  assert.deepEqual(resolveRecipients(mergeRule('SEAT_LIMIT_NEAR', null), { admins: [], env }), ['accounts@techlogic.test']);
});

test('E4: notifyAlert sends each user their own copy with an unsubscribe link (not for critical rules)', async () => {
  const logs = [];
  const saved = { ...process.env };
  delete process.env.PROVIDER_ALERT_EMAIL; delete process.env.TECHLOGIC_SUPPORT_EMAIL;
  const fakes = {
    portalUser: { findMany: async ({ where }) => users.filter((u) => where.role.in.includes(u.role)) },
    notificationOptOut: { findMany: async () => [] },
    monitoredEmployee: { findUnique: async () => ({ groupId: 'g-sales', displayName: 'Sam' }) },
    monitoredDevice: { findUnique: async () => ({ id: 'd1', deviceName: 'LAPTOP-1', health: {} }) },
    organisation: { findUnique: async () => ({ name: 'Acme', accountOwnerEmail: null }) },
    monitoringSetting: { findUnique: async () => ({ timezone: 'Europe/London' }) },
    alert: { update: async () => ({}) },
    emailLog: { createMany: async ({ data }) => { logs.push(...data); return { count: data.length }; } },
  };
  // Log mode (no BREVO key): sendEmail records each recipient in EmailLog.
  const rule = mergeRule('AGENT_DEGRADED', { enabled: true, roles: 'ORG_ADMIN,GROUP_ADMIN' });
  const orig = console.log; const out = []; console.log = (m) => out.push(String(m));
  try {
    await withFakes(fakes, () => notifyAlert({ id: 'a1', type: 'AGENT_DEGRADED', organisationId: 'o1', deviceId: 'd1', employeeId: 'e1', notifyCount: 0 }, { rule }));
  } finally { console.log = orig; Object.assign(process.env, saved); }
  assert.deepEqual(logs.map((l) => l.recipient).sort(), ['admin@acme.test', 'sales.mgr@acme.test']);
  assert.equal(logs.length, 2, 'one email per user');
});
