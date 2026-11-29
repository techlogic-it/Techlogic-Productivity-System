import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// H7 AC: enrolling without a company key is impossible, even with the old
// global secret configured and supplied. Real HTTP calls against the router.
process.env.MONITORING_ENROLLMENT_SECRET = 'old-global-secret';
const { default: monitoringRouter } = await import('../src/routes/monitoring.js');

async function withServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/monitoring', monitoringRouter);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}
const post = (base, body) => fetch(`${base}/api/monitoring/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('H7 AC: enrol with the old global secret and no key is refused', async () => {
  await withServer(async (base) => {
    const r = await post(base, { deviceName: 'LAPTOP-1', enrollmentSecret: 'old-global-secret' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).code, 'key_required');
  });
});

test('H7: enrol with nothing, or with an Entra device id only, is refused', async () => {
  await withServer(async (base) => {
    assert.equal((await post(base, { deviceName: 'LAPTOP-2' })).status, 401);
    assert.equal((await post(base, { deviceName: 'LAPTOP-3', entraDeviceId: 'aad-123', azureTenantId: 't1' })).status, 401);
    assert.equal((await post(base, { deviceName: 'LAPTOP-4', enrollmentKey: 12345 })).status, 401, 'a non-string key is refused');
  });
});
