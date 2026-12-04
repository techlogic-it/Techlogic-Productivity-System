// PT-109: apps and websites people actually used that nobody has classified
// yet, so an admin can sort them in one click instead of typing process
// names. Apps: processes in neither the global catalogue nor the company's
// own list. Sites: browser page titles that no title rule matches, grouped
// by the site name at the end of the title ("Feed | LinkedIn" -> "linkedin").

import prisma from '../prisma.js';
import { effectiveClassification } from './monitoring-rollup.js';

export const BROWSERS = new Set(['MSEDGE.EXE', 'CHROME.EXE', 'FIREFOX.EXE', 'BRAVE.EXE', 'OPERA.EXE', 'IEXPLORE.EXE', 'ARC.EXE', 'VIVALDI.EXE']);
const IGNORED = new Set(['LOCKED', 'UNKNOWN', 'IDLE']);
const BROWSER_SUFFIX = /\s*[-—]\s*(?:(?:Work|Personal|Profile \d+|InPrivate)\s*[-—]\s*)?(?:Microsoft\s*Edge|Google Chrome|Mozilla Firefox|Brave|Opera|Vivaldi|Arc)\s*$/i;

// Pure. The site part of a browser title: the last " - " / " | " / " — " segment
// once the browser's own name is removed. null when nothing usable is left.
export function siteKeyword(title) {
  const t = String(title || '').replace(BROWSER_SUFFIX, '').replace(/^\(\d+\)\s*/, '').trim();
  if (!t) return null;
  const parts = t.split(/\s+[-|—–]\s+/).map((p) => p.trim()).filter(Boolean);
  const last = (parts[parts.length - 1] || '').toLowerCase();
  if (!last || last.length > 40 || /^(new tab|untitled|start page)$/.test(last)) return null;
  return last;
}

// Pure. appRows: [{ processName, sec }]; known: Set of upper-case process
// names already classified (catalogue + company). Returns the top `limit`.
export function uncategorisedApps(appRows, known, limit = 50) {
  return appRows
    .map((r) => ({ processName: String(r.processName || '').toUpperCase(), sec: Number(r.sec) || 0 }))
    .filter((r) => r.processName && !IGNORED.has(r.processName) && !BROWSERS.has(r.processName) && !known.has(r.processName))
    .sort((a, b) => b.sec - a.sec)
    .slice(0, limit);
}

// Pure. titleRows: [{ windowTitle, sec }]; rules: [{ keyword }] (lower-case
// keywords, as the rollup uses them). Sites no rule catches, by time.
export function uncategorisedSites(titleRows, rules, limit = 30) {
  const bySite = new Map();
  for (const r of titleRows) {
    const title = String(r.windowTitle || '').toLowerCase();
    if (!title || (rules || []).some((x) => x.keyword && title.includes(x.keyword))) continue;
    const site = siteKeyword(r.windowTitle);
    if (!site) continue;
    const cur = bySite.get(site) || { keyword: site, sec: 0, example: r.windowTitle };
    cur.sec += Number(r.sec) || 0;
    bySite.set(site, cur);
  }
  return [...bySite.values()].sort((a, b) => b.sec - a.sec).slice(0, limit);
}

// Last `days` days of one company's activity.
export async function findUncategorised(organisationId, { days = 30, db = prisma } = {}) {
  const since = new Date(Date.now() - days * 86400_000);
  const [appRows, titleRows, cls] = await Promise.all([
    db.$queryRaw`
      SELECT upper(e."processName") AS "processName", SUM(e."durationSec")::bigint AS sec
      FROM "ActivityEvent" e JOIN "MonitoredEmployee" m ON m.id = e."employeeId"
      WHERE m."organisationId" = ${organisationId} AND e."startTime" > ${since} AND e."isIdle" = false
      GROUP BY upper(e."processName") ORDER BY sec DESC LIMIT 300`,
    db.$queryRaw`
      SELECT e."windowTitle" AS "windowTitle", SUM(e."durationSec")::bigint AS sec
      FROM "ActivityEvent" e JOIN "MonitoredEmployee" m ON m.id = e."employeeId"
      WHERE m."organisationId" = ${organisationId} AND e."startTime" > ${since} AND e."isIdle" = false
        AND upper(e."processName") IN ('MSEDGE.EXE','CHROME.EXE','FIREFOX.EXE','BRAVE.EXE','OPERA.EXE','IEXPLORE.EXE','ARC.EXE','VIVALDI.EXE')
        AND e."windowTitle" IS NOT NULL
      GROUP BY e."windowTitle" ORDER BY sec DESC LIMIT 1000`,
    effectiveClassification(organisationId),
  ]);
  const known = new Set([...cls.byProc.keys()].map((k) => k.toUpperCase()));
  return { apps: uncategorisedApps(appRows, known), sites: uncategorisedSites(titleRows, cls.titleRules), days };
}
