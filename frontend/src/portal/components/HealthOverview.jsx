import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import portalApi from '../portalApi';

// D6: coverage today (devices reporting / devices expected) and devices per
// health state. Provider view: one row per company, worst first, below 90% on
// a working day highlighted. Company view: one tile.
const STATE_ORDER = [['HEALTHY', 'Healthy', 'text-green-700'], ['DEGRADED', 'Degraded', 'text-amber-700'], ['OFFLINE_EXPECTED', 'Offline (expected)', 'text-gray-500'], ['SILENT', 'Silent', 'text-red-700'], ['NEVER_REPORTED', 'Never reported', 'text-red-700'], ['NOT_MONITORED', 'Not monitored', 'text-amber-700'], ['STALE', 'Stale', 'text-gray-400']];

const pctClass = (r) => (r.coveragePct == null ? 'text-gray-300' : r.low ? 'text-red-700 font-bold' : r.coveragePct < 100 ? 'text-amber-700 font-semibold' : 'text-green-700 font-semibold');

export function useCoverage(organisationId) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    portalApi.get(`/monitoring/health/overview${organisationId ? `?organisationId=${organisationId}` : ''}`)
      .then((r) => setRows(r.data || []))
      .catch(() => setRows([]));
  }, [organisationId]);
  return rows;
}

export function CompanyHealthTile({ organisationId }) {
  const navigate = useNavigate();
  const rows = useCoverage(organisationId);
  const r = rows?.[0];
  if (!r || !r.expected) return null;
  return (
    <div onClick={() => navigate(`/portal/devices${organisationId ? `?organisationId=${organisationId}` : ''}`)}
      className={`mb-4 cursor-pointer rounded-xl border p-4 ${r.low ? 'border-red-300 bg-red-50' : 'border-gray-200 bg-white'} hover:shadow-sm`}>
      <div className="flex items-baseline justify-between flex-wrap gap-2">
        <div>
          <div className="text-xs uppercase tracking-wide text-gray-500">Monitoring coverage today</div>
          <div className={`text-2xl ${pctClass(r)}`}>{r.coveragePct}%</div>
          <div className="text-xs text-gray-500">{r.reporting} of {r.expected} expected PCs reporting</div>
        </div>
        <div className="flex gap-3 text-xs flex-wrap">
          {STATE_ORDER.filter(([s]) => r.byState[s]).map(([s, label, cls]) => <span key={s} className={cls}>{r.byState[s]} {label}</span>)}
        </div>
      </div>
      {r.low && <div className="mt-2 text-sm text-red-800">Coverage is below 90% on a working day. Open Devices to see which PCs are not reporting.</div>}
    </div>
  );
}

export function ProviderHealthTable() {
  const navigate = useNavigate();
  const rows = useCoverage(null);
  if (!rows) return <div className="p-6 text-gray-400 text-sm">Loading…</div>;
  if (!rows.length) return <div className="p-6 text-gray-400 text-sm">No companies in your scope.</div>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
          <tr>
            <th className="text-left font-medium px-3 py-2">Company</th>
            <th className="text-right font-medium px-3 py-2" title="Devices reporting / devices expected (retired, stale and snoozed PCs are not expected)">Coverage</th>
            <th className="text-right font-medium px-3 py-2">Expected</th>
            {STATE_ORDER.map(([s, label]) => <th key={s} className="text-right font-medium px-3 py-2 whitespace-nowrap">{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.organisationId} onClick={() => navigate(`/portal/devices?organisationId=${r.organisationId}&filter=attention`)}
              className={`border-t border-gray-100 cursor-pointer ${r.low ? 'bg-red-50 hover:bg-red-100' : 'hover:bg-gray-50'}`}>
              <td className="px-3 py-2 font-medium text-gray-800">{r.name}{!r.workingDay && <span className="ml-2 text-xs text-gray-400">not a working day</span>}</td>
              <td className={`px-3 py-2 text-right tabular-nums ${pctClass(r)}`}>{r.coveragePct == null ? '-' : `${r.coveragePct}%`}</td>
              <td className="px-3 py-2 text-right tabular-nums text-gray-600">{r.expected}</td>
              {STATE_ORDER.map(([s, , cls]) => <td key={s} className={`px-3 py-2 text-right tabular-nums ${r.byState[s] ? cls : 'text-gray-300'}`}>{r.byState[s] || 0}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
