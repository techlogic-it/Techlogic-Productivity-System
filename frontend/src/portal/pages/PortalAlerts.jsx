import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import portalApi from '../portalApi';
import { usePortalAuth, isProvider as isProviderRole } from '../PortalAuthContext';

// E6: open and past alerts, acknowledge with a note, link to the device.
// Provider staff see every company in their scope.
const STATES = [['active', 'Open and acknowledged'], ['open', 'Open'], ['acknowledged', 'Acknowledged'], ['resolved', 'Resolved'], ['all', 'All']];
const TYPES = ['AGENT_SILENT', 'AGENT_NEVER_REPORTED', 'AGENT_DEGRADED', 'EMPLOYEE_NOT_MONITORED', 'SEAT_LIMIT_NEAR', 'SEAT_LIMIT_REACHED', 'STORAGE_FAILURE', 'AGENT_OUTDATED', 'CLOCK_SKEW', 'COMPANY_COVERAGE_LOW', 'PLATFORM_INCIDENT'];
const label = (t) => t.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const fmt = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const STATE_STYLE = { OPEN: 'bg-red-100 text-red-800', ACKNOWLEDGED: 'bg-amber-100 text-amber-800', RESOLVED: 'bg-green-100 text-green-800' };

export default function PortalAlerts() {
  const { user } = usePortalAuth();
  const isProvider = isProviderRole(user.role);
  const canAck = user.role !== 'PROVIDER_VIEWER';
  const [rows, setRows] = useState([]);
  const [state, setState] = useState('active');
  const [type, setType] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [companies, setCompanies] = useState([]);
  const [groupId, setGroupId] = useState('');
  const [groups, setGroups] = useState([]);
  const [noteFor, setNoteFor] = useState(null);
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const orgForGroups = isProvider ? companyId : user.organisationId;

  useEffect(() => { if (isProvider) portalApi.get('/orgs/organisations').then((r) => setCompanies(r.data || [])).catch(() => {}); }, [isProvider]);
  useEffect(() => {
    setGroupId('');
    if (!orgForGroups) { setGroups([]); return; }
    portalApi.get(`/orgs/organisations/${orgForGroups}/groups`).then((r) => setGroups(r.data || [])).catch(() => setGroups([]));
  }, [orgForGroups]);

  const load = useCallback(() => {
    setLoading(true); setError('');
    const p = new URLSearchParams({ state });
    if (type) p.set('type', type);
    if (isProvider && companyId) p.set('organisationId', companyId);
    if (groupId) p.set('groupId', groupId);
    portalApi.get(`/monitoring/alerts?${p}`)
      .then((r) => setRows(r.data || []))
      .catch((e) => setError(e.response?.data?.error || 'Failed to load'))
      .finally(() => setLoading(false));
  }, [state, type, companyId, groupId, isProvider]);
  useEffect(load, [load]);

  const ack = async (a) => {
    try {
      await portalApi.post(`/monitoring/alerts/${a.id}/acknowledge`, { note });
      setNoteFor(null); setNote(''); load();
    } catch (e) { setError(e.response?.data?.error || 'Could not acknowledge'); }
  };
  const saveNote = async (a) => {
    try { await portalApi.patch(`/monitoring/alerts/${a.id}`, { note }); setNoteFor(null); setNote(''); load(); } catch (e) { setError(e.response?.data?.error || 'Could not save the note'); }
  };

  return (
    <div className="max-w-6xl">
      <h1 className="text-xl font-bold text-gray-800 mb-1">Alerts</h1>
      <p className="text-sm text-gray-500 mb-4">Acknowledging an alert stops the reminder emails. It closes by itself when the problem is fixed.</p>
      <div className="flex items-center gap-2 mb-4 flex-wrap text-sm">
        <select value={state} onChange={(e) => setState(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
          {STATES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select value={type} onChange={(e) => setType(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
          <option value="">All types</option>
          {TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
        </select>
        {isProvider && (
          <select value={companyId} onChange={(e) => setCompanyId(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
            <option value="">All companies</option>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        {groups.length > 0 && (
          <select value={groupId} onChange={(e) => setGroupId(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
            <option value="">All departments</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        )}
      </div>
      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}
      <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
        {loading ? <div className="p-6 text-gray-400 text-sm">Loading…</div> : rows.length === 0 ? <div className="p-6 text-gray-400 text-sm">No alerts match.</div> : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
              <tr>
                <th className="text-left font-medium px-3 py-2">Alert</th>
                {isProvider && <th className="text-left font-medium px-3 py-2">Company</th>}
                <th className="text-left font-medium px-3 py-2">PC / person</th>
                <th className="text-left font-medium px-3 py-2">Since</th>
                <th className="text-left font-medium px-3 py-2">Status</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id} className="border-t border-gray-100 align-top">
                  <td className="px-3 py-2">
                    <div className="font-medium text-gray-800">{a.label}</div>
                    {a.note && <div className="text-xs text-gray-500 mt-0.5">Note: {a.note}</div>}
                    {noteFor === a.id && (
                      <div className="mt-2 flex gap-2 flex-wrap">
                        <input autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="rounded-lg border border-gray-300 px-2 py-1 text-sm w-64" />
                        {a.state === 'OPEN'
                          ? <button onClick={() => ack(a)} className="rounded-lg bg-teal-600 text-white px-3 py-1 text-xs">Acknowledge</button>
                          : <button onClick={() => saveNote(a)} className="rounded-lg bg-teal-600 text-white px-3 py-1 text-xs">Save note</button>}
                        <button onClick={() => setNoteFor(null)} className="text-xs text-gray-500">Cancel</button>
                      </div>
                    )}
                  </td>
                  {isProvider && <td className="px-3 py-2 text-gray-600">{a.companyName}</td>}
                  <td className="px-3 py-2 text-gray-700">
                    {a.deviceId ? <Link to={`/portal/devices?device=${a.deviceId}${isProvider && a.organisationId ? `&organisationId=${a.organisationId}` : ''}`} className="text-teal-700 hover:underline">{a.deviceName || 'Device'}</Link> : <span className="text-gray-400">Company-wide</span>}
                    {a.personName && <div className="text-xs text-gray-500">{a.personName}{a.department ? ` · ${a.department}` : ''}</div>}
                  </td>
                  <td className="px-3 py-2 text-gray-500 whitespace-nowrap">{fmt(a.firstSeenAt)}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${STATE_STYLE[a.state] || 'bg-gray-100'}`}>{label(a.state)}</span>
                    {a.state === 'ACKNOWLEDGED' && <div className="text-xs text-gray-500 mt-0.5">by {a.acknowledgedByName} {fmt(a.acknowledgedAt)}</div>}
                    {a.state === 'RESOLVED' && <div className="text-xs text-gray-500 mt-0.5">{fmt(a.resolvedAt)}{a.acknowledgedByName ? ` · acknowledged by ${a.acknowledgedByName}` : ''}</div>}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {canAck && noteFor !== a.id && (a.state === 'OPEN'
                      ? <button onClick={() => { setNoteFor(a.id); setNote(a.note || ''); }} className="rounded-lg border border-gray-300 px-3 py-1 text-xs hover:bg-gray-50">Acknowledge…</button>
                      : <button onClick={() => { setNoteFor(a.id); setNote(a.note || ''); }} className="text-xs text-teal-700 hover:underline">{a.note ? 'Edit note' : 'Add note'}</button>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
