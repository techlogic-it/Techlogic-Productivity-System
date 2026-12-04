import express, { Router } from 'express';
import asyncHandler from 'express-async-handler';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';

import { authenticateAgent, authenticateAgentAllowDisabled, generateAgentToken, hashAgentToken } from '../middleware/agent-auth.js';
import { sanitizeHeartbeat, reportedState, changeKey, policyVersion } from '../lib/device-health.js';
import { hashEnrollmentKey } from '../lib/enrollment.js';
import { putScreenshot, screenshotsAvailableFor, resolveUploadTarget, recordStorageHealth } from '../lib/screenshots.js';
import { effectiveScreenshotsEnabled, getMonitoringSettings } from '../lib/monitoring-rollup.js';
import { titlesEnabled } from '../lib/privacy.js';
import { pendingRequest, storeBundle } from '../lib/diagnostics.js';
import { chooseOffer } from '../lib/agent-updates.js';
import { cachedReleases, recordUpdateReports } from '../lib/release-store.js';
import prisma from '../prisma.js';
import { validateSessionEvents } from '../lib/session-events.js';
import { outsideHoursFor, filterUpload, isOfficeTime, agentOfficeHours, inScreenshotWindow } from '../lib/outside-hours.js';
import { normaliseSites, blockingActive } from '../lib/site-blocking.js';
import { officeConfigFor } from '../lib/monitoring-rollup.js';
import { validateActivityEvents, clockSkewMs } from '../lib/activity-events.js';
import { machineIdFor, pruneDeviceTokens } from '../lib/device-identity.js';
import { enrollGuard, keyUsable } from '../lib/enroll-guard.js';
import { dirtyKeys, enqueue as enqueueRollup, cached } from '../lib/rollup-queue.js';
import { rateLimit, byDevice, byIp } from '../lib/rate-limit.js';

const appCatalogue = cached(60_000, () => prisma.monitoredApp.findMany());
const settingsCache = new Map();
const settingsFor = (orgId) => {
  const key = orgId || '__global__';
  if (!settingsCache.has(key)) settingsCache.set(key, cached(60_000, () => getMonitoringSettings(orgId || null)));
  return settingsCache.get(key)();
};
const RETENTION_DAYS = Number(process.env.MON_RETENTION_DAYS) || 90;
import { DEACTIVATION, deactivationData, REACTIVATION_DATA, inactiveUploadDecision, seatState } from '../lib/employee-status.js';
import { recordNotMonitored, resolveNotMonitored } from '../lib/not-monitored.js';

const router = Router();

// H4: per-IP limits on unauthenticated endpoints, per-device limits on the
// busy authenticated ones. 429 + Retry-After; the agent waits and retries.
const rlEnroll = rateLimit('enroll', byIp);
const rlInstall = rateLimit('install', byIp);
const rlDownload = rateLimit('download', byIp);
const rlHeartbeat = rateLimit('heartbeat', byDevice);
const rlIngest = rateLimit('ingest', byDevice);
const rlScreenshot = rateLimit('screenshot', byDevice);
router.use(rateLimit('agent', byIp)); // whole agent plane, generous (office NAT)

// Agent plane only (enrol / config / ingest / download). Dashboard reads live in
// portal-monitoring.js behind the portal JWT — no Entra anywhere here.

// Agent policy â€” what/how the agent collects. Configurable via env.
const AGENT_POLICY = {
  sampleIntervalSec: Number(process.env.MON_SAMPLE_INTERVAL_SEC) || 5,
  idleThresholdSec: Number(process.env.MON_IDLE_THRESHOLD_SEC) || 300,
  uploadIntervalSec: Number(process.env.MON_UPLOAD_INTERVAL_SEC) || 60,
  collectWindowTitles: process.env.MON_COLLECT_WINDOW_TITLES !== 'false', // on by default
  maxBatchSize: 1000,
};


// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// AGENT PLANE â€” no Entra JWT. Defined BEFORE router.use(authenticate).
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// POST /api/monitoring/enroll â€” first-run handshake. Provisioned secret in,
// one-time agent token out (only its hash is stored).
//
// The agent presents a per-organisation `enrollmentKey`, which resolves the
// Organisation (and an optional default Group) the device belongs to. H7: the
// old global MONITORING_ENROLLMENT_SECRET and Entra paths are gone, so every
// device belongs to a company.
// H2: refuse floods and key guessing before doing any work.
function enrollLimiter(req, res, next) {
  const ip = req.ip || 'unknown';
  const keyHash = typeof req.body?.enrollmentKey === 'string' ? hashEnrollmentKey(req.body.enrollmentKey) : null;
  const blocked = enrollGuard.check(ip, keyHash);
  if (blocked) {
    res.set('Retry-After', String(blocked.retryAfterSec));
    return res.status(blocked.status).json({ code: 'rate_limited', error: blocked.error });
  }
  res.on('finish', () => enrollGuard.record(ip, keyHash, res.statusCode < 400));
  next();
}

