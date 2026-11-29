// Product email (story E1). Callers never send directly: sendEmail() puts the
// message on the EmailOutbox table and a job (runEmailOutbox, every 30 s)
// delivers it, retrying on provider errors, so a web request is never blocked
// on email and an outage of the provider loses nothing.
//
// Providers, in order: Brevo (BREVO_API_KEY), Resend (RESEND_API_KEY, kept
// as a fallback), otherwise log mode: the email is written to the server log
// and nothing fails (local development).
//
// Env: BREVO_API_KEY, MAIL_FROM (address, or "Name <address>"), MAIL_FROM_NAME,
// MAIL_REPLY_TO. Keys live in Railway variables only.

import crypto from 'crypto';
import prisma from '../prisma.js';

const { BREVO_API_KEY, RESEND_API_KEY, MAIL_FROM, MAIL_FROM_NAME, MAIL_REPLY_TO } = process.env;

function parseFrom(raw, fallbackName) {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(raw || '');
  if (m) return { name: m[1] || fallbackName, email: m[2] };
  return { name: fallbackName, email: (raw || '').trim() || 'noreply@techlogicservices.co.uk' };
}
export const SENDER = parseFrom(MAIL_FROM, MAIL_FROM_NAME || 'Techlogic Productivity');

export const providerName = BREVO_API_KEY ? 'brevo' : RESEND_API_KEY ? 'resend' : 'logmode';
export const emailConfigured = providerName !== 'logmode';

// ── Providers: deliver(message) -> { ok, retryable, error?, providerId? } ─────
const RETRYABLE_STATUS = (s) => s === 429 || s >= 500;

export function brevoProvider(apiKey = BREVO_API_KEY, fetchImpl = fetch) {
  return {
    name: 'brevo',
    async deliver(m) {
      try {
        const res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json', 'api-key': apiKey },
          body: JSON.stringify({
            sender: SENDER,
            to: m.to.map((email) => ({ email })),
            subject: m.subject,
            htmlContent: m.html || undefined,
            textContent: m.text || undefined,
            ...(MAIL_REPLY_TO ? { replyTo: { email: MAIL_REPLY_TO } } : {}),
            ...(m.tags?.length ? { tags: m.tags } : {}),
            headers: { 'X-Techlogic-Message-Id': m.id },
          }),
          signal: AbortSignal.timeout(15_000),
        });
        const body = await res.text();
        if (res.ok) {
          let providerId = null;
          try { providerId = JSON.parse(body).messageId ?? null; } catch { /* ignore */ }
          return { ok: true, providerId };
        }
        return { ok: false, retryable: RETRYABLE_STATUS(res.status), error: `Brevo HTTP ${res.status}: ${body.slice(0, 300)}` };
      } catch (e) {
        return { ok: false, retryable: true, error: `Brevo request failed: ${e.message}` }; // timeout / network
      }
    },
  };
}

function resendProvider(apiKey = RESEND_API_KEY) {
  let client = null;
  return {
    name: 'resend',
    async deliver(m) {
      try {
        if (!client) { const { Resend } = await import('resend'); client = new Resend(apiKey); }
        const { data, error } = await client.emails.send({ from: `${SENDER.name} <${SENDER.email}>`, to: m.to, subject: m.subject, html: m.html, text: m.text });
        if (error) return { ok: false, retryable: true, error: `Resend: ${error.message || error}` };
        return { ok: true, providerId: data?.id ?? null };
      } catch (e) {
        return { ok: false, retryable: true, error: `Resend request failed: ${e.message}` };
      }
    },
  };
}

export function defaultProvider() {
  if (providerName === 'brevo') return brevoProvider();
  if (providerName === 'resend') return resendProvider();
  return null;
}

// ── Queue ────────────────────────────────────────────────────────────────────
export const MAX_ATTEMPTS = 5;
// Wait before attempt n+1. Covers a provider outage of about 40 minutes.
export const BACKOFF_MIN = [1, 3, 9, 27];

const clean = (to) => [...new Set((Array.isArray(to) ? to : [to]).map((s) => String(s || '').trim()).filter(Boolean))];

// E7: one EmailLog row per recipient, so support can answer "did the email
// go out?" for any address. Never fails the send.
async function writeLog(recipients, { template, alertId, organisationId, outboxId = null, status, subject }) {
  try {
    await prisma.emailLog.createMany({
      data: recipients.map((recipient) => ({ recipient, template: template || 'other', subject: String(subject || '').slice(0, 300), alertId: alertId ?? null, organisationId: organisationId ?? null, outboxId, status })),
    });
  } catch (e) {
    console.error(`[email] could not write EmailLog: ${e.message}`);
  }
}

