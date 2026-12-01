// Local portal: http://127.0.0.1:8787/  (this Mac only)
// - refused when it arrives via the tunnel (proxy header) or with a non-loopback Host (DNS rebinding)
// - state-changing calls need the custom x-ngauto-ui header (forces a CORS preflight we never
//   answer, so other websites open in the browser cannot trigger them) and a same-origin Origin
import express from 'express';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseClaudeOutput } from '../agent-runner/claudeAgent.js';
import { TRANSIENT_STATES } from '../queue/stateMachine.js';
import { CLEANABLE_STATES, WATCHED_STATES } from '../gitlab-integration/mrWatcher.js';
import { readAnalysis } from '../agent-runner/report.js';
import { mountTicketRoutes } from '../ticket-creator/routes.js';
import { APPROVED_PLAN_NOTE, approveRequest, CATEGORIES, INSTRUCTIONS_NOTE, readApproval, rejectRequest } from '../agent-runner/approval.js';

const execFileAsync = promisify(execFile);
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'index.html');
const RETRYABLE = ['NEEDS_INFO', 'NEEDS_APPROVAL', 'FAILED', 'VALIDATION_FAILED', 'INTERRUPTED', 'VALIDATED'];
const CANCELLABLE = ['QUEUED', 'NEEDS_INFO', 'NEEDS_APPROVAL', 'FAILED', 'VALIDATION_FAILED', 'INTERRUPTED', 'VALIDATED', 'MR_DRAFT', 'CHANGES_REQUESTED'];
// rebuild/publish reuse the existing fix (no Claude run); need a branch with commits in the worktree
const REBUILDABLE = ['VALIDATION_FAILED', 'FAILED', 'INTERRUPTED', 'VALIDATED', 'MR_DRAFT'];
const PUBLISHABLE = ['VALIDATED', 'FAILED', 'MR_DRAFT'];

function latestFile(dir, prefix) {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.startsWith(prefix)).map((f) => path.join(dir, f));
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

function tail(file, maxBytes) {
  if (!file) return '';
  const buf = readFileSync(file);
  return buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8');
}

