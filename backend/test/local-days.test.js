import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitAtLocalMidnight, localDate, aggregateEmployeeDay, officeConfig, splitOfficeOvertime } from '../src/lib/monitoring-rollup.js';
import { dirtyKeys } from '../src/lib/rollup-queue.js';

test('AC: UK user 23:30-00:30 BST -> 30 minutes on each day', () => {
  const start = Date.parse('2026-07-06T22:30:00Z'); // 23:30 BST
  const pieces = splitAtLocalMidnight(start, start + 3600_000, 'Europe/London');
  assert.deepEqual(pieces.map((p) => [p.date, (p.endMs - p.startMs) / 60000]), [['2026-07-06', 30], ['2026-07-07', 30]]);
});

test('local date differs from UTC date near midnight', () => {
  assert.equal(localDate(Date.parse('2026-07-06T23:30:00Z'), 'Europe/London'), '2026-07-07');
  assert.equal(localDate(Date.parse('2026-11-30T03:00:00Z'), 'America/New_York'), '2026-11-29');
});

test('a segment inside one day is not split', () => {
  const s = Date.parse('2026-11-30T10:00:00Z');
  assert.equal(splitAtLocalMidnight(s, s + 7200_000, 'Europe/London').length, 1);
});

test('AC: office ends 18:00, segment 17:50-18:20 -> 10 min office, 20 min overtime', () => {
  const cfg = officeConfig({ officeStart: '08:00', officeEnd: '18:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' });
  const r = splitOfficeOvertime(new Date('2026-11-30T17:50:00Z'), 30 * 60, cfg); // Monday, GMT
  assert.deepEqual(r, { officeSec: 600, overtimeSec: 1200 });
  const agg = aggregateEmployeeDay([{ processName: 'X.EXE', windowTitle: null, isIdle: false, startMs: Date.parse('2026-11-30T17:50:00Z'), endMs: Date.parse('2026-11-30T18:20:00Z') }], cfg, { appMap: new Map(), rules: [] });
  assert.equal(agg.activeSec, 600);
  assert.equal(agg.overtimeSec, 1200);
});

test('dirty keys use the local day, and both days for a midnight-crossing row', () => {
  const keys = dirtyKeys([{ employeeId: 'e1', startTime: new Date('2026-07-06T22:30:00Z'), endTime: new Date('2026-07-06T23:30:00Z') }], 'Europe/London');
  assert.deepEqual(keys.map((k) => k.summaryDate.toISOString().slice(0, 10)), ['2026-07-06', '2026-07-07']);
});
