import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createMrWatcher, openThreads, nextBetaTag, reviewMarkdown, BOT_MARK } from '../gitlab-integration/mrWatcher.js';
import { createPublisher, mrIid } from '../gitlab-integration/publisher.js';
import { createAgentRunner } from '../agent-runner/runner.js';
import { createWorkspace } from '../agent-runner/workspace.js';
import { run } from '../agent-runner/exec.js';
import { openJobStore } from '../queue/jobStore.js';
import { nullLogger } from '../lib/logger.js';
import { tempDir } from './helpers.js';

const MR_URL = 'https://gitlab.example.com/ng/ios/-/merge_requests/80';
const BRANCH = 'bugfix/NGBUGS-7-crash';

function toMrDraft(store, key = 'NGBUGS-7') {
  const job = store.enqueue({ issueKey: key, source: 'poll', dedupeKey: `${key}:created` }).job;
  for (const s of ['FETCHING', 'ANALYZING', 'IMPLEMENTING', 'VALIDATING', 'VALIDATED', 'PUSHING']) store.transition(job.id, s, s === 'ANALYZING' ? { patch: { branch: BRANCH, target_branch: 'release' } } : {});
  return store.transition(job.id, 'MR_DRAFT', { patch: { mr_url: MR_URL } });
}

const thread = (id, { resolved = false, body = 'Please rename foo', author = 'alice', file = 'App/A.swift', line = 12 } = {}) => ({
  id: `d${id}`,
  notes: [{ id, body, author: { username: author }, system: false, resolvable: true, resolved, position: { new_path: file, new_line: line }, created_at: '2026-11-29T10:00:00Z' }],
});

function setup({ mr = { state: 'opened' }, discussions = [], tags = [], postMerge = {}, review = {}, jiraFail = 0 } = {}) {
  const home = tempDir();
  const config = {
    paths: { home, workspaces: path.join(home, 'ws') },
    repo: { path: '/repo' },
    gitlab: { defaultTargetBranch: 'release' },
    postMerge: { jiraComment: true, jiraTransition: 'Resolved', jiraTransitionVia: ['Start [In Dev]'], jiraResolution: 'Fixed', cleanup: true, ...postMerge },
    review,
  };
  const store = openJobStore(':memory:');
  const calls = { comments: [], transitions: [], tags: [], cleanups: [], notes: [] };
  const state = { mr: { iid: 80, web_url: MR_URL, title: 'Draft: NGBUGS-7: Guard nil profile', target_branch: 'release', ...mr }, discussions, tags, jiraFail };
  const gitlab = {
    getMr: async () => state.mr,
    mrDiscussions: async () => state.discussions,
    listTags: async () => state.tags.map((name) => ({ name })),
    createTag: async (t) => {
      if (state.tags.includes(t.name)) throw new Error('GitLab API 400 (Tag v already exists)');
      calls.tags.push(t);
      state.tags.push(t.name);
    },
  };
  const jira = {
    addComment: async (key, text) => {
      if (state.jiraFail-- > 0) throw new Error('Jira API 503');
      calls.comments.push({ key, text });
    },
    transitionTo: async (key, to, opts) => (calls.transitions.push({ key, to, ...opts }), { done: true, from: 'Open', to, path: ['Start [In Dev]', to] }),
  };
  const workspace = { cleanup: async (a) => (calls.cleanups.push(a), { removedWorktree: true, deletedBranch: true }) };
  const watcher = createMrWatcher({ config, gitlab, jira, jobStore: store, workspace, logger: nullLogger, notify: (t) => calls.notes.push(t), setTimer: () => null, clearTimer: () => {} });
  return { store, watcher, calls, state, config, jira };
}

test('pure helpers: mrIid, openThreads, nextBetaTag, reviewMarkdown', () => {
  assert.equal(mrIid('http://gitlab.infoedge.com/naukrigulf/iosapp/-/merge_requests/80'), 80);
  assert.equal(mrIid('http://x/-/merge_requests/80/diffs'), 80);
  assert.equal(mrIid(null), null);

  const t = openThreads([
    thread(1),
    thread(2, { resolved: true }),
    { id: 'sys', notes: [{ id: 3, system: true, body: 'added 1 commit', resolvable: false }] },
    { id: 'plain', notes: [{ id: 4, system: false, body: 'LGTM', resolvable: false }] },
    { id: 'bot', notes: [{ id: 5, system: false, body: `${BOT_MARK}: pushed`, resolvable: true, resolved: false }] },
  ]);
  assert.deepEqual(t.map((x) => x.id), ['d1']);
  assert.equal(t[0].file, 'App/A.swift');
  assert.equal(t[0].maxNoteId, 1);

  assert.equal(nextBetaTag(['v20.6.1-beta1', 'v20.5.5-rc1', 'v20.4.7-rc1', 'junk']), 'v20.6.2-beta1');
  assert.equal(nextBetaTag(['v20.6.1-beta1', 'v20.6.4-rc1']), 'v20.6.5-beta1'); // never reuse a build number of any tag type
  assert.equal(nextBetaTag(['v20.6.1-beta1', 'v921.1.1-beta1', 'v20.5.5-rc1']), 'v20.6.2-beta1'); // newest tag's version, not the highest
  assert.equal(nextBetaTag(['v20.6.1-beta1'], '21.0'), 'v21.0.1-beta1');
  assert.throws(() => nextBetaTag([]), /No vX\.Y\.N/);
  assert.throws(() => nextBetaTag(['v20.6.1-beta1'], '21'), /Bad marketing version/);

  const md = reviewMarkdown(t, 'Keep the old API');
  assert.match(md, /App\/A\.swift line 12/);
  assert.match(md, /@alice: Please rename foo/);
  assert.match(md, /Extra instructions[\s\S]*Keep the old API/);
});

