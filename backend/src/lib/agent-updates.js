// F5: agent auto-update. Which release (if any) a device is offered on its
// heartbeat, and what happens when devices roll an update back.
//
// Rings: a release's channel says who may get it.
//   canary   -> devices with updateRing 'canary' only (D8 canary PCs)
//   internal -> canary + 'internal' (Techlogic's own PCs)
//   stable   -> canary + internal always, everyone else by rollout bucket
// The bucket is a stable hash of device + version, so 10% -> 50% -> 100%
// only ever adds devices. F9: a rollout above 10% needs a recorded test pass.
import crypto from 'crypto';

export const TEST_PASS_GATE_PERCENT = 10;

// '0.10.0' > '0.9.3'; 'win-' prefixes and pre-release suffixes ignored.
export function parseVersion(v) {
  const m = String(v || '').replace(/^win-/, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

export function rolloutBucket(deviceId, version) {
  return crypto.createHash('sha256').update(`${deviceId}:${version}`).digest().readUInt32BE(0) % 100;
}

function inRing(release, device) {
  const ring = device.updateRing || null;
  if (ring === 'canary') return true;
  if (release.channel === 'canary') return false;
  if (ring === 'internal') return true;
  if (release.channel === 'internal') return false;
  return rolloutBucket(device.id, release.version) < (release.rolloutPercent ?? 0);
}

const offer = (r, reason) => ({ version: r.version, url: r.url, sha256: r.sha256, reason });

// releases: every AgentRelease row. Returns the offer or null.
export function chooseOffer({ device, agentVersion, releases }) {
  if (!parseVersion(agentVersion)) return null;
  const sorted = [...releases].filter((r) => parseVersion(r.version)).sort((a, b) => compareVersions(b.version, a.version));

  // The device runs a withdrawn release: put it back on the newest good older one.
  const current = sorted.find((r) => compareVersions(r.version, agentVersion) === 0);
  if (current?.status === 'ROLLED_BACK') {
    const back = sorted.find((r) => r.status === 'ACTIVE' && compareVersions(r.version, agentVersion) < 0);
    return back ? offer(back, 'rollback') : null;
  }

  for (const r of sorted) {
    if (compareVersions(r.version, agentVersion) <= 0) break;
    if (r.status !== 'ACTIVE') continue;
    if (r.minVersion && compareVersions(agentVersion, r.minVersion) < 0) continue; // needs a reinstall
    if (inRing(r, device)) return offer(r, 'update');
  }
  return null;
}

// F9 gate for the provider PATCH. Returns an error message or null.
export function rolloutBlocked(release, nextPercent) {
  if (nextPercent > TEST_PASS_GATE_PERCENT && !release.testPassCompletedAt) {
    return `Record a completed Windows test pass (F9) before rolling out to more than ${TEST_PASS_GATE_PERCENT}% of devices.`;
  }
  return null;
}

// How many rollbacks pause a release automatically: one on canary/internal,
// otherwise UPDATE_ROLLBACK_PAUSE_COUNT (default 2) within 24 hours.
export function shouldPause(release, rollbacksLast24h, env = process.env) {
  if (release.status !== 'ACTIVE') return false;
  const limit = release.channel === 'stable' ? Math.max(1, Number(env.UPDATE_ROLLBACK_PAUSE_COUNT) || 2) : 1;
  return rollbacksLast24h >= limit;
}