// H4's general limiter runs first; H2 adds the per-key limit and the
// failure-based block with an alert to Techlogic.
router.post('/enroll', rlEnroll, enrollLimiter, asyncHandler(async (req, res) => {
  const { enrollmentKey, deviceName, agentVersion, previousDeviceId, machineHash } = req.body || {};

  // H7: a company enrolment key is the only way in.
  if (!enrollmentKey || typeof enrollmentKey !== 'string') {
    return res.status(401).json({ code: 'key_required', error: 'An enrollment key is required. Use the company installer from the portal.' });
  }
  if (!deviceName) {
    return res.status(400).json({ error: 'deviceName is required' });
  }

  const key = await prisma.enrollmentKey.findUnique({
    where: { keyHash: hashEnrollmentKey(enrollmentKey) },
  });
  const usable = keyUsable(key);
  if (!usable.ok) {
    return res.status(401).json({ error: 'Invalid or inactive enrollment key' });
  }
  const reenrolOnly = usable.reenrolOnly; // H2: a rotated key in its 30-day grace
  const organisationId = key.organisationId;
  const defaultGroupId = key.defaultGroupId;

  const token = generateAgentToken();
  const tokenHash = hashAgentToken(token);

  // G5 "Force re-enrol": the admin cleared this device's token; the agent
  // re-enrols with its key and names its old record, which it gets back (same
  // history, owner and people). Only for a record in the same company that is
  // waiting for exactly this, so a key holder cannot take over a live device.
  const forced = previousDeviceId
    ? await prisma.monitoredDevice.findFirst({
        where: { id: String(previousDeviceId), organisationId, agentTokenHash: null, reenrolRequestedAt: { not: null } },
      })
    : null;
  if (forced) {
    const device = await prisma.monitoredDevice.update({
      where: { id: forced.id },
      data: { deviceName, agentVersion, agentTokenHash: tokenHash, reenrolRequestedAt: null },
    });
    console.info(`[monitoring] device ${device.id} re-enrolled after Force re-enrol`);
    return res.status(201).json({ deviceId: device.id, agentToken: token, policy: await policyForDevice(device) });
  }

  // G3: same physical PC (reinstall, lost state, another Windows user):
  // reuse its record and add a token for this agent, leaving other users'
  // agents on the same PC enrolled.
  const machineId = organisationId ? machineIdFor(organisationId, machineHash) : null;
  const samePc = machineId
    ? await prisma.monitoredDevice.findUnique({ where: { organisationId_machineId: { organisationId, machineId } } })
    : null;
  // H2: a rotated key can bring back a PC this company already has (same
  // machine, or Force re-enrol above), never enrol a new one.
  if (reenrolOnly && !(samePc && samePc.status !== 'RETIRED')) {
    return res.status(401).json({ code: 'key_rotated', error: 'This installer key has been replaced. Download the new installer from the portal.' });
  }
  if (samePc && samePc.status !== 'RETIRED') {
    const reopen = samePc.status === 'DISABLED' && samePc.disabledReason === 'UNINSTALLED'; // reinstalled after an uninstall
    await prisma.$transaction([
      prisma.monitoredDeviceToken.create({ data: { deviceId: samePc.id, tokenHash } }),
      prisma.monitoredDevice.update({
        where: { id: samePc.id },
        data: { deviceName, agentVersion, reenrolRequestedAt: null, ...(reopen ? { status: 'ACTIVE', disabledReason: null } : {}) },
      }),
    ]);
    await pruneDeviceTokens(samePc.id);
    console.info(`[monitoring] enrolment reused device ${samePc.id} (same machine)`);
    return res.status(201).json({ deviceId: samePc.id, agentToken: token, policy: await policyForDevice(samePc) });
  }

  const device = await prisma.monitoredDevice.create({
    data: { deviceName, agentVersion, agentTokenHash: tokenHash, organisationId, defaultGroupId, machineId },
  });

  // Token is returned exactly once; it cannot be recovered later.
  res.status(201).json({ deviceId: device.id, agentToken: token, policy: await policyForDevice(device) });
}));

// GET /api/monitoring/agent-download â€” the prebuilt Windows agent binary.
// Unauthenticated: the per-company install.bat (which carries the enrolment key)
// fetches it on a fresh machine. The exe itself is not a secret. Override the
// location with AGENT_EXE_PATH; defaults to the local publish output in dev.
// Where the installer fetches the agent exe. In production (Linux/Railway can't
// compile a Windows exe) set AGENT_DOWNLOAD_URL to a hosted binary — e.g. a GitHub
// release asset — and we 302 there (the installer's PowerShell + GitHub both follow
// redirects). Locally, stream the prebuilt exe from disk via AGENT_EXE_PATH.
const AGENT_DOWNLOAD_URL = process.env.AGENT_DOWNLOAD_URL || null;
const AGENT_EXE_PATH =
  process.env.AGENT_EXE_PATH ||
  path.join(process.cwd(), '..', 'agent-windows', 'publish', 'ProductivityAgent.exe');

