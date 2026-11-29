import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateActivityEvents } from '../src/lib/activity-events.js';

const now = new Date('2026-11-30T12:00:00Z');
const ev = (i, extra = {}) => ({ clientEventId: `e${i}`, processName: 'CHROME.EXE', windowTitle: 'x', startTime: '2026-11-30T11:00:00Z', endTime: '2026-11-30T11:00:05Z', durationSec: 5, ...extra });

test('AC: 1 invalid event in 500 -> 499 stored, 1 rejected with a reason', () => {
  const list = Array.from({ length: 500 }, (_, i) => ev(i));
  list[123] = ev(123, { startTime: 'not a date' });
  const r = validateActivityEvents(list, { now });
  assert.equal(r.valid.length, 499);
  assert.deepEqual(r.rejected, [{ id: 'e123', index: 123, reason: 'startTime and endTime must be ISO date-times' }]);
});

test('each rule', () => {
  const reasons = validateActivityEvents([
    ev(1, { clientEventId: undefined }),
    ev(2, { endTime: '2026-11-30T10:00:00Z' }),
    ev(3, { startTime: '2026-11-28T10:00:00Z', endTime: '2026-11-30T11:00:00Z' }),
    ev(4, { startTime: '2026-11-30T12:10:00Z', endTime: '2026-11-30T12:11:00Z' }),
    ev(5, { startTime: '2026-01-01T00:00:00Z', endTime: '2026-01-01T00:00:05Z' }),
    ev(6, { durationSec: -3 }),
  ], { now }).rejected.map((r) => r.reason);
  assert.deepEqual(reasons, ['missing or invalid clientEventId', 'endTime is before startTime', 'duration over 24 hours', 'startTime is in the future', 'older than the retention period', 'durationSec out of range']);
});

test('long titles are cut to 1,024 characters, not rejected', () => {
  const r = validateActivityEvents([ev(1, { windowTitle: 'a'.repeat(5000) })], { now });
  assert.equal(r.valid[0].windowTitle.length, 1024);
});

test('over the batch limit: the first N are kept, the rest rejected for resend', () => {
  const r = validateActivityEvents(Array.from({ length: 12 }, (_, i) => ev(i)), { now, maxBatch: 10 });
  assert.equal(r.valid.length, 10);
  assert.equal(r.rejected.length, 2);
  assert.match(r.rejected[0].reason, /batch limit/);
});

test('clock skew is applied before checks', () => {
  const r = validateActivityEvents([ev(1, { startTime: '2026-11-30T13:00:00Z', endTime: '2026-11-30T13:00:05Z' })], { now, skewMs: -3600_000 });
  assert.equal(r.valid.length, 1);
  assert.equal(r.valid[0].startTime.toISOString(), '2026-11-30T12:00:00.000Z');
});

import { clockSkewMs } from '../src/lib/activity-events.js';

test('B6 AC: PC clock 3 hours fast -> events moved to the real time', () => {
  const realNow = Date.parse('2026-11-30T12:00:00Z');
  const pcNow = '2026-11-30T15:00:00Z'; // 3 h fast
  const skew = clockSkewMs(pcNow, realNow);
  assert.equal(skew, -3 * 3600_000);
  const r = validateActivityEvents([ev(1, { startTime: '2026-11-30T14:50:00Z', endTime: '2026-11-30T14:55:00Z' })], { now: new Date(realNow), skewMs: skew });
  assert.equal(r.valid[0].startTime.toISOString(), '2026-11-30T11:50:00.000Z');
});

test('B6: small differences (network delay) are not corrected; bad sentAt ignored', () => {
  const realNow = Date.parse('2026-11-30T12:00:00Z');
  assert.equal(clockSkewMs('2026-11-30T12:01:30Z', realNow), 0);
  assert.equal(clockSkewMs('nonsense', realNow), 0);
  assert.equal(clockSkewMs(undefined, realNow), 0);
});
