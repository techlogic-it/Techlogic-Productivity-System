// Daily operations summary for Techlogic (story E9). At 08:30 UK time on
// working days (Mon to Fri, not UK bank holidays) one email lists every
// company, worst first: coverage now (the same figure as the provider
// dashboard, D6), data coverage yesterday (G12), open alerts, PCs silent for
// over 24 h, outdated agents and seat usage.

import prisma from '../prisma.js';
import { sendEmail } from './email.js';
import { coverageOverview } from './coverage.js';
import { coveragePct } from './data-gaps.js';
import { localDate } from './monitoring-rollup.js';
import { holidayOn } from './snooze.js';
import { isOutdated } from './gap-report.js';

export const SEND_AT_MIN = 8 * 60 + 30;
const TZ = 'Europe/London';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Pure: is it time to send, and for which UK date? Returns the date or null.
export function dueDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const v = (t) => parts.find((p) => p.type === t)?.value;
  if (['Sat', 'Sun'].includes(v('weekday'))) return null;
  const date = localDate(now.getTime(), TZ);
  if (holidayOn(date, 'UK')) return null;
  return Number(v('hour')) * 60 + Number(v('minute')) >= SEND_AT_MIN ? date : null;
}

// Pure: rows sorted worst first. Score: coverage now, then yesterday's
// coverage, then silent PCs, then open alerts.
export function sortRows(rows) {
  const n = (v) => (v == null ? 101 : v);
  return [...rows].sort((a, b) => n(a.coverageNow) - n(b.coverageNow) || n(a.coverageYesterday) - n(b.coverageYesterday) || b.silent24h - a.silent24h || b.openAlerts - a.openAlerts || a.name.localeCompare(b.name));
}

export async function buildOpsSummary(now = new Date()) {
  const coverage = await coverageOverview({}, now);
  const ids = coverage.map((c) => c.organisationId);
  if (!ids.length) return [];
  const yesterday = new Date(`${localDate(now.getTime() - 86400_000, TZ)}T00:00:00Z`);
  const [orgs, sums, alerts, silent, devices, seats] = await Promise.all([
    prisma.organisation.findMany({ where: { id: { in: ids } }, select: { id: true, seatLimit: true } }),
    prisma.activitySummary.groupBy({ by: ['organisationId'], where: { organisationId: { in: ids }, summaryDate: yesterday }, _sum: { activeSec: true, idleSec: true, noDataSec: true } }),
    prisma.alert.groupBy({ by: ['organisationId'], where: { organisationId: { in: ids }, state: { in: ['OPEN', 'ACKNOWLEDGED'] } }, _count: { _all: true } }),
    prisma.deviceHealth.groupBy({ by: ['organisationId'], where: { organisationId: { in: ids }, healthState: 'SILENT', healthStateSince: { lt: new Date(now.getTime() - 86400_000) } }, _count: { _all: true } }),
    prisma.monitoredDevice.findMany({ where: { organisationId: { in: ids }, status: 'ACTIVE' }, select: { organisationId: true, agentVersion: true } }),
    prisma.monitoredEmployee.groupBy({ by: ['organisationId'], where: { organisationId: { in: ids }, isActive: true }, _count: { _all: true } }),
  ]);
  const by = (list, f) => new Map(list.map((r) => [r.organisationId, f(r)]));
  const sumBy = by(sums, (r) => r._sum);
  const alertBy = by(alerts, (r) => r._count._all);
  const silentBy = by(silent, (r) => r._count._all);
  const seatBy = by(seats, (r) => r._count._all);
  const limitBy = new Map(orgs.map((o) => [o.id, o.seatLimit]));
  const outdatedBy = new Map();
  for (const d of devices) if (d.agentVersion && isOutdated(d.agentVersion)) outdatedBy.set(d.organisationId, (outdatedBy.get(d.organisationId) || 0) + 1);
  return sortRows(coverage.map((c) => {
    const s = sumBy.get(c.organisationId);
    return {
      organisationId: c.organisationId,
      name: c.name,
      coverageNow: c.coveragePct,
      expected: c.expected,
      notReporting: c.notReporting,
      low: c.low,
      coverageYesterday: s ? coveragePct((s.activeSec || 0) + (s.idleSec || 0), s.noDataSec || 0) : null,
      openAlerts: alertBy.get(c.organisationId) || 0,
      silent24h: silentBy.get(c.organisationId) || 0,
      outdated: outdatedBy.get(c.organisationId) || 0,
      seatsUsed: seatBy.get(c.organisationId) || 0,
      seatLimit: limitBy.get(c.organisationId) ?? null,
    };
  }));
}

