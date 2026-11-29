import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workingDaysBetween, missingDays, isOutdated, dayRanges, csvEscape } from '../src/lib/gap-report.js';

test('working days skip weekends by default', () => {
  // Mon 23 Nov 2026 to Sun 29 Nov 2026
  const days = workingDaysBetween(new Date('2026-11-23T10:00:00Z'), new Date('2026-11-29T23:00:00Z'));
  assert.deepEqual(days, ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27']);
});

test('working days follow the company calendar', () => {
  const days = workingDaysBetween(new Date('2026-11-23T00:00:00Z'), new Date('2026-11-29T00:00:00Z'), '1,2,3,4,5,6');
  assert.equal(days.length, 6);
  assert.equal(days[5], '2026-11-28');
});

test('missing days are working days without data', () => {
  const wd = ['2026-11-23', '2026-11-24', '2026-11-25'];
  assert.deepEqual(missingDays(wd, new Set(['2026-11-24'])), ['2026-11-23', '2026-11-25']);
});

test('outdated agent detection', () => {
  assert.equal(isOutdated('win-0.8.1'), true);
  assert.equal(isOutdated('win-0.8.2'), false);
  assert.equal(isOutdated('win-0.9.0'), false);
  assert.equal(isOutdated('win-1.0.0'), false);
  assert.equal(isOutdated(null), true);
  assert.equal(isOutdated('garbage'), true);
});

test('day ranges merge across weekends', () => {
  // Thu 26, Fri 27, Mon 30 Nov are one run; Wed 2 Dec is separate.
  assert.equal(dayRanges(['2026-11-26', '2026-11-27', '2026-11-30', '2026-12-02']), '26 Nov to 30 Nov, 2 Dec');
  assert.equal(dayRanges(['2026-11-26']), '26 Nov');
});

test('csv escaping', () => {
  assert.equal(csvEscape('a,b'), '"a,b"');
  assert.equal(csvEscape('say "hi"'), '"say ""hi"""');
  assert.equal(csvEscape(null), '');
});
