import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machineIdFor } from '../src/lib/device-identity.js';

const hash = 'a'.repeat(64);

test('same PC in the same company -> same id', () => {
  assert.equal(machineIdFor('org1', hash), machineIdFor('org1', hash.toUpperCase()));
});

test('same PC in two companies -> unrelated ids (no cross-customer correlation)', () => {
  assert.notEqual(machineIdFor('org1', hash), machineIdFor('org2', hash));
  assert.ok(!machineIdFor('org1', hash).includes(hash));
});

test('missing or malformed hash -> no machine id (falls back to a new device)', () => {
  assert.equal(machineIdFor('org1', undefined), null);
  assert.equal(machineIdFor('org1', 'not-a-hash'), null);
  assert.equal(machineIdFor(null, hash), null);
});
