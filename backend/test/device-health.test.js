import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeHeartbeat, reportedState, changeKey, policyVersion } from '../src/lib/device-health.js';

const now = new Date('2026-11-29T12:00:00Z');

test('sanitize keeps the documented fields and computes clock skew', () => {
  const h = sanitizeHeartbeat({
    agentVersion: 'win-0.9.0', osVersion: 'Windows 11', uptimeSec: 3600.4, processRestarts: 2,
    sessionState: 'locked', lastUploadAt: '2026-11-29T11:59:00Z', spoolCount: 4, spoolOldestAt: '2026-11-29T11:58:00Z',
    lastErrorType: 'PROXY_AUTH_REQUIRED', lastErrorMessage: 'x'.repeat(500), consecutiveFailures: 1,
    proxyDetected: true, sentAt: '2026-11-29T11:59:30Z', policyVersion: 'abc', widgetShown: false, screenshotsEnabled: true,
  }, now);
  assert.equal(h.uptimeSec, 3600);
  assert.equal(h.sessionState, 'locked');
  assert.equal(h.lastErrorMessage.length, 300);
  assert.equal(h.clockSkewSec, 30);
  assert.equal(h.proxyDetected, true);
  assert.ok(h.lastUploadAt instanceof Date);
});

test('sanitize survives garbage', () => {
  const h = sanitizeHeartbeat({ uptimeSec: 'lots', sessionState: 'dancing', sentAt: 'never', proxyDetected: 'yes', spoolCount: -5 }, now);
  assert.equal(h.uptimeSec, null);
  assert.equal(h.sessionState, null);
  assert.equal(h.clockSkewSec, null);
  assert.equal(h.proxyDetected, false);
  assert.equal(h.spoolCount, 0);
  assert.equal(sanitizeHeartbeat(null, now).processRestarts, 0);
});

test('reported state', () => {
  const ok = sanitizeHeartbeat({ consecutiveFailures: 0 }, now);
  assert.equal(reportedState(ok, now), 'OK');
  assert.equal(reportedState({ ...ok, consecutiveFailures: 3 }, now), 'DEGRADED');
  assert.equal(reportedState({ ...ok, clockSkewSec: 900 }, now), 'DEGRADED');
  assert.equal(reportedState({ ...ok, spoolOldestAt: new Date(now - 2 * 3600_000) }, now), 'DEGRADED');
  assert.equal(reportedState({ ...ok, notMonitored: true, consecutiveFailures: 9 }, now), 'NOT_MONITORED');
});

test('change key ignores counters, tracks state/session/error', () => {
  const a = sanitizeHeartbeat({ sessionState: 'active', spoolCount: 1 }, now);
  const b = sanitizeHeartbeat({ sessionState: 'active', spoolCount: 9 }, now);
  assert.equal(changeKey(a, 'OK'), changeKey(b, 'OK'));
  assert.notEqual(changeKey(a, 'OK'), changeKey({ ...a, sessionState: 'locked' }, 'OK'));
  assert.notEqual(changeKey(a, 'OK'), changeKey({ ...a, lastErrorType: 'TLS_ERROR' }, 'OK'));
});

test('policy version is stable and order-independent', () => {
  assert.equal(policyVersion({ a: 1, b: true }), policyVersion({ b: true, a: 1 }));
  assert.notEqual(policyVersion({ a: 1 }), policyVersion({ a: 2 }));
  assert.equal(policyVersion({ a: 1 }).length, 12);
});

test('D3: more than 3 watchdog restarts in an hour is DEGRADED', () => {
  const h = sanitizeHeartbeat({ watchdogRestartsLastHour: 4 }, now);
  assert.equal(h.watchdogRestarts, 4);
  assert.equal(reportedState(h, now), 'DEGRADED');
  assert.equal(reportedState({ ...h, watchdogRestarts: 3 }, now), 'OK');
});