test('jobStore: old database gets the new columns; update() patches without a state change', () => {
  const file = path.join(tempDir(), 'old.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, issue_key TEXT NOT NULL, issue_id TEXT, state TEXT NOT NULL, source TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE, attempts INTEGER NOT NULL DEFAULT 0, branch TEXT, target_branch TEXT, mr_url TEXT, agent_pid INTEGER, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  db.close();
  const store = openJobStore(file);
  const job = store.enqueue({ issueKey: 'NGBUGS-1', source: 'poll', dedupeKey: 'k' }).job;
  const j = store.update(job.id, { review_note_id: 7, post_merge: '{}' }, { note: 'hello' });
  assert.equal(j.state, 'QUEUED');
  assert.equal(j.review_note_id, 7);
  assert.equal(store.jobEvents(job.id).at(-1).note, 'hello');
  assert.throws(() => store.update(job.id, { state: 'MERGED' }), /not patchable/);
  store.close();
});

test('watcher: review threads → CHANGES_REQUESTED → resolved → MR_DRAFT', async () => {
  const h = setup({ discussions: [thread(11)] });
  const job = toMrDraft(h.store);
  await h.watcher.tick();
  let j = h.store.getJob(job.id);
  assert.equal(j.state, 'CHANGES_REQUESTED');
  assert.equal(j.review_note_id, 11);
  assert.match(readFileSync(path.join(h.config.paths.workspaces, 'NGBUGS-7', 'review-comments.md'), 'utf8'), /Please rename foo/);
  assert.equal(h.watcher.readReview('NGBUGS-7').threads.length, 1);

  await h.watcher.tick(); // same threads again: no change
  assert.equal(h.store.getJob(job.id).state, 'CHANGES_REQUESTED');

  h.state.discussions = [thread(11, { resolved: true })];
  await h.watcher.tick();
  j = h.store.getJob(job.id);
  assert.equal(j.state, 'MR_DRAFT');

  // An old unresolved thread that was already seen does not flip it back.
  h.state.discussions = [thread(11)];
  await h.watcher.tick();
  assert.equal(h.store.getJob(job.id).state, 'MR_DRAFT');
  // A new comment does.
  h.state.discussions = [thread(11), thread(12, { body: 'Also add a test' })];
  await h.watcher.tick();
  assert.equal(h.store.getJob(job.id).state, 'CHANGES_REQUESTED');
});

test('watcher: review.autoFix re-queues the job in review mode', async () => {
  const h = setup({ discussions: [thread(11)], review: { autoFix: true } });
  const job = toMrDraft(h.store);
  await h.watcher.tick();
  const j = h.store.getJob(job.id);
  assert.equal(j.state, 'QUEUED');
  assert.equal(h.store.jobEvents(job.id).at(-1).note, 'review');
});

test('watcher: merged → Jira comment, Jira status, cleanup (no beta unless auto)', async () => {
  const h = setup({ mr: { state: 'merged', merge_commit_sha: 'abcdef1234567', merged_by: { username: 'bob' }, target_branch: 'bug_release' } });
  const job = toMrDraft(h.store);
  await h.watcher.tick();
  const j = h.store.getJob(job.id);
  assert.equal(j.state, 'MERGED');
  assert.equal(h.calls.comments.length, 1);
  assert.match(h.calls.comments[0].text, /^Merged into bug_release: /); // the MR's real target, not the config
  assert.match(h.calls.comments[0].text, /merge_requests\/80/);
  assert.match(h.calls.comments[0].text, /Change: Guard nil profile/);
  assert.doesNotMatch(h.calls.comments[0].text, /merge commit|Branch:/); // kept minimal
  const { answers, ...tr } = h.calls.transitions[0];
  assert.equal(h.calls.transitions.length, 1);
  assert.deepEqual(tr, { key: 'NGBUGS-7', to: 'Resolved', via: ['Start [In Dev]'], resolution: 'Fixed', fill: {}, visited: [], answered: [] });
  assert.equal(answers.length, 5); // security checklist + Dev Date / Dev End Date (+ configured defaults, none here)
  assert.equal(h.calls.cleanups.length, 1);
  assert.equal(h.calls.cleanups[0].branch, BRANCH);
  assert.equal(h.calls.tags.length, 0);
  const pm = h.watcher.readPostMerge(j);
  assert.deepEqual(Object.keys(pm.steps).sort(), ['cleanup', 'comment', 'transition']);
  assert.ok(Object.values(pm.steps).every((s) => s.ok));

  await h.watcher.tick(); // nothing runs twice
  assert.equal(h.calls.comments.length, 1);

  // Manual beta build: next free number, on the merge commit, and a follow-up Jira comment.
  h.state.tags = ['v20.6.1-beta1', 'v20.5.5-rc1'];
  const tag = await h.watcher.betaBuild(h.store.getJob(job.id));
  assert.equal(tag, 'v20.6.2-beta1');
  assert.equal(h.calls.tags[0].ref, 'abcdef1234567');
  assert.match(h.calls.comments[1].text, /Debug build started: tag v20\.6\.2-beta1/);
  await assert.rejects(h.watcher.betaBuild(h.store.getJob(job.id)), /Already started/);
});

test('watcher: beta.auto tags before the Jira comment; a failing step is retried, then gives up', async () => {
  const h = setup({ mr: { state: 'merged', merge_commit_sha: 'abc' }, tags: ['v20.6.1-beta1', 'v20.6.2-beta1'], postMerge: { betaBuild: { auto: true }, jiraTransition: '' }, jiraFail: 1 });
  const job = toMrDraft(h.store);
  await h.watcher.tick();
  let pm = h.watcher.readPostMerge(h.store.getJob(job.id));
  assert.equal(pm.betaTag, 'v20.6.3-beta1');
  assert.equal(pm.steps.comment.ok, false);
  assert.equal(pm.steps.comment.tries, 1);
  assert.equal(pm.steps.transition, undefined); // disabled

  await h.watcher.tick(); // retried on the next tick
  pm = h.watcher.readPostMerge(h.store.getJob(job.id));
  assert.equal(pm.steps.comment.ok, true);
  assert.match(h.calls.comments[0].text, /Debug build: v20\.6\.3-beta1/);
  assert.equal(h.calls.tags.length, 1);

  const h2 = setup({ mr: { state: 'merged', merge_commit_sha: 'abc' }, postMerge: { cleanup: false, jiraTransition: '' }, jiraFail: 99 });
  const job2 = toMrDraft(h2.store);
  for (let i = 0; i < 7; i++) await h2.watcher.tick();
  pm = h2.watcher.readPostMerge(h2.store.getJob(job2.id));
  assert.equal(pm.steps.comment.tries, 5);
  assert.ok(h2.calls.notes.includes('NGBUGS-7: comment failed'));
  h2.state.jiraFail = 0;
  await h2.watcher.retryPostMerge(h2.store.getJob(job2.id));
  assert.equal(h2.watcher.readPostMerge(h2.store.getJob(job2.id)).steps.comment.ok, true);
});

test('watcher: MR closed → MR_CLOSED + cleanup; cleanup skipped while a newer job uses the workspace', async () => {
  const h = setup({ mr: { state: 'closed' } });
  const job = toMrDraft(h.store);
  await h.watcher.tick();
  assert.equal(h.store.getJob(job.id).state, 'MR_CLOSED');
  assert.equal(h.calls.cleanups.length, 1);

  // Bug re-assigned → new job for the same issue; cleaning the old one must not touch the shared workspace.
  h.store.enqueue({ issueKey: 'NGBUGS-7', source: 'poll', dedupeKey: 'NGBUGS-7:assign:2' });
  const msg = await h.watcher.cleanup(h.store.getJob(job.id));
  assert.match(msg, /skipped: job #\d+ still uses/);
  assert.equal(h.calls.cleanups.length, 1);
  await assert.rejects(h.watcher.cleanup(h.store.getJob(job.id + 1)), /Cannot clean up a job in state QUEUED/);
});

test('runner review mode: Claude fixes review comments on the same branch → MR updated + note', async () => {
  const h = setup({ discussions: [thread(11)] });
  const store = h.store;
  const job = toMrDraft(store);
  const wsDir = path.join(h.config.paths.workspaces, 'NGBUGS-7');
  mkdirSync(path.join(wsDir, 'repo'), { recursive: true });
  writeFileSync(path.join(wsDir, 'agent-1.json'), '{}'); // earlier run must not be overwritten
  await h.watcher.tick();
  await h.watcher.queueReviewFix(store.getJob(job.id), 'Keep it small');

  const verdict = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's2', result: '```json\n{"status":"fixed","summary":"Rename foo to bar","details":"as asked"}\n```' });
  const calls = { claude: [], published: [], notes: [], commits: [] };
  const fakeRun = async (cmd, args, opts) => {
    if (cmd === '/bin/claude') {
      calls.claude.push({ input: opts.input, logFile: opts.logFile });
      return { code: 0, stdout: verdict, stderr: '', timedOut: false, aborted: false };
    }
    return { code: 0, stdout: '** BUILD SUCCEEDED **', stderr: '', timedOut: false, aborted: false };
  };
  const config = {
    ...h.config,
    repo: { path: '/repo', appSubdir: 'App' },
    jira: { ticket: { maxComments: 5 } },
    agent: { claudePath: '/bin/claude', timeoutMin: 1, maxBudgetUsd: 1, maxFixAttempts: 1, pollSec: 15 },
    validate: { enabled: true, timeoutMin: 1, command: ['xcodebuild', 'build'] },
  };
  const workspace = {
    changedFiles: async () => ['App/A.swift'],
    checkAllowed: createWorkspace({ run: fakeRun }).checkAllowed,
    commitAll: async (_wt, msg) => (calls.commits.push(msg), 'b'.repeat(40)),
    diffStat: async () => ' App/A.swift | 2 +-',
    hasCommits: async () => true,
  };
  const jira = {
    getIssue: async (key) => ({ key, fields: { summary: 'Crash', description: null, issuetype: { name: 'Bug' }, project: { key: 'NGBUGS' } } }),
    getComments: async () => [],
    browseUrl: (k) => `https://x/browse/${k}`,
  };
  const publisher = {
    publish: async (a) => (calls.published.push(a.branch), { mrUrl: MR_URL, created: false }),
    note: async (_job, body) => calls.notes.push(body),
  };
  const runner = createAgentRunner({ config, jobStore: store, jira, logger: nullLogger, killSwitch: { isActive: () => false }, run: fakeRun, workspace, publisher, setTimer: () => null, clearTimer: () => {} });
  runner.start();
  await runner.tick();

  const j = store.getJob(job.id);
  assert.equal(j.state, 'MR_DRAFT');
  assert.match(calls.claude[0].input, /Please rename foo/);
  assert.match(calls.claude[0].input, /Keep it small/);
  assert.match(calls.claude[0].input, /App\/A\.swift \| 2/);
  assert.equal(path.basename(calls.claude[0].logFile), 'agent-2.json');
  assert.match(calls.commits[0], /^NGBUGS-7: address review comments/);
  assert.deepEqual(calls.published, [BRANCH]);
  assert.match(calls.notes[0], /pushed an update for the review comments[\s\S]*Rename foo to bar/);
});

