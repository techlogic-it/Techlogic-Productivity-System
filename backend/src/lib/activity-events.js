// Per-event validation for activity uploads (story G6): one bad event never
// costs the rest of the batch, and every rejection is reported back with a
// reason so the agent can drop it (A9) instead of retrying for ever.

export const MAX_DURATION_SEC = 24 * 3600;
export const MAX_FUTURE_MS = 5 * 60_000;
export const MAX_TITLE = 1024;

// B6: correction to apply to a batch, from the agent's sentAt. Zero when the
// clock is within 2 minutes (network delay) or sentAt is missing/invalid.
export const SKEW_THRESHOLD_MS = 2 * 60_000;
export function clockSkewMs(sentAt, now = Date.now()) {
  const t = Date.parse(sentAt);
  if (!sentAt || Number.isNaN(t)) return 0;
  const skew = now - t; // positive = PC clock behind
  return Math.abs(skew) > SKEW_THRESHOLD_MS ? skew : 0;
}

const isoOk = (v) => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));

// Returns { valid: [normalised events], rejected: [{ id, index, reason }] }.
// skewMs: the device clock offset (B6), added to its times before checking.
export function validateActivityEvents(list, { now = new Date(), maxAgeDays = 90, maxBatch = Infinity, skewMs = 0 } = {}) {
  const valid = [];
  const rejected = [];
  if (!Array.isArray(list)) return { valid, rejected };
  const oldest = now.getTime() - maxAgeDays * 86400_000;
  list.forEach((e, index) => {
    const id = typeof e?.clientEventId === 'string' ? e.clientEventId : null;
    const reject = (reason) => rejected.push({ id, index, reason });
    if (index >= maxBatch) return reject(`batch limit of ${maxBatch} events exceeded; send the rest in the next batch`);
    if (!id || id.length > 100) return reject('missing or invalid clientEventId');
    if (!isoOk(e.startTime) || !isoOk(e.endTime)) return reject('startTime and endTime must be ISO date-times');
    const start = new Date(Date.parse(e.startTime) + skewMs);
    const end = new Date(Date.parse(e.endTime) + skewMs);
    if (end < start) return reject('endTime is before startTime');
    const span = (end - start) / 1000;
    if (span > MAX_DURATION_SEC) return reject('duration over 24 hours');
    if (start.getTime() > now.getTime() + MAX_FUTURE_MS) return reject('startTime is in the future');
    if (end.getTime() < oldest) return reject('older than the retention period');
    const dur = Number.isFinite(e.durationSec) ? Math.round(e.durationSec) : Math.round(span);
    if (dur < 0 || dur > MAX_DURATION_SEC) return reject('durationSec out of range');
    valid.push({
      clientEventId: id,
      processName: typeof e.processName === 'string' && e.processName.trim() ? e.processName.slice(0, 260) : 'unknown',
      windowTitle: typeof e.windowTitle === 'string' ? e.windowTitle.slice(0, MAX_TITLE) : null,
      startTime: start,
      endTime: end,
      durationSec: dur,
      isIdle: !!e.isIdle,
      suspectedAuto: !!e.isIdle && !!e.suspectedAuto, // PT-111
    });
  });
  return { valid, rejected };
}
