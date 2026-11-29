// Server liveness monitor (story D2). Every 5 minutes, works out each
// device's health state from its heartbeat (D1), its last session event (C1)
// and the person's working hours, so a PC that stops reporting when it should
// be working is noticed within 35 minutes, and evenings, weekends and clean
// sign-outs never raise false alarms.
//
// States (epic D):
//   HEALTHY           heartbeat (or upload) in the last 15 min, agent reports OK
//   DEGRADED          contact in the last 15 min but the agent reports a problem
//   OFFLINE_EXPECTED  last event was a clean LOGOUT / SHUTDOWN / SLEEP / AGENT_STOP,
//                     or it is outside the person's working hours
//   SILENT            no contact for 30+ min in working hours, no clean stop
//   NOT_MONITORED     agent reports seat limit / removed user
//   NEVER_REPORTED    enrolled 2+ h ago, never any contact, in working hours
//   STALE             no contact for 7+ days
//   DISABLED, RETIRED set by an admin or the uninstaller

import prisma from '../prisma.js';
import { getMonitoringSettings, applyGroupOverrides } from './monitoring-rollup.js';
import { loadQuiet, isQuiet, quietEndedFor } from './snooze.js';

export const HEALTH_STATES = ['HEALTHY', 'DEGRADED', 'OFFLINE_EXPECTED', 'SILENT', 'NOT_MONITORED', 'NEVER_REPORTED', 'STALE', 'DISABLED', 'RETIRED'];
export const ALERTING_STATES = new Set(['SILENT', 'DEGRADED', 'NOT_MONITORED', 'NEVER_REPORTED']);
const CLEAN_STOPS = new Set(['LOGOUT', 'SHUTDOWN', 'SLEEP', 'AGENT_STOP']);

const MIN = 60_000;
export const LIMITS = { healthyMs: 15 * MIN, silentMs: 30 * MIN, neverReportedMs: 120 * MIN, staleMs: 7 * 24 * 60 * MIN };

const WEEKDAY = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

// Is `now` inside office hours on a working day, in the office's timezone?
export function isWorkingTime(office, now = new Date()) {
  const tz = office?.timezone || 'Europe/London';
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  }
  const v = (t) => parts.find((p) => p.type === t)?.value;
  const day = WEEKDAY[v('weekday')];
  const days = new Set(String(office?.workingDays || '1,2,3,4,5').split(',').map((s) => Number(s.trim())));
  if (!days.has(day)) return false;
  const minutes = Number(v('hour')) * 60 + Number(v('minute'));
  const toMin = (s, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(s || d); return Number(m[1]) * 60 + Number(m[2]); };
  return minutes >= toMin(office?.officeStart, '08:00') && minutes < toMin(office?.officeEnd, '18:00');
}

// Pure classification of one device. d = { status, reportedState,
// lastHeartbeatAt, lastSeenAt, enrolledAt, lastSession: { type, at } | null,
// working (bool), previous (state | null), quiet (D9: snoozed or company
// holiday), quietEndedAt (D9: ms when the latest snooze ended) }.
export function classifyDevice(d, now = new Date()) {
  if (d.status === 'DISABLED') return 'DISABLED';
  if (d.status === 'RETIRED') return 'RETIRED';

  const contacts = [d.lastHeartbeatAt, d.lastSeenAt].filter(Boolean).map((t) => new Date(t).getTime());
  const lastContact = contacts.length ? Math.max(...contacts) : null;

  if (lastContact == null) {
    const age = now - new Date(d.enrolledAt);
    if (d.quiet) return 'OFFLINE_EXPECTED'; // D9
    return age >= LIMITS.neverReportedMs && d.working ? 'NEVER_REPORTED' : (d.previous === 'NEVER_REPORTED' ? 'NEVER_REPORTED' : 'OFFLINE_EXPECTED');
  }
  const since = now - lastContact;
  // D9: a snoozed device (or one on a company holiday) that is not reporting
  // is expected to be offline, however long it has been.
  if (d.quiet && since >= LIMITS.healthyMs) return 'OFFLINE_EXPECTED';
  // D9: the stale clock restarts when a snooze ends, so a PC still silent
  // after a week's leave alerts instead of quietly going STALE.
  const staleSince = d.quietEndedAt ? Math.min(since, now - d.quietEndedAt) : since;
  if (staleSince >= LIMITS.staleMs) return 'STALE';

  if (since < LIMITS.healthyMs) {
    if (d.reportedState === 'NOT_MONITORED') return 'NOT_MONITORED';
    if (d.reportedState === 'DEGRADED') return 'DEGRADED';
    return 'HEALTHY';
  }

  // No contact for 15+ minutes.
  if (d.lastSession && CLEAN_STOPS.has(d.lastSession.type)) return 'OFFLINE_EXPECTED';
  if (!d.working) return 'OFFLINE_EXPECTED';
  if (since >= LIMITS.silentMs) return 'SILENT';
  // 15 to 30 minutes in working hours: grace period, keep the previous state.
  return d.previous && d.previous !== 'OFFLINE_EXPECTED' ? d.previous : 'HEALTHY';
}

// ── Change listeners (the alert engine, E2, subscribes) ───────────────────────
const listeners = [];
export function onHealthStateChange(fn) { listeners.push(fn); }