test('runner review mode: no code change → back to CHANGES_REQUESTED with Claude\'s reply on the MR', async () => {
  const h = setup({ discussions: [thread(11, { body: 'Why this approach?' })] });
  const job = toMrDraft(h.store);
  mkdirSync(path.join(h.config.paths.workspaces, 'NGBUGS-7', 'repo'), { recursive: true });
  await h.watcher.tick();
  await h.watcher.queueReviewFix(h.store.getJob(job.id));
  const verdict = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '```json\n{"status":"fixed","summary":"Answered question","details":"Because X"}\n```' });
  const notes = [];
  const runner = createAgentRunner({
    config: { ...h.config, repo: { path: '/repo', appSubdir: 'App' }, jira: { ticket: { maxComments: 5 } }, agent: { claudePath: '/bin/claude', timeoutMin: 1, maxFixAttempts: 1, pollSec: 15 }, validate: { enabled: true, timeoutMin: 1, command: ['x'] } },
    jobStore: h.store,
    jira: { getIssue: async (key) => ({ key, fields: { summary: 'C' } }), getComments: async () => [], browseUrl: (k) => k },
    logger: nullLogger,
    killSwitch: { isActive: () => false },
    run: async () => ({ code: 0, stdout: verdict, stderr: '', timedOut: false, aborted: false }),
    workspace: { changedFiles: async () => [], checkAllowed: () => ({ ok: true, bad: [] }), diffStat: async () => '', hasCommits: async () => true },
    publisher: { publish: async () => assert.fail('must not publish'), note: async (_j, b) => notes.push(b) },
    setTimer: () => null,
    clearTimer: () => {},
  });
  runner.start();
  await runner.tick();
  const j = h.store.getJob(job.id);
  assert.equal(j.state, 'CHANGES_REQUESTED');
  assert.match(j.error, /no code change[\s\S]*Because X/i);
  assert.match(notes[0], /no code change for the review comments/);
});

