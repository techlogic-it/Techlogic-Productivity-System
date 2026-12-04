// Alert email templates (story E5): one per alert rule (epic E table), each
// saying what happened, the likely cause, numbered steps to fix, a button to
// the right portal page and how to reach Techlogic support. HTML and plain
// text, times in the company's timezone, no tracking pixels or remote images.

import { errorMessage, stateMessage } from './health-messages.js';

export const ALERT_TYPES = [
  'AGENT_SILENT', 'AGENT_NEVER_REPORTED', 'AGENT_DEGRADED', 'EMPLOYEE_NOT_MONITORED',
  'SEAT_LIMIT_NEAR', 'SEAT_LIMIT_REACHED', 'STORAGE_FAILURE', 'AGENT_OUTDATED',
  'CLOCK_SKEW', 'COMPANY_COVERAGE_LOW', 'PLATFORM_INCIDENT', 'DEVICE_RECOVERED', 'NO_SIGN_IN_BY', 'INACTIVE_TOO_LONG',
];

const SUPPORT = process.env.SUPPORT_EMAIL || 'support@techlogicservices.co.uk';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function fmtTime(date, timezone = 'Europe/London') {
  if (!date) return 'never';
  const opts = { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' };
  try { return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: timezone }).format(new Date(date)); }
  catch { return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'Europe/London' }).format(new Date(date)); }
}

const who = (c) => [c.person?.name, c.device?.name].filter(Boolean).join(', ') || 'a PC';
const link = (c, path) => `${(c.portalUrl || process.env.FRONTEND_URL || '').replace(/\/$/, '')}${path}`;

