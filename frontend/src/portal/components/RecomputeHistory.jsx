import { useState, useEffect, useCallback } from 'react';
import portalApi from '../portalApi';

// G13: re-run the daily rollup for this company over a date range (up to the
// 90 days of raw data), with progress and who ran it.
const iso = (d) => d.toISOString().slice(0, 10);
const fmt = (d) => new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

export default function RecomputeHistory({ orgId }) {
  const today = new Date();
  const [from, setFrom] = useState(iso(new Date(today.getTime() - 29 * 86400_000)));
  const [to, setTo] = useState(iso(today));
  const [runs, setRuns] = useState([]);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => {
    portalApi.get(`/monitoring/recompute?organisationId=${orgId}`).then((r) => setRuns(r.data || [])).catch(() => setRuns([]));
  }, [orgId]);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);

  const start = async () => {
    setMsg('');
    try {
      await portalApi.post(`/monitoring/recompute?organisationId=${orgId}`, { organisationId: orgId, fromDate: from, toDate: to });
      setMsg('Queued. Figures update as the days are processed (a few minutes for a month).');
      load();
    } catch (e) { setMsg(e.response?.data?.error || 'Could not start'); }
  };

  return (
    <div className="text-sm">
      <p className="text-xs text-gray-500 mb-2">Recalculates this company's daily figures from the raw activity, for example after a timezone or rule fix. Other companies are not affected.</p>
      <div className="flex items-center gap-2 flex-wrap mb-3">
        <input type="date" value={from} min={iso(new Date(today.getTime() - 89 * 86400_000))} max={to} onChange={(e) => setFrom(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1" />
        <span className="text-gray-400">to</span>
        <input type="date" value={to} min={from} max={iso(today)} onChange={(e) => setTo(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1" />
        <button onClick={start} className="rounded-lg bg-gray-800 hover:bg-gray-700 text-white px-3 py-1.5">Recompute</button>
        {msg && <span className="text-xs text-gray-600">{msg}</span>}
      </div>
      {runs.length > 0 && (
        <table className="w-full text-xs">
          <thead className="text-gray-500 uppercase"><tr><th className="text-left py-1">Range</th><th className="text-left py-1">Run by</th><th className="text-left py-1">Started</th><th className="text-left py-1">Progress</th></tr></thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} className="border-t border-gray-100">
                <td className="py-1.5">{r.fromDate.slice(0, 10)} to {r.toDate.slice(0, 10)}</td>
                <td className="py-1.5">{r.requestedByName}</td>
                <td className="py-1.5">{fmt(r.createdAt)}</td>
                <td className="py-1.5">
                  {r.finished ? <span className="text-green-700">Done ({r.total} person-days)</span> : (
                    <span className="inline-flex items-center gap-2">
                      <span className="inline-block w-24 h-1.5 bg-gray-100 rounded overflow-hidden"><span className="block h-full bg-teal-500" style={{ width: `${r.pct}%` }} /></span>
                      {r.done} of {r.total}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
