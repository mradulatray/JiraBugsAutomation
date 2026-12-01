import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTeamsNotifier, teamsCard, validTeamsUrl } from '../notifications/teams.js';
import { createNotifier } from '../notifications/index.js';

const WF = 'https://prod-12.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sig=x';

test('teams: only Microsoft webhook hosts over https', () => {
  assert.ok(validTeamsUrl(WF));
  assert.ok(validTeamsUrl('https://infoedge.webhook.office.com/webhookb2/abc'));
  assert.ok(validTeamsUrl('https://default123.environment.api.powerplatform.com/powerautomate/automations/direct/x'));
  assert.ok(!validTeamsUrl('http://infoedge.webhook.office.com/x'));
  assert.ok(!validTeamsUrl('https://evil.example.com/webhook.office.com'));
  assert.ok(!validTeamsUrl('not a url'));
});

test('teams card: title, message, Jira + MR buttons, colour by event', () => {
  const c = teamsCard({ title: 'NGRES-39953: Draft MR ready', message: 'http://gitlab.infoedge.com/naukrigulf/iosapp/-/merge_requests/87', jiraBaseUrl: 'https://infoedge.atlassian.net' }).attachments[0].content;
  assert.equal(c.type, 'AdaptiveCard');
  assert.equal(c.body[0].text, 'NGRES-39953: Draft MR ready');
  assert.equal(c.body[0].color, 'Good');
  assert.deepEqual(c.actions.map((a) => a.title), ['Open NGRES-39953', 'Open MR']);
  assert.equal(c.actions[0].url, 'https://infoedge.atlassian.net/browse/NGRES-39953');
  assert.equal(teamsCard({ title: 'NGBUGS-1: build failed' }).attachments[0].content.body[0].color, 'Attention');
});

test('teams notifier: posts the card; missing/bad URL or HTTP error never throws', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => (sent.push({ url, body: JSON.parse(init.body), redirect: init.redirect }), new Response(null, { status: 202 }));
  const ok = await createTeamsNotifier({ getUrl: async () => WF, jiraBaseUrl: 'https://x.atlassian.net', fetchImpl })('NGRES-1: merged', 'MR !9 merged');
  assert.deepEqual(ok, { ok: true });
  assert.equal(sent[0].redirect, 'error');
  assert.equal(sent[0].body.attachments[0].content.body[1].text, 'MR !9 merged');
  const warns = [];
  const logger = { warn: (e) => warns.push(e) };
  assert.equal((await createTeamsNotifier({ getUrl: async () => null, logger, fetchImpl })('a', 'b')).reason, 'missing_url');
  assert.equal((await createTeamsNotifier({ getUrl: async () => 'https://evil.example.com/x', logger, fetchImpl })('a', 'b')).reason, 'bad_url');
  assert.equal(sent.length, 1); // nothing sent to a non-Microsoft host
  assert.equal((await createTeamsNotifier({ getUrl: async () => WF, logger, fetchImpl: async () => new Response('no', { status: 400 }) })('a', 'b')).reason, 'http_400');
  assert.equal((await createTeamsNotifier({ getUrl: async () => WF, logger, fetchImpl: async () => { throw new Error('offline'); } })('a', 'b')).reason, 'network');
  assert.deepEqual(warns, ['notify.teams_disabled', 'notify.teams_bad_url', 'notify.teams_failed', 'notify.teams_failed']);
});

test('createNotifier: Teams only by default, no macOS', () => {
  assert.deepEqual(createNotifier({ config: {}, secrets: { has: async () => false }, logger: null }).channels, ['teams']);
  const n = createNotifier({ config: { notifications: { channels: [] } }, secrets: {}, logger: null });
  n('a', 'b'); // no channels: no-op, no throw
});