test('publisher: updating an MR that was marked ready keeps it non-draft', async () => {
  const updates = [];
  const gitlab = {
    findOpenMr: async () => ({ iid: 80, web_url: MR_URL, draft: false }),
    updateMr: async (iid, patch) => (updates.push(patch), { web_url: MR_URL }),
  };
  const workspace = { push: async () => null, commitMessages: async () => ['NGBUGS-7: Guard nil profile\n\nbody'], diffStat: async () => '' };
  const p = createPublisher({ config: { gitlab: { defaultTargetBranch: 'release', protectedBranches: [], baseUrl: 'https://g', projectPath: 'a/b' } }, gitlab, workspace, jira: { browseUrl: (k) => k }, logger: nullLogger });
  await p.publish({ job: { issue_key: 'NGBUGS-7', target_branch: 'release' }, worktree: '/w', branch: BRANCH });
  assert.equal(updates[0].title, 'NGBUGS-7: Guard nil profile');
});

test('workspace.cleanup: removes the worktree and the local bugfix branch only', async () => {
  const dir = tempDir();
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const repo = path.join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'release');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(path.join(repo, 'a.txt'), 'a');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const wsDir = path.join(dir, 'ws', 'NGBUGS-7');
  mkdirSync(wsDir, { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, path.join(wsDir, 'repo'));
  writeFileSync(path.join(wsDir, 'build-1.log'), 'x'.repeat(300_000));
  writeFileSync(path.join(wsDir, 'TICKET.md'), 'ticket');

  const ws = createWorkspace({ run });
  const r = await ws.cleanup({ repoPath: repo, workspaceDir: wsDir, branch: BRANCH });
  assert.deepEqual(r, { removedWorktree: true, deletedBranch: true });
  assert.equal(existsSync(path.join(wsDir, 'repo')), false);
  assert.equal(git(repo, 'branch', '--list', BRANCH).trim(), '');
  assert.ok(git(repo, 'branch', '--list', 'release').includes('release'));
  assert.equal(readFileSync(path.join(wsDir, 'build-1.log')).length, 200_000);
  assert.equal(readFileSync(path.join(wsDir, 'TICKET.md'), 'utf8'), 'ticket');

  // Never deletes a non-bugfix branch, even if asked.
  const again = await ws.cleanup({ repoPath: repo, workspaceDir: wsDir, branch: 'release' });
  assert.deepEqual(again, { removedWorktree: false, deletedBranch: false });
});