// ── The job ──────────────────────────────────────────────────────────────────

export async function runLivenessMonitor({ now = new Date() } = {}) {
  // Runs inside runJob('health') (G7), which guarantees one runner.
  const started = Date.now();
  {
    const devices = await prisma.monitoredDevice.findMany({
      where: { organisationId: { not: null } },
      select: {
        id: true, organisationId: true, status: true, enrolledAt: true, lastSeenAt: true, deviceName: true,
        owner: { select: { id: true, groupId: true, displayName: true } },
        health: { select: { lastHeartbeatAt: true, reportedState: true, healthState: true, lastErrorType: true } },
      },
    });
    if (devices.length === 0) return { devices: 0, changes: 0, states: {}, ms: Date.now() - started };
    const ids = devices.map((d) => d.id);

    // Last session event per device in the last 7 days (one query).
    const since = new Date(now.getTime() - LIMITS.staleMs);
    const sessions = await prisma.$queryRaw`
      SELECT DISTINCT ON ("deviceId") "deviceId", "type"::text AS type, "occurredAt" AS at
      FROM "SessionEvent" WHERE "occurredAt" > ${since}
      ORDER BY "deviceId", "occurredAt" DESC`;
    const lastSession = new Map(sessions.map((s) => [s.deviceId, { type: s.type, at: s.at }]));

    // Person per device: owner, else the most recently active primary user.
    const people = await prisma.monitoredEmployee.findMany({
      where: { primaryDeviceId: { in: ids }, isActive: true },
      select: { id: true, groupId: true, displayName: true, primaryDeviceId: true, updatedAt: true },
      orderBy: { updatedAt: 'desc' },
    });
    const personByDevice = new Map();
    for (const p of people) if (!personByDevice.has(p.primaryDeviceId)) personByDevice.set(p.primaryDeviceId, p);

    // Office hours: company settings with team overrides.
    const orgIds = [...new Set(devices.map((d) => d.organisationId))];
    const settings = new Map();
    for (const orgId of orgIds) settings.set(orgId, await getMonitoringSettings(orgId));
    // D9: snoozed people and devices, and companies on a bank holiday, are
    // treated as outside working hours (OFFLINE_EXPECTED, no alerts).
    const quiet = await loadQuiet(orgIds.map((id) => ({ id, timezone: settings.get(id)?.timezone, bankHolidays: settings.get(id)?.bankHolidays })), now);
    const groups = new Map((await prisma.group.findMany({
      where: { organisationId: { in: orgIds } },
      select: { id: true, officeStart: true, officeEnd: true, workingDays: true },
    })).map((g) => [g.id, g]));

    const changes = [];
    const states = {}; // D7: devices per state after this run, for the platform check
    for (const d of devices) {
      const person = d.owner ?? personByDevice.get(d.id) ?? null;
      const office = applyGroupOverrides(settings.get(d.organisationId), person?.groupId ? groups.get(person.groupId) : null);
      const previous = d.health?.healthState ?? null;
      const state = classifyDevice({
        status: d.status,
        reportedState: d.health?.reportedState,
        lastHeartbeatAt: d.health?.lastHeartbeatAt,
        lastSeenAt: d.lastSeenAt,
        enrolledAt: d.enrolledAt,
        lastSession: lastSession.get(d.id) ?? null,
        working: isWorkingTime(office, now),
        quiet: isQuiet(quiet, { organisationId: d.organisationId, deviceId: d.id, employeeId: person?.id }),
        quietEndedAt: quietEndedFor(quiet, { deviceId: d.id, employeeId: person?.id }),
        previous,
      }, now);
      states[state] = (states[state] || 0) + 1;
      if (state !== previous) changes.push({ device: d, person, previous, state, office });
    }

    for (const c of changes) {
      const { device: d, previous, state } = c;
      await prisma.$transaction([
        prisma.deviceHealth.upsert({
          where: { deviceId: d.id },
          create: { deviceId: d.id, organisationId: d.organisationId, healthState: state, healthStateSince: now },
          update: { healthState: state, healthStateSince: now },
        }),
        prisma.deviceHealthEvent.create({
          data: { deviceId: d.id, organisationId: d.organisationId, at: now, source: 'monitor', state, detail: { previous, lastErrorType: d.health?.lastErrorType ?? null } },
        }),
      ]);
      for (const fn of listeners) {
        try { await fn({ ...c, now }); } catch (e) { console.error(`[liveness] listener failed for device ${d.id}: ${e.message}`); }
      }
    }
    const ms = Date.now() - started;
    if (changes.length) console.log(`[liveness] ${devices.length} device(s), ${changes.length} state change(s) in ${ms} ms`);
    return { devices: devices.length, changes: changes.length, states, ms };
  }
}

// Devices per state for a company (D5 nav badge, D6 provider view).
export async function healthCounts(organisationId = null) {
  const rows = await prisma.deviceHealth.groupBy({
    by: ['organisationId', 'healthState'],
    where: organisationId ? { organisationId } : {},
    _count: { _all: true },
  });
  return rows.map((r) => ({ organisationId: r.organisationId, state: r.healthState, count: r._count._all }));
}
