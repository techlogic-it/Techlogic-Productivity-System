// Attendance report (story C4): one row per monitored person over a date
// range, built from the C3 summary fields. The screen and the CSV use the
// same rows, so they always match.

const hhmm = (d, tz) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(d));
const minutesOf = (d, tz) => { const [h, m] = hhmm(d, tz).split(':').map(Number); return h * 60 + m; };
const fmtMin = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
export const fmtDuration = (sec) => { const s = Math.max(0, Math.round(sec || 0)); const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`; };

// Pure. employees: [{ id, displayName, upn, group: { name } }];
// summaries: ActivitySummary rows with the C3 fields; tzOf(employeeId).
// One day: the actual first sign-in / last sign-out. Several days: the average
// local time across the days present.
export function attendanceRows(employees, summaries, tzOf = () => 'Europe/London') {
  const byEmp = new Map();
  for (const s of summaries) {
    if (!byEmp.has(s.employeeId)) byEmp.set(s.employeeId, []);
    byEmp.get(s.employeeId).push(s);
  }
  return employees.map((e) => {
    const tz = tzOf(e.id);
    const days = (byEmp.get(e.id) || []).filter((s) => s.firstSignInAt || s.lastSignOutAt || (s.activeSec || 0) + (s.idleSec || 0) > 0);
    const ins = days.filter((s) => s.firstSignInAt).map((s) => minutesOf(s.firstSignInAt, tz));
    const outs = days.filter((s) => s.lastSignOutAt).map((s) => minutesOf(s.lastSignOutAt, tz));
    const avg = (list) => (list.length ? fmtMin(list.reduce((a, b) => a + b, 0) / list.length) : '');
    const awaySec = days.reduce((n, s) => n + (s.lockedSec || 0), 0);
    return {
      employeeId: e.id,
      name: e.displayName || e.upn || 'Unnamed',
      department: e.group?.name || '',
      daysPresent: days.length,
      firstSignIn: avg(ins),
      lastSignOut: avg(outs),
      estimated: days.some((s) => s.signInEstimated),
      timeAwaySec: awaySec,
      timeAway: days.length ? fmtDuration(awaySec) : '',
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

// Pure: CSV of exactly what the table shows.
export function attendanceCsv(rows, { multiDay = false } = {}) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Person', 'Department', multiDay ? 'First sign-in (average)' : 'First sign-in', multiDay ? 'Last sign-out (average)' : 'Last sign-out', 'Time away', 'Days present', 'Sign-in estimated'];
  const lines = [head.map(esc).join(',')];
  for (const r of rows) lines.push([r.name, r.department, r.firstSignIn, r.lastSignOut, r.timeAway, r.daysPresent, r.estimated ? 'yes' : ''].map(esc).join(','));
  return lines.join('\n');
}
