// Customer data-gap report (story I6, PT-52). READ-ONLY: it never writes to the
// database. Run by the account owner before contacting each customer.
//
// Per company, for the last 30 days:
//   1. people with no recorded activity on working days (company calendar)
//   2. active devices last seen more than 2 days ago
//   3. people turned away: seat limit or deactivated (incl. "agent still sending")
//   4. devices running an agent older than the current release
//
// Output: one Markdown report per company plus one CSV of all findings, in
// ./gap-reports/<date>/ (override with --out <dir>), and a summary table.
//
// Usage: node scripts/i6-gap-report.js [--days 30] [--out ./gap-reports] [--org <organisationId>]
import fs from 'fs';
import path from 'path';
import prisma from '../src/prisma.js';
import { CURRENT_AGENT_VERSION, workingDaysBetween, missingDays, isOutdated, dayRanges, csvEscape } from '../src/lib/gap-report.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const DAYS = Number(arg('days', 30));
const STALE_DEVICE_DAYS = 2;
const today = new Date();
const from = new Date(today.getTime() - DAYS * 86400_000);
const outDir = path.resolve(arg('out', './gap-reports'), today.toISOString().slice(0, 10));
const onlyOrg = arg('org', null);

const REASON = { UNINSTALLED: 'agent uninstalled', REMOVED_BY_ADMIN: 'removed by an admin', SEAT_LIMIT: 'seat limit reached' };

