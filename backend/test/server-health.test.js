import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { jobFreshness, verdict, checkEmailProvider, checkReadiness, resetReadinessCache, schemaDrift, expectedColumns } from '../src/lib/readiness.js';
import { assessPlatform, incidentAction, HOLD_MS } from '../src/lib/platform-health.js';
import { planDispatch } from '../src/lib/alert-lifecycle.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}
const MIN = 60_000;

test('D7: jobs fresh within 15 min, stale after; missing only fails after start-up', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const f = jobFreshness({ rollup: new Date(now - 10 * MIN), health: new Date(now - 16 * MIN) }, { now });
  assert.equal(f.rollup.ok, true);
  assert.equal(f.health.ok, false);
  assert.equal(jobFreshness({}, { now, uptimeMs: 2 * MIN }).rollup.ok, true);
  assert.equal(jobFreshness({}, { now, uptimeMs: 20 * MIN }).rollup.ok, false);
  assert.equal(verdict({ a: { ok: true }, b: { ok: false } }).httpStatus, 503);
  assert.equal(verdict({ a: { ok: true } }).httpStatus, 200);
});

test('D7 AC: database unreachable -> /readyz 503', async () => {
  resetReadinessCache();
  await withFakes({ $queryRaw: async () => { throw new Error('connect ECONNREFUSED'); } }, async () => {
    const r = await checkReadiness({ now: Date.now(), uptimeMs: 60 * MIN });
    assert.equal(r.httpStatus, 503);
    assert.equal(r.checks.database.ok, false);
    assert.match(r.checks.database.detail, /ECONNREFUSED/);
  });
});

test('D7: healthy database and fresh jobs -> 200', async () => {
  resetReadinessCache();
  let call = 0;
  const now = Date.now();
  const allColumns = Object.entries(expectedColumns()).flatMap(([table, cols]) => cols.map((column) => ({ table, column })));
  const answers = [[{ '?column?': 1 }], [{ name: 'rollup', lastOk: new Date(now - MIN) }, { name: 'health', lastOk: new Date(now - 2 * MIN) }], allColumns];
  await withFakes({ $queryRaw: async () => answers[call++] }, async () => {
    const r = await checkReadiness({ now, uptimeMs: 60 * MIN });
    assert.equal(r.httpStatus, 200, JSON.stringify(r.checks));
    assert.equal(r.checks.schema.ok, true);
  });
});

test('schema drift: a column or table the code needs is missing -> /readyz 503', async () => {
  const expected = { MonitoredDevice: ['id', 'updateRing'], AgentRelease: ['id'] };
  assert.deepEqual(schemaDrift(expected, [{ table: 'MonitoredDevice', column: 'id' }, { table: 'MonitoredDevice', column: 'updateRing' }, { table: 'AgentRelease', column: 'id' }, { table: 'Extra', column: 'x' }]).ok, true, 'extra tables are fine');
  const d = schemaDrift(expected, [{ table: 'MonitoredDevice', column: 'id' }]);
  assert.equal(d.ok, false);
  assert.deepEqual(d.missing, ['MonitoredDevice.updateRing', 'AgentRelease']);
  assert.match(d.detail, /prisma db push/);

  // The 1 Dec 2026 incident: database up, schema behind.
  resetReadinessCache();
  let call = 0;
  const now = Date.now();
  const behind = Object.entries(expectedColumns()).flatMap(([table, cols]) => cols.filter((c) => !(table === 'MonitoredDevice' && c === 'updateRing')).map((column) => ({ table, column })));
  const answers = [[{ '?column?': 1 }], [{ name: 'rollup', lastOk: new Date(now - MIN) }, { name: 'health', lastOk: new Date(now - MIN) }], behind];
  await withFakes({ $queryRaw: async () => answers[call++] }, async () => {
    const r = await checkReadiness({ now, uptimeMs: 60 * MIN });
    assert.equal(r.httpStatus, 503);
    assert.match(r.checks.schema.detail, /MonitoredDevice\.updateRing/);
  });
});

test('expectedColumns covers every model and skips relation fields', () => {
  const cols = expectedColumns();
  assert.ok(cols.MonitoredDevice.includes('updateRing'));
  assert.ok(!cols.MonitoredDevice.includes('tokens'), 'relation lists are not columns');
  assert.ok(Object.keys(cols).length >= 40);
});

test('D7: email provider check', async () => {
  assert.equal((await checkEmailProvider({ name: 'logmode' })).ok, true);
  assert.equal((await checkEmailProvider({ name: 'brevo', apiKey: 'k', fetchImpl: async () => ({ ok: true }) })).ok, true);
  assert.equal((await checkEmailProvider({ name: 'brevo', apiKey: 'k', fetchImpl: async () => ({ ok: false, status: 401 }) })).ok, false);
  assert.equal((await checkEmailProvider({ name: 'brevo', apiKey: 'k', fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } })).ok, false);
});

test('D7: more than half of devices SILENT is a platform incident', () => {
  assert.equal(assessPlatform({ states: { HEALTHY: 4, SILENT: 6 } }).incident, true);
  assert.equal(assessPlatform({ states: { HEALTHY: 5, SILENT: 5 } }).incident, false);
  assert.equal(assessPlatform({ states: { HEALTHY: 4, SILENT: 6, RETIRED: 50 } }).incident, true, 'retired devices do not dilute');
  assert.equal(assessPlatform({ states: { SILENT: 2 } }).incident, false, 'too few devices to call it');
});

test('D7 AC: a 20-minute server outage holds customer alerts and they never go out for recovered devices', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const a = assessPlatform({ states: { HEALTHY: 8, SILENT: 2 }, lastHealthOkAt: new Date(now - 25 * MIN), now });
  assert.equal(a.incident, true);
  assert.equal(a.reason, 'SERVER_GAP');
  assert.equal(incidentAction(null, a, now), 'open');
  // E3 holds customer alerts while the incident is open.
  assert.deepEqual(planDispatch([{ id: 'x', type: 'AGENT_SILENT' }], { held: true }), { mode: 'wait', alerts: [] });
  // Next run: the gap is gone, the hold starts clearing; it ends 30 minutes later.
  const ok = assessPlatform({ states: { HEALTHY: 10 }, lastHealthOkAt: new Date(now - 5 * MIN), now });
  const open = { details: {} };
  assert.equal(incidentAction(open, ok, now), 'start-clearing');
  const clearing = { details: { clearedAt: now } };
  assert.equal(incidentAction(clearing, ok, new Date(now.getTime() + 20 * MIN)), 'keep');
  assert.equal(incidentAction(clearing, ok, new Date(now.getTime() + HOLD_MS)), 'resolve');
  assert.equal(incidentAction(null, ok, now), 'none');
});
