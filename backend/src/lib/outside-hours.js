// Outside office hours (story OH1). Each company chooses what happens to
// activity outside its office hours, and a person can override it:
//   OVERTIME  record it and report it as overtime (the default, as before)
//   IGNORE    do not track it at all
// With IGNORE the agent pauses outside office hours (agent 1.0.1+), and the
// server also drops anything outside office hours on upload, so an older agent
// or a PC with a wrong clock can never store out-of-hours data.

import { localTimeInfo, splitAtLocalMidnight, officeConfigFor } from './monitoring-rollup.js';
import prisma from '../prisma.js';

export const OUTSIDE_HOURS_MODES = ['OVERTIME', 'IGNORE'];

// Pure. The person's own choice wins, else the company's, else OVERTIME.
export function effectiveOutsideHours(setting, employee) {
  const own = employee?.outsideHours;
  if (OUTSIDE_HOURS_MODES.includes(own)) return own;
  return OUTSIDE_HOURS_MODES.includes(setting?.outsideHours) ? setting.outsideHours : 'OVERTIME';
}

// Pure. Is this instant inside office hours? cfg from officeConfig().
export function isOfficeTime(ms, cfg) {
  const { dayNum, minutesOfDay } = localTimeInfo(new Date(ms), cfg.timezone);
  return cfg.days.has(dayNum) && minutesOfDay >= cfg.startMin && minutesOfDay < cfg.endMin;
}

// Pure. The parts of [startMs, endMs) that fall inside office hours, as
// [{ startMs, endMs }]. Works per local day, so it follows the company's time
// zone and handles intervals that cross midnight.
export function clipToOffice(startMs, endMs, cfg) {
  const out = [];
  if (!(endMs > startMs)) return out;
  for (const day of splitAtLocalMidnight(startMs, endMs, cfg.timezone)) {
    const { dayNum, minutesOfDay } = localTimeInfo(new Date(day.startMs), cfg.timezone);
    if (!cfg.days.has(dayNum)) continue;
    // Local midnight of this piece's day, from its own local time of day.
    const midnight = day.startMs - (minutesOfDay * 60_000 + (day.startMs % 60_000));
    const s = Math.max(day.startMs, midnight + cfg.startMin * 60_000);
    const e = Math.min(day.endMs, midnight + cfg.endMin * 60_000);
    if (e > s) out.push({ startMs: s, endMs: e });
  }
  return out;
}

// Pure. Applies IGNORE to one upload: activity is clipped to office hours
// (a piece after the first gets a derived clientEventId), session events
// outside office hours are dropped. OVERTIME returns the input unchanged.
export function filterUpload({ activity, session }, mode, cfg) {
  if (mode !== 'IGNORE') return { activity, session, dropped: 0 };
  let dropped = 0;
  const keptActivity = [];
  for (const e of activity) {
    const parts = clipToOffice(e.startTime.getTime(), e.endTime.getTime(), cfg);
    if (!parts.length) { dropped++; continue; }
    parts.forEach((p, i) => keptActivity.push({
      ...e,
      clientEventId: i === 0 ? e.clientEventId : `${e.clientEventId}:${i + 1}`.slice(0, 100),
      startTime: new Date(p.startMs),
      endTime: new Date(p.endMs),
      durationSec: Math.round((p.endMs - p.startMs) / 1000),
    }));
  }
  const keptSession = session.filter((s) => {
    const keep = isOfficeTime(s.occurredAt.getTime(), cfg);
    if (!keep) dropped++;
    return keep;
  });
  return { activity: keptActivity, session: keptSession, dropped };
}

// What one person gets: the mode plus their office hours (team overrides
// applied). The agent receives this in its policy.
export async function outsideHoursFor(organisationId, employee, db = prisma) {
  const setting = await db.monitoringSetting.findUnique({ where: { organisationId }, select: { outsideHours: true } });
  const mode = effectiveOutsideHours(setting, employee);
  const cfg = await officeConfigFor(organisationId, employee?.groupId ?? null);
  return { mode, cfg };
}

// The office hours as the agent wants them: "HH:mm" strings, ISO weekday
// numbers (1 = Monday) and the IANA time zone.
export function agentOfficeHours(cfg) {
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { officeStart: hhmm(cfg.startMin), officeEnd: hhmm(cfg.endMin), workingDays: [...cfg.days].sort(), timezone: cfg.timezone };
}

const hhmmToMin = (v) => {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// PT-104 (pure): may a screenshot be taken at this instant? setting holds
// screenshotStart/End ("HH:mm", local); cfg gives the working days and zone.
// No window set = always (the screenshot switch alone decides).
export function inScreenshotWindow(ms, setting, cfg) {
  const start = hhmmToMin(setting?.screenshotStart);
  const end = hhmmToMin(setting?.screenshotEnd);
  if (start == null || end == null || end <= start) return true;
  const { dayNum, minutesOfDay } = localTimeInfo(new Date(ms), cfg.timezone);
  return cfg.days.has(dayNum) && minutesOfDay >= start && minutesOfDay < end;
}
