// D8: canary. A Techlogic VM runs the agent 24/7 for the internal "Canary"
// company (CANARY_ORG_ID) with a scripted activity generator. Every 5 minutes
// this checks that its data went all the way through: PC check-in, activity
// upload, rollup into ActivitySummary. Anything older than 15 minutes alerts
// Techlogic on-call (email + Teams/Slack), naming the stage that stopped.
// Worst case from breakage to alert: 15 min threshold + 5 min check = 20 min.
import prisma from '../prisma.js';
import { sendEmail } from './email.js';
import { postAlertToChat } from './chat-webhooks.js';

export const STALE_MIN = 15;
const REMIND_HOURS = 4;

const STAGES = {
  AGENT: 'The canary PC is not checking in: VM off, agent stopped, network, or the API is down.',
  INGEST: 'The canary PC checks in, but no activity has arrived: the ingest endpoint is failing (or the activity generator stopped).',
  ROLLUP: 'Activity arrives, but daily summaries are not updating: the rollup job is stuck or failing.',
};

// Pure. Timestamps may be null (never happened).
export function assessCanary({ now, lastSeenAt, lastEventAt, lastSummaryAt, staleMin = STALE_MIN }) {
  const age = (t) => (t ? (now - new Date(t)) / 60000 : Infinity);
  const ages = { checkIn: age(lastSeenAt), upload: age(lastEventAt), summary: age(lastSummaryAt) };
  const stage = ages.checkIn > staleMin ? 'AGENT' : ages.upload > staleMin ? 'INGEST' : ages.summary > staleMin ? 'ROLLUP' : null;
  return { ok: !stage, stage, detail: stage ? STAGES[stage] : null, ages };
}

const fmtAge = (m) => (m === Infinity ? 'never' : m < 90 ? `${Math.round(m)} min ago` : `${(m / 60).toFixed(1)} h ago`);

// Pure: what to do given the previous state. Returns { notify: 'FAILING' | 'REMINDER' | 'RECOVERED' | null, next }.
export function nextCanaryState(prev, result, now) {
  const p = prev || {};
  if (result.ok) {
    return { notify: p.failingSince ? 'RECOVERED' : null, next: { failingSince: null, lastAlertAt: null, lastStage: null, lastOkAt: now } };
  }
  if (!p.failingSince) return { notify: 'FAILING', next: { failingSince: now, lastAlertAt: now, lastStage: result.stage, lastOkAt: p.lastOkAt ?? null } };
  const remind = !p.lastAlertAt || now - new Date(p.lastAlertAt) >= REMIND_HOURS * 3600_000 || p.lastStage !== result.stage;
  return { notify: remind ? 'REMINDER' : null, next: { failingSince: p.failingSince, lastAlertAt: remind ? now : p.lastAlertAt, lastStage: result.stage, lastOkAt: p.lastOkAt ?? null } };
}

export async function runCanaryCheck({ now = new Date(), env = process.env, db = prisma, send = sendEmail, chat = postAlertToChat } = {}) {
  const orgId = env.CANARY_ORG_ID;
  if (!orgId) return { skipped: 'CANARY_ORG_ID not set' };
  const [seen, event, summary, prev] = await Promise.all([
    db.monitoredDevice.aggregate({ where: { organisationId: orgId }, _max: { lastSeenAt: true } }),
    db.activityEvent.aggregate({ where: { employee: { organisationId: orgId } }, _max: { createdAt: true } }),
    db.activitySummary.aggregate({ where: { organisationId: orgId }, _max: { updatedAt: true } }),
    db.canaryState.findUnique({ where: { id: 'singleton' } }),
  ]);
  const result = assessCanary({ now, lastSeenAt: seen._max.lastSeenAt, lastEventAt: event._max.createdAt, lastSummaryAt: summary._max.updatedAt });
  const { notify, next } = nextCanaryState(prev, result, now);
  await db.canaryState.upsert({ where: { id: 'singleton' }, create: { id: 'singleton', ...next }, update: next });

  if (notify) {
    const since = next.failingSince || prev?.failingSince;
    const subject = notify === 'RECOVERED'
      ? 'Canary recovered: the pipeline is working again'
      : `Canary ${notify === 'REMINDER' ? 'still failing' : 'FAILING'}: ${result.stage.toLowerCase()} stage`;
    const lines = notify === 'RECOVERED'
      ? [`Failing since ${new Date(prev.failingSince).toISOString()}, recovered at ${now.toISOString()}.`]
      : [
        result.detail,
        `Last check-in ${fmtAge(result.ages.checkIn)}, last activity received ${fmtAge(result.ages.upload)}, last summary update ${fmtAge(result.ages.summary)}.`,
        `Failing since ${new Date(since).toISOString()}. Runbook: docs/canary.md.`,
      ];
    const to = env.TECHLOGIC_ONCALL_EMAIL || env.PROVIDER_ALERT_EMAIL || env.TECHLOGIC_SUPPORT_EMAIL;
    console[notify === 'RECOVERED' ? 'info' : 'error'](`[canary] ${subject}`);
    if (to) await send({ to, subject, text: lines.join('\n\n'), html: lines.map((l) => `<p>${l}</p>`).join(''), template: 'canary', idempotencyKey: `canary-${notify}-${now.toISOString().slice(0, 16)}` });
    await chat({ type: 'CANARY', id: 'canary', organisationId: null }, { subject, text: lines.join('\n') }, { company: 'Techlogic canary' });
  }
  return { ok: result.ok, stage: result.stage, notify };
}
