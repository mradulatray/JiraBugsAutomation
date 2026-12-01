// Phases 7-10: after the Draft MR exists, follow it on GitLab and finish the job.
//   MR_DRAFT ⇄ CHANGES_REQUESTED   open review threads (feature 6: Claude fixes them on request / automatically)
//   → MERGED                        then post-merge steps, each retried up to MAX_TRIES:
//        beta    tag vX.Y.N-beta1 on the merge commit → Jenkins debug build → Firebase (postMerge.betaBuild)
//        comment Jira comment with the MR link                                (postMerge.jiraComment)
//        transition  move the Jira issue to a status                          (postMerge.jiraTransition)
//        cleanup remove the worktree + local bugfix/ branch                   (postMerge.cleanup)
//   → MR_CLOSED                     closed without merge: cleanup only
// Merging itself stays a human action in GitLab; this module only observes it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { mrIid } from './publisher.js';
import { impactLines, readFixResult } from '../agent-runner/claudeAgent.js';
import { configuredAnswers, deriveDateAnswers, deriveSecurityAnswers } from './securityAnswers.js';
import { jiraRiskLines, readAnalysis } from '../agent-runner/report.js';
import { TERMINAL_STATES } from '../queue/stateMachine.js';

export const BOT_MARK = '🤖 ngauto';
export const WATCHED_STATES = ['MR_DRAFT', 'CHANGES_REQUESTED'];
export const CLEANABLE_STATES = ['CANCELLED', 'MR_CLOSED', 'MERGED', 'FAILED', 'VALIDATION_FAILED', 'INTERRUPTED', 'NEEDS_INFO'];
const MAX_TRIES = 5;
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)-(beta1|alpha1|rc1)$/;

/** Unresolved review threads on an MR, without system notes and without ngauto's own notes. */
export function openThreads(discussions) {
  const out = [];
  for (const d of discussions ?? []) {
    const notes = (d.notes ?? []).filter((n) => !n.system);
    const resolvable = notes.filter((n) => n.resolvable);
    if (!resolvable.length || resolvable.every((n) => n.resolved)) continue;
    const human = notes.filter((n) => !String(n.body ?? '').startsWith(BOT_MARK));
    if (!human.length) continue;
    const pos = notes[0].position;
    out.push({
      id: String(d.id),
      file: pos?.new_path ?? pos?.old_path ?? null,
      line: pos?.new_line ?? pos?.old_line ?? null,
      notes: human.map((n) => ({ id: Number(n.id), author: n.author?.username ?? '?', body: String(n.body ?? '').slice(0, 4000), at: n.created_at })),
      maxNoteId: Math.max(...human.map((n) => Number(n.id) || 0)),
    });
  }
  return out;
}

export function reviewMarkdown(threads, extra = '') {
  const parts = ['## Review comments on the merge request'];
  threads.forEach((t, i) => {
    parts.push(`\n### ${i + 1}. ${t.file ? `${t.file}${t.line ? ` line ${t.line}` : ''}` : 'General comment'}`);
    for (const n of t.notes) parts.push(`- @${n.author}: ${n.body.replace(/\n/g, '\n  ')}`);
  });
  if (!threads.length) parts.push('\n(no open threads)');
  if (extra.trim()) parts.push('\n## Extra instructions from the developer\n', extra.trim().slice(0, 8000));
  return parts.join('\n');
}

/**
 * Next free `vX.Y.N-beta1`. X.Y = configured, else the version of the most recent release tag
 * (`tagNames` newest first - not the numerically highest: stray tags like v921.x exist);
 * N = highest build number of X.Y across all tag types + 1.
 */
export function nextBetaTag(tagNames, marketingVersion = '') {
  const parsed = tagNames.map((n) => TAG_RE.exec(n)).filter(Boolean).map((m) => ({ major: +m[1], minor: +m[2], build: +m[3] }));
  let ver = marketingVersion;
  if (!ver) {
    const newest = parsed[0];
    if (!newest) throw new Error('No vX.Y.N-(beta1|alpha1|rc1) tags found; set postMerge.betaBuild.marketingVersion');
    ver = `${newest.major}.${newest.minor}`;
  }
  if (!/^\d+\.\d+$/.test(ver)) throw new Error(`Bad marketing version "${ver}" (expected X.Y)`);
  const max = Math.max(0, ...parsed.filter((p) => `${p.major}.${p.minor}` === ver).map((p) => p.build));
  return `v${ver}.${max + 1}-beta1`;
}