// F3: SHA-256 of the agent download, checked by the installer. With a hosted
// binary this is the .sha256 file the release pipeline (F2) publishes next to
// it; locally it is computed from the exe on disk.
router.get('/agent-download.sha256', (req, res) => {
  if (process.env.AGENT_DOWNLOAD_SHA256) return res.type('text/plain').send(`${process.env.AGENT_DOWNLOAD_SHA256}  ProductivityAgent.exe\n`);
  if (AGENT_DOWNLOAD_URL) return res.redirect(302, `${AGENT_DOWNLOAD_URL}.sha256`);
  if (!fs.existsSync(AGENT_EXE_PATH)) return res.status(404).json({ error: 'Agent binary not available' });
  const hash = crypto.createHash('sha256').update(fs.readFileSync(AGENT_EXE_PATH)).digest('hex');
  res.type('text/plain').send(`${hash}  ProductivityAgent.exe\n`);
});

// PT-110/PT-118: what the per-machine service on a PC applies. Authenticated
// by the company enrolment key (the service runs as SYSTEM and has no user
// token). Returns the block list when it applies right now, and a signed
// update for the per-machine install when one is rolled out to it.
router.get('/machine-policy', rlInstall, asyncHandler(async (req, res) => {
  const raw = req.get('x-enrollment-key');
  if (!raw) return res.status(401).json({ error: 'X-Enrollment-Key header is required' });
  const key = await prisma.enrollmentKey.findUnique({ where: { keyHash: hashEnrollmentKey(String(raw)) } });
  if (!key || !key.isActive || !key.organisationId) return res.status(401).json({ error: 'Invalid or inactive enrollment key' });
  const setting = await prisma.monitoringSetting.findUnique({ where: { organisationId: key.organisationId }, select: { blockingEnabled: true, blockingMode: true, blockedSites: true } });
  const cfg = await officeConfigFor(key.organisationId, null);
  const block = blockingActive(setting, cfg);
  const deviceName = String(req.query.device || '').slice(0, 100);
  const version = String(req.query.version || '');
  let update = null;
  if (deviceName && version) {
    const releases = (await cachedReleases()).filter((r) => r.signed !== false);
    update = chooseOffer({ device: { id: `machine:${key.organisationId}:${deviceName.toUpperCase()}`, updateRing: 'stable' }, agentVersion: version, releases });
  }
  res.json({ blockedSites: block ? normaliseSites(setting?.blockedSites) : [], blockingEnabled: !!setting?.blockingEnabled, blockingMode: setting?.blockingMode || 'OFFICE_HOURS', update, checkAgainSec: 300 });
}));

// F3: the installer reports every run. Authenticated by the company's
// enrolment key (the installer has nothing else). Shown on the Devices page.
router.post('/install-report', rlInstall, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const str = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  if (!b.enrollmentKey || !str(b.deviceName, 100)) return res.status(400).json({ error: 'enrollmentKey and deviceName are required' });
  const key = await prisma.enrollmentKey.findUnique({ where: { keyHash: hashEnrollmentKey(String(b.enrollmentKey)) } });
  if (!key || !key.isActive) return res.status(401).json({ error: 'Invalid or inactive enrollment key' });
  const result = b.result === 'success' ? 'success' : 'failed';
  await prisma.installReport.create({
    data: {
      organisationId: key.organisationId,
      deviceName: str(b.deviceName, 100),
      userName: str(b.userName, 100),
      domain: str(b.domain, 100),
      result,
      errorCode: str(b.errorCode, 40),
      error: str(b.error, 500),
      warnings: str(b.warnings, 500),
      installerVersion: str(b.installerVersion, 20),
      ip: str(req.ip, 64),
    },
  });
  res.status(201).json({ ok: true });
}));