// Each template: (ctx) => { subject, intro, facts: [[label, value]], cause, steps: [], button: [label, path] }
const T = {
  AGENT_SILENT: (c) => ({
    subject: `Agent not reporting: ${who(c)}`,
    intro: `The monitoring agent on ${who(c)} has stopped reporting during working hours, and the PC did not sign out or shut down cleanly.`,
    facts: [['Last contact', fmtTime(c.lastSeenAt, c.timezone)], ['Last error', errorMessage(c.lastErrorType)?.text || 'None reported']],
    cause: 'Usually the PC lost its network connection, the agent was closed, or it was blocked by security software.',
    steps: ['Check the PC is switched on and connected to the network.', 'Ask the user to sign out of Windows and back in. This restarts the agent.', 'If it stops again, open the device page and download diagnostics, or contact Techlogic support.'],
    button: ['Open the device', `/portal/devices?device=${encodeURIComponent(c.device?.id || '')}`],
  }),
  AGENT_NEVER_REPORTED: (c) => ({
    subject: `Agent installed but never reported: ${who(c)}`,
    intro: `${c.device?.name || 'A PC'} was set up more than 2 working hours ago but has not sent any data yet.`,
    facts: [['Set up', fmtTime(c.enrolledAt, c.timezone)]],
    cause: 'The installer may not have finished, the PC may be off, or a firewall or proxy is blocking it.',
    steps: ['Check the PC is on and the user is signed in.', 'Run the company installer again (Devices page, Download installer).', 'If it still does not report, ask your IT team to allow the Techlogic server through the firewall or proxy.'],
    button: ['Open devices', '/portal/devices'],
  }),
  AGENT_DEGRADED: (c) => ({
    subject: `Agent has a problem: ${who(c)}`,
    intro: `The agent on ${who(c)} is running but something is going wrong.`,
    facts: [['Problem', errorMessage(c.lastErrorType)?.text || stateMessage('DEGRADED').text], ['Since', fmtTime(c.since, c.timezone)]],
    cause: errorMessage(c.lastErrorType)?.text || 'See the device page for the latest error.',
    steps: [errorMessage(c.lastErrorType)?.action || 'Open the device page to see the latest error.', 'Activity is saved on the PC meanwhile and uploads once the problem is fixed.'],
    button: ['Open the device', `/portal/devices?device=${encodeURIComponent(c.device?.id || '')}`],
  }),
  EMPLOYEE_NOT_MONITORED: (c) => ({
    subject: `Not being monitored: ${who(c)}`,
    intro: `${c.person?.name || 'Someone'} is using ${c.device?.name || 'a monitored PC'}, but their activity is not being recorded.`,
    facts: [['Reason', c.reason === 'REMOVED_BY_ADMIN' ? 'Removed from monitoring by an admin' : 'Company seat limit reached']],
    cause: c.reason === 'REMOVED_BY_ADMIN' ? 'An admin removed this person, but their agent is still installed and in use.' : 'All licences are in use, so new people are turned away.',
    steps: c.reason === 'REMOVED_BY_ADMIN'
      ? ['If they should be monitored, re-enable them on the People page.', 'If not, uninstall the agent from their PC.']
      : ['Remove someone who has left (People page) to free a seat, or', 'ask Techlogic to raise your seat limit.'],
    button: ['Open People', '/portal/employees'],
  }),
  SEAT_LIMIT_NEAR: (c) => ({
    subject: `Licences almost used: ${c.company?.name}`,
    intro: `${c.company?.name} is using ${c.used} of ${c.limit} licences.`,
    facts: [['In use', `${c.used} of ${c.limit}`]],
    cause: 'New people are turned away once every licence is in use.',
    steps: ['Remove people who have left (People page), or', 'ask Techlogic for more licences before you run out.'],
    button: ['Open People', '/portal/employees'],
  }),
  SEAT_LIMIT_REACHED: (c) => ({
    subject: `All licences in use: ${c.company?.name}`,
    intro: `${c.company?.name} is using all ${c.limit} licences. New people will not be monitored.`,
    facts: [['In use', `${c.used} of ${c.limit}`]],
    cause: 'Every licence is assigned.',
    steps: ['Remove people who have left (People page) to free a licence, or', 'ask Techlogic to raise your seat limit.'],
    button: ['Open People', '/portal/employees'],
  }),
  STORAGE_FAILURE: (c) => ({
    subject: `Screenshots are not being saved: ${c.company?.name}`,
    intro: `Screenshots for ${c.company?.name} cannot be stored.`,
    facts: [['Error', c.details?.error || 'Storage error']],
    cause: 'The screenshot storage settings are wrong or the storage account is unavailable.',
    steps: ['Check the storage settings in Settings, Screenshots.', 'Contact Techlogic support if the settings look right.'],
    button: ['Open settings', '/portal/settings'],
  }),
  AGENT_OUTDATED: (c) => ({
    subject: `PCs on an old agent: ${c.company?.name}`,
    intro: `${c.count ?? 'Some'} PC(s) at ${c.company?.name} are running an agent older than the minimum version.`,
    facts: [['Minimum version', c.details?.minimum || 'see release notes']],
    cause: 'Automatic updates have not reached these PCs.',
    steps: ['Run the latest company installer on the listed PCs.'],
    button: ['Open devices', '/portal/devices'],
  }),
  CLOCK_SKEW: (c) => ({
    subject: `PC clock is wrong: ${who(c)}`,
    intro: `The clock on ${who(c)} is out by ${Math.round(Math.abs(c.details?.clockSkewSec || 0) / 60)} minutes, so activity times may be wrong.`,
    facts: [],
    cause: 'Windows time synchronisation is off or failing.',
    steps: ['On the PC: Settings, Time and language, Date and time, turn on "Set time automatically" and click "Sync now".'],
    button: ['Open the device', `/portal/devices?device=${encodeURIComponent(c.device?.id || '')}`],
  }),
  COMPANY_COVERAGE_LOW: (c) => ({
    subject: `Few PCs reporting today: ${c.company?.name}`,
    intro: `Only ${c.reporting} of ${c.expected} expected PCs at ${c.company?.name} have reported by 11:00 today.`,
    facts: [],
    cause: 'Possibly a network or proxy change, or a problem on our side.',
    steps: ['Check the Devices page for PCs marked Not reporting.', 'Contact Techlogic support if many PCs are affected.'],
    button: ['Open devices', '/portal/devices'],
  }),
  // C6: optional attendance alert.
  NO_SIGN_IN_BY: (c) => ({
    subject: `${c.person?.name || 'Someone'} has not signed in by ${c.details?.time || 'the set time'}`,
    intro: `${c.person?.name || 'This person'} has not signed in to a monitored PC by ${c.details?.time || 'the set time'} today.`,
    facts: [['Date', c.details?.date || ''], ['Rule', `No sign-in by ${c.details?.time || ''}`]],
    cause: 'They may be on leave, ill, working on another PC, or running late.',
    steps: ['Check with them or their team.', 'If they are on leave, snooze them on their page so this alert is not sent.'],
    button: ['Open their page', `/portal/employees/${encodeURIComponent(c.details?.employeeId || '')}`],
  }),
  // PT-112: optional inactivity alert.
  INACTIVE_TOO_LONG: (c) => ({
    subject: `${c.person?.name || 'Someone'} has been ${String(c.details?.status || 'away').toLowerCase()} for over ${c.details?.minutes || 90} minutes`,
    intro: `${c.person?.name || 'This person'} has been ${String(c.details?.status || 'away').toLowerCase()} on their PC for more than ${c.details?.minutes || 90} minutes during office hours.`,
    facts: [['Since', c.details?.since ? fmtTime(new Date(c.details.since), c.timezone) : ''], ['Rule', `Away or locked over ${c.details?.minutes || 90} minutes`]],
    cause: 'They may be in a meeting, on a call away from the PC, on a break, or have left for the day.',
    steps: ['Check with them or their team.', 'If they are on leave, snooze them on their page so this alert is not sent.', 'Change the time limit or turn this alert off on the Notifications page.'],
    button: ['Open their page', `/portal/employees/${encodeURIComponent(c.details?.employeeId || '')}`],
  }),
  PLATFORM_INCIDENT: (c) => ({
    subject: `PLATFORM INCIDENT: ${c.details?.summary || 'many devices silent'}`,
    intro: 'Techlogic on-call: the platform health check has failed.',
    facts: [['Detail', c.details?.summary || '']],
    cause: 'Over 50% of devices are silent, or the readiness check is failing.',
    steps: ['Check /readyz, the jobs and the database.', 'Customer alerts are on hold until this is resolved.'],
    button: ['Open the portal', '/portal'],
  }),
  DEVICE_RECOVERED: (c) => ({
    subject: `Resolved: ${who(c)} is reporting again`,
    intro: `The earlier alert for ${who(c)} is resolved.`,
    facts: [['Problem', c.details?.originalType ? c.details.originalType.replace(/_/g, ' ').toLowerCase() : 'agent problem'], ['Resolved', fmtTime(c.now || new Date(), c.timezone)]],
    cause: null,
    steps: [],
    button: ['Open the device', `/portal/devices?device=${encodeURIComponent(c.device?.id || '')}`],
  }),
};

