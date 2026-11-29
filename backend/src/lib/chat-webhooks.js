// Teams / Slack channel for Techlogic on-call (story E10). Alerts of the
// chosen types are also posted to a Teams channel (Workflows or incoming
// webhook) and/or a Slack incoming webhook, so on-call sees them where they
// work. Provider side only: customers never see these channels.
//
//   TEAMS_WEBHOOK_URL   Teams "Post to a channel when a webhook request is
//                       received" workflow URL (or a legacy incoming webhook)
//   SLACK_WEBHOOK_URL   Slack incoming webhook URL
//   CHAT_ALERT_TYPES    comma-separated alert types to post
//                       (default PLATFORM_INCIDENT,STORAGE_FAILURE,CANARY)

export function chatConfig(env = process.env) {
  return {
    teams: env.TEAMS_WEBHOOK_URL || null,
    slack: env.SLACK_WEBHOOK_URL || null,
    types: new Set(String(env.CHAT_ALERT_TYPES || 'PLATFORM_INCIDENT,STORAGE_FAILURE,CANARY').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)),
  };
}

export const wantsChat = (type, cfg = chatConfig()) => (cfg.teams || cfg.slack) && cfg.types.has(type);

// Pure: what to say. mail: rendered alert ({ subject, text }); url: portal link.
export function chatMessage(alert, mail, { company, url } = {}) {
  const title = mail.subject;
  const lines = String(mail.text || '').split('\n').filter((l) => l.trim()).slice(0, 6);
  return { title, company: company || (alert.organisationId ? null : 'Techlogic platform'), lines, url: url || null };
}

// Pure: Teams Adaptive Card (works with Teams Workflows webhooks and legacy
// incoming webhooks).
export function teamsPayload(m) {
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard',
        version: '1.4',
        body: [
          { type: 'TextBlock', text: m.title, weight: 'Bolder', size: 'Medium', wrap: true, color: /INCIDENT/i.test(m.title) ? 'Attention' : 'Default' },
          ...(m.company ? [{ type: 'TextBlock', text: m.company, isSubtle: true, spacing: 'None', wrap: true }] : []),
          ...m.lines.map((l) => ({ type: 'TextBlock', text: l, wrap: true, spacing: 'Small' })),
        ],
        ...(m.url ? { actions: [{ type: 'Action.OpenUrl', title: 'Open the portal', url: m.url }] } : {}),
      },
    }],
  };
}

// Pure: Slack incoming webhook body.
export function slackPayload(m) {
  return { text: `*${m.title}*${m.company ? ` (${m.company})` : ''}\n${m.lines.join('\n')}${m.url ? `\n<${m.url}|Open the portal>` : ''}` };
}

async function post(url, body, fetchImpl, attempts = 3) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      if (res.ok) return { ok: true };
      last = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429) break; // a 4xx will not fix itself
    } catch (e) { last = e.message; }
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  return { ok: false, error: last };
}

// Post one alert to the configured channels. Never throws.
export async function postAlertToChat(alert, mail, { company, url, cfg = chatConfig(), fetchImpl = fetch } = {}) {
  if (!wantsChat(alert.type, cfg)) return { posted: [] };
  const m = chatMessage(alert, mail, { company, url });
  const posted = [];
  for (const [name, target, body] of [['teams', cfg.teams, teamsPayload(m)], ['slack', cfg.slack, slackPayload(m)]]) {
    if (!target) continue;
    const r = await post(target, body, fetchImpl);
    if (r.ok) posted.push(name);
    else console.error(`[chat] ${name} post failed for ${alert.type} ${alert.id}: ${r.error}`);
  }
  return { posted };
}
