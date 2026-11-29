// Rate limiting for the agent API (story H4). Token buckets in memory, per
// key (device id or client IP). One faulty or malicious client gets 429 with
// Retry-After; everyone else is unaffected. Limits are per server instance,
// which is fine for flood protection (the goal is not exact quotas).
//
// Defaults (per minute; a client may burst to half that at once), env overridable:
//   ingest     per device  60   (a backlog drain sends about 1 batch every 2 s)
//   heartbeat  per device  12   (normal: 1 every 5 min)
//   screenshot per device  20   (normal: 1 every 5 min)
//   work       per device  60   (work tracker widget)
//   enroll     per IP      20
//   install    per IP      30   (installer reports)
//   download   per IP      30
//   agent      per IP      3000 (all agent calls from one office NAT, before auth)

export const LIMITS = {
  ingest: Number(process.env.RL_INGEST_PER_MIN) || 60,
  heartbeat: Number(process.env.RL_HEARTBEAT_PER_MIN) || 12,
  screenshot: Number(process.env.RL_SCREENSHOT_PER_MIN) || 20,
  work: Number(process.env.RL_WORK_PER_MIN) || 60,
  enroll: Number(process.env.RL_ENROLL_PER_MIN) || 20,
  install: Number(process.env.RL_INSTALL_PER_MIN) || 30,
  download: Number(process.env.RL_DOWNLOAD_PER_MIN) || 30,
  agent: Number(process.env.RL_AGENT_IP_PER_MIN) || 3000,
};

// Pure token bucket store. take(key, now) -> { ok, retryAfterSec }.
export function createLimiter({ perMinute, burst = Math.max(2, Math.ceil(perMinute / 2)), maxKeys = 50_000 }) {
  const buckets = new Map();
  const rate = perMinute / 60_000; // tokens per ms
  return {
    take(key, now = Date.now()) {
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value); // drop the oldest key
        b = { tokens: burst, at: now };
        buckets.set(key, b);
      }
      b.tokens = Math.min(burst, b.tokens + (now - b.at) * rate);
      b.at = now;
      if (b.tokens >= 1) { b.tokens -= 1; return { ok: true, retryAfterSec: 0 }; }
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / rate / 1000)) };
    },
    size: () => buckets.size,
  };
}

// Express middleware. keyOf(req) -> string | null (null skips the limit).
export function rateLimit(name, keyOf, { perMinute = LIMITS[name], now = () => Date.now() } = {}) {
  const limiter = createLimiter({ perMinute });
  return (req, res, next) => {
    const key = keyOf(req);
    if (!key) return next();
    const r = limiter.take(key, now());
    if (r.ok) return next();
    res.set('Retry-After', String(r.retryAfterSec));
    console.warn(`[rate-limit] ${name}: 429 for ${String(key).slice(0, 60)} (retry in ${r.retryAfterSec}s)`);
    return res.status(429).json({ error: 'Too many requests. Wait and try again.', retryAfterSec: r.retryAfterSec });
  };
}

export const byDevice = (req) => req.device?.id || null;
export const byIp = (req) => req.ip || req.socket?.remoteAddress || null;
