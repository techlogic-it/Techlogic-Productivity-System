// F5: AgentRelease reads for the heartbeat (cached briefly: every PC asks
// every 5 minutes) and update reports from agents (rolled back, refused).
// A rollback can pause the release and alert Techlogic.
import prisma from '../prisma.js';
import { sendEmail } from './email.js';
import { shouldPause, parseVersion } from './agent-updates.js';

let cache = { at: 0, rows: [] };
const TTL_MS = 60_000;

export async function cachedReleases(now = Date.now()) {
  if (now - cache.at < TTL_MS) return cache.rows;
  const rows = await prisma.agentRelease.findMany({
    select: { id: true, version: true, url: true, sha256: true, channel: true, rolloutPercent: true, status: true, minVersion: true },
  });
  cache = { at: now, rows };
  return rows;
}

export function invalidateReleases() { cache = { at: 0, rows: [] }; }

const clean = (v) => (parseVersion(v) ? String(v).replace(/^win-/, '') : null);

// body: the heartbeat. updateRolledBack: "0.9.2"; updateRefused: { version, reason }.
export async function recordUpdateReports(device, body, now = new Date()) {
  const reports = [];
  const rolled = clean(body?.updateRolledBack);
  if (rolled) reports.push({ version: rolled, result: 'ROLLED_BACK', detail: null });
  const refused = body?.updateRefused;
  if (refused && clean(refused.version)) reports.push({ version: clean(refused.version), result: 'REFUSED', detail: String(refused.reason || '').slice(0, 300) || null });
  for (const r of reports) {
    await prisma.agentUpdateReport.create({ data: { deviceId: device.id, organisationId: device.organisationId ?? null, version: r.version, result: r.result, detail: r.detail, at: now } });
    console.warn(`[updates] device ${device.id}: ${r.result.toLowerCase()} ${r.version}${r.detail ? ` (${r.detail})` : ''}`);
    if (r.result === 'ROLLED_BACK') await maybePause(r.version, now);
  }
  return reports.length;
}

async function maybePause(version, now) {
  const release = await prisma.agentRelease.findUnique({ where: { version } });
  if (!release) return;
  const count = await prisma.agentUpdateReport.count({ where: { version, result: 'ROLLED_BACK', at: { gte: new Date(now.getTime() - 24 * 3600_000) } } });
  if (!shouldPause(release, count)) return;
  await prisma.agentRelease.update({ where: { id: release.id }, data: { status: 'PAUSED', pausedReason: `${count} device(s) rolled back within 24 hours` } });
  invalidateReleases();
  const to = process.env.PROVIDER_ALERT_EMAIL || process.env.TECHLOGIC_SUPPORT_EMAIL;
  const text = `Agent release ${version} (${release.channel}, ${release.rolloutPercent}%) was paused automatically: ${count} device(s) could not confirm a heartbeat on it and rolled back to their previous version.\n\nNo more devices will be offered ${version}. Check the agents' logs (request diagnostics from the device drawer), then fix and publish a new version, or resume the release from the Releases page.`;
  console.error(`[updates] release ${version} paused: ${count} rollback(s) in 24 h`);
  if (to) await sendEmail({ to, subject: `Agent release ${version} paused after rollbacks`, text, html: `<p>${text.replace(/\n\n/g, '</p><p>')}</p>`, template: 'release-paused', idempotencyKey: `release-paused-${release.id}-${now.toISOString().slice(0, 13)}` });
}
