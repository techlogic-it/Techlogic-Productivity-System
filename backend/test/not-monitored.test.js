import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { summarise, renderAlertEmail, recordNotMonitored, runNotMonitoredAlerts, openWhere, STALE_DAYS } from '../src/lib/not-monitored.js';

// Replace prisma model delegates with in-memory fakes (no database needed).
function fakeDb(initial = []) {
  const rows = initial.map((r) => ({ ...r }));
  let seq = rows.length;
  const match = (r, where = {}) => Object.entries(where).every(([k, v]) => {
    if (k === 'organisationId_localAccountKey') return r.organisationId === v.organisationId && r.localAccountKey === v.localAccountKey;
    if (k === 'id' && v?.in) return v.in.includes(r.id);
    if (v && typeof v === 'object' && !(v instanceof Date) && 'gte' in v) return r[k] >= v.gte;
    if (v && typeof v === 'object' && 'in' in v) return v.in.includes(r[k]);
    return r[k] === v;
  });
  const apply = (r, data) => {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      r[k] = v && typeof v === 'object' && 'increment' in v ? r[k] + v.increment : v;
    }
  };
  return {
    rows,
    delegate: {
      findUnique: async ({ where }) => rows.find((r) => match(r, where)) ?? null,
      findMany: async ({ where }) => rows.filter((r) => match(r, where)).map((r) => ({ ...r, organisation: { name: `Org ${r.organisationId}` }, device: { deviceName: 'PC-1' } })),
      create: async ({ data }) => { const r = { id: `r${++seq}`, resolvedAt: null, notifiedAt: null, ...data }; rows.push(r); return r; },
      update: async ({ where, data }) => { const r = rows.find((x) => x.id === where.id); apply(r, data); return r; },
      updateMany: async ({ where, data }) => { const hit = rows.filter((r) => match(r, where)); hit.forEach((r) => apply(r, data)); return { count: hit.length }; },
    },
  };
}

function withFakes(db, admins, fn) {
  const saved = { nm: prisma.notMonitoredLog, pu: prisma.portalUser };
  Object.defineProperty(prisma, 'notMonitoredLog', { value: db.delegate, configurable: true, writable: true });
  Object.defineProperty(prisma, 'portalUser', { value: { findMany: async () => admins }, configurable: true, writable: true });
  return fn().finally(() => {
    Object.defineProperty(prisma, 'notMonitoredLog', { value: saved.nm, configurable: true, writable: true });
    Object.defineProperty(prisma, 'portalUser', { value: saved.pu, configurable: true, writable: true });
  });
}

test('summarise: single reason', () => {
  const s = summarise([{ reason: 'SEAT_LIMIT' }, { reason: 'SEAT_LIMIT' }, { reason: 'SEAT_LIMIT' }]);
  assert.equal(s.headline, '3 people are not being monitored: seat limit reached');
  assert.equal(s.count, 3);
});

test('summarise: mixed reasons and singular', () => {
  assert.equal(summarise([{ reason: 'REMOVED_BY_ADMIN' }]).headline, '1 person is not being monitored: removed by an admin, agent still sending');
  assert.equal(
    summarise([{ reason: 'SEAT_LIMIT' }, { reason: 'SEAT_LIMIT' }, { reason: 'REMOVED_BY_ADMIN' }]).headline,
    '3 people are not being monitored: 2 seat limit reached, 1 removed by an admin, agent still sending',
  );
  assert.equal(summarise([]).headline, '');
});

test('alert email lists people, escapes HTML and links to People', () => {
  const rows = [{ displayName: '<b>Sam</b>', localAccountKey: 'S-1', deviceName: 'PC-9', reason: 'SEAT_LIMIT', firstSeenAt: new Date('2026-11-29T09:00:00Z') }];
  const m = renderAlertEmail('Acme', rows, 'https://portal.example.com/');
  assert.match(m.subject, /^1 person is not being monitored: seat limit reached \(Acme\)$/);
  assert.match(m.text, /<b>Sam<\/b> on PC-9: seat limit reached \(since 2026-11-29 09:00 UTC\)/);
  assert.ok(m.html.includes('&lt;b&gt;Sam&lt;/b&gt;'));
  assert.ok(m.html.includes('https://portal.example.com/portal/employees'));
});

