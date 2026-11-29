import { test } from 'node:test';
import assert from 'node:assert/strict';
import { presenceBoard } from '../src/lib/presence.js';

const now = Date.parse('2026-11-30T10:00:00Z');
const health = (sessionState, extra = {}) => ({ healthState: 'HEALTHY', healthStateSince: new Date(now - 3600_000), sessionState, sessionStateSince: new Date(now - 20 * 60_000), lastHeartbeatAt: new Date(now - 60_000), ...extra });
const classify = (proc) => ({ category: proc === 'EXCEL.EXE' ? 'PRODUCTIVE' : 'SOCIAL' });

test('C5 AC: 10 people working, grouped by department with status, category and time in state', () => {
  const employees = Array.from({ length: 10 }, (_, i) => ({
    id: `e${i}`, displayName: `Person ${i}`,
    group: i < 6 ? { id: 'g-sales', name: 'Sales' } : { id: 'g-ops', name: 'Ops' },
    primaryDevice: { health: health(i === 9 ? 'locked' : 'active') },
  }));
  const lastEvent = new Map(employees.map((e) => [e.id, { processName: 'EXCEL.EXE', windowTitle: 'Secret budget.xlsx', isIdle: false, endTime: new Date(now - 30_000) }]));
  const board = presenceBoard(employees, { lastEvent, classify, now });
  assert.deepEqual(board.map((g) => [g.name, g.people.length]), [['Ops', 4], ['Sales', 6]]);
  const ops = board[0];
  assert.equal(ops.people[0].status, 'Active');
  assert.equal(ops.people[0].category, 'Productive');
  assert.equal(ops.people.at(-1).status, 'Locked', 'locked sorts after active');
  assert.equal(ops.people.at(-1).category, null, 'no app shown while locked');
  assert.equal(ops.counts.active, 3);
  // Privacy: the window title is never part of the board.
  assert.ok(!JSON.stringify(board).includes('Secret budget'));
});

test('C5: a status change shows on the next refresh (event newer than heartbeat)', () => {
  const employees = [{ id: 'e1', displayName: 'Ann', group: null, primaryDevice: { health: health('active') } }];
  const lastSession = new Map([['e1', { type: 'LOCK', at: new Date(now - 30_000) }]]);
  const [g] = presenceBoard(employees, { lastSession, classify, now });
  assert.equal(g.name, 'No department');
  assert.equal(g.people[0].status, 'Locked');
});

test('C5: stale app use is not shown as current', () => {
  const employees = [{ id: 'e1', displayName: 'Ann', group: null, primaryDevice: { health: health('active') } }];
  const lastEvent = new Map([['e1', { processName: 'EXCEL.EXE', isIdle: false, endTime: new Date(now - 20 * 60_000) }]]);
  assert.equal(presenceBoard(employees, { lastEvent, classify, now })[0].people[0].category, null);
});
