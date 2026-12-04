import { useState, useEffect, useCallback } from 'react';
import portalApi from '../portalApi';
import { usePortalAuth } from '../PortalAuthContext';

// E4: my alert emails (opt out of non-critical rules), and for company admins
// who receives each rule (roles, department managers for their own
// department, extra addresses).
const ROLES = [['ORG_ADMIN', 'Admins'], ['MANAGER', 'Managers'], ['GROUP_ADMIN', 'Department managers (own department only)']];
const label = (t) => t.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const HIDDEN = new Set(['DEVICE_RECOVERED', 'PLATFORM_INCIDENT']);

function MyNotifications() {
  const [rows, setRows] = useState(null);
  const load = useCallback(() => { portalApi.get('/notifications').then((r) => setRows(r.data || [])).catch(() => setRows([])); }, []);
  useEffect(load, [load]);
  const toggle = async (r) => { await portalApi.put(`/notifications/${r.type}`, { subscribed: !r.subscribed }).catch(() => {}); load(); };
  if (!rows) return <div className="text-sm text-gray-400">Loading…</div>;
  if (!rows.length) return <div className="text-sm text-gray-400">Your role does not receive alert emails. Ask your company admin if you should.</div>;
  return (
    <ul className="divide-y divide-gray-100">
      {rows.map((r) => (
        <li key={r.type} className="flex items-center justify-between py-2 text-sm">
          <span className={r.enabled ? 'text-gray-800' : 'text-gray-400'}>{r.label}{!r.enabled && ' (turned off for the company)'}</span>
          {r.critical
            ? <span className="text-xs text-gray-400">Critical: always sent</span>
            : <label className="flex items-center gap-2 text-gray-600"><input type="checkbox" checked={r.subscribed} onChange={() => toggle(r)} /> Email me</label>}
        </li>
      ))}
    </ul>
  );
}

// C6: time and days for the optional "not signed in by" alert.
const DAY_NAMES = [['1', 'Mon'], ['2', 'Tue'], ['3', 'Wed'], ['4', 'Thu'], ['5', 'Fri'], ['6', 'Sat'], ['7', 'Sun']];
function SignInRule({ rule, save }) {
  const days = new Set(String(rule.days || '1,2,3,4,5').split(','));
  const setDays = (d, on) => {
    const next = DAY_NAMES.map(([v]) => v).filter((v) => (v === d ? on : days.has(v)));
    if (next.length) save(rule, { threshold: { time: rule.time, days: next.join(',') } });
  };
  return (
    <div className="ml-6 mt-1 text-xs text-gray-600 space-y-1">
      <div>Off by default. Emails the person's department manager (and admins) when they have not signed in by:</div>
      <div className="flex items-center gap-2 flex-wrap">
        <input type="time" defaultValue={rule.time || '10:00'} onBlur={(e) => e.target.value && e.target.value !== rule.time && save(rule, { threshold: { time: e.target.value, days: rule.days } })} className="rounded border border-gray-300 px-1 py-0.5" />
        {DAY_NAMES.map(([v, l]) => (
          <label key={v} className="flex items-center gap-0.5"><input type="checkbox" checked={days.has(v)} onChange={(e) => setDays(v, e.target.checked)} />{l}</label>
        ))}
      </div>
      <div className="text-gray-400">People on leave (snoozed) and company holidays are skipped.</div>
    </div>
  );
}

// PT-112: time limit for the optional inactivity alert.
function InactivityRule({ rule, save }) {
  return (
    <div className="ml-6 mt-1 text-xs text-gray-600 space-y-1">
      <div>Off by default. During office hours, emails the person's department manager (and admins) when they have been away or locked for more than:</div>
      <div className="flex items-center gap-2">
        <input type="number" min="15" max="480" step="15" defaultValue={rule.thresholdMinutes || 90}
          onBlur={(e) => { const n = Number(e.target.value); if (n && n !== rule.thresholdMinutes) save(rule, { threshold: { thresholdMinutes: n } }); }}
          className="w-20 rounded border border-gray-300 px-1 py-0.5" /> minutes
      </div>
      <div className="text-gray-400">People on leave (snoozed) and company holidays are skipped. The alert closes by itself when they are back.</div>
    </div>
  );
}

