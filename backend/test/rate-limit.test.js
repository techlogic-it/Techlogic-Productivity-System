import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter, rateLimit, byDevice, LIMITS } from '../src/lib/rate-limit.js';

function call(mw, req) {
  let status = 200, headers = {}, nextCalled = false;
  const res = { set: (k, v) => { headers[k] = v; return res; }, status: (s) => { status = s; return res; }, json: () => res };
  mw(req, res, () => { nextCalled = true; });
  return { status: nextCalled ? 200 : status, headers };
}

test('H4 AC: a device sending 100 ingest requests a minute gets 429; other devices are unaffected', () => {
  let t = 0;
  const mw = rateLimit('ingest', byDevice, { perMinute: LIMITS.ingest, now: () => t });
  const results = [];
  for (let i = 0; i < 100; i++) { t = i * 600; results.push(call(mw, { device: { id: 'noisy' } })); } // 100 in 60 s
  const refused = results.filter((r) => r.status === 429);
  assert.ok(refused.length > 0, 'the noisy device is limited');
  assert.ok(Number(refused[0].headers['Retry-After']) >= 1, 'Retry-After is set');
  assert.equal(call(mw, { device: { id: 'quiet' } }).status, 200, 'another device is not affected');
});

test('H4: a normal backlog drain (one batch every 2 s) is never limited', () => {
  let t = 0;
  const mw = rateLimit('ingest', byDevice, { perMinute: LIMITS.ingest, now: () => t });
  for (let i = 0; i < 300; i++) { t = i * 2000; assert.equal(call(mw, { device: { id: 'drain' } }).status, 200); }
});

test('H4: bucket refills; unauthenticated requests without a key pass through', () => {
  const l = createLimiter({ perMinute: 2, burst: 2 });
  assert.equal(l.take('a', 0).ok, true);
  assert.equal(l.take('a', 0).ok, true);
  const r = l.take('a', 0);
  assert.equal(r.ok, false);
  assert.equal(r.retryAfterSec, 30);
  assert.equal(l.take('a', 30_000).ok, true);
  const mw = rateLimit('ingest', byDevice, { perMinute: 1 });
  assert.equal(call(mw, {}).status, 200);
});

test('H4: the key table is bounded', () => {
  const l = createLimiter({ perMinute: 10, maxKeys: 3 });
  for (const k of ['a', 'b', 'c', 'd']) l.take(k, 0);
  assert.equal(l.size(), 3);
});
