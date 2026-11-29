// Agent heartbeat (story D1): what the agent reports about itself every
// 5 minutes, separately from activity uploads.
import crypto from 'crypto';

const str = (v, max = 200) => (typeof v === 'string' && v.length ? v.slice(0, max) : null);
const int = (v, min = 0, max = 2_147_483_647) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.round(Number(v)))) : null);
const date = (v) => { const d = new Date(v); return v && !Number.isNaN(d.getTime()) ? d : null; };
const bool = (v) => (typeof v === 'boolean' ? v : null);

export const SESSION_STATES = new Set(['active', 'idle', 'locked', 'signed_out']);

// Turns an untrusted heartbeat body into DeviceHealth columns.
export function sanitizeHeartbeat(body, now = new Date()) {
  const b = body && typeof body === 'object' ? body : {};
  const sentAt = date(b.sentAt);
  return {
    agentVersion: str(b.agentVersion, 40),
    osVersion: str(b.osVersion, 100),
    uptimeSec: int(b.uptimeSec),
    processRestarts: int(b.processRestarts) ?? 0,
    sessionState: SESSION_STATES.has(b.sessionState) ? b.sessionState : null,
    lastUploadAt: date(b.lastUploadAt),
    spoolCount: int(b.spoolCount) ?? 0,
    spoolOldestAt: date(b.spoolOldestAt),
    quarantinedCount: int(b.quarantinedCount) ?? 0,
    lastErrorType: str(b.lastErrorType, 60),
    lastErrorMessage: str(b.lastErrorMessage, 300),
    lastErrorAt: date(b.lastErrorAt),
    consecutiveFailures: int(b.consecutiveFailures) ?? 0,
    proxyDetected: bool(b.proxyDetected) ?? false,
    // Positive = the PC clock is behind the server.
    clockSkewSec: sentAt ? int((now - sentAt) / 1000, -10_000_000, 10_000_000) : null,
    policyVersion: str(b.policyVersion, 40),
    widgetShown: bool(b.widgetShown),
    screenshotsEnabled: bool(b.screenshotsEnabled),
    lastScreenshotError: str(b.lastScreenshotError, 60),
    notMonitored: bool(b.notMonitored) ?? false,
    watchdogRestarts: int(b.watchdogRestartsLastHour) ?? 0, // D3
  };
}

// The agent's own view, summarised: OK, DEGRADED (something failing) or
// NOT_MONITORED. The liveness monitor (D2) turns this plus timing into the
// device health state.
export const DEGRADED_FAILURES = 3; // uploads failing about 30 min at the default interval
export function reportedState(h, now = new Date()) {
  if (h.notMonitored) return 'NOT_MONITORED';
  const recentError = h.lastErrorAt && now - h.lastErrorAt < 15 * 60_000;
  if (h.consecutiveFailures >= DEGRADED_FAILURES) return 'DEGRADED';
  if (h.quarantinedCount > 0) return 'DEGRADED';
  if (h.watchdogRestarts > 3) return 'DEGRADED'; // D3: restarted more than 3 times in an hour
  if (h.clockSkewSec != null && Math.abs(h.clockSkewSec) > 600) return 'DEGRADED';
  if (h.spoolOldestAt && now - h.spoolOldestAt > 3600_000) return 'DEGRADED';
  if (recentError && h.lastScreenshotError) return 'DEGRADED';
  return 'OK';
}

// A DeviceHealthEvent is written only when one of these changes, so history
// stays small (D1).
export function changeKey(h, state) {
  return [state, h.sessionState ?? '', h.lastErrorType ?? ''].join('|');
}

// Stable short id of a policy object, so the heartbeat can tell the agent its
// policy is out of date (A6 becomes near-instant).
export function policyVersion(policy) {
  const keys = Object.keys(policy || {}).sort();
  const canonical = JSON.stringify(keys.map((k) => [k, policy[k]]));
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 12);
}
