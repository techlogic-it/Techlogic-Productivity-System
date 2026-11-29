// Live presence per person (stories C4, C5): Active, Idle, Locked, Signed
// out, Offline or Not reporting, with the time it started. Combines the
// device health state (D2), the session state in the last heartbeat (D1) and
// the person's latest session event (C1), whichever is newest.

export const NOT_REPORTING = new Set(['SILENT', 'NEVER_REPORTED', 'NOT_MONITORED']);
const OFF_STATES = new Set(['OFFLINE_EXPECTED', 'STALE', 'DISABLED', 'RETIRED']);
const EVENT_STATE = { LOCK: 'locked', UNLOCK: 'active', LOGIN: 'active', WAKE: 'active', REMOTE_CONNECT: 'active', LOGOUT: 'signed_out', SHUTDOWN: 'off', SLEEP: 'off', AGENT_STOP: 'off' };
const LABEL = { active: 'Active', idle: 'Idle', locked: 'Locked', signed_out: 'Signed out', off: 'Offline' };

// Pure. health: { healthState, healthStateSince, sessionState,
// sessionStateSince, lastHeartbeatAt } | null; lastSession: { type, at } | null.
// Returns { status, key, since }.
export function liveStatus(health, lastSession = null) {
  if (!health || !health.healthState) return { status: 'Not reporting', key: 'not_reporting', since: null };
  if (NOT_REPORTING.has(health.healthState)) return { status: 'Not reporting', key: 'not_reporting', since: health.healthStateSince ?? null };

  const hbAt = health.lastHeartbeatAt ? new Date(health.lastHeartbeatAt).getTime() : 0;
  const evAt = lastSession?.at ? new Date(lastSession.at).getTime() : 0;
  let session = null, since = null;
  if (lastSession && EVENT_STATE[lastSession.type] && evAt >= hbAt) { session = EVENT_STATE[lastSession.type]; since = new Date(evAt); }
  else if (health.sessionState) { session = health.sessionState; since = health.sessionStateSince ?? health.lastHeartbeatAt ?? null; }

  if (OFF_STATES.has(health.healthState)) {
    if (session === 'signed_out') return { status: 'Signed out', key: 'signed_out', since };
    return { status: 'Offline', key: 'off', since: health.healthStateSince ?? since };
  }
  if (!session) return { status: 'Active', key: 'active', since: health.healthStateSince ?? null };
  return { status: LABEL[session] || 'Active', key: session, since };
}

// Latest session event per employee in the last two days.
export async function latestSessionByEmployee(prisma, employeeIds) {
  if (!employeeIds.length) return new Map();
  const rows = await prisma.$queryRaw`
    SELECT DISTINCT ON ("employeeId") "employeeId", "type"::text AS type, "occurredAt" AS at
    FROM "SessionEvent" WHERE "employeeId" = ANY(${employeeIds}::text[]) AND "occurredAt" > now() - interval '2 days'
    ORDER BY "employeeId", "occurredAt" DESC`;
  return new Map(rows.map((r) => [r.employeeId, { type: r.type, at: r.at }]));
}
