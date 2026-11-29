// API tests for agent authentication refusal codes (story G4).
// Run: npm test (node --test). No database needed: the device lookup is injected.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { agentAuth, agentAuthDecision, hashAgentToken, AGENT_AUTH_ERRORS } from '../src/middleware/agent-auth.js';

const devices = {
  [hashAgentToken('tok-active')]: { id: 'd1', status: 'ACTIVE' },
  [hashAgentToken('tok-disabled')]: { id: 'd2', status: 'DISABLED' },
  [hashAgentToken('tok-retired')]: { id: 'd3', status: 'RETIRED' },
};
const findDevice = async (hash) => devices[hash] ?? null;

let server;
let base;

before(async () => {
  const app = express();
  app.get('/normal', agentAuth({ findDevice }), (req, res) => res.json({ ok: true, device: req.device.id }));
  app.get('/heartbeat', agentAuth({ findDevice, allowDisabled: true }), (req, res) => res.json({ ok: true, device: req.device.id }));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(path, token) {
  const headers = token === undefined ? {} : { Authorization: token };
  const res = await fetch(base + path, { headers });
  return { status: res.status, body: await res.json() };
}

test('active device passes', async () => {
  const r = await call('/normal', 'Bearer tok-active');
  assert.equal(r.status, 200);
  assert.equal(r.body.device, 'd1');
});

test('missing header -> 401 token_invalid', async () => {
  const r = await call('/normal');
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'token_invalid');
});

test('malformed or empty bearer -> 401 token_invalid', async () => {
  for (const h of ['Basic abc', 'Bearer ', 'Bearer    ', 'tok-active']) {
    const r = await call('/normal', h);
    assert.equal(r.status, 401, h);
    assert.equal(r.body.code, 'token_invalid', h);
  }
});

test('unknown token -> 401 token_invalid', async () => {
  const r = await call('/normal', 'Bearer nope');
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'token_invalid');
});

test('disabled device -> 403 device_disabled', async () => {
  const r = await call('/normal', 'Bearer tok-disabled');
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'device_disabled');
});

test('retired device -> 410 device_retired', async () => {
  const r = await call('/normal', 'Bearer tok-retired');
  assert.equal(r.status, 410);
  assert.equal(r.body.code, 'device_retired');
});

test('heartbeat lets a disabled device through', async () => {
  const r = await call('/heartbeat', 'Bearer tok-disabled');
  assert.equal(r.status, 200);
  assert.equal(r.body.device, 'd2');
});

test('heartbeat still refuses retired and unknown devices', async () => {
  assert.equal((await call('/heartbeat', 'Bearer tok-retired')).body.code, 'device_retired');
  assert.equal((await call('/heartbeat', 'Bearer nope')).body.code, 'token_invalid');
});

test('every refusal has a human-readable error and a documented status', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(AGENT_AUTH_ERRORS).map(([k, v]) => [k, v.status])),
    { token_invalid: 401, device_disabled: 403, device_retired: 410 },
  );
  for (const v of Object.values(AGENT_AUTH_ERRORS)) assert.ok(v.error);
});

test('unknown future status is refused as disabled, never as token_invalid', () => {
  assert.equal(agentAuthDecision({ status: 'SUSPENDED' }), 'device_disabled');
});
