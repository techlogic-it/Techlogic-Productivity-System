import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { planDispatch, renotifyDue, runAlertDispatch, HOURLY_CAP } from '../src/lib/alert-lifecycle.js';
import { mergeRule } from '../src/lib/alerts.js';

test('AC: SILENT for 9 hours -> 3 emails (first, +4 h, +8 h)', () => {
  const rule = mergeRule('AGENT_SILENT', null);
  const t0 = new Date('2026-11-30T10:00:00Z');
  const alert = { state: 'OPEN', acknowledgedAt: null, lastNotifiedAt: t0 };
  let emails = 1;
  for (let m = 5; m <= 9 * 60; m += 5) {
    const now = new Date(t0.getTime() + m * 60_000);
    if (renotifyDue(alert, rule, now)) { emails++; alert.lastNotifiedAt = now; }
  }
  assert.equal(emails, 3);
});

test('acknowledged alerts are not re-notified; digest rules never re-notify', () => {
  const now = new Date('2026-11-30T20:00:00Z');
  const old = new Date('2026-11-30T10:00:00Z');
  assert.equal(renotifyDue({ state: 'ACKNOWLEDGED', acknowledgedAt: old, lastNotifiedAt: old }, mergeRule('AGENT_SILENT', null), now), false);
  assert.equal(renotifyDue({ state: 'OPEN', lastNotifiedAt: old }, mergeRule('AGENT_DEGRADED', null), now), false);
});

test('AC: 30 new alerts in 5 minutes -> one summary', () => {
  const pending = Array.from({ length: 30 }, (_, i) => ({ id: `a${i}` }));
  assert.equal(planDispatch(pending).mode, 'summary');
});

test('grouping counts alerts already emailed in the last 10 minutes', () => {
  const two = [{ id: 'a' }, { id: 'b' }];
  assert.equal(planDispatch(two).mode, 'individual');
  assert.equal(planDispatch(two, { recentAlertEmails: 4 }).mode, 'summary');
});

test('hourly cap and platform incident hold', () => {
  assert.equal(planDispatch([{ id: 'a' }], { sentLastHour: HOURLY_CAP }).mode, 'wait');
  assert.equal(planDispatch([{ id: 'a' }], { held: true }).mode, 'wait');
  assert.equal(planDispatch([{ id: 'a' }, { id: 'b' }, { id: 'c' }], { sentLastHour: HOURLY_CAP - 2 }).mode, 'summary');
});

test('dispatch pass: 30 pending for one company -> one summary call; held during an incident', async () => {
  const alerts = Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, organisationId: 'org1', type: 'AGENT_SILENT', state: 'OPEN', notifyPending: true, notifyCount: 0 }));
  let incident = null;
  const fake = {
    alert: {
      findFirst: async () => incident,
      findMany: async ({ where }) => (where.notifyPending === true ? alerts.filter((a) => a.notifyPending) : []),
      update: async () => ({}),
    },
    alertEmailLog: { count: async () => 0, findMany: async () => [] },
    alertRule: { findMany: async () => [] },
  };
  const saved = {};
  for (const k of Object.keys(fake)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: fake[k], configurable: true, writable: true }); }
  try {
    const summaries = []; const singles = [];
    const deps = { summary: async (org, list) => summaries.push(list.length), notify: async (a) => singles.push(a.id), log: async () => {} };
    let r = await runAlertDispatch({ deps });
    assert.deepEqual(summaries, [30]);
    assert.equal(singles.length, 0);
    incident = { id: 'p1' };
    r = await runAlertDispatch({ deps });
    assert.equal(r.held, true);
    assert.deepEqual(summaries, [30]); // nothing more sent while held
  } finally {
    for (const k of Object.keys(fake)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true });
  }
});
