// Alert recipients and notification preferences (story E4).
//  - Per company and rule: which portal roles get it (ORG_ADMIN, MANAGER,
//    GROUP_ADMIN = department manager, for their own department only) plus
//    extra addresses (AlertRule.roles / extraRecipients).
//  - Per user: opt out of non-critical rules (NotificationOptOut), from the
//    Notifications page or the one-click link in each alert email.
//  - Techlogic: PROVIDER_ALERT_EMAIL gets the rules marked "support" for every
//    company; each company can have its own account owner address.

import crypto from 'crypto';

// Rules a user can never opt out of: missing them means data is being lost
// or the platform is down.
export const CRITICAL_TYPES = new Set(['AGENT_SILENT', 'AGENT_NEVER_REPORTED', 'SEAT_LIMIT_REACHED', 'STORAGE_FAILURE', 'PLATFORM_INCIDENT']);
export const PORTAL_ROLES = ['ORG_ADMIN', 'MANAGER', 'GROUP_ADMIN'];

const SECRET = () => process.env.UNSUBSCRIBE_SECRET || process.env.PORTAL_JWT_SECRET || 'dev-portal-secret-change-me';

export function parseRoles(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(',');
  return [...new Set(list.map((s) => String(s).trim().toUpperCase()).filter((r) => PORTAL_ROLES.includes(r)))];
}

// Default roles for a rule: its 'admins' recipient means company admins.
export function defaultRoles(rule) {
  if (rule?.roles) return rule.roles;
  return (rule?.recipients || []).includes('admins') ? ['ORG_ADMIN'] : [];
}

// Pure: which portal users get an alert.
// users: [{ id, email, role, groupId }]; alertGroupId: the department of the
// device/person the alert is about (null for company-wide alerts).
export function pickUserRecipients(users, { roles, alertGroupId = null, optedOut = new Set(), type }) {
  const want = new Set(roles);
  const canOptOut = !CRITICAL_TYPES.has(type);
  return users.filter((u) => {
    if (!u.email || !want.has(u.role)) return false;
    // Department managers only hear about their own department's devices.
    if (u.role === 'GROUP_ADMIN' && (!alertGroupId || u.groupId !== alertGroupId)) return false;
    if (canOptOut && optedOut.has(u.id)) return false;
    return true;
  });
}

const sign = (payload) => crypto.createHmac('sha256', SECRET()).update(payload).digest('base64url').slice(0, 32);

export function unsubscribeToken(userId, type) {
  return `${Buffer.from(`${userId}|${type}`).toString('base64url')}.${sign(`${userId}|${type}`)}`;
}

// Returns { userId, type } or null.
export function verifyUnsubscribeToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  let payload;
  try { payload = Buffer.from(body, 'base64url').toString('utf8'); } catch { return null; }
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const [userId, type] = payload.split('|');
  return userId && type ? { userId, type } : null;
}

export function unsubscribeUrl(userId, type, env = process.env) {
  const base = String(env.API_URL || env.PORTAL_URL || env.FRONTEND_URL || '').replace(/\/+$/, '');
  return `${base}/api/portal/notifications/unsubscribe?token=${encodeURIComponent(unsubscribeToken(userId, type))}`;
}
