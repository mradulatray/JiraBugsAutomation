import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createApp } from '../webhook-listener/server.js';
import { mountDashboard } from '../webhook-listener/dashboard.js';
import { openJobStore } from '../queue/jobStore.js';
import { createReconciler } from '../jira-integration/reconciler.js';
import { nullLogger } from '../lib/logger.js';
import { buildFields, normalizeTicket, rankDuplicates, similarity, validateTicket } from '../ticket-creator/fields.js';
import { questionsSystemPrompt, systemPrompt, toDrafts, toQuestions } from '../ticket-creator/drafter.js';
import { extrasToJira, planFields, simplifyMeta } from '../ticket-creator/jiraFields.js';
import { ME, tempDir, testConfig } from './helpers.js';

const TC = JSON.parse(readFileSync(new URL('../config/default.json', import.meta.url), 'utf8')).ticketCreator;
const COMPS = { NGRES: ['NaukriGulf Apply', 'NaukriGulf Android App'], NGBUGS: ['iOS App', 'Apply'] };
// trimmed copies of real createmeta answers
const F = (fieldId, name, required, schema, allowedValues) => ({ fieldId, name, required, schema, allowedValues });
const META = {
  Bug: (project) => [
    F('summary', 'Summary', true, { type: 'string' }), F('description', 'Description', true, { type: 'string' }),
    F('components', 'Components', project === 'NGBUGS', { type: 'array', items: 'component' }),
    F('customfield_10306', 'Severity.', true, { type: 'option' }, [{ id: '1', value: 'Normal' }]),
    F('customfield_15941', 'Platform (List )', false, { type: 'array', items: 'option', custom: 'x:multiselect' }, [{ id: '1', value: 'IOS' }, { id: '2', value: 'Android App' }]),
    F('customfield_14000', 'Bug Category', false, { type: 'option-with-child', custom: 'x:cascadingselect' }, [{ id: '1', value: 'Functional', children: [{ id: '2', value: 'Logic' }] }, { id: '3', value: 'UI' }]),
    F('customfield_10007', 'Sprint', false, { type: 'array', items: 'json', custom: 'x:gh-sprint' }),
  ],
  Story: () => [
    F('summary', 'Summary', true, { type: 'string' }), F('description', 'Description', true, { type: 'string' }),
    F('customfield_10008', 'Epic Link', true, { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-epic-link' }),
    F('customfield_14100', 'Tracking Requirements', true, { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' }),
    F('customfield_10004', 'Story Points', false, { type: 'number', custom: 'x:float' }),
  ],
};

const good = (over = {}) => normalizeTicket({
  project: 'NGRES', summary: '[Android] - Apply button unresponsive on job details page', description: 'The Apply button does nothing.',
  steps: ['1. Open the app', 'Open a job', 'Tap Apply'], expected: 'The apply flow starts.', actual: 'Nothing happens.',
  priority: 'P3', severity: 'S3', assigneeId: ME, assigneeName: 'Me', components: ['NaukriGulf Apply'], ...over,
});

test('normalizeTicket strips step numbers, control chars and bad link keys', () => {
  const t = normalizeTicket({ steps: '1. Open\n\n2) Tap\u0007', links: ['NGRES-1', 'bad', 'ngres-2'], components: ['A', 'A'] });
  assert.deepEqual(t.steps, ['Open', 'Tap']);
  assert.deepEqual(t.links, ['NGRES-1', 'NGRES-2']);
  assert.deepEqual(t.components, ['A']);
});

test('validateTicket enforces bug-logger rules', () => {
  assert.deepEqual(validateTicket(good(), TC, COMPS.NGRES), []);
  assert.match(validateTicket(good({ summary: 'x'.repeat(101) }), TC, COMPS.NGRES).join(), /limit is 100/);
  assert.match(validateTicket(good({ priority: 'P9' }), TC, COMPS.NGRES).join(), /priority/);
  assert.match(validateTicket(good({ components: ['Made Up'] }), TC, COMPS.NGRES).join(), /don't exist/);
  assert.match(validateTicket(good({ project: 'NGBUGS', components: [] }), TC, COMPS.NGBUGS).join(), /needs at least one component/);
  assert.match(validateTicket(good({ project: 'NGRECC' }), TC, null).join(), /project must be one of/);
  assert.match(validateTicket(good({ steps: [] }), TC, COMPS.NGRES).join(), /step/);
});

test('buildFields maps severity, label, components and ADF sections', () => {
  const f = buildFields(good(), TC);
  assert.equal(f[TC.severity.field].value, 'Normal');
  assert.deepEqual(f.labels, ['Logged-by-Agent']);
  assert.deepEqual(f.components, [{ name: 'NaukriGulf Apply' }]);
  assert.equal(f.issuetype.id, '1');
  const heads = f.description.content.filter((n) => n.type === 'heading').map((n) => n.content[0].text);
  assert.deepEqual(heads, ['Description', 'Steps to Reproduce', 'Expected Result', 'Actual Result']);
  assert.equal(f.description.content.find((n) => n.type === 'orderedList').content.length, 3);
});

test('similarity ranks a near-identical bug above an unrelated one', () => {
  const t = good();
  const same = { key: 'NGRES-1', summary: '[iOS] - Apply button not responding on job details', description: 'Tapping apply does nothing' };
  const other = { key: 'NGRES-2', summary: '[Desktop] - Salary filter resets on refresh', description: 'Filter lost' };
  assert.ok(similarity(t, same) >= 70, `score ${similarity(t, same)}`);
  assert.ok(similarity(t, other) < 30);
  const ranked = rankDuplicates(t, [other, same]);
  assert.equal(ranked[0].key, 'NGRES-1');
  assert.equal(ranked[0].likely, true);
  assert.equal(ranked.length, 1);
});

const plans = () => ({
  'NGRES|Bug': planFields(simplifyMeta(META.Bug('NGRES')), TC, 'Bug'), 'NGBUGS|Bug': planFields(simplifyMeta(META.Bug('NGBUGS')), TC, 'Bug'),
  'NGRES|Story': planFields(simplifyMeta(META.Story()), TC, 'Story'), 'NGBUGS|Story': planFields(simplifyMeta(META.Story()), TC, 'Story'),
});

test('planFields: Jira rules -> extra fields, epic, required components', () => {
  const bug = plans()['NGBUGS|Bug'];
  assert.equal(bug.componentsRequired, true);
  assert.deepEqual(bug.extras.map((f) => f.name), ['Platform (List )', 'Bug Category']); // severity handled, sprint not wanted
  const story = plans()['NGRES|Story'];
  assert.equal(story.epic.id, 'customfield_10008');
  assert.equal(story.epic.required, true);
  assert.deepEqual(story.extras.map((f) => [f.name, f.kind, f.required]), [['Tracking Requirements', 'textarea', true], ['Story Points', 'number', false]]);
  const out = extrasToJira({ customfield_14100: 'NA', customfield_10004: 3 }, story, 'NGRES-5');
  assert.equal(out.customfield_14100.type, 'doc');
  assert.equal(out.customfield_10004, 3);
  assert.equal(out.customfield_10008, 'NGRES-5');
  const unsupportedRequired = planFields(simplifyMeta([F('customfield_9', 'Owner', true, { type: 'user' })]), TC, 'Story');
  assert.deepEqual(unsupportedRequired.blockers, ['Owner']);
});

test('story: validation needs user story, acceptance, epic and required Jira fields', () => {
  const pl = plans()['NGRES|Story'];
  const s = normalizeTicket({ issueType: 'Story', project: 'NGRES', summary: 'Save job search alerts', description: 'd', userStory: 'As a job seeker…', acceptance: '- Given\n- When', priority: 'P3' });
  assert.deepEqual(s.acceptance, ['Given', 'When']);
  const p1 = validateTicket(s, TC, COMPS.NGRES, pl).join();
  assert.match(p1, /epic/);
  assert.match(p1, /Tracking Requirements is required/);
  const ok = { ...s, epicKey: 'NGRES-5', extra: { customfield_14100: 'NA' } };
  assert.deepEqual(validateTicket(ok, TC, COMPS.NGRES, pl), []);
  const f = buildFields(ok, TC, pl);
  assert.equal(f.issuetype.id, '7');
  assert.equal(f.customfield_10306, undefined); // no severity on stories
  assert.equal(f.assignee, undefined); // unassigned allowed
  assert.deepEqual(f.description.content.filter((n) => n.type === 'heading').map((n) => n.content[0].text), ['User Story', 'Description', 'Acceptance Criteria']);
  assert.match(validateTicket({ ...ok, extra: { customfield_14100: 'NA' }, summary: 'x'.repeat(151) }, TC, COMPS.NGRES, pl).join(), /limit is 150/);
});

test('bug: option values are checked against Jira allowed values', () => {
  const pl = plans()['NGRES|Bug'];
  const bad = { ...good(), extra: { customfield_15941: ['Windows Phone'], customfield_14000: { value: 'Functional', child: 'Nope' } } };
  const p = validateTicket(bad, TC, COMPS.NGRES, pl).join();
  assert.match(p, /not allowed: Windows Phone/);
  assert.match(p, /"Nope" is not allowed under "Functional"/);
  const f = buildFields({ ...good(), extra: { customfield_15941: ['Android App'], customfield_14000: { value: 'Functional', child: 'Logic' } } }, TC, pl);
  assert.deepEqual(f.customfield_15941, [{ value: 'Android App' }]);
  assert.deepEqual(f.customfield_14000, { value: 'Functional', child: { value: 'Logic' } });
});

test('toDrafts keeps only real projects, assignees, components and allowed values', () => {
  const ctx = { components: COMPS, plans: plans(), epics: { NGRES: [{ key: 'NGRES-5', summary: 'Alerts' }] } };
  const out = { tickets: [
    { issueType: 'Bug', project: 'NGRECC', summary: '[iOS] - Crash', description: 'd', steps: ['a'], expected: 'e', actual: 'a', priority: 'P0', severity: 'S9', assignee: 'mohit vaish', components: ['Apply', 'Invented'], extra: { customfield_15941: ['IOS', 'Symbian'], customfield_14000: 'UI' } },
    { issueType: 'Story', project: 'NGRES', summary: 'Alerts', userStory: 'As a…', acceptance: ['x'], epicKey: 'NGRES-5', severity: 'S1', extra: { customfield_14100: 'NA', customfield_10004: '5' } },
  ] };
  const [d, st] = toDrafts(out, TC, ctx, { hints: { project: 'NGBUGS' } });
  assert.equal(d.project, 'NGBUGS');
  assert.equal(d.priority, 'P3');
  assert.equal(d.severity, 'S3');
  assert.equal(d.assigneeName, 'Mohit Vaish');
  assert.deepEqual(d.components, ['Apply']);
  assert.deepEqual(d.extra, { customfield_15941: ['IOS'], customfield_14000: { value: 'UI' } });
  assert.equal(st.issueType, 'Story');
  assert.equal(st.severity, '');
  assert.equal(st.epicSummary, 'Alerts');
  assert.deepEqual(st.extra, { customfield_14100: 'NA', customfield_10004: 5 });
  assert.match(systemPrompt(TC), /STORY FIELDS[\s\S]*epicKey/);
  assert.match(questionsSystemPrompt(TC), /acceptance criteria/);
});

test('toQuestions caps the list and keeps the chosen type', () => {
  const q = toQuestions({ issueType: 'Bug', questions: Array.from({ length: 9 }, (_, i) => ({ question: `Q${i}?`, options: ['a', 'b'] })) }, TC, 'Story');
  assert.equal(q.issueType, 'Story');
  assert.equal(q.questions.length, 6);
  assert.deepEqual(q.questions[0], { id: 'q1', question: 'Q0?', why: '', options: ['a', 'b'] });
});

// ---------------- HTTP ----------------
let server, base, store, jira, enqueued;
const ui = { 'content-type': 'application/json', 'x-ngauto-ui': '1' };
const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: ui, body: JSON.stringify(body) });

before(async () => {
  const dir = tempDir();
  store = openJobStore(path.join(dir, 'state.db'));
  const config = { ...testConfig(), jira: { ...testConfig().jira, baseUrl: 'https://x.atlassian.net', projects: ['NGBUGS', 'NGRES'] }, paths: { workspaces: path.join(dir, 'ws'), home: dir }, gitlab: { defaultTargetBranch: 'release' }, ticketCreator: TC, agent: {} };
  jira = {
    created: [], links: [], attachments: [],
    browseUrl: (k) => `https://x.atlassian.net/browse/${k}`,
    getComponents: async (p) => COMPS[p],
    getCreateMeta: async (p, id) => (id === '7' ? META.Story() : META.Bug(p)),
    getIssue: async (k) => ({ key: k, fields: { summary: 'Epic one', status: { name: 'Open' }, issuetype: { name: 'Epic' } } }),
    searchIssues: async () => [{ key: 'NGRES-7', fields: { summary: '[iOS] - Apply button not responding on job details', status: { name: 'Open' }, created: '2026-11-01T00:00:00Z', description: 'Tapping apply does nothing' } }],
    searchAssignableUsers: async (p, q) => [{ accountId: 'acc-12345', displayName: `User ${q}` }],
    createIssue: async (fields) => { jira.created.push(fields); return { id: '900', key: `${fields.project.key}-${100 + jira.created.length}` }; },
    linkIssues: async (a, b) => jira.links.push([a, b]),
    addAttachment: async (key, f) => { jira.attachments.push({ key, ...f }); return [{ id: '1', filename: f.filename, size: f.data.length }]; },
  };
  const drafter = {
    draft: async ({ text, answers, ctx }) => ({ costUsd: 0.01, drafts: [{ ...good(), keywords: 'apply button', note: answers.map((a) => a.answer).join(','), question: '', summary: `[Android] - ${text.slice(0, 40)}`, ctxKeys: Object.keys(ctx.plans) }] }),
    questions: async ({ type, ctx }) => ({ issueType: type || 'Bug', questions: [{ id: 'q1', question: 'Which platform?', why: '', options: ['Android', 'iOS'] }], costUsd: 0.01, epics: ctx.epics }),
  };
  const killSwitch = { isActive: () => false };
  const app = createApp({
    config, logger: nullLogger, secrets: { get: async () => 's' }, jobStore: store, killSwitch,
    extraRoutes: (a) => mountDashboard(a, { config, jobStore: store, jira, killSwitch, runner: { isBusy: () => false }, logger: nullLogger, ticketDeps: { drafter } }),
  });
  await new Promise((r) => (server = app.listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('meta lists the two projects and default assignees', async () => {
  const m = await (await fetch(`${base}/api/tickets/meta`)).json();
  assert.deepEqual(m.projects.map((p) => p.key), ['NGRES', 'NGBUGS']);
  assert.equal(m.assignees.length, 3);
  assert.equal(m.me, ME);
});

async function poll(id) {
  for (let i = 0; i < 50; i++) {
    const d = await (await fetch(`${base}/api/tickets/draft/${id}`)).json();
    if (d.status !== 'running') return d;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('timeout');
}

test('questions: background job, Story context includes epics', async () => {
  const r = await post('/api/tickets/questions', { text: 'save job search alerts', type: 'Story' });
  assert.equal(r.status, 202);
  const d = await poll((await r.json()).id);
  assert.equal(d.status, 'done');
  assert.equal(d.kind, 'questions');
  assert.equal(d.issueType, 'Story');
  assert.equal(d.questions[0].question, 'Which platform?');
  assert.ok(d.epics.NGRES);
});

test('draft runs in the background with answers and returns drafts with duplicates', async () => {
  const r = await post('/api/tickets/draft', { text: 'apply button does nothing on staging', hints: { platform: 'Android', project: 'EVIL' }, answers: [{ question: 'Platform?', answer: 'Android' }, { question: 'x', answer: '' }] });
  assert.equal(r.status, 202);
  const d = await poll((await r.json()).id);
  assert.equal(d.status, 'done');
  assert.equal(d.drafts.length, 1);
  assert.equal(d.drafts[0].note, 'Android');
  assert.deepEqual(d.drafts[0].ctxKeys.sort(), ['NGBUGS|Bug', 'NGBUGS|Story', 'NGRES|Bug', 'NGRES|Story']);
  assert.equal(d.drafts[0].duplicates[0].key, 'NGRES-7');
  assert.equal(d.drafts[0].autoFixEligible, true);
});

test('fields + epics endpoints', async () => {
  const f = await (await fetch(`${base}/api/tickets/fields?project=NGRES&type=Story`)).json();
  assert.equal(f.epic.required, true);
  assert.equal(f.extras[0].name, 'Tracking Requirements');
  assert.equal((await fetch(`${base}/api/tickets/fields?project=NGRES&type=Epic`)).status, 400);
  const e = await (await fetch(`${base}/api/tickets/epics?project=NGRES&q=ngres-5`)).json();
  assert.deepEqual(e.epics, [{ key: 'NGRES-5', summary: 'Epic one', status: 'Open' }]);
});

test('create a Story: epic + tracking requirements go to Jira, no auto-fix', async () => {
  const story = { issueType: 'Story', project: 'NGRES', summary: 'Save job search alerts', description: 'd', userStory: 'As a job seeker…', acceptance: ['Alert sent'], priority: 'P2', autoFix: true };
  const r1 = await post('/api/tickets', story);
  assert.equal(r1.status, 422);
  assert.match((await r1.json()).error, /epic/);
  const out = await (await post('/api/tickets', { ...story, epicKey: 'NGRES-5', extra: { customfield_14100: 'NA', customfield_99: 'ignored' } })).json();
  const fields = jira.created.at(-1);
  assert.equal(fields.issuetype.id, '7');
  assert.equal(fields.customfield_10008, 'NGRES-5');
  assert.equal(fields.customfield_14100.type, 'doc');
  assert.equal(fields.customfield_99, undefined);
  assert.equal(out.jobId, null);
  assert.equal(store.getCreatedTicket(out.key).issue_type, 'Story');
  assert.equal(store.getCreatedTicket(out.key).severity, null);
});

test('create: validation errors come back as 422 and nothing is created', async () => {
  const before = jira.created.length;
  const r = await post('/api/tickets', { ...good(), components: ['Nope'] });
  assert.equal(r.status, 422);
  assert.match((await r.json()).error, /don't exist/);
  assert.equal(jira.created.length, before);
});

test('create without auto-fix: recorded, linked, poller will skip it', async () => {
  const r = await post('/api/tickets', { ...good(), links: ['NGRES-7'], autoFix: false });
  assert.equal(r.status, 200);
  const out = await r.json();
  assert.match(out.key, /^NGRES-\d+$/);
  assert.equal(out.jobId, null);
  assert.deepEqual(jira.links.at(-1), [out.key, 'NGRES-7']);
  assert.match(out.loggedUrl, /labels%20%3D%20%22Logged-by-Agent%22/);
  assert.equal(store.getCreatedTicket(out.key).auto_fix, 0);

  // reconciler: created already assigned to me -> ignored because the creator chose no auto-fix
  const rec = createReconciler({
    config: testConfig({ jira: { ...testConfig().jira, projects: ['NGRES'] } }), jobStore: store, logger: nullLogger, killSwitch: { isActive: () => false },
    jira: { getChangelog: async () => [], getIssue: async () => ({ id: '1', key: out.key, fields: { project: { key: 'NGRES' }, issuetype: { name: 'Bug' }, assignee: { accountId: ME }, created: new Date().toISOString() } }) },
  });
  const v = await rec.checkIssue(out.key);
  assert.equal(v.reason, 'portal_ticket_without_autofix');
});

test('create with auto-fix queues a job with the poller-compatible dedupe key', async () => {
  const out = await (await post('/api/tickets', { ...good(), autoFix: true })).json();
  assert.ok(out.jobId);
  const job = store.getJob(out.jobId);
  assert.equal(job.dedupe_key, `${out.key}:created`);
  assert.equal(job.state, 'QUEUED');
  const hist = await (await fetch(`${base}/api/tickets`)).json();
  assert.equal(hist[0].key, out.key);
  assert.equal(hist[0].jobState, 'QUEUED');
});

test('auto-fix is ignored when assigned to someone else', async () => {
  const out = await (await post('/api/tickets', { ...good(), assigneeId: 'someone-else-1', autoFix: true })).json();
  assert.equal(out.jobId, null);
  assert.match(out.warnings.join(), /Auto-fix skipped/);
});

test('attachments: only for portal tickets, allowed types, needs UI header', async () => {
  const out = await (await post('/api/tickets', good())).json();
  const send = (key, name, headers = {}) => fetch(`${base}/api/tickets/${key}/attachments`, { method: 'POST', headers: { 'x-ngauto-ui': '1', 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(name), 'x-content-type': 'image/png', ...headers }, body: Buffer.from('png-bytes') });
  assert.equal((await send(out.key, 'shot 1.png')).status, 200);
  assert.equal(jira.attachments.at(-1).filename, 'shot 1.png');
  assert.equal(jira.attachments.at(-1).contentType, 'image/png');
  assert.equal(store.getCreatedTicket(out.key).attachments, 1);
  assert.equal((await send('NGRES-1', 'a.png')).status, 404);
  assert.equal((await send(out.key, 'evil.sh')).status, 400);
  assert.equal((await send(out.key, 'a.png', { 'x-ngauto-ui': '' })).status, 403);
});

test('user search and components', async () => {
  const u = await (await fetch(`${base}/api/tickets/users?project=NGRES&q=ay`)).json();
  assert.equal(u.users[0].displayName, 'User ay');
  const c = await (await fetch(`${base}/api/tickets/components?project=NGBUGS`)).json();
  assert.deepEqual(c.components, ['Apply', 'iOS App']);
  assert.equal((await fetch(`${base}/api/tickets/components?project=NGRECC`)).status, 400);
});