// Pure: the email.
export function renderOpsSummary(rows, date, portalUrl = '') {
  const pct = (v) => (v == null ? '-' : `${v}%`);
  const seats = (r) => (r.seatLimit != null ? `${r.seatsUsed}/${r.seatLimit}` : `${r.seatsUsed}`);
  const needCall = rows.filter((r) => r.low || r.silent24h > 0);
  const subject = `Daily operations summary ${date}: ${needCall.length} compan${needCall.length === 1 ? 'y needs' : 'ies need'} attention`;
  const head = ['Company', 'Coverage now', 'Data yesterday', 'Open alerts', 'Silent 24h+', 'Outdated agents', 'Seats'];
  const cells = (r) => [r.name, pct(r.coverageNow), pct(r.coverageYesterday), r.openAlerts, r.silent24h, r.outdated, seats(r)];
  const text = [
    `Techlogic Productivity, ${date}. Worst first. Coverage now matches the provider dashboard.`, '',
    head.join(' | '),
    ...rows.map((r) => cells(r).join(' | ')), '',
    portalUrl ? `Provider dashboard: ${portalUrl}/portal` : '',
  ].join('\n');
  const html = `<!doctype html><html><body style="font-family:Segoe UI,Arial,sans-serif;color:#1f2937;background:#f4f6f8;margin:0;padding:24px">
<div style="max-width:760px;margin:0 auto;background:#fff;border-radius:8px;overflow:hidden">
<div style="background:#0f766e;color:#fff;padding:14px 20px;font-weight:600">Daily operations summary, ${esc(date)}</div>
<div style="padding:16px 20px"><p style="margin:0 0 12px;font-size:13px;color:#4b5563">Worst first. Red rows are below 90% coverage or have PCs silent for over 24 hours. Coverage now is the same figure as the provider dashboard.</p>
<table style="width:100%;border-collapse:collapse;font-size:13px"><tr>${head.map((h) => `<th style="text-align:left;padding:6px;border-bottom:1px solid #e5e7eb;color:#6b7280">${h}</th>`).join('')}</tr>
${rows.map((r) => `<tr style="${r.low || r.silent24h ? 'background:#fef2f2' : ''}">${cells(r).map((c) => `<td style="padding:6px;border-bottom:1px solid #f3f4f6">${esc(c)}</td>`).join('')}</tr>`).join('')}
</table>${portalUrl ? `<p style="margin:16px 0 0"><a href="${esc(portalUrl)}/portal" style="color:#0f766e">Open the provider dashboard</a></p>` : ''}</div></div></body></html>`;
  return { subject, text, html };
}

// Job tick (every 15 min). Sends once per UK working day after 08:30.
export async function runOpsSummary({ now = new Date() } = {}) {
  const date = dueDate(now);
  if (!date) return { sent: false, reason: 'not due' };
  const to = process.env.OPS_SUMMARY_EMAIL || process.env.PROVIDER_ALERT_EMAIL || process.env.TECHLOGIC_SUPPORT_EMAIL;
  if (!to) return { sent: false, reason: 'no OPS_SUMMARY_EMAIL / PROVIDER_ALERT_EMAIL set' };
  const already = await prisma.emailLog.findFirst({ where: { template: 'ops-summary', subject: { contains: date } }, select: { id: true } });
  if (already) return { sent: false, reason: 'already sent' };
  const rows = await buildOpsSummary(now);
  const mail = renderOpsSummary(rows, date, String(process.env.PORTAL_URL || process.env.FRONTEND_URL || '').replace(/\/+$/, ''));
  const r = await sendEmail({ to: to.split(',').map((s) => s.trim()), ...mail, tags: ['ops-summary'], template: 'ops-summary', idempotencyKey: `ops-summary:${date}` });
  return { sent: r.mode === 'queued' || r.mode === 'logmode', companies: rows.length, mode: r.mode };
}
