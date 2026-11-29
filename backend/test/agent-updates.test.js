import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, rolloutBucket, chooseOffer, rolloutBlocked, shouldPause } from '../src/lib/agent-updates.js';

const rel = (version, extra = {}) => ({ version, url: `https://x/${version}.exe`, sha256: 'ab', channel: 'stable', rolloutPercent: 100, status: 'ACTIVE', ...extra });

test('versions compare numerically and ignore the win- prefix', () => {
  assert.equal(compareVersions('win-0.10.0', '0.9.3'), 1);
  assert.equal(compareVersions('0.9.0', 'win-0.9.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
});

test('the newest active release in the device ring is offered', () => {
  const releases = [rel('0.9.1'), rel('0.9.2'), rel('0.9.3', { status: 'PAUSED' })];
  assert.deepEqual(chooseOffer({ device: { id: 'd1' }, agentVersion: 'win-0.9.0', releases }), { version: '0.9.2', url: 'https://x/0.9.2.exe', sha256: 'ab', reason: 'update' });
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: 'win-0.9.2', releases }), null);
});

test('rings: canary and internal releases only reach those devices', () => {
  const canary = [rel('1.0.0', { channel: 'canary' })];
  const internal = [rel('1.0.0', { channel: 'internal' })];
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: '0.9.0', releases: canary }), null);
  assert.equal(chooseOffer({ device: { id: 'd1', updateRing: 'internal' }, agentVersion: '0.9.0', releases: canary }), null);
  assert.ok(chooseOffer({ device: { id: 'd1', updateRing: 'canary' }, agentVersion: '0.9.0', releases: canary }));
  assert.ok(chooseOffer({ device: { id: 'd1', updateRing: 'internal' }, agentVersion: '0.9.0', releases: internal }));
  assert.ok(chooseOffer({ device: { id: 'd1', updateRing: 'canary' }, agentVersion: '0.9.0', releases: internal }));
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: '0.9.0', releases: internal }), null);
});

test('rollout percentage: about the right share, and raising it only adds devices', () => {
  const ids = Array.from({ length: 2000 }, (_, i) => `dev-${i}`);
  const at = (p) => new Set(ids.filter((id) => chooseOffer({ device: { id }, agentVersion: '0.9.0', releases: [rel('1.0.0', { rolloutPercent: p })] })));
  const ten = at(10), fifty = at(50);
  assert.ok(ten.size > 140 && ten.size < 260, `10% gave ${ten.size}`);
  assert.ok(fifty.size > 900 && fifty.size < 1100, `50% gave ${fifty.size}`);
  for (const id of ten) assert.ok(fifty.has(id));
  assert.equal(at(0).size, 0);
  assert.equal(rolloutBucket('a', '1.0.0'), rolloutBucket('a', '1.0.0'));
});

test('minimum version and rolled-back releases', () => {
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: '0.8.0', releases: [rel('1.0.0', { minVersion: '0.9.0' })] }), null);
  const releases = [rel('0.9.1'), rel('0.9.2', { status: 'ROLLED_BACK' })];
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: '0.9.2', releases }).version, '0.9.1');
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: '0.9.2', releases }).reason, 'rollback');
  assert.equal(chooseOffer({ device: { id: 'd1' }, agentVersion: '0.9.1', releases }), null); // never offered the bad one
});

test('F9 gate and auto-pause thresholds', () => {
  assert.equal(rolloutBlocked({}, 10), null);
  assert.match(rolloutBlocked({}, 50), /test pass/);
  assert.equal(rolloutBlocked({ testPassCompletedAt: new Date() }, 100), null);
  assert.equal(shouldPause(rel('1.0.0', { channel: 'canary' }), 1), true);
  assert.equal(shouldPause(rel('1.0.0'), 1, {}), false);
  assert.equal(shouldPause(rel('1.0.0'), 2, {}), true);
  assert.equal(shouldPause(rel('1.0.0', { status: 'PAUSED' }), 5, {}), false);
});

test('new releases are validated and start on canary at 0%', async () => {
  const { validateNewRelease } = await import('../src/routes/releases.js');
  const ok = validateNewRelease({ version: 'win-1.2.3', url: 'https://cdn.example/agent.exe', sha256: 'A'.repeat(64) });
  assert.deepEqual([ok.data.version, ok.data.channel, ok.data.rolloutPercent, ok.data.sha256], ['1.2.3', 'canary', 0, 'a'.repeat(64)]);
  assert.match(validateNewRelease({ version: 'x', url: 'https://a', sha256: 'a'.repeat(64) }).error, /version/);
  assert.match(validateNewRelease({ version: '1.0.0', url: 'http://evil', sha256: 'a'.repeat(64) }).error, /https/);
  assert.match(validateNewRelease({ version: '1.0.0', url: 'https://a', sha256: 'abc' }).error, /sha256/);
});