test('jira.transitionTo: Open → Resolve lacks "Fixed", so it goes via Start [In Dev] and sets Resolution=Fixed', async () => {
  const { createJiraClient } = await import('../jira-integration/jiraClient.js');
  let status = 'Open';
  const posts = [];
  const res = (obj, code = 200) => new Response(obj === null ? null : JSON.stringify(obj), { status: code });
  const resolve = (values) => ({ id: '221', name: 'Resolve', to: { name: 'Resolved' }, fields: { resolution: { required: true, allowedValues: values } } });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/transitions') && init.method === 'GET') {
      const t = status === 'Open'
        ? [{ id: '11', name: 'Start [In Dev]', to: { name: 'Start [In Dev]' } }, resolve([{ id: '3', name: "Won't Fix" }])]
        : [resolve([{ id: '1', name: 'Fixed' }, { id: '3', name: "Won't Fix" }])];
      return res({ transitions: t });
    }
    if (u.pathname.endsWith('/transitions')) {
      const b = JSON.parse(init.body);
      posts.push(b);
      status = b.transition.id === '11' ? 'Start [In Dev]' : 'Resolved';
      return res(null, 204);
    }
    return res({ fields: { status: { name: status } } });
  };
  const jira = createJiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a@b', getToken: async () => 't', fetchImpl });
  const r = await jira.transitionTo('NGBUGS-1', 'Resolved', { via: ['Start [In Dev]'], resolution: 'Fixed' });
  assert.deepEqual(r, { done: true, from: 'Open', to: 'Resolved', path: ['Start [In Dev]', 'Resolved'], answered: [] });
  assert.deepEqual(posts, [{ transition: { id: '11' } }, { transition: { id: '221' }, fields: { resolution: { id: '1' } } }]);
  assert.equal((await jira.transitionTo('NGBUGS-1', 'Resolved')).done, false); // already there

  status = 'Start [In Dev]';
  assert.equal((await jira.transitionTo('NGBUGS-1', 'Resolved', { resolution: 'Wontfix-only' })).to, 'Resolved'); // falls back to Fixed
  assert.deepEqual(posts.at(-1).fields, { resolution: { id: '1' } });
  status = 'Open'; // only "Won't Fix" offered here, and the side route is avoided
  await assert.rejects(jira.transitionTo('NGBUGS-1', 'Resolved', { avoid: ['Start [In Dev]'] }), /needs a Resolution; "\(none set\)" is not offered \(Won't Fix\)/);
});

test('jira.transitionTo: finds its own way through a Story workflow (no via), skipping side exits and dead fields', async () => {
  const { createJiraClient } = await import('../jira-integration/jiraClient.js');
  const cat = (key) => ({ statusCategory: { key } });
  const T = (id, name, c, fields) => ({ id, name, to: { name, ...cat(c) }, ...(fields ? { fields } : {}) });
  // real NGRES Story shape: Open -> {Blocked, On hold, Ready for Grooming} -> Groomed -> Start [In Dev] -> Resolved
  const graph = {
    Open: [T('1', 'Blocked', 'indeterminate'), T('2', 'On hold', 'indeterminate'), T('3', 'Ready for Grooming', 'new')],
    'Ready for Grooming': [T('2', 'On hold', 'indeterminate'), T('4', 'Groomed', 'new'), T('9', 'Closed', 'done'), T('3x', 'Open', 'new')],
    Groomed: [T('8', 'Story points', 'indeterminate', { customfield_1: { required: true } }), T('5', 'Start [In Dev]', 'indeterminate')],
    'Start [In Dev]': [T('6', 'Resolved', 'done', { resolution: { required: true, allowedValues: [{ id: '1', name: 'Fixed' }] }, customfield_14434: { required: true } })],
  };
  let status = 'Open';
  const posts = [];
  const res = (obj, code = 200) => new Response(obj === null ? null : JSON.stringify(obj), { status: code });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/transitions') && init.method === 'GET') return res({ transitions: graph[status] ?? [] });
    if (u.pathname.endsWith('/transitions')) {
      const b = JSON.parse(init.body);
      posts.push(b);
      status = graph[status].find((t) => t.id === b.transition.id).to.name;
      return res(null, 204);
    }
    return res({ fields: { status: { name: status } } });
  };
  const jira = createJiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a@b', getToken: async () => 't', fetchImpl });
  const wc = { value: 'Product', child: { value: 'Tech' } };
  const r = await jira.transitionTo('NGRES-1', 'Resolved', { via: ['Start [In Dev]'], resolution: 'Fixed', fill: { customfield_14434: wc } });
  assert.deepEqual(r.path, ['Ready for Grooming', 'Groomed', 'Start [In Dev]', 'Resolved']);
  assert.deepEqual(posts.at(-1), { transition: { id: '6' }, fields: { resolution: { id: '1' }, customfield_14434: wc } });

  // a refused step + retry with the same visited list never walks back (Groomed -> Ready for Grooming)
  status = 'Open';
  const seen = [];
  const refuse = graph.Groomed;
  graph.Groomed = [T('5', 'Start [In Dev]', 'indeterminate'), T('3', 'Ready for Grooming', 'new')];
  const realFetch = fetchImpl;
  const jira2 = createJiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a@b', getToken: async () => 't', fetchImpl: async (url, init) => {
    if (init.method === 'POST' && JSON.parse(init.body).transition.id === '5') return new Response(JSON.stringify({ errorMessages: ['Action 241 is invalid'] }), { status: 400 });
    return realFetch(url, init);
  } });
  await assert.rejects(jira2.transitionTo('NGRES-1', 'Resolved', { visited: seen }), /"Start \[In Dev\]" refused by Jira/);
  assert.equal(status, 'Groomed');
  await assert.rejects(jira2.transitionTo('NGRES-1', 'Resolved', { visited: seen }), /refused/);
  assert.equal(status, 'Groomed'); // did not go back to Ready for Grooming
  assert.deepEqual(seen, ['Open', 'Ready for Grooming', 'Groomed']);
  graph.Groomed = refuse;

  // dead end: explains how far it got
  status = 'Open';
  delete graph.Groomed;
  await assert.rejects(jira.transitionTo('NGRES-1', 'Resolved'), /got as far as Open → Ready for Grooming → Groomed\): no forward transition/);
});

