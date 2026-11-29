// Attendance figures per employee-day (story C3), from session events (C1/C2)
// in the company's local day (G9):
//   firstSignInAt   first LOGIN that day; if there is none (the agent started
//                   after sign-in), the first activity, flagged as estimated
//   lastSignOutAt   last LOGOUT or SHUTDOWN that day
//   lockedSec       time away while signed in: locked or asleep (B4: never
//                   counted as idle or active)
//   signInCount     number of LOGINs
//   lastSessionEvent type of the day's last session event

const SIGN_OUT = new Set(['LOGOUT', 'SHUTDOWN']);

// Pure. events: [{ type, occurredAt }] for one person, sorted or not,
// including the last event before dayStartMs (to know whether the day began
// locked). activity: [{ startMs, endMs }] for that day. untilMs: where an
// open away period stops (end of day, or now for today).
export function attendanceForDay(events, activity, { dayStartMs, dayEndMs, nowMs = Date.now() }) {
  const evs = (events || [])
    .map((e) => ({ type: e.type, at: new Date(e.occurredAt).getTime() }))
    .sort((a, b) => a.at - b.at);
  const inDay = evs.filter((e) => e.at >= dayStartMs && e.at < dayEndMs);
  const before = evs.filter((e) => e.at < dayStartMs);

  // Away state machine. Locked: LOCK until UNLOCK, a new LOGIN or a sign-out.
  // Asleep: SLEEP until WAKE, AGENT_START, LOGIN or a sign-out.
  let locked = false, asleep = false;
  const apply = (t) => {
    if (t === 'LOCK') locked = true;
    else if (t === 'UNLOCK') locked = false;
    else if (t === 'SLEEP') asleep = true;
    else if (t === 'WAKE' || t === 'AGENT_START') asleep = false;
    else if (t === 'LOGIN' || SIGN_OUT.has(t)) { locked = false; asleep = false; }
  };
  for (const e of before) apply(e.type);

  const away = [];
  let awayFrom = locked || asleep ? dayStartMs : null;
  for (const e of inDay) {
    apply(e.type);
    const isAway = locked || asleep;
    if (isAway && awayFrom == null) awayFrom = e.at;
    else if (!isAway && awayFrom != null) { away.push({ startMs: awayFrom, endMs: e.at }); awayFrom = null; }
  }
  if (awayFrom != null) {
    const stop = Math.min(dayEndMs, nowMs);
    if (stop > awayFrom) away.push({ startMs: awayFrom, endMs: stop });
  }

  const logins = inDay.filter((e) => e.type === 'LOGIN');
  const signOuts = inDay.filter((e) => SIGN_OUT.has(e.type));
  let firstSignInAt = logins.length ? new Date(logins[0].at) : null;
  let signInEstimated = false;
  if (!firstSignInAt) {
    const first = (activity || []).filter((a) => a.endMs > a.startMs).reduce((m, a) => Math.min(m, a.startMs), Infinity);
    if (Number.isFinite(first)) { firstSignInAt = new Date(first); signInEstimated = true; }
  }
  return {
    firstSignInAt,
    signInEstimated,
    lastSignOutAt: signOuts.length ? new Date(signOuts[signOuts.length - 1].at) : null,
    lockedSec: Math.round(away.reduce((n, p) => n + (p.endMs - p.startMs), 0) / 1000),
    signInCount: logins.length,
    lastSessionEvent: inDay.length ? inDay[inDay.length - 1].type : null,
    away,
  };
}

// Pure: drop the parts of idle activity that fall inside away periods, so a
// locked or sleeping PC never adds idle time (B4). Active pieces are kept.
export function clipIdleToPresence(pieces, away) {
  if (!away?.length) return pieces;
  const out = [];
  for (const p of pieces) {
    if (!p.isIdle) { out.push(p); continue; }
    let parts = [p];
    for (const a of away) {
      const next = [];
      for (const q of parts) {
        if (a.endMs <= q.startMs || a.startMs >= q.endMs) { next.push(q); continue; }
        if (a.startMs > q.startMs) next.push({ ...q, endMs: a.startMs });
        if (a.endMs < q.endMs) next.push({ ...q, startMs: a.endMs });
      }
      parts = next;
    }
    out.push(...parts);
  }
  return out;
}
