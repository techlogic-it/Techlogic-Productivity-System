import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gapPeriods, subtractCovered, officeGapSecondsByDate, coveragePct, localMidnightUtc } from '../src/lib/data-gaps.js';
import { officeConfig } from '../src/lib/monitoring-rollup.js';

const T = (s) => Date.parse(s);
const cfg = officeConfig({ officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' });

test('G12 AC: SILENT from 13:00 to 15:00 is one "agent not reporting" period', () => {
  // The monitor declares SILENT after 30 min without contact (13:30), and HEALTHY on return.
  const events = [
    { at: '2026-11-30T08:55:00Z', state: 'HEALTHY' },
    { at: '2026-11-30T13:30:00Z', state: 'SILENT' },
    { at: '2026-11-30T15:00:00Z', state: 'HEALTHY' },
  ];
  const day = [T('2026-11-30T00:00:00Z'), T('2026-12-01T00:00:00Z')];
  const gaps = gapPeriods(events, ...day, { nowMs: T('2026-12-02T00:00:00Z') });
  assert.equal(gaps.length, 1);
  assert.equal(new Date(gaps[0].startMs).toISOString(), '2026-11-30T13:00:00.000Z');
  assert.equal(new Date(gaps[0].endMs).toISOString(), '2026-11-30T15:00:00.000Z');
  assert.equal(officeGapSecondsByDate(gaps, cfg).get('2026-11-30'), 7200);
  // Productivity % is productive / tracked, and the gap has no tracked time,
  // so 4 h productive of 6 h tracked stays 67% whatever the gap; coverage shows it.
  assert.equal(coveragePct(6 * 3600, 7200), 75);
});

test('G12: activity uploaded later for part of the gap removes that part', () => {
  const gaps = [{ startMs: T('2026-11-30T13:00:00Z'), endMs: T('2026-11-30T15:00:00Z'), state: 'SILENT' }];
  const left = subtractCovered(gaps, [{ startMs: T('2026-11-30T13:30:00Z'), endMs: T('2026-11-30T14:00:00Z') }]);
  assert.deepEqual(left.map((g) => [new Date(g.startMs).toISOString().slice(11, 16), new Date(g.endMs).toISOString().slice(11, 16)]), [['13:00', '13:30'], ['14:00', '15:00']]);
});

test('G12: state before the window and consecutive gap states', () => {
  const events = [
    { at: '2026-11-29T20:00:00Z', state: 'NEVER_REPORTED' }, // carried into the day
    { at: '2026-11-30T09:00:00Z', state: 'NOT_MONITORED' },
    { at: '2026-11-30T10:00:00Z', state: 'HEALTHY' },
    { at: '2026-11-30T17:00:00Z', state: 'OFFLINE_EXPECTED' },
  ];
  const gaps = gapPeriods(events, T('2026-11-30T00:00:00Z'), T('2026-12-01T00:00:00Z'), { nowMs: T('2026-12-02T00:00:00Z') });
  assert.equal(gaps.length, 1);
  assert.equal(new Date(gaps[0].startMs).toISOString(), '2026-11-30T00:00:00.000Z');
  assert.equal(new Date(gaps[0].endMs).toISOString(), '2026-11-30T10:00:00.000Z');
  assert.equal(officeGapSecondsByDate(gaps, cfg).get('2026-11-30'), 2 * 3600); // 08:00-10:00 in office hours
});

test('G12: an open gap stops at now, and OFFLINE_EXPECTED is not a gap', () => {
  const gaps = gapPeriods([{ at: '2026-11-30T14:30:00Z', state: 'SILENT' }], T('2026-11-30T00:00:00Z'), T('2026-12-01T00:00:00Z'), { nowMs: T('2026-11-30T16:00:00Z') });
  assert.equal(new Date(gaps[0].endMs).toISOString(), '2026-11-30T16:00:00.000Z');
  assert.deepEqual(gapPeriods([{ at: '2026-11-30T17:00:00Z', state: 'OFFLINE_EXPECTED' }], 0, Infinity), []);
});

test('G12: coverage is null when there is nothing to measure', () => {
  assert.equal(coveragePct(0, 0), null);
  assert.equal(coveragePct(3600, 0), 100);
});

test('local midnight in London summer time', () => {
  assert.equal(new Date(localMidnightUtc('2026-07-01', 'Europe/London')).toISOString(), '2026-06-30T23:00:00.000Z');
  assert.equal(new Date(localMidnightUtc('2026-12-01', 'Europe/London')).toISOString(), '2026-12-01T00:00:00.000Z');
});

import { localDayWindow } from '../src/lib/data-gaps.js';
test('PT-103: a screenshot day is the company\'s local day, not the UTC day', () => {
  const summer = localDayWindow('2026-07-01', 'Europe/London');
  assert.equal(summer.start.toISOString(), '2026-06-30T23:00:00.000Z');
  assert.equal(summer.end.toISOString(), '2026-07-01T23:00:00.000Z');
  const winter = localDayWindow('2026-12-01', 'Europe/London');
  assert.equal(winter.start.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(winter.end.toISOString(), '2026-12-02T00:00:00.000Z');
});
