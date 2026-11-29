// Server self-health (story D7). /healthz says the process is up; /readyz
// says it can do its job: database reachable, screenshot storage and email
// provider reachable, and the rollup and liveness jobs ran recently. An
// external uptime monitor polls /readyz every minute and pages Techlogic
// on-call on a 503 (see docs/support-runbook.md, "Server health").

import prisma from '../prisma.js';
import { checkPlatformStorage } from './screenshots.js';
import { providerName } from './email.js';

// A job counts as stopped when its last successful run is older than this.
export const JOB_MAX_AGE_MS = { rollup: 15 * 60_000, health: 15 * 60_000 };
const EXTERNAL_TTL_MS = 60_000; // storage and email checks are cached for a minute
const DB_TIMEOUT_MS = 3_000;

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms))]);

// Pure: is each watched job fresh? lastOk: { name: Date|null }. A job with no
// successful run yet is only a failure once the process has been up longer
// than the limit (a brand-new deployment has not run anything yet).
export function jobFreshness(lastOk, { now = Date.now(), uptimeMs = Infinity, limits = JOB_MAX_AGE_MS } = {}) {
  const out = {};
  for (const [name, max] of Object.entries(limits)) {
    const at = lastOk[name] ? new Date(lastOk[name]).getTime() : null;
    if (at == null) out[name] = { ok: uptimeMs < max, lastOkAt: null, detail: uptimeMs < max ? 'starting up' : 'has never run' };
    else out[name] = { ok: now - at <= max, lastOkAt: new Date(at), detail: now - at <= max ? 'ok' : `last successful run ${Math.round((now - at) / 60_000)} min ago` };
  }
  return out;
}

// Pure: overall verdict from individual checks.
export function verdict(checks) {
  const ok = Object.values(checks).every((c) => c.ok);
  return { status: ok ? 'ok' : 'fail', httpStatus: ok ? 200 : 503, checks };
}

export async function checkEmailProvider({ fetchImpl = fetch, apiKey = process.env.BREVO_API_KEY, name = providerName } = {}) {
  if (name === 'logmode') return { ok: true, detail: 'not configured (log mode)' };
  if (name !== 'brevo') return { ok: true, detail: `${name}: not checked` };
  try {
    const res = await fetchImpl('https://api.brevo.com/v3/account', { headers: { accept: 'application/json', 'api-key': apiKey }, signal: AbortSignal.timeout(5_000) });
    return res.ok ? { ok: true, detail: 'brevo reachable' } : { ok: false, detail: `brevo HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, detail: `brevo unreachable: ${e.message}` };
  }
}

let externalCache = { at: 0, value: null };

export async function checkReadiness({ now = Date.now(), uptimeMs = process.uptime() * 1000 } = {}) {
  const checks = {};
  try {
    await withTimeout(prisma.$queryRaw`SELECT 1`, DB_TIMEOUT_MS, 'database');
    checks.database = { ok: true, detail: 'ok' };
  } catch (e) {
    checks.database = { ok: false, detail: String(e.message || e).slice(0, 200) };
  }

  if (checks.database.ok) {
    try {
      const rows = await prisma.$queryRaw`
        SELECT name, max("finishedAt") AS "lastOk" FROM "JobRun"
        WHERE status = 'ok' AND name IN ('rollup', 'health') GROUP BY name`;
      const lastOk = Object.fromEntries(rows.map((r) => [r.name, r.lastOk]));
      for (const [name, c] of Object.entries(jobFreshness(lastOk, { now, uptimeMs }))) checks[`job:${name}`] = c;
    } catch (e) {
      checks.jobs = { ok: false, detail: `could not read JobRun: ${e.message}` };
    }
  }

  if (!externalCache.value || now - externalCache.at > EXTERNAL_TTL_MS) {
    const [storage, email] = await Promise.all([checkPlatformStorage(), checkEmailProvider()]);
    externalCache = { at: now, value: { storage, email } };
  }
  Object.assign(checks, externalCache.value);
  return verdict(checks);
}

export function resetReadinessCache() { externalCache = { at: 0, value: null }; }
