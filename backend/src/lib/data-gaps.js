// Monitoring gaps (story G12). A period where the device was SILENT,
// NEVER_REPORTED or NOT_MONITORED is "No data: agent not reporting", which is
// not the same as a day off, signed out or idle. These periods come from the
// liveness monitor's DeviceHealthEvent transitions (D2), minus any time later
// covered by real activity (a laptop that was offline but kept recording
// uploads its spool when it reconnects, G10).
//
// Gaps never count towards productivity: productivity % is productive time
// divided by tracked time (active + idle), and a gap has no tracked time. What
// G12 adds is the gap itself, so reports can show it and a coverage figure:
//   coverage % = tracked office time / (tracked office time + gap office time)

import { LIMITS } from './liveness.js';
import { splitAtLocalMidnight, splitOfficeOvertime, localDate } from './monitoring-rollup.js';
import { enqueue } from './rollup-queue.js';

export const GAP_STATES = new Set(['SILENT', 'NEVER_REPORTED', 'NOT_MONITORED']);
export const GAP_LABEL = 'No data: agent not reporting';

// Pure. healthEvents: [{ at, state }] from the monitor (any order), including
// the last transition before `fromMs` if there is one, so the state at the
// start of the window is known. Returns [{ startMs, endMs, state }] clipped to
// [fromMs, toMs).
//
// SILENT is only declared after 30 minutes without contact, so the agent
// actually stopped about 30 minutes earlier: a SILENT gap is backdated by that
// much (never before the previous transition). Time already covered by
// uploaded activity is removed afterwards by subtractCovered().
export function gapPeriods(healthEvents, fromMs, toMs, { nowMs = Date.now() } = {}) {
  const evs = (healthEvents || [])
    .map((e) => ({ at: new Date(e.at).getTime(), state: e.state }))
    .sort((a, b) => a.at - b.at);
  const end = Math.min(toMs, nowMs);
  const out = [];
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    if (!GAP_STATES.has(e.state)) continue;
    const prevAt = i > 0 ? evs[i - 1].at : -Infinity;
    let start = e.state === 'SILENT' ? Math.max(prevAt, e.at - LIMITS.silentMs) : e.at;
    let stop = i + 1 < evs.length ? evs[i + 1].at : end;
    // Consecutive gap states (SILENT then NOT_MONITORED) merge into one period.
    while (i + 1 < evs.length && GAP_STATES.has(evs[i + 1].state)) { i++; stop = i + 1 < evs.length ? evs[i + 1].at : end; }
    start = Math.max(start, fromMs);
    stop = Math.min(stop, end);
    if (stop > start) out.push({ startMs: start, endMs: stop, state: e.state });
  }
  return out;
}

// Pure: remove from each period the time covered by activity intervals
// [{ startMs, endMs }] (late uploads prove the agent was recording).
export function subtractCovered(periods, covered) {
  const cov = (covered || []).filter((c) => c.endMs > c.startMs).sort((a, b) => a.startMs - b.startMs);
  const out = [];
  for (const p of periods) {
    let pieces = [{ ...p }];
    for (const c of cov) {
      if (c.endMs <= p.startMs || c.startMs >= p.endMs) continue;
      const next = [];
      for (const q of pieces) {
        if (c.endMs <= q.startMs || c.startMs >= q.endMs) { next.push(q); continue; }
        if (c.startMs > q.startMs) next.push({ ...q, endMs: c.startMs });
        if (c.endMs < q.endMs) next.push({ ...q, startMs: c.endMs });
      }
      pieces = next;
    }
    // Ignore slivers under a minute: they are timing noise, not a gap.
    out.push(...pieces.filter((q) => q.endMs - q.startMs >= 60_000));
  }
  return out;
}

// Pure: seconds of `periods` inside office hours, per local date.
// Returns Map(date -> seconds).
export function officeGapSecondsByDate(periods, cfg) {
  const byDate = new Map();
  for (const p of periods) {
    for (const piece of splitAtLocalMidnight(p.startMs, p.endMs, cfg.timezone)) {
      const { officeSec } = splitOfficeOvertime(new Date(piece.startMs), (piece.endMs - piece.startMs) / 1000, cfg);
      byDate.set(piece.date, (byDate.get(piece.date) || 0) + officeSec);
    }
  }
  for (const [k, v] of byDate) byDate.set(k, Math.round(v));
  return byDate;
}

// Pure: coverage % for tracked vs gap seconds; null when there is nothing to
// measure (no tracked time and no gap, e.g. a day off).
export function coveragePct(trackedSec, noDataSec) {
  const t = Math.max(0, trackedSec || 0), g = Math.max(0, noDataSec || 0);
  if (t + g === 0) return null;
  return Math.round((t / (t + g)) * 100);
}

// Liveness listener (registered in index.js): when a device goes into or out
// of a gap state, re-roll that person's local day so its noDataSec is current
// even if no new activity arrives to dirty it.
export async function markGapDayDirty({ person, previous, state, office, now = new Date() }) {
  if (!person?.id) return;
  if (!GAP_STATES.has(state) && !GAP_STATES.has(previous)) return;
  const date = localDate(now.getTime(), office?.timezone || 'Europe/London');
  await enqueue([{ employeeId: person.id, summaryDate: new Date(`${date}T00:00:00Z`) }]);
}

// UTC instant of local midnight at the start of `dateStr` (YYYY-MM-DD) in tz.
export function localMidnightUtc(dateStr, timezone) {
  const guess = Date.parse(`${dateStr}T00:00:00Z`);
  let t = guess;
  for (let i = 0; i < 3; i++) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t));
    const v = (k) => Number(parts.find((p) => p.type === k)?.value);
    const asUtc = Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute'));
    t = guess - (asUtc - t);
  }
  return t;
}

// PT-103: [start, end) of a local calendar day as UTC Dates, for queries that
// must follow the company's day rather than the UTC day.
export function localDayWindow(dateStr, timezone) {
  const next = new Date(`${dateStr}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { start: new Date(localMidnightUtc(dateStr, timezone)), end: new Date(localMidnightUtc(next.toISOString().slice(0, 10), timezone)) };
}
