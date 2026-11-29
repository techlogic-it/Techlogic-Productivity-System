// Alert lifecycle, de-duplication and throttling (story E3).
//
//  - New immediate alerts are marked pending and sent by runAlertDispatch,
//    which runs right after every liveness/check pass (every 5 min).
//  - More than 5 new alerts for one company within 10 minutes go out as one
//    summary email.
//  - Hard cap: 20 alert emails per company per hour; the rest wait for the
//    next pass and go out in a summary.
//  - Re-notify at the rule's interval (AGENT_SILENT: 4 h) while OPEN and not
//    acknowledged; acknowledging stops it.
//  - Resolution (E2) sends DEVICE_RECOVERED to the same people, if they were
//    told about the problem.
//  - An open PLATFORM_INCIDENT holds all customer alerts.
//  - Digest-timed rules (AGENT_DEGRADED, CLOCK_SKEW) are sent once a day at
//    09:00 company time as one email.

import prisma from '../prisma.js';
import { DEFAULT_RULES, rulesFor, notifyAlert, setDispatcher, setResolvedHandler, alertContext, resolveRecipients } from './alerts.js';
import { renderSummary } from './alert-templates.js';
import { sendEmail } from './email.js';
import { getMonitoringSettings } from './monitoring-rollup.js';

export const GROUP_THRESHOLD = 5;
export const GROUP_WINDOW_MS = 10 * 60_000;
export const HOURLY_CAP = 20;

// Pure: which pending alerts to send and how, for one company.
// pending: alerts waiting; recentAlertEmails: alert emails in the last 10 min;
// sentLastHour: emails in the last hour.
export function planDispatch(pending, { recentAlertEmails = 0, sentLastHour = 0, held = false } = {}) {
  if (held || pending.length === 0) return { mode: 'wait', alerts: [] };
  const budget = HOURLY_CAP - sentLastHour;
  if (budget <= 0) return { mode: 'wait', alerts: [] };
  if (pending.length + recentAlertEmails > GROUP_THRESHOLD || pending.length > budget) return { mode: 'summary', alerts: pending };
  return { mode: 'individual', alerts: pending };
}

// Pure: is a re-notification due?
export function renotifyDue(alert, rule, now) {
  if (alert.state !== 'OPEN' || alert.acknowledgedAt || !rule?.renotifyHours || !alert.lastNotifiedAt) return false;
  return now - new Date(alert.lastNotifiedAt) >= rule.renotifyHours * 3600_000 - 60_000; // 1 min slack for job timing
}

async function logEmail(organisationId, kind, alertCount, now) {
  await prisma.alertEmailLog.create({ data: { organisationId, kind, alertCount, at: now } });
}

async function summaryRecipients(organisationId, alerts) {
  const rules = await rulesFor(organisationId);
  const admins = (await prisma.portalUser.findMany({ where: { organisationId, role: 'ORG_ADMIN', isActive: true }, select: { email: true } })).map((r) => r.email);
  return [...new Set(alerts.flatMap((a) => resolveRecipients(rules[a.type] || { recipients: ['admins'] }, { admins })))];
}

async function sendSummary(organisationId, alerts, now, kind = 'summary') {
  const ctx = await alertContext({ organisationId });
  const items = [];
  for (const a of alerts) {
    const c = a.deviceId || a.employeeId ? await alertContext(a) : null;
    items.push({ type: a.type, person: c?.person?.name, device: c?.device?.name });
  }
  const to = await summaryRecipients(organisationId, alerts);
  if (!to.length) return;
  const mail = renderSummary(ctx, items);
  await sendEmail({ to, ...mail, tags: ['alert', kind], template: `alert-${kind.split(':')[0]}`, organisationId, idempotencyKey: `alert-${kind}:${organisationId}:${alerts.map((a) => a.id).sort().join(',')}:${alerts.map((a) => a.notifyCount).join(',')}` });
  await prisma.alert.updateMany({ where: { id: { in: alerts.map((a) => a.id) } }, data: { notifyPending: false, lastNotifiedAt: now } });
  for (const a of alerts) await prisma.alert.update({ where: { id: a.id }, data: { notifyCount: { increment: 1 } } });
  await logEmail(organisationId, kind, alerts.length, now);
}

