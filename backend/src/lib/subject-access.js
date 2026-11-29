// H5: subject access export. Everything held about one monitored person,
// as CSV files in a ZIP: identity, activity events, daily summaries, session
// events, work-tracker sessions and the list of screenshots (metadata only:
// images are downloaded separately on request, so the ZIP stays small).
import { csvEscape } from './gap-report.js';
import { zipFiles } from './zip.js';

const iso = (v) => (v instanceof Date ? v.toISOString() : v ?? '');

export function toCsv(rows, columns) {
  const head = columns.join(',');
  const body = rows.map((r) => columns.map((c) => csvEscape(iso(r[c]))).join(','));
  return [head, ...body].join('\n') + '\n';
}

export async function buildSubjectAccessExport(prisma, employeeId, now = new Date()) {
  const employee = await prisma.monitoredEmployee.findUnique({
    where: { id: employeeId },
    include: { group: { select: { name: true } }, organisation: { select: { name: true } } },
  });
  if (!employee) return null;
  const byEmp = { where: { employeeId } };
  const [events, summaries, sessions, work, shots] = await Promise.all([
    prisma.activityEvent.findMany({ ...byEmp, orderBy: { startTime: 'asc' } }),
    prisma.activitySummary.findMany({ ...byEmp, orderBy: { summaryDate: 'asc' } }),
    prisma.sessionEvent.findMany({ ...byEmp, orderBy: { occurredAt: 'asc' } }),
    prisma.workSession.findMany({ ...byEmp, orderBy: { startTime: 'asc' }, include: { client: { select: { name: true } } } }),
    prisma.monitoredScreenshot.findMany({ ...byEmp, orderBy: { capturedAt: 'asc' }, select: { id: true, capturedAt: true, deviceId: true } }),
  ]);

  const person = {
    id: employee.id,
    displayName: employee.displayName ?? '',
    upn: employee.upn ?? '',
    company: employee.organisation?.name ?? '',
    team: employee.group?.name ?? '',
    isActive: employee.isActive,
    createdAt: employee.createdAt,
  };
  const counts = { activityEvents: events.length, summaries: summaries.length, sessionEvents: sessions.length, workSessions: work.length, screenshots: shots.length };
  const readme = [
    `Subject access export for ${person.displayName || person.id}`,
    `Generated ${now.toISOString()}`,
    '',
    'Files:',
    `  person.csv              identity as held by the monitoring system`,
    `  activity-events.csv     ${counts.activityEvents} app / window segments (raw data, kept 90 days)`,
    `  daily-summaries.csv     ${counts.summaries} per-day totals`,
    `  session-events.csv      ${counts.sessionEvents} sign-in, lock, unlock and sign-out events`,
    `  work-sessions.csv       ${counts.workSessions} work-tracker tasks`,
    `  screenshots.csv         ${counts.screenshots} screenshots (list only; kept 30 days; images on request)`,
    '',
    'Times are UTC (ISO 8601).',
  ].join('\n');

  const files = [
    { name: 'README.txt', data: readme },
    { name: 'person.csv', data: toCsv([person], Object.keys(person)) },
    { name: 'activity-events.csv', data: toCsv(events, ['startTime', 'endTime', 'durationSec', 'processName', 'windowTitle', 'isIdle', 'deviceId']) },
    { name: 'daily-summaries.csv', data: toCsv(summaries, ['summaryDate', 'activeSec', 'idleSec', 'productiveSec', 'neutralSec', 'nonProductiveSec', 'overtimeSec']) },
    { name: 'session-events.csv', data: toCsv(sessions, ['occurredAt', 'type', 'deviceId']) },
    { name: 'work-sessions.csv', data: toCsv(work.map((w) => ({ ...w, client: w.client?.name ?? '' })), ['startTime', 'endTime', 'taskName', 'client', 'notes']) },
    { name: 'screenshots.csv', data: toCsv(shots, ['id', 'capturedAt', 'deviceId']) },
  ];
  return { zip: zipFiles(files, now), counts, employee };
}
