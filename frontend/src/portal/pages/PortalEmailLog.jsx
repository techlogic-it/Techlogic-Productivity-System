import { useState, useEffect } from 'react';
import portalApi from '../portalApi';

// E7: every email the product sends, with its delivery result. Techlogic
// staff use it to answer "did the email go out?".
const STATUS = {
  LOGGED: ['Not sent (log mode)', 'bg-gray-100 text-gray-600'],
  QUEUED: ['Queued', 'bg-blue-50 text-blue-700'],
  SENT: ['Sent to Brevo', 'bg-teal-50 text-teal-700'],
  DELIVERED: ['Delivered', 'bg-green-100 text-green-800'],
  SOFT_BOUNCE: ['Soft bounce', 'bg-amber-100 text-amber-800'],
  HARD_BOUNCE: ['Hard bounce', 'bg-red-100 text-red-800'],
  SPAM: ['Marked as spam', 'bg-red-100 text-red-800'],
  BLOCKED: ['Blocked', 'bg-red-100 text-red-800'],
  FAILED: ['Failed', 'bg-red-100 text-red-800'],
};
const fmt = (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

export default function PortalEmailLog() {
  const [rows, setRows] = useState([]);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [template, setTemplate] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = () => {
    setLoading(true); setError('');
    const p = new URLSearchParams();
    if (q.trim()) p.set('q', q.trim());
    if (status) p.set('status', status);
    if (template) p.set('template', template);
    portalApi.get(`/monitoring/email-log?${p}`)
      .then((r) => setRows(r.data || []))
      .catch((e) => setError(e.response?.data?.error || 'Failed to load'))
      .finally(() => setLoading(false));
  };
  useEffect(load, [status, template]); // eslint-disable-line

  return (
    <div className="max-w-6xl">
      <h1 className="text-xl font-bold text-gray-800 mb-1">Email log</h1>
      <p className="text-sm text-gray-500 mb-4">Every email sent by the product, one row per recipient. Search by address, subject or Brevo message id.</p>
      <div className="flex items-center gap-2 mb-4 flex-wrap text-sm">
        <form onSubmit={(e) => { e.preventDefault(); load(); }} className="flex gap-2">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Email address, subject or message id" className="rounded-lg border border-gray-300 px-3 py-1.5 w-72" />
          <button className="rounded-lg bg-gray-800 text-white px-3 py-1.5">Search</button>
        </form>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
          <option value="">Any status</option>
          {Object.entries(STATUS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <select value={template} onChange={(e) => setTemplate(e.target.value)} className="rounded-lg border border-gray-300 px-2 py-1.5">
          <option value="">Any type</option>
          <option value="invite">Invites</option>
          <option value="password-reset">Password resets</option>
          <option value="digest">Digests</option>
          <option value="alert">Alerts</option>
          <option value="test">Test emails</option>
        </select>
      </div>
      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{error}</div>}
      <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
        {loading ? <div className="p-6 text-gray-400 text-sm">Loading…</div> : rows.length === 0 ? <div className="p-6 text-gray-400 text-sm">No emails match.</div> : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-500 text-xs uppercase">
              <tr>
                <th className="text-left font-medium px-3 py-2">When</th>
                <th className="text-left font-medium px-3 py-2">To</th>
                <th className="text-left font-medium px-3 py-2">Type</th>
                <th className="text-left font-medium px-3 py-2">Subject</th>
                <th className="text-left font-medium px-3 py-2">Company</th>
                <th className="text-left font-medium px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const [label, cls] = STATUS[r.status] || [r.status, 'bg-gray-100 text-gray-600'];
                return (
                  <tr key={r.id} className="border-t border-gray-100 align-top">
                    <td className="px-3 py-2 whitespace-nowrap text-gray-500">{fmt(r.createdAt)}</td>
                    <td className="px-3 py-2 text-gray-800">{r.recipient}</td>
                    <td className="px-3 py-2 text-gray-500">{r.template}</td>
                    <td className="px-3 py-2 text-gray-700 max-w-xs truncate" title={r.subject || ''}>{r.subject}</td>
                    <td className="px-3 py-2 text-gray-500">{r.organisationName || 'Techlogic'}</td>
                    <td className="px-3 py-2">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${cls}`}>{label}</span>
                      {(r.sentAt || r.eventAt) && <div className="text-xs text-gray-400 mt-0.5">{fmt(r.eventAt || r.sentAt)}</div>}
                      {r.error && <div className="text-xs text-red-600 mt-0.5 max-w-xs truncate" title={r.error}>{r.error}</div>}
                      {r.providerMessageId && <div className="text-[10px] text-gray-300 font-mono max-w-xs truncate" title={r.providerMessageId}>{r.providerMessageId}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
