import crypto from 'crypto';
import prisma from '../prisma.js';

// The Windows agent authenticates with a per-device bearer token. We only ever
// store the SHA-256 hash of that token (never the token itself), so this is the
// canonical place to hash + generate them.

export function hashAgentToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateAgentToken() {
  // 32 random bytes → 43-char url-safe token. Returned once at enrollment.
  return crypto.randomBytes(32).toString('base64url');
}

// Machine-readable refusal codes (story G4). The agent acts on `code`, not on
// the HTTP status or the human-readable `error`, so treat these as a contract:
//   token_invalid   401  token missing or unknown      -> re-enrol with the saved key
//   device_disabled 403  an admin disabled the device  -> stop uploading, keep heartbeat, wait
//   device_retired  410  device retired for good       -> stop capture, clear spool, stay idle
// Documented in docs/agent-auth-errors.md.
export const AGENT_AUTH_ERRORS = Object.freeze({
  token_invalid: { status: 401, error: 'Invalid or missing agent token' },
  device_disabled: { status: 403, error: 'Device is disabled' },
  device_retired: { status: 410, error: 'Device is retired' },
});

function refuse(res, code) {
  const { status, error } = AGENT_AUTH_ERRORS[code];
  return res.status(status).json({ code, error });
}

// Pure decision used by the middleware, exported for tests. Returns null when
// the device may proceed, otherwise the refusal code.
export function agentAuthDecision(device, { allowDisabled = false } = {}) {
  if (!device) return 'token_invalid';
  if (device.status === 'ACTIVE') return null;
  if (device.status === 'RETIRED') return 'device_retired';
  if (device.status === 'DISABLED') return allowDisabled ? null : 'device_disabled';
  return 'device_disabled'; // unknown future status: refuse, but do not tell the agent to re-enrol
}

export function bearerToken(header) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

// The device's own token, or one of its per-user tokens (G3).
const findDeviceByTokenHash = async (agentTokenHash) => {
  const device = await prisma.monitoredDevice.findUnique({ where: { agentTokenHash } });
  if (device) return device;
  const extra = await prisma.monitoredDeviceToken.findUnique({ where: { tokenHash: agentTokenHash }, include: { device: true } });
  return extra?.device ?? null;
};

// Builds the agent auth middleware. `allowDisabled` lets a disabled device
// through (used by /heartbeat, story D1, so a disabled PC still reports in and
// resumes by itself when re-enabled). Retired devices are always refused.
// `findDevice` is injectable for tests; production looks the hash up in Postgres.
export function agentAuth({ allowDisabled = false, findDevice = findDeviceByTokenHash } = {}) {
  return async function authenticateAgentMiddleware(req, res, next) {
    try {
      const token = bearerToken(req.headers.authorization);
      if (!token) return refuse(res, 'token_invalid');

      const device = await findDevice(hashAgentToken(token));

      const code = agentAuthDecision(device, { allowDisabled });
      if (code) return refuse(res, code);

      req.device = device;
      req.agentTokenHash = hashAgentToken(token); // F10: which agent (user) is calling
      next();
    } catch (err) {
      next(err);
    }
  };
}

// Authenticates an agent request by its device token. Attaches req.device.
// Distinct from the human `authenticate` middleware — agents never present an
// Entra JWT.
export const authenticateAgent = agentAuth();

// For endpoints that disabled devices may still call (heartbeat).
export const authenticateAgentAllowDisabled = agentAuth({ allowDisabled: true });
