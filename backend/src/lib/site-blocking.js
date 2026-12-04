// Website blocking (PT-110). A company keeps a list of sites staff may not
// open on work PCs. The per-machine service on each PC (PT-118) reads it from
// GET /api/monitoring/machine-policy and writes it into the browsers' own
// enterprise policies (Edge/Chrome URLBlocklist, Firefox WebsiteFilter), so
// the browser shows its own "blocked by your organisation" page. Needs the
// admin (per-machine) install.

import { isOfficeTime } from './outside-hours.js';

export const BLOCKING_MODES = ['ALWAYS', 'OFFICE_HOURS'];
const MAX_SITES = 200;

// Pure. One site per line or comma: "https://www.YouTube.com/watch" ->
// "youtube.com". A leading "*." is kept off: the browser rule for
// "youtube.com" already covers every subdomain. Invalid entries are dropped.
export function normaliseSites(input) {
  const out = [];
  for (const raw of String(input || '').split(/[\n,;]+/)) {
    let s = raw.trim().toLowerCase();
    if (!s) continue;
    s = s.replace(/^[a-z]+:\/\//, '').replace(/^\*\./, '').replace(/^www\./, '');
    s = s.split(/[/?#]/)[0].replace(/:\d+$/, '');
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) || s.length > 253) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= MAX_SITES) break;
  }
  return out;
}

// Pure. Should the list be applied right now? cfg from officeConfig().
export function blockingActive(setting, cfg, now = new Date()) {
  if (!setting?.blockingEnabled) return false;
  if (setting.blockingMode === 'OFFICE_HOURS') return isOfficeTime(now.getTime(), cfg);
  return true;
}
