// Phase 5: consumes QUEUED jobs one at a time.
//   QUEUED → FETCHING (TICKET.md + worktree) → ANALYZING (Claude) → IMPLEMENTING (commit)
//          → VALIDATING (xcodebuild; up to maxFixAttempts Claude retries on compile errors) → VALIDATED
// Exits: NEEDS_INFO (agent asked a question / changed nothing), VALIDATION_FAILED, FAILED, INTERRUPTED.
// Phase 6 (optional `publisher`): VALIDATED → PUSHING → MR_DRAFT (push branch + GitLab Draft MR).
// Re-queue modes (note on the QUEUED event): 'rebuild' = reuse the existing fix, only compile (+ publish);
// 'publish' = only push + MR. Both skip Claude and keep the existing commit(s).
// 'review' (queued by the MR watcher/portal) = Claude addresses the MR review threads in review-comments.md
// on the existing branch, then compile + push (the open MR is updated) + a note on the MR.
//
// Multi-agent mode (config.agents.enabled): this file is the Orchestrator.
//   ANALYZING:  Investigator (read-only plan, optional) → Developer (mandatory)
//   REVIEWING:  Reviewer ⇄ Developer (≤ maxRounds, rebuild each round) → Risk ∥ Security → QA (xcodebuild test,
//               baseline proof on failure, bounded regression fix) → analysis.json
//   MR_DRAFT:   16-section analysis comment on the MR (once per commit) + risk in the description and Jira comment.
// Optional agents degrade gracefully (recorded as failed, the report says what did not run); only the Developer
// and the build are mandatory. Every attempt is audited in agent_runs.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { childEnv, run as defaultRun } from './exec.js';
import { createWorkspace } from './workspace.js';
import { claudeArgs, formatImpact, impactLines, initialPrompt, parseClaudeOutput, readFixResult, retryPrompt, reviewPrompt, saveFixResult } from './claudeAgent.js';
import { BOT_MARK, nextAgentRun } from '../gitlab-integration/mrWatcher.js';
import { writeTicket } from '../jira-integration/ticketBuilder.js';
import { TRANSIENT_STATES } from '../queue/stateMachine.js';
import { createAgents, readEvidence } from './agents.js';
import { developerPrompt, investigatorPrompt, reviewerPrompt, reviewFeedbackPrompt, riskPrompt, securityPrompt, testFailurePrompt, ticketKind, ticketTitle } from './context.js';
import { formatMemory, searchKnowledge } from './knowledge.js';
import { createQaRunner, discoverTests, selectTests } from './qa.js';
import { buildMrReport, jiraRiskLines, readAnalysis, REPORT_MARK } from './report.js';
import { APPROVED_PLAN_NOTE, approvalPrompt, approvalSettings, CATEGORIES, changeReasons, clearApproval, diffLines, INSTRUCTIONS_NOTE, pendingReasons, planReasons, readApproval, writeApproval } from './approval.js';

export const DEFAULT_SENSITIVE = ['(?i)auth', '(?i)login', '(?i)session', '(?i)token', '(?i)keychain', '(?i)password', '(?i)payment', '(?i)deeplink', '(?i)universallink', '(?i)webview', '(?i)network', '(?i)api(client|manager|service)', 'Info\\.plist$'];
const toRegex = (p) => (p.startsWith('(?i)') ? new RegExp(p.slice(4), 'i') : new RegExp(p));

export const REQUEUE_MODES = ['rebuild', 'publish', 'review'];