test('openWhere ignores rows not seen for 14 days', () => {
  const now = new Date('2026-11-29T00:00:00Z');
  const w = openWhere('org1', now);
  assert.equal(w.organisationId, 'org1');
  assert.equal(w.resolvedAt, null);
  assert.equal(now - w.lastSeenAt.gte, STALE_DAYS * 86400_000);
});

test('recordNotMonitored creates once, then counts repeats', async () => {
  const db = fakeDb();
  await withFakes(db, [], async () => {
    const device = { id: 'd1', organisationId: 'o1' };
    await recordNotMonitored({ device, employee: { displayName: 'Sam' }, localKey: 'S-1', reason: 'SEAT_LIMIT' });
    await recordNotMonitored({ device, employee: { displayName: 'Sam' }, localKey: 'S-1', reason: 'SEAT_LIMIT' });
    await recordNotMonitored({ device, employee: {}, localKey: 'S-2', reason: 'REMOVED_BY_ADMIN', employeeId: 'e2' });
  });
  assert.equal(db.rows.length, 2);
  assert.equal(db.rows[0].count, 2);
  assert.equal(db.rows[1].employeeId, 'e2');
});

test('recordNotMonitored reopens a resolved row as a new episode', async () => {
  const old = new Date('2026-11-01T00:00:00Z');
  const db = fakeDb([{ id: 'r1', organisationId: 'o1', localAccountKey: 'S-1', reason: 'SEAT_LIMIT', count: 9, firstSeenAt: old, lastSeenAt: old, notifiedAt: old, resolvedAt: old }]);
  await withFakes(db, [], () => recordNotMonitored({ device: { id: 'd1', organisationId: 'o1' }, employee: {}, localKey: 'S-1', reason: 'SEAT_LIMIT' }));
  assert.equal(db.rows[0].resolvedAt, null);
  assert.equal(db.rows[0].notifiedAt, null);
  assert.equal(db.rows[0].count, 1);
});

test('recordNotMonitored never throws', async () => {
  const db = fakeDb();
  db.delegate.findUnique = async () => { throw new Error('db down'); };
  await withFakes(db, [], () => recordNotMonitored({ device: { id: 'd1', organisationId: 'o1' }, employee: {}, localKey: 'S-1', reason: 'SEAT_LIMIT' }));
});

test('alerts: one email per company, each episode only once', async () => {
  const now = new Date();
  const db = fakeDb([
    { id: 'a', organisationId: 'o1', localAccountKey: 'S-1', displayName: 'Sam', reason: 'SEAT_LIMIT', firstSeenAt: now, lastSeenAt: now, notifiedAt: null, resolvedAt: null },
    { id: 'b', organisationId: 'o1', localAccountKey: 'S-2', displayName: 'Alex', reason: 'SEAT_LIMIT', firstSeenAt: now, lastSeenAt: now, notifiedAt: null, resolvedAt: null },
    { id: 'c', organisationId: 'o2', localAccountKey: 'S-3', displayName: 'Kim', reason: 'REMOVED_BY_ADMIN', firstSeenAt: now, lastSeenAt: now, notifiedAt: null, resolvedAt: null },
  ]);
  const sent = [];
  await withFakes(db, [{ email: 'admin@example.com' }], async () => {
    const r1 = await runNotMonitoredAlerts({ now, send: async (m) => { sent.push(m); } });
    assert.deepEqual(r1, { companies: 2, sent: 2 });
    const r2 = await runNotMonitoredAlerts({ now, send: async (m) => { sent.push(m); } });
    assert.deepEqual(r2, { companies: 0, sent: 0 });
  });
  assert.equal(sent.length, 2);
  assert.match(sent[0].subject, /^2 people are not being monitored: seat limit reached/);
  assert.ok(db.rows.every((r) => r.notifiedAt));
});

test('alerts: a failed send is retried next tick', async () => {
  const now = new Date();
  const db = fakeDb([{ id: 'a', organisationId: 'o1', localAccountKey: 'S-1', reason: 'SEAT_LIMIT', firstSeenAt: now, lastSeenAt: now, notifiedAt: null, resolvedAt: null }]);
  await withFakes(db, [{ email: 'admin@example.com' }], () => runNotMonitoredAlerts({ now, send: async () => { throw new Error('smtp'); } }));
  assert.equal(db.rows[0].notifiedAt, null);
});
