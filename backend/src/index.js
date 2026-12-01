import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import monitoringRouter from './routes/monitoring.js';
import workSessionsRouter from './routes/work-sessions.js';
import portalAuthRouter from './routes/portal-auth.js';
import orgsRouter from './routes/orgs.js';
import portalMonitoringRouter from './routes/portal-monitoring.js';
import portalWorkRouter from './routes/portal-work.js';
import portalNotificationsRouter from './routes/portal-notifications.js';
import { ciRouter as releasesCiRouter, portalRouter as releasesPortalRouter } from './routes/releases.js';
import webhooksRouter from './routes/webhooks.js';
import { runMonitoringRollup, runMonitoringRetention } from './lib/monitoring-rollup.js';
import { runDigests } from './lib/digests.js';
import { runNotMonitoredAlerts } from './lib/not-monitored.js';
import { runEmailOutbox, providerName } from './lib/email.js';
import { runLivenessMonitor, onHealthStateChange } from './lib/liveness.js';
import { runJob, pruneJobRuns } from './lib/jobs.js';
import { enqueueWindow } from './lib/rollup-queue.js';
import { handleHealthChange, runAlertChecks } from './lib/alerts.js';
import { installAlertLifecycle, runAlertDispatch, runAlertDigest } from './lib/alert-lifecycle.js';
import { runScreenshotRetention } from './lib/screenshots.js';
import { runDiagnosticsRetention } from './lib/diagnostics.js';
import { runCanaryCheck } from './lib/canary.js';
import { markGapDayDirty } from './lib/data-gaps.js';
import { runOpsSummary } from './lib/ops-summary.js';
import { checkReadiness, checkSchema } from './lib/readiness.js';
import { assessPlatform, syncPlatformIncident, lastHealthOkAt } from './lib/platform-health.js';

const app = express();
const PORT = Number(process.env.PORT) || 3001;

app.use(cors({ origin: process.env.FRONTEND_URL || true }));
// H4: real client IPs behind the hosting proxy (per-IP rate limits).
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));
// H4: body limits per route. Screenshots parse their own (6 MB) in
// routes/monitoring.js; ingest batches up to 1000 events get 3 MB;
// everything else 1 MB.
const jsonDefault = express.json({ limit: '1mb' });
const jsonIngest = express.json({ limit: '3mb' });
app.use((req, res, next) => {
  if (req.path === '/api/monitoring/screenshot' || req.path === '/api/monitoring/diagnostics') return next(); // own parsers
  return (req.path === '/api/monitoring/ingest' ? jsonIngest : jsonDefault)(req, res, next);
});

app.get('/api/health', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
// D7: liveness (process up) and readiness (database, storage, email, jobs).
// /readyz is polled every minute by the external uptime monitor.
app.get('/healthz', (req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
app.get('/readyz', async (req, res) => {
  try {
    const r = await checkReadiness();
    res.status(r.httpStatus).json({ status: r.status, checks: r.checks, timestamp: new Date().toISOString() });
  } catch (e) {
    res.status(503).json({ status: 'fail', error: e.message });
  }
});

// Agent plane (enrol / config / ingest / download) — per-device token, no Entra.
app.use('/api/monitoring', monitoringRouter);
app.use('/api/monitoring', workSessionsRouter);
// Portal (dashboard) plane — email+password JWT.
app.use('/api/portal/auth', portalAuthRouter);
app.use('/api/portal/orgs', orgsRouter);
app.use('/api/portal/notifications', portalNotificationsRouter); // E4
app.use('/api/agent-releases', releasesCiRouter); // F5: CI registers builds
app.use('/api/portal/releases', releasesPortalRouter); // F5: provider admin
app.use('/api/webhooks', webhooksRouter); // E8: Brevo delivery events
app.use('/api/portal/monitoring', portalMonitoringRouter);
app.use('/api/portal/monitoring', portalWorkRouter);

// Single-service deploy: serve the built portal (frontend/dist) and SPA-fallback
// non-API routes to index.html. Skipped in dev where Vite serves the frontend.
const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend/dist');
if (fs.existsSync(clientDir)) {
  app.use(express.static(clientDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(clientDir, 'index.html'));
  });
}

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Internal error' });
});

app.listen(PORT, () => {
  console.log(`Techlogic Productivity System API on port ${PORT}`);
  console.log(`[email] provider: ${providerName}`);
  onHealthStateChange(handleHealthChange); // E2: health changes open/resolve alerts
  onHealthStateChange(markGapDayDirty); // G12: keep the day's no-data time current
  installAlertLifecycle(); // E3: grouping, caps, re-notify, recovery emails, digest
  // A refused `prisma db push` does not stop the boot; say so loudly (also on /readyz).
  checkSchema().then((s) => (s.ok ? console.log('[schema] in sync') : console.error(`[schema] OUT OF SYNC: ${s.detail}`))).catch((e) => console.error(`[schema] check failed: ${e.message}`));

  // G7: every job runs once per cycle across instances (advisory lock) and is
  // recorded in JobRun. schedule(name, everyMs, firstDelayMs, fn).
  const schedule = (name, every, first, fn) => {
    const tick = () => runJob(name, fn);
    setTimeout(tick, first);
    setInterval(tick, every);
  };
  const rollupMin = Number(process.env.MON_ROLLUP_INTERVAL_MIN) || 5;
  schedule('rollup', rollupMin * 60_000, 5_000, () => runMonitoringRollup());
  schedule('retention', 24 * 3600_000, 15_000, async () => ({ ...(await runMonitoringRetention()), jobRuns: await pruneJobRuns(), rollupSweep: await enqueueWindow() }));
  schedule('screenshot-retention', 24 * 3600_000, 20_000, () => runScreenshotRetention());
  schedule('diagnostics-retention', 24 * 3600_000, 25_000, () => runDiagnosticsRetention()); // I4
  schedule('canary', 5 * 60_000, 50_000, () => runCanaryCheck()); // D8
  // Digests: runDigests sends each company's daily/weekly digest once, at its local send hour.
  schedule('digests', 15 * 60_000, 60_000, () => runDigests());
  // Liveness (D2) then alerts (E2 checks, E3 dispatch and digest), every 5 min.
  schedule('health', 5 * 60_000, 45_000, async () => {
    const previousOk = await lastHealthOkAt(); // D7: read before this run is recorded
    const liveness = await runLivenessMonitor();
    // D7: mass silence or a server gap opens one PLATFORM_INCIDENT, which holds customer alerts.
    const platform = await syncPlatformIncident(assessPlatform({ states: liveness.states, lastHealthOkAt: previousOk }));
    const checks = await runAlertChecks();
    const dispatch = await runAlertDispatch();
    const digest = await runAlertDigest();
    return { liveness, platform, checks, dispatch, digest };
  });
  // Email outbox (E1): deliver queued emails every 30 s, with retries.
  schedule('email-outbox', 30_000, 10_000, () => runEmailOutbox());
  // "Not monitored" alerts (G2): one email per company per episode.
  schedule('not-monitored-alerts', 15 * 60_000, 30_000, () => runNotMonitoredAlerts());
  // E9: Techlogic's morning operations summary, 08:30 UK on working days.
  schedule('ops-summary', 15 * 60_000, 90_000, () => runOpsSummary());
});
