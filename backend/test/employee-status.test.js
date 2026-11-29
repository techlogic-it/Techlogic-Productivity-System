import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEACTIVATION, deactivationData, REACTIVATION_DATA, inactiveUploadDecision, classifyLegacyDeactivation,
} from '../src/lib/employee-status.js';

test('uninstalled person is reactivated on upload when a seat is free', () => {
  const d = inactiveUploadDecision({ deactivatedReason: 'UNINSTALLED' }, { seatLimit: 20, activeCount: 19 });
  assert.deepEqual(d, { action: 'reactivate' });
});

test('uninstalled person is reactivated when the company has no seat limit', () => {
  assert.equal(inactiveUploadDecision({ deactivatedReason: 'UNINSTALLED' }, { seatLimit: null, activeCount: 500 }).action, 'reactivate');
});

test('uninstalled person stays out at the seat limit', () => {
  const d = inactiveUploadDecision({ deactivatedReason: 'UNINSTALLED' }, { seatLimit: 20, activeCount: 20 });
  assert.deepEqual(d, { action: 'reject', reason: 'SEAT_LIMIT' });
});

test('admin-removed person is never reactivated by an upload', () => {
  const d = inactiveUploadDecision({ deactivatedReason: 'REMOVED_BY_ADMIN' }, { seatLimit: null, activeCount: 0 });
  assert.deepEqual(d, { action: 'reject', reason: 'REMOVED_BY_ADMIN' });
});

test('legacy record with no reason is treated as admin-removed', () => {
  const d = inactiveUploadDecision({ deactivatedReason: null }, null);
  assert.deepEqual(d, { action: 'reject', reason: 'REMOVED_BY_ADMIN' });
});

test('deactivation and reactivation data', () => {
  const now = new Date('2026-11-29T12:00:00Z');
  assert.deepEqual(deactivationData(DEACTIVATION.UNINSTALLED, now), { isActive: false, deactivatedReason: 'UNINSTALLED', deactivatedAt: now });
  assert.deepEqual({ ...REACTIVATION_DATA }, { isActive: true, deactivatedReason: null, deactivatedAt: null });
});

test('data fix: admin action near deactivation means removed by admin', () => {
  assert.deepEqual(
    classifyLegacyDeactivation({ adminActionNearDeactivation: true, primaryDeviceDisabled: true, newerDevice: true }),
    { reason: 'REMOVED_BY_ADMIN', reactivate: false },
  );
});

test('data fix: retired device with a newer active device is reactivated', () => {
  assert.deepEqual(
    classifyLegacyDeactivation({ adminActionNearDeactivation: false, primaryDeviceDisabled: true, newerDevice: true }),
    { reason: 'UNINSTALLED', reactivate: true },
  );
});

test('data fix: retired device without reinstall is marked uninstalled, not reactivated', () => {
  assert.deepEqual(
    classifyLegacyDeactivation({ adminActionNearDeactivation: false, primaryDeviceDisabled: true, newerDevice: false }),
    { reason: 'UNINSTALLED', reactivate: false },
  );
});

test('data fix: device still active means it was not an uninstall', () => {
  assert.equal(classifyLegacyDeactivation({ adminActionNearDeactivation: false, primaryDeviceDisabled: false, newerDevice: true }).reason, 'REMOVED_BY_ADMIN');
});
