import { useEffect, useState } from 'react';
import portalApi from '../portalApi';
import { usePortalAuth } from '../PortalAuthContext';
import { SnoozeControl } from './Snooze';

// D5: device health badge, drawer with 30-day history, and the employee banner.

const STYLE = {
  HEALTHY: ['Healthy', 'bg-green-100 text-green-800'],
  DEGRADED: ['Degraded', 'bg-amber-100 text-amber-800'],
  OFFLINE_EXPECTED: ['Offline (expected)', 'bg-gray-100 text-gray-600'],
  SILENT: ['Not reporting', 'bg-red-100 text-red-800'],
  NOT_MONITORED: ['Not monitored', 'bg-orange-100 text-orange-800'],
  NEVER_REPORTED: ['Never reported', 'bg-red-100 text-red-800'],
  STALE: ['Stale', 'bg-gray-200 text-gray-700'],
  DISABLED: ['Retired', 'bg-gray-100 text-gray-500'],
  RETIRED: ['Retired', 'bg-gray-100 text-gray-500'],
};

export function HealthBadge({ health }) {
  const [label, cls] = STYLE[health?.state] || ['Not checked yet', 'bg-gray-100 text-gray-500'];
  return (
    <span title={health?.label || ''} className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${cls}`}>{label}</span>
  );
}

const fmt = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

export function DeviceHealthDrawer({ deviceId, onClose }) {
  const { user } = usePortalAuth();
  const canSnooze = ['ORG_ADMIN', 'MANAGER', 'PROVIDER_ADMIN', 'PROVIDER_SUPPORT'].includes(user?.role); // D9
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!deviceId) return;
    setData(null); setError('');
    portalApi.get(`/monitoring/devices/${deviceId}/health`).then((r) => setData(r.data)).catch((e) => setError(e.response?.data?.error || 'Could not load health'));
  }, [deviceId]);
  if (!deviceId) return null;
  const h = data?.health;
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={onClose}>
      <div className="h-full w-full max-w-md overflow-y-auto bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between mb-4">
          <div>
            <div className="text-lg font-semibold text-gray-800">{data?.device?.deviceName || 'Device'}</div>
            <div className="text-xs text-gray-500">Agent {data?.device?.agentVersion || 'unknown'}{h?.outdated ? ' (outdated)' : ''}</div>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 text-xl leading-none" aria-label="Close">×</button>
        </div>
        {error && <div className="text-sm text-red-700">{error}</div>}
        {!data && !error && <div className="text-sm text-gray-400">Loading…</div>}
        {h && (
          <>
            <div className="mb-4">
              <HealthBadge health={h} />
              <p className="mt-2 text-sm text-gray-700">{h.label}</p>
              {h.action && <p className="mt-2 rounded-lg bg-teal-50 border border-teal-200 p-2 text-sm text-teal-900"><strong>What to do:</strong> {h.action}</p>}
            </div>
            <div className="mb-4">
              <SnoozeControl deviceId={deviceId} orgQuery={data.device?.organisationId ? `?organisationId=${data.device.organisationId}` : ''} canEdit={canSnooze} />
            </div>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm mb-4">
              <dt className="text-gray-500">Last heartbeat</dt><dd>{fmt(h.lastHeartbeatAt)}</dd>
              <dt className="text-gray-500">Last upload</dt><dd>{fmt(h.lastUploadAt)}</dd>
              <dt className="text-gray-500">Waiting to upload</dt><dd>{h.spoolCount}{h.spoolOldestAt ? ` (since ${fmt(h.spoolOldestAt)})` : ''}</dd>
              <dt className="text-gray-500">Restarts</dt><dd>{h.restarts}</dd>
              <dt className="text-gray-500">Proxy</dt><dd>{h.proxyDetected ? 'Yes' : 'No'}</dd>
              <dt className="text-gray-500">Windows</dt><dd className="truncate" title={h.osVersion || ''}>{h.osVersion || '—'}</dd>
            </dl>
            {h.lastError && (
              <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-2 text-sm">
                <div className="font-medium text-amber-900">Last problem ({fmt(h.lastErrorAt)})</div>
                <div className="text-amber-900">{h.lastError.text}</div>
                <div className="text-amber-800 mt-1">{h.lastError.action}</div>
                <div className="text-xs text-amber-700 mt-1 font-mono">{h.lastErrorType}</div>
              </div>
            )}
            <div className="text-sm font-semibold text-gray-700 mb-2">Last 30 days</div>
            {data.history.length === 0 ? <div className="text-sm text-gray-400">No changes recorded.</div> : (
              <ul className="space-y-1 text-sm">
                {data.history.map((e, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="w-28 shrink-0 text-gray-500">{fmt(e.at)}</span>
                    <span className="text-gray-700">{e.source === 'monitor' ? <HealthBadge health={{ state: e.state }} /> : null} {e.label}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// Banner on a person's page when their PC is not healthy.
export function EmployeeDeviceBanner({ employeeId }) {
  const [h, setH] = useState(null);
  useEffect(() => {
    portalApi.get(`/monitoring/employees/${employeeId}/device-health`).then((r) => setH(r.data)).catch(() => setH(null));
  }, [employeeId]);
  if (!h || !h.needsAttention) return null;
  return (
    <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm" role="alert">
      <div className="flex items-center gap-2 font-semibold text-amber-900"><HealthBadge health={h} /> {h.deviceName}</div>
      <div className="mt-1 text-amber-900">{h.label} Activity for this person may be incomplete.</div>
      {h.action && <div className="mt-1 text-amber-800">{h.action}</div>}
    </div>
  );
}
