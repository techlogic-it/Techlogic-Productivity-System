import { useState, useEffect, useCallback } from 'react';
import portalApi from '../portalApi';
import { fmtDur } from '../portalUtils';
import { usePortalAuth, isProvider as isProviderRole } from '../PortalAuthContext';
import TeamOverrides from '../components/TeamOverrides';
import { LeaveAndHolidays } from '../components/Snooze';

const DAYS = [['1', 'Mon'], ['2', 'Tue'], ['3', 'Wed'], ['4', 'Thu'], ['5', 'Fri'], ['6', 'Sat'], ['7', 'Sun']];
const CATEGORIES = ['PRODUCTIVE', 'COMMUNICATION', 'DEVELOPMENT', 'ADMIN_BACKOFFICE', 'RMM_SUPPORT', 'RESEARCH', 'SOCIAL', 'ENTERTAINMENT', 'UNCATEGORISED', 'BLOCKED_HIGH_RISK'];
const WEIGHTS = ['PRODUCTIVE', 'NEUTRAL', 'NON_PRODUCTIVE'];
const label = (s) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c + c.slice(1).toLowerCase()).replace(/(\w)(\w*)/g, (m, a, b) => a + b.toLowerCase());
const WEIGHT_COLOUR = { PRODUCTIVE: 'text-green-700', NEUTRAL: 'text-gray-500', NON_PRODUCTIVE: 'text-red-600' };
const input = 'rounded-lg border border-gray-300 px-2 py-1 text-sm';

function Card({ title, subtitle, children }) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5 mb-5">
      <div className="font-semibold text-gray-700 text-sm">{title}</div>
      {subtitle && <div className="text-xs text-gray-500 mb-3 mt-0.5">{subtitle}</div>}
      <div className={subtitle ? '' : 'mt-3'}>{children}</div>
    </div>
  );
}