router.get('/agent-download', rlDownload, (req, res) => {
  if (AGENT_DOWNLOAD_URL) return res.redirect(302, AGENT_DOWNLOAD_URL);
  if (!fs.existsSync(AGENT_EXE_PATH)) {
    return res.status(404).json({ error: 'Agent binary not available (set AGENT_DOWNLOAD_URL or AGENT_EXE_PATH).' });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="ProductivityAgent.exe"');
  fs.createReadStream(AGENT_EXE_PATH).pipe(res);
});

// PT-118: the per-machine MSI used by the admin installer. AGENT_MSI_URL, else
// the MSI next to the exe in the same release (stable name since 1.0.2).
const AGENT_MSI_URL = process.env.AGENT_MSI_URL
  || (AGENT_DOWNLOAD_URL && AGENT_DOWNLOAD_URL.endsWith('/ProductivityAgent.exe') ? AGENT_DOWNLOAD_URL.replace(/ProductivityAgent\.exe$/, 'TechlogicProductivity.msi') : null);
router.get('/agent-msi-download', rlDownload, (req, res) => {
  if (!AGENT_MSI_URL) return res.status(404).json({ error: 'MSI not available (set AGENT_MSI_URL or AGENT_DOWNLOAD_URL).' });
  res.redirect(302, AGENT_MSI_URL);
});

// Per-org policy: the company can override the idle threshold; everything else is
// the global default. The agent applies this on its next /config poll.
const splitList = (v) => String(v || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 200);

async function titlesKeptFor(device, emp) {
  if (!AGENT_POLICY.collectWindowTitles) return false;
  if (!device?.organisationId) return true;
  const [setting, team] = await Promise.all([
    prisma.monitoringSetting.findUnique({ where: { organisationId: device.organisationId }, select: { collectWindowTitles: true } }),
    emp?.groupId ? prisma.group.findUnique({ where: { id: emp.groupId }, select: { collectWindowTitles: true } }) : null,
  ]);
  return titlesEnabled({ setting, team });
}

async function policyForDevice(device) {
  const policy = { ...AGENT_POLICY, collectScreenshots: false, screenshotIntervalSec: 300, workTrackerEnabled: false };
  if (device?.organisationId) {
    const setting = await prisma.monitoringSetting.findUnique({
      where: { organisationId: device.organisationId },
      select: { idleThresholdSec: true, screenshotsEnabled: true, screenshotIntervalSec: true, workTrackerEnabled: true, screenshotExcludedApps: true, screenshotExcludedKeywords: true, collectWindowTitles: true, showTrayIcon: true, screenshotStart: true, screenshotEnd: true },
    });
    if (setting?.idleThresholdSec != null) policy.idleThresholdSec = setting.idleThresholdSec;
    // A device is "whose" team is its owner's, else its most recently active
    // employee's. (Brand-new devices have no employee yet, so they get the
    // company default until the agent next fetches its config.) The upload
    // endpoint re-checks per employee, so this only decides whether to bother
    // capturing — a shared PC can't leak a screenshot of a team that opted out.
    const person = await prisma.monitoredEmployee.findFirst({
      where: device.ownerEmployeeId ? { id: device.ownerEmployeeId } : { primaryDeviceId: device.id, isActive: true },
      orderBy: { updatedAt: 'desc' },
      select: { groupId: true, outsideHours: true },
    });
    const team = person?.groupId
      ? await prisma.group.findUnique({ where: { id: person.groupId }, select: { screenshotsEnabled: true, collectWindowTitles: true } })
      : null;
    // H5: window titles per company / team; tray icon per company.
    policy.collectWindowTitles = titlesEnabled({ globalOn: AGENT_POLICY.collectWindowTitles, setting, team });
    policy.showTrayIcon = setting?.showTrayIcon !== false;
    // Screenshots require the company/team opting in AND R2 actually configured
    // on this deployment — never tell an agent to capture into a void.
    policy.collectScreenshots = effectiveScreenshotsEnabled(setting, team) && await screenshotsAvailableFor(device.organisationId);
    if (setting?.screenshotIntervalSec) policy.screenshotIntervalSec = setting.screenshotIntervalSec;
    // H6: apps and title keywords that must never be captured.
    policy.screenshotExcludedApps = splitList(setting?.screenshotExcludedApps).map((p) => p.toUpperCase());
    policy.screenshotExcludedKeywords = splitList(setting?.screenshotExcludedKeywords);
    // Work-tracker widget: purely opt-in, no external dependency to gate on.
    policy.workTrackerEnabled = !!setting?.workTrackerEnabled;
    // OH1: outside office hours. With IGNORE the agent pauses outside these hours.
    const oh = await outsideHoursFor(device.organisationId, person);
    policy.outsideHours = oh.mode;
    Object.assign(policy, agentOfficeHours(oh.cfg));
    // PT-104: screenshot window (null = no window).
    policy.screenshotStart = setting?.screenshotStart ?? null;
    policy.screenshotEnd = setting?.screenshotEnd ?? null;
  }
  return policy;
}

// GET /api/monitoring/config â€” agent pulls current policy.
router.get('/config', authenticateAgent, asyncHandler(async (req, res) => {
  const policy = await policyForDevice(req.device);
  res.json({ policy, policyVersion: policyVersion(policy) });
}));

// POST /api/monitoring/heartbeat (D1): the agent's health every 5 minutes and
// on state changes, separate from activity uploads. Accepted for disabled
// devices too, so they stay visible. The response is the control channel:
// policy refresh now, diagnostics (I4) and updates (F5) later.
router.post('/heartbeat', authenticateAgentAllowDisabled, rlHeartbeat, asyncHandler(async (req, res) => {
  const device = req.device;
  const now = new Date();
  const h = sanitizeHeartbeat(req.body, now);
  const state = reportedState(h, now);
  const key = changeKey(h, state);
  const previous = await prisma.deviceHealth.findUnique({ where: { deviceId: device.id }, select: { changeKey: true, sessionState: true } });
  const data = { ...h, organisationId: device.organisationId, lastHeartbeatAt: now, reportedState: state, changeKey: key };
  // C4: when the session state (active, idle, locked, signed out) changed, for "since".
  if (h.sessionState && h.sessionState !== previous?.sessionState) data.sessionStateSince = now;
  await prisma.deviceHealth.upsert({ where: { deviceId: device.id }, create: { deviceId: device.id, ...data }, update: data });
  const writes = [
    prisma.monitoredDevice.update({ where: { id: device.id }, data: { lastSeenAt: now, agentVersion: h.agentVersion ?? undefined } }),
  ];
  if (previous?.changeKey !== key) {
    writes.push(prisma.deviceHealthEvent.create({
      data: {
        deviceId: device.id, organisationId: device.organisationId, at: now, source: 'agent', state,
        detail: { sessionState: h.sessionState, lastErrorType: h.lastErrorType, lastErrorMessage: h.lastErrorMessage, consecutiveFailures: h.consecutiveFailures },
      },
    }));
  }
  await Promise.all(writes);

  // F5: an agent reporting a rolled-back or refused update.
  if (req.body?.updateRolledBack || req.body?.updateRefused) {
    await recordUpdateReports(device, req.body).catch((e) => console.error(`[updates] could not record a report: ${e.message}`));
  }
  const current = device.status === 'ACTIVE' ? policyVersion(await policyForDevice(device)) : null;
  res.json({
    status: device.status,
    policyVersion: current,
    refreshPolicy: !!current && !!h.policyVersion && h.policyVersion !== current,
    uploadDiagnostics: !!(await pendingRequest(device.id)), // I4
    updateAvailable: current ? chooseOffer({ device, agentVersion: h.agentVersion, releases: await cachedReleases() }) : null, // F5
  });
}));

// Resolve the MonitoredEmployee an ingest batch belongs to. Two paths:
//   A. claim code  -> bind a pre-created (named) employee to this OS account;
//   B. capture     -> upsert by (organisationId, localAccountKey), UNMAPPED until
//                     an admin maps it.
// H7: the Entra (no company) path is removed; such a device is refused.
//
// Returns null when the person must not be monitored; `why` (optional) then
// gets { reason, employeeId } for the not-monitored log (G2).
export async function resolveEmployee(device, employee, localKey, why = {}) {
  const orgId = device.organisationId;

  // Path A â€” claim code redemption (product).
  if (employee?.claimCode && orgId) {
    const pending = await prisma.monitoredEmployee.findUnique({
      where: { claimCode: employee.claimCode },
    });
    if (pending && pending.organisationId === orgId && pending.claimStatus !== 'CLAIMED') {
      return prisma.monitoredEmployee.update({
        where: { id: pending.id },
        data: {
          localAccountKey: localKey ?? pending.localAccountKey,
          displayName: employee.displayName ?? pending.displayName,
          claimStatus: 'CLAIMED',
          primaryDeviceId: device.id,
          isActive: true,
        },
      });
    }
    // Invalid/used code â†’ fall through and capture by localKey instead.
  }

  if (!orgId) return null; // H7: no company, no monitoring (ingest refuses these first)

  // Path B â€” capture-then-map (product): key by tenant-scoped OS account.
  const existing = await prisma.monitoredEmployee.findUnique({
    where: { organisationId_localAccountKey: { organisationId: orgId, localAccountKey: localKey } },
  });
  if (existing) {
    if (!existing.isActive) {
      // G1: someone whose agent was uninstalled comes back on reinstall (seat
      // limit permitting). Someone an admin removed stays out.
      const decision = existing.deactivatedReason === DEACTIVATION.UNINSTALLED
        ? inactiveUploadDecision(existing, await seatState(prisma, orgId))
        : inactiveUploadDecision(existing, null);
      if (decision.action !== 'reactivate') {
        why.reason = decision.reason;
        why.employeeId = existing.id;
        return null;
      }
      await resolveNotMonitored(orgId, localKey);
      console.info(`[monitoring] reactivating employee ${existing.id} after reinstall (device ${device.id})`);
      return prisma.monitoredEmployee.update({
        where: { id: existing.id },
        data: {
          ...REACTIVATION_DATA,
          displayName: existing.claimStatus === 'CLAIMED' ? undefined : (employee?.displayName ?? undefined),
          upn: employee?.upn ?? undefined,
          primaryDeviceId: device.id,
        },
      });
    }
    // Once an admin has named/mapped this person (CLAIMED), their manual name is
    // authoritative — don't let the agent's OS-derived name overwrite it on every
    // upload. While still UNMAPPED, keep refreshing the captured OS name.
    const keepName = existing.claimStatus === 'CLAIMED';
    return prisma.monitoredEmployee.update({
      where: { id: existing.id },
      data: {
        displayName: keepName ? undefined : (employee?.displayName ?? undefined),
        upn: employee?.upn ?? undefined,
        primaryDeviceId: device.id,
      },
    });
  }
  // B7: an admin pre-created this person with their email; the agent reports
  // the same UPN, so map the new account to them instead of a stranger.
  const upnKey = typeof employee?.upn === 'string' ? employee.upn.trim().toLowerCase() : '';
  if (upnKey && orgId) {
    const preCreated = await prisma.monitoredEmployee.findFirst({
      where: { organisationId: orgId, upn: { equals: upnKey, mode: 'insensitive' }, localAccountKey: null },
    });
    if (preCreated) {
      await resolveNotMonitored(orgId, localKey);
      console.info(`[monitoring] mapped new account to pre-created person ${preCreated.id} by UPN`);
      return prisma.monitoredEmployee.update({
        where: { id: preCreated.id },
        data: { localAccountKey: localKey, claimStatus: 'CLAIMED', primaryDeviceId: device.id, isActive: true, deactivatedReason: null, deactivatedAt: null },
      });
    }
  }
  // New monitored user â€” enforce the company seat limit (licensing).
  const org = await prisma.organisation.findUnique({ where: { id: orgId }, select: { seatLimit: true } });
  if (org?.seatLimit != null) {
    const activeCount = await prisma.monitoredEmployee.count({ where: { organisationId: orgId, isActive: true } });
    if (activeCount >= org.seatLimit) { why.reason = DEACTIVATION.SEAT_LIMIT; return null; } // at seat limit, not monitored (G2 records it)
  }
  await resolveNotMonitored(orgId, localKey); // a seat was freed
  return prisma.monitoredEmployee.create({
    data: {
      organisationId: orgId,
      groupId: device.defaultGroupId,
      localAccountKey: localKey,
      displayName: employee?.displayName,
      upn: employee?.upn,
      customerId: device.customerId,
      claimStatus: 'UNMAPPED',
      primaryDeviceId: device.id,
    },
  });
}

// POST /api/monitoring/ingest â€” batched upload of activity + session events.
// Idempotent via clientEventId. Body:
//   { employee: { localAccountKey, displayName, claimCode?, upn? },
//     agentVersion?, events: [...], sessionEvents: [...] }
router.post('/ingest', authenticateAgent, rlIngest, asyncHandler(async (req, res) => {
  const device = req.device;
  const { employee, events = [], sessionEvents = [], agentVersion } = req.body || {};

  // H7: a device with no company (old global-secret enrolment) is refused.
  if (!device.organisationId) {
    return res.status(403).json({ code: 'no_company', error: 'This device is not linked to a company. Reinstall with the company installer from the portal.' });
  }
  // Identity key: the Windows account.
  const localKey = employee?.localAccountKey || null;
  if (!localKey && !employee?.claimCode) {
    return res.status(400).json({ error: 'employee.localAccountKey is required' });
  }
  // G6: an oversized batch is no longer refused whole; events past the limit
  // are rejected individually (see validateActivityEvents) and resent later.

  const why = {};
  const emp = await resolveEmployee(device, employee, localKey, why);
  if (!emp) {
    // Over the company's seat limit (or a removed user): accept the upload but
    // store nothing, so the agent clears its spool. G2: record it so admins
    // see a banner and get an email instead of losing data silently.
    await recordNotMonitored({ device, employee, localKey, reason: why.reason || DEACTIVATION.SEAT_LIMIT, employeeId: why.employeeId });
    await prisma.monitoredDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: new Date(), agentVersion: agentVersion ?? undefined },
    });
    // A11: tell the agent why, so it can pause and say so in its heartbeat.
    return res.json({ acceptedEvents: 0, acceptedSessionEvents: 0, notMonitored: true, notMonitoredReason: String(why.reason || DEACTIVATION.SEAT_LIMIT).toLowerCase() });
  }

  // Build a processName â†’ app catalogue map for appId tagging.
  const apps = await appCatalogue(); // G8: cached for 60 s
  const appByProc = new Map(apps.map((a) => [a.processName.toUpperCase(), a]));

  // G6: validate each event; store the good ones, report the rest.
  // B6: a PC clock more than 2 minutes out is corrected using the batch's
  // sentAt, so activity lands at the real time; the skew is recorded.
  const skewMs = clockSkewMs(req.body?.sentAt);
  if (skewMs) {
    console.warn(`[ingest] device ${device.id}: clock is ${Math.round(-skewMs / 60000)} min ${skewMs < 0 ? 'fast' : 'slow'}, correcting event times`);
  }
  if (req.body?.sentAt) {
    const skewSec = Math.round((Date.now() - Date.parse(req.body.sentAt)) / 1000);
    if (Number.isFinite(skewSec)) {
      prisma.deviceHealth.upsert({ where: { deviceId: device.id }, create: { deviceId: device.id, organisationId: device.organisationId, clockSkewSec: skewSec }, update: { clockSkewSec: skewSec } })
        .catch((e) => console.error(`[ingest] could not record clock skew: ${e.message}`));
    }
  }
  const activity = validateActivityEvents(events, { maxAgeDays: RETENTION_DAYS, maxBatch: Math.max(0, AGENT_POLICY.maxBatchSize - sessionEvents.length), skewMs });
  if (activity.rejected.length) {
    console.warn(`[ingest] device ${device.id}: rejected ${activity.rejected.length} of ${events.length} event(s): ${[...new Set(activity.rejected.map((r) => r.reason))].slice(0, 3).join('; ')}`);
  }
  // H5: drop titles server-side when this person's company or team turned
  // them off, whatever an older or not-yet-refreshed agent sends.
  const keepTitles = await titlesKeptFor(device, emp);
  const activityRows = activity.valid.map((e) => {
    const matched = appByProc.get(e.processName.toUpperCase());
    return {
      deviceId: device.id,
      employeeId: emp.id,
      appId: matched?.id ?? null,
      processName: e.processName,
      windowTitle: keepTitles ? e.windowTitle : null,
      startTime: e.startTime,
      endTime: e.endTime,
      durationSec: e.durationSec,
      isIdle: e.isIdle,
      suspectedAuto: e.suspectedAuto, // PT-111
      clientEventId: e.clientEventId,
    };
  });

  // C2: validate each session event on its own; bad ones are reported back,
  // never allowed to fail the batch.
  const session = validateSessionEvents(sessionEvents, { maxAgeDays: RETENTION_DAYS, skewMs });
  if (session.rejected.length) {
    console.warn(`[ingest] device ${device.id}: rejected ${session.rejected.length} session event(s): ${session.rejected.slice(0, 3).map((r) => r.reason).join('; ')}`);
  }
  // OH1: a person (or company) that does not track outside office hours: keep
  // only what falls inside them, whatever the agent sent. Everything still
  // counts as accepted, so the agent clears its spool.
  const oh = await outsideHoursFor(device.organisationId, emp);
  const kept = filterUpload({ activity: activityRows, session: session.valid }, oh.mode, oh.cfg);
  activityRows.splice(0, activityRows.length, ...kept.activity);
  const sessionRows = kept.session.map((s) => ({
    deviceId: device.id,
    employeeId: emp.id,
    type: s.type,
    occurredAt: s.occurredAt,
    clientEventId: s.clientEventId,
  }));

  // skipDuplicates makes retried uploads safe (clientEventId is unique).
  const [act, sess] = await Promise.all([
    activityRows.length
      ? prisma.activityEvent.createMany({ data: activityRows, skipDuplicates: true })
      : { count: 0 },
    sessionRows.length
      ? prisma.sessionEvent.createMany({ data: sessionRows, skipDuplicates: true })
      : { count: 0 },
  ]);

  await prisma.monitoredDevice.update({
    where: { id: device.id },
    data: { lastSeenAt: new Date(), agentVersion: agentVersion ?? undefined },
  });

  // G8: recompute only the days this upload touched.
  // C3: session events change attendance figures, so they dirty their day too.
  if (activityRows.length || sessionRows.length) {
    try {
      const tz = (await settingsFor(device.organisationId))?.timezone || 'Europe/London'; // G9: local days
      await enqueueRollup(dirtyKeys([...activityRows, ...sessionRows.map((s) => ({ employeeId: s.employeeId, startTime: s.occurredAt }))], tz));
    }
    catch (e) { console.error(`[ingest] could not queue rollup for device ${device.id}: ${e.message}`); }
  }
  res.json({
    acceptedEvents: act.count,
    acceptedSessionEvents: sess.count,
    // G6: ids stored (or already stored: duplicates are fine) and ids refused with a reason.
    accepted: activity.valid.map((e) => e.clientEventId),
    rejected: activity.rejected.map(({ id, reason }) => ({ id, reason })),
    ...(session.rejected.length ? { rejectedSessionEvents: session.rejected } : {}),
  });
}));

