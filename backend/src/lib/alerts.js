// Alert rules engine (story E2). Turns health changes (D2), seat usage,
// storage health and clock skew into Alert rows and immediate emails.
// Lifecycle details (re-notify, recovery email, grouping, caps, digests)
// are in E3.
//
// Rules come from DEFAULT_RULES (the epic E table) with per-company
// overrides in AlertRule; companies can change thresholds and turn rules off,
// except PLATFORM_INCIDENT (Techlogic only).

import prisma from '../prisma.js';
import { sendEmail } from './email.js';
import { renderAlert } from './alert-templates.js';
import { getMonitoringSettings } from './monitoring-rollup.js';
import { isSnoozed as snoozeCheck } from './snooze.js';
import { coverageOverview } from './coverage.js';
import { parseRoles, defaultRoles, pickUserRecipients, CRITICAL_TYPES, unsubscribeUrl } from './notification-prefs.js';
import { checkNoSignIn } from './attendance-alerts.js';
import { checkInactivity } from './inactivity-alerts.js';
import { wantsChat, postAlertToChat } from './chat-webhooks.js';

export const DEFAULT_RULES = Object.freeze({
  AGENT_SILENT: { recipients: ['admins', 'support'], timing: 'immediate', renotifyHours: 4 },
  AGENT_NEVER_REPORTED: { recipients: ['admins', 'support'], timing: 'immediate' },
  AGENT_DEGRADED: { recipients: ['admins'], timing: 'digest', thresholdMinutes: 60 },
  EMPLOYEE_NOT_MONITORED: { recipients: ['admins'], timing: 'immediate' }, // sent by G2 (not-monitored.js)
  SEAT_LIMIT_NEAR: { recipients: ['admins', 'account_owner'], timing: 'immediate', thresholdPct: 90 },
  SEAT_LIMIT_REACHED: { recipients: ['admins', 'account_owner'], timing: 'immediate', thresholdPct: 100 },
  STORAGE_FAILURE: { recipients: ['support', 'admins'], timing: 'immediate' },
  AGENT_OUTDATED: { recipients: ['support'], timing: 'weekly' }, // fed by F5
  CLOCK_SKEW: { recipients: ['admins'], timing: 'digest', thresholdSec: 600 },
  COMPANY_COVERAGE_LOW: { recipients: ['support', 'admins'], timing: 'daily', thresholdPct: 90 }, // fed by D6
  PLATFORM_INCIDENT: { recipients: ['oncall'], timing: 'immediate', locked: true }, // fed by D7
  DEVICE_RECOVERED: { recipients: ['same'], timing: 'immediate' },
  // C6: optional, off until a company turns it on. Department managers (their
  // department only) and admins by default.
  NO_SIGN_IN_BY: { recipients: ['admins'], timing: 'immediate', time: '10:00', days: '1,2,3,4,5', defaultOff: true, roles: ['ORG_ADMIN', 'GROUP_ADMIN'] },
  // PT-112: optional, off until a company turns it on. Away or locked longer
  // than thresholdMinutes during office hours.
  INACTIVE_TOO_LONG: { recipients: ['admins'], timing: 'immediate', thresholdMinutes: 90, defaultOff: true, roles: ['ORG_ADMIN', 'GROUP_ADMIN'] },
});

// Health state -> alert type opened while the device is in that state.
export const STATE_ALERT = Object.freeze({ SILENT: 'AGENT_SILENT', NEVER_REPORTED: 'AGENT_NEVER_REPORTED' });
// Device alert types that close when the device is fine again.
export const DEVICE_ALERT_TYPES = ['AGENT_SILENT', 'AGENT_NEVER_REPORTED', 'AGENT_DEGRADED', 'CLOCK_SKEW'];
const RESOLVING_STATES = new Set(['HEALTHY', 'OFFLINE_EXPECTED', 'DISABLED', 'RETIRED', 'STALE']);