test('publisher: a job keeps its own target branch when gitlab.defaultTargetBranch changes', async () => {
  const created = [];
  const used = [];
  const gitlab = { findOpenMr: async () => null, createMr: async (mr) => (created.push(mr), { web_url: MR_URL }) };
  const workspace = {
    push: async () => null,
    commitMessages: async (_w, base) => (used.push(base), ['NGBUGS-7: Fix']),
    diffStat: async (_w, base) => (used.push(base), ''),
  };
  const p = createPublisher({ config: { gitlab: { defaultTargetBranch: 'bug_release', protectedBranches: [], baseUrl: 'https://g', projectPath: 'a/b' } }, gitlab, workspace, jira: { browseUrl: (k) => k }, logger: nullLogger });
  await p.publish({ job: { issue_key: 'NGBUGS-7', target_branch: 'release' }, worktree: '/w', branch: BRANCH }); // old job
  await p.publish({ job: { issue_key: 'NGBUGS-8', target_branch: 'bug_release' }, worktree: '/w', branch: 'bugfix/NGBUGS-8-x' }); // new job
  assert.deepEqual(created.map((m) => m.target_branch), ['release', 'bug_release']);
  assert.deepEqual(used, ['release', 'release', 'bug_release', 'bug_release']);
});

test('impact area: parsed from Claude, in the MR description, the Draft-MR Jira comment and the merge comment', async () => {
  const { parseClaudeOutput, formatImpact, readFixResult } = await import('../agent-runner/claudeAgent.js');
  const impact = { areas: ['Jobs tab job list', 'Recommended jobs'], retest: ['Testing button opens voice-to-text'], risk: 'Low' };
  const out = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', result: '```json\n' + JSON.stringify({ status: 'fixed', summary: 'Re-enable testing button', details: 'Uncommented it', impact }) + '\n```' });
  assert.deepEqual(parseClaudeOutput(out).impact, { areas: ['Jobs tab job list', 'Recommended jobs'], retest: ['Testing button opens voice-to-text'], risk: 'low' });
  const emptyImpact = JSON.stringify({ subtype: 'success', result: '```json\n' + JSON.stringify({ status: 'fixed', summary: 's', impact: {} }) + '\n```' });
  assert.equal(parseClaudeOutput(emptyImpact).impact, null);
  assert.deepEqual(formatImpact(null), []);

  // Runner: fix → build → MR created → Jira comment with the impact; MR description has it too.
  const home = tempDir();
  const wsDir = path.join(home, 'ws', 'NGBUGS-7');
  const config = {
    paths: { home, workspaces: path.join(home, 'ws') },
    repo: { path: '/repo', appSubdir: 'App' },
    gitlab: { defaultTargetBranch: 'bug_release', protectedBranches: [], baseUrl: 'https://g', projectPath: 'a/b' },
    jira: { ticket: { maxComments: 5 } },
    agent: { claudePath: '/bin/claude', timeoutMin: 1, maxBudgetUsd: 1, maxFixAttempts: 1, pollSec: 15 },
    validate: { enabled: true, timeoutMin: 1, command: ['xcodebuild', 'build'] },
  };
  const store = openJobStore(':memory:');
  const job = store.enqueue({ issueKey: 'NGBUGS-7', source: 'poll', dedupeKey: 'k' }).job;
  const comments = [];
  const created = [];
  const jira = {
    getIssue: async (key) => ({ key, fields: { summary: 'Testing button missing', description: null } }),
    getComments: async () => [],
    browseUrl: (k) => `https://x/browse/${k}`,
    addComment: async (key, text) => comments.push({ key, text }),
  };
  const workspace = {
    prepare: async () => (mkdirSync(path.join(wsDir, 'repo'), { recursive: true }), { worktree: path.join(wsDir, 'repo'), branch: BRANCH }),
    changedFiles: async () => ['App/A.swift'],
    checkAllowed: () => ({ ok: true, bad: [] }),
    commitAll: async () => 'c'.repeat(40),
    diffStat: async () => ' App/A.swift | 30 +-',
    hasCommits: async () => true,
    push: async () => null,
    commitMessages: async () => ['NGBUGS-7: Re-enable testing button\n\nUncommented it'],
  };
  const gitlab = { findOpenMr: async () => null, createMr: async (mr) => (created.push(mr), { web_url: MR_URL }) };
  const publisher = createPublisher({ config, gitlab, workspace, jira, logger: nullLogger });
  const runner = createAgentRunner({
    config, jobStore: store, jira, logger: nullLogger, killSwitch: { isActive: () => false }, workspace, publisher,
    run: async (cmd) => ({ code: 0, stdout: cmd === '/bin/claude' ? out : '** BUILD SUCCEEDED **', stderr: '', timedOut: false, aborted: false }),
    setTimer: () => null, clearTimer: () => {},
  });
  runner.start();
  await runner.tick();
  assert.equal(store.getJob(job.id).state, 'MR_DRAFT');
  assert.equal(readFixResult(wsDir).impact.risk, 'low');
  assert.match(created[0].description, /### Impact area\n- \*\*Affected screens\/flows:\*\* Jobs tab job list; Recommended jobs/);
  assert.equal(comments.length, 1);
  assert.match(comments[0].text, /^Draft MR ready for review: https:\/\/gitlab\.example\.com/);
  assert.match(comments[0].text, /\nChange: Re-enable testing button/);
  assert.match(comments[0].text, /Risk: LOW\n\nImpact area:\n- Jobs tab job list\n- Recommended jobs\n\nPlease retest:\n1\. Testing button opens voice-to-text/);
  assert.doesNotMatch(comments[0].text, /Branch:/);
  assert.equal(store.jobEvents(job.id).at(-1).note, 'Jira comment posted (Draft MR + impact area)');

  // A failing Jira comment never fails the job.
  const store2 = openJobStore(':memory:');
  store2.enqueue({ issueKey: 'NGBUGS-7', source: 'poll', dedupeKey: 'k' });
  const r2 = createAgentRunner({
    config, jobStore: store2, jira: { ...jira, addComment: async () => { throw new Error('Jira API 503'); } }, logger: nullLogger, killSwitch: { isActive: () => false }, workspace, publisher,
    run: async (cmd) => ({ code: 0, stdout: cmd === '/bin/claude' ? out : '** BUILD SUCCEEDED **', stderr: '', timedOut: false, aborted: false }), setTimer: () => null, clearTimer: () => {},
  });
  r2.start();
  await r2.tick();
  assert.equal(store2.listJobs(1)[0].state, 'MR_DRAFT');

  // Merge comment (watcher) reads the same result.json.
  const h = setup({ mr: { state: 'merged', merge_commit_sha: 'abc', target_branch: 'bug_release' } });
  h.config.paths.workspaces = config.paths.workspaces; // same workspace as above
  const w = createMrWatcher({ config: h.config, gitlab: { getMr: async () => h.state.mr, mrDiscussions: async () => [] }, jira: { addComment: async (k, t) => h.calls.comments.push(t), transitionTo: async () => ({ done: false, to: 'Resolved', path: [] }) }, jobStore: h.store, workspace: { cleanup: async () => ({}) }, logger: nullLogger });
  toMrDraft(h.store);
  await w.tick();
  assert.match(h.calls.comments[0], /Impact area:\n- Jobs tab job list\n- Recommended jobs\n\nPlease retest:\n1\. /);
});

test('Work Category: filled with the default only when empty, before the status move', async () => {
  const { createJiraClient } = await import('../jira-integration/jiraClient.js');
  let field = null;
  const puts = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'PUT') {
      puts.push({ url: String(url), body: JSON.parse(init.body) });
      field = JSON.parse(init.body).fields.customfield_14434;
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ fields: { customfield_14434: field } }), { status: 200 });
  };
  const jira = createJiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a@b', getToken: async () => 't', fetchImpl });
  assert.deepEqual(await jira.setOptionIfEmpty('NGBUGS-1', 'customfield_14434', { value: 'Product', child: 'Tech' }), { set: true, current: 'Product / Tech' });
  assert.deepEqual(puts[0].body, { fields: { customfield_14434: { value: 'Product', child: { value: 'Tech' } } } });
  assert.match(puts[0].url, /notifyUsers=false/);
  // Already set (by the developer): left alone.
  field = { value: 'Live issue', child: { value: 'Internal Issue' } };
  assert.deepEqual(await jira.setOptionIfEmpty('NGBUGS-1', 'customfield_14434', { value: 'Product', child: 'Tech' }), { set: false, current: 'Live issue / Internal Issue' });
  assert.equal(puts.length, 1);
  await assert.rejects(jira.setOptionIfEmpty('NGBUGS-1', 'summary', { value: 'x' }), /customfield id/);

  // Watcher: sets it, then transitions; the step message says so.
  const h = setup({ mr: { state: 'merged', merge_commit_sha: 'abc' }, postMerge: { cleanup: false, jiraComment: false, workCategory: { field: 'customfield_14434', value: 'Product', child: 'Tech' } } });
  const order = [];
  const w = createMrWatcher({
    config: h.config,
    gitlab: { getMr: async () => h.state.mr, mrDiscussions: async () => [] },
    jira: {
      setOptionIfEmpty: async (k, f, v) => (order.push(['set', f, v]), { set: true, current: 'Product / Tech' }),
      transitionTo: async () => (order.push(['move']), { done: true, from: 'Open', to: 'Resolved', path: ['Start [In Dev]', 'Resolved'] }),
    },
    jobStore: h.store, workspace: {}, logger: nullLogger,
  });
  const job = toMrDraft(h.store);
  await w.tick();
  assert.deepEqual(order, [['set', 'customfield_14434', { value: 'Product', child: 'Tech' }], ['move']]);
  assert.equal(w.readPostMerge(h.store.getJob(job.id)).steps.transition.msg, 'Work Category set to Product / Tech; Jira status: Open → Start [In Dev] → Resolved');
});

