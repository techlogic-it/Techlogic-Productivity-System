import { useEffect, useState } from 'react';
import portalApi from '../portalApi';

// F3: what the installer reported for each PC in the last 30 days, so a PC
// that failed to install, or installed but never reported, is visible.
const BADGE = {
  'Install failed': 'bg-red-100 text-red-800',
  'Installed, waiting for first data': 'bg-amber-100 text-amber-800',
  'Installed and reporting': 'bg-green-100 text-green-800',
};

export default function RecentInstalls({ orgId }) {
  const [rows, setRows] = useState([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    portalApi.get('/monitoring/install-reports', { params: orgId ? { organisationId: orgId } : {} })
      .then((r) => setRows(r.data || [])).catch(() => setRows([]));
  }, [orgId]);
  if (rows.length === 0) return null;
  const problems = rows.filter((r) => r.status !== 'Installed and reporting').length;
  return (
    <div className="mb-4 bg-white rounded-xl border border-gray-200">
      <button onClick={() => setOpen(!open)} className="w-full flex items-center justify-between px-4 py-3 text-sm">
        <span className="font-semibold text-gray-700">Recent installs ({rows.length})</span>
        <span className={problems ? 'text-amber-700' : 'text-gray-400'}>{problems ? `${problems} need a look` : 'all reporting'} · {open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <table className="w-full text-sm border-t border-gray-100">
          <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
            <tr><th className="text-left font-medium px-4 py-2">PC</th><th className="text-left font-medium px-4 py-2">User</th><th className="text-left font-medium px-4 py-2">Status</th><th className="text-left font-medium px-4 py-2">Detail</th><th className="text-left font-medium px-4 py-2">When</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-gray-100">
                <td className="px-4 py-2 font-medium text-gray-800">{r.deviceName}</td>
                <td className="px-4 py-2 text-gray-600">{r.userName || '—'}</td>
                <td className="px-4 py-2"><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[r.status] || 'bg-gray-100'}`}>{r.status}</span></td>
                <td className="px-4 py-2 text-xs text-gray-600 max-w-[320px]">{r.error || r.warnings || '—'}</td>
                <td className="px-4 py-2 text-gray-500 whitespace-nowrap">{new Date(r.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