/** Compiler errors in the app's own sources (not Pods / build scripts). */
export function codeErrors(log) {
  return [...new Set(String(log).split('\n').filter((l) => /\.(swift|mm?|h|c|cpp|storyboard|xib|xcassets|strings|plist):\d+(:\d+)?: (fatal )?error:/.test(l) && !/\/Pods\//.test(l)))];
}

export function buildLogTail(log, maxLines = 80) {
  const lines = String(log).split('\n');
  const errors = codeErrors(log);
  if (errors.length) return errors.slice(0, 60).join('\n').slice(0, 12_000);
  const failedAt = lines.findIndex((l) => l.includes('The following build commands failed'));
  const picked = failedAt >= 0 ? lines.slice(Math.max(0, failedAt - 15), failedAt + 10) : lines.slice(-maxLines);
  return picked.join('\n').slice(0, 12_000);
}

export function createAgentRunner({
  config,
  jobStore,
  jira,
  logger,
  killSwitch,
  notify = () => {},
  publisher = null, // { publish({ job, worktree, branch }) => { mrUrl } } — Phase 6
  run = defaultRun,
  workspace = createWorkspace({ run }),
  setTimer = setInterval,
  clearTimer = clearInterval,
  agents = createAgents({ config, run, jobStore, logger }),
  qaRunner = config.qa?.enabled ? createQaRunner({ config, run }) : null,
}) {
  const multiAgent = Boolean(config.agents?.enabled);
  const agent = config.agent;
  const base = config.gitlab.defaultTargetBranch;
  const appSubdir = config.repo.appSubdir;
  let timer = null;
  let busy = false;
  let stopped = true;
  let ctrl = null;
  const reviewRuns = new Map(); // job id -> Claude result of a review-fix run (for the MR note after publishing)

  const step = (job, to, extra = {}) => {
    const j = jobStore.transition(job.id, to, extra);
    logger.info('job.state', { jobId: job.id, issueKey: job.issue_key, state: to, note: extra.note ?? undefined });
    return j;
  };

  async function runClaude({ job, cwd, prompt, resumeSessionId, n, workspaceDir, signal }) {
    const runId = jobStore.startAgentRun(job.id, 'developer', 1);
    const r = await run(agent.claudePath, claudeArgs({ model: agent.model || undefined, maxBudgetUsd: agent.maxBudgetUsd, resumeSessionId }), {
      cwd,
      input: prompt,
      signal,
      timeoutMs: agent.timeoutMin * 60_000,
      logFile: path.join(workspaceDir, `agent-${n}.json`),
      // A stalled API request (seen through the corporate proxy) otherwise hangs until our 40-min cap;
      // this makes Claude Code abort and retry a silent request after 5 minutes.
      env: childEnv({ API_TIMEOUT_MS: String(agent.apiTimeoutMs ?? 300_000) }),
    });
    if (r.aborted) {
      jobStore.finishAgentRun(runId, { status: 'failed', error: 'aborted' });
      throw Object.assign(new Error('aborted'), { aborted: true });
    }
    if (r.timedOut) {
      jobStore.finishAgentRun(runId, { status: 'failed', error: `timeout_${agent.timeoutMin}m` });
      return { ok: false, reason: `agent_timeout_${agent.timeoutMin}m` };
    }
    const parsed = parseClaudeOutput(r.stdout);
    jobStore.finishAgentRun(runId, { status: parsed.ok ? 'succeeded' : 'failed', error: parsed.ok ? null : parsed.reason, costUsd: parsed.costUsd, summary: parsed.ok ? `${parsed.status}: ${parsed.summary}` : null });
    logger.info('agent.finished', { jobId: job.id, issueKey: job.issue_key, run: n, ok: parsed.ok, status: parsed.status, reason: parsed.reason, costUsd: parsed.costUsd, turns: parsed.turns, exit: r.code });
    return parsed;
  }

  async function compile({ worktree, workspaceDir, n, signal }) {
    const v = config.validate;
    const derivedData = path.join(config.paths.home, 'DerivedData');
    const [cmd, ...args] = v.command.map((a) => a.replaceAll('{derivedData}', derivedData));
    const logFile = path.join(workspaceDir, `build-${n}.log`);
    rmSync(logFile, { force: true }); // one log per build (a rebuild must not append to an old failure)
    // Build in a fixed directory (incremental) unless disabled; falls back to the issue worktree.
    let srcRoot = worktree;
    if (v.sharedBuildTree !== false && workspace.syncBuildTree) {
      srcRoot = path.join(config.paths.home, 'buildtree');
      await workspace.syncBuildTree({ repoPath: config.repo.path, buildDir: srcRoot, worktree, signal });
    }
    const r = await run(cmd, args, { cwd: path.join(srcRoot, appSubdir), signal, timeoutMs: v.timeoutMin * 60_000, logFile });
    if (r.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
    const out = `${r.stdout}\n${r.stderr}`.replaceAll(`${srcRoot}/`, '');
    return { ok: r.code === 0 && !r.timedOut, timedOut: r.timedOut, codeErrors: codeErrors(out).length, tail: buildLogTail(out), logFile };
  }

  /** Validate the agent's working-tree changes and commit them. Returns { ok, reason }. */
  async function commitChanges({ job, worktree, message }) {
    const files = await workspace.changedFiles(worktree);
    if (!files.length) return { ok: false, empty: true, reason: 'agent changed no files' };
    const allowed = workspace.checkAllowed(files, { appSubdir });
    if (!allowed.ok) return { ok: false, reason: `agent changed forbidden paths: ${allowed.bad.slice(0, 5).join(', ')}` };
    const sha = await workspace.commitAll(worktree, message);
    logger.info('job.committed', { jobId: job.id, issueKey: job.issue_key, files: files.length, sha });
    return { ok: true, files };
  }

  async function processJob(queued, signal) {
    const key = queued.issue_key;
    const workspaceDir = path.join(config.paths.workspaces, key);
    const worktreeDir = path.join(workspaceDir, 'repo');
    const mode = REQUEUE_MODES.find((m) => jobStore.jobEvents(queued.id).at(-1)?.note === m);
    if (mode) {
      if (!queued.branch || !existsSync(worktreeDir) || !(await workspace.hasCommits(worktreeDir, queued.target_branch || base))) {
        return fail(step(queued, 'FETCHING', { note: mode }), `cannot ${mode}: no existing fix for this job (use retry instead)`);
      }
      if (mode === 'review') return reviewFix(queued, { key, worktree: worktreeDir, workspaceDir, signal });
      let job = step(queued, 'FETCHING', { note: `${mode}: reusing existing fix on ${queued.branch}` });
      job = step(job, 'ANALYZING', { note: 'skipped' });
      job = step(job, 'IMPLEMENTING', { note: 'skipped' });
      if (mode === 'publish') {
        job = step(job, 'VALIDATING', { note: 'skipped (publish only)' });
        return publish(job, queued.branch, worktreeDir);
      }
      return validate(step(job, 'VALIDATING'), { key, branch: queued.branch, worktree: worktreeDir, workspaceDir, signal, sessionId: null });
    }
    const lastNote = jobStore.jobEvents(queued.id).at(-1)?.note ?? '';
    let job = step(queued, 'FETCHING');

    const ticketFile = await writeTicket({ jira, config, issueKey: key });
    // Approval state: kept after "Approve plan"; only the developer's instructions survive a "Reject"; anything else starts clean.
    const resumeApproved = lastNote === APPROVED_PLAN_NOTE;
    if (lastNote === INSTRUCTIONS_NOTE) writeApproval(workspaceDir, { approved: [], feedback: readApproval(workspaceDir).feedback ?? null, request: null });
    else if (!resumeApproved) clearApproval(workspaceDir);
    const approval = readApproval(workspaceDir);
    const approvalText = approvalPrompt(approval);
    const ticketMarkdown = readFileSync(ticketFile, 'utf8');
    const issue = await jira.getIssue(key, { fields: ['summary'] });
    // Story -> feature/<KEY>-…, Bug -> bugfix/<KEY>-… (type read from the ticket written just above)
    const kind = ticketKind(ticketMarkdown);
    const { worktree, branch } = await workspace.prepare({ repoPath: config.repo.path, workspaceDir, issueKey: key, summary: issue?.fields?.summary, base, signal, kind });

    job = step(job, 'ANALYZING', { patch: { branch, target_branch: base }, note: branch });
    notify(`${key}: fixing`, `Claude is working on ${branch}`);
    let memory = '';
    let inv = null;
    if (multiAgent) {
      memory = formatMemory(searchKnowledge(jobStore.listKnowledge(), { text: `${issue?.fields?.summary ?? ''}\n${ticketMarkdown}`, exclude: null }));
      // after "Approve plan": build exactly the plan that was approved (no new investigation)
      const approvedPlan = resumeApproved ? readEvidence(workspaceDir, 'investigator') : null;
      if (approvedPlan) inv = approvedPlan;
      else {
        const prompt = investigatorPrompt({ ticketMarkdown, memory, appSubdir }) + (approvalText ? `\n\n${approvalText}` : '');
        const r = await agents.invoke('investigator', { job, cwd: worktree, prompt, workspaceDir, signal });
        if (r.status === 'ok') {
          inv = r.output;
          if (inv.status === 'needs_info' && String(inv.question ?? '').trim()) return needsInfo(job, inv.question);
        }
      }
      // Checkpoint 1: a risky plan waits for a human BEFORE any code is written.
      const pend = pendingReasons(planReasons(inv, approvalSettings(config, DEFAULT_SENSITIVE)), approval);
      if (pend.length) return requestApproval(job, workspaceDir, 'plan', pend, { summary: inv?.requirement ?? '', plan: inv?.plan ?? [], files: inv?.relevantFiles ?? [] });
    }
    const devPrompt = (multiAgent ? developerPrompt({ ticketMarkdown, appSubdir, inv, memory }) : initialPrompt({ ticketMarkdown, appSubdir })) + (approvalText ? `\n\n${approvalText}` : '');
    const res = await runClaude({ job, cwd: worktree, prompt: devPrompt, n: 1, workspaceDir, signal });
    if (!res.ok) return fail(job, `agent run failed: ${res.reason}`);
    if (res.status === 'needs_info') return needsInfo(job, res.question || 'Agent needs more information (no question given).');

    const c = await commitChanges({ job, worktree, message: `${key}: ${res.summary || 'automated fix'}\n\n${res.details}\n\nAutomated fix by ng-automation (Claude Code).\nJira: ${jira.browseUrl(key)}` });
    if (!c.ok) return c.empty ? needsInfo(job, 'Agent reported a fix but changed no files.') : fail(job, c.reason);
    saveFixResult(workspaceDir, res);
    job = step(job, 'IMPLEMENTING', { note: res.summary });

    if (!config.validate?.enabled) {
      job = step(job, 'VALIDATING', { note: 'compile check disabled' });
      return done(job, branch, worktree, { key, workspaceDir, signal, sessionId: res.sessionId });
    }

    job = step(job, 'VALIDATING');
    return validate(job, { key, branch, worktree, workspaceDir, signal, sessionId: res.sessionId });
  }

  async function reviewFix(queued, { key, worktree, workspaceDir, signal }) {
    let job = step(queued, 'FETCHING', { note: 'review: addressing MR comments' });
    const reviewFile = path.join(workspaceDir, 'review-comments.md');
    if (!existsSync(reviewFile)) return fail(job, 'review comments not found; use "Fix review comments" again');
    const ticketFile = await writeTicket({ jira, config, issueKey: key });
    const prompt = reviewPrompt({ ticketMarkdown: readFileSync(ticketFile, 'utf8'), reviewMarkdown: readFileSync(reviewFile, 'utf8'), appSubdir, diffStat: await workspace.diffStat(worktree, queued.target_branch || base) });
    job = step(job, 'ANALYZING', { note: 'review fix' });
    notify(`${key}: fixing review comments`, queued.branch);
    const n = nextAgentRun(workspaceDir);
    const res = await runClaude({ job, cwd: worktree, prompt, n, workspaceDir, signal });
    if (!res.ok) return fail(job, `agent run failed: ${res.reason}`);
    if (res.status === 'needs_info') return backToReview(job, res.question || 'Claude needs more information about the review comments.');
    const c = await commitChanges({ job, worktree, message: `${key}: address review comments\n\n${res.summary}\n\n${res.details}\n\nAutomated fix by ng-automation (Claude Code).` });
    if (!c.ok) return c.empty ? backToReview(job, `Claude made no code change. ${res.summary}: ${res.details}`) : fail(job, c.reason);
    saveFixResult(workspaceDir, { ...res, impact: res.impact ?? readFixResult(workspaceDir)?.impact });
    job = step(job, 'IMPLEMENTING', { note: res.summary });
    reviewRuns.set(job.id, res);
    if (!config.validate?.enabled) return done(step(job, 'VALIDATING', { note: 'compile check disabled' }), queued.branch, worktree, { key, workspaceDir, signal, sessionId: res.sessionId });
    return validate(step(job, 'VALIDATING'), { key, branch: queued.branch, worktree, workspaceDir, signal, sessionId: res.sessionId, agentOffset: n - 1 });
  }

  /** Review run without a code change: back to CHANGES_REQUESTED, Claude's answer goes onto the MR. */
  async function backToReview(job, message) {
    step(job, 'CHANGES_REQUESTED', { patch: { error: message.slice(0, 1000) } });
    notify(`${job.issue_key}: review needs you`, message.slice(0, 120));
    await publisher?.note(job, `${BOT_MARK}: no code change for the review comments.\n\n${message.slice(0, 3000)}`).catch((err) => logger.warn('job.mr_note_failed', { jobId: job.id, err }));
  }

  async function validate(job, { key, branch, worktree, workspaceDir, signal, sessionId, agentOffset = 0 }) {
    for (let attempt = 1; ; attempt++) {
      const b = await compile({ worktree, workspaceDir, n: attempt, signal });
      if (b.ok) return done(job, branch, worktree, { key, workspaceDir, signal, sessionId });
      logger.warn('job.compile_failed', { jobId: job.id, issueKey: key, attempt, timedOut: b.timedOut, codeErrors: b.codeErrors, log: b.logFile });
      if (b.timedOut) {
        step(job, 'VALIDATION_FAILED', { patch: { error: `Xcode build timed out after ${config.validate.timeoutMin} min (not a code error). Use Rebuild. Log: ${b.logFile}` } });
        notify(`${key}: build timed out`, 'Use Rebuild in the portal.');
        return;
      }
      if (!b.codeErrors) {
        // Nothing in the app's sources failed: build setup / Pods script / environment. Don't ask Claude to "fix" it.
        step(job, 'VALIDATION_FAILED', { patch: { error: `Build failed for a non-code reason (build setup/environment, no compile errors in app sources). Fix the setup, then Rebuild. Log: ${b.logFile}` } });
        notify(`${key}: build failed (setup)`, 'Not a code error; see the build log.');
        return;
      }
      if (attempt > agent.maxFixAttempts || !sessionId) {
        if (multiAgent) {
          jobStore.addKnowledge({ kind: 'build_failure', issueKey: key, title: `${key}: compile errors after automated fix`, body: b.tail.slice(0, 1500), sourceJob: job.id });
        }
        step(job, 'VALIDATION_FAILED', { patch: { error: `${b.codeErrors} compile error(s) remain after ${attempt} build(s). Log: ${b.logFile}` } });
        notify(`${key}: build failed`, 'Compile errors remain; see the build log.');
        return;
      }
      const r = await runClaude({ job, cwd: worktree, prompt: retryPrompt({ buildLogTail: b.tail, attempt }), resumeSessionId: sessionId, n: agentOffset + attempt + 1, workspaceDir, signal });
      if (!r.ok || r.status !== 'fixed') {
        step(job, 'VALIDATION_FAILED', { patch: { error: `compile failed; agent could not fix it (${r.reason ?? r.status})` } });
        notify(`${key}: build failed`, 'Agent could not fix the compile errors.');
        return;
      }
      sessionId = r.sessionId ?? sessionId;
      const cc = await commitChanges({ job, worktree, message: `${key}: fix build after automated change` });
      if (!cc.ok && !cc.empty) return fail(job, cc.reason);
    }
  }

  function fail(job, reason) {
    step(job, 'FAILED', { patch: { error: reason.slice(0, 1000) } });
    notify(`${job.issue_key}: failed`, reason.slice(0, 120));
  }

  /** Stops the job in NEEDS_APPROVAL; the portal shows the reasons with Approve / Reject. */
  function requestApproval(job, workspaceDir, stage, reasons, details = {}) {
    const st = readApproval(workspaceDir);
    st.request = { stage, reasons, ...details, at: new Date().toISOString() };
    writeApproval(workspaceDir, st);
    const what = [...new Set(reasons.map((r) => CATEGORIES[r.category] ?? r.category))].join(', ');
    const msg = `Approval needed ${stage === 'plan' ? 'before any code is written' : 'before the change is pushed'}: ${what}`;
    step(job, 'NEEDS_APPROVAL', { patch: { error: msg.slice(0, 1000) }, note: msg.slice(0, 300) });
    notify(`${job.issue_key}: needs your approval`, what.slice(0, 120));
  }

  function needsInfo(job, question) {
    step(job, 'NEEDS_INFO', { patch: { error: question.slice(0, 1000) } });
    notify(`${job.issue_key}: needs info`, question.slice(0, 120));
  }

  async function done(job, branch, worktree, ctx = {}) {
    if (multiAgent && ctx.workspaceDir && job.state === 'VALIDATING') {
      job = await analyze(job, { branch, worktree, ...ctx });
      if (!job) return; // analysis ended the job (e.g. build broke after review feedback)
    }
    // Checkpoint 2: a risky finished change waits for a human BEFORE anything is pushed.
    if (ctx.workspaceDir) {
      const s = approvalSettings(config, DEFAULT_SENSITIVE);
      if (s.enabled) {
        const tgt = job.target_branch || base;
        const safe = async (fn, fallback) => {
          try {
            return fn ? await fn(worktree, tgt) : fallback;
          } catch {
            return fallback;
          }
        };
        const [files, statText] = await Promise.all([safe(workspace.diffFiles, []), safe(workspace.diffStat, '')]);
        const pend = pendingReasons(changeReasons({ files, lines: diffLines(statText), analysis: multiAgent ? readAnalysis(ctx.workspaceDir) : null }, s), readApproval(ctx.workspaceDir));
        if (pend.length) {
          return requestApproval(job, ctx.workspaceDir, 'change', pend, { summary: readFixResult(ctx.workspaceDir)?.summary ?? '', files, stat: String(statText).trim().split('\n').at(-1) ?? '' });
        }
      }
    }
    let stat = '';
    try {
      stat = (await workspace.diffStat(worktree, job.target_branch || base)).trim().split('\n').at(-1) ?? '';
    } catch {}
    job = step(job, 'VALIDATED', { note: stat || null, patch: { error: null } });
    if (!publisher) {
      notify(`${job.issue_key}: fix ready`, `Compiled OK on ${branch}. ${stat}`);
      return;
    }
    return publish(job, branch, worktree);
  }

  async function publish(job, branch, worktree) {
    job = step(job, 'PUSHING', { note: branch });
    try {
      const { mrUrl, created } = await publisher.publish({ job, worktree, branch });
      job = step(job, 'MR_DRAFT', { note: created ? 'Draft MR created' : 'Draft MR updated', patch: { mr_url: mrUrl, error: null } });
      notify(`${job.issue_key}: Draft MR ready`, mrUrl);
      if (multiAgent) await postAnalysis(job, branch, worktree);
      if (created && config.jira.commentOnMr !== false) await mrReadyComment(job, branch, worktree, mrUrl);
      const rv = reviewRuns.get(job.id);
      reviewRuns.delete(job.id);
      if (rv) {
        await publisher.note(job, `${BOT_MARK}: pushed an update for the review comments.\n\n**${rv.summary}**\n\n${rv.details}`).catch((err) => logger.warn('job.mr_note_failed', { jobId: job.id, err }));
      }
    } catch (err) {
      if (err?.aborted) throw err;
      fail(job, `push/MR failed: ${String(err?.message ?? err)}. Fix it, then use "Create MR".`);
    }
  }

  // ---------------------------------------------------------------- multi-agent analysis (REVIEWING)
  async function analyze(job, { key, branch, worktree, workspaceDir, signal, sessionId }) {
    job = step(job, 'REVIEWING');
    const tgt = job.target_branch || base;
    const ticketMd = existsSync(path.join(workspaceDir, 'TICKET.md')) ? readFileSync(path.join(workspaceDir, 'TICKET.md'), 'utf8') : '';
    const title = ticketTitle(ticketMd) || key;
    const kind = ticketKind(ticketMd);
    const inv = readEvidence(workspaceDir, 'investigator');
    const dev = readFixResult(workspaceDir);
    const analysis = { startedAt: new Date().toISOString(), investigator: inv, review: { status: 'skipped', rounds: [] }, limitations: [] };

    // 1. Reviewer ⇄ Developer (the reviewer is a separate read-only session: an agent never approves its own work)
    if (agents.enabled('reviewer')) {
      const maxRounds = agents.settings('reviewer').maxRounds ?? 2;
      for (let round = 1; ; round++) {
        const diff = await workspace.diff(worktree, tgt);
        const r = await agents.invoke('reviewer', { job, cwd: worktree, prompt: reviewerPrompt({ title, inv, dev, diff, round, kind }), workspaceDir, signal });
        if (r.status !== 'ok') {
          Object.assign(analysis.review, { status: 'failed', error: r.error });
          break;
        }
        const findings = Array.isArray(r.output.findings) ? r.output.findings : [];
        analysis.review.rounds.push({ round, verdict: r.output.verdict, summary: r.output.summary, challenge: r.output.challenge, findings });
        const blocking = findings.filter((f) => f.severity === 'blocking');
        if (r.output.verdict !== 'changes_requested' || !blocking.length) {
          analysis.review.status = 'approved';
          break;
        }
        if (round >= maxRounds || !sessionId) {
          analysis.review.status = 'unresolved';
          if (!sessionId) analysis.limitations.push('Reviewer findings could not be sent back to the Developer (no live session for this re-run).');
          break;
        }
        const d = await runClaude({ job, cwd: worktree, prompt: reviewFeedbackPrompt({ findings: findings.filter((f) => f.severity !== 'minor'), round }), resumeSessionId: sessionId, n: nextAgentRun(workspaceDir), workspaceDir, signal });
        if (!d.ok || d.status !== 'fixed') {
          analysis.review.status = 'unresolved';
          analysis.limitations.push(`Developer could not apply the review feedback (${d.reason ?? d.status}).`);
          break;
        }
        sessionId = d.sessionId ?? sessionId;
        const c = await commitChanges({ job, worktree, message: `${key}: address AI review (round ${round})\n\n${d.summary}\n\n${d.details}` });
        if (!c.ok && !c.empty) {
          fail(job, c.reason);
          return null;
        }
        if (c.empty) {
          analysis.review.status = 'unresolved';
          analysis.review.developerResponse = `${d.summary}: ${d.details}`;
          break;
        }
        const b = await compile({ worktree, workspaceDir, n: 10 + round, signal });
        if (!b.ok) {
          step(job, 'VALIDATION_FAILED', { patch: { error: `Build failed after applying AI review feedback (round ${round}). Log: ${b.logFile}` } });
          notify(`${key}: build failed`, 'After applying the AI review feedback; see the build log.');
          return null;
        }
      }
    }

    // 2. Risk ∥ Security (independent: one failing never stops the other)
    const [diff, diffStat, files] = await Promise.all([workspace.diff(worktree, tgt), workspace.diffStat(worktree, tgt), workspace.diffFiles(worktree, tgt)]);
    analysis.files = files;
    const settle = async (name, prompt) => (agents.enabled(name) ? agents.invoke(name, { job, cwd: worktree, prompt, workspaceDir, signal }) : { status: 'skipped' });
    const [risk, sec] = await Promise.allSettled([
      settle('risk', riskPrompt({ title, inv, dev, diff, diffStat, review: analysis.review, kind })),
      settle('security', securityPrompt({ diff, files })),
    ]);
    for (const x of [risk, sec]) if (x.status === 'rejected' && x.reason?.aborted) throw x.reason;
    const val = (x) => (x.status === 'fulfilled' ? x.value : { status: 'failed', error: String(x.reason?.message ?? x.reason) });
    analysis.risk = val(risk);
    const sensitive = (config.agents?.security?.sensitivePaths ?? DEFAULT_SENSITIVE).map(toRegex);
    const touchesSensitive = files.some((f) => sensitive.some((re) => re.test(f)));
    analysis.security = { ...val(sec), sensitivePaths: touchesSensitive };
    analysis.security.required = touchesSensitive && analysis.security.status !== 'ok';
    if (analysis.security.required) notify(`${key}: security review required`, 'Security-sensitive change; the Security agent did not complete.');

    // 3. QA (needs the risk level for the scope)
    if (qaRunner && config.validate?.enabled) {
      const qa = await runQa(job, { key, worktree, workspaceDir, signal, sessionId, files, riskLevel: analysis.risk.output?.riskLevel });
      analysis.qa = qa;
      if (qa.abort) return null;
    } else {
      analysis.limitations.push('Automated tests were not run (QA disabled).');
    }

    analysis.headSha = await workspace.revParse(worktree, 'HEAD');
    analysis.finishedAt = new Date().toISOString();
    writeFileSync(path.join(workspaceDir, 'analysis.json'), JSON.stringify(analysis, null, 2));
    const level = analysis.risk.output?.riskLevel;
    jobStore.update(job.id, {}, { note: `analysis: risk ${level ?? 'n/a'}, review ${analysis.review.status}, security ${analysis.security.output?.verdict ?? analysis.security.status}${analysis.qa ? `, tests ${analysis.qa.executed.filter((t) => t.result === 'passed').length}/${analysis.qa.executed.length} passed` : ''}` });
    return jobStore.getJob(job.id);
  }

  async function runQa(job, { key, worktree, workspaceDir, signal, sessionId, files, riskLevel }) {
    const q = { maxClasses: 6, maxFixAttempts: 1, fullSuiteOnRisk: ['HIGH', 'CRITICAL'], testDirs: ['NaukriGulfTests', 'NaukriGulfITTests'], ...config.qa };
    const result = { executed: [], notExecuted: [], selected: [], preExisting: [], regression: false, fixAttempts: 0 };
    return agents.track(job, 'qa', async () => {
      const appDir = path.join(worktree, appSubdir);
      const prefix = appSubdir ? `${appSubdir.replace(/\/+$/, '')}/` : '';
      const changed = files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
      const full = q.fullSuiteOnRisk.includes(riskLevel);
      let only = null;
      if (!full) {
        const picked = selectTests({ changedFiles: changed, tests: discoverTests(appDir, q.testDirs), testDirs: q.testDirs, maxClasses: q.maxClasses });
        result.selected = picked.map((p) => `${p.className} (${p.why})`);
        if (!picked.length) {
          result.notExecuted.push({ what: 'XCTest', reason: 'no existing test class covers the changed code' });
          return result;
        }
        only = picked.map((p) => p.className);
      } else {
        result.selected = [`${q.target} (whole target: risk ${riskLevel})`];
      }
      const derivedData = path.join(config.paths.home, 'DerivedData');
      const shared = config.validate.sharedBuildTree !== false && workspace.syncBuildTree;
      const srcRoot = shared ? path.join(config.paths.home, 'buildtree') : worktree;
      const runOn = async (sha, label) => {
        if (shared) await workspace.syncBuildTree({ repoPath: config.repo.path, buildDir: srcRoot, worktree, signal, sha });
        return qaRunner.runTests({ cwd: path.join(srcRoot, appSubdir), only, logFile: path.join(workspaceDir, `test-${label}.log`), signal, derivedData });
      };
      for (let attempt = 0; ; attempt++) {
        const r = await runOn(undefined, attempt ? `fix${attempt}` : 'change');
        if (r.envError) {
          result.notExecuted.push({ what: only ? only.join(', ') : q.target, reason: `tests could not run: ${r.envError}` });
          return result;
        }
        result.executed = r.results;
        const failing = r.results.filter((t) => t.result === 'failed').map((t) => t.test);
        if (!failing.length) return result;
        // Proof: same tests on the base commit. Fails there too → pre-existing, not caused by this change.
        if (!shared) {
          result.notExecuted.push({ what: 'baseline comparison', reason: 'needs the shared build tree' });
          return result;
        }
        const baseSha = await workspace.revParse(worktree, `origin/${job.target_branch || base}`);
        const b = await runOn(baseSha, 'base');
        await workspace.syncBuildTree({ repoPath: config.repo.path, buildDir: srcRoot, worktree, signal });
        if (b.envError) {
          result.notExecuted.push({ what: 'baseline run on the base branch', reason: b.envError });
          return result;
        }
        const failedOnBase = new Set(b.results.filter((t) => t.result === 'failed').map((t) => t.test));
        result.preExisting = failing.filter((t) => failedOnBase.has(t));
        const regressions = failing.filter((t) => !failedOnBase.has(t));
        result.regression = regressions.length > 0;
        if (!regressions.length || attempt >= q.maxFixAttempts || !sessionId) return result;
        // Self-healing, bounded: the Developer fixes the regression, rebuild, run again.
        result.fixAttempts++;
        const d = await runClaude({ job, cwd: worktree, prompt: testFailurePrompt({ failures: regressions, logTail: r.tail }), resumeSessionId: sessionId, n: nextAgentRun(workspaceDir), workspaceDir, signal });
        if (!d.ok || d.status !== 'fixed') return result;
        const c = await commitChanges({ job, worktree, message: `${key}: fix test regression\n\n${d.summary}\n\n${d.details}` });
        if (!c.ok) return result;
        const bb = await compile({ worktree, workspaceDir, n: 20 + attempt, signal });
        if (!bb.ok) {
          step(job, 'VALIDATION_FAILED', { patch: { error: `Build failed after fixing a test regression. Log: ${bb.logFile}` } });
          return { ...result, abort: true };
        }
      }
    }, {
      summarizeResult: (r) => `${r.executed.filter((t) => t.result === 'passed').length}/${r.executed.length} passed${r.regression ? ', REGRESSION' : ''}${r.notExecuted.length ? `; not run: ${r.notExecuted.map((n) => n.reason).join('; ')}` : ''}`.slice(0, 300),
      isOk: (r) => !r.abort,
    }).catch((err) => {
      if (err?.aborted) throw err;
      return { ...result, notExecuted: [...result.notExecuted, { what: 'XCTest', reason: `QA agent error: ${String(err?.message ?? err).slice(0, 200)}` }] };
    });
  }

  /** 16-section analysis comment on the MR, once per analysed commit (safe on resume/re-publish). */
  async function postAnalysis(job, branch, worktree) {
    try {
      const workspaceDir = path.dirname(worktree);
      const analysis = readAnalysis(workspaceDir);
      if (!analysis?.headSha || analysis.headSha !== (await workspace.revParse(worktree, 'HEAD'))) return;
      const body = buildMrReport({
        key: job.issue_key,
        title: ticketTitle(existsSync(path.join(workspaceDir, 'TICKET.md')) ? readFileSync(path.join(workspaceDir, 'TICKET.md'), 'utf8') : '') || job.issue_key,
        jiraUrl: jira.browseUrl(job.issue_key),
        dev: readFixResult(workspaceDir),
        analysis,
        buildCmd: 'xcodebuild NaukriGulf_Debug (iOS Simulator)',
        branch,
        target: job.target_branch || base,
      });
      const posted = await publisher.noteOnce(job, REPORT_MARK(analysis.headSha), body);
      if (posted) jobStore.update(job.id, {}, { note: 'MR analysis comment posted' });
    } catch (err) {
      logger.warn('job.analysis_comment_failed', { jobId: job.id, err });
    }
  }

  /** Jira comment when a Draft MR is first opened: link, what changed, impact area for QA. Never fails the job. */
  async function mrReadyComment(job, branch, worktree, mrUrl) {
    try {
      const r = readFixResult(path.dirname(worktree));
      const text = [
        `Draft MR ready for review: ${mrUrl}`,
        r?.summary ? `Change: ${r.summary}` : null,
        ...(() => {
          const lines = jiraRiskLines(readAnalysis(path.dirname(worktree)));
          const block = lines.length ? lines : impactLines(r?.impact);
          return block.length ? ['', ...block] : [];
        })(),
        '',
        `${BOT_MARK} (automated)`,
      ].filter((l) => l !== null);
      await jira.addComment(job.issue_key, text.join('\n'));
      jobStore.update(job.id, {}, { note: 'Jira comment posted (Draft MR + impact area)' });
    } catch (err) {
      logger.warn('job.jira_comment_failed', { jobId: job.id, issueKey: job.issue_key, err });
    }
  }

  async function tick() {
    if (busy || stopped || killSwitch?.isActive()) return;
    const job = jobStore.nextQueued();
    if (!job) return;
    busy = true;
    ctrl = new AbortController();
    const killWatch = setTimer(() => killSwitch?.isActive() && ctrl.abort(), 5_000);
    try {
      await processJob(job, ctrl.signal);
    } catch (err) {
      const current = safeGet(job.id);
      if (!current || !TRANSIENT_STATES.includes(current.state)) {
        logger.error('job.error_after_exit', { jobId: job.id, err });
      } else if (err?.aborted || ctrl.signal.aborted) {
        safeTransition(job.id, 'INTERRUPTED', { note: 'stopped (kill switch or shutdown)' });
      } else {
        logger.error('job.error', { jobId: job.id, issueKey: job.issue_key, err });
        safeTransition(job.id, 'FAILED', { patch: { error: String(err?.message ?? err).slice(0, 1000) } });
        notify(`${job.issue_key}: failed`, String(err?.message ?? err).slice(0, 120));
      }
    } finally {
      clearTimer(killWatch);
      busy = false;
      ctrl = null;
    }
  }

  function safeGet(id) {
    try {
      return jobStore.getJob(id);
    } catch {
      return null;
    }
  }
  function safeTransition(id, to, extra) {
    try {
      const j = jobStore.transition(id, to, extra);
      logger.info('job.state', { jobId: id, issueKey: j.issue_key, state: to });
    } catch (err) {
      logger.warn('job.transition_failed', { jobId: id, to, err });
    }
  }

  return {
    tick,
    publishes: Boolean(publisher),
    isBusy: () => busy,
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setTimer(() => tick().catch((err) => logger.error('runner.tick_error', { err })), agent.pollSec * 1000);
      timer?.unref?.();
      logger.info('runner.started', { pollSec: agent.pollSec, base });
    },
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
      ctrl?.abort();
    },
  };
}