function RuleRecipients({ orgId }) {
  const q = orgId ? `?organisationId=${orgId}` : '';
  const [rules, setRules] = useState([]);
  const [msg, setMsg] = useState('');
  const load = useCallback(() => { portalApi.get(`/monitoring/alert-rules${q}`).then((r) => setRules((r.data || []).filter((x) => !HIDDEN.has(x.type)))).catch(() => setRules([])); }, [q]);
  useEffect(load, [load]);
  const save = async (rule, patch) => {
    setMsg('');
    try {
      await portalApi.put(`/monitoring/alert-rules/${rule.type}${q}`, { organisationId: orgId || undefined, ...patch });
      setMsg(`Saved ${label(rule.type)}`); load();
    } catch (e) { setMsg(e.response?.data?.error || 'Could not save'); }
  };
  return (
    <div>
      {msg && <div className="text-xs text-teal-700 mb-2">{msg}</div>}
      <table className="w-full text-sm">
        <thead className="text-xs text-gray-500 uppercase"><tr><th className="text-left py-1">Alert</th><th className="text-left py-1">Who gets it</th><th className="text-left py-1">Extra addresses</th></tr></thead>
        <tbody>
          {rules.map((r) => (
            <tr key={r.type} className="border-t border-gray-100 align-top">
              <td className="py-2 pr-3">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={r.enabled} disabled={r.locked} onChange={() => save(r, { enabled: !r.enabled })} />
                  <span className={r.enabled ? 'text-gray-800' : 'text-gray-400'}>{label(r.type)}</span>
                </label>
                {(r.recipients || []).includes('support') && <div className="text-xs text-gray-400 ml-6">Techlogic support is also told</div>}
                {r.type === 'NO_SIGN_IN_BY' && <SignInRule rule={r} save={save} />}
                {r.type === 'INACTIVE_TOO_LONG' && <InactivityRule rule={r} save={save} />}
              </td>
              <td className="py-2 pr-3">
                {ROLES.map(([role, l]) => (
                  <label key={role} className="flex items-center gap-2 text-gray-600">
                    <input type="checkbox" checked={(r.roles || []).includes(role)}
                      onChange={(e) => save(r, { roles: e.target.checked ? [...(r.roles || []), role] : (r.roles || []).filter((x) => x !== role) })} />
                    {l}
                  </label>
                ))}
              </td>
              <td className="py-2">
                <input defaultValue={(r.extraRecipients || []).join(', ')} placeholder="it@company.com"
                  onBlur={(e) => { if (e.target.value !== (r.extraRecipients || []).join(', ')) save(r, { extraRecipients: e.target.value }); }}
                  className="rounded-lg border border-gray-300 px-2 py-1 text-sm w-56" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// E8: addresses that are bouncing (shown to company admins).
function Bounces({ orgId }) {
  const q = orgId ? `?organisationId=${orgId}` : '';
  const [rows, setRows] = useState([]);
  const load = useCallback(() => { portalApi.get(`/monitoring/email-bounces${q}`).then((r) => setRows(r.data || [])).catch(() => setRows([])); }, [q]);
  useEffect(load, [load]);
  const clear = async (b) => { await portalApi.post(`/monitoring/email-bounces/${b.id}/clear${q}`).catch(() => {}); load(); };
  if (!rows.length) return null;
  return (
    <div className="rounded-xl border border-red-200 bg-red-50 p-4 mb-5 text-sm">
      <div className="font-semibold text-red-800 mb-1">Some alert emails are not being delivered</div>
      <div className="text-red-800 text-xs mb-2">These addresses bounced, so the people behind them are not getting alerts. Fix the address (in Admin for a login, or in the extra addresses below), then clear the warning.</div>
      <ul className="space-y-1">
        {rows.map((b) => (
          <li key={b.id} className="flex items-center gap-3 flex-wrap">
            <span className="font-mono text-red-900">{b.email}</span>
            {b.name && <span className="text-red-800">({b.name})</span>}
            <span className="text-xs text-red-700">{b.reason || 'hard bounce'}, {new Date(b.flaggedAt).toLocaleDateString('en-GB')}</span>
            <button onClick={() => clear(b)} className="ml-auto text-xs underline text-red-800">Fixed, clear warning</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function PortalNotifications() {
  const { user } = usePortalAuth();
  const isCompanyAdmin = user?.role === 'ORG_ADMIN';
  return (
    <div className="max-w-4xl">
      <h1 className="text-xl font-bold text-gray-800 mb-4">Notifications</h1>
      {isCompanyAdmin && <Bounces orgId={user.organisationId} />}
      <div className="bg-white rounded-xl border border-gray-200 p-5 mb-5">
        <div className="font-semibold text-gray-700 text-sm">My alert emails</div>
        <div className="text-xs text-gray-500 mb-3 mt-0.5">Turn off the alerts you do not need. Critical alerts (a PC not reporting, seat limit reached, storage failure) are always sent. Every alert email also has a one-click link to stop that type.</div>
        <MyNotifications />
      </div>
      {isCompanyAdmin && (
        <div className="bg-white rounded-xl border border-gray-200 p-5 mb-5">
          <div className="font-semibold text-gray-700 text-sm">Who gets each alert</div>
          <div className="text-xs text-gray-500 mb-3 mt-0.5">Department managers only get alerts about PCs and people in their own department.</div>
          <RuleRecipients orgId={user.organisationId} />
        </div>
      )}
    </div>
  );
}
