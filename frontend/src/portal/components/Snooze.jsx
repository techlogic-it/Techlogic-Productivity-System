import { useState, useEffect, useCallback } from 'react';
import portalApi from '../portalApi';

// D9: snooze alerts for a person or device while they are on leave, a leaver,
// or a spare PC. While snoozed the PC shows "Offline (expected)" and no alert
// is sent; alerts resume the day after the end date if it is still silent.
export const REASONS = [['HOLIDAY', 'Holiday'], ['SICK', 'Sick'], ['SPARE_PC', 'Spare PC'], ['LEAVER', 'Leaver'], ['OTHER', 'Other']];
const input = 'rounded-lg border border-gray-300 px-2 py-1 text-sm';
const fmtDate = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const today = () => new Date().toISOString().slice(0, 10);

// Inline control for one person (employeeId) or one device (deviceId).
export function SnoozeControl({ employeeId, deviceId, orgQuery = '', canEdit = true }) {
  const [active, setActive] = useState([]);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ untilDate: today(), reason: 'HOLIDAY', note: '' });
  const [error, setError] = useState('');
  const key = employeeId ? `employeeId=${employeeId}` : `deviceId=${deviceId}`;
  const sep = orgQuery ? '&' : '?';
  const load = useCallback(() => {
    portalApi.get(`/monitoring/snoozes${orgQuery}${sep}${key}`).then((r) => setActive(r.data || [])).catch(() => setActive([]));
  }, [orgQuery, sep, key]);
  useEffect(load, [load]);

  const save = async () => {
    setError('');
    try {
      await portalApi.post(`/monitoring/snoozes${orgQuery}`, { employeeId, deviceId, ...form });
      setOpen(false); load();
    } catch (e) { setError(e.response?.data?.error || 'Could not snooze'); }
  };
  const end = async (id) => { await portalApi.delete(`/monitoring/snoozes/${id}${orgQuery}`).catch(() => {}); load(); };

  const current = active[0];
  return (
    <div className="text-sm">
      {current ? (
        <div className="inline-flex items-center gap-2 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-800 px-3 py-1.5">
          <span>Alerts snoozed until {fmtDate(current.untilDate)} ({current.reasonLabel})</span>
          {canEdit && <button onClick={() => end(current.id)} className="text-xs underline">End now</button>}
        </div>
      ) : canEdit && !open ? (
        <button onClick={() => setOpen(true)} className="rounded-lg border border-gray-300 px-3 py-1.5 text-gray-700 hover:bg-gray-50">Snooze alerts…</button>
      ) : null}
      {open && (
        <div className="flex items-center gap-2 flex-wrap mt-2">
          <span className="text-gray-500">Until</span>
          <input type="date" min={today()} value={form.untilDate} onChange={(e) => setForm({ ...form, untilDate: e.target.value })} className={input} />
          <select value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} className={input}>
            {REASONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          <input placeholder="Note (optional)" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} className={`${input} w-40`} />
          <button onClick={save} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-3 py-1 text-sm">Snooze</button>
          <button onClick={() => setOpen(false)} className="text-xs text-gray-500 hover:underline">Cancel</button>
          {error && <span className="text-red-600 text-xs">{error}</span>}
        </div>
      )}
    </div>
  );
}

// Settings card body: everyone snoozed, and the company holiday calendar.
export function LeaveAndHolidays({ orgId, canEditHolidays }) {
  const q = orgId ? `?organisationId=${orgId}` : '';
  const [snoozes, setSnoozes] = useState([]);
  const [hol, setHol] = useState({ calendar: 'UK', days: [] });
  const [newDay, setNewDay] = useState({ date: '', name: '' });
  const load = useCallback(() => {
    portalApi.get(`/monitoring/snoozes${q}`).then((r) => setSnoozes(r.data || [])).catch(() => setSnoozes([]));
    portalApi.get(`/monitoring/holidays${q}`).then((r) => setHol(r.data || { calendar: 'UK', days: [] })).catch(() => {});
  }, [q]);
  useEffect(load, [load]);

  const setCalendar = async (calendar) => { await portalApi.put(`/monitoring/holidays${q}`, { calendar }).catch(() => {}); load(); };
  const addDay = async () => { if (!newDay.date || !newDay.name.trim()) return; await portalApi.post(`/monitoring/holidays${q}`, newDay).catch(() => {}); setNewDay({ date: '', name: '' }); load(); };
  const delDay = async (id) => { await portalApi.delete(`/monitoring/holidays/${id}${q}`).catch(() => {}); load(); };
  const endSnooze = async (id) => { await portalApi.delete(`/monitoring/snoozes/${id}${q}`).catch(() => {}); load(); };

  return (
    <div className="space-y-5">
      <div>
        <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Snoozed now</div>
        {snoozes.length === 0 ? <div className="text-sm text-gray-400">Nobody is snoozed. Snooze a person from their page, or a PC from the Devices page.</div> : (
          <table className="w-full text-sm">
            <tbody>
              {snoozes.map((s) => (
                <tr key={s.id} className="border-t border-gray-100">
                  <td className="py-1.5">{s.employeeName || s.deviceName || 'Unknown'}{s.deviceName && !s.employeeName ? <span className="text-xs text-gray-400"> (PC)</span> : null}</td>
                  <td className="py-1.5 text-gray-500">{s.reasonLabel}</td>
                  <td className="py-1.5 text-gray-500">until {fmtDate(s.untilDate)}</td>
                  <td className="py-1.5 text-right"><button onClick={() => endSnooze(s.id)} className="text-xs text-teal-700 hover:underline">End now</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div>
        <div className="text-xs font-semibold text-gray-500 uppercase mb-2">Holidays (whole company quiet)</div>
        <label className="flex items-center gap-2 text-sm text-gray-700 mb-2">
          <span>Bank holiday calendar</span>
          <select value={hol.calendar} disabled={!canEditHolidays} onChange={(e) => setCalendar(e.target.value)} className={input}>
            <option value="UK">UK (England and Wales)</option>
            <option value="NONE">None</option>
          </select>
        </label>
        <ul className="text-sm text-gray-600 mb-2 max-h-48 overflow-y-auto">
          {hol.days.map((d) => (
            <li key={`${d.source}-${d.date}`} className="flex items-center gap-2 py-0.5">
              <span className="w-36 tabular-nums text-gray-500">{fmtDate(d.date)}</span>
              <span>{d.name}</span>
              {d.source === 'company' && canEditHolidays && <button onClick={() => delDay(d.id)} className="text-xs text-red-600 hover:underline ml-auto">Remove</button>}
            </li>
          ))}
        </ul>
        {canEditHolidays && (
          <div className="flex items-center gap-2 flex-wrap">
            <input type="date" value={newDay.date} onChange={(e) => setNewDay({ ...newDay, date: e.target.value })} className={input} />
            <input placeholder="Name, e.g. Office closed" value={newDay.name} onChange={(e) => setNewDay({ ...newDay, name: e.target.value })} className={`${input} w-56`} />
            <button onClick={addDay} className="rounded-lg border border-gray-300 px-3 py-1 text-sm hover:bg-gray-50">Add company holiday</button>
          </div>
        )}
      </div>
    </div>
  );
}