async function reportFor(org, csv) {
  const setting = await prisma.monitoringSetting.findFirst({ where: { organisationId: org.id }, select: { workingDays: true } });
  const workDays = setting?.workingDays || '1,2,3,4,5';

  // Yesterday is the last full day; today is still being collected.
  const lastFullDay = new Date(today.getTime() - 86400_000);

  const people = await prisma.monitoredEmployee.findMany({
    where: { organisationId: org.id, isActive: true },
    select: { id: true, displayName: true, upn: true, localAccountKey: true, createdAt: true },
  });
  const summaries = await prisma.activitySummary.findMany({
    where: { organisationId: org.id, summaryDate: { gte: from }, activeSec: { gt: 0 } },
    select: { employeeId: true, summaryDate: true },
  });
  const daysByEmp = new Map();
  for (const s of summaries) {
    if (!daysByEmp.has(s.employeeId)) daysByEmp.set(s.employeeId, new Set());
    daysByEmp.get(s.employeeId).add(s.summaryDate.toISOString().slice(0, 10));
  }
  const gaps = [];
  for (const p of people) {
    const start = p.createdAt > from ? p.createdAt : from; // don't count days before they were first seen
    const expected = workingDaysBetween(start, lastFullDay, workDays);
    const missing = missingDays(expected, daysByEmp.get(p.id) || new Set());
    if (missing.length) gaps.push({ name: p.displayName || p.upn || p.localAccountKey, missing, expected: expected.length });
  }
  gaps.sort((a, b) => b.missing.length - a.missing.length);

  const staleCutoff = new Date(today.getTime() - STALE_DEVICE_DAYS * 86400_000);
  const devices = await prisma.monitoredDevice.findMany({
    where: { organisationId: org.id, status: 'ACTIVE' },
    select: { deviceName: true, lastSeenAt: true, agentVersion: true },
  });
  const stale = devices.filter((d) => !d.lastSeenAt || d.lastSeenAt < staleCutoff)
    .sort((a, b) => (a.lastSeenAt?.getTime() || 0) - (b.lastSeenAt?.getTime() || 0));
  const outdated = devices.filter((d) => isOutdated(d.agentVersion));

  const deactivated = await prisma.monitoredEmployee.findMany({
    where: { organisationId: org.id, isActive: false, updatedAt: { gte: from } },
    select: { displayName: true, upn: true, localAccountKey: true, deactivatedReason: true, deactivatedAt: true, updatedAt: true },
  });
  const rejected = await prisma.notMonitoredLog.findMany({
    where: { organisationId: org.id, resolvedAt: null, lastSeenAt: { gte: from } },
    include: { device: { select: { deviceName: true } } },
  });

  const name = (p) => p.displayName || p.upn || p.localAccountKey;
  const fmt = (d) => (d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never');

  for (const g of gaps) csv.push([org.name, 'no_data_on_working_days', g.name, '', `${g.missing.length} of ${g.expected}`, dayRanges(g.missing)]);
  for (const d of stale) csv.push([org.name, 'device_not_seen', '', d.deviceName, fmt(d.lastSeenAt), d.agentVersion || '']);
  for (const r of rejected) csv.push([org.name, 'not_monitored', r.displayName || r.localAccountKey, r.device?.deviceName || '', REASON[r.reason] || r.reason, `since ${fmt(r.firstSeenAt)}, ${r.count} upload(s) refused`]);
  for (const e of deactivated) csv.push([org.name, 'deactivated', name(e), '', REASON[e.deactivatedReason] || 'deactivated (reason not recorded)', fmt(e.deactivatedAt || e.updatedAt)]);
  for (const d of outdated) csv.push([org.name, 'outdated_agent', '', d.deviceName, d.agentVersion || 'unknown', `current ${CURRENT_AGENT_VERSION}`]);

  const md = [
    `# Data-gap report: ${org.name}`,
    '',
    `Period: ${from.toISOString().slice(0, 10)} to ${lastFullDay.toISOString().slice(0, 10)} (${DAYS} days). Working days: ${workDays}. Generated ${fmt(today)}.`,
    '',
    `| Finding | Count |`,
    `|---|---|`,
    `| People with no data on some working days | ${gaps.length} of ${people.length} |`,
    `| Active PCs not seen for over ${STALE_DEVICE_DAYS} days | ${stale.length} of ${devices.length} |`,
    `| People currently turned away (seat limit / removed) | ${rejected.length} |`,
    `| People deactivated in the period | ${deactivated.length} |`,
    `| PCs on an outdated agent | ${outdated.length} of ${devices.length} |`,
    '',
    '## People with missing working days',
    '',
    gaps.length ? ['| Person | Missing days | Dates |', '|---|---|---|', ...gaps.map((g) => `| ${g.name} | ${g.missing.length} of ${g.expected} | ${dayRanges(g.missing)} |`)].join('\n') : 'None.',
    '',
    `## PCs not seen for over ${STALE_DEVICE_DAYS} days`,
    '',
    stale.length ? ['| PC | Last seen | Agent |', '|---|---|---|', ...stale.map((d) => `| ${d.deviceName} | ${fmt(d.lastSeenAt)} | ${d.agentVersion || 'unknown'} |`)].join('\n') : 'None.',
    '',
    '## People turned away',
    '',
    rejected.length ? ['| Person | PC | Reason | Since |', '|---|---|---|---|', ...rejected.map((r) => `| ${r.displayName || r.localAccountKey} | ${r.device?.deviceName || ''} | ${REASON[r.reason] || r.reason} | ${fmt(r.firstSeenAt)} |`)].join('\n') : 'None.',
    '',
    '## People deactivated in the period',
    '',
    deactivated.length ? ['| Person | Reason | When |', '|---|---|---|', ...deactivated.map((e) => `| ${name(e)} | ${REASON[e.deactivatedReason] || 'not recorded (before R1)'} | ${fmt(e.deactivatedAt || e.updatedAt)} |`)].join('\n') : 'None.',
    '',
    `## PCs on an agent older than ${CURRENT_AGENT_VERSION}`,
    '',
    outdated.length ? ['| PC | Agent |', '|---|---|', ...outdated.map((d) => `| ${d.deviceName} | ${d.agentVersion || 'unknown'} |`)].join('\n') : 'None.',
    '',
  ].join('\n');

  return {
    md,
    row: { company: org.name, people: people.length, withGaps: gaps.length, devices: devices.length, staleDevices: stale.length, turnedAway: rejected.length, deactivated: deactivated.length, outdatedAgents: outdated.length },
  };
}

async function main() {
  const orgs = await prisma.organisation.findMany({
    where: { status: 'ACTIVE', ...(onlyOrg ? { id: onlyOrg } : {}) },
    select: { id: true, name: true, slug: true },
    orderBy: { name: 'asc' },
  });
  fs.mkdirSync(outDir, { recursive: true });
  const csv = [['company', 'finding', 'person', 'pc', 'detail', 'more']];
  const rows = [];
  for (const org of orgs) {
    const { md, row } = await reportFor(org, csv);
    fs.writeFileSync(path.join(outDir, `${org.slug || org.id}.md`), md, 'utf8');
    rows.push(row);
  }
  fs.writeFileSync(path.join(outDir, 'all-findings.csv'), csv.map((r) => r.map(csvEscape).join(',')).join('\n'), 'utf8');
  console.log(`Data-gap report (read-only) for ${orgs.length} compan${orgs.length === 1 ? 'y' : 'ies'}, last ${DAYS} days. Written to ${outDir}`);
  console.table(rows);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
