// Phase 5: consumes QUEUED jobs one at a time.
//   QUEUED → FETCHING (TICKET.md + worktree) → ANALYZING (Claude) → IMPLEMENTING (commit)
//          → VALIDATING (xcodebuild; up to maxFixAttempts Claude retries on compile errors) → VALIDATED
// Exits: NEEDS_INFO (agent asked a question / changed nothing), VALIDATION_FAILED, FAILED, INTERRUPTED.
// Phase 6 (optional `publisher`): VALIDATED → PUSHING → MR_DRAFT (push branch + GitLab Draft MR).
// Re-queue modes (note on the QUEUED event): 'rebuild' = reuse the existing fix, only compile (+ publish);
// 'publish' = only push + MR. Both skip Claude and keep the existing commit(s).
// 'review' (queued by the MR watcher/portal) = Claude addresses the MR review threads in review-comments.md
// on the existing branch, then compile + push (the open MR is updated) + a note on the MR.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { childEnv, run as defaultRun } from './exec.js';
import { createWorkspace } from './workspace.js';
import { claudeArgs, formatImpact, initialPrompt, parseClaudeOutput, readFixResult, retryPrompt, reviewPrompt, saveFixResult } from './claudeAgent.js';
import { BOT_MARK, nextAgentRun } from '../gitlab-integration/mrWatcher.js';
import { writeTicket } from '../jira-integration/ticketBuilder.js';
import { TRANSIENT_STATES } from '../queue/stateMachine.js';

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
}) {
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
    if (r.aborted) throw Object.assign(new Error('aborted'), { aborted: true });
    if (r.timedOut) return { ok: false, reason: `agent_timeout_${agent.timeoutMin}m` };
    const parsed = parseClaudeOutput(r.stdout);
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
    let job = step(queued, 'FETCHING');

    const ticketFile = await writeTicket({ jira, config, issueKey: key });
    const ticketMarkdown = readFileSync(ticketFile, 'utf8');
    const issue = await jira.getIssue(key, { fields: ['summary'] });
    const { worktree, branch } = await workspace.prepare({ repoPath: config.repo.path, workspaceDir, issueKey: key, summary: issue?.fields?.summary, base, signal });

    job = step(job, 'ANALYZING', { patch: { branch, target_branch: base }, note: branch });
    notify(`${key}: fixing`, `Claude is working on ${branch}`);
    const res = await runClaude({ job, cwd: worktree, prompt: initialPrompt({ ticketMarkdown, appSubdir }), n: 1, workspaceDir, signal });
    if (!res.ok) return fail(job, `agent run failed: ${res.reason}`);
    if (res.status === 'needs_info') return needsInfo(job, res.question || 'Agent needs more information (no question given).');

    const c = await commitChanges({ job, worktree, message: `${key}: ${res.summary || 'automated fix'}\n\n${res.details}\n\nAutomated fix by ng-automation (Claude Code).\nJira: ${jira.browseUrl(key)}` });
    if (!c.ok) return c.empty ? needsInfo(job, 'Agent reported a fix but changed no files.') : fail(job, c.reason);
    saveFixResult(workspaceDir, res);
    job = step(job, 'IMPLEMENTING', { note: res.summary });

    if (!config.validate?.enabled) {
      job = step(job, 'VALIDATING', { note: 'compile check disabled' });
      return done(job, branch, worktree);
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
    if (!config.validate?.enabled) return done(step(job, 'VALIDATING', { note: 'compile check disabled' }), queued.branch, worktree);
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
      if (b.ok) return done(job, branch, worktree);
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

  function needsInfo(job, question) {
    step(job, 'NEEDS_INFO', { patch: { error: question.slice(0, 1000) } });
    notify(`${job.issue_key}: needs info`, question.slice(0, 120));
  }

  async function done(job, branch, worktree) {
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

  /** Jira comment when a Draft MR is first opened: link, what changed, impact area for QA. Never fails the job. */
  async function mrReadyComment(job, branch, worktree, mrUrl) {
    try {
      const r = readFixResult(path.dirname(worktree));
      const impact = formatImpact(r?.impact);
      const text = [
        `Draft merge request ready for review: ${mrUrl}`,
        `Branch: ${branch} → ${job.target_branch || base}`,
        '',
        r ? `What changed: ${r.summary}` : null,
        r?.details || null,
        ...(impact.length ? ['', 'Impact area:', ...impact] : []),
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
