// Session events from the agent (stories C1, C2): sign-in/out, lock, sleep,
// shutdown, remote sessions and agent start/stop. Validated per event, so one
// bad event never costs the rest of the batch.

export const SESSION_EVENT_TYPES = Object.freeze([
  'LOGIN', 'LOGOUT', 'LOCK', 'UNLOCK',
  'SHUTDOWN', 'SLEEP', 'WAKE',
  'REMOTE_CONNECT', 'REMOTE_DISCONNECT',
  'AGENT_START', 'AGENT_STOP',
]);
const TYPES = new Set(SESSION_EVENT_TYPES);

// Accept events up to this far in the future (PC clock slightly ahead).
export const MAX_FUTURE_MS = 24 * 3600 * 1000;

// Returns { valid: [{ type, occurredAt: Date, clientEventId }], rejected: [{ index, clientEventId, reason }] }.
// maxAgeDays: events older than retention would be deleted at once, so refuse them.
export function validateSessionEvents(list, { now = new Date(), maxAgeDays = 90, skewMs = 0 } = {}) {
  const valid = [];
  const rejected = [];
  if (!Array.isArray(list)) return { valid, rejected };
  const oldest = now.getTime() - maxAgeDays * 86400_000;
  list.forEach((s, index) => {
    const clientEventId = typeof s?.clientEventId === 'string' ? s.clientEventId : null;
    const reject = (reason) => rejected.push({ index, clientEventId, reason });
    if (!clientEventId || clientEventId.length > 100) return reject('missing or invalid clientEventId');
    if (!TYPES.has(s.type)) return reject(`unknown type ${JSON.stringify(String(s.type ?? '')).slice(0, 40)}`);
    const at = new Date(new Date(s.occurredAt).getTime() + skewMs); // B6: corrected to real time
    if (!s.occurredAt || Number.isNaN(at.getTime())) return reject('missing or invalid occurredAt');
    if (at.getTime() > now.getTime() + MAX_FUTURE_MS) return reject('occurredAt is in the future');
    if (at.getTime() < oldest) return reject('occurredAt is older than the retention period');
    valid.push({ type: s.type, occurredAt: at, clientEventId });
  });
  return { valid, rejected };
}
