import { useState, useEffect, useCallback } from 'react';
import portalApi from '../portalApi';

// G11: likely duplicate PCs (merge into one record with all history) and PCs
// with no contact for 60 days (retire).
const fmt = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'never');

export default function DeviceCleanup({ orgId, onChanged }) {
  const q = orgId ? `?organisationId=${orgId}` : '';
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    portalApi.get(`/monitoring/devices/cleanup${q}`).then((r) => setData(r.data)).catch((e) => setMsg(e.response?.data?.error || 'Could not load'));
  }, [q]);
  useEffect(load, [load]);

  const merge = async (g) => {
    if (!window.confirm(`Merge ${g.mergeIds.length + 1} records for ${g.name} into one? All history moves to the kept record. This cannot be undone.`)) return;
    setBusy(g.name); setMsg('');
    try {
      const { data: r } = await portalApi.post(`/monitoring/devices/merge${q}`, { organisationId: orgId || undefined, keepId: g.keepId, mergeIds: g.mergeIds });
      setMsg(`${g.name}: merged (${r.events} activity records moved). Figures update within a few minutes.`);
      load(); onChanged?.();
    } catch (e) { setMsg(e.response?.data?.error || 'Merge failed'); } finally { setBusy(''); }
  };
  const retire = async (d) => {
    setBusy(d.id); setMsg('');
    try { await portalApi.patch(`/monitoring/devices/${d.id}${q}`, { status: 'RETIRED' }); load(); onChanged?.(); } catch (e) { setMsg(e.response?.data?.error || 'Could not retire'); } finally { setBusy(''); }
  };

  if (!data) return <div className="text-sm text-gray-400 p-4">{msg || 'Loading…'}</div>;
  return (
    <div className="p-4 text-sm space-y-5">
      {msg && <div className="text-xs text-teal-800 bg-teal-50 border border-teal-200 rounded px-2 py-1">{msg}</div>}
      <div>
        <div className="font-semibold text-gray-700 mb-2">Likely duplicates ({data.duplicates.length})</div>
        {data.duplicates.length === 0 ? <div className="text-gray-400">None found.</div> : data.duplicates.map((g) => (
          <div key={g.name} className="border border-gray-200 rounded-lg p-3 mb-2">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div><span className="font-medium text-gray-800">{g.name}</span> <span className="text-xs text-gray-500">{g.reasons.join(', ')}</span></div>
              <button disabled={!!busy} onClick={() => merge(g)} className="rounded-lg bg-gray-800 text-white px-3 py-1 text-xs disabled:opacity-50">{busy === g.name ? 'Merging…' : 'Merge into one'}</button>
            </div>
            <ul className="mt-2 text-xs text-gray-600 space-y-0.5">
              {g.devices.map((d) => (
                <li key={d.id}>{d.id === g.keepId ? <strong>Keep</strong> : 'Merge'}: enrolled {fmt(d.enrolledAt)}, last seen {fmt(d.lastSeenAt)}, {d.events} records{d.users?.length ? `, ${d.users.join(', ')}` : ''}{d.agentVersion ? `, agent ${d.agentVersion}` : ''}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div>
        <div className="font-semibold text-gray-700 mb-2">No contact for 60 days ({data.stale.length})</div>
        {data.stale.length === 0 ? <div className="text-gray-400">None.</div> : (
          <ul className="space-y-1">
            {data.stale.map((d) => (
              <li key={d.id} className="flex items-center gap-3">
                <span className="text-gray-800">{d.deviceName}</span>
                <span className="text-xs text-gray-500">last seen {fmt(d.lastSeenAt)}</span>
                <button disabled={!!busy} onClick={() => retire(d)} className="ml-auto text-xs text-red-700 hover:underline disabled:opacity-50">Retire</button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
