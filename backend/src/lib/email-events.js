// Brevo delivery events (story E8). Brevo's transactional webhook posts one
// event per recipient; we update that recipient's EmailLog row (E7). A hard
// bounce (or an invalid address) flags the address in EmailBounce, shows it on
// the company's Notifications page and tells the company's other admins.

import crypto from 'crypto';
import prisma from '../prisma.js';
import { sendEmail } from './email.js';

const STATUS = {
  delivered: 'DELIVERED',
  soft_bounce: 'SOFT_BOUNCE', soft_bounces: 'SOFT_BOUNCE', deferred: 'SOFT_BOUNCE',
  hard_bounce: 'HARD_BOUNCE', hard_bounces: 'HARD_BOUNCE', invalid_email: 'HARD_BOUNCE', invalid: 'HARD_BOUNCE',
  spam: 'SPAM', complaint: 'SPAM',
  blocked: 'BLOCKED',
  error: 'FAILED',
};
const FLAG = new Set(['HARD_BOUNCE']);

// Constant-time secret check (URL ?token= or X-Webhook-Secret header).
export function webhookAuthorised(req, secret = process.env.BREVO_WEBHOOK_SECRET) {
  if (!secret) return false;
  const given = String(req.query?.token || req.get?.('x-webhook-secret') || '');
  const a = Buffer.from(given), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Pure: normalise one Brevo event. Returns null for events we ignore
// (opens, clicks, requests).
export function parseEvent(body) {
  const e = body && typeof body === 'object' ? body : {};
  const status = STATUS[String(e.event || '').toLowerCase()];
  const email = String(e.email || '').trim().toLowerCase();
  if (!status || !email) return null;
  const at = e.ts_event ? new Date(Number(e.ts_event) * 1000) : e.date ? new Date(e.date) : new Date();
  return {
    status,
    email,
    messageId: e['message-id'] || e.messageId || null,
    reason: e.reason ? String(e.reason).slice(0, 300) : null,
    at: Number.isNaN(at.getTime()) ? new Date() : at,
    flag: FLAG.has(status),
  };
}

// Apply one event. Returns { updated, flagged }.
export async function applyEmailEvent(ev, { notify = notifyOtherAdmins } = {}) {
  const where = ev.messageId ? { providerMessageId: ev.messageId, recipient: ev.email } : { recipient: ev.email, status: { in: ['SENT', 'QUEUED'] } };
  // Do not let a late "delivered" overwrite a bounce or spam report.
  const r = await prisma.emailLog.updateMany({
    where: ev.status === 'DELIVERED' ? { ...where, status: { in: ['SENT', 'QUEUED', 'SOFT_BOUNCE'] } } : where,
    data: { status: ev.status, eventAt: ev.at, error: ev.reason ?? undefined },
  });
  if (!ev.flag) return { updated: r.count, flagged: false };

  const log = await prisma.emailLog.findFirst({ where: { recipient: ev.email, organisationId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { organisationId: true } });
  const user = await prisma.portalUser.findFirst({ where: { email: ev.email }, select: { organisationId: true } });
  const organisationId = user?.organisationId ?? log?.organisationId ?? null;
  const existing = await prisma.emailBounce.findUnique({ where: { email: ev.email } });
  const fresh = !existing || existing.clearedAt;
  await prisma.emailBounce.upsert({
    where: { email: ev.email },
    create: { email: ev.email, organisationId, reason: ev.reason, flaggedAt: ev.at },
    update: { organisationId: organisationId ?? existing?.organisationId ?? null, reason: ev.reason, flaggedAt: ev.at, clearedAt: null },
  });
  if (fresh && organisationId) await notify(organisationId, ev.email, ev.reason);
  return { updated: r.count, flagged: true };
}

// Tell the company's other active admins that an address bounced.
export async function notifyOtherAdmins(organisationId, email, reason) {
  const admins = await prisma.portalUser.findMany({ where: { organisationId, role: 'ORG_ADMIN', isActive: true }, select: { email: true } });
  const to = admins.map((a) => a.email).filter((e) => e && e.toLowerCase() !== email);
  if (!to.length) return;
  const base = String(process.env.PORTAL_URL || process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const text = `Alert emails to ${email} are bouncing (${reason || 'the address does not exist or refuses mail'}), so that person is not receiving alerts.\n\nCheck the address in the portal under Notifications: ${base}/portal/notifications\n`;
  await sendEmail({
    to,
    subject: `Alert emails to ${email} are not being delivered`,
    text,
    html: `<p>Alert emails to <strong>${email.replace(/[<>&"]/g, '')}</strong> are bouncing${reason ? ` (${String(reason).replace(/[<>&"]/g, '')})` : ''}, so that person is not receiving alerts.</p><p><a href="${base}/portal/notifications">Check the address in the portal</a> under Notifications.</p>`,
    tags: ['email-bounce'], template: 'email-bounce', organisationId,
  });
}

// Flagged addresses that matter to a company: its users, its rule extras and
// digest recipients, or anything we last emailed for it.
export async function bouncesForCompany(organisationId) {
  const [users, rules, setting] = await Promise.all([
    prisma.portalUser.findMany({ where: { organisationId }, select: { email: true, name: true } }),
    prisma.alertRule.findMany({ where: { organisationId }, select: { extraRecipients: true } }),
    prisma.monitoringSetting.findUnique({ where: { organisationId }, select: { digestRecipients: true } }),
  ]);
  const names = new Map(users.map((u) => [u.email.toLowerCase(), u.name]));
  const extras = [...rules.map((r) => r.extraRecipients), setting?.digestRecipients].flatMap((s) => String(s || '').split(',')).map((s) => s.trim().toLowerCase()).filter(Boolean);
  const emails = [...new Set([...names.keys(), ...extras])];
  const rows = await prisma.emailBounce.findMany({ where: { clearedAt: null, OR: [{ organisationId }, { email: { in: emails } }] }, orderBy: { flaggedAt: 'desc' } });
  return rows.map((r) => ({ ...r, name: names.get(r.email) ?? null }));
}
