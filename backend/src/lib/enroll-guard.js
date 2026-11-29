// Enrolment abuse protection (story H2). In-memory sliding windows per
// server instance (enough to stop key guessing; H4 adds shared limits).
//
//  - attempts per IP and per key per hour (defaults sized for a whole office
//    behind one NAT address installing at once; override with env)
//  - an IP with 100 failed attempts in an hour is refused for the rest of
//    that hour, and Techlogic support is emailed once
import { sendEmail } from './email.js';

const HOUR = 3600_000;
export const LIMITS = {
  perIp: Number(process.env.ENROLL_LIMIT_PER_IP) || 120,
  perKey: Number(process.env.ENROLL_LIMIT_PER_KEY) || 600,
  failuresPerIp: Number(process.env.ENROLL_FAIL_LIMIT_PER_IP) || 100,
};

export function createGuard({ limits = LIMITS, now = () => Date.now(), alert = defaultAlert } = {}) {
  const attempts = new Map(); // key -> timestamps
  const failures = new Map();
  const alerted = new Map(); // ip -> time alerted

  const recent = (map, k) => {
    const cutoff = now() - HOUR;
    const list = (map.get(k) || []).filter((t) => t > cutoff);
    map.set(k, list);
    return list;
  };

  return {
    // Returns null if allowed, or { status, error, retryAfterSec }.
    check(ip, keyHash) {
      if (recent(failures, ip).length >= limits.failuresPerIp) return { status: 429, error: 'Too many failed enrolment attempts from this address. Try again later.', retryAfterSec: 3600 };
      if (recent(attempts, `ip:${ip}`).length >= limits.perIp) return { status: 429, error: 'Too many enrolment attempts from this address. Try again later.', retryAfterSec: 900 };
      if (keyHash && recent(attempts, `key:${keyHash}`).length >= limits.perKey) return { status: 429, error: 'Too many enrolments with this key. Try again later.', retryAfterSec: 900 };
      return null;
    },
    record(ip, keyHash, ok) {
      const t = now();
      recent(attempts, `ip:${ip}`).push(t);
      if (keyHash) recent(attempts, `key:${keyHash}`).push(t);
      if (!ok) {
        const f = recent(failures, ip);
        f.push(t);
        if (f.length >= limits.failuresPerIp && !(alerted.get(ip) > t - HOUR)) {
          alerted.set(ip, t);
          Promise.resolve(alert(ip, f.length)).catch(() => {});
        }
      }
    },
  };
}

async function defaultAlert(ip, count) {
  console.warn(`[enroll-guard] ${count} failed enrolment attempts from ${ip} in the last hour; blocking for an hour`);
  if (!process.env.TECHLOGIC_SUPPORT_EMAIL) return;
  await sendEmail({
    to: process.env.TECHLOGIC_SUPPORT_EMAIL,
    subject: `Enrolment abuse: ${count} failed attempts from ${ip}`,
    text: `${count} enrolment attempts with an invalid key came from ${ip} in the last hour. Further attempts from that address are refused for an hour.\n\nIf this is a customer's office, their installer key may be wrong or rotated; otherwise someone may be guessing keys.`,
    tags: ['security', 'enroll'],
    idempotencyKey: `enroll-abuse:${ip}:${new Date().toISOString().slice(0, 13)}`,
  });
}

export const enrollGuard = createGuard();

// Re-enrol grace after a key rotation (H2): the old key may re-enrol a device
// this company already has, but cannot enrol a new machine.
export const ROTATION_GRACE_DAYS = 30;
export function keyUsable(key, now = new Date()) {
  if (!key) return { ok: false };
  if (key.expiresAt && key.expiresAt < now) return { ok: false };
  if (key.isActive) return { ok: true, reenrolOnly: false };
  if (key.reenrolOnlyUntil && key.reenrolOnlyUntil > now) return { ok: true, reenrolOnly: true };
  return { ok: false };
}