// Effective rule = default + company override row.
export function mergeRule(type, row) {
  const base = DEFAULT_RULES[type];
  if (!base) return null;
  if (!row || base.locked) return { type, enabled: !base.defaultOff, ...base, roles: defaultRoles(base), extraRecipients: [] };
  const roles = row.roles != null && row.roles !== '' ? parseRoles(row.roles) : defaultRoles(base); // E4
  return {
    type,
    ...base,
    enabled: row.enabled,
    ...(row.threshold && typeof row.threshold === 'object' ? row.threshold : {}),
    roles,
    extraRecipients: String(row.extraRecipients || '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

export async function rulesFor(organisationId) {
  const rows = organisationId ? await prisma.alertRule.findMany({ where: { organisationId } }) : [];
  const byType = new Map(rows.map((r) => [r.type, r]));
  return Object.fromEntries(Object.keys(DEFAULT_RULES).map((t) => [t, mergeRule(t, byType.get(t))]));
}

// Who gets an email for a rule. Pure: inputs are already loaded.
// admins: emails of the company users picked for this alert (E4: by role,
// department and opt-out). support: PROVIDER_ALERT_EMAIL (E4), else the
// older TECHLOGIC_SUPPORT_EMAIL. account_owner: the company's own account
// owner, else TECHLOGIC_ACCOUNTS_EMAIL.
export function resolveRecipients(rule, { admins = [], accountOwner = null, env = process.env } = {}) {
  const out = [];
  const support = env.PROVIDER_ALERT_EMAIL || env.TECHLOGIC_SUPPORT_EMAIL;
  for (const r of rule.recipients) {
    if (r === 'admins') out.push(...admins);
    if (r === 'support' && support) out.push(support);
    if (r === 'account_owner' && (accountOwner || env.TECHLOGIC_ACCOUNTS_EMAIL)) out.push(accountOwner || env.TECHLOGIC_ACCOUNTS_EMAIL);
    if (r === 'oncall' && (env.TECHLOGIC_ONCALL_EMAIL || env.TECHLOGIC_SUPPORT_EMAIL)) out.push(env.TECHLOGIC_ONCALL_EMAIL || env.TECHLOGIC_SUPPORT_EMAIL);
  }
  out.push(...(rule.extraRecipients || []));
  return [...new Set(out.map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

// E4: the company users who should get this alert, with their ids (for the
// per-user unsubscribe link).
export async function alertUserRecipients(alert, rule) {
  if (!alert.organisationId || !rule?.roles?.length) return [];
  const users = await prisma.portalUser.findMany({
    where: { organisationId: alert.organisationId, role: { in: rule.roles }, isActive: true },
    select: { id: true, email: true, role: true, groupId: true },
  });
  if (!users.length) return [];
  const [optOuts, alertGroupId] = await Promise.all([
    CRITICAL_TYPES.has(alert.type) ? [] : prisma.notificationOptOut.findMany({ where: { portalUserId: { in: users.map((u) => u.id) }, type: alert.type }, select: { portalUserId: true } }),
    alertDepartment(alert),
  ]);
  return pickUserRecipients(users, { roles: rule.roles, alertGroupId, optedOut: new Set(optOuts.map((o) => o.portalUserId)), type: alert.type });
}

// Department of the person (or the device's owner) an alert is about.
async function alertDepartment(alert) {
  if (alert.employeeId) {
    const e = await prisma.monitoredEmployee.findUnique({ where: { id: alert.employeeId }, select: { groupId: true } });
    if (e?.groupId) return e.groupId;
  }
  if (alert.deviceId) {
    const d = await prisma.monitoredDevice.findUnique({ where: { id: alert.deviceId }, select: { owner: { select: { groupId: true } }, employees: { select: { groupId: true }, take: 1, orderBy: { updatedAt: 'desc' } } } });
    return d?.owner?.groupId || d?.employees?.[0]?.groupId || null;
  }
  return null;
}

async function accountOwnerEmail(organisationId) {
  if (!organisationId) return null;
  const o = await prisma.organisation.findUnique({ where: { id: organisationId }, select: { accountOwnerEmail: true } });
  return o?.accountOwnerEmail || null;
}

// Emails for an alert (company users by role and department, Techlogic
// addresses, extras). Used by the E3 summary emails too.
export async function alertRecipientEmails(alert, rule) {
  const users = await alertUserRecipients(alert, rule);
  return resolveRecipients(rule, { admins: users.map((u) => u.email), accountOwner: await accountOwnerEmail(alert.organisationId) });
}

// Context for templates: company name/timezone, device, person.
export async function alertContext(alert) {
  const [org, device, person, settings] = await Promise.all([
    alert.organisationId ? prisma.organisation.findUnique({ where: { id: alert.organisationId }, select: { name: true, seatLimit: true } }) : null,
    alert.deviceId ? prisma.monitoredDevice.findUnique({ where: { id: alert.deviceId }, select: { id: true, deviceName: true, lastSeenAt: true, enrolledAt: true, health: { select: { lastHeartbeatAt: true, lastErrorType: true, healthStateSince: true, clockSkewSec: true } } } }) : null,
    alert.employeeId ? prisma.monitoredEmployee.findUnique({ where: { id: alert.employeeId }, select: { displayName: true, upn: true, localAccountKey: true } }) : null,
    alert.organisationId ? getMonitoringSettings(alert.organisationId) : null,
  ]);
  const d = alert.details || {};
  return {
    company: { name: org?.name || 'Your company' },
    timezone: settings?.timezone || 'Europe/London',
    device: device ? { id: device.id, name: device.deviceName } : null,
    person: person ? { name: person.displayName || person.upn || person.localAccountKey } : null,
    lastSeenAt: device ? [device.lastSeenAt, device.health?.lastHeartbeatAt].filter(Boolean).sort((a, b) => b - a)[0] : null,
    enrolledAt: device?.enrolledAt,
    since: device?.health?.healthStateSince,
    lastErrorType: device?.health?.lastErrorType,
    used: d.used, limit: d.limit ?? org?.seatLimit, reason: d.reason, count: d.count,
    details: { ...d, clockSkewSec: d.clockSkewSec ?? device?.health?.clockSkewSec },
  };
}

// Email one alert now. Idempotent per (alert, notification number).
// E4: each company user gets their own copy with a one-click unsubscribe
// link for this rule (none for critical rules); Techlogic and extra
// addresses share one copy.
export async function notifyAlert(alert, { type = alert.type, now = new Date(), rule } = {}) {
  const r = rule || (await rulesFor(alert.organisationId))[alert.type];
  const users = await alertUserRecipients(alert, r);
  const recipients = resolveRecipients(r, { admins: users.map((u) => u.email), accountOwner: await accountOwnerEmail(alert.organisationId) });
  // E10: chosen alert types also go to the Techlogic Teams/Slack channel,
  // even when no email address is configured.
  if (type !== 'DEVICE_RECOVERED' && wantsChat(alert.type)) {
    const c = await alertContext(alert);
    const base = String(process.env.PORTAL_URL || process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    await postAlertToChat(alert, renderAlert(type, { ...c, now }), { company: alert.organisationId ? c.company?.name : null, url: base ? `${base}/portal/alerts` : null });
  }
  if (!recipients.length) return { sent: false, reason: 'no recipients' };
  const ctx = await alertContext(alert);
  const n = type === 'DEVICE_RECOVERED' ? 'recovered' : alert.notifyCount + 1;
  const base = { tags: ['alert', type], template: `alert:${type}`, alertId: alert.id, organisationId: alert.organisationId };
  const canUnsub = !CRITICAL_TYPES.has(alert.type);
  const userEmails = new Set(users.map((u) => u.email.trim().toLowerCase()));
  let mode = 'skipped';
  for (const u of users) {
    const mail = renderAlert(type, { ...ctx, now, unsubscribeUrl: canUnsub ? unsubscribeUrl(u.id, alert.type) : null });
    mode = (await sendEmail({ to: u.email, ...mail, ...base, idempotencyKey: `alert:${alert.id}:${n}:${u.id}` })).mode;
  }
  const others = recipients.filter((e) => !userEmails.has(e));
  if (others.length) {
    const mail = renderAlert(type, { ...ctx, now });
    mode = (await sendEmail({ to: others, ...mail, ...base, idempotencyKey: `alert:${alert.id}:${n}` })).mode;
  }
  if (type !== 'DEVICE_RECOVERED') {
    await prisma.alert.update({ where: { id: alert.id }, data: { lastNotifiedAt: now, notifyCount: { increment: 1 } } });
  }
  return { sent: true, recipients, mode };
}

// Hook for E3 (grouping / caps). Default: send straight away.
let dispatcher = (alert, opts) => notifyAlert(alert, opts);
export function setDispatcher(fn) { dispatcher = fn; }

// Opens an alert unless the rule is off or one is already open for the same
// company/device/type. Returns the alert (new or existing) or null.
export async function openAlert({ organisationId, type, deviceId = null, employeeId = null, details = {}, now = new Date() }) {
  const rule = (await rulesFor(organisationId))[type];
  if (!rule || !rule.enabled) return null;
  if ((employeeId || deviceId) && (await isSnoozed({ organisationId, employeeId, deviceId }, now))) return null;
  // A person-level alert (no device, C6) is one per person, not one per company.
  const existing = await prisma.alert.findFirst({ where: { organisationId, type, deviceId, ...(deviceId ? {} : employeeId ? { employeeId } : {}), state: { in: ['OPEN', 'ACKNOWLEDGED'] } } });
  if (existing) return existing;
  const alert = await prisma.alert.create({
    data: { organisationId, type, deviceId, employeeId, state: 'OPEN', firstSeenAt: now, details },
  });
  console.log(`[alerts] opened ${type} for ${deviceId ? `device ${deviceId}` : `company ${organisationId}`}`);
  if (rule.timing === 'immediate') {
    try { await dispatcher(alert, { now, rule }); } catch (e) { console.error(`[alerts] notify failed for ${alert.id}: ${e.message}`); }
  }
  return alert;
}

// Resolves open alerts; returns them (E3 sends DEVICE_RECOVERED).
let onResolved = async () => {};
export function setResolvedHandler(fn) { onResolved = fn; }

export async function resolveAlerts({ organisationId, deviceId = null, types, now = new Date() }) {
  const open = await prisma.alert.findMany({ where: { organisationId, deviceId, type: { in: types }, state: { in: ['OPEN', 'ACKNOWLEDGED'] } } });
  if (!open.length) return [];
  await prisma.alert.updateMany({ where: { id: { in: open.map((a) => a.id) } }, data: { state: 'RESOLVED', resolvedAt: now } });
  for (const a of open) {
    console.log(`[alerts] resolved ${a.type} ${a.id}`);
    try { await onResolved({ ...a, state: 'RESOLVED', resolvedAt: now }, { now }); } catch (e) { console.error(`[alerts] resolve handler failed for ${a.id}: ${e.message}`); }
  }
  return open;
}

// D9: no alerts for a snoozed person or device, or on a company holiday.
// Fails open: if the check itself errors, the alert still goes out.
async function isSnoozed(target, now) {
  try { return await snoozeCheck(target, now); } catch (e) {
    console.error(`[alerts] snooze check failed, alerting anyway: ${e.message}`);
    return false;
  }
}

// D2 listener: device health state changed.
export async function handleHealthChange({ device, person, state, now = new Date() }) {
  const organisationId = device.organisationId;
  if (STATE_ALERT[state]) {
    await openAlert({ organisationId, type: STATE_ALERT[state], deviceId: device.id, employeeId: person?.id ?? null, details: { state }, now });
  }
  if (RESOLVING_STATES.has(state)) {
    await resolveAlerts({ organisationId, deviceId: device.id, types: DEVICE_ALERT_TYPES, now });
  } else if (state !== 'DEGRADED') {
    await resolveAlerts({ organisationId, deviceId: device.id, types: ['AGENT_DEGRADED'], now });
  }
}

// Pure: which seat alerts apply at this usage.
export function seatAlertState(used, limit, rules) {
  if (limit == null || limit <= 0) return { near: false, reached: false };
  const pct = (used / limit) * 100;
  const reached = pct >= (rules.SEAT_LIMIT_REACHED?.thresholdPct ?? 100);
  return { reached, near: !reached && pct >= (rules.SEAT_LIMIT_NEAR?.thresholdPct ?? 90) };
}

// Periodic checks (every 5 min, after the liveness monitor): conditions that
// are not single state changes.
export async function runAlertChecks({ now = new Date() } = {}) {
  const orgs = await prisma.organisation.findMany({ where: { status: 'ACTIVE' }, select: { id: true, seatLimit: true } });
  // D6: coverage per company, for COMPANY_COVERAGE_LOW (shown on the Alerts
  // page; emailed by the daily summaries, not immediately).
  let coverage = new Map();
  try { coverage = new Map((await coverageOverview({}, now)).map((c) => [c.organisationId, c])); } catch (e) { console.error(`[alerts] coverage check failed: ${e.message}`); }
  for (const org of orgs) {
    const rules = await rulesFor(org.id);

    // C6: optional "not signed in by" alert.
    if (rules.NO_SIGN_IN_BY?.enabled) {
      try { await checkNoSignIn({ org, rule: rules.NO_SIGN_IN_BY, now, openAlert }); } catch (e) { console.error(`[alerts] no-sign-in check failed for ${org.id}: ${e.message}`); }
    }

    // PT-112: optional "inactive too long" alert.
    if (rules.INACTIVE_TOO_LONG?.enabled) {
      try { await checkInactivity({ org, rule: rules.INACTIVE_TOO_LONG, now, openAlert }); } catch (e) { console.error(`[alerts] inactivity check failed for ${org.id}: ${e.message}`); }
    }

    const cov = coverage.get(org.id);
    if (cov) {
      const threshold = rules.COMPANY_COVERAGE_LOW?.thresholdPct ?? 90;
      if (cov.workingDay && cov.coveragePct != null && cov.coveragePct < threshold) {
        await openAlert({ organisationId: org.id, type: 'COMPANY_COVERAGE_LOW', details: { coveragePct: cov.coveragePct, expected: cov.expected, notReporting: cov.notReporting }, now });
      } else if (cov.coveragePct == null || cov.coveragePct >= threshold) {
        await resolveAlerts({ organisationId: org.id, types: ['COMPANY_COVERAGE_LOW'], now });
      }
    }

    // Seats: one alert per threshold crossing; closes when usage drops.
    if (org.seatLimit != null) {
      const used = await prisma.monitoredEmployee.count({ where: { organisationId: org.id, isActive: true } });
      const s = seatAlertState(used, org.seatLimit, rules);
      for (const [type, on] of [['SEAT_LIMIT_REACHED', s.reached], ['SEAT_LIMIT_NEAR', s.near]]) {
        if (on) await openAlert({ organisationId: org.id, type, details: { used, limit: org.seatLimit }, now });
        else await resolveAlerts({ organisationId: org.id, types: [type], now });
      }
    }

    // Screenshot storage errors.
    const broken = await prisma.orgStorage.findFirst({ where: { organisationId: org.id, lastError: { not: null } }, select: { lastError: true } });
    if (broken) await openAlert({ organisationId: org.id, type: 'STORAGE_FAILURE', details: { error: broken.lastError }, now });
    else await resolveAlerts({ organisationId: org.id, types: ['STORAGE_FAILURE'], now });

    // Devices degraded for longer than the threshold, and clock skew.
    const minutes = rules.AGENT_DEGRADED?.thresholdMinutes ?? 60;
    const health = await prisma.deviceHealth.findMany({
      where: { organisationId: org.id },
      select: { deviceId: true, healthState: true, healthStateSince: true, clockSkewSec: true, device: { select: { ownerEmployeeId: true } } },
    });
    for (const h of health) {
      if (h.healthState === 'DEGRADED' && h.healthStateSince && now - h.healthStateSince >= minutes * 60_000) {
        await openAlert({ organisationId: org.id, type: 'AGENT_DEGRADED', deviceId: h.deviceId, employeeId: h.device?.ownerEmployeeId ?? null, now });
      }
      const skewLimit = rules.CLOCK_SKEW?.thresholdSec ?? 600;
      if (h.clockSkewSec != null && Math.abs(h.clockSkewSec) > skewLimit) {
        await openAlert({ organisationId: org.id, type: 'CLOCK_SKEW', deviceId: h.deviceId, details: { clockSkewSec: h.clockSkewSec }, now });
      } else if (h.clockSkewSec != null) {
        await resolveAlerts({ organisationId: org.id, deviceId: h.deviceId, types: ['CLOCK_SKEW'], now });
      }
    }
  }
  return { companies: orgs.length };
}
