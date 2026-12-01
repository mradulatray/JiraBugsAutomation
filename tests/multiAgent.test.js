import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { claudeArgs, loadSkillPrompt, parseAgentOutput } from '../agent-runner/claudeAgent.js';
import { AGENTS_DIR, loadContract } from '../agent-runner/agents.js';
import { formatMemory, searchKnowledge, tokens } from '../agent-runner/knowledge.js';
import { discoverTests, parseTestResults, selectTests } from '../agent-runner/qa.js';
import { buildMrReport, jiraRiskLines, mrSummary } from '../agent-runner/report.js';
import { createAgentRunner } from '../agent-runner/runner.js';
import { createPublisher } from '../gitlab-integration/publisher.js';
import { createMrWatcher } from '../gitlab-integration/mrWatcher.js';
import { openJobStore } from '../queue/jobStore.js';
import { nullLogger } from '../lib/logger.js';
import { tempDir } from './helpers.js';

const env = (obj, extra = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-1', total_cost_usd: 0.1, result: `Done.\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``, ...extra });
const LLM_AGENTS = ['investigator', 'developer', 'reviewer', 'security', 'risk'];

test('agent definitions: every agent has SKILL/POLICY/CONTRACT; LLM agents have a prompt; read-only agents cannot edit', () => {
  for (const name of readdirSync(AGENTS_DIR).filter((n) => !n.includes('.'))) {
    for (const f of ['SKILL.md', 'POLICY.md', 'CONTRACT.json']) assert.ok(existsSync(path.join(AGENTS_DIR, name, f)), `${name}/${f}`);
    const c = loadContract(name);
    assert.equal(c.agent, name);
    assert.ok(Array.isArray(c.output.required));
  }
  for (const name of LLM_AGENTS) assert.ok(loadSkillPrompt(name).length > 200, name);
  const ro = claudeArgs({ tools: loadContract('reviewer').tools, systemPrompt: 'x' });
  const at = (a, flag) => a[a.indexOf(flag) + 1];
  assert.equal(at(ro, '--allowedTools'), 'Read,Glob,Grep');
  assert.match(at(ro, '--disallowedTools'), /\bEdit\b.*\bWrite\b|\bWrite\b.*\bEdit\b/);
  assert.match(at(ro, '--disallowedTools'), /\bBash\b/);
  assert.equal(at(ro, '--permission-mode'), 'default');
  const dev = claudeArgs({});
  assert.equal(at(dev, '--permission-mode'), 'acceptEdits');
  assert.match(at(dev, '--append-system-prompt'), /automated iOS engineer fixing one Jira bug/);
});

test('parseAgentOutput validates against the contract', () => {
  const c = loadContract('reviewer').output;
  assert.equal(parseAgentOutput(env({ verdict: 'approve', findings: [] }), c).ok, true);
  assert.equal(parseAgentOutput(env({ verdict: 'maybe', findings: [] }), c).reason, 'bad_verdict');
  assert.equal(parseAgentOutput(env({ verdict: 'approve' }), c).reason, 'missing_findings');
  assert.equal(parseAgentOutput(JSON.stringify({ subtype: 'success', is_error: true, api_error: 'connection_failed' }), c).reason, 'connection_failed');
  assert.equal(parseAgentOutput('nope', c).reason, 'unparseable_cli_output');
});

test('memory: keyword + file overlap, verified/fresh ranked first, excluded issue skipped', () => {
  const now = Date.parse('2026-12-01');
  const entries = [
    { id: 1, kind: 'fix', issue_key: 'NGBUGS-1', title: 'Fix job detail crash on apply', body: 'nil salary in JobDetailViewModel', files: ['App/NGJobDetailViewModel.swift'], verified: true, created_at: '2026-11-01' },
    { id: 2, kind: 'failed_approach', issue_key: 'NGBUGS-2', title: 'Apply button hidden', body: 'tried hiding button', files: [], verified: false, created_at: '2025-01-01' },
    { id: 3, kind: 'fix', issue_key: 'NGBUGS-3', title: 'Unrelated login change', body: 'keychain', files: ['App/Login.swift'], verified: true, created_at: '2026-11-01' },
  ];
  const hits = searchKnowledge(entries, { text: 'Crash when tapping apply on job detail screen', now });
  assert.deepEqual(hits.map((h) => h.id), [1, 2]);
  assert.deepEqual(searchKnowledge(entries, { text: 'crash apply job detail', exclude: 'NGBUGS-1', now }).map((h) => h.id), [2]);
  assert.deepEqual(searchKnowledge(entries, { text: 'xx', files: ['Sources/NGJobDetailViewModel.swift'], now }).map((h) => h.id), [1]);
  assert.match(formatMemory(hits), /hints only - may be stale[\s\S]*verified by merge[\s\S]*unverified/);
  assert.equal(formatMemory([]), '');
  assert.ok(!tokens('the screen shows').length);
});

test('QA: test discovery, impact-based selection, result parsing', () => {
  const app = path.join(tempDir(), 'App');
  mkdirSync(path.join(app, 'NaukriGulfITTests'), { recursive: true });
  writeFileSync(path.join(app, 'NaukriGulfITTests', 'NGJobDetailITCase.swift'), 'class NGJobDetailITCase: XCTestCase { }');
  writeFileSync(path.join(app, 'NaukriGulfITTests', 'NGInboxTests.swift'), 'class NGInboxTests: XCTestCase { let x = NGInboxCell() }');
  writeFileSync(path.join(app, 'NaukriGulfITTests', 'Helpers.swift'), 'struct Helper {}');
  const tests = discoverTests(app, ['NaukriGulfITTests', 'Missing']);
  assert.deepEqual(tests.map((t) => t.className).sort(), ['NGInboxTests', 'NGJobDetailITCase']);
  const dirs = ['NaukriGulfITTests'];
  assert.deepEqual(selectTests({ changedFiles: ['Sources/NGJobDetailViewController.swift'], tests, testDirs: dirs }), [{ className: 'NGJobDetailITCase', why: 'same module as NGJobDetailViewController' }]);
  assert.deepEqual(selectTests({ changedFiles: ['Sources/NGInboxCell.swift'], tests, testDirs: dirs }), [{ className: 'NGInboxTests', why: 'uses NGInboxCell' }]);
  assert.deepEqual(selectTests({ changedFiles: ['NaukriGulfITTests/NGInboxTests.swift'], tests, testDirs: dirs }), [{ className: 'NGInboxTests', why: 'test file changed' }]);
  assert.deepEqual(selectTests({ changedFiles: ['Sources/Other.swift'], tests, testDirs: dirs }), []);
  const log = "Test Case '-[NaukriGulfITTests.NGJobDetailITCase testApply]' started.\nTest Case '-[NaukriGulfITTests.NGJobDetailITCase testApply]' failed (0.2 seconds).\nTest Case '-[NaukriGulfITTests.NGJobDetailITCase testOpen]' passed (0.1 seconds).";
  assert.deepEqual(parseTestResults(log), [{ test: 'NaukriGulfITTests/NGJobDetailITCase/testApply', result: 'failed' }, { test: 'NaukriGulfITTests/NGJobDetailITCase/testOpen', result: 'passed' }]);
});

test('report: 16 sections, honest about what did not run, security-required flag', () => {
  const md = buildMrReport({
    key: 'NGBUGS-7', title: 'Crash', jiraUrl: 'https://x/browse/NGBUGS-7', branch: 'bugfix/NGBUGS-7-x', target: 'bug_release', buildCmd: 'xcodebuild',
    dev: { summary: 'Guard nil', details: 'd', impact: { areas: ['Job detail'], retest: ['Open job'], risk: 'low' } },
    analysis: { headSha: 'abc', review: { status: 'failed', error: 'timeout_15m', rounds: [] }, risk: { status: 'failed', error: 'missing_verdict' }, security: { status: 'failed', error: 'cli_error', required: true }, qa: { executed: [], notExecuted: [{ what: 'XCTest', reason: 'no existing test class covers the changed code' }] }, limitations: [], files: ['App/Login.swift'] },
  });
  for (let i = 1; i <= 16; i++) assert.match(md, new RegExp(`### ${i}\\. `), `section ${i}`);
  assert.match(md, /<!-- ngauto-analysis:abc -->/);
  assert.match(md, /risk not assessed/);
  assert.match(md, /LOW \(Developer estimate\)/);
  assert.match(md, /SECURITY REVIEW REQUIRED/);
  assert.match(md, /XCTest - no existing test class covers the changed code/);
  assert.match(md, /Reviewer agent did not complete \(timeout_15m\)/);
  assert.doesNotMatch(md, /XCTest.*passed/);
  assert.deepEqual(jiraRiskLines({ risk: { status: 'failed' } }), []);
  assert.match(mrSummary({ risk: { status: 'ok', output: { riskLevel: 'HIGH', justification: 'login' } }, review: { status: 'approved' }, security: { status: 'ok', output: { verdict: 'pass' } }, qa: { executed: [{ result: 'passed' }] } })[1], /Tests:\*\* 1\/1 passed/);
});

// ---------------------------------------------------------------------------------------------------
// End-to-end orchestrator run with fake Claude (by agent), fake xcodebuild, fake GitLab and Jira.
function pipeline({ agentScript, testResults, files = ['App/Sources/NGJobDetailViewController.swift'], agentsConfig = {} }) {
  const home = tempDir();
  const ws = path.join(home, 'ws', 'NGBUGS-7');
  const worktree = path.join(ws, 'repo');
  mkdirSync(path.join(worktree, 'App', 'NaukriGulfITTests'), { recursive: true });
  writeFileSync(path.join(worktree, 'App', 'NaukriGulfITTests', 'NGJobDetailITCase.swift'), 'class NGJobDetailITCase: XCTestCase {}');
  const config = {
    paths: { home, workspaces: path.join(home, 'ws') },
    repo: { path: '/repo', appSubdir: 'App' },
    gitlab: { defaultTargetBranch: 'bug_release', protectedBranches: [], baseUrl: 'https://g', projectPath: 'a/b' },
    jira: { ticket: { maxComments: 5 } },
    agent: { claudePath: '/bin/claude', timeoutMin: 1, maxBudgetUsd: 1, maxFixAttempts: 1, pollSec: 15 },
    agents: { enabled: true, investigator: { retries: 0 }, reviewer: { retries: 0, maxRounds: 2 }, risk: { retries: 0 }, security: { retries: 0 }, ...agentsConfig },
    qa: { enabled: true, scheme: 'S', target: 'NaukriGulfITTests', destination: 'd', testDirs: ['NaukriGulfITTests'], maxFixAttempts: 1 },
    validate: { enabled: true, timeoutMin: 1, command: ['xcodebuild', 'build'] },
  };
  const store = openJobStore(':memory:');
  const job = store.enqueue({ issueKey: 'NGBUGS-7', source: 'poll', dedupeKey: 'k' }).job;
  const calls = { agents: [], prompts: {}, tests: [], notes: [], comments: [], mr: [], commits: [] };
  let head = 1;
  let buildSha = null;
  const agentOf = (args) => {
    const sp = args[args.indexOf('--append-system-prompt') + 1];
    return /Investigator/.test(sp) ? 'investigator' : /Code Reviewer/.test(sp) ? 'reviewer' : /Security reviewer/.test(sp) ? 'security' : /Risk and Impact/.test(sp) ? 'risk' : 'developer';
  };
  const run = async (cmd, args, opts) => {
    if (cmd === '/bin/claude') {
      const a = agentOf(args);
      calls.agents.push(a);
      (calls.prompts[a] ??= []).push(opts.input);
      const out = agentScript[a].shift();
      return { code: 0, stdout: typeof out === 'string' ? out : env(out), stderr: '', timedOut: false, aborted: false };
    }
    if (args[0] === 'test') {
      const label = buildSha === 'base' ? 'base' : `head${head}`;
      calls.tests.push({ label, only: args.filter((x) => x.startsWith('-only-testing')) });
      const res = testResults[label] ?? 'passed';
      return { code: res === 'passed' ? 0 : 65, stdout: `Test Case '-[NaukriGulfITTests.NGJobDetailITCase testApply]' ${res} (0.1 seconds).`, stderr: '', timedOut: false, aborted: false };
    }
    return { code: 0, stdout: '** BUILD SUCCEEDED **', stderr: '', timedOut: false, aborted: false };
  };
  const workspace = {
    prepare: async () => ({ worktree, branch: 'bugfix/NGBUGS-7-crash' }),
    changedFiles: async () => ['App/Sources/NGJobDetailViewController.swift'],
    checkAllowed: () => ({ ok: true, bad: [] }),
    commitAll: async (_w, msg) => (calls.commits.push(msg), head++, `sha${head}`),
    diffStat: async () => ' 1 file changed',
    hasCommits: async () => true,
    diff: async () => '+ guard let x else { return }',
    diffFiles: async () => files,
    revParse: async (_w, ref) => (ref === 'HEAD' ? `sha${head}` : 'base'),
    syncBuildTree: async ({ sha }) => { buildSha = sha ?? 'head'; },
    push: async () => null,
    commitMessages: async () => ['NGBUGS-7: Guard nil'],
  };
  const gitlab = {
    findOpenMr: async () => null,
    createMr: async (mr) => (calls.mr.push(mr), { web_url: 'https://g/a/b/-/merge_requests/9' }),
    mrDiscussions: async () => calls.notes.map((body, i) => ({ id: `n${i}`, notes: [{ id: i, body }] })),
    createMrNote: async (_iid, body) => calls.notes.push(body),
  };
  const jira = {
    getIssue: async (key) => ({ key, fields: { summary: 'Crash on job detail apply' } }),
    getComments: async () => [],
    browseUrl: (k) => `https://x/browse/${k}`,
    addComment: async (k, t) => calls.comments.push(t),
  };
  const publisher = createPublisher({ config, gitlab, workspace, jira, logger: nullLogger });
  const runner = createAgentRunner({ config, jobStore: store, jira, logger: nullLogger, killSwitch: { isActive: () => false }, run, workspace, publisher, setTimer: () => null, clearTimer: () => {} });
  runner.start();
  return { runner, store, job, calls, ws, config };
}

test('orchestrator: investigator → developer → reviewer loop → risk ∥ security → QA regression proof + fix → MR with analysis', async () => {
  const p = pipeline({
    agentScript: {
      investigator: [{ status: 'ready', rootCause: 'nil salary in NGJobDetailViewController.apply()', plan: ['Guard the optional'], relevantFiles: ['App/Sources/NGJobDetailViewController.swift'] }],
      developer: [
        { status: 'fixed', summary: 'Guard nil salary on apply', details: 'Added guard', impact: { areas: ['Job detail'], retest: ['Apply'], risk: 'low' } },
        { status: 'fixed', summary: 'Handle empty salary string too', details: 'Per review' },
        { status: 'fixed', summary: 'Keep apply enabled', details: 'Fix regression' },
      ],
      reviewer: [
        { verdict: 'changes_requested', summary: 's', findings: [{ severity: 'blocking', file: 'App/Sources/NGJobDetailViewController.swift', line: 10, issue: 'empty string not handled', suggestion: 'check isEmpty' }], challenge: 'Is the root cause in the model?' },
        { verdict: 'approve', summary: 'ok', findings: [{ severity: 'minor', file: 'x', issue: 'naming' }], challenge: 'Considered fixing the model; view guard is safer here.' },
      ],
      risk: [{ riskLevel: 'MEDIUM', justification: 'Shared apply flow used by 3 screens', direct: [{ area: 'Job detail', reason: 'changed' }], indirect: [{ area: 'Saved jobs apply', reason: 'calls apply()' }], potential: [{ area: 'Deep link to job', reason: 'opens job detail' }], regressionScenarios: ['Apply with salary'], performance: 'no impact', qaTestCases: ['Apply from job detail'], edgeCases: ['Rapid double tap on Apply'] }],
      security: [{ verdict: 'pass', sensitive: false, summary: 'nothing', findings: [] }],
    },
    testResults: { head3: 'failed', base: 'passed', head4: 'passed' },
  });
  await p.runner.tick();
  const j = p.store.getJob(p.job.id);
  assert.equal(j.state, 'MR_DRAFT', j.error);
  assert.deepEqual(p.store.jobEvents(j.id).filter((e) => e.from_state !== e.to_state).map((e) => e.to_state),
    ['QUEUED', 'FETCHING', 'ANALYZING', 'IMPLEMENTING', 'VALIDATING', 'REVIEWING', 'VALIDATED', 'PUSHING', 'MR_DRAFT']);

  // Agents ran in the right order; developer got the plan; reviewer round 2 after the fix; risk/security once.
  assert.deepEqual(p.calls.agents.slice(0, 5), ['investigator', 'developer', 'reviewer', 'developer', 'reviewer']);
  assert.deepEqual(p.calls.agents.slice(5, 7).sort(), ['risk', 'security']);
  assert.equal(p.calls.agents[7], 'developer'); // QA regression fix
  assert.match(p.calls.prompts.developer[0], /Likely root cause:\*\* nil salary/);
  assert.match(p.calls.prompts.developer[1], /empty string not handled/);
  assert.match(p.calls.prompts.developer[2], /they pass on the base branch[\s\S]*NGJobDetailITCase\/testApply/);

  // QA: failed on the change, passed on base (= regression), fixed, re-run green.
  assert.deepEqual(p.calls.tests.map((t) => t.label), ['head3', 'base', 'head4']);
  assert.deepEqual(p.calls.tests[0].only, ['-only-testing:NaukriGulfITTests/NGJobDetailITCase']);
  const analysis = JSON.parse(readFileSync(path.join(p.ws, 'analysis.json'), 'utf8'));
  assert.equal(analysis.review.status, 'approved');
  assert.equal(analysis.review.rounds.length, 2);
  assert.equal(analysis.qa.fixAttempts, 1);
  assert.deepEqual(analysis.qa.executed, [{ test: 'NaukriGulfITTests/NGJobDetailITCase/testApply', result: 'passed' }]);
  assert.equal(analysis.headSha, 'sha4');

  // MR: description summary, one 16-section analysis note, Jira comment with risk.
  assert.match(p.calls.mr[0].description, /### Risk summary\n\*\*Risk:\*\* MEDIUM/);
  assert.equal(p.calls.notes.length, 1);
  assert.match(p.calls.notes[0], /risk \*\*MEDIUM\*\*[\s\S]*### 8\. Indirectly affected\n- \*\*Saved jobs apply\*\*[\s\S]*Potentially affected[\s\S]*Deep link/);
  assert.match(p.calls.notes[0], /✅ `NaukriGulfITTests\/NGJobDetailITCase\/testApply` - \*\*passed\*\*/);
  assert.match(p.calls.notes[0], /Approved by the independent Reviewer agent after 2 round/);
  assert.match(p.calls.notes[0], /Rapid double tap on Apply/);
  assert.match(p.calls.comments[0], /Risk: MEDIUM\n\nImpact area:\n(- .+\n)*- Saved jobs apply/);
  assert.doesNotMatch(p.calls.comments[0], /Shared apply flow/); // no long justification in Jira

  // Audit: every agent attempt recorded; health aggregates them.
  const runs = p.store.agentRuns(j.id);
  assert.deepEqual([...new Set(runs.map((r) => r.agent))].sort(), ['developer', 'investigator', 'qa', 'reviewer', 'risk', 'security']);
  assert.ok(runs.every((r) => r.status === 'succeeded'));
  const h = p.store.agentHealth();
  assert.equal(h.agents.find((a) => a.agent === 'developer').runs, 3);
  assert.ok(existsSync(path.join(p.ws, 'evidence', 'risk.json')));
});

test('orchestrator: optional agents fail independently, security-sensitive change is flagged (never silently skipped)', async () => {
  const p = pipeline({
    files: ['App/Login/NGLoginViewController.swift'],
    agentScript: {
      investigator: ['garbage'],
      developer: [{ status: 'fixed', summary: 'Fix login label', details: 'd', impact: { areas: ['Login'], retest: ['Login'], risk: 'medium' } }],
      reviewer: [{ verdict: 'approve', summary: 'ok', findings: [] }],
      risk: [JSON.stringify({ subtype: 'success', is_error: true, api_error: 'connection_failed' })],
      security: ['garbage'],
    },
    testResults: {},
  });
  await p.runner.tick();
  const j = p.store.getJob(p.job.id);
  assert.equal(j.state, 'MR_DRAFT');
  const a = JSON.parse(readFileSync(path.join(p.ws, 'analysis.json'), 'utf8'));
  assert.equal(a.investigator, null);
  assert.equal(a.risk.status, 'failed');
  assert.equal(a.risk.error, 'connection_failed');
  assert.equal(a.security.required, true);
  assert.equal(a.review.status, 'approved'); // reviewer kept working
  assert.deepEqual(a.qa.notExecuted, [{ what: 'XCTest', reason: 'no existing test class covers the changed code' }]);
  assert.match(p.calls.notes[0], /SECURITY REVIEW REQUIRED/);
  assert.match(p.calls.notes[0], /Risk\/impact analysis did not run \(connection_failed\)/);
  assert.match(p.calls.comments[0], /Impact area:\n- Login/); // falls back to the developer's impact
  const failed = p.store.agentRuns(j.id).filter((r) => r.status === 'failed').map((r) => r.agent).sort();
  assert.deepEqual(failed, ['investigator', 'risk', 'security']);
});

test('orchestrator: investigator needs_info stops before any code change; reviewer stays unresolved after maxRounds', async () => {
  const p = pipeline({ agentScript: { investigator: [{ status: 'needs_info', rootCause: '?', plan: [], question: 'Which screen?' }], developer: [] }, testResults: {} });
  await p.runner.tick();
  assert.equal(p.store.getJob(p.job.id).state, 'NEEDS_INFO');
  assert.equal(p.store.getJob(p.job.id).error, 'Which screen?');
  assert.ok(!p.calls.agents.includes('developer'));

  const cr = { verdict: 'changes_requested', summary: 's', findings: [{ severity: 'blocking', file: 'f', issue: 'still wrong' }] };
  const q = pipeline({
    agentsConfig: { reviewer: { retries: 0, maxRounds: 1 } },
    agentScript: {
      investigator: [{ status: 'ready', rootCause: 'r', plan: ['p'] }],
      developer: [{ status: 'fixed', summary: 's', details: 'd' }],
      reviewer: [cr],
      risk: [{ riskLevel: 'LOW', justification: 'j', direct: [] }],
      security: [{ verdict: 'pass', sensitive: false, findings: [] }],
    },
    testResults: { head2: 'passed' },
  });
  await q.runner.tick();
  assert.equal(q.store.getJob(q.job.id).state, 'MR_DRAFT');
  assert.match(q.calls.notes[0], /Blocking findings remain after 1 round[\s\S]*still wrong/);
});

test('watcher memory: merged fix stored as verified knowledge, closed MR as rejected approach - once each', async () => {
  const home = tempDir();
  const store = openJobStore(':memory:');
  const mk = (key, mrState) => {
    const job = store.enqueue({ issueKey: key, source: 'poll', dedupeKey: key }).job;
    for (const s of ['FETCHING', 'ANALYZING', 'IMPLEMENTING', 'VALIDATING', 'VALIDATED', 'PUSHING']) store.transition(job.id, s, s === 'ANALYZING' ? { patch: { branch: `bugfix/${key}-x`, target_branch: 'bug_release' } } : {});
    store.transition(job.id, 'MR_DRAFT', { patch: { mr_url: `https://g/-/merge_requests/${job.id}` } });
    const ws = path.join(home, 'ws', key);
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, 'result.json'), JSON.stringify({ summary: `Fix ${key}`, details: 'details' }));
    writeFileSync(path.join(ws, 'analysis.json'), JSON.stringify({ investigator: { rootCause: 'root' }, risk: { status: 'ok', output: { riskLevel: 'LOW', justification: 'isolated' } }, files: ['App/A.swift'] }));
    return { job, mrState };
  };
  const a = mk('NGBUGS-1', 'merged');
  const b = mk('NGBUGS-2', 'closed');
  const config = { paths: { home, workspaces: path.join(home, 'ws') }, repo: { path: '/repo' }, gitlab: { defaultTargetBranch: 'bug_release' }, postMerge: { jiraComment: false, cleanup: false }, agents: { enabled: true } };
  const states = { [a.job.id]: 'merged', [b.job.id]: 'closed' };
  let current;
  const w = createMrWatcher({ config, gitlab: { getMr: async (iid) => ({ state: states[iid], merge_commit_sha: 'm', title: 'Draft: x' }), mrDiscussions: async () => [] }, jira: {}, jobStore: store, workspace: {}, logger: nullLogger });
  await w.tick();
  await w.tick();
  const k = store.listKnowledge();
  assert.deepEqual(k.map((x) => [x.kind, x.issue_key, x.verified]).sort(), [['failed_approach', 'NGBUGS-2', false], ['fix', 'NGBUGS-1', true]]);
  const fix = k.find((x) => x.kind === 'fix');
  assert.match(fix.body, /Root cause: root[\s\S]*Risk LOW: isolated/);
  assert.deepEqual(fix.files, ['App/A.swift']);
  assert.equal(w.readPostMerge(store.getJob(a.job.id)).steps.memory.msg, 'Fix stored in memory');
  void current;
});
