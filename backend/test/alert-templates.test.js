import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALERT_TYPES, renderAlert, renderSummary, fmtTime } from '../src/lib/alert-templates.js';
import { ERROR_MESSAGES, errorMessage, stateMessage } from '../src/lib/health-messages.js';
import { HEALTH_STATES } from '../src/lib/liveness.js';

const ctx = {
  company: { name: 'Acme Ltd' }, timezone: 'Europe/London', portalUrl: 'https://portal.example.com',
  person: { name: 'Jane Smith' }, device: { id: 'dev-1', name: 'LAPTOP-0142' },
  lastSeenAt: new Date('2026-11-30T10:00:00Z'), enrolledAt: new Date('2026-11-30T08:00:00Z'),
  lastErrorType: 'PROXY_AUTH_REQUIRED', used: 18, limit: 20, reason: 'SEAT_LIMIT', count: 3, reporting: 5, expected: 10,
  details: { clockSkewSec: 900, error: 'AccessDenied', originalType: 'AGENT_SILENT' },
};

test('every alert type renders subject, text and html', () => {
  for (const type of ALERT_TYPES) {
    const m = renderAlert(type, ctx);
    assert.ok(m.subject.length > 5, type);
    assert.ok(m.text.includes('Techlogic support'), type);
    assert.ok(m.html.startsWith('<!doctype html>'), type);
    assert.ok(!/<img/i.test(m.html), `${type} must not contain images or tracking pixels`);
  }
});

test('subject names company, person and PC', () => {
  assert.equal(renderAlert('AGENT_SILENT', ctx).subject, 'Agent not reporting: Jane Smith, LAPTOP-0142 (Acme Ltd)');
});

test('times use the company timezone', () => {
  assert.match(fmtTime(new Date('2026-07-06T09:00:00Z'), 'Europe/London'), /10:00 BST/);
  assert.match(fmtTime(new Date('2026-11-30T10:00:00Z'), 'America/New_York'), /05:00/);
  assert.match(renderAlert('AGENT_SILENT', ctx).text, /Last contact: Mon 30 Nov, 10:00 GMT/);
});

test('silent alert has numbered steps, a cause and a device link', () => {
  const m = renderAlert('AGENT_SILENT', ctx);
  assert.match(m.text, /Likely cause:/);
  assert.match(m.text, /1\. Check the PC/);
  assert.match(m.text, /https:\/\/portal\.example\.com\/portal\/devices\?device=dev-1/);
});

test('names are escaped in html', () => {
  const m = renderAlert('AGENT_SILENT', { ...ctx, person: { name: '<script>x</script>' } });
  assert.ok(!m.html.includes('<script>'));
  assert.ok(m.html.includes('&lt;script&gt;'));
});

test('summary lists every alert', () => {
  const alerts = Array.from({ length: 30 }, (_, i) => ({ type: 'AGENT_SILENT', person: `P${i}`, device: `PC-${i}` }));
  const m = renderSummary(ctx, alerts);
  assert.equal(m.subject, '30 new alerts for Acme Ltd');
  assert.equal((m.text.match(/^- /gm) || []).length, 30);
});

test('every health state and known error code has plain-English text', () => {
  for (const s of HEALTH_STATES) assert.ok(stateMessage(s).text.length > 5, s);
  for (const code of Object.keys(ERROR_MESSAGES)) {
    const m = errorMessage(code);
    assert.ok(m.text && m.action, code);
  }
  assert.match(errorMessage('SOMETHING_NEW').action, /Techlogic support/);
  assert.equal(errorMessage(null), null);
});
