import { useState, useEffect, Fragment } from 'react';
import { useNavigate } from 'react-router-dom';
import portalApi from '../portalApi';
import { usePortalAuth, isProvider as isProviderRole } from '../PortalAuthContext';
import { fmtDateInput, fmtDur, pctColour } from '../portalUtils';
import { HATCH } from '../components/DayStrip';

const fmtDay = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

// Date range for a preset.
function rangeFor(preset) {
  const now = new Date();
  if (preset === 'today') return [now, now];
  if (preset === 'yesterday') { const y = new Date(now); y.setDate(now.getDate() - 1); return [y, y]; }
  if (preset === 'week') {
    const mon = new Date(now);
    mon.setDate(now.getDate() - ((now.getDay() + 6) % 7)); // Monday of this week
    return [mon, now];
  }
  if (preset === 'month') return [new Date(now.getFullYear(), now.getMonth(), 1), now];
  if (preset === '7d') { const f = new Date(now); f.setDate(now.getDate() - 6); return [f, now]; }
  return [null, null];
}

const fmtLate = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`);

// Last-seen timestamp → a short, relative-ish label for the "Not seen" report.
function fmtLastSeen(iso) {
  if (!iso) return 'Never';
  const d = new Date(iso);
  const days = Math.floor((dateOnly(new Date()) - dateOnly(d)) / 86400000);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  return `${fmtDay(fmtDateInput(d))}, ${time}`;
}
function dateOnly(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }

const TABS = [['attendance', 'Attendance'], ['late', 'Late arrivals'], ['notSeen', 'Not seen'], ['productivity', 'Productivity']];

export default function PortalReports() {
  const navigate = useNavigate();
  const { user, org } = usePortalAuth();
  const isProvider = isProviderRole(user.role);

  const [tab, setTab] = useState('late');

  const [companyId, setCompanyId] = useState('');
  const [companies, setCompanies] = useState([]);
  const reportOrgId = isProvider ? companyId : org?.id;
  const canFilterDept = !!reportOrgId && (isProvider || user.role === 'ORG_ADMIN' || user.role === 'MANAGER');

  const [preset, setPreset] = useState('week');
  const [[f0, t0]] = useState(rangeFor('week'));
  const [fromDate, setFromDate] = useState(fmtDateInput(f0));
  const [toDate, setToDate] = useState(fmtDateInput(t0));
  const [groupId, setGroupId] = useState('');
  const [groups, setGroups] = useState([]);
  const [rows, setRows] = useState([]);
  const [notSeenRows, setNotSeenRows] = useState([]);
  const [productivityRows, setProductivityRows] = useState([]);
  const [attendance, setAttendance] = useState({ rows: [], multiDay: false }); // C4
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState(null);

  useEffect(() => {
    if (isProvider) portalApi.get('/orgs/organisations').then((r) => setCompanies(r.data || [])).catch(() => {});
  }, [isProvider]);

  // Reset the department filter when the selected company changes.
  useEffect(() => { setGroupId(''); }, [companyId]);

  useEffect(() => {
    if (!canFilterDept || !reportOrgId) { setGroups([]); return; }
    portalApi.get(`/orgs/organisations/${reportOrgId}/groups`).then((r) => setGroups(r.data || [])).catch(() => {});
  }, [canFilterDept, reportOrgId]);

  const applyPreset = (p) => {
    setPreset(p);
    if (p === 'custom') return;
    const [a, b] = rangeFor(p);
    setFromDate(fmtDateInput(a)); setToDate(fmtDateInput(b));
  };

  useEffect(() => {
    setLoading(true); setError('');
    const q = new URLSearchParams({ fromDate, toDate });
    if (groupId) q.set('groupId', groupId);
    if (isProvider && companyId) q.set('organisationId', companyId);
    const endpoint = tab === 'attendance' ? '/monitoring/attendance' : tab === 'late' ? '/monitoring/late-report' : tab === 'notSeen' ? '/monitoring/no-activity' : '/monitoring/summary';
    portalApi.get(`${endpoint}?${q.toString()}`)
      .then((r) => {
        if (tab === 'attendance') setAttendance(r.data || { rows: [], multiDay: false });
        else if (tab === 'late') setRows(r.data?.rows || []);
        else if (tab === 'notSeen') setNotSeenRows(r.data?.rows || []);
        else setProductivityRows([...(r.data?.employees || [])].sort((a, b) => b.productiveSec - a.productiveSec));
      })
      .catch((e) => setError(e.response?.data?.error || 'Failed to load'))
      .finally(() => setLoading(false));
  }, [tab, fromDate, toDate, groupId, companyId]);

  // C4: CSV built by the server from the same rows as the table.
  const exportAttendance = async () => {
    const q = new URLSearchParams({ fromDate, toDate, format: 'csv' });
    if (groupId) q.set('groupId', groupId);
    if (isProvider && companyId) q.set('organisationId', companyId);
    const r = await portalApi.get(`/monitoring/attendance?${q}`, { responseType: 'blob' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(r.data);
    a.download = `attendance-${fromDate}_to_${toDate}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const PRESETS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month'], ['7d', 'Last 7 days'], ['custom', 'Custom']];

  return (
    <div className="max-w-5xl">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <div className="flex rounded-lg border border-gray-300 overflow-hidden">
          {TABS.map(([t, label]) => (
            <button key={t} onClick={() => setTab(t)}
              className={`px-3 py-1.5 text-sm font-semibold ${tab === t ? 'bg-gray-800 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>{label}</button>
          ))}
        </div>
        <div className="flex items-center gap-2 text-sm flex-wrap">
          <div className="flex rounded-lg border border-gray-300 overflow-hidden">
            {PRESETS.map(([p, label]) => (
              <button key={p} onClick={() => applyPreset(p)}
                className={`px-3 py-1.5 ${preset === p ? 'bg-teal-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>{label}</button>
            ))}
          </div>
          {isProvider && (
            <select value={companyId} onChange={(e) => setCompanyId(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
              <option value="">All companies</option>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          {canFilterDept && groups.length > 0 && (
            <select value={groupId} onChange={(e) => setGroupId(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
              <option value="">All departments</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          )}
        </div>
      </div>

      {preset === 'custom' && (
        <div className="flex items-center gap-2 text-sm mb-4">
          <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1" />
          <span className="text-gray-400">→</span>
          <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1" />
        </div>
      )}

      <p className="text-sm text-gray-500 mb-4">
        {tab === 'attendance'
          ? 'Every monitored person with first sign-in, last sign-out and time away (locked or asleep while signed in). Over several days the times are averages across the days present. "est." means there was no sign-in event, so the first activity is used.'
          : tab === 'late'
          ? "“Late” = the first activity of a working day starts after the company's office-start time. Non-working days and days with no activity are ignored."
          : tab === 'notSeen'
          ? 'Working days in range with nothing logged at all. "No data: agent not reporting" means the monitoring on their PC has stopped, so we cannot tell whether they worked (check the Devices page). "No sign-in recorded" means the PC was reporting normally but was not used (day off or working elsewhere).'
          : 'Active, productive and idle time totalled over the selected range, ranked by most productive time first. Coverage is the share of office time the agent was reporting; time with no data is left out of productivity. Click anyone to open their own page for the day-by-day detail.'}
      </p>

      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        {loading ? (
          <div className="p-6 text-gray-400 text-sm">Loading…</div>
        ) : tab === 'attendance' ? (
          attendance.rows.length === 0 ? (
            <div className="p-6 text-gray-400 text-sm">No monitored people in scope.</div>
          ) : (
          <div className="overflow-x-auto">
            <div className="flex justify-end px-3 pt-3">
              <button onClick={exportAttendance} className="rounded-lg bg-gray-800 hover:bg-gray-700 text-white px-3 py-1.5 text-sm">Export CSV</button>
            </div>
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
                <tr>
                  <th className="text-left font-medium px-3 py-2">Person</th>
                  <th className="text-left font-medium px-3 py-2">Department</th>
                  <th className="text-center font-medium px-3 py-2">First sign-in{attendance.multiDay ? ' (avg)' : ''}</th>
                  <th className="text-center font-medium px-3 py-2">Last sign-out{attendance.multiDay ? ' (avg)' : ''}</th>
                  <th className="text-right font-medium px-3 py-2">Time away</th>
                  <th className="text-right font-medium px-3 py-2">Days present</th>
                </tr>
              </thead>
              <tbody>
                {attendance.rows.map((r) => (
                  <tr key={r.employeeId} onClick={() => navigate(`/portal/employees/${r.employeeId}${attendance.multiDay ? '' : `?date=${fromDate}`}`)}
                    className="border-t border-gray-100 hover:bg-gray-50 cursor-pointer">
                    <td className="px-3 py-2 font-medium text-gray-800">{r.name}</td>
                    <td className="px-3 py-2 text-gray-500">{r.department || '-'}</td>
                    <td className="px-3 py-2 text-center tabular-nums">{r.firstSignIn || <span className="text-gray-300">-</span>}{r.estimated && <span className="text-xs text-gray-400"> est.</span>}</td>
                    <td className="px-3 py-2 text-center tabular-nums">{r.lastSignOut || <span className="text-gray-300">-</span>}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.timeAway || '-'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.daysPresent}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )
        ) : tab === 'late' ? (
          rows.length === 0 ? (
            <div className="p-6 text-gray-400 text-sm">No tracked working days in this range.</div>
          ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
                <tr>
                  <th className="text-left font-medium px-3 py-2">Employee</th>
                  <th className="text-center font-medium px-3 py-2">Office start</th>
                  <th className="text-center font-medium px-3 py-2">Avg start</th>
                  <th className="text-right font-medium px-3 py-2">Days worked</th>
                  <th className="text-right font-medium px-3 py-2">Late days</th>
                  <th className="text-right font-medium px-3 py-2">On-time</th>
                  <th className="text-right font-medium px-3 py-2">Avg late</th>
                  <th className="text-right font-medium px-3 py-2">Worst</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const open = expandedId === r.employeeId;
                  return (
                  <Fragment key={r.employeeId}>
                  <tr onClick={() => setExpandedId(open ? null : r.employeeId)}
                    className="border-t border-gray-100 hover:bg-gray-50 cursor-pointer">
                    <td className="px-3 py-2 font-medium text-gray-800">
                      <span className="inline-block w-3 text-gray-400">{open ? '▾' : '▸'}</span> {r.displayName}
                    </td>
                    <td className="px-3 py-2 text-center text-gray-500">{r.officeStart}</td>
                    <td className="px-3 py-2 text-center tabular-nums text-gray-700 font-medium">{r.avgStart}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.worked}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      <span className={r.late > 0 ? 'text-red-600 font-semibold' : 'text-gray-400'}>{r.late}</span>
                    </td>
                    <td className="px-3 py-2 text-right">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${r.onTimePct >= 90 ? 'bg-green-100 text-green-700' : r.onTimePct >= 70 ? 'bg-amber-100 text-amber-700' : 'bg-red-100 text-red-700'}`}>{r.onTimePct}%</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.late > 0 ? fmtLate(r.avgLateMin) : '—'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-500">{r.late > 0 ? fmtLate(r.worstLateMin) : '—'}</td>
                  </tr>
                  {open && (
                    <tr className="bg-gray-50/60">
                      <td colSpan={8} className="px-6 py-3">
                        <div className="text-xs text-gray-500 mb-2">Each working day's start time — click to open that day</div>
                        <div className="flex flex-wrap gap-2">
                          {(r.days || []).map((d) => (
                            <button key={d.date} onClick={() => navigate(`/portal/employees/${r.employeeId}?date=${d.date}`)}
                              className={`rounded-lg border px-2.5 py-1 text-xs ${d.lateBy > 0 ? 'border-red-200 bg-red-50 text-red-700' : 'border-gray-200 bg-white text-gray-700'} hover:bg-gray-100`}>
                              <span className="text-gray-400">{fmtDay(d.date)}</span> <span className="font-semibold">{d.start}</span>
                              {d.lateBy > 0 && <span className="ml-1 text-red-500">+{fmtLate(d.lateBy)}</span>}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          )
        ) : tab === 'notSeen' ? (
          notSeenRows.length === 0 ? (
          <div className="p-6 text-gray-400 text-sm">Everyone in scope was seen on every working day in this range.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
                <tr>
                  <th className="text-left font-medium px-3 py-2">Employee</th>
                  <th className="text-right font-medium px-3 py-2">Missing days</th>
                  <th className="text-right font-medium px-3 py-2">Working days</th>
                  <th className="text-left font-medium px-3 py-2">Last seen</th>
                  <th className="text-left font-medium px-3 py-2">Why</th>
                </tr>
              </thead>
              <tbody>
                {notSeenRows.map((r) => {
                  const open = expandedId === r.employeeId;
                  return (
                  <Fragment key={r.employeeId}>
                  <tr onClick={() => setExpandedId(open ? null : r.employeeId)}
                    className="border-t border-gray-100 hover:bg-gray-50 cursor-pointer">
                    <td className="px-3 py-2 font-medium text-gray-800">
                      <span className="inline-block w-3 text-gray-400">{open ? '▾' : '▸'}</span> {r.displayName}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${r.missingCount === r.workingDays ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-700'}`}>{r.missingCount}</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.workingDays}</td>
                    <td className="px-3 py-2 text-gray-500">{fmtLastSeen(r.lastSeenAt)}</td>
                    <td className="px-3 py-2">{r.agentNotReporting
                      ? <span className="inline-block rounded px-2 py-0.5 text-xs font-semibold text-amber-900" style={HATCH}>No data: agent not reporting</span>
                      : <span className="text-xs text-gray-500">No sign-in recorded</span>}</td>
                  </tr>
                  {open && (
                    <tr className="bg-gray-50/60">
                      <td colSpan={5} className="px-6 py-3">
                        <div className="text-xs text-gray-500 mb-2">Days with nothing logged — click to open that day</div>
                        <div className="flex flex-wrap gap-2">
                          {r.missingDays.map((date) => (
                            <button key={date} onClick={() => navigate(`/portal/employees/${r.employeeId}?date=${date}`)}
                              className="rounded-lg border border-red-200 bg-red-50 text-red-700 px-2.5 py-1 text-xs hover:bg-red-100">
                              {fmtDay(date)}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          )
        ) : productivityRows.length === 0 ? (
          <div className="p-6 text-gray-400 text-sm">No activity in this range.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
                <tr>
                  <th className="text-left font-medium px-3 py-2">Employee</th>
                  <th className="text-right font-medium px-3 py-2">Active</th>
                  <th className="text-right font-medium px-3 py-2">Productive</th>
                  <th className="text-right font-medium px-3 py-2">Neutral</th>
                  <th className="text-right font-medium px-3 py-2">Non-prod</th>
                  <th className="text-right font-medium px-3 py-2">Idle</th>
                  <th className="text-right font-medium px-3 py-2">Overtime</th>
                  <th className="text-right font-medium px-3 py-2">Productivity</th>
                  <th className="text-right font-medium px-3 py-2" title="Share of office time the agent was reporting. Time with no data is left out of productivity.">Coverage</th>
                </tr>
              </thead>
              <tbody>
                {productivityRows.map((r) => (
                  <tr key={r.employeeId} onClick={() => navigate(`/portal/employees/${r.employeeId}`)}
                    className="border-t border-gray-100 hover:bg-gray-50 cursor-pointer">
                    <td className="px-3 py-2 font-medium text-gray-800">{r.displayName}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{fmtDur(r.activeSec)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-green-700">{fmtDur(r.productiveSec)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">{fmtDur(r.neutralSec)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-red-600">{fmtDur(r.nonProductiveSec)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-400">{fmtDur(r.idleSec)}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-gray-600">
                      {fmtDur(r.overtimeSec)}{r.overtimeSec > 0 && <div className="text-xs text-gray-400">{r.overtimePct ?? 0}% prod</div>}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${pctColour(r.productivityPct)}`}>{r.productivityPct}%</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums" title={r.noDataSec ? `No data: agent not reporting for ${fmtDur(r.noDataSec)}` : ''}>
                      {r.coveragePct == null ? <span className="text-gray-300">-</span> : <span className={r.coveragePct < 90 ? 'text-amber-700 font-semibold' : 'text-gray-500'}>{r.coveragePct}%</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
