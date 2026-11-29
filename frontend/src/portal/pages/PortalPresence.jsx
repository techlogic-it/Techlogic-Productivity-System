import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import portalApi from '../portalApi';
import { usePortalAuth, isProvider as isProviderRole } from '../PortalAuthContext';
import { LiveBadge } from '../components/LiveStatus';

// C5: who is signed in right now, by department. App category only, never
// the window title. Refreshes every 60 seconds.
const COUNT_LABEL = [['active', 'active'], ['idle', 'idle'], ['locked', 'locked'], ['signed_out', 'signed out'], ['off', 'offline'], ['not_reporting', 'not reporting']];

export default function PortalPresence() {
  const navigate = useNavigate();
  const { user } = usePortalAuth();
  const isProvider = isProviderRole(user.role);
  const [companies, setCompanies] = useState([]);
  const [companyId, setCompanyId] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isProvider) return;
    portalApi.get('/orgs/organisations').then((r) => { setCompanies(r.data || []); if (!companyId && r.data?.[0]) setCompanyId(r.data[0].id); }).catch(() => {});
  }, [isProvider]); // eslint-disable-line

  const load = useCallback(() => {
    if (isProvider && !companyId) return;
    portalApi.get(`/monitoring/presence${isProvider ? `?organisationId=${companyId}` : ''}`)
      .then((r) => { setData(r.data); setError(''); })
      .catch((e) => setError(e.response?.data?.error || 'Failed to load'));
  }, [isProvider, companyId]);
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, [load]);

  return (
    <div className="max-w-6xl">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <div>
          <h1 className="text-xl font-bold text-gray-800">Now</h1>
          <p className="text-xs text-gray-400">Updates every minute{data?.at ? `, last at ${new Date(data.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}. Shows the kind of app in use, never what is on screen.</p>
        </div>
        {isProvider && (
          <select value={companyId} onChange={(e) => setCompanyId(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm">
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
      </div>
      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}
      {!data ? <div className="text-gray-400 text-sm">Loading…</div> : data.groups.length === 0 ? <div className="text-gray-400 text-sm">No monitored people.</div> : (
        <div className="space-y-5">
          {data.groups.map((g) => (
            <div key={g.groupId || 'none'} className="bg-white rounded-xl border border-gray-200 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-gray-100 flex items-center justify-between flex-wrap gap-2">
                <span className="font-semibold text-gray-700 text-sm">{g.name}</span>
                <span className="text-xs text-gray-500">{COUNT_LABEL.filter(([k]) => g.counts[k]).map(([k, l]) => `${g.counts[k]} ${l}`).join(' · ')}</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-px bg-gray-100">
                {g.people.map((p) => (
                  <button key={p.employeeId} onClick={() => navigate(`/portal/employees/${p.employeeId}`)} className="bg-white text-left px-4 py-3 hover:bg-gray-50">
                    <div className="font-medium text-gray-800 text-sm truncate">{p.name}</div>
                    <div className="mt-1 flex items-center gap-2 flex-wrap">
                      <LiveBadge live={p} />
                      {p.category && <span className="text-xs text-gray-500">{p.category}</span>}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