export function mountDashboard(app, { config, jobStore, jira, killSwitch, runner, watcher = null, logger, mrEnabled = false, notify = () => {}, ticketDeps = {} }) {
  const proxyHeader = config.server.trustProxyHeader;
  const base = config.gitlab.defaultTargetBranch;
  const wsDir = (key) => path.join(config.paths.workspaces, key);

  function localOnly(req, res, next) {
    const host = req.get('host') ?? '';
    const port = req.socket.localPort;
    const hostOk = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
    if (!LOOPBACK.has(req.socket.remoteAddress) || (proxyHeader && req.get(proxyHeader)) || !hostOk) return res.status(404).end();
    if (req.method !== 'GET') {
      const origin = req.get('origin');
      if (req.get('x-ngauto-ui') !== '1' || (origin && origin !== `http://${host}`)) return res.status(403).end();
    }
    res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    next();
  }

  const r = express.Router();
  r.use(localOnly);
  r.use(express.json({ limit: '64kb' }));

  r.get('/', (req, res) => {
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'");
    res.type('html').send(readFileSync(PAGE));
  });

  // Newest usable verdict; a later failed run (API/budget error) must not hide an earlier fix.
  function agentResult(key) {
    const dir = wsDir(key);
    if (!existsSync(dir)) return null;
    const files = readdirSync(dir).filter((f) => f.startsWith('agent-')).map((f) => path.join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    let lastRunError = null;
    for (const [i, f] of files.entries()) {
      const p = parseClaudeOutput(tail(f, 400_000));
      if (p.ok) return { status: p.status, summary: p.summary, details: p.details, question: p.question, impact: p.impact ?? null, lastRunError };
      if (i === 0) lastRunError = p.reason;
    }
    return lastRunError ? { error: lastRunError } : null;
  }

  /** Compact multi-agent analysis for the portal (risk, impact, review, security, tests). */
  function analysisView(job) {
    const a = readAnalysis(wsDir(job.issue_key));
    if (!a) return null;
    const risk = a.risk?.status === 'ok' ? a.risk.output : null;
    const lastReview = a.review?.rounds?.at(-1);
    const areas = (xs) => (xs ?? []).slice(0, 8).map((x) => ({ area: x.area, reason: x.reason }));
    return {
      headSha: a.headSha,
      risk: risk ? { level: risk.riskLevel, justification: risk.justification, direct: areas(risk.direct), indirect: areas(risk.indirect), potential: areas(risk.potential), qaTestCases: (risk.qaTestCases ?? []).slice(0, 8) } : { level: null, error: a.risk?.error ?? a.risk?.status },
      review: { status: a.review?.status, rounds: a.review?.rounds?.length ?? 0, open: (lastReview?.findings ?? []).filter((f) => f.severity !== 'minor').slice(0, 8), error: a.review?.error },
      security: { status: a.security?.status, verdict: a.security?.output?.verdict ?? null, required: Boolean(a.security?.required), findings: (a.security?.output?.findings ?? []).slice(0, 6), error: a.security?.error },
      qa: a.qa ? { executed: a.qa.executed?.length ?? 0, passed: a.qa.executed?.filter((t) => t.result === 'passed').length ?? 0, failed: (a.qa.executed ?? []).filter((t) => t.result === 'failed').map((t) => t.test).slice(0, 10), preExisting: a.qa.preExisting ?? [], regression: Boolean(a.qa.regression), notExecuted: a.qa.notExecuted ?? [], selected: a.qa.selected ?? [] } : null,
      limitations: a.limitations ?? [],
    };
  }

  function view(job, { full = false } = {}) {
    const v = {
      id: job.id,
      key: job.issue_key,
      state: job.state,
      running: TRANSIENT_STATES.includes(job.state),
      branch: job.branch,
      target: job.target_branch,
      mrUrl: job.mr_url,
      info: job.error,
      attempts: job.attempts,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      jiraUrl: jira?.browseUrl(job.issue_key) ?? null,
      canRetry: RETRYABLE.includes(job.state),
      canCancel: CANCELLABLE.includes(job.state),
      canAnswer: RETRYABLE.includes(job.state) && job.state !== 'NEEDS_APPROVAL' && Boolean(jira),
    };
    const hasFix = Boolean(job.branch) && existsSync(path.join(wsDir(job.issue_key), 'repo'));
    v.canRebuild = hasFix && REBUILDABLE.includes(job.state);
    v.canPublish = hasFix && mrEnabled && PUBLISHABLE.includes(job.state);
    const ticket = path.join(wsDir(job.issue_key), 'TICKET.md');
    if (existsSync(ticket)) v.title = /^## Summary\n+(.+)$/m.exec(readFileSync(ticket, 'utf8'))?.[1]?.slice(0, 200) ?? null;
    v.agent = agentResult(job.issue_key);
    // MR follow-up (watcher): open review threads, post-merge steps
    if (watcher && WATCHED_STATES.includes(job.state)) {
      const rv = watcher.readReview(job.issue_key);
      v.review = rv ? { updatedAt: rv.updatedAt, threads: rv.threads.slice(0, 20).map((t) => ({ file: t.file, line: t.line, notes: t.notes.slice(-3).map((n) => ({ author: n.author, body: n.body.slice(0, 500) })) })), count: rv.threads.length } : null;
      v.canFixReview = hasFix && Boolean(job.mr_url) && (job.state === 'CHANGES_REQUESTED' || (v.review?.count ?? 0) > 0);
    }
    if (job.state === 'MERGED' && watcher) {
      const pm = watcher.readPostMerge(job);
      v.postMerge = { betaTag: pm.betaTag ?? null, mergeSha: pm.mergeSha ?? null, steps: pm.steps ?? {} };
      v.canBeta = !pm.steps?.beta?.ok;
      v.canRetryPostMerge = Object.values(pm.steps ?? {}).some((x) => !x.ok);
    }
    v.canCleanup = Boolean(watcher) && CLEANABLE_STATES.includes(job.state) && existsSync(path.join(wsDir(job.issue_key), 'repo'));
    v.analysis = analysisView(job);
    if (job.state === 'NEEDS_APPROVAL') {
      const req = readApproval(wsDir(job.issue_key)).request;
      v.approval = req ? {
        stage: req.stage,
        reasons: req.reasons.map((r) => ({ category: CATEGORIES[r.category] ?? r.category, text: r.text })),
        summary: String(req.summary ?? '').slice(0, 600),
        plan: (req.plan ?? []).slice(0, 12).map((x) => String(x).slice(0, 300)),
        files: (req.files ?? []).slice(0, 25),
        stat: req.stat ?? null,
      } : null;
      v.canApprove = Boolean(req);
    }
    if (full) {
      v.agentRuns = jobStore.agentRuns ? jobStore.agentRuns(job.id) : [];
      v.events = jobStore.jobEvents(job.id);
      v.ticket = existsSync(ticket) ? readFileSync(ticket, 'utf8').slice(0, 60_000) : null;
      if (job.state === 'VALIDATING' || job.state === 'VALIDATION_FAILED') {
        v.buildTail = tail(latestFile(wsDir(job.issue_key), 'build-'), 6_000).split('\n').slice(-40).join('\n');
      }
    }
    return v;
  }

  r.get('/api/status', (req, res) => {
    res.json({ killed: killSwitch.isActive(), runnerBusy: runner?.isBusy() ?? false, runnerEnabled: Boolean(runner), mrEnabled, watcherEnabled: Boolean(watcher), betaAuto: Boolean(watcher?.betaAuto), counts: jobStore.countByState(), now: new Date().toISOString() });
  });

  r.get('/api/jobs', (req, res) => res.json(jobStore.listJobs(100).map((j) => view(j))));

  // Agent health monitor + memory size
  r.get('/api/health', (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    res.json({ ...(jobStore.agentHealth ? jobStore.agentHealth(days) : { agents: [] }), knowledge: jobStore.listKnowledge ? jobStore.listKnowledge(1000).length : 0, multiAgent: Boolean(config.agents?.enabled) });
  });

  const withJob = (fn) => async (req, res) => {
    const job = jobStore.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'Job not found' });
    try {
      await fn(job, req, res);
    } catch (err) {
      logger.warn('portal.action_failed', { jobId: job.id, err });
      res.status(400).json({ error: String(err?.message ?? err).slice(0, 300) });
    }
  };

  r.get('/api/jobs/:id', withJob((job, req, res) => res.json(view(job, { full: true }))));

  r.get('/api/jobs/:id/diff', withJob(async (job, req, res) => {
    const repo = path.join(wsDir(job.issue_key), 'repo');
    if (!existsSync(repo)) return res.json({ diff: '' });
    const git = (args) => execFileAsync('git', args, { cwd: repo, maxBuffer: 4 * 1024 * 1024, timeout: 20_000 }).then((o) => o.stdout).catch(() => '');
    const committed = await git(['diff', '--no-color', `origin/${job.target_branch || base}...HEAD`]);
    const pending = await git(['diff', '--no-color', 'HEAD']);
    const diff = committed + (pending ? `\n# --- uncommitted changes ---\n${pending}` : '');
    res.json({ diff: diff.slice(0, 400_000), truncated: diff.length > 400_000 });
  }));

  r.post('/api/jobs/:id/retry', withJob((job, req, res) => {
    const j = jobStore.transition(job.id, 'QUEUED', { note: 'retry via portal', patch: { error: null } });
    logger.info('portal.retry', { jobId: job.id, issueKey: job.issue_key });
    res.json(view(j));
  }));

  for (const mode of ['rebuild', 'publish']) {
    r.post(`/api/jobs/:id/${mode}`, withJob((job, req, res) => {
      const v = view(job);
      if (!(mode === 'rebuild' ? v.canRebuild : v.canPublish)) throw new Error(`Cannot ${mode} a job in state ${job.state}${mode === 'publish' && !mrEnabled ? ' (GitLab token missing)' : ''}`);
      // The runner reads this note to skip Claude and reuse the existing commit(s).
      const j = jobStore.transition(job.id, 'QUEUED', { note: mode, patch: { error: null } });
      logger.info(`portal.${mode}`, { jobId: job.id, issueKey: job.issue_key });
      res.json(view(j));
    }));
  }

  // Approval gate (agent-runner/approval.js). Approve plan -> write the code; approve change -> push + Draft MR.
  r.post('/api/jobs/:id/approve', withJob((job, req, res) => {
    if (job.state !== 'NEEDS_APPROVAL') throw new Error(`Job is not waiting for approval (${job.state})`);
    const stage = approveRequest(wsDir(job.issue_key));
    let j;
    if (stage === 'plan') j = jobStore.transition(job.id, 'QUEUED', { note: APPROVED_PLAN_NOTE, patch: { error: null } });
    else if (mrEnabled) j = jobStore.transition(job.id, 'QUEUED', { note: 'publish', patch: { error: null } });
    else j = jobStore.transition(job.id, 'VALIDATED', { note: 'approved (no GitLab token: not pushed)', patch: { error: null } });
    logger.info('portal.approve', { jobId: job.id, issueKey: job.issue_key, stage });
    res.json({ ...view(j), message: stage === 'plan' ? 'Approved: Claude will now write the code.' : mrEnabled ? 'Approved: pushing and opening the Draft MR.' : 'Approved.' });
  }));
  r.post('/api/jobs/:id/reject', withJob((job, req, res) => {
    if (job.state !== 'NEEDS_APPROVAL') throw new Error(`Job is not waiting for approval (${job.state})`);
    rejectRequest(wsDir(job.issue_key), req.body?.text);
    const j = jobStore.transition(job.id, 'QUEUED', { note: INSTRUCTIONS_NOTE, patch: { error: null } });
    logger.info('portal.reject', { jobId: job.id, issueKey: job.issue_key });
    res.json({ ...view(j), message: 'Rejected: Claude starts over with your instructions.' });
  }));

  r.post('/api/jobs/:id/cancel', withJob((job, req, res) => {
    const j = jobStore.transition(job.id, 'CANCELLED', { note: 'cancelled via portal' });
    logger.info('portal.cancel', { jobId: job.id, issueKey: job.issue_key });
    res.json(view(j));
  }));

  // MR follow-up actions (need the GitLab watcher)
  const needWatcher = () => {
    if (!watcher) throw new Error('MR watcher is off (needs the GitLab token and gitlab.watch.enabled)');
  };
  r.post('/api/jobs/:id/review', withJob(async (job, req, res) => {
    needWatcher();
    const text = String(req.body?.text ?? '').slice(0, 8000);
    const j = await watcher.queueReviewFix(job, text);
    logger.info('portal.review', { jobId: job.id, issueKey: job.issue_key, chars: text.length });
    res.json(view(j));
  }));
  r.post('/api/jobs/:id/beta', withJob(async (job, req, res) => {
    needWatcher();
    const tag = await watcher.betaBuild(job);
    logger.info('portal.beta', { jobId: job.id, issueKey: job.issue_key, tag });
    res.json({ ...view(jobStore.getJob(job.id)), message: `Tag ${tag} created` });
  }));
  r.post('/api/jobs/:id/cleanup', withJob(async (job, req, res) => {
    needWatcher();
    const message = await watcher.cleanup(job);
    logger.info('portal.cleanup', { jobId: job.id, issueKey: job.issue_key });
    res.json({ ...view(jobStore.getJob(job.id)), message });
  }));
  r.post('/api/jobs/:id/postmerge', withJob(async (job, req, res) => {
    needWatcher();
    await watcher.retryPostMerge(job);
    res.json(view(jobStore.getJob(job.id)));
  }));

  // Posts the answer to Jira as a comment (as you), then re-queues: the agent re-reads the ticket incl. comments.
  r.post('/api/jobs/:id/answer', withJob(async (job, req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!jira) throw new Error('Jira client not configured');
    if (!RETRYABLE.includes(job.state)) throw new Error(`Cannot answer a job in state ${job.state}`);
    if (text.length < 3 || text.length > 8000) throw new Error('Answer must be 3-8000 characters');
    await jira.addComment(job.issue_key, text);
    const j = jobStore.transition(job.id, 'QUEUED', { note: 'answered via portal (Jira comment added)', patch: { error: null } });
    logger.info('portal.answer', { jobId: job.id, issueKey: job.issue_key, chars: text.length });
    res.json(view(j));
  }));

  // "Create ticket" tab (Jira bug creation with Claude drafting)
  mountTicketRoutes(r, { config, jira, jobStore, killSwitch, runner, logger, notify, ...ticketDeps });

  app.use(r);
}
