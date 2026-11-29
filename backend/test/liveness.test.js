import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyDevice, isWorkingTime } from '../src/lib/liveness.js';

const office = { officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' };
const at = (s) => new Date(s);
const base = { status: 'ACTIVE', reportedState: 'OK', enrolledAt: at('2026-11-01T09:00:00Z'), lastSession: null, previous: 'HEALTHY' };

test('working time follows office hours, days and timezone', () => {
  assert.equal(isWorkingTime(office, at('2026-11-30T10:00:00Z')), true);   // Mon 10:00 London (GMT)
  assert.equal(isWorkingTime(office, at('2026-11-30T19:00:00Z')), false);  // Mon 19:00
  assert.equal(isWorkingTime(office, at('2026-11-29T10:00:00Z')), false);  // Sunday
  assert.equal(isWorkingTime(office, at('2026-07-06T07:30:00Z')), true);   // Mon 08:30 BST
  assert.equal(isWorkingTime({ ...office, timezone: 'America/New_York' }, at('2026-11-30T10:00:00Z')), false); // 05:00 NY
  assert.equal(isWorkingTime({ ...office, workingDays: '1,2,3,4,5,6,7' }, at('2026-11-29T10:00:00Z')), true);
});

test('AC: agent killed at 10:00 on a working day is SILENT by 10:35', () => {
  const d = { ...base, lastHeartbeatAt: at('2026-11-30T10:00:00Z'), working: true };
  assert.equal(classifyDevice(d, at('2026-11-30T10:20:00Z')), 'HEALTHY'); // grace
  assert.equal(classifyDevice(d, at('2026-11-30T10:30:00Z')), 'SILENT');
  assert.equal(classifyDevice(d, at('2026-11-30T10:35:00Z')), 'SILENT');
});

test('AC: sign-out at 17:30 is OFFLINE_EXPECTED all night', () => {
  const d = { ...base, lastHeartbeatAt: at('2026-11-30T17:30:00Z'), lastSession: { type: 'LOGOUT', at: at('2026-11-30T17:30:05Z') } };
  assert.equal(classifyDevice({ ...d, working: true }, at('2026-11-30T17:59:00Z')), 'OFFLINE_EXPECTED');
  assert.equal(classifyDevice({ ...d, working: false }, at('2026-12-01T02:00:00Z')), 'OFFLINE_EXPECTED');
});

test('clean shutdown, sleep or agent stop is never SILENT', () => {
  for (const type of ['SHUTDOWN', 'SLEEP', 'AGENT_STOP']) {
    const d = { ...base, lastHeartbeatAt: at('2026-11-30T11:00:00Z'), lastSession: { type, at: at('2026-11-30T11:00:00Z') }, working: true };
    assert.equal(classifyDevice(d, at('2026-11-30T13:00:00Z')), 'OFFLINE_EXPECTED', type);
  }
});

test('outside working hours a missing heartbeat is expected', () => {
  const d = { ...base, lastHeartbeatAt: at('2026-11-30T16:00:00Z'), working: false };
  assert.equal(classifyDevice(d, at('2026-11-30T19:00:00Z')), 'OFFLINE_EXPECTED');
});

test('AC: recovery returns to HEALTHY', () => {
  const d = { ...base, previous: 'SILENT', lastHeartbeatAt: at('2026-11-30T11:58:00Z'), working: true };
  assert.equal(classifyDevice(d, at('2026-11-30T12:00:00Z')), 'HEALTHY');
});

test('degraded, not monitored, disabled, retired, stale, never reported', () => {
  const recent = { ...base, lastHeartbeatAt: at('2026-11-30T11:58:00Z'), working: true };
  const now = at('2026-11-30T12:00:00Z');
  assert.equal(classifyDevice({ ...recent, reportedState: 'DEGRADED' }, now), 'DEGRADED');
  assert.equal(classifyDevice({ ...recent, reportedState: 'NOT_MONITORED' }, now), 'NOT_MONITORED');
  assert.equal(classifyDevice({ ...recent, status: 'DISABLED' }, now), 'DISABLED');
  assert.equal(classifyDevice({ ...recent, status: 'RETIRED' }, now), 'RETIRED');
  assert.equal(classifyDevice({ ...base, lastSeenAt: at('2026-11-20T10:00:00Z'), working: true }, now), 'STALE');
  const fresh = { ...base, previous: null, enrolledAt: at('2026-11-30T09:00:00Z'), working: true };
  assert.equal(classifyDevice(fresh, at('2026-11-30T10:00:00Z')), 'OFFLINE_EXPECTED');
  assert.equal(classifyDevice(fresh, at('2026-11-30T11:30:00Z')), 'NEVER_REPORTED');
});

test('old agents without heartbeat use the last upload as contact', () => {
  const d = { ...base, lastHeartbeatAt: null, lastSeenAt: at('2026-11-30T11:59:00Z'), working: true };
  assert.equal(classifyDevice(d, at('2026-11-30T12:00:00Z')), 'HEALTHY');
});

test('classification of 5,000 devices is fast', () => {
  const now = at('2026-11-30T12:00:00Z');
  const t = Date.now();
  for (let i = 0; i < 5000; i++) {
    classifyDevice({ ...base, lastHeartbeatAt: new Date(now - (i % 120) * 60_000), working: isWorkingTime(office, now) }, now);
  }
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
});
