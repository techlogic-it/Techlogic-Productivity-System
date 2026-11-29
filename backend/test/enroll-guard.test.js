import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGuard, keyUsable } from '../src/lib/enroll-guard.js';

test('AC: 100 failed attempts from one IP -> refused and Techlogic alerted once', () => {
  let t = 0; const alerts = [];
  const g = createGuard({ limits: { perIp: 1000, perKey: 1000, failuresPerIp: 100 }, now: () => t, alert: (ip, n) => alerts.push([ip, n]) });
  for (let i = 0; i < 100; i++) { assert.equal(g.check('1.2.3.4', 'k'), null); g.record('1.2.3.4', 'k', false); t += 1000; }
  assert.equal(g.check('1.2.3.4', 'k').status, 429);
  assert.equal(g.check('5.6.7.8', 'k'), null, 'other addresses are not affected');
  g.record('1.2.3.4', 'k', false);
  assert.deepEqual(alerts, [['1.2.3.4', 100]]);
  t += 3600_000;
  assert.equal(g.check('1.2.3.4', 'k'), null, 'unblocked after an hour');
});

test('per-IP and per-key attempt limits', () => {
  let t = 0;
  const g = createGuard({ limits: { perIp: 3, perKey: 5, failuresPerIp: 100 }, now: () => t, alert: () => {} });
  for (let i = 0; i < 3; i++) g.record('ip1', 'key1', true);
  assert.equal(g.check('ip1', 'key1').status, 429);
  g.record('ip2', 'key1', true); g.record('ip3', 'key1', true);
  assert.match(g.check('ip4', 'key1').error, /this key/);
});

test('rotated key: re-enrol only during the 30-day grace', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  assert.deepEqual(keyUsable({ isActive: true }, now), { ok: true, reenrolOnly: false });
  assert.deepEqual(keyUsable({ isActive: false, reenrolOnlyUntil: new Date('2026-12-20') }, now), { ok: true, reenrolOnly: true });
  assert.equal(keyUsable({ isActive: false, reenrolOnlyUntil: new Date('2026-11-01') }, now).ok, false);
  assert.equal(keyUsable({ isActive: false }, now).ok, false);
  assert.equal(keyUsable(null, now).ok, false);
});
