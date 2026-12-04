import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveOutsideHours, isOfficeTime, clipToOffice, filterUpload, agentOfficeHours, inScreenshotWindow } from '../src/lib/outside-hours.js';
import { officeConfig } from '../src/lib/monitoring-rollup.js';

// 09:00-17:00 Mon-Fri, London. 1 Dec 2026 is a Tuesday (GMT, UTC+0).
const cfg = officeConfig({ officeStart: '09:00', officeEnd: '17:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' });
const at = (iso) => Date.parse(iso);

test('OH1: a person\'s choice beats the company, default is overtime', () => {
  assert.equal(effectiveOutsideHours(null, null), 'OVERTIME');
  assert.equal(effectiveOutsideHours({ outsideHours: 'IGNORE' }, { outsideHours: null }), 'IGNORE');
  assert.equal(effectiveOutsideHours({ outsideHours: 'IGNORE' }, { outsideHours: 'OVERTIME' }), 'OVERTIME');
  assert.equal(effectiveOutsideHours({ outsideHours: 'OVERTIME' }, { outsideHours: 'IGNORE' }), 'IGNORE');
  assert.equal(effectiveOutsideHours({ outsideHours: 'junk' }, {}), 'OVERTIME');
});

test('OH1: office time follows days, hours and time zone', () => {
  assert.equal(isOfficeTime(at('2026-12-01T09:00:00Z'), cfg), true);
  assert.equal(isOfficeTime(at('2026-12-01T08:59:59Z'), cfg), false);
  assert.equal(isOfficeTime(at('2026-12-01T17:00:00Z'), cfg), false, 'end is exclusive');
  assert.equal(isOfficeTime(at('2026-12-05T12:00:00Z'), cfg), false, 'Saturday');
  // Summer: 08:30 UTC is 09:30 in London (BST).
  assert.equal(isOfficeTime(at('2026-07-01T08:30:00Z'), cfg), true);
});

test('OH1: intervals are clipped to office hours, across midnight and weekends', () => {
  assert.deepEqual(clipToOffice(at('2026-12-01T08:50:00Z'), at('2026-12-01T09:10:00Z'), cfg),
    [{ startMs: at('2026-12-01T09:00:00Z'), endMs: at('2026-12-01T09:10:00Z') }]);
  assert.deepEqual(clipToOffice(at('2026-12-01T18:00:00Z'), at('2026-12-01T19:00:00Z'), cfg), []);
  assert.deepEqual(clipToOffice(at('2026-12-05T10:00:00Z'), at('2026-12-05T11:00:00Z'), cfg), [], 'Saturday');
  // 16:00 Tue to 10:00 Wed: two pieces.
  assert.deepEqual(clipToOffice(at('2026-12-01T16:00:00Z'), at('2026-12-02T10:00:00Z'), cfg), [
    { startMs: at('2026-12-01T16:00:00Z'), endMs: at('2026-12-01T17:00:00Z') },
    { startMs: at('2026-12-02T09:00:00Z'), endMs: at('2026-12-02T10:00:00Z') },
  ]);
});

test('OH1 AC: with IGNORE nothing outside office hours is stored; OVERTIME keeps everything', () => {
  const ev = (id, s, e) => ({ clientEventId: id, processName: 'EXCEL.EXE', startTime: new Date(s), endTime: new Date(e), durationSec: (at(e) - at(s)) / 1000, isIdle: false });
  const upload = {
    activity: [
      ev('a', '2026-12-01T10:00:00Z', '2026-12-01T10:01:00Z'), // inside
      ev('b', '2026-12-01T20:00:00Z', '2026-12-01T20:05:00Z'), // evening
      ev('c', '2026-12-01T16:59:00Z', '2026-12-01T17:02:00Z'), // straddles the end
      ev('d', '2026-12-01T16:00:00Z', '2026-12-02T10:00:00Z'), // two days
    ],
    session: [{ type: 'LOCK', occurredAt: new Date('2026-12-01T12:00:00Z') }, { type: 'LOGIN', occurredAt: new Date('2026-12-01T21:00:00Z') }],
  };
  assert.equal(filterUpload(upload, 'OVERTIME', cfg).activity.length, 4);
  const r = filterUpload(upload, 'IGNORE', cfg);
  assert.deepEqual(r.activity.map((e) => e.clientEventId), ['a', 'c', 'd', 'd:2']);
  assert.equal(r.activity[1].durationSec, 60, 'clipped to 17:00');
  assert.deepEqual(r.session.map((s) => s.type), ['LOCK']);
  assert.equal(r.dropped, 2);
});

test('OH1: office hours are sent to the agent as HH:mm, ISO weekdays and IANA zone', () => {
  assert.deepEqual(agentOfficeHours(cfg), { officeStart: '09:00', officeEnd: '17:00', workingDays: [1, 2, 3, 4, 5], timezone: 'Europe/London' });
});

test('PT-104: screenshots only inside the company window on working days; no window = always', () => {
  const w = { screenshotStart: '08:00', screenshotEnd: '20:00' };
  assert.equal(inScreenshotWindow(at('2026-12-01T19:30:00Z'), w, cfg), true, '19:30 Tue, after office hours but inside the window');
  assert.equal(inScreenshotWindow(at('2026-12-01T20:00:00Z'), w, cfg), false);
  assert.equal(inScreenshotWindow(at('2026-12-02T02:00:00Z'), w, cfg), false, 'overnight');
  assert.equal(inScreenshotWindow(at('2026-12-05T12:00:00Z'), w, cfg), false, 'Saturday');
  assert.equal(inScreenshotWindow(at('2026-12-02T02:00:00Z'), {}, cfg), true);
  assert.equal(inScreenshotWindow(at('2026-12-02T02:00:00Z'), { screenshotStart: '20:00', screenshotEnd: '08:00' }, cfg), true, 'invalid window ignored');
});
