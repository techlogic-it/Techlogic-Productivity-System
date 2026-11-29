// Inbound webhooks. Brevo transactional events (story E8): configure in
// Brevo, Transactional, Settings, Webhook, URL
// https://<host>/api/webhooks/brevo?token=<BREVO_WEBHOOK_SECRET>, events:
// delivered, soft bounce, hard bounce, invalid email, spam, blocked, error.

import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { webhookAuthorised, parseEvent, applyEmailEvent } from '../lib/email-events.js';

const router = Router();

router.post('/brevo', asyncHandler(async (req, res) => {
  if (!webhookAuthorised(req)) return res.status(401).json({ error: 'Unauthorised' });
  const list = Array.isArray(req.body) ? req.body : [req.body];
  let updated = 0, flagged = 0, ignored = 0;
  for (const raw of list.slice(0, 500)) {
    const ev = parseEvent(raw);
    if (!ev) { ignored++; continue; }
    const r = await applyEmailEvent(ev);
    updated += r.updated;
    if (r.flagged) flagged++;
  }
  // Always 200 for a valid call, so Brevo does not retry events we chose to ignore.
  res.json({ ok: true, updated, flagged, ignored });
}));

export default router;