// POST /api/monitoring/screenshot — one periodic desktop capture, base64 JPEG.
// Only accepted when the company has screenshotsEnabled AND R2 is configured on
// this deployment (both checked here, not just trusted from /config) — an agent
// with a stale/cached policy shouldn't be able to push images into the void, or
// into a company that's since turned the feature back off.
// Body: { employee: { localAccountKey, displayName }, capturedAt, imageBase64 }
// POST /api/monitoring/diagnostics (I4): the agent's redacted support bundle
// (a ZIP, raw body), only when one was requested from the portal.
router.post('/diagnostics', express.raw({ type: () => true, limit: '11mb' }), authenticateAgentAllowDisabled, asyncHandler(async (req, res) => {
  const r = await storeBundle(req.device.id, Buffer.isBuffer(req.body) ? req.body : null);
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  console.info(`[diagnostics] device ${req.device.id}: bundle stored (${req.body.length} bytes)`);
  res.status(201).json({ id: r.id });
}));

router.post('/screenshot', express.json({ limit: '6mb' }), authenticateAgent, rlScreenshot, asyncHandler(async (req, res) => {
  const device = req.device;
  if (!device.organisationId) return res.status(403).json({ error: 'Screenshots are a product-build feature' });
  if (!(await screenshotsAvailableFor(device.organisationId))) return res.status(503).json({ error: 'Screenshot storage is not configured for this company' });

  const setting = await prisma.monitoringSetting.findUnique({
    where: { organisationId: device.organisationId },
    select: { screenshotsEnabled: true, screenshotStart: true, screenshotEnd: true },
  });
  // Cheap early exit: company is off and no team has opted in individually.
  if (!setting?.screenshotsEnabled) {
    const optedIn = await prisma.group.count({ where: { organisationId: device.organisationId, screenshotsEnabled: true } });
    if (optedIn === 0) return res.status(403).json({ error: 'Screenshots are not enabled for this company' });
  }

  const { employee, capturedAt, imageBase64 } = req.body || {};
  const localKey = employee?.localAccountKey;
  if (!localKey) return res.status(400).json({ error: 'employee.localAccountKey is required' });
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 is required' });

  const buffer = Buffer.from(imageBase64, 'base64');
  if (buffer.length === 0) return res.status(400).json({ error: 'imageBase64 decoded to empty' });
  if (buffer.length > 3 * 1024 * 1024) return res.status(413).json({ error: 'Screenshot exceeds 3MB' });

  const why = {};
  const emp = await resolveEmployee(device, employee, localKey, why);
  if (!emp) {
    await recordNotMonitored({ device, employee, localKey, reason: why.reason || DEACTIVATION.SEAT_LIMIT, employeeId: why.employeeId });
    return res.json({ stored: false, notMonitored: true }); // over seat limit / removed user
  }

  // The person's own team has the final say (on, off, or inherit the company).
  const team = emp.groupId
    ? await prisma.group.findUnique({ where: { id: emp.groupId }, select: { screenshotsEnabled: true } })
    : null;
  if (!effectiveScreenshotsEnabled(setting, team)) {
    return res.status(403).json({ error: 'Screenshots are not enabled for this person\'s team' });
  }

  const when = capturedAt ? new Date(capturedAt) : new Date();
  // OH1: never store a screenshot taken outside office hours when they are not tracked.
  const oh = await outsideHoursFor(device.organisationId, emp);
  if (oh.mode === 'IGNORE' && !isOfficeTime(when.getTime(), oh.cfg)) return res.json({ stored: false, outsideHours: true });
  // PT-104: outside the company's screenshot window (any agent version).
  if (!inScreenshotWindow(when.getTime(), setting, oh.cfg)) return res.json({ stored: false, outsideWindow: true });
  const key = `${device.organisationId}/${emp.id}/${when.getTime()}-${device.id}.jpg`;
  // Write to the company's own bucket if it has one, else the platform's. A
  // company with its own bucket never falls back to ours when theirs is broken.
  let target;
  try { target = await resolveUploadTarget(device.organisationId); }
  catch (e) { console.error(`[screenshot] storage unusable for org ${device.organisationId}: ${e.message}`); return res.status(503).json({ error: 'Screenshot storage is misconfigured for this company' }); }
  if (!target) return res.status(503).json({ error: 'Screenshot storage is not configured for this company' });
  try {
    await putScreenshot(target, key, buffer);
    await recordStorageHealth(target.row, null);
  } catch (e) {
    await recordStorageHealth(target.row, e);
    console.error(`[screenshot] upload failed for org ${device.organisationId}: ${e.message}`);
    return res.status(502).json({ error: 'Could not store the screenshot' });
  }

  const row = await prisma.monitoredScreenshot.create({
    data: { organisationId: device.organisationId, employeeId: emp.id, deviceId: device.id, capturedAt: when, storageKey: key, storageId: target.storageId },
  });

  res.status(201).json({ stored: true, id: row.id });
}));