export function renderAlert(type, ctx) {
  const t = T[type];
  if (!t) throw new Error(`No template for alert type ${type}`);
  const m = t(ctx);
  const subject = type === 'PLATFORM_INCIDENT' ? m.subject : `${m.subject}${ctx.company?.name && !m.subject.includes(ctx.company.name) ? ` (${ctx.company.name})` : ''}`;
  const url = m.button ? link(ctx, m.button[1]) : null;

  const text = [
    m.intro,
    '',
    ...m.facts.map(([k, v]) => `${k}: ${v}`),
    ...(m.facts.length ? [''] : []),
    ...(m.cause ? [`Likely cause: ${m.cause}`, ''] : []),
    ...(m.steps.length ? ['What to do:', ...m.steps.map((s, i) => `${i + 1}. ${s}`), ''] : []),
    ...(url ? [`${m.button[0]}: ${url}`, ''] : []),
    `Need help? Reply to this email or contact Techlogic support at ${SUPPORT}.`,
    ...(ctx.unsubscribeUrl ? ['', `Stop emails for this alert type: ${ctx.unsubscribeUrl}`] : []), // E4
  ].join('\n');

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4f6f8;font-family:Segoe UI,Arial,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:8px;overflow:hidden">
<tr><td style="background:#0f766e;color:#ffffff;padding:16px 24px;font-size:16px;font-weight:600">Techlogic Productivity</td></tr>
<tr><td style="padding:24px">
<p style="margin:0 0 16px;font-size:15px;line-height:1.5">${esc(m.intro)}</p>
${m.facts.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;font-size:14px">${m.facts.map(([k, v]) => `<tr><td style="padding:2px 16px 2px 0;color:#6b7280">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`).join('')}</table>` : ''}
${m.cause ? `<p style="margin:0 0 16px;font-size:14px"><strong>Likely cause:</strong> ${esc(m.cause)}</p>` : ''}
${m.steps.length ? `<p style="margin:0 0 6px;font-size:14px"><strong>What to do</strong></p><ol style="margin:0 0 20px;padding-left:20px;font-size:14px;line-height:1.6">${m.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
${url ? `<p style="margin:0 0 20px"><a href="${esc(url)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-size:14px">${esc(m.button[0])}</a></p>` : ''}
<p style="margin:0;font-size:12px;color:#6b7280">Need help? Reply to this email or contact Techlogic support at <a href="mailto:${esc(SUPPORT)}" style="color:#0f766e">${esc(SUPPORT)}</a>.</p>
${ctx.unsubscribeUrl ? `<p style="margin:8px 0 0;font-size:12px;color:#6b7280"><a href="${esc(ctx.unsubscribeUrl)}" style="color:#6b7280">Stop emails for this alert type</a>. You can turn it back on under Notifications in the portal.</p>` : ''}
</td></tr></table></td></tr></table></body></html>`;

  return { subject, text, html };
}

// E3: several alerts for one company sent as one email.
export function renderSummary(ctx, alerts) {
  const n = alerts.length;
  const subject = `${n} new alert${n === 1 ? '' : 's'} for ${ctx.company?.name}`;
  const lines = alerts.map((a) => `- ${a.type.replace(/_/g, ' ').toLowerCase()}: ${[a.person, a.device].filter(Boolean).join(', ') || a.summary || ''}`);
  const url = link(ctx, '/portal/devices?filter=attention');
  const text = [`${n} problems were found at ${ctx.company?.name} in the last few minutes:`, '', ...lines, '', `Open the Devices page: ${url}`, '', `Need help? Contact Techlogic support at ${SUPPORT}.`].join('\n');
  const html = `<!doctype html><html><body style="font-family:Segoe UI,Arial,sans-serif;color:#1f2937"><div style="max-width:600px;margin:0 auto">
<div style="background:#0f766e;color:#fff;padding:16px 24px;font-weight:600">Techlogic Productivity</div><div style="padding:24px">
<p>${esc(`${n} problems were found at ${ctx.company?.name} in the last few minutes:`)}</p><ul>${lines.map((l) => `<li>${esc(l.slice(2))}</li>`).join('')}</ul>
<p><a href="${esc(url)}" style="background:#0f766e;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">Open the Devices page</a></p>
<p style="font-size:12px;color:#6b7280">Need help? Contact Techlogic support at ${esc(SUPPORT)}.</p></div></div></body></html>`;
  return { subject, text, html };
}
