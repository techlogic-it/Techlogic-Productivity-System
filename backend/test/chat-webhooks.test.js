import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatConfig, wantsChat, teamsPayload, slackPayload, chatMessage, postAlertToChat } from '../src/lib/chat-webhooks.js';
import { renderAlert } from '../src/lib/alert-templates.js';

const incident = { id: 'a1', type: 'PLATFORM_INCIDENT', organisationId: null, details: { summary: '120 of 200 devices are silent (60%)' } };
const mail = renderAlert('PLATFORM_INCIDENT', { details: incident.details });

test('E10: configured per rule, off without a webhook', () => {
  const cfg = chatConfig({ TEAMS_WEBHOOK_URL: 'https://teams.example/hook', CHAT_ALERT_TYPES: 'platform_incident, agent_silent' });
  assert.ok(wantsChat('PLATFORM_INCIDENT', cfg));
  assert.ok(wantsChat('AGENT_SILENT', cfg));
  assert.ok(!wantsChat('AGENT_DEGRADED', cfg));
  assert.ok(!wantsChat('PLATFORM_INCIDENT', chatConfig({})));
  assert.ok(chatConfig({ SLACK_WEBHOOK_URL: 'x' }).types.has('PLATFORM_INCIDENT'), 'platform incidents by default');
});

test('E10: Teams adaptive card and Slack text carry the alert', () => {
  const m = chatMessage(incident, mail, { url: 'https://portal.example/portal/alerts' });
  const t = teamsPayload(m);
  const card = t.attachments[0].content;
  assert.equal(t.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  assert.match(card.body[0].text, /PLATFORM INCIDENT/);
  assert.equal(card.body[0].color, 'Attention');
  assert.equal(card.actions[0].url, 'https://portal.example/portal/alerts');
  assert.match(slackPayload(m).text, /\*PLATFORM INCIDENT: 120 of 200 devices are silent/);
});

test('E10 AC: a PLATFORM_INCIDENT is posted to the configured Teams channel (retry on 5xx)', async () => {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); n++; return { ok: n > 1, status: n > 1 ? 200 : 502 }; };
  const cfg = chatConfig({ TEAMS_WEBHOOK_URL: 'https://teams.example/hook' });
  const r = await postAlertToChat(incident, mail, { cfg, fetchImpl });
  assert.deepEqual(r.posted, ['teams']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://teams.example/hook');
  assert.match(JSON.stringify(calls[1].body), /devices are silent/);
});

test('E10: a 4xx is not retried and never throws', async () => {
  let n = 0;
  const r = await postAlertToChat(incident, mail, { cfg: chatConfig({ SLACK_WEBHOOK_URL: 'https://slack.example' }), fetchImpl: async () => { n++; return { ok: false, status: 404 }; } });
  assert.deepEqual(r.posted, []);
  assert.equal(n, 1);
});
