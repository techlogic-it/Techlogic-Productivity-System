import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { runEmailOutbox, brevoProvider, MAX_ATTEMPTS } from '../src/lib/email.js';

// In-memory EmailOutbox (no database needed).
function fakeOutbox(rows) {
  const match = (r, w) => Object.entries(w).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('lte' in v) return r[k] <= v.lte;
      if ('lt' in v) return r[k] != null && r[k] < v.lt;
    }
    return r[k] === v;
  });
  return {
    rows,
    findMany: async ({ where, take }) => rows.filter((r) => match(r, where)).slice(0, take).map((r) => ({ ...r })),
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => match(r, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
    update: async ({ where, data }) => { const r = rows.find((x) => x.id === where.id); Object.assign(r, data); return r; },
  };
}
async function withOutbox(box, fn) {
  const saved = prisma.emailOutbox;
  Object.defineProperty(prisma, 'emailOutbox', { value: box, configurable: true, writable: true });
  try { return await fn(); } finally { Object.defineProperty(prisma, 'emailOutbox', { value: saved, configurable: true, writable: true }); }
}
const row = (id, extra = {}) => ({ id, to: ['a@example.com'], subject: `S${id}`, html: '<p>x</p>', text: 'x', tags: [], status: 'PENDING', attempts: 0, nextAttemptAt: new Date(0), claimedAt: null, ...extra });

test('provider outage: retried with backoff, then sent exactly once', async () => {
  const box = fakeOutbox([row('1')]);
  let up = false; const delivered = [];
  const provider = { name: 'fake', deliver: async (m) => { if (!up) return { ok: false, retryable: true, error: 'HTTP 503' }; delivered.push(m.id); return { ok: true, providerId: 'p1' }; } };
  let t = new Date('2026-11-29T10:00:00Z');
  await withOutbox(box, async () => {
    for (let minute = 0; minute <= 12; minute++) {
      if (minute === 10) up = true; // provider back after 10 minutes
      await runEmailOutbox({ now: new Date(t.getTime() + minute * 60_000), provider });
    }
    await runEmailOutbox({ now: new Date(t.getTime() + 60 * 60_000), provider }); // later ticks send nothing more
  });
  assert.deepEqual(delivered, ['1']);
  assert.equal(box.rows[0].status, 'SENT');
  assert.equal(box.rows[0].providerId, 'p1');
});

test('permanent error (4xx) fails without retry', async () => {
  const box = fakeOutbox([row('1')]);
  const provider = { name: 'fake', deliver: async () => ({ ok: false, retryable: false, error: 'HTTP 400 bad sender' }) };
  await withOutbox(box, () => runEmailOutbox({ now: new Date(), provider }));
  assert.equal(box.rows[0].status, 'FAILED');
  assert.equal(box.rows[0].attempts, 1);
});

test('gives up after the maximum attempts', async () => {
  const box = fakeOutbox([row('1', { attempts: MAX_ATTEMPTS - 1 })]);
  const provider = { name: 'fake', deliver: async () => ({ ok: false, retryable: true, error: 'timeout' }) };
  await withOutbox(box, () => runEmailOutbox({ now: new Date(), provider }));
  assert.equal(box.rows[0].status, 'FAILED');
});

test('a row claimed by another instance is not sent twice', async () => {
  const box = fakeOutbox([row('1')]);
  const sends = [];
  const provider = { name: 'fake', deliver: async (m) => { sends.push(m.id); return { ok: true }; } };
  await withOutbox(box, () => Promise.all([runEmailOutbox({ now: new Date(), provider }), runEmailOutbox({ now: new Date(), provider })]));
  assert.equal(sends.length, 1);
});

test('stuck SENDING rows return to the queue after 5 minutes', async () => {
  const now = new Date('2026-11-29T10:00:00Z');
  const box = fakeOutbox([row('1', { status: 'SENDING', claimedAt: new Date(now - 10 * 60_000) })]);
  const sends = [];
  await withOutbox(box, () => runEmailOutbox({ now, provider: { name: 'f', deliver: async (m) => { sends.push(m.id); return { ok: true }; } } }));
  assert.deepEqual(sends, ['1']);
});

test('Brevo request shape and error classification', async () => {
  const calls = [];
  const fake = (status, body) => async (url, init) => { calls.push({ url, init }); return { ok: status < 300, status, text: async () => body }; };
  const ok = await brevoProvider('key-1', fake(201, '{"messageId":"<m1>"}')).deliver({ id: 'x', to: ['a@example.com'], subject: 'Hi', html: '<p>h</p>', text: 'h', tags: ['alert'] });
  assert.deepEqual(ok, { ok: true, providerId: '<m1>' });
  assert.equal(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(calls[0].init.headers['api-key'], 'key-1');
  const sent = JSON.parse(calls[0].init.body);
  assert.deepEqual(sent.to, [{ email: 'a@example.com' }]);
  assert.equal(sent.subject, 'Hi');
  assert.deepEqual(sent.tags, ['alert']);
  assert.equal((await brevoProvider('k', fake(503, 'down')).deliver({ id: 'x', to: ['a@b.c'], subject: 's' })).retryable, true);
  assert.equal((await brevoProvider('k', fake(400, 'bad')).deliver({ id: 'x', to: ['a@b.c'], subject: 's' })).retryable, false);
  const thrown = await brevoProvider('k', async () => { throw new Error('ETIMEDOUT'); }).deliver({ id: 'x', to: ['a@b.c'], subject: 's' });
  assert.equal(thrown.retryable, true);
});
