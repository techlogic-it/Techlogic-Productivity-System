import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveStatus } from '../src/lib/live-status.js';
import { attendanceRows, attendanceCsv } from '../src/lib/attendance-report.js';

const now = new Date('2026-11-30T10:00:00Z');
const healthy = { healthState: 'HEALTHY', healthStateSince: new Date('2026-11-30T08:00:00Z'), sessionState: 'active', sessionStateSince: new Date('2026-11-30T08:50:00Z'), lastHeartbeatAt: new Date('2026-11-30T09:58:00Z') };

test('C4 AC: a lock shows Locked as soon as the event or heartbeat arrives', () => {
  // Session event newer than the last heartbeat wins.
  const s = liveStatus(healthy, { type: 'LOCK', at: new Date('2026-11-30T09:59:00Z') });
  assert.equal(s.status, 'Locked');
  assert.equal(s.since.toISOString(), '2026-11-30T09:59:00.000Z');
  // Heartbeat reporting locked (agent without C1) also works.
  assert.equal(liveStatus({ ...healthy, sessionState: 'locked' }, null).status, 'Locked');
});

test('C4: live status for every state', () => {
  assert.equal(liveStatus(healthy, { type: 'LOGIN', at: new Date('2026-11-30T08:50:00Z') }).status, 'Active');
  assert.equal(liveStatus({ ...healthy, sessionState: 'idle' }).status, 'Idle');
  assert.equal(liveStatus({ ...healthy, healthState: 'SILENT' }).status, 'Not reporting');
  assert.equal(liveStatus({ ...healthy, healthState: 'OFFLINE_EXPECTED' }, { type: 'LOGOUT', at: new Date('2026-11-30T09:59:00Z') }).status, 'Signed out');
  assert.equal(liveStatus({ ...healthy, healthState: 'OFFLINE_EXPECTED' }, { type: 'SHUTDOWN', at: new Date('2026-11-30T09:59:00Z') }).status, 'Offline');
  assert.equal(liveStatus(null).status, 'Not reporting');
  assert.ok(now);
});

test('C4 AC: attendance lists every monitored person and the CSV matches the screen', () => {
  const employees = [
    { id: 'e1', displayName: 'Ann', group: { name: 'Sales' } },
    { id: 'e2', displayName: 'Bob', group: null },
  ];
  const summaries = [{ employeeId: 'e1', summaryDate: new Date('2026-11-30T00:00:00Z'), firstSignInAt: new Date('2026-11-30T08:52:00Z'), lastSignOutAt: new Date('2026-11-30T17:31:00Z'), lockedSec: 3600, activeSec: 25000, idleSec: 1000 }];
  const rows = attendanceRows(employees, summaries);
  assert.deepEqual(rows.map((r) => [r.name, r.firstSignIn, r.lastSignOut, r.timeAway, r.daysPresent]), [['Ann', '08:52', '17:31', '1h 00m', 1], ['Bob', '', '', '', 0]]);
  const csv = attendanceCsv(rows).split('\n');
  assert.equal(csv.length, 3);
  assert.equal(csv[1], '"Ann","Sales","08:52","17:31","1h 00m","1",""');
  assert.equal(csv[2], '"Bob","","","","","0",""');
});

test('C4: several days average the local times (BST shown as local)', () => {
  const summaries = [
    { employeeId: 'e1', firstSignInAt: new Date('2026-07-01T08:00:00+01:00'), lastSignOutAt: new Date('2026-07-01T17:00:00+01:00'), lockedSec: 0 },
    { employeeId: 'e1', firstSignInAt: new Date('2026-07-02T09:00:00+01:00'), lastSignOutAt: new Date('2026-07-02T18:00:00+01:00'), lockedSec: 600, signInEstimated: true },
  ];
  const [r] = attendanceRows([{ id: 'e1', displayName: 'Ann' }], summaries, () => 'Europe/London');
  assert.equal(r.firstSignIn, '08:30');
  assert.equal(r.lastSignOut, '17:30');
  assert.equal(r.daysPresent, 2);
  assert.equal(r.estimated, true);
});
