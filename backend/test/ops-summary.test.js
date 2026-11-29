import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueDate, sortRows, renderOpsSummary } from '../src/lib/ops-summary.js';

test('E9: due at 08:30 UK on working days only (BST and GMT)', () => {
  assert.equal(dueDate(new Date('2026-12-01T08:29:00Z')), null); // Tue 08:29 GMT
  assert.equal(dueDate(new Date('2026-12-01T08:30:00Z')), '2026-12-01');
  assert.equal(dueDate(new Date('2026-07-01T07:30:00Z')), '2026-07-01'); // 08:30 BST
  assert.equal(dueDate(new Date('2026-07-01T07:29:00Z')), null);
  assert.equal(dueDate(new Date('2026-12-05T10:00:00Z')), null); // Saturday
  assert.equal(dueDate(new Date('2026-12-25T10:00:00Z')), null); // Christmas Day
  assert.equal(dueDate(new Date('2026-12-28T10:00:00Z')), null); // Boxing Day substitute
});

test('E9 AC: worst first, and coverage now is the dashboard figure', () => {
  const rows = sortRows([
    { name: 'Good', coverageNow: 100, coverageYesterday: 98, silent24h: 0, openAlerts: 0 },
    { name: 'Bad', coverageNow: 80, coverageYesterday: 90, silent24h: 2, openAlerts: 4, low: true },
    { name: 'Empty', coverageNow: null, coverageYesterday: null, silent24h: 0, openAlerts: 0 },
    { name: 'Mid', coverageNow: 95, coverageYesterday: 70, silent24h: 0, openAlerts: 1 },
  ]);
  assert.deepEqual(rows.map((r) => r.name), ['Bad', 'Mid', 'Good', 'Empty']);
  const mail = renderOpsSummary(rows.map((r) => ({ outdated: 0, seatsUsed: 5, seatLimit: 10, ...r })), '2026-12-01', 'https://portal.example.test');
  assert.match(mail.subject, /1 company needs attention/);
  assert.match(mail.text, /Bad \| 80% \| 90% \| 4 \| 2 \| 0 \| 5\/10/);
  assert.match(mail.html, /background:#fef2f2/);
  assert.match(mail.text, /https:\/\/portal\.example\.test\/portal/);
});
