// F5: agent releases.
//  - ciRouter (mounted at /api/agent-releases): CI registers a signed build,
//    authenticated with RELEASE_API_TOKEN. New releases start on the canary
//    channel at 0%, so nothing reaches customers until a person promotes it.
//  - portalRouter (mounted at /api/portal/releases): provider admin publishes,
//    promotes, pauses and rolls back; sets device update rings.
import crypto from 'crypto';
import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import prisma from '../prisma.js';
import { authenticatePortal, requirePortalRole } from '../middleware/portal-auth.js';
import { parseVersion, rolloutBlocked } from '../lib/agent-updates.js';
import { invalidateReleases } from '../lib/release-store.js';

const CHANNELS = ['canary', 'internal', 'stable'];
const STATUSES = ['ACTIVE', 'PAUSED', 'ROLLED_BACK'];
const RINGS = ['canary', 'internal'];

export function validateNewRelease(body = {}) {
  const version = String(body.version || '').replace(/^win-/, '').trim();
  if (!parseVersion(version)) return { error: 'version must look like 1.2.3' };
  const url = String(body.url || '').trim();
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/i.test(url)) return { error: 'url must be https' };
  const sha256 = String(body.sha256 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) return { error: 'sha256 must be 64 hex characters' };
  const channel = body.channel ? String(body.channel) : 'canary';
  if (!CHANNELS.includes(channel)) return { error: `channel must be one of ${CHANNELS.join(', ')}` };
  const minVersion = body.minVersion ? String(body.minVersion).replace(/^win-/, '') : null;
  if (minVersion && !parseVersion(minVersion)) return { error: 'minVersion must look like 1.2.3' };
  return { data: { version, url, sha256, channel, minVersion, notes: body.notes ? String(body.notes).slice(0, 2000) : null, rolloutPercent: 0, status: 'ACTIVE' } };
}

// ── CI ────────────────────────────────────────────────────────────────────
export const ciRouter = Router();

function ciAuth(req, res, next) {
  const expected = process.env.RELEASE_API_TOKEN;
  const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!expected) return res.status(503).json({ error: 'RELEASE_API_TOKEN is not set on this server' });
  const a = Buffer.from(got), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'bad release token' });
  next();
}

ciRouter.post('/', ciAuth, asyncHandler(async (req, res) => {
  const v = validateNewRelease(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  // Agents refuse unsigned updates; do not offer one (F1 signing not set up yet).
  if (req.body?.signed === false) return res.status(400).json({ error: 'unsigned build: agents only accept updates signed by Techlogic (F1)' });
  const existing = await prisma.agentRelease.findUnique({ where: { version: v.data.version } });
  if (existing) return res.status(409).json({ error: `release ${v.data.version} already exists` });
  const row = await prisma.agentRelease.create({ data: { ...v.data, createdBy: 'ci' } });
  invalidateReleases();
  res.status(201).json(row);
}));

// ── Provider portal ───────────────────────────────────────────────────────
export const portalRouter = Router();
portalRouter.use(authenticatePortal, requirePortalRole('PROVIDER_ADMIN'));

portalRouter.get('/', asyncHandler(async (req, res) => {
  const releases = await prisma.agentRelease.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
  const since = new Date(Date.now() - 7 * 86400_000);
  const [onVersion, reports, rings] = await Promise.all([
    prisma.monitoredDevice.groupBy({ by: ['agentVersion'], where: { status: 'ACTIVE' }, _count: { _all: true } }),
    prisma.agentUpdateReport.groupBy({ by: ['version', 'result'], where: { at: { gte: since } }, _count: { _all: true } }),
    prisma.monitoredDevice.findMany({ where: { updateRing: { not: null } }, select: { id: true, deviceName: true, updateRing: true, agentVersion: true, organisation: { select: { name: true } } } }),
  ]);
  const activeTotal = onVersion.reduce((n, r) => n + r._count._all, 0);
  const devicesOn = (v) => onVersion.filter((r) => String(r.agentVersion || '').replace(/^win-/, '') === v).reduce((n, r) => n + r._count._all, 0);
  const reportCount = (v, result) => reports.find((r) => r.version === v && r.result === result)?._count._all ?? 0;
  res.json({
    activeDevices: activeTotal,
    releases: releases.map((r) => ({ ...r, devicesOn: devicesOn(r.version), rollbacks7d: reportCount(r.version, 'ROLLED_BACK'), refusals7d: reportCount(r.version, 'REFUSED') })),
    ringDevices: rings,
  });
}));

portalRouter.post('/', asyncHandler(async (req, res) => {
  const v = validateNewRelease(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  if (await prisma.agentRelease.findUnique({ where: { version: v.data.version } })) return res.status(409).json({ error: `release ${v.data.version} already exists` });
  const row = await prisma.agentRelease.create({ data: { ...v.data, createdBy: req.portalUser.email || req.portalUser.id } });
  invalidateReleases();
  res.status(201).json(row);
}));

// { channel?, rolloutPercent?, status?, testPassUrl?, testPassCompleted? }
portalRouter.patch('/:id', asyncHandler(async (req, res) => {
  const release = await prisma.agentRelease.findUnique({ where: { id: req.params.id } });
  if (!release) return res.status(404).json({ error: 'Release not found' });
  const b = req.body || {};
  const data = {};
  if (b.testPassCompleted !== undefined) {
    if (b.testPassCompleted) {
      const link = String(b.testPassUrl || release.testPassUrl || '').trim();
      if (!link) return res.status(400).json({ error: 'Add a link to the completed test pass results.' });
      data.testPassUrl = link.slice(0, 500);
      data.testPassCompletedAt = new Date();
      data.testPassBy = req.portalUser.email || req.portalUser.id;
    } else {
      data.testPassCompletedAt = null;
    }
  }
  if (b.channel !== undefined) {
    if (!CHANNELS.includes(b.channel)) return res.status(400).json({ error: 'Unknown channel' });
    data.channel = b.channel;
  }
  if (b.rolloutPercent !== undefined) {
    const p = Math.round(Number(b.rolloutPercent));
    if (!Number.isFinite(p) || p < 0 || p > 100) return res.status(400).json({ error: 'rolloutPercent must be 0 to 100' });
    const blocked = rolloutBlocked({ ...release, ...data }, p);
    if (blocked) return res.status(400).json({ error: blocked });
    data.rolloutPercent = p;
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'Unknown status' });
    data.status = b.status;
    if (b.status === 'ACTIVE') data.pausedReason = null;
    if (b.status !== 'ACTIVE' && !release.pausedReason) data.pausedReason = `${b.status === 'PAUSED' ? 'Paused' : 'Rolled back'} by ${req.portalUser.email || 'provider admin'}`;
  }
  if (Object.keys(data).length === 0) return res.status(400).json({ error: 'Nothing to update' });
  const row = await prisma.agentRelease.update({ where: { id: release.id }, data });
  invalidateReleases();
  res.json(row);
}));

// PUT /devices/:deviceId/ring { ring: 'canary' | 'internal' | null }
portalRouter.put('/devices/:deviceId/ring', asyncHandler(async (req, res) => {
  const ring = req.body?.ring ?? null;
  if (ring !== null && !RINGS.includes(ring)) return res.status(400).json({ error: 'ring must be canary, internal or null' });
  const device = await prisma.monitoredDevice.findUnique({ where: { id: req.params.deviceId }, select: { id: true } });
  if (!device) return res.status(404).json({ error: 'Device not found' });
  res.json(await prisma.monitoredDevice.update({ where: { id: device.id }, data: { updateRing: ring }, select: { id: true, deviceName: true, updateRing: true } }));
}));