test('post-merge: a portal retry and a watcher tick never walk the Jira workflow at the same time', async () => {
  const h = setup({ mr: { state: 'merged', merge_commit_sha: 'abcdef1234567' }, postMerge: { cleanup: false } });
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  h.jira.transitionTo = async () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 30));
    active--;
    throw new Error('refused');
  };
  const job = toMrDraft(h.store);
  await h.watcher.tick(); // merged -> first post-merge run
  const merged = h.store.getJob(job.id);
  await Promise.all([h.watcher.retryPostMerge(merged), h.watcher.retryPostMerge(merged), h.watcher.tick()]);
  assert.equal(maxActive, 1);
  assert.ok(calls >= 2);
});

test('security checklist: answers derived from the change, filled on the Start [In Dev] screen, reasons returned', async () => {
  const { deriveSecurityAnswers } = await import('../gitlab-integration/securityAnswers.js');
  const pick = (a, re) => a.find((x) => x.match.test(re));
  const plain = deriveSecurityAnswers({ files: ['App/Jobs/NGParentJobsTabController.swift'], security: { status: 'ok', output: { verdict: 'pass', sensitive: false } } });
  assert.equal(pick(plain, 'Any new third party library/JS introduced?').value, 'No');
  assert.equal(pick(plain, 'Any new user-controlled data shown on website?').value, 'No');
  assert.equal(pick(plain, 'New SQL/System command/JS/XML/JSON/New Parameter introduced?').value, 'No');
  const risky = deriveSecurityAnswers({ files: ['Podfile', 'App/Net/NGJobsAPIService.swift'], security: { status: 'ok', output: { verdict: 'concerns', sensitive: true } } });
  assert.equal(pick(risky, 'Any new third party library/JS introduced?').value, 'Yes');
  assert.match(pick(risky, 'Any new third party library/JS introduced?').reason, /Podfile/);
  assert.equal(pick(risky, 'New SQL/System command/JS/XML/JSON/New Parameter introduced?').value, 'Yes');

  // walker sends the answers with the transition whose screen asks them
  const { createJiraClient } = await import('../jira-integration/jiraClient.js');
  const radio = (id, name) => [id, { required: false, name, schema: { type: 'option' }, allowedValues: [{ value: 'Yes' }, { value: 'No' }] }];
  const graph = {
    Groomed: [{ id: '241', name: 'Start [In Dev]', to: { name: 'Start [In Dev]', statusCategory: { key: 'indeterminate' } }, fields: Object.fromEntries([radio('customfield_14345', 'Any new third party library/JS introduced?'), radio('customfield_14344', 'Any new user-controlled data shown on website?'), radio('customfield_14343', 'New SQL/System command/JS/XML/JSON/New Parameter introduced?')]) }],
    'Start [In Dev]': [{ id: '121', name: 'Resolved', to: { name: 'Resolved', statusCategory: { key: 'done' } }, fields: { resolution: { required: true, allowedValues: [{ id: '1', name: 'Fixed' }] } } }],
  };
  let status = 'Groomed';
  const posts = [];
  const res = (obj, code = 200) => new Response(obj === null ? null : JSON.stringify(obj), { status: code });
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/transitions') && init.method === 'GET') return res({ transitions: graph[status] ?? [] });
    if (u.pathname.endsWith('/transitions')) {
      const b = JSON.parse(init.body);
      if (b.transition.id === '241' && !b.fields?.customfield_14345) return res({ errorMessages: ['Field Any new third party library/JS introduced? is required'] }, 400);
      posts.push(b);
      status = graph[status].find((t) => t.id === b.transition.id).to.name;
      return res(null, 204);
    }
    return res({ fields: { status: { name: status } } });
  };
  const jira = createJiraClient({ baseUrl: 'https://x.atlassian.net', email: 'a@b', getToken: async () => 't', fetchImpl });
  const r = await jira.transitionTo('NGRES-1', 'Resolved', { resolution: 'Fixed', answers: plain });
  assert.equal(r.to, 'Resolved');
  assert.deepEqual(posts[0].fields, { customfield_14345: { value: 'No' }, customfield_14344: { value: 'No' }, customfield_14343: { value: 'No' } });
  assert.deepEqual(r.answered.map((a) => `${a.name} ${a.value}`), ['Any new third party library/JS introduced? No', 'Any new user-controlled data shown on website? No', 'New SQL/System command/JS/XML/JSON/New Parameter introduced? No']);
});

