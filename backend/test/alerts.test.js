import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { mergeRule, resolveRecipients, seatAlertState, openAlert, handleHealthChange, setDispatcher, setResolvedHandler, DEFAULT_RULES } from '../src/lib/alerts.js';

// Minimal in-memory delegates for the engine.
function fakes({ rules = [] } = {}) {
  const alerts = [];
  const m = (r, w) => Object.entries(w).every(([k, v]) => (v && typeof v === 'object' && 'in' in v ? v.in.includes(r[k]) : r[k] === v));
  const d = {
    alertRule: { findMany: async ({ where }) => rules.filter((r) => r.organisationId === where.organisationId) },
    alert: {
      findFirst: async ({ where }) => alerts.find((a) => m(a, where)) ?? null,
      findMany: async ({ where }) => alerts.filter((a) => m(a, where)),
      create: async ({ data }) => { const a = { id: `a${alerts.length + 1}`, notifyCount: 0, ...data }; alerts.push(a); return a; },
      updateMany: async ({ where, data }) => { const hit = alerts.filter((a) => m(a, where)); hit.forEach((a) => Object.assign(a, data)); return { count: hit.length }; },
    },
  };
  return { alerts, d };
}
async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('company override changes threshold and can disable; locked rule ignores overrides', () => {
  const r = mergeRule('AGENT_DEGRADED', { enabled: true, threshold: { thresholdMinutes: 120 }, extraRecipients: 'ops@acme.com, it@acme.com' });
  assert.equal(r.thresholdMinutes, 120);
  assert.deepEqual(r.extraRecipients, ['ops@acme.com', 'it@acme.com']);
  assert.equal(mergeRule('AGENT_DEGRADED', { enabled: false }).enabled, false);
  assert.equal(mergeRule('PLATFORM_INCIDENT', { enabled: false }).enabled, true);
  assert.equal(mergeRule('NOPE', null), null);
});

test('recipients: admins plus Techlogic support for SILENT', () => {
  const env = { TECHLOGIC_SUPPORT_EMAIL: 'support@techlogic.test' };
  const to = resolveRecipients(mergeRule('AGENT_SILENT', null), { admins: ['Admin@Acme.com', 'admin@acme.com'], env });
  assert.deepEqual(to, ['admin@acme.com', 'support@techlogic.test']);
  assert.deepEqual(resolveRecipients(mergeRule('AGENT_DEGRADED', null), { admins: ['a@x.com'], env }), ['a@x.com']);
});

test('seat thresholds', () => {
  const rules = { SEAT_LIMIT_NEAR: DEFAULT_RULES.SEAT_LIMIT_NEAR, SEAT_LIMIT_REACHED: DEFAULT_RULES.SEAT_LIMIT_REACHED };
  assert.deepEqual(seatAlertState(17, 20, rules), { near: false, reached: false });
  assert.deepEqual(seatAlertState(18, 20, rules), { near: true, reached: false });
  assert.deepEqual(seatAlertState(20, 20, rules), { near: false, reached: true });
  assert.deepEqual(seatAlertState(5, null, rules), { near: false, reached: false });
});

test('AC: device goes SILENT -> one alert, one immediate notification; repeat does not duplicate', async () => {
  const { alerts, d } = fakes();
  const sent = [];
  setDispatcher(async (a) => { sent.push(a.type); });
  await withFakes(d, async () => {
    const change = { device: { id: 'dev1', organisationId: 'org1' }, person: { id: 'e1' }, state: 'SILENT' };
    await handleHealthChange(change);
    await handleHealthChange(change);
  });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].type, 'AGENT_SILENT');
  assert.deepEqual(sent, ['AGENT_SILENT']);
});

test('AC: company turned AGENT_DEGRADED off -> no alert', async () => {
  const { alerts, d } = fakes({ rules: [{ organisationId: 'org1', type: 'AGENT_DEGRADED', enabled: false }] });
  setDispatcher(async () => {});
  await withFakes(d, () => openAlert({ organisationId: 'org1', type: 'AGENT_DEGRADED', deviceId: 'dev1' }));
  assert.equal(alerts.length, 0);
});

test('digest-timed rules create the alert without an immediate email', async () => {
  const { alerts, d } = fakes();
  const sent = [];
  setDispatcher(async (a) => { sent.push(a.type); });
  await withFakes(d, () => openAlert({ organisationId: 'org1', type: 'AGENT_DEGRADED', deviceId: 'dev1' }));
  assert.equal(alerts.length, 1);
  assert.deepEqual(sent, []);
});

test('recovery resolves the device alerts and calls the resolved handler', async () => {
  const { alerts, d } = fakes();
  const resolved = [];
  setDispatcher(async () => {});
  setResolvedHandler(async (a) => { resolved.push(a.type); });
  await withFakes(d, async () => {
    await handleHealthChange({ device: { id: 'dev1', organisationId: 'org1' }, state: 'SILENT' });
    await handleHealthChange({ device: { id: 'dev1', organisationId: 'org1' }, state: 'HEALTHY' });
  });
  assert.equal(alerts[0].state, 'RESOLVED');
  assert.deepEqual(resolved, ['AGENT_SILENT']);
  setResolvedHandler(async () => {});
});
