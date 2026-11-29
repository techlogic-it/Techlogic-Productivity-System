import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { parseEvent, applyEmailEvent, webhookAuthorised, bouncesForCompany } from '../src/lib/email-events.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('E8: webhook secret check', () => {
  const req = (token, header) => ({ query: token ? { token } : {}, get: (h) => (h === 'x-webhook-secret' ? header : undefined) });
  assert.equal(webhookAuthorised(req('s3cret'), 's3cret'), true);
  assert.equal(webhookAuthorised(req(null, 's3cret'), 's3cret'), true);
  assert.equal(webhookAuthorised(req('wrong'), 's3cret'), false);
  assert.equal(webhookAuthorised(req('s3cret'), undefined), false, 'no secret configured: refuse');
});

test('E8: Brevo events map to statuses; opens and clicks are ignored', () => {
  const e = parseEvent({ event: 'hard_bounce', email: 'Nobody@Acme.test', 'message-id': '<m1@relay>', reason: '550 no such user', ts_event: 1764504000 });
  assert.equal(e.status, 'HARD_BOUNCE');
  assert.equal(e.email, 'nobody@acme.test');
  assert.equal(e.messageId, '<m1@relay>');
  assert.equal(e.flag, true);
  assert.equal(parseEvent({ event: 'delivered', email: 'a@b.c' }).status, 'DELIVERED');
  assert.equal(parseEvent({ event: 'soft_bounce', email: 'a@b.c' }).status, 'SOFT_BOUNCE');
  assert.equal(parseEvent({ event: 'spam', email: 'a@b.c' }).status, 'SPAM');
  assert.equal(parseEvent({ event: 'blocked', email: 'a@b.c' }).status, 'BLOCKED');
  assert.equal(parseEvent({ event: 'invalid_email', email: 'a@b.c' }).flag, true);
  assert.equal(parseEvent({ event: 'opened', email: 'a@b.c' }), null);
});

test('E8 AC: an alert to a non-existent address is flagged, shown for the company, and other admins are told', async () => {
  const logs = [{ recipient: 'nobody@acme.test', providerMessageId: '<m1@relay>', status: 'SENT', organisationId: 'acme', createdAt: new Date() }];
  const bounces = [];
  const told = [];
  const fakes = {
    emailLog: {
      updateMany: async ({ where, data }) => { const hit = logs.filter((l) => l.providerMessageId === where.providerMessageId && l.recipient === where.recipient); hit.forEach((l) => Object.assign(l, data)); return { count: hit.length }; },
      findFirst: async () => logs[0],
    },
    portalUser: { findFirst: async () => null, findMany: async () => [{ email: 'admin@acme.test', name: 'Admin' }] },
    emailBounce: {
      findUnique: async ({ where }) => bounces.find((b) => b.email === where.email) ?? null,
      upsert: async ({ where, create, update }) => { const b = bounces.find((x) => x.email === where.email); if (b) Object.assign(b, update); else bounces.push({ id: 'b1', ...create, clearedAt: null }); },
      findMany: async () => bounces.filter((b) => !b.clearedAt),
    },
    alertRule: { findMany: async () => [{ extraRecipients: 'nobody@acme.test' }] },
    monitoringSetting: { findUnique: async () => null },
  };
  await withFakes(fakes, async () => {
    const ev = parseEvent({ event: 'hard_bounce', email: 'nobody@acme.test', 'message-id': '<m1@relay>', reason: '550 no such user' });
    const r = await applyEmailEvent(ev, { notify: async (orgId, email) => told.push([orgId, email]) });
    assert.deepEqual(r, { updated: 1, flagged: true });
    // A second bounce does not tell the admins again.
    await applyEmailEvent(ev, { notify: async (orgId, email) => told.push([orgId, email]) });
    const shown = await bouncesForCompany('acme');
    assert.deepEqual(shown.map((b) => b.email), ['nobody@acme.test']);
  });
  assert.equal(logs[0].status, 'HARD_BOUNCE');
  assert.deepEqual(told, [['acme', 'nobody@acme.test']]);
});
