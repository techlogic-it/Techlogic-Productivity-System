import { useState, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { HealthBadge, DeviceHealthDrawer } from '../components/DeviceHealth';
import DeviceCleanup from '../components/DeviceCleanup';
import RecentInstalls from '../components/RecentInstalls';
import portalApi from '../portalApi';
import { usePortalAuth, isProvider as isProviderRole } from '../PortalAuthContext';

const STATUS_BADGE = {
  ACTIVE: 'bg-green-100 text-green-700',
  DISABLED: 'bg-gray-200 text-gray-600',
};

const fmtSeen = (s) => {
  if (!s) return 'never';
  const d = new Date(s);
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 14) return `${days}d ago`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

export default function PortalDevices() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = usePortalAuth();
  const isProvider = isProviderRole(user.role);
  const isReadOnly = user.role === 'PROVIDER_VIEWER';
  // G11: company admins and Techlogic admin/support can merge and retire.
  const canCleanUp = ['ORG_ADMIN', 'PROVIDER_ADMIN', 'PROVIDER_SUPPORT'].includes(user.role);
  const [showCleanup, setShowCleanup] = useState(false);

  const [devices, setDevices] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState(searchParams.get('organisationId') || ''); // D6 drill-down
  const [search, setSearch] = useState('');
  const [showRetired, setShowRetired] = useState(false);
  // D5: 'Needs attention' filter (also from the nav badge and alert emails) and the health drawer.
  const [attentionOnly, setAttentionOnly] = useState(searchParams.get('filter') === 'attention');
  const [drawerId, setDrawerId] = useState(searchParams.get('device') || null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await portalApi.get(`/monitoring/devices${isProvider && companyId ? `?organisationId=${companyId}` : ''}`);
      setDevices(r.data || []);
    } catch (e) { setError(e.response?.data?.error || 'Failed to load'); }
    finally { setLoading(false); }
  }, [isProvider, companyId]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (isProvider) portalApi.get('/orgs/organisations').then((r) => setCompanies(r.data || [])).catch(() => {});
    portalApi.get('/monitoring/employees?activeOnly=true').then((r) => setEmployees(r.data || [])).catch(() => {});
  }, [isProvider]);

  // Employees of a device's company, for the owner picker. Always includes the
  // device's current owner even if they've since gone inactive, so the picker
  // never silently shows "Unassigned" for a device that actually has an owner.
  const ownerOptions = (d) => {
    const opts = employees
      .filter((e) => (e.organisationId || e.organisation?.id) === d.organisationId)
      .map((e) => ({ id: e.id, name: e.displayName || e.localAccountKey || 'Unnamed' }));
    if (d.owner && !opts.some((o) => o.id === d.owner.id)) {
      opts.push({ id: d.owner.id, name: `${d.owner.name} (inactive)` });
    }
    return opts;
  };

  const assignOwner = async (d, employeeId) => {
    try { await portalApi.patch(`/monitoring/devices/${d.id}`, { ownerEmployeeId: employeeId || null }); load(); }
    catch (e) { alert(e.response?.data?.error || 'Could not assign owner.'); }
  };

  const setStatus = async (d, status) => {
    if (status === 'DISABLED' && !window.confirm([
      `Retire "${d.deviceName}"?`,
      '',
      '- The agent on this PC stops recording and uploading straight away.',
      '- It checks back every 15 minutes, so Restore brings it back without touching the PC.',
      '- It drops out of the active list and stops counting toward licences.',
      '- History is kept. This does not uninstall the agent.',
    ].join('\n'))) return;
    if (status === 'ACTIVE' && !window.confirm(`Restore "${d.deviceName}"? The agent resumes recording within 15 minutes.`)) return;
    try { await portalApi.patch(`/monitoring/devices/${d.id}`, { status }); load(); }
    catch (e) { alert(e.response?.data?.error || 'Could not update the device.'); }
  };
  // G5: replaces "Rotate token". The agent re-enrols itself with its company
  // key onto this same device record; no token is shown to anyone.
  const forceReenrol = async (d) => {
    if (!window.confirm([
      `Force re-enrol "${d.deviceName}"?`,
      '',
      '- Its current agent token stops working immediately.',
      '- The agent re-enrols itself with the company key, usually within 2 minutes, and keeps this device record and its history.',
      '- Nothing is lost: activity recorded meanwhile is uploaded after re-enrolment.',
      '- Use this if you think the token was copied, or support asks you to.',
    ].join('\n'))) return;
    try { await portalApi.patch(`/monitoring/devices/${d.id}`, { forceReenrol: true }); load(); }
    catch (e) { alert(e.response?.data?.error || 'Could not force re-enrol.'); }
  };
  const rename = async (d) => {
    const name = window.prompt('Device name', d.deviceName);
    if (!name || !name.trim() || name.trim() === d.deviceName) return;
    try { await portalApi.patch(`/monitoring/devices/${d.id}`, { deviceName: name.trim() }); load(); }
    catch (e) { alert(e.response?.data?.error || 'Could not rename.'); }
  };

  const q = search.trim().toLowerCase();
  const visible = devices
    .filter((d) => (showRetired ? true : d.status !== 'DISABLED'))
    .filter((d) => !attentionOnly || d.health?.needsAttention)
    .filter((d) => !q || [d.deviceName, d.organisation?.name, ...(d.users || []).map((u) => u.name)].some((v) => (v || '').toLowerCase().includes(q)));
  const retiredCount = devices.filter((d) => d.status === 'DISABLED').length;
  const attentionCount = devices.filter((d) => d.health?.needsAttention).length;

  return (
    <div className="max-w-6xl">
      <div className="flex items-center justify-between mb-5 flex-wrap gap-3">
        <h1 className="text-xl font-bold text-gray-800">Devices</h1>
        <div className="flex items-center gap-3 flex-wrap text-sm">
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search devices…" className="rounded-lg border border-gray-300 px-3 py-1.5 w-48" />
          {isProvider && (
            <select value={companyId} onChange={(e) => setCompanyId(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
              <option value="">All companies</option>
              {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          )}
          <label className={`flex items-center gap-2 cursor-pointer ${attentionCount ? 'text-red-700 font-medium' : 'text-gray-600'}`}>
            <input type="checkbox" checked={attentionOnly} onChange={(e) => setAttentionOnly(e.target.checked)} /> Needs attention ({attentionCount})
          </label>
          {retiredCount > 0 && (
            <label className="flex items-center gap-2 text-gray-600 cursor-pointer">
              <input type="checkbox" checked={showRetired} onChange={(e) => setShowRetired(e.target.checked)} /> Show retired ({retiredCount})
            </label>
          )}
        </div>
      </div>

      <p className="text-sm text-gray-500 mb-4">Every PC running the agent. Each device's activity is automatically attributed to the user logged into it. If the same person shows two devices running at once, retiring the stale one keeps the device count tidy (their hours are de-duplicated either way).</p>

      <RecentInstalls orgId={isProvider ? companyId : undefined} />
      {canCleanUp && (!isProvider || companyId) && (
        <div className="bg-white rounded-xl border border-gray-200 mb-4">
          <button onClick={() => setShowCleanup(!showCleanup)} className="w-full text-left px-4 py-3 font-semibold text-gray-700 text-sm flex justify-between">
            <span>Clean up duplicate and old PCs</span><span className="text-gray-400">{showCleanup ? '▾' : '▸'}</span>
          </button>
          {showCleanup && <DeviceCleanup orgId={isProvider ? companyId : null} onChanged={load} />}
        </div>
      )}
      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}

      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        {loading ? (
          <div className="p-6 text-gray-400 text-sm">Loading…</div>
        ) : visible.length === 0 ? (
          <div className="p-6 text-gray-400 text-sm">{devices.length === 0 ? 'No devices enrolled yet.' : 'No devices match your search.'}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
                <tr>
                  <th className="text-left font-medium px-4 py-2">Device</th>
                  {isProvider && <th className="text-left font-medium px-4 py-2">Company</th>}
                  <th className="text-left font-medium px-4 py-2">User(s)</th>
                  <th className="text-left font-medium px-4 py-2">Owner</th>
                  <th className="text-left font-medium px-4 py-2">Health</th>
                  <th className="text-left font-medium px-4 py-2">Last seen</th>
                  <th className="text-left font-medium px-4 py-2">Last upload</th>
                  <th className="text-left font-medium px-4 py-2">Problem</th>
                  <th className="text-left font-medium px-4 py-2">Agent</th>
                  <th className="px-4 py-2"></th>
                </tr>
              </thead>
              <tbody>
                {visible.map((d) => (
                  <tr key={d.id} className={`border-t border-gray-100 ${d.status !== 'ACTIVE' ? 'opacity-60' : ''}`}>
                    <td className="px-4 py-2 font-medium text-gray-800">
                      <button onClick={() => setDrawerId(d.id)} className="hover:underline text-left" title="Health and history">{d.deviceName}</button>
                    </td>
                    {isProvider && <td className="px-4 py-2 text-gray-600">{d.organisation?.name || '—'}</td>}
                    <td className="px-4 py-2">
                      <div className="flex flex-wrap gap-1">
                        {(d.users || []).length === 0 ? <span className="text-gray-400">—</span> : d.users.map((u) => (
                          <button key={u.id} onClick={() => navigate(`/portal/employees/${u.id}`)}
                            className={`rounded-full px-2 py-0.5 text-xs ${u.isActive ? 'bg-teal-50 text-teal-700 hover:bg-teal-100' : 'bg-gray-100 text-gray-400'}`}>{u.name}</button>
                        ))}
                      </div>
                    </td>
                    <td className="px-4 py-2">
                      {isReadOnly
                        ? <span className="text-gray-600">{d.owner?.name || <span className="text-gray-300">—</span>}</span>
                        : (
                          <select value={d.owner?.id || ''} onChange={(e) => assignOwner(d, e.target.value)}
                            className="rounded-lg border border-gray-300 px-2 py-1 text-xs max-w-[160px]">
                            <option value="">— Unassigned —</option>
                            {ownerOptions(d).map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                          </select>
                        )}
                    </td>
                    <td className="px-4 py-2">
                      {d.status === 'ACTIVE'
                        ? <button onClick={() => setDrawerId(d.id)}><HealthBadge health={d.health} /></button>
                        : <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS_BADGE[d.status] || 'bg-gray-100'}`}>{(d.status || '').toLowerCase()}</span>}
                    </td>
                    <td className="px-4 py-2 text-gray-500 whitespace-nowrap">{fmtSeen(d.health?.lastHeartbeatAt && (!d.lastSeenAt || new Date(d.health.lastHeartbeatAt) > new Date(d.lastSeenAt)) ? d.health.lastHeartbeatAt : d.lastSeenAt)}</td>
                    <td className="px-4 py-2 text-gray-500 whitespace-nowrap">
                      {fmtSeen(d.health?.lastUploadAt)}
                      {d.health?.spoolCount > 0 && <span className="ml-1 text-xs text-amber-700" title="Events waiting on the PC">({d.health.spoolCount} waiting)</span>}
                    </td>
                    <td className="px-4 py-2 text-xs text-gray-600 max-w-[220px]">
                      {d.health?.needsAttention && d.health?.lastError
                        ? <span title={d.health.lastError.action}>{d.health.lastError.text}</span>
                        : d.health?.needsAttention ? <span>{d.health.label}</span> : <span className="text-gray-300">—</span>}
                      {d.health?.restarts > 0 && <div className="text-gray-400">{d.health.restarts} restart{d.health.restarts === 1 ? '' : 's'}</div>}
                    </td>
                    <td className={`px-4 py-2 text-xs ${d.health?.outdated ? 'text-red-600 font-medium' : 'text-gray-400'}`} title={d.health?.outdated ? 'Older than the current agent: run the latest installer' : ''}>{d.agentVersion || '—'}</td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">
                      {!isReadOnly && (
                        <>
                          <button onClick={() => rename(d)} className="text-xs text-gray-600 hover:underline mr-3">Rename</button>
                          {d.status === 'ACTIVE' && (
                            d.reenrolRequestedAt
                              ? <span className="text-xs text-amber-600 mr-3" title="Waiting for the agent to re-enrol">Re-enrolling…</span>
                              : <button onClick={() => forceReenrol(d)} className="text-xs text-gray-600 hover:underline mr-3">Force re-enrol</button>
                          )}
                          {d.status === 'ACTIVE'
                            ? <button onClick={() => setStatus(d, 'DISABLED')} className="text-xs text-red-600 hover:underline">Retire</button>
                            : <button onClick={() => setStatus(d, 'ACTIVE')} className="text-xs text-teal-700 hover:underline">Restore</button>}
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <DeviceHealthDrawer deviceId={drawerId} onClose={() => setDrawerId(null)} />
    </div>
  );
}
