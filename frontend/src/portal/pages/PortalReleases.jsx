import { useEffect, useState } from 'react';
import portalApi from '../portalApi';

// F5 / F9: publish, promote, pause and roll back agent releases.
// Order of a rollout: canary (D8 PCs) -> internal (Techlogic PCs) -> stable
// at 10% -> record the Windows test pass (F9) -> 50% -> 100%.

const fmt = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
const STATUS_CLS = { ACTIVE: 'bg-green-100 text-green-800', PAUSED: 'bg-amber-100 text-amber-800', ROLLED_BACK: 'bg-red-100 text-red-800' };
const field = 'rounded-lg border border-gray-300 px-2 py-1 text-sm';

export default function PortalReleases() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({ version: '', url: '', sha256: '', notes: '' });
  const [ring, setRing] = useState({ deviceId: '', ring: 'canary' });

  const load = () => portalApi.get('/releases').then((r) => setData(r.data)).catch((e) => setError(e.response?.data?.error || 'Could not load releases'));
  useEffect(() => { load(); }, []);

  const act = async (fn, ok) => {
    setError(''); setMsg('');
    try { await fn(); setMsg(ok); load(); } catch (e) { setError(e.response?.data?.error || 'Failed'); }
  };
  const patch = (r, body, ok) => act(() => portalApi.patch(`/releases/${r.id}`, body), ok);
  const recordTestPass = (r) => {
    const url = window.prompt('Link to the completed Windows test pass results (F9):', r.testPassUrl || '');
    if (url) patch(r, { testPassCompleted: true, testPassUrl: url }, `Test pass recorded for ${r.version}`);
  };

  if (!data) return <div className="text-sm text-gray-500">{error || 'Loading…'}</div>;
  return (
    <div className="max-w-6xl">
      <h1 className="text-xl font-bold text-gray-800 mb-1">Agent releases</h1>
      <p className="text-sm text-gray-500 mb-4">
        New builds start on canary at 0%. Promote canary, then internal, then stable at 10%. Record the Windows test pass before going above 10%.
        A release pauses itself and emails support if devices roll it back. {data.activeDevices} active devices.
      </p>
      {error && <div className="mb-3 text-sm text-red-700">{error}</div>}
      {msg && <div className="mb-3 text-sm text-green-700">{msg}</div>}

      <div className="overflow-x-auto rounded-lg border border-gray-200 mb-6">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-left text-gray-600">
            <tr><th className="px-3 py-2">Version</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Channel</th><th className="px-3 py-2">Rollout</th><th className="px-3 py-2">On it</th><th className="px-3 py-2">Rollbacks / refusals (7 d)</th><th className="px-3 py-2">Test pass</th><th className="px-3 py-2"></th></tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {data.releases.length === 0 && <tr><td colSpan={8} className="px-3 py-4 text-gray-400">No releases yet. CI registers signed builds, or add one below.</td></tr>}
            {data.releases.map((r) => (
              <tr key={r.id} className="align-top">
                <td className="px-3 py-2 font-medium">{r.version}<div className="text-xs text-gray-400">{fmt(r.createdAt)}</div></td>
                <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_CLS[r.status] || ''}`}>{r.status.replace('_', ' ').toLowerCase()}</span>
                  {r.pausedReason && <div className="text-xs text-gray-500 mt-1 max-w-[14rem]">{r.pausedReason}</div>}</td>
                <td className="px-3 py-2">
                  <select value={r.channel} onChange={(e) => patch(r, { channel: e.target.value }, `${r.version} moved to ${e.target.value}`)} className={field}>
                    <option value="canary">canary</option><option value="internal">internal</option><option value="stable">stable</option>
                  </select>
                </td>
                <td className="px-3 py-2">
                  {r.channel === 'stable' ? (
                    <select value={r.rolloutPercent} onChange={(e) => patch(r, { rolloutPercent: Number(e.target.value) }, `${r.version} at ${e.target.value}%`)} className={field}>
                      {[0, 10, 50, 100].map((p) => <option key={p} value={p}>{p}%</option>)}
                    </select>
                  ) : <span className="text-gray-400 text-xs">ring only</span>}
                </td>
                <td className="px-3 py-2">{r.devicesOn}</td>
                <td className="px-3 py-2">{r.rollbacks7d} / {r.refusals7d}</td>
                <td className="px-3 py-2">
                  {r.testPassCompletedAt
                    ? <a href={r.testPassUrl} target="_blank" rel="noreferrer" className="text-teal-700 hover:underline text-xs">done {fmt(r.testPassCompletedAt)}</a>
                    : <button onClick={() => recordTestPass(r)} className="text-xs text-teal-700 hover:underline">Record</button>}
                </td>
                <td className="px-3 py-2 whitespace-nowrap space-x-2">
                  {r.status === 'ACTIVE' && <button onClick={() => patch(r, { status: 'PAUSED' }, `${r.version} paused`)} className="text-xs text-amber-700 hover:underline">Pause</button>}
                  {r.status !== 'ACTIVE' && <button onClick={() => patch(r, { status: 'ACTIVE' }, `${r.version} resumed`)} className="text-xs text-teal-700 hover:underline">Resume</button>}
                  {r.status !== 'ROLLED_BACK' && <button onClick={() => window.confirm(`Roll back ${r.version}? Devices on it are moved back to the newest older active release.`) && patch(r, { status: 'ROLLED_BACK' }, `${r.version} rolled back`)} className="text-xs text-red-700 hover:underline">Roll back</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid md:grid-cols-2 gap-6">
        <div className="rounded-lg border border-gray-200 p-4">
          <div className="font-semibold text-gray-700 mb-2 text-sm">Add a release manually</div>
          <p className="text-xs text-gray-500 mb-3">Normally CI does this (POST /api/agent-releases with RELEASE_API_TOKEN). The exe must be signed by Techlogic or agents refuse it.</p>
          {['version', 'url', 'sha256', 'notes'].map((k) => (
            <input key={k} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} placeholder={k === 'sha256' ? 'SHA-256 of the exe' : k} className={`${field} w-full mb-2`} />
          ))}
          <button onClick={() => act(() => portalApi.post('/releases', form), `Release ${form.version} added on canary`)} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-3 py-1.5 text-sm">Add</button>
        </div>
        <div className="rounded-lg border border-gray-200 p-4">
          <div className="font-semibold text-gray-700 mb-2 text-sm">Update rings</div>
          <p className="text-xs text-gray-500 mb-3">Canary PCs (D8) and Techlogic's own PCs get releases first.</p>
          <div className="flex gap-2 mb-3">
            <input value={ring.deviceId} onChange={(e) => setRing({ ...ring, deviceId: e.target.value })} placeholder="Device id" className={`${field} flex-1`} />
            <select value={ring.ring} onChange={(e) => setRing({ ...ring, ring: e.target.value })} className={field}>
              <option value="canary">canary</option><option value="internal">internal</option><option value="">none</option>
            </select>
            <button onClick={() => act(() => portalApi.put(`/releases/devices/${ring.deviceId.trim()}/ring`, { ring: ring.ring || null }), 'Ring saved')} className="rounded-lg bg-gray-800 text-white px-3 py-1 text-sm">Set</button>
          </div>
          <ul className="text-sm space-y-1">
            {data.ringDevices.map((d) => (
              <li key={d.id} className="flex justify-between gap-2"><span>{d.deviceName} <span className="text-gray-400">({d.organisation?.name || 'no company'})</span></span><span className="text-gray-500">{d.updateRing} · {d.agentVersion || '?'}</span></li>
            ))}
            {data.ringDevices.length === 0 && <li className="text-gray-400">No ring devices yet.</li>}
          </ul>
        </div>
      </div>
    </div>
  );
}
