// Live presence board (story C5): who is signed in right now, grouped by
// department, with status, the category of the app in use (never the window
// title, for privacy) and time in that state.

import { liveStatus } from './live-status.js';
import { resolveClassification } from './monitoring-rollup.js';

const CURRENT_MS = 15 * 60_000; // an app counts as "current" if used in the last 15 min
const catLabel = (c) => (c || 'Uncategorised').replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());
const ORDER = { active: 0, idle: 1, locked: 2, signed_out: 3, off: 4, not_reporting: 5 };

// Pure. employees: [{ id, displayName, upn, group: { id, name }, primaryDevice: { health } }]
// lastSession: Map(id -> { type, at }); lastEvent: Map(id -> { processName,
// windowTitle, isIdle, endTime }); classify(processName, windowTitle) -> { category }.
export function presenceBoard(employees, { lastSession = new Map(), lastEvent = new Map(), classify, now = Date.now() }) {
  const groups = new Map();
  for (const e of employees) {
    const live = liveStatus(e.primaryDevice?.health ?? null, lastSession.get(e.id));
    const ev = lastEvent.get(e.id);
    const recent = ev && !ev.isIdle && now - new Date(ev.endTime).getTime() <= CURRENT_MS;
    const showApp = recent && (live.key === 'active' || live.key === 'idle');
    const person = {
      employeeId: e.id,
      name: e.displayName || e.upn || 'Unnamed',
      status: live.status,
      key: live.key,
      since: live.since,
      category: showApp ? catLabel(classify(ev.processName, ev.windowTitle)?.category) : null,
    };
    const gid = e.group?.id || '';
    if (!groups.has(gid)) groups.set(gid, { groupId: gid || null, name: e.group?.name || 'No department', people: [] });
    groups.get(gid).people.push(person);
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.people.sort((a, b) => (ORDER[a.key] ?? 9) - (ORDER[b.key] ?? 9) || a.name.localeCompare(b.name));
    g.counts = g.people.reduce((m, p) => ({ ...m, [p.key]: (m[p.key] || 0) + 1 }), {});
  }
  return out.sort((a, b) => (a.groupId ? 0 : 1) - (b.groupId ? 0 : 1) || a.name.localeCompare(b.name));
}

// Latest activity event per employee in the last 15 minutes.
export async function latestEventByEmployee(prisma, employeeIds) {
  if (!employeeIds.length) return new Map();
  const rows = await prisma.$queryRaw`
    SELECT DISTINCT ON ("employeeId") "employeeId", "processName", "windowTitle", "isIdle", "endTime"
    FROM "ActivityEvent" WHERE "employeeId" = ANY(${employeeIds}::text[]) AND "endTime" > now() - interval '15 minutes'
    ORDER BY "employeeId", "endTime" DESC`;
  return new Map(rows.map((r) => [r.employeeId, r]));
}

export function classifierFor({ byProc, titleRules }) {
  return (processName, windowTitle) => resolveClassification(processName, windowTitle, byProc, titleRules);
}
