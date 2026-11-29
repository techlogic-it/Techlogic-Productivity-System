// People whose agent is sending data that the server turns away (story G2):
// over the company seat limit, or removed by an admin. Previously this data
// was dropped silently; now every rejection is recorded, shown to admins and
// emailed once.

import prisma from '../prisma.js';
import { sendEmail, emailConfigured } from './email.js';

// Rows older than this (no rejection since) are treated as gone: the person
// stopped using the PC or the agent was removed.
export const STALE_DAYS = 14;

// Records one rejected upload. Never throws: ingest must not fail because of it.
export async function recordNotMonitored({ device, employee, localKey, reason, employeeId = null }) {
  const organisationId = device?.organisationId;
  if (!organisationId || !localKey) return;
  const now = new Date();
  try {
    const where = { organisationId_localAccountKey: { organisationId, localAccountKey: localKey } };
    const existing = await prisma.notMonitoredLog.findUnique({ where });
    if (!existing) {
      await prisma.notMonitoredLog.create({
        data: {
          organisationId, deviceId: device.id, localAccountKey: localKey,
          displayName: employee?.displayName ?? null, employeeId, reason,
          firstSeenAt: now, lastSeenAt: now, count: 1,
        },
      });
      return;
    }
    const reopened = existing.resolvedAt != null;
    await prisma.notMonitoredLog.update({
      where: { id: existing.id },
      data: {
        deviceId: device.id,
        displayName: employee?.displayName ?? undefined,
        employeeId: employeeId ?? existing.employeeId,
        reason,
        lastSeenAt: now,
        count: { increment: 1 },
        // Rejected again after being resolved: a new episode, alert again.
        ...(reopened ? { resolvedAt: null, notifiedAt: null, firstSeenAt: now, count: 1 } : {}),
      },
    });
  } catch (e) {
    console.error(`[not-monitored] could not record rejection for org ${organisationId}: ${e.message}`);
  }
}

// The person is monitored again (seat freed, re-enabled, reinstalled).
export async function resolveNotMonitored(organisationId, localAccountKey) {
  if (!organisationId || !localAccountKey) return;
  try {
    await prisma.notMonitoredLog.updateMany({
      where: { organisationId, localAccountKey, resolvedAt: null },
      data: { resolvedAt: new Date() },
    });
  } catch (e) {
    console.error(`[not-monitored] could not resolve for org ${organisationId}: ${e.message}`);
  }
}

export function openWhere(organisationId, now = new Date()) {
  return {
    ...(organisationId ? { organisationId } : {}),
    resolvedAt: null,
    lastSeenAt: { gte: new Date(now.getTime() - STALE_DAYS * 86400_000) },
  };
}

const REASON_TEXT = {
  SEAT_LIMIT: 'seat limit reached',
  REMOVED_BY_ADMIN: 'removed by an admin, agent still sending',
};

// Plain-English summary used by the banner, the email and the provider view.
export function summarise(rows) {
  const byReason = {};
  for (const r of rows) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
  const n = rows.length;
  const reasons = Object.keys(byReason)
    .sort((a, b) => byReason[b] - byReason[a])
    .map((k) => (Object.keys(byReason).length > 1 ? `${byReason[k]} ${REASON_TEXT[k] || k}` : REASON_TEXT[k] || k));
  const headline = n === 0
    ? ''
    : `${n} ${n === 1 ? 'person is' : 'people are'} not being monitored: ${reasons.join(', ')}`;
  return { count: n, byReason, headline };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function renderAlertEmail(orgName, rows, portalUrl) {
  const { headline } = summarise(rows);
  const lines = rows.map((r) => `- ${r.displayName || r.localAccountKey} on ${r.deviceName || 'unknown PC'}: ${REASON_TEXT[r.reason] || r.reason} (since ${r.firstSeenAt.toISOString().slice(0, 16).replace('T', ' ')} UTC)`);
  const link = portalUrl ? `${portalUrl.replace(/\/$/, '')}/portal/employees` : null;
  const action = 'Free a seat (remove someone who has left), ask your provider for more seats, or re-enable a removed person.';
  const text = [`${orgName}: ${headline}.`, '', ...lines, '', action, ...(link ? ['', link] : [])].join('\n');
  const html = `<p><strong>${escapeHtml(orgName)}</strong>: ${escapeHtml(headline)}.</p>`
    + `<ul>${rows.map((r, i) => `<li>${escapeHtml(lines[i].slice(2))}</li>`).join('')}</ul>`
    + `<p>${escapeHtml(action)}</p>`
    + (link ? `<p><a href="${escapeHtml(link)}">Open People in the portal</a></p>` : '');
  return { subject: `${headline} (${orgName})`, text, html };
}

// Scheduler tick (every 15 min): one email per company listing people newly
// turned away, then mark them notified so each episode alerts once.
export async function runNotMonitoredAlerts({ now = new Date(), send = sendEmail } = {}) {
  const fresh = await prisma.notMonitoredLog.findMany({
    where: { ...openWhere(null, now), notifiedAt: null },
    include: { organisation: { select: { id: true, name: true } }, device: { select: { deviceName: true } } },
    orderBy: { firstSeenAt: 'asc' },
  });
  const byOrg = new Map();
  for (const r of fresh) {
    if (!byOrg.has(r.organisationId)) byOrg.set(r.organisationId, []);
    byOrg.get(r.organisationId).push({ ...r, deviceName: r.device?.deviceName });
  }
  let sent = 0;
  for (const [orgId, rows] of byOrg) {
    const admins = await prisma.portalUser.findMany({
      where: { organisationId: orgId, role: { in: ['ORG_ADMIN', 'MANAGER'] }, isActive: true },
      select: { email: true },
    });
    const to = [...new Set(admins.map((a) => a.email).filter(Boolean))];
    const mail = renderAlertEmail(rows[0].organisation?.name || 'Your company', rows, process.env.FRONTEND_URL);
    if (to.length) {
      try {
        await send({ to, ...mail, tags: ['alert', 'EMPLOYEE_NOT_MONITORED'], template: 'alert:EMPLOYEE_NOT_MONITORED', organisationId: orgId });
        sent++;
      } catch (e) {
        console.error(`[not-monitored] alert email to org ${orgId} failed: ${e.message}`);
        continue; // retry next tick
      }
    } else {
      console.warn(`[not-monitored] org ${orgId} has no admin to alert: ${mail.subject}`);
    }
    await prisma.notMonitoredLog.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { notifiedAt: now } });
  }
  if (byOrg.size) console.log(`[not-monitored] alerts: ${sent} email(s) for ${byOrg.size} compan${byOrg.size === 1 ? 'y' : 'ies'}${emailConfigured ? '' : ' (email not configured, logged only)'}`);
  return { companies: byOrg.size, sent };
}
