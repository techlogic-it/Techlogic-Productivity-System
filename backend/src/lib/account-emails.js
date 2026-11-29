// Invite and password-reset emails (story E7). Sent through the email outbox
// (E1) so every one is logged in EmailLog with its delivery result. The token
// is still returned to the admin's screen as a fallback, so a mail problem
// never blocks onboarding.

import { sendEmail } from './email.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function portalBase(env = process.env) {
  return String(env.PORTAL_URL || env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
}

export const inviteLink = (token, env) => `${portalBase(env)}/portal/accept-invite?token=${encodeURIComponent(token)}`;

function layout(title, bodyHtml, button) {
  return `<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
  <div style="max-width:560px;margin:0 auto;padding:24px">
    <div style="font-weight:700;font-size:18px;color:#0f766e;margin-bottom:16px">Techlogic Productivity</div>
    <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:20px">
      <div style="font-weight:700;font-size:16px;margin-bottom:10px">${esc(title)}</div>
      ${bodyHtml}
      <p style="margin:20px 0"><a href="${esc(button.url)}" style="background:#0d9488;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${esc(button.label)}</a></p>
      <p style="font-size:12px;color:#6b7280">If the button does not work, copy this link into your browser:<br>${esc(button.url)}</p>
    </div>
  </div></body></html>`;
}

// Pure: the invite email.
export function renderInvite({ name, orgName, token, env }) {
  const url = inviteLink(token, env);
  const who = orgName ? `${orgName} on Techlogic Productivity` : 'Techlogic Productivity';
  return {
    subject: `You have been invited to ${who}`,
    html: layout(`Hello ${name || ''}`.trim(), `<p>You have been given a login to ${esc(who)}. Choose a password to get started. The link works once and expires in 7 days.</p>`, { label: 'Set your password', url }),
    text: `Hello ${name || ''},\n\nYou have been given a login to ${who}. Choose a password to get started (the link works once and expires in 7 days):\n\n${url}\n`,
  };
}

// Pure: the password-reset email.
export function renderReset({ name, token, env }) {
  const url = inviteLink(token, env);
  return {
    subject: 'Reset your Techlogic Productivity password',
    html: layout(`Hello ${name || ''}`.trim(), '<p>Someone asked to reset the password for this login. If it was you, use the button below; the link works once and expires in 7 days. If it was not you, ignore this email and your password stays the same.</p>', { label: 'Choose a new password', url }),
    text: `Hello ${name || ''},\n\nSomeone asked to reset the password for this login. If it was you, choose a new password here (works once, expires in 7 days):\n\n${url}\n\nIf it was not you, ignore this email.\n`,
  };
}

// Queue an invite. Never throws: returns { emailQueued, mode }.
export async function sendInviteEmail(user, token, orgName = null) {
  try {
    const r = await sendEmail({ to: user.email, ...renderInvite({ name: user.name, orgName, token }), tags: ['invite'], template: 'invite', organisationId: user.organisationId ?? null });
    return { emailQueued: r.mode === 'queued' || r.mode === 'logmode', mode: r.mode };
  } catch (e) {
    console.error(`[email] invite to user ${user.id} failed: ${e.message}`);
    return { emailQueued: false, mode: 'error' };
  }
}

export async function sendResetEmail(user, token) {
  try {
    const r = await sendEmail({ to: user.email, ...renderReset({ name: user.name, token }), tags: ['password-reset'], template: 'password-reset', organisationId: user.organisationId ?? null });
    return { emailQueued: r.mode === 'queued' || r.mode === 'logmode', mode: r.mode };
  } catch (e) {
    console.error(`[email] reset for user ${user.id} failed: ${e.message}`);
    return { emailQueued: false, mode: 'error' };
  }
}
