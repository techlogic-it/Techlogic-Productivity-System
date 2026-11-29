import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessCanary, nextCanaryState, runCanaryCheck } from '../src/lib/canary.js';

const now = new Date('2026-11-30T10:00:00Z');
const ago = (min) => new Date(now.getTime() - min * 60000);

test('the first stalled stage is named', () => {
  assert.equal(assessCanary({ now, lastSeenAt: ago(2), lastEventAt: ago(3), lastSummaryAt: ago(6) }).ok, true);
  assert.equal(assessCanary({ now, lastSeenAt: ago(30), lastEventAt: ago(30), lastSummaryAt: ago(30) }).stage, 'AGENT');
  assert.equal(assessCanary({ now, lastSeenAt: ago(2), lastEventAt: ago(16), lastSummaryAt: ago(16) }).stage, 'INGEST');
  assert.equal(assessCanary({ now, lastSeenAt: ago(2), lastEventAt: ago(3), lastSummaryAt: ago(20) }).stage, 'ROLLUP');
  assert.equal(assessCanary({ now, lastSeenAt: null, lastEventAt: null, lastSummaryAt: null }).stage, 'AGENT');
});

test('alert once, remind every 4 h or on a new stage, announce recovery', () => {
  const fail = { ok: false, stage: 'INGEST' };
  const a = nextCanaryState(null, fail, now);
  assert.equal(a.notify, 'FAILING');
  assert.equal(nextCanaryState(a.next, fail, new Date(now.getTime() + 5 * 60000)).notify, null);
  assert.equal(nextCanaryState(a.next, fail, new Date(now.getTime() + 4 * 3600_000)).notify, 'REMINDER');
  assert.equal(nextCanaryState(a.next, { ok: false, stage: 'AGENT' }, new Date(now.getTime() + 10 * 60000)).notify, 'REMINDER');
  const r = nextCanaryState(a.next, { ok: true }, new Date(now.getTime() + 30 * 60000));
  assert.equal(r.notify, 'RECOVERED');
  assert.equal(r.next.failingSince, null);
  assert.equal(nextCanaryState(r.next, { ok: true }, now).notify, null);
});

// AC: ingest breaks at 10:00 (last event 10:00); checks run every 5 min.
test('a broken ingest endpoint alerts within 20 minutes', async () => {
  let state = null;
  const sent = [];
  const breakAt = now.getTime();
  const db = (t) => ({
    monitoredDevice: { aggregate: async () => ({ _max: { lastSeenAt: new Date(t - 60000) } }) }, // heartbeats fine
    activityEvent: { aggregate: async () => ({ _max: { createdAt: new Date(Math.min(t, breakAt)) } }) },
    activitySummary: { aggregate: async () => ({ _max: { updatedAt: new Date(Math.min(t, breakAt + 4 * 60000)) } }) },
    canaryState: { findUnique: async () => state, upsert: async ({ create }) => { state = create; } },
  });
  let alertedAt = null;
  for (let m = 0; m <= 30 && !alertedAt; m += 5) {
    const t = breakAt + m * 60000 + 30_000; // the job runs at :x0:30
    const r = await runCanaryCheck({ now: new Date(t), env: { CANARY_ORG_ID: 'canary', TECHLOGIC_ONCALL_EMAIL: 'oncall@x' }, db: db(t), send: async (e) => sent.push(e), chat: async () => ({}) });
    if (r.notify === 'FAILING') alertedAt = m + 0.5;
  }
  assert.ok(alertedAt !== null && alertedAt <= 20, `alerted after ${alertedAt} min`);
  assert.match(sent[0].subject, /FAILING: ingest/);
  assert.match(sent[0].text, /ingest endpoint/);
});

test('skipped when no canary company is configured', async () => {
  assert.deepEqual(await runCanaryCheck({ env: {} }), { skipped: 'CANARY_ORG_ID not set' });
});
