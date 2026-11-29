import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSessionEvents, SESSION_EVENT_TYPES } from '../src/lib/session-events.js';

const now = new Date('2026-11-29T12:00:00Z');
const ev = (type, extra = {}) => ({ clientEventId: `id-${type}`, type, occurredAt: '2026-11-29T11:00:00Z', ...extra });

test('all agent types are accepted', () => {
  const { valid, rejected } = validateSessionEvents(SESSION_EVENT_TYPES.map((t) => ev(t)), { now });
  assert.equal(valid.length, 11);
  assert.equal(rejected.length, 0);
  assert.ok(valid[0].occurredAt instanceof Date);
});

test('one unknown type is rejected, the rest are kept', () => {
  const { valid, rejected } = validateSessionEvents([ev('LOGIN'), ev('DANCE'), ev('LOGOUT')], { now });
  assert.deepEqual(valid.map((v) => v.type), ['LOGIN', 'LOGOUT']);
  assert.deepEqual(rejected, [{ index: 1, clientEventId: 'id-DANCE', reason: 'unknown type "DANCE"' }]);
});

test('bad ids and times are rejected', () => {
  const { valid, rejected } = validateSessionEvents([
    { type: 'LOGIN', occurredAt: '2026-11-29T11:00:00Z' },
    ev('LOCK', { occurredAt: 'yesterday-ish' }),
    ev('UNLOCK', { occurredAt: '2026-12-05T00:00:00Z' }),
    ev('SLEEP', { occurredAt: '2026-01-01T00:00:00Z' }),
    ev('WAKE', { clientEventId: 'x'.repeat(101) }),
  ], { now });
  assert.equal(valid.length, 0);
  assert.deepEqual(rejected.map((r) => r.reason), [
    'missing or invalid clientEventId',
    'missing or invalid occurredAt',
    'occurredAt is in the future',
    'occurredAt is older than the retention period',
    'missing or invalid clientEventId',
  ]);
});

test('non-array input is safe', () => {
  assert.deepEqual(validateSessionEvents(undefined, { now }), { valid: [], rejected: [] });
});
