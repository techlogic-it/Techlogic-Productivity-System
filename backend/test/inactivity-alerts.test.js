import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awayTooLong } from '../src/lib/inactivity-alerts.js';
import { DEFAULT_RULES, mergeRule } from '../src/lib/alerts.js';
import { ALERT_TYPES } from '../src/lib/alert-templates.js';

const now = new Date('2026-12-01T12:00:00Z');
const MIN = 60_000;

test('PT-112: away or locked longer than the limit triggers; active or shorter does not', () => {
  assert.equal(awayTooLong({ key: 'idle', since: new Date(now - 91 * MIN) }, now, 90), true);
  assert.equal(awayTooLong({ key: 'locked', since: new Date(now - 120 * MIN) }, now, 90), true);
  assert.equal(awayTooLong({ key: 'locked', since: new Date(now - 30 * MIN) }, now, 90), false);
  assert.equal(awayTooLong({ key: 'active', since: new Date(now - 300 * MIN) }, now, 90), false);
  assert.equal(awayTooLong({ key: 'off', since: new Date(now - 300 * MIN) }, now, 90), false, 'PC off is the silent-PC alert, not this one');
  assert.equal(awayTooLong({ key: 'idle', since: null }, now, 90), false);
});

test('PT-112: the rule is off by default, 90 minutes, with an email template', () => {
  const r = mergeRule('INACTIVE_TOO_LONG', null);
  assert.equal(r.enabled, false);
  assert.equal(r.thresholdMinutes, 90);
  assert.equal(mergeRule('INACTIVE_TOO_LONG', { enabled: true, threshold: { thresholdMinutes: 60 } }).thresholdMinutes, 60);
  assert.ok(DEFAULT_RULES.INACTIVE_TOO_LONG);
  assert.ok(ALERT_TYPES.includes('INACTIVE_TOO_LONG'));
});