export default function PortalSettings() {
  const { user } = usePortalAuth();
  const isProvider = isProviderRole(user.role);

  const [orgs, setOrgs] = useState([]);
  const [orgId, setOrgId] = useState(isProvider ? '' : user.organisationId || '');
  const [s, setS] = useState(null);
  const [msg, setMsg] = useState(''); const [error, setError] = useState('');

  const [apps, setApps] = useState([]);
  const [newApp, setNewApp] = useState({ processName: '', displayName: '', category: 'UNCATEGORISED', weight: 'NEUTRAL' });
  const [rules, setRules] = useState({ orgRules: [], globalRules: [] });
  const [newRule, setNewRule] = useState({ keyword: '', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' });
  const [orgCats, setOrgCats] = useState([]);
  const [newCat, setNewCat] = useState({ name: '', weight: 'PRODUCTIVE' });

  const q = orgId ? `?organisationId=${orgId}` : '';

  useEffect(() => {
    if (isProvider) portalApi.get('/orgs/organisations').then((r) => {
      setOrgs(r.data || []);
      if (!orgId && r.data?.[0]) setOrgId(r.data[0].id);
    }).catch(() => {});
  }, []); // eslint-disable-line

  const loadAll = useCallback(async () => {
    if (isProvider && !orgId) return;
    const [st, ap, tr, oc] = await Promise.all([
      portalApi.get(`/monitoring/settings${q}`),
      portalApi.get(`/monitoring/apps${q}`),
      portalApi.get(`/monitoring/title-rules${q}`),
      portalApi.get(`/monitoring/org-categories${q}`),
    ]);
    setS(st.data); setApps(ap.data || []); setRules(tr.data || { orgRules: [], globalRules: [] }); setOrgCats(oc.data || []);
  }, [orgId]); // eslint-disable-line

  useEffect(() => { loadAll(); }, [loadAll]);

  // ── Office hours ──
  const days = new Set(String(s?.workingDays || '').split(',').filter(Boolean));
  const toggleDay = (d) => {
    const next = new Set(days); next.has(d) ? next.delete(d) : next.add(d);
    setS({ ...s, workingDays: [...next].sort().join(',') });
  };
  const saveHours = async () => {
    setMsg(''); setError('');
    try {
      const { data } = await portalApi.put(`/monitoring/settings${q}`, {
        organisationId: orgId || undefined,
        officeStart: s.officeStart, officeEnd: s.officeEnd, workingDays: s.workingDays, timezone: s.timezone,
        outsideHours: s.outsideHours || 'OVERTIME',
        idleThresholdSec: s.idleThresholdSec === '' || s.idleThresholdSec == null ? null : Number(s.idleThresholdSec),
      });
      setS(data); setMsg('Saved');
    } catch (e) { setError(e.response?.data?.error || 'Failed to save'); }
  };
  // PT-110: blocked websites.
  const saveBlocking = async () => {
    setMsg(''); setError('');
    try {
      const { data } = await portalApi.put(`/monitoring/settings${q}`, {
        organisationId: orgId || undefined,
        blockingEnabled: !!s.blockingEnabled, blockingMode: s.blockingMode || 'OFFICE_HOURS', blockedSites: s.blockedSites || '',
      });
      setS(data); setMsg('Saved');
    } catch (e) { setError(e.response?.data?.error || 'Failed to save'); }
  };
  const saveNotifications = async () => {
    setMsg(''); setError('');
    try {
      const { data } = await portalApi.put(`/monitoring/settings${q}`, {
        organisationId: orgId || undefined,
        dailyDigest: !!s.dailyDigest, weeklyDigest: !!s.weeklyDigest, digestRecipients: s.digestRecipients || '',
      });
      setS(data); setMsg('Saved');
    } catch (e) { setError(e.response?.data?.error || 'Failed to save'); }
  };
  const saveScreenshots = async () => {
    setMsg(''); setError('');
    try {
      const { data } = await portalApi.put(`/monitoring/settings${q}`, {
        organisationId: orgId || undefined,
        screenshotsEnabled: !!s.screenshotsEnabled,
        screenshotIntervalSec: Number(s.screenshotIntervalSec) || 300,
        screenshotStart: s.screenshotStart || null, screenshotEnd: s.screenshotEnd || null, // PT-104
        screenshotExcludedApps: s.screenshotExcludedApps || '',
        screenshotExcludedKeywords: s.screenshotExcludedKeywords || '',
      });
      setS(data); setMsg('Saved');
    } catch (e) { setError(e.response?.data?.error || 'Failed to save'); }
  };
  const savePrivacy = async () => {
    setMsg(''); setError('');
    try {
      const { data } = await portalApi.put(`/monitoring/settings${q}`, {
        organisationId: orgId || undefined,
        collectWindowTitles: s.collectWindowTitles !== false,
        showTrayIcon: s.showTrayIcon !== false,
      });
      setS(data); setMsg('Saved');
    } catch (e) { setError(e.response?.data?.error || 'Failed to save'); }
  };
  const saveWorkTracker = async () => {
    setMsg(''); setError('');
    try {
      const { data } = await portalApi.put(`/monitoring/settings${q}`, {
        organisationId: orgId || undefined,
        workTrackerEnabled: !!s.workTrackerEnabled,
      });
      setS(data); setMsg('Saved');
    } catch (e) { setError(e.response?.data?.error || 'Failed to save'); }
  };
  const [testMsg, setTestMsg] = useState('');
  const sendTest = async (type) => {
    setTestMsg('Sending…');
    try {
      const { data } = await portalApi.post(`/monitoring/digests/test?type=${type}${orgId ? `&organisationId=${orgId}` : ''}`);
      const who = (data.recipients || []).join(', ') || 'no one';
      setTestMsg(
        data.mode === 'queued' || data.mode === 'resend' ? `Queued a ${type} digest for: ${who}. It should arrive within a minute.`
        : data.mode === 'skipped' ? 'No recipients — add an admin/manager or an extra recipient, then Save.'
        : data.mode === 'error' ? `Email provider error: ${data.error || 'check the server logs'}.`
        : `Email isn't connected yet (rendered to the server log). Would have gone to: ${who}.`,
      );
    } catch (e) { setTestMsg(e.response?.data?.error || 'Could not send test'); }
  };

  const sendTestEmail = async () => {
    setTestMsg('Sending…');
    try {
      const { data } = await portalApi.post('/monitoring/email/test');
      setTestMsg(data.mode === 'queued'
        ? `Test email queued for ${(data.recipients || []).join(', ')}. It should arrive within a minute; check spam if not.`
        : "Email isn't connected yet (rendered to the server log). Ask Techlogic to set the email key.");
    } catch (e) { setTestMsg(e.response?.data?.error || 'Could not send test email'); }
  };

  // ── App categories ──
  const classify = async (processName, displayName, category, weight) => {
    await portalApi.put(`/monitoring/apps/classify${q}`, { organisationId: orgId || undefined, processName, displayName, category, weight });
    loadAll();
  };
  const revert = async (processName) => {
    await portalApi.delete(`/monitoring/apps/classify/${encodeURIComponent(processName)}${q}`);
    loadAll();
  };
  const addApp = async () => {
    if (!newApp.processName.trim()) return;
    await classify(newApp.processName.trim(), newApp.displayName.trim(), newApp.category, newApp.weight);
    setNewApp({ processName: '', displayName: '', category: 'UNCATEGORISED', weight: 'NEUTRAL' });
  };

  // PT-109: used but not yet classified (last 30 days).
  const [unclassified, setUnclassified] = useState(null);
  const [siteMsg, setSiteMsg] = useState('');
  const loadUnclassified = useCallback(() => {
    portalApi.get(`/monitoring/apps/uncategorised${q}`).then((r) => setUnclassified(r.data)).catch(() => setUnclassified(null));
  }, [q]);
  useEffect(() => { loadUnclassified(); }, [loadUnclassified]);
  const quickClassifyApp = async (processName, weight) => {
    const category = weight === 'PRODUCTIVE' ? 'PRODUCTIVE' : weight === 'NON_PRODUCTIVE' ? 'ENTERTAINMENT' : 'UNCATEGORISED';
    await classify(processName, '', category, weight);
    loadUnclassified();
  };
  const quickRule = async (keyword, weight) => {
    setSiteMsg('');
    const category = weight === 'PRODUCTIVE' ? 'PRODUCTIVE' : weight === 'NON_PRODUCTIVE' ? 'ENTERTAINMENT' : 'RESEARCH';
    try {
      await portalApi.post(`/monitoring/title-rules${q}`, { organisationId: orgId || undefined, keyword, category, weight });
      loadAll(); loadUnclassified();
    } catch (e) { setSiteMsg(e.response?.data?.error || 'Could not add the rule'); }
  };

  // ── Custom categories ──
  const addCategory = async () => {
    setError('');
    if (!newCat.name.trim()) return;
    try {
      await portalApi.post(`/monitoring/org-categories${q}`, { organisationId: orgId || undefined, name: newCat.name.trim(), weight: newCat.weight });
      setNewCat({ name: '', weight: 'PRODUCTIVE' }); loadAll();
    } catch (e) { setError(e.response?.data?.error || 'Could not add category'); }
  };
  const removeCategory = async (cat) => {
    if (!window.confirm(`Remove the "${cat.name}" category? Apps using it return to Uncategorised.`)) return;
    await portalApi.delete(`/monitoring/org-categories/${cat.id}${q}`); loadAll();
  };
  // Category dropdown options: built-in + this company's custom ones.
  const categoryOptions = () => [
    ...CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>),
    ...(orgCats.length ? [<option key="__sep" disabled>──────────</option>] : []),
    ...orgCats.map((c) => <option key={c.id} value={c.name}>{c.name}</option>),
  ];

  // ── Title rules ──
  const addRule = async () => {
    if (!newRule.keyword.trim()) return;
    await portalApi.post(`/monitoring/title-rules${q}`, { organisationId: orgId || undefined, ...newRule });
    setNewRule({ keyword: '', category: 'ENTERTAINMENT', weight: 'NON_PRODUCTIVE' });
    loadAll();
  };
  const patchRule = async (id, field, value) => { await portalApi.patch(`/monitoring/title-rules/${id}${q}`, { [field]: value }); loadAll(); };
  const deleteRule = async (id) => { await portalApi.delete(`/monitoring/title-rules/${id}${q}`); loadAll(); };

  return (
    <div className="max-w-3xl">
      <div className="flex items-center justify-between mb-5">
        <h1 className="text-xl font-bold text-gray-800">Settings</h1>
        {isProvider && orgs.length > 0 && (
          <select value={orgId} onChange={(e) => setOrgId(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-2 text-sm">
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        )}
      </div>

      {!s ? <div className="text-gray-400 text-sm">Loading…</div> : (
        <>
          <Card title="Office hours" subtitle="Activity inside office hours counts toward productivity. Choose below what happens outside them.">
            <div className="flex gap-4 mb-4">
              <div className="flex-1">
                <label className="block text-sm text-gray-600 mb-1">Office start</label>
                <input type="time" value={s.officeStart} onChange={(e) => setS({ ...s, officeStart: e.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
              </div>
              <div className="flex-1">
                <label className="block text-sm text-gray-600 mb-1">Office end</label>
                <input type="time" value={s.officeEnd} onChange={(e) => setS({ ...s, officeEnd: e.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
              </div>
            </div>
            <label className="block text-sm text-gray-600 mb-1">Working days</label>
            <div className="flex gap-1 mb-4">
              {DAYS.map(([d, l]) => (
                <button key={d} onClick={() => toggleDay(d)} className={`flex-1 rounded-lg py-1.5 text-xs font-medium border ${days.has(d) ? 'bg-teal-600 text-white border-teal-600' : 'bg-white text-gray-600 border-gray-300'}`}>{l}</button>
              ))}
            </div>
            <label className="block text-sm text-gray-600 mb-1">Timezone</label>
            <input value={s.timezone} onChange={(e) => setS({ ...s, timezone: e.target.value })} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm mb-4" />
            <label className="block text-sm text-gray-600 mb-1">Outside office hours</label>
            <select value={s.outsideHours || 'OVERTIME'} onChange={(e) => setS({ ...s, outsideHours: e.target.value })}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm mb-1">
              <option value="OVERTIME">Track and mark as overtime</option>
              <option value="IGNORE">Don't track</option>
            </select>
            <p className="text-xs text-gray-400 mb-4">"Don't track" pauses monitoring outside office hours and on non-working days: no apps, screenshots or sign-in events are recorded. You can change this for one person on their page.</p>
            <label className="block text-sm text-gray-600 mb-1">Idle timeout (minutes)</label>
            <input
              type="number" min="1" max="120" placeholder="5 (default)"
              value={s.idleThresholdSec != null && s.idleThresholdSec !== '' ? Math.round(s.idleThresholdSec / 60) : ''}
              onChange={(e) => setS({ ...s, idleThresholdSec: e.target.value === '' ? '' : Math.round(Number(e.target.value) * 60) })}
              className="w-32 rounded-lg border border-gray-300 px-3 py-2 text-sm mb-1"
            />
            <p className="text-xs text-gray-400 mb-4">No keyboard/mouse for this long counts as idle (excluded from active/productive). Blank = 5 min default. Applies to each PC on the agent's next config refresh.</p>
            <div className="flex items-center gap-3">
              <button onClick={saveHours} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-sm">Save office hours</button>
              {msg && <span className="text-green-600 text-sm">{msg}</span>}
              {error && <span className="text-red-600 text-sm">{error}</span>}
            </div>
          </Card>

          <Card title="Notifications" subtitle="Email productivity digests to this company's admins and managers.">
            <label className="flex items-center gap-2 text-sm text-gray-700 mb-2">
              <input type="checkbox" checked={!!s.dailyDigest} onChange={(e) => setS({ ...s, dailyDigest: e.target.checked })} />
              Daily digest — yesterday's productivity, each morning
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-700 mb-3">
              <input type="checkbox" checked={!!s.weeklyDigest} onChange={(e) => setS({ ...s, weeklyDigest: e.target.checked })} />
              Weekly digest — last week's roundup, Monday mornings
            </label>
            <label className="block text-sm text-gray-600 mb-1">Extra recipients (optional, comma-separated)</label>
            <input value={s.digestRecipients || ''} onChange={(e) => setS({ ...s, digestRecipients: e.target.value })}
              placeholder="ops@company.com, owner@company.com" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm mb-1" />
            <p className="text-xs text-gray-400 mb-3">Always goes to this company's active admins &amp; managers; add any extras here. Sent around 07:00 in the company's timezone.</p>
            <div className="flex items-center gap-3 flex-wrap">
              <button onClick={saveNotifications} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-sm">Save</button>
              <button onClick={() => sendTest('daily')} className="rounded-lg border border-gray-300 hover:bg-gray-50 text-gray-700 px-3 py-2 text-sm">Send test (daily)</button>
              <button onClick={() => sendTest('weekly')} className="rounded-lg border border-gray-300 hover:bg-gray-50 text-gray-700 px-3 py-2 text-sm">Send test (weekly)</button>
              <button onClick={sendTestEmail} className="rounded-lg border border-gray-300 hover:bg-gray-50 text-gray-700 px-3 py-2 text-sm">Send test email</button>
            </div>
            {testMsg && <p className="text-xs text-gray-500 mt-2">{testMsg}</p>}
          </Card>

          <Card title="Screenshots" subtitle="Periodic desktop captures, in addition to app/window tracking.">
            <a href="/employee-monitoring-policy-template.docx" download
              className="inline-flex items-center gap-1.5 text-sm text-teal-700 hover:underline mb-4">
              ⬇ Download employee monitoring policy template (.docx)
            </a>
            <p className="text-xs text-gray-400 -mt-3 mb-4">Have staff read and sign this before turning screenshots on — edit the [placeholders] for your company first.</p>
            {s.screenshotStorage?.mode === 'custom' && (
              <p className="text-xs text-gray-500 mb-3">Your screenshots are stored in your own bucket (<span className="font-mono">{s.screenshotStorage.bucket}</span>), not with Techlogic.</p>
            )}
            {s.screenshotStorage?.lastError && (
              <div className="mb-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs px-3 py-2">
                Screenshots are not being saved: your storage rejected the latest upload ({s.screenshotStorage.lastError}). Please contact Techlogic support.
              </div>
            )}
            {!s.screenshotsAvailable ? (
              <p className="text-sm text-gray-500">Screenshot storage isn't set up on this server yet — ask your provider to configure it before you can turn this on.</p>
            ) : (
              <>
                <label className="flex items-center gap-2 text-sm text-gray-700 mb-3">
                  <input type="checkbox" checked={!!s.screenshotsEnabled} onChange={(e) => setS({ ...s, screenshotsEnabled: e.target.checked })} />
                  Capture periodic screenshots from monitored PCs
                </label>
                {s.screenshotsEnabled && (
                  <div className="mb-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-xs px-3 py-2">
                    Make sure staff at this company have been told screenshots are being captured before enabling this — check your obligations under local data-protection law (e.g. UK GDPR).
                  </div>
                )}
                <label className="block text-sm text-gray-600 mb-1">Capture interval</label>
                <select
                  value={s.screenshotIntervalSec || 300}
                  onChange={(e) => setS({ ...s, screenshotIntervalSec: Number(e.target.value) })}
                  className="w-40 rounded-lg border border-gray-300 px-3 py-2 text-sm mb-3"
                >
                  <option value={60}>Every 1 minute</option>
                  <option value={120}>Every 2 minutes</option>
                  <option value={300}>Every 5 minutes</option>
                  <option value={600}>Every 10 minutes</option>
                  <option value={1800}>Every 30 minutes</option>
                </select>
                <label className="block text-sm text-gray-600 mb-1">Only capture between (working days)</label>
                <div className="flex items-center gap-2 mb-1">
                  <input type="time" value={s.screenshotStart || ''} onChange={(e) => setS({ ...s, screenshotStart: e.target.value })} className="rounded-lg border border-gray-300 px-3 py-2 text-sm" />
                  <span className="text-gray-400">and</span>
                  <input type="time" value={s.screenshotEnd || ''} onChange={(e) => setS({ ...s, screenshotEnd: e.target.value })} className="rounded-lg border border-gray-300 px-3 py-2 text-sm" />
                  {(s.screenshotStart || s.screenshotEnd) && (
                    <button onClick={() => setS({ ...s, screenshotStart: '', screenshotEnd: '' })} className="text-xs text-gray-500 hover:underline">Clear</button>
                  )}
                </div>
                <p className="text-xs text-gray-400 mb-3">For example 08:00 and 20:00. Inside this window screenshots are taken even when the PC is locked, so breaks are visible. Leave blank to capture whenever the PC is on.</p>
                <label className="block text-sm text-gray-600 mb-1">Never capture these apps</label>
                <input value={s.screenshotExcludedApps || ''} onChange={(e) => setS({ ...s, screenshotExcludedApps: e.target.value })}
                  placeholder="e.g. KEEPASS.EXE, 1PASSWORD.EXE" className="w-full max-w-md rounded-lg border border-gray-300 px-3 py-2 text-sm mb-3" />
                <label className="block text-sm text-gray-600 mb-1">Never capture windows whose title contains</label>
                <input value={s.screenshotExcludedKeywords || ''} onChange={(e) => setS({ ...s, screenshotExcludedKeywords: e.target.value })}
                  placeholder="e.g. Online Banking, Payroll, HR" className="w-full max-w-md rounded-lg border border-gray-300 px-3 py-2 text-sm mb-1" />
                <p className="text-xs text-gray-400 mb-3">Comma separated. While a matching app or window is in front, that screenshot is skipped.</p>
                <p className="text-xs text-gray-400 mb-4">Captures apply on each PC's next config refresh. Screenshots are kept for 30 days, then automatically deleted.</p>
                <div className="flex items-center gap-3">
                  <button onClick={saveScreenshots} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-sm">Save</button>
                  {msg && <span className="text-green-600 text-sm">{msg}</span>}
                  {error && <span className="text-red-600 text-sm">{error}</span>}
                </div>
              </>
            )}
          </Card>

          <Card title="Blocked websites" subtitle="Sites staff cannot open in Edge, Chrome or Firefox on work PCs.">
            <label className="flex items-center gap-2 text-sm text-gray-700 mb-3">
              <input type="checkbox" checked={!!s.blockingEnabled} onChange={(e) => setS({ ...s, blockingEnabled: e.target.checked })} />
              Block these websites
            </label>
            <label className="block text-sm text-gray-600 mb-1">When</label>
            <select value={s.blockingMode || 'OFFICE_HOURS'} onChange={(e) => setS({ ...s, blockingMode: e.target.value })} className="rounded-lg border border-gray-300 px-3 py-2 text-sm mb-3">
              <option value="OFFICE_HOURS">During office hours</option>
              <option value="ALWAYS">Always</option>
            </select>
            <label className="block text-sm text-gray-600 mb-1">Websites (one per line)</label>
            <textarea rows={6} value={s.blockedSites || ''} onChange={(e) => setS({ ...s, blockedSites: e.target.value })}
              placeholder={'youtube.com\ninstagram.com\ntiktok.com\nfacebook.com'} className="w-full max-w-md rounded-lg border border-gray-300 px-3 py-2 text-sm font-mono mb-1" />
            <p className="text-xs text-gray-400 mb-3">A site blocks all its pages and subdomains. Works on PCs set up with the admin installer (Admin &gt; Company enrolment key). Changes reach PCs within about 5 minutes; the browser shows "blocked by your organisation". Tell staff before you turn this on.</p>
            <div className="flex items-center gap-3">
              <button onClick={saveBlocking} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-sm">Save</button>
              {msg && <span className="text-green-600 text-sm">{msg}</span>}
              {error && <span className="text-red-600 text-sm">{error}</span>}
            </div>
          </Card>

          <Card title="Privacy and transparency" subtitle="What is recorded about window contents, and whether staff can see monitoring is on.">
            <label className="flex items-center gap-2 text-sm text-gray-700 mb-2">
              <input type="checkbox" checked={s.collectWindowTitles !== false} onChange={(e) => setS({ ...s, collectWindowTitles: e.target.checked })} />
              Record window titles (e.g. document names, web page titles)
            </label>
            <p className="text-xs text-gray-400 mb-3">Off: only the app name is recorded. Titles already received are kept until normal deletion (90 days). Teams can override this below.</p>
            <label className="flex items-center gap-2 text-sm text-gray-700 mb-2">
              <input type="checkbox" checked={s.showTrayIcon !== false} onChange={(e) => setS({ ...s, showTrayIcon: e.target.checked })} />
              Show the monitoring icon in the Windows notification area
            </label>
            <p className="text-xs text-gray-400 mb-3">Recommended under UK GDPR so staff can see monitoring is active. Templates for the staff notice, DPIA and retention statement are in the provider's documentation pack.</p>
            <p className="text-xs text-gray-400 mb-4">Applies within 15 minutes on each PC.</p>
            <div className="flex items-center gap-3">
              <button onClick={savePrivacy} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-sm">Save</button>
              {msg && <span className="text-green-600 text-sm">{msg}</span>}
              {error && <span className="text-red-600 text-sm">{error}</span>}
            </div>
          </Card>

          <Card title="Team settings" subtitle="Give a team its own office hours or screenshot setting. Anything you leave alone follows the company settings above.">
            <TeamOverrides orgId={orgId} q={q} company={s} />
          </Card>

          <Card title="Leave and holidays" subtitle="No alerts for people on leave, leavers or spare PCs while they are snoozed, and none for the whole company on holidays. Alerts resume the day after a snooze ends if the PC is still not reporting.">
            <LeaveAndHolidays orgId={orgId} canEditHolidays={['ORG_ADMIN', 'PROVIDER_ADMIN', 'PROVIDER_SUPPORT'].includes(user.role)} />
          </Card>

          <Card title="Work Tracker" subtitle="An on-screen widget where staff pick a client, start/stop timed tasks — several at once if needed.">
            <label className="flex items-center gap-2 text-sm text-gray-700 mb-3">
              <input type="checkbox" checked={!!s.workTrackerEnabled} onChange={(e) => setS({ ...s, workTrackerEnabled: e.target.checked })} />
              Show the work-tracker widget on monitored PCs
            </label>
            <p className="text-xs text-gray-400 mb-4">
              Independent of app/window tracking and screenshots, which always run. Off by default — turn this on only if your
              staff bill time to clients and you want them logging it themselves. Manage your client list and see time-by-client
              reports on the <a href="/portal/time-tracking" className="text-teal-700 hover:underline">Time Tracking</a> page.
              Applies on each PC's next config refresh.
            </p>
            <div className="flex items-center gap-3">
              <button onClick={saveWorkTracker} className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-sm">Save</button>
              {msg && <span className="text-green-600 text-sm">{msg}</span>}
              {error && <span className="text-red-600 text-sm">{error}</span>}
            </div>
          </Card>

          <Card title="App categories" subtitle="Mark which apps are productive, social, etc. Changes apply to this company only and recalculate at the next rollup.">
            <div className="mb-4 rounded-lg border border-gray-200 bg-gray-50 p-3">
              <div className="text-xs font-medium text-gray-600 mb-2">Your company's custom categories</div>
              {orgCats.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {orgCats.map((c) => (
                    <span key={c.id} className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2.5 py-1 text-xs">
                      <span className="font-medium text-gray-700">{c.name}</span>
                      <span className={`${WEIGHT_COLOUR[c.weight]}`}>· {label(c.weight)}</span>
                      <button onClick={() => removeCategory(c)} className="ml-1 text-gray-400 hover:text-red-600" title="Remove category">✕</button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex gap-2 items-center">
                <input placeholder="New category (e.g. Clinical System)" value={newCat.name} onChange={(e) => setNewCat({ ...newCat, name: e.target.value })} className={`${input} flex-1`} />
                <select value={newCat.weight} onChange={(e) => setNewCat({ ...newCat, weight: e.target.value })} className={input}>{WEIGHTS.map((w) => <option key={w} value={w}>{label(w)}</option>)}</select>
                <button onClick={addCategory} disabled={!newCat.name.trim()} className="rounded-lg bg-teal-600 disabled:opacity-50 text-white px-3 py-2 text-sm">Add category</button>
              </div>
              <p className="text-xs text-gray-400 mt-2">Custom categories appear in the App and Add-app dropdowns below. The weight sets how time in that category counts toward productivity.</p>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-400 border-b border-gray-100">
                  <th className="py-2 font-medium">App</th>
                  <th className="py-2 font-medium">Category</th>
                  <th className="py-2 font-medium">Productivity</th>
                  <th className="py-2"></th>
                </tr>
              </thead>
              <tbody>
                {apps.map((a) => (
                  <tr key={a.processName} className="border-b border-gray-50">
                    <td className="py-1.5"><span className="font-medium text-gray-800">{a.displayName || a.processName}</span> <span className="text-xs text-gray-400">{a.processName}</span></td>
                    <td className="py-1.5">
                      <select value={a.category} onChange={(e) => classify(a.processName, a.displayName, e.target.value, a.weight)} className={input}>
                        {categoryOptions()}
                      </select>
                    </td>
                    <td className="py-1.5">
                      <select value={a.weight} onChange={(e) => classify(a.processName, a.displayName, a.category, e.target.value)} className={`${input} ${WEIGHT_COLOUR[a.weight]}`}>
                        {WEIGHTS.map((w) => <option key={w} value={w}>{label(w)}</option>)}
                      </select>
                    </td>
                    <td className="py-1.5 text-right">
                      {a.isOverride
                        ? <button onClick={() => revert(a.processName)} className="text-xs text-gray-500 hover:underline" title="Revert to the shared default">Custom · revert</button>
                        : <span className="text-xs text-gray-300">default</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="mt-4 grid grid-cols-4 gap-2 items-end border-t border-gray-100 pt-3">
              <input placeholder="PROCESS.EXE" value={newApp.processName} onChange={(e) => setNewApp({ ...newApp, processName: e.target.value })} className={input} />
              <input placeholder="Display name" value={newApp.displayName} onChange={(e) => setNewApp({ ...newApp, displayName: e.target.value })} className={input} />
              <select value={newApp.category} onChange={(e) => setNewApp({ ...newApp, category: e.target.value })} className={input}>{categoryOptions()}</select>
              <div className="flex gap-1">
                <select value={newApp.weight} onChange={(e) => setNewApp({ ...newApp, weight: e.target.value })} className={`${input} flex-1`}>{WEIGHTS.map((w) => <option key={w} value={w}>{label(w)}</option>)}</select>
                <button onClick={addApp} className="rounded-lg bg-teal-600 text-white px-3 text-sm">Add</button>
              </div>
            </div>
          </Card>

          {unclassified && (unclassified.apps.length > 0 || unclassified.sites.length > 0) && (
            <Card title="Not yet classified" subtitle={`Apps and websites your people used in the last ${unclassified.days} days that have no category. Classify the big ones first: they decide the productivity figures.`}>
              {unclassified.apps.length > 0 && (
                <>
                  <div className="text-xs font-medium text-gray-500 mb-1">Apps</div>
                  <table className="w-full text-sm mb-4"><tbody>
                    {unclassified.apps.slice(0, 20).map((a) => (
                      <tr key={a.processName} className="border-b border-gray-50">
                        <td className="py-1.5 font-mono text-gray-700">{a.processName}</td>
                        <td className="py-1.5 text-xs text-gray-400 tabular-nums">{fmtDur(a.sec)}</td>
                        <td className="py-1.5 text-right whitespace-nowrap">
                          <button onClick={() => quickClassifyApp(a.processName, 'PRODUCTIVE')} className="text-xs text-green-700 hover:underline mr-3">Productive</button>
                          <button onClick={() => quickClassifyApp(a.processName, 'NEUTRAL')} className="text-xs text-gray-600 hover:underline mr-3">Neutral</button>
                          <button onClick={() => quickClassifyApp(a.processName, 'NON_PRODUCTIVE')} className="text-xs text-red-600 hover:underline">Non-productive</button>
                        </td>
                      </tr>
                    ))}
                  </tbody></table>
                </>
              )}
              {unclassified.sites.length > 0 && (
                <>
                  <div className="text-xs font-medium text-gray-500 mb-1">Websites (adds a page/title rule)</div>
                  <table className="w-full text-sm"><tbody>
                    {unclassified.sites.slice(0, 20).map((st) => (
                      <tr key={st.keyword} className="border-b border-gray-50">
                        <td className="py-1.5"><span className="font-mono text-gray-700">{st.keyword}</span> <span className="text-xs text-gray-400 truncate">e.g. {st.example}</span></td>
                        <td className="py-1.5 text-xs text-gray-400 tabular-nums">{fmtDur(st.sec)}</td>
                        <td className="py-1.5 text-right whitespace-nowrap">
                          <button onClick={() => quickRule(st.keyword, 'PRODUCTIVE')} className="text-xs text-green-700 hover:underline mr-3">Productive</button>
                          <button onClick={() => quickRule(st.keyword, 'NEUTRAL')} className="text-xs text-gray-600 hover:underline mr-3">Neutral</button>
                          <button onClick={() => quickRule(st.keyword, 'NON_PRODUCTIVE')} className="text-xs text-red-600 hover:underline">Non-productive</button>
                        </td>
                      </tr>
                    ))}
                  </tbody></table>
                  {siteMsg && <p className="text-xs text-red-600 mt-2">{siteMsg}</p>}
                </>
              )}
              <p className="text-xs text-gray-400 mt-3">Changes apply at the next recalculation (a few minutes). Fine-tune names and categories in the lists below.</p>
            </Card>
          )}

          <Card title="Page / title rules" subtitle="Catch browser activity by window-title keyword (e.g. youtube → Entertainment), since every browser tab is the same process.">
            <table className="w-full text-sm mb-3">
              <tbody>
                {rules.orgRules.map((r) => (
                  <tr key={r.id} className="border-b border-gray-50">
                    <td className="py-1.5 font-mono text-gray-700">{r.keyword}</td>
                    <td className="py-1.5">
                      <select value={r.category} onChange={(e) => patchRule(r.id, 'category', e.target.value)} className={input}>{categoryOptions()}</select>
                    </td>
                    <td className="py-1.5">
                      <select value={r.weight} onChange={(e) => patchRule(r.id, 'weight', e.target.value)} className={`${input} ${WEIGHT_COLOUR[r.weight]}`}>{WEIGHTS.map((w) => <option key={w} value={w}>{label(w)}</option>)}</select>
                    </td>
                    <td className="py-1.5 text-right"><button onClick={() => deleteRule(r.id)} className="text-xs text-red-600 hover:underline">Remove</button></td>
                  </tr>
                ))}
                {rules.orgRules.length === 0 && <tr><td colSpan={4} className="py-2 text-sm text-gray-400">No company rules yet.</td></tr>}
              </tbody>
            </table>
            <div className="grid grid-cols-4 gap-2 items-end border-t border-gray-100 pt-3">
              <input placeholder="keyword e.g. youtube" value={newRule.keyword} onChange={(e) => setNewRule({ ...newRule, keyword: e.target.value })} className={input} />
              <select value={newRule.category} onChange={(e) => setNewRule({ ...newRule, category: e.target.value })} className={input}>{categoryOptions()}</select>
              <select value={newRule.weight} onChange={(e) => setNewRule({ ...newRule, weight: e.target.value })} className={input}>{WEIGHTS.map((w) => <option key={w} value={w}>{label(w)}</option>)}</select>
              <button onClick={addRule} className="rounded-lg bg-teal-600 text-white px-3 py-1.5 text-sm">Add rule</button>
            </div>
            {rules.globalRules.length > 0 && (
              <div className="mt-3 text-xs text-gray-400">
                Shared defaults (also applied unless you override the keyword): {rules.globalRules.map((g) => g.keyword).join(', ')}
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
