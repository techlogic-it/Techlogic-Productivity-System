// Pure helpers for the customer data-gap report (story I6). No database here,
// so the rules are unit-tested; scripts/i6-gap-report.js does the reading.

export const CURRENT_AGENT_VERSION = 'win-0.8.2';

const isoDay = (d) => d.toISOString().slice(0, 10);

// Working days (YYYY-MM-DD, UTC calendar) in [from, to], inclusive.
// workingDays: "1,2,3,4,5" style string, 1 = Monday ... 7 = Sunday.
export function workingDaysBetween(from, to, workingDays = '1,2,3,4,5') {
  const allowed = new Set(String(workingDays).split(',').map((s) => Number(s.trim())).filter(Boolean));
  const out = [];
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));
  while (d <= end) {
    const dow = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
    if (allowed.has(dow)) out.push(isoDay(d));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// Working days with no recorded activity. dataDays: Set of YYYY-MM-DD.
export function missingDays(workingDayList, dataDays) {
  return workingDayList.filter((day) => !dataDays.has(day));
}

// "win-0.8.1" < "win-0.8.2"; unknown or unparsable versions count as outdated.
export function isOutdated(version, current = CURRENT_AGENT_VERSION) {
  const parse = (v) => {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
    return m ? m.slice(1).map(Number) : null;
  };
  const a = parse(version);
  const b = parse(current);
  if (!a || !b) return true;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

// Groups consecutive days into ranges for readable output: "3-7 Nov, 12 Nov".
export function dayRanges(days) {
  const sorted = [...days].sort();
  const ranges = [];
  for (const day of sorted) {
    const last = ranges[ranges.length - 1];
    const prev = last ? new Date(`${last[1]}T00:00:00Z`) : null;
    const cur = new Date(`${day}T00:00:00Z`);
    const gap = prev ? Math.round((cur - prev) / 86400_000) : 0;
    if (prev && (gap === 1 || (gap === 3 && prev.getUTCDay() === 5))) last[1] = day; // Fri to Mon is contiguous
    else ranges.push([day, day]);
  }
  const fmt = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return ranges.map(([a, b]) => (a === b ? fmt(a) : `${fmt(a)} to ${fmt(b)}`)).join(', ');
}

export function csvEscape(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