// POST /api/monitoring/retire â€” the uninstaller calls this (with the device token)
// so an uninstalled machine drops out of the portal: the device is disabled and
// the user(s) primarily on it are deactivated (freeing their licence seat).
router.post('/retire', authenticateAgent, asyncHandler(async (req, res) => {
  const device = req.device;
  const localKey = typeof req.body?.localAccountKey === 'string' ? req.body.localAccountKey : null;
  // F10: on a PC shared by several Windows users, one user's uninstall must
  // only remove that user: deactivate their record (UNINSTALLED, so a
  // reinstall brings them back, G1), revoke their agent's token, and disable
  // the device only when no other user's agent is left on it.
  if (localKey) {
    await prisma.monitoredEmployee.updateMany({
      where: { organisationId: device.organisationId, localAccountKey: localKey, isActive: true },
      data: deactivationData(DEACTIVATION.UNINSTALLED),
    });
    if (device.agentTokenHash === req.agentTokenHash) {
      await prisma.monitoredDevice.update({ where: { id: device.id }, data: { agentTokenHash: null } });
    } else {
      await prisma.monitoredDeviceToken.deleteMany({ where: { deviceId: device.id, tokenHash: req.agentTokenHash } });
    }
    const fresh = await prisma.monitoredDevice.findUnique({ where: { id: device.id }, select: { agentTokenHash: true, _count: { select: { tokens: true } } } });
    const othersLeft = !!fresh?.agentTokenHash || (fresh?._count.tokens ?? 0) > 0;
    if (!othersLeft) await prisma.monitoredDevice.update({ where: { id: device.id }, data: { status: 'DISABLED', disabledReason: 'UNINSTALLED' } });
    return res.json({ ok: true, deviceDisabled: !othersLeft });
  }
  // Older uninstallers send no account: retire the whole device as before.
  await prisma.monitoredDevice.update({ where: { id: device.id }, data: { status: 'DISABLED', disabledReason: 'UNINSTALLED' } });
  await prisma.monitoredEmployee.updateMany({
    where: { primaryDeviceId: device.id, isActive: true },
    data: deactivationData(DEACTIVATION.UNINSTALLED),
  });
  res.json({ ok: true, deviceDisabled: true });
}));

export default router;
