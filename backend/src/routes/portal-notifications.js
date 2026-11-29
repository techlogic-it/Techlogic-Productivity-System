// Notification preferences (story E4): a portal user's own opt-outs, and the
// one-click unsubscribe link in alert emails (public, signed token).

import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import prisma from '../prisma.js';
import { authenticatePortal } from '../middleware/portal-auth.js';
import { rulesFor, DEFAULT_RULES } from '../lib/alerts.js';
import { CRITICAL_TYPES, verifyUnsubscribeToken } from '../lib/notification-prefs.js';

const router = Router();

const label = (t) => t.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="font-family:Segoe UI,Arial,sans-serif;background:#f4f6f8;color:#1f2937;margin:0;padding:40px 16px"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:8px;padding:24px">
<div style="color:#0f766e;font-weight:600;margin-bottom:12px">Techlogic Productivity</div>${body}</div></body></html>`;

// One-click unsubscribe from one rule. GET so it works from any mail client.
router.get('/unsubscribe', asyncHandler(async (req, res) => {
  const t = verifyUnsubscribeToken(req.query.token);
  if (!t || !DEFAULT_RULES[t.type]) return res.status(400).send(page('Link not valid', '<p>This unsubscribe link is not valid. Sign in to the portal and use Notifications instead.</p>'));
  if (CRITICAL_TYPES.has(t.type)) return res.send(page('Cannot unsubscribe', `<p>"${label(t.type)}" alerts are critical and cannot be turned off. Ask your company admin to change who receives them.</p>`));
  const user = await prisma.portalUser.findUnique({ where: { id: t.userId }, select: { id: true } });
  if (!user) return res.status(404).send(page('Not found', '<p>This login no longer exists.</p>'));
  await prisma.notificationOptOut.upsert({ where: { portalUserId_type: { portalUserId: user.id, type: t.type } }, create: { portalUserId: user.id, type: t.type }, update: {} });
  res.send(page('Unsubscribed', `<p>You will no longer get "${label(t.type)}" alert emails. You still get critical alerts.</p><p>To turn it back on, sign in to the portal and open Notifications.</p>`));
}));

router.use(authenticatePortal);

// The rules this user can receive, and whether they are subscribed.
router.get('/', asyncHandler(async (req, res) => {
  const u = req.portalUser;
  const rules = await rulesFor(u.organisationId || null);
  const optOuts = new Set((await prisma.notificationOptOut.findMany({ where: { portalUserId: u.id }, select: { type: true } })).map((o) => o.type));
  const rows = Object.values(rules)
    .filter((r) => r && r.type !== 'DEVICE_RECOVERED' && r.type !== 'PLATFORM_INCIDENT' && (r.roles || []).includes(u.role))
    .map((r) => ({ type: r.type, label: label(r.type), critical: CRITICAL_TYPES.has(r.type), enabled: r.enabled, subscribed: CRITICAL_TYPES.has(r.type) || !optOuts.has(r.type) }));
  res.json(rows);
}));

// { subscribed: bool } for one non-critical rule.
router.put('/:type', asyncHandler(async (req, res) => {
  const type = req.params.type;
  if (!DEFAULT_RULES[type]) return res.status(404).json({ error: 'Unknown alert type' });
  if (CRITICAL_TYPES.has(type)) return res.status(400).json({ error: 'Critical alerts cannot be turned off' });
  const portalUserId = req.portalUser.id;
  if (req.body?.subscribed === false) {
    await prisma.notificationOptOut.upsert({ where: { portalUserId_type: { portalUserId, type } }, create: { portalUserId, type }, update: {} });
  } else {
    await prisma.notificationOptOut.deleteMany({ where: { portalUserId, type } });
  }
  res.json({ type, subscribed: req.body?.subscribed !== false });
}));

export default router;
