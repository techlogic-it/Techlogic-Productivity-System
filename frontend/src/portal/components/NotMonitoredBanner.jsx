import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import portalApi from '../portalApi';
import { usePortalAuth, isAtLeast } from '../PortalAuthContext';

const REASON_LABEL = {
  SEAT_LIMIT: 'Seat limit reached',
  REMOVED_BY_ADMIN: 'Removed, agent still sending',
};

const fmtWhen = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

// G2: people whose agent is sending data that is being turned away (seat limit
// or removed by an admin). Shown on Dashboard and People; hidden when none.
export default function NotMonitoredBanner({ orgId }) {
  const { user } = usePortalAuth();
  const [data, setData] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const canReEnable = isAtLeast(user?.role, 'GROUP_ADMIN') && user?.role !== 'PROVIDER_VIEWER';

  const load = () => {
    if (!orgId) { setData(null); return; }
    portalApi.get('/monitoring/not-monitored', { params: { organisationId: orgId } })
      .then((r) => setData(r.data))
      .catch(() => setData(null)); // the banner is advisory; never block the page
  };
  useEffect(load, [orgId]);

  if (!data?.count) return null;

  const reEnable = async (p) => {
    setBusy(p.id); setError('');
    try {
      await portalApi.patch(`/monitoring/employees/${p.employeeId}`, { isActive: true });
      load();
    } catch (e) {
      setError(e.response?.data?.error || 'Could not re-enable.');
    } finally {
      setBusy('');
    }
  };

  const seats = data.seats;
  const atLimit = seats?.limit != null && seats.used >= seats.limit;

  return (
    <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm" role="alert">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="font-semibold text-amber-900">{data.headline}</div>
          <div className="text-amber-800 mt-0.5">
            Their activity is not being recorded.
            {seats?.limit != null && <> Seats in use: {seats.used} of {seats.limit}.</>}
          </div>
        </div>
        <button onClick={() => setOpen(!open)} className="text-amber-900 underline whitespace-nowrap">
          {open ? 'Hide' : `Show ${data.count === 1 ? 'person' : `${data.count} people`}`}
        </button>
      </div>

      {open && (
        <div className="mt-3">
          <table className="w-full text-left">
            <thead className="text-xs uppercase text-amber-700">
              <tr>
                <th className="py-1 pr-3 font-medium">Person</th>
                <th className="py-1 pr-3 font-medium">PC</th>
                <th className="py-1 pr-3 font-medium">Reason</th>
                <th className="py-1 pr-3 font-medium">Since</th>
                <th className="py-1 font-medium" />
              </tr>
            </thead>
            <tbody>
              {data.people.map((p) => (
                <tr key={p.id} className="border-t border-amber-200">
                  <td className="py-1.5 pr-3 text-gray-800">{p.name}</td>
                  <td className="py-1.5 pr-3 text-gray-600">{p.deviceName || '—'}</td>
                  <td className="py-1.5 pr-3 text-gray-700">{REASON_LABEL[p.reason] || p.reason}</td>
                  <td className="py-1.5 pr-3 text-gray-600">{fmtWhen(p.firstSeenAt)}</td>
                  <td className="py-1.5 text-right">
                    {p.reason === 'REMOVED_BY_ADMIN' && p.employeeId && canReEnable && (
                      <button disabled={busy === p.id} onClick={() => reEnable(p)}
                        className="rounded-md bg-teal-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-teal-700 disabled:opacity-50">
                        {busy === p.id ? 'Re-enabling…' : 'Re-enable'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {error && <div className="mt-2 text-red-700">{error}</div>}
          {atLimit && (
            <div className="mt-3 text-amber-900">
              To monitor them: <Link to="/portal/employees" className="underline">free a seat</Link> by removing someone who has left,
              or ask your provider to raise the seat limit.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