// The dispatch pass. `deps` lets tests replace the senders.
export async function runAlertDispatch({ now = new Date(), deps = {} } = {}) {
  const notify = deps.notify || ((a) => notifyAlert(a, { now }));
  const summary = deps.summary || ((orgId, list) => sendSummary(orgId, list, now));
  const log = deps.log || ((orgId, kind, n) => logEmail(orgId, kind, n, now));

  const incident = await prisma.alert.findFirst({ where: { type: 'PLATFORM_INCIDENT', state: { in: ['OPEN', 'ACKNOWLEDGED'] } }, select: { id: true } });

  // New alerts waiting, plus re-notifications that are due.
  const pending = await prisma.alert.findMany({ where: { notifyPending: true, state: 'OPEN' } });
  const open = await prisma.alert.findMany({ where: { state: 'OPEN', notifyPending: false, acknowledgedAt: null, lastNotifiedAt: { not: null } } });
  const rulesCache = new Map();
  const ruleOf = async (a) => {
    if (!rulesCache.has(a.organisationId)) rulesCache.set(a.organisationId, await rulesFor(a.organisationId));
    return rulesCache.get(a.organisationId)[a.type];
  };
  for (const a of open) if (renotifyDue(a, await ruleOf(a), now)) pending.push(a);

  const byOrg = new Map();
  for (const a of pending) {
    if (!byOrg.has(a.organisationId)) byOrg.set(a.organisationId, []);
    byOrg.get(a.organisationId).push(a);
  }
  let emails = 0;
  for (const [orgId, list] of byOrg) {
    const held = !!incident && list.every((a) => a.type !== 'PLATFORM_INCIDENT');
    const sentLastHour = await prisma.alertEmailLog.count({ where: { organisationId: orgId, at: { gte: new Date(now - 3600_000) } } });
    const recent = await prisma.alertEmailLog.findMany({ where: { organisationId: orgId, kind: 'alert', at: { gte: new Date(now - GROUP_WINDOW_MS) } }, select: { alertCount: true } });
    const plan = planDispatch(list, { recentAlertEmails: recent.reduce((n, r) => n + r.alertCount, 0), sentLastHour, held });
    if (plan.mode === 'summary') {
      await summary(orgId, plan.alerts);
      emails++;
    } else if (plan.mode === 'individual') {
      for (const a of plan.alerts) {
        await notify(a);
        await prisma.alert.update({ where: { id: a.id }, data: { notifyPending: false } });
        await log(orgId, 'alert', 1);
        emails++;
      }
    }
  }
  return { companies: byOrg.size, emails, held: !!incident };
}

// Daily digest of digest-timed alerts at 09:00 company time.
export async function runAlertDigest({ now = new Date() } = {}) {
  const digestTypes = Object.entries(DEFAULT_RULES).filter(([, r]) => r.timing === 'digest').map(([t]) => t);
  const open = await prisma.alert.findMany({ where: { type: { in: digestTypes }, state: 'OPEN', acknowledgedAt: null } });
  const byOrg = new Map();
  for (const a of open) { if (!byOrg.has(a.organisationId)) byOrg.set(a.organisationId, []); byOrg.get(a.organisationId).push(a); }
  let sent = 0;
  for (const [orgId, list] of byOrg) {
    const tz = (await getMonitoringSettings(orgId))?.timezone || 'Europe/London';
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
    const v = (t) => parts.find((p) => p.type === t)?.value;
    if (Number(v('hour')) < 9) continue;
    const today = `${v('year')}-${v('month')}-${v('day')}`;
    const already = await prisma.alertEmailLog.findFirst({ where: { organisationId: orgId, kind: `digest:${today}` } });
    if (already) continue;
    await sendSummary(orgId, list, now, `digest:${today}`);
    sent++;
  }
  return { sent };
}

// Recovery email for alerts people were told about.
async function sendRecovered(alert, { now }) {
  if (!alert.notifyCount) return;
  await notifyAlert(alert, { type: 'DEVICE_RECOVERED', now, rule: (await rulesFor(alert.organisationId))[alert.type] });
  await logEmail(alert.organisationId, 'recovered', 1, now);
}

export function installAlertLifecycle() {
  setDispatcher(async (alert) => { await prisma.alert.update({ where: { id: alert.id }, data: { notifyPending: true } }); });
  setResolvedHandler(sendRecovered);
}

export async function acknowledgeAlert(id, organisationId, portalUserId, now = new Date()) {
  const r = await prisma.alert.updateMany({
    where: { id, organisationId, state: 'OPEN' },
    data: { state: 'ACKNOWLEDGED', acknowledgedAt: now, acknowledgedBy: portalUserId },
  });
  return r.count > 0;
}
