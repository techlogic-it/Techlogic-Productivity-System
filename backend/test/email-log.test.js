import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/prisma.js';
import { renderInvite, renderReset, inviteLink } from '../src/lib/account-emails.js';

async function withFakes(d, fn) {
  const saved = {};
  for (const k of Object.keys(d)) { saved[k] = prisma[k]; Object.defineProperty(prisma, k, { value: d[k], configurable: true, writable: true }); }
  try { return await fn(); } finally { for (const k of Object.keys(d)) Object.defineProperty(prisma, k, { value: saved[k], configurable: true, writable: true }); }
}

test('E7: invite and reset emails carry the accept-invite link', () => {
  const env = { PORTAL_URL: 'https://portal.example.test/' };
  assert.equal(inviteLink('abc', env), 'https://portal.example.test/portal/accept-invite?token=abc');
  const inv = renderInvite({ name: 'Sam', orgName: 'Acme', token: 'abc', env });
  assert.match(inv.subject, /Acme/);
  assert.match(inv.text, /accept-invite\?token=abc/);
  assert.match(inv.html, /Set your password/);
  const rst = renderReset({ name: 'Sam', token: 'xyz', env });
  assert.match(rst.text, /token=xyz/);
  assert.doesNotMatch(inv.html, /<script/);
});

test('E7 AC: an invite gets an EmailLog row, updated with the Brevo message id on send', async () => {
  // email.js reads BREVO_API_KEY at import, so load it fresh with a key set.
  process.env.BREVO_API_KEY = 'test-key';
  const { sendEmail, runEmailOutbox } = await import(`../src/lib/email.js?e7=${Date.now()}`);
  const outbox = [], logs = [];
  await withFakes({
    emailOutbox: {
      create: async ({ data }) => { const r = { id: `ob${outbox.length + 1}`, attempts: 0, ...data }; outbox.push(r); return r; },
      updateMany: async ({ where, data }) => { let n = 0; for (const r of outbox) if ((!where.id || r.id === where.id) && (!where.status || r.status === where.status) && !where.claimedAt) { Object.assign(r, data); n++; } return { count: n }; },
      findMany: async () => outbox.filter((r) => r.status === 'PENDING'),
      update: async ({ where, data }) => Object.assign(outbox.find((r) => r.id === where.id), data),
    },
    emailLog: {
      createMany: async ({ data }) => { logs.push(...data); return { count: data.length }; },
      updateMany: async ({ where, data }) => { const hit = logs.filter((l) => l.outboxId === where.outboxId); hit.forEach((l) => Object.assign(l, data)); return { count: hit.length }; },
    },
  }, async () => {
    const r = await sendEmail({ to: 'new.user@acme.test', subject: 'You have been invited', text: 'x', template: 'invite', organisationId: 'o1' });
    assert.equal(r.mode, 'queued');
    assert.deepEqual(logs.map((l) => [l.recipient, l.template, l.status]), [['new.user@acme.test', 'invite', 'QUEUED']]);
    const provider = { name: 'brevo', deliver: async () => ({ ok: true, providerId: '<202611301200.abc@smtp-relay.mailin.fr>' }) };
    await runEmailOutbox({ provider });
  });
  delete process.env.BREVO_API_KEY;
  assert.equal(logs[0].status, 'SENT');
  assert.equal(logs[0].providerMessageId, '<202611301200.abc@smtp-relay.mailin.fr>');
});