test('date answers: Dev Date = work started, Dev End Date = merge day; matched by field name only', async () => {
  const { deriveDateAnswers } = await import('../gitlab-integration/securityAnswers.js');
  const [start, end] = deriveDateAnswers({ startedAt: '2026-11-30T10:00:00Z', mergedAt: '2026-12-01T10:00:00Z' });
  assert.ok(start.match.test('Dev Date') && !start.match.test('Dev End Date') && !start.match.test('Testing Date'));
  assert.ok(end.match.test('Dev End Date') && !end.match.test('Committed Dev End Date'));
  assert.match(start.value, /^2026-11-(30|29)$|^2026-12-01$/);
  assert.match(end.value, /^\d{4}-\d{2}-\d{2}$/);
});

test('configured field defaults: exact field name match (VR Request = NA)', async () => {
  const { configuredAnswers } = await import('../gitlab-integration/securityAnswers.js');
  const [vr] = configuredAnswers({ 'VR Request': 'NA', Empty: '' });
  assert.ok(vr.match.test('VR Request') && vr.match.test(' vr request.') && !vr.match.test('VR Request ID'));
  assert.equal(vr.value, 'NA');
  assert.equal(configuredAnswers({ 'a.b (c)': 'x' })[0].match.test('a.b (c)'), true); // regex-special names are escaped
  assert.equal(configuredAnswers({ 'a.b (c)': 'x' })[0].match.test('aXb (c)'), false);
});