export function createMrWatcher({ config, gitlab, jira, jobStore, workspace, logger, notify = () => {}, killSwitch, setTimer = setInterval, clearTimer = clearInterval }) {
  const pm = { jiraComment: true, jiraTransition: '', jiraTransitionVia: [], jiraResolution: '', cleanup: true, ...config.postMerge };
  const beta = { auto: false, marketingVersion: '', ...config.postMerge?.betaBuild };
  const review = { autoFix: false, ...config.review };
  const watch = { intervalSec: 180, ...config.gitlab.watch };
  const target = config.gitlab.defaultTargetBranch;
  const wsDir = (key) => path.join(config.paths.workspaces, key);
  let timer = null;
  let running = false;

  const readPM = (job) => {
    try {
      return JSON.parse(job.post_merge || '{}');
    } catch {
      return {};
    }
  };
  const savePM = (job, s, note = null) => jobStore.update(job.id, { post_merge: JSON.stringify(s) }, { note });
  const step = (job, to, extra) => {
    const j = jobStore.transition(job.id, to, extra);
    logger.info('job.state', { jobId: job.id, issueKey: job.issue_key, state: to, note: extra?.note });
    return j;
  };

  function writeReview(job, threads, extra = '') {
    const dir = wsDir(job.issue_key);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, 'review.json'), JSON.stringify({ updatedAt: new Date().toISOString(), threads }));
    writeFileSync(path.join(dir, 'review-comments.md'), reviewMarkdown(threads, extra));
  }

  function readReview(key) {
    try {
      return JSON.parse(readFileSync(path.join(wsDir(key), 'review.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  const memoryOn = Boolean(config.agents?.enabled);
  const enabledSteps = () => [beta.auto && 'beta', pm.jiraComment && 'comment', pm.jiraTransition && 'transition', memoryOn && 'memory', pm.cleanup && 'cleanup'].filter(Boolean);
  const pendingSteps = (s) => enabledSteps().filter((n) => !s.steps?.[n]?.ok && (s.steps?.[n]?.tries ?? 0) < MAX_TRIES);

  // ---- open MR -------------------------------------------------------------------------
  async function syncOpen(job) {
    const iid = mrIid(job.mr_url);
    if (!iid) return;
    const mr = await gitlab.getMr(iid);
    const fresh = jobStore.getJob(job.id);
    if (!WATCHED_STATES.includes(fresh?.state)) return; // the user acted meanwhile

    if (mr.state === 'merged') {
      const j = step(fresh, 'MERGED', { note: `MR !${iid} merged${mr.merged_by?.username ? ` by ${mr.merged_by.username}` : ''}`, patch: { error: null } });
      savePM(j, { mergeSha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha, mergedAt: mr.merged_at, targetBranch: mr.target_branch ?? job.target_branch, mrTitle: mr.title, mrUrl: mr.web_url ?? job.mr_url, steps: {} });
      notify(`${job.issue_key}: merged`, `MR !${iid} merged into ${mr.target_branch ?? target}`);
      return runPostMerge(jobStore.getJob(job.id));
    }
    if (mr.state === 'closed') {
      const j = step(fresh, 'MR_CLOSED', { note: `MR !${iid} closed without merge` });
      notify(`${job.issue_key}: MR closed`, `MR !${iid} was closed without merging`);
      if (memoryOn) {
        try {
          jobStore.update(j.id, {}, { note: remember(j, 'failed_approach') });
        } catch (err) {
          logger.warn('watch.memory_failed', { jobId: j.id, err });
        }
      }
      if (pm.cleanup) await cleanup(j).catch((err) => logger.warn('watch.cleanup_failed', { jobId: j.id, err }));
      return;
    }
    if (mr.state !== 'opened') return;

    const threads = openThreads(await gitlab.mrDiscussions(iid));
    writeReview(fresh, threads);
    const seen = Number(fresh.review_note_id) || 0;
    const newest = Math.max(seen, ...threads.map((t) => t.maxNoteId));
    const hasNew = threads.some((t) => t.maxNoteId > seen);
    if (hasNew) {
      const j = fresh.state === 'MR_DRAFT'
        ? step(fresh, 'CHANGES_REQUESTED', { note: `${threads.length} open review thread(s) on MR !${iid}`, patch: { review_note_id: newest } })
        : jobStore.update(fresh.id, { review_note_id: newest }, { note: 'new review comments' });
      notify(`${job.issue_key}: review comments`, `${threads.length} open thread(s) on MR !${iid}`);
      if (review.autoFix) await queueReviewFix(j, '', { threads });
    } else if (fresh.state === 'CHANGES_REQUESTED' && !threads.length) {
      step(fresh, 'MR_DRAFT', { note: 'all review threads resolved', patch: { error: null } });
    }
  }

  /** Re-queue the job so the runner lets Claude address the open review threads (+ optional instructions). */
  async function queueReviewFix(job, extra = '', { threads } = {}) {
    if (!WATCHED_STATES.includes(job.state)) throw new Error(`Cannot fix review comments in state ${job.state}`);
    const iid = mrIid(job.mr_url);
    if (!iid) throw new Error('Job has no merge request');
    threads ??= openThreads(await gitlab.mrDiscussions(iid));
    if (!threads.length && !extra.trim()) throw new Error('No open review threads on the MR (add instructions to run anyway)');
    writeReview(job, threads, extra);
    const newest = Math.max(Number(job.review_note_id) || 0, ...threads.map((t) => t.maxNoteId));
    const j = step(job, 'QUEUED', { note: 'review', patch: { review_note_id: newest, error: null } });
    logger.info('watch.review_queued', { jobId: job.id, issueKey: job.issue_key, threads: threads.length });
    return j;
  }

  // ---- merged -------------------------------------------------------------------------
  async function doStep(job, s, name, fn) {
    const prev = s.steps[name] ?? {};
    try {
      const msg = await fn();
      s.steps[name] = { ok: true, msg, at: new Date().toISOString() };
      savePM(job, s, msg);
      logger.info('watch.post_merge', { jobId: job.id, issueKey: job.issue_key, step: name, msg });
    } catch (err) {
      const error = String(err?.message ?? err).slice(0, 400);
      s.steps[name] = { ok: false, error, tries: (prev.tries ?? 0) + 1, at: new Date().toISOString() };
      savePM(job, s, s.steps[name].tries === 1 ? `${name} failed: ${error}` : null);
      logger.warn('watch.post_merge_failed', { jobId: job.id, issueKey: job.issue_key, step: name, tries: s.steps[name].tries, err });
      if (s.steps[name].tries === MAX_TRIES) notify(`${job.issue_key}: ${name} failed`, error.slice(0, 120));
    }
  }

  // One post-merge run per job at a time: the watcher tick and the portal's "Retry failed steps" must never
  // walk the Jira workflow in parallel (each would undo the other's progress). A second caller waits for the first.
  const pmRuns = new Map();
  function runPostMerge(job) {
    if (pmRuns.has(job.id)) return pmRuns.get(job.id);
    const p = runPostMergeNow(job).finally(() => pmRuns.delete(job.id));
    pmRuns.set(job.id, p);
    return p;
  }

  async function runPostMergeNow(job) {
    const s = readPM(job);
    s.steps ??= {};
    const todo = pendingSteps(s);
    if (todo.includes('beta')) await doStep(job, s, 'beta', () => createBeta(job, s)); // first, so the Jira comment can name the tag
    if (todo.includes('comment')) await doStep(job, s, 'comment', () => mergeComment(job, s));
    if (todo.includes('transition')) {
      await doStep(job, s, 'transition', async () => {
        // The NGBUGS/NGRES workflow refuses "Start [In Dev]" until Work Category is set: fill the default if empty.
        let prefix = '';
        const wc = pm.workCategory;
        if (wc?.field && wc?.value) {
          const w = await jira.setOptionIfEmpty(job.issue_key, wc.field, { value: wc.value, child: wc.child });
          if (w.set) prefix = `Work Category set to ${w.current}; `;
        }
        const fill = wc?.field && wc?.value ? { [wc.field]: wc.child ? { value: wc.value, child: { value: wc.child } } : { value: wc.value } } : {};
        s.transitionVisited ??= []; // kept across retries: a retry never walks back to a status it already left
        const answers = [
          ...deriveSecurityAnswers(readAnalysis(wsDir(job.issue_key))),
          ...deriveDateAnswers({ startedAt: job.created_at, mergedAt: s.mergedAt }),
          ...configuredAnswers(pm.jiraFieldDefaults),
        ];
        s.transitionAnswered ??= []; // every field filled across all steps/retries, reported once at the end
        const r = await jira.transitionTo(job.issue_key, pm.jiraTransition, { via: pm.jiraTransitionVia ?? [], resolution: pm.jiraResolution ?? '', fill, answers, visited: s.transitionVisited, answered: s.transitionAnswered, ...(pm.jiraTransitionAvoid ? { avoid: pm.jiraTransitionAvoid } : {}) });
        if (r.done && s.transitionAnswered.length) {
          // the workflow asked for fields on the way: say what was filled and why
          const text = ['Fields Jira required on the way (filled from the merged change):', ...s.transitionAnswered.map((a) => `- ${a.name} ${a.value} — ${a.reason}`), '', `${BOT_MARK} (automated)`].join('\n');
          await jira.addComment(job.issue_key, text).catch((err) => logger.warn('watch.checklist_comment_failed', { jobId: job.id, err }));
        }
        if (r.done) notify(`${job.issue_key}: Jira status ${r.to}`, `${[r.from, ...r.path].join(' → ')}`);
        return prefix + (r.done ? `Jira status: ${[r.from, ...r.path].join(' → ')}` : `Jira status already ${r.to}`);
      });
    }
    if (todo.includes('memory')) await doStep(job, s, 'memory', () => remember(job, 'fix', s));
    if (todo.includes('cleanup')) await doStep(job, s, 'cleanup', () => cleanupWork(job));
  }

  /** Memory: merged fix = verified knowledge; MR closed unmerged = failed approach (unverified). Once per job. */
  function remember(job, kind, s = {}) {
    if (jobStore.hasKnowledge(kind, job.id)) return 'Memory already recorded';
    const ws = wsDir(job.issue_key);
    const r = readFixResult(ws);
    const a = readAnalysis(ws);
    const risk = a?.risk?.output;
    jobStore.addKnowledge({
      kind,
      issueKey: job.issue_key,
      title: `${job.issue_key}: ${r?.summary ?? String(s.mrTitle ?? '').replace(/^Draft:\s*/, '')}`,
      body: [a?.investigator?.rootCause ? `Root cause: ${a.investigator.rootCause}` : null, r?.details, risk ? `Risk ${risk.riskLevel}: ${risk.justification}` : null, kind === 'failed_approach' ? 'MR was closed without merging - this approach was rejected.' : null].filter(Boolean).join('\n'),
      files: a?.files ?? [],
      sourceJob: job.id,
      verified: kind === 'fix',
    });
    return kind === 'fix' ? 'Fix stored in memory' : 'Rejected approach stored in memory';
  }

  async function createBeta(job, s) {
    if (!s.mergeSha) throw new Error('merge commit unknown');
    const ver = beta.marketingVersion;
    const names = (await gitlab.listTags(ver ? `v${ver}.` : 'v')).map((t) => t.name);
    let name = nextBetaTag(names, ver);
    const message = `${BOT_MARK}: debug build for ${job.issue_key} (MR !${mrIid(job.mr_url)})`;
    try {
      await gitlab.createTag({ name, ref: s.mergeSha, message });
    } catch (err) {
      if (!/already exists/i.test(err.message)) throw err;
      name = name.replace(/\.(\d+)-beta1$/, (_, n) => `.${Number(n) + 1}-beta1`); // raced with someone else's tag
      await gitlab.createTag({ name, ref: s.mergeSha, message });
    }
    s.betaTag = name;
    notify(`${job.issue_key}: debug build started`, `${name} → Jenkins → Firebase`);
    return `Tag ${name} created on ${s.mergeSha.slice(0, 9)} → Jenkins debug build (Firebase)`;
  }

  function mergeComment(job, s) {
    const change = String(s.mrTitle ?? '').replace(/^(Draft:\s*)?/i, '').replace(new RegExp(`^${job.issue_key}:\\s*`), '');
    const lines = [
      `Merged into ${s.targetBranch ?? job.target_branch ?? target}: ${s.mrUrl ?? job.mr_url}`,
      change ? `Change: ${change}` : null,
      s.betaTag ? `Debug build: ${s.betaTag}` : null,
      ...(() => {
        const risk = jiraRiskLines(readAnalysis(wsDir(job.issue_key)));
        const block = risk.length ? risk : impactLines(readFixResult(wsDir(job.issue_key))?.impact);
        return block.length ? ['', ...block] : [];
      })(),
      '',
      `${BOT_MARK} (automated)`,
    ].filter((l) => l !== null);
    return jira.addComment(job.issue_key, lines.join('\n')).then(() => 'Jira comment posted');
  }

  async function cleanupWork(job) {
    const other = jobStore.listJobs(500).find((j) => j.issue_key === job.issue_key && j.id !== job.id && !TERMINAL_STATES.includes(j.state));
    if (other) return `Cleanup skipped: job #${other.id} still uses ${job.issue_key}'s workspace`;
    const r = await workspace.cleanup({ repoPath: config.repo.path, workspaceDir: wsDir(job.issue_key), branch: job.branch });
    const parts = [r.removedWorktree ? 'worktree removed' : 'no worktree', r.deletedBranch ? 'local branch deleted' : r.branchKept ? `branch kept (${r.branchKept})` : 'no local branch'];
    return `Cleaned up: ${parts.join(', ')}`;
  }

  // ---- manual actions (portal) --------------------------------------------------------
  async function betaBuild(job) {
    if (job.state !== 'MERGED') throw new Error('A debug build can only be started after the MR is merged');
    const s = readPM(job);
    s.steps ??= {};
    if (s.steps.beta?.ok) throw new Error(`Already started: ${s.betaTag}`);
    s.steps.beta = { tries: 0 };
    await doStep(job, s, 'beta', () => createBeta(job, s));
    if (!s.steps.beta.ok) throw new Error(s.steps.beta.error);
    if (s.steps.comment?.ok) await jira.addComment(job.issue_key, `Debug build started: tag ${s.betaTag} (Jenkins → Firebase App Distribution)\n\n${BOT_MARK} (automated)`).catch((err) => logger.warn('watch.beta_comment_failed', { err }));
    return s.betaTag;
  }

  async function cleanup(job) {
    if (!CLEANABLE_STATES.includes(job.state)) throw new Error(`Cannot clean up a job in state ${job.state}`);
    if (job.state === 'MERGED') {
      const s = readPM(job);
      s.steps ??= {};
      s.steps.cleanup = { tries: 0 };
      await doStep(job, s, 'cleanup', () => cleanupWork(job));
      if (!s.steps.cleanup.ok) throw new Error(s.steps.cleanup.error);
      return s.steps.cleanup.msg;
    }
    const msg = await cleanupWork(job);
    jobStore.update(job.id, {}, { note: msg });
    return msg;
  }

  /** Retry post-merge steps that gave up (portal button). */
  async function retryPostMerge(job) {
    if (job.state !== 'MERGED') throw new Error('Job is not merged');
    const s = readPM(job);
    for (const n of Object.keys(s.steps ?? {})) if (!s.steps[n].ok) s.steps[n].tries = 0;
    s.transitionVisited = []; // a manual retry walks forward from wherever the ticket is now (answers already given are kept)
    savePM(job, s);
    await runPostMerge(jobStore.getJob(job.id));
  }

  async function tick() {
    if (running || killSwitch?.isActive()) return;
    running = true;
    try {
      const seen = new Set(); // a job merged in this tick already ran its steps; failures wait for the next tick
      for (const job of jobStore.listByStates(WATCHED_STATES)) {
        seen.add(job.id);
        await syncOpen(job).catch((err) => logger.warn('watch.sync_failed', { jobId: job.id, issueKey: job.issue_key, err }));
      }
      for (const job of jobStore.listByStates(['MERGED'])) {
        if (!seen.has(job.id) && pendingSteps(readPM(job)).length) await runPostMerge(job);
      }
    } finally {
      running = false;
    }
  }

  return {
    tick,
    queueReviewFix,
    betaBuild,
    cleanup,
    retryPostMerge,
    readReview,
    readPostMerge: readPM,
    betaAuto: beta.auto,
    start() {
      if (timer) return;
      const run = () => tick().catch((err) => logger.error('watch.tick_error', { err }));
      setTimeout(run, 10_000).unref?.();
      timer = setTimer(run, watch.intervalSec * 1000);
      timer?.unref?.();
      logger.info('watch.started', { intervalSec: watch.intervalSec, betaAuto: beta.auto, reviewAutoFix: review.autoFix, jiraTransition: pm.jiraTransition || null });
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

/** True when the workspace still has an issue worktree (portal: show "Clean up"). */
export function hasWorktree(workspacesDir, key) {
  return existsSync(path.join(workspacesDir, key, 'repo'));
}

/** Next unused agent-N.json number in a workspace (review runs must not overwrite history). */
export function nextAgentRun(workspaceDir) {
  if (!existsSync(workspaceDir)) return 1;
  const ns = readdirSync(workspaceDir).map((f) => /^agent-(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number);
  return Math.max(0, ...ns) + 1;
}