// Queue one email. Returns { sent:false, queued, mode, recipients }. With an
// idempotencyKey, the same email is never queued twice (e.g. one alert).
// E7: template (e.g. 'invite', 'alert:AGENT_SILENT'), alertId and
// organisationId are recorded in EmailLog.
export async function sendEmail({ to, subject, html, text, tags, idempotencyKey, template, alertId, organisationId } = {}) {
  const recipients = clean(to);
  if (recipients.length === 0) return { sent: false, queued: false, mode: 'skipped', reason: 'no recipients', recipients };
  const meta = { template: template || tags?.slice(0, 2).join(':') || 'other', alertId, organisationId, subject };

  if (!emailConfigured) {
    console.log(`[email:logmode] would send "${subject}" to ${recipients.join(', ')} (${(text || html || '').length} chars). Set BREVO_API_KEY to send for real.`);
    await writeLog(recipients, { ...meta, status: 'LOGGED' });
    return { sent: false, queued: false, mode: 'logmode', recipients };
  }

  let row;
  try {
    row = await prisma.emailOutbox.create({
      data: {
        to: recipients, subject, html: html ?? null, text: text ?? null, tags: tags ?? [],
        idempotencyKey: idempotencyKey ?? null, status: 'PENDING', nextAttemptAt: new Date(),
      },
    });
  } catch (e) {
    if (e?.code === 'P2002') return { sent: false, queued: false, mode: 'duplicate', recipients }; // idempotencyKey already used
    throw e;
  }
  await writeLog(recipients, { ...meta, outboxId: row?.id ?? null, status: 'QUEUED' });
  return { sent: false, queued: true, mode: 'queued', recipients, outboxId: row?.id ?? null };
}

// Job tick: deliver due emails. Safe with several server instances: each row
// is claimed (PENDING -> SENDING) before it is sent, so it goes out once.
export async function runEmailOutbox({ now = new Date(), provider = defaultProvider(), limit = 20 } = {}) {
  if (!provider) return { sent: 0, failed: 0, retried: 0 };
  // Rows stuck in SENDING (process died mid-send) go back to the queue after 5 min.
  await prisma.emailOutbox.updateMany({
    where: { status: 'SENDING', claimedAt: { lt: new Date(now.getTime() - 5 * 60_000) } },
    data: { status: 'PENDING' },
  });
  const due = await prisma.emailOutbox.findMany({
    where: { status: 'PENDING', nextAttemptAt: { lte: now } },
    orderBy: { createdAt: 'asc' },
    take: limit,
  });
  let sent = 0, failed = 0, retried = 0;
  for (const row of due) {
    const claim = await prisma.emailOutbox.updateMany({ where: { id: row.id, status: 'PENDING' }, data: { status: 'SENDING', claimedAt: now } });
    if (claim.count === 0) continue; // another instance took it
    const attempts = row.attempts + 1;
    const r = await provider.deliver({ id: row.id, to: row.to, subject: row.subject, html: row.html, text: row.text, tags: row.tags });
    if (r.ok) {
      await prisma.emailOutbox.update({ where: { id: row.id }, data: { status: 'SENT', attempts, sentAt: new Date(), providerId: r.providerId ?? null, lastError: null } });
      await updateLog(row.id, { status: 'SENT', providerMessageId: r.providerId ?? null, sentAt: new Date(), error: null });
      sent++;
      console.log(`[email] sent "${row.subject}" to ${row.to.length} recipient(s) via ${provider.name}`);
    } else if (r.retryable && attempts < MAX_ATTEMPTS) {
      const wait = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)];
      await prisma.emailOutbox.update({ where: { id: row.id }, data: { status: 'PENDING', attempts, lastError: r.error, nextAttemptAt: new Date(now.getTime() + wait * 60_000) } });
      await updateLog(row.id, { error: r.error });
      retried++;
      console.warn(`[email] "${row.subject}" attempt ${attempts} failed, retry in ${wait} min: ${r.error}`);
    } else {
      await prisma.emailOutbox.update({ where: { id: row.id }, data: { status: 'FAILED', attempts, lastError: r.error } });
      await updateLog(row.id, { status: 'FAILED', error: r.error });
      failed++;
      console.error(`[email] "${row.subject}" failed permanently after ${attempts} attempt(s): ${r.error}`);
    }
  }
  return { sent, failed, retried };
}

async function updateLog(outboxId, data) {
  try { await prisma.emailLog.updateMany({ where: { outboxId }, data }); } catch (e) { console.error(`[email] could not update EmailLog: ${e.message}`); }
}

export function newIdempotencyKey(...parts) {
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
}
