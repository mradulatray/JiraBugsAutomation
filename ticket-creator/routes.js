// Portal API for the "Create ticket" tab. Mounted on the dashboard router, so every route is already
// loopback-only and state-changing calls need the x-ngauto-ui header (see webhook-listener/dashboard.js).
//
//   GET  /api/tickets/meta                      projects, issue types, assignees, priorities, severities, auto-fix rules
//   GET  /api/tickets/components?project=       live component names (cached 10 min)
//   GET  /api/tickets/fields?project=&type=     Jira's create rules for project + type -> extra form fields, epic field
//   GET  /api/tickets/epics?project=&q=         open epics (for a Story's Epic Link)
//   GET  /api/tickets/users?project=&q=         assignable Jira users
//   POST /api/tickets/questions                 { text, type, hints } -> { id }   guided questions (Claude, background)
//   POST /api/tickets/draft                     { text, type, hints, answers } -> { id }   drafts (Claude, background)
//   GET  /api/tickets/draft/:id                 { status: running|done|error, kind, result, error }
//   POST /api/tickets/duplicates                ticket -> { matches[] }
//   POST /api/tickets                           ticket + { autoFix } -> creates the Jira issue
//   POST /api/tickets/:key/attachments          raw file body (x-filename, x-content-type headers)
//   GET  /api/tickets                           tickets created here
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import express from 'express';
import { run as defaultRun } from '../agent-runner/exec.js';
import { adfToMarkdown } from '../jira-integration/adf.js';
import { ISSUE_KEY_RE } from '../jira-integration/jiraClient.js';
import { createDrafter } from './drafter.js';
import { applyPlan, buildFields, duplicateJql, ISSUE_TYPES, normalizeTicket, rankDuplicates, searchWords, validateTicket } from './fields.js';
import { planFields, simplifyMeta } from './jiraFields.js';

const COMPONENT_TTL_MS = 10 * 60_000;
const META_TTL_MS = 30 * 60_000;
const JOB_TTL_MS = 60 * 60_000;
const ATTACH_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.mp4', '.mov', '.webm', '.pdf', '.txt', '.log', '.json', '.zip', '.har']);

export function mountTicketRoutes(r, { config, jira, jobStore, killSwitch, runner, logger, notify = () => {}, run = defaultRun, drafter = null }) {
  const tc = config.ticketCreator;
  if (!tc?.enabled) return;
  const types = ISSUE_TYPES.filter((t) => tc.issueTypes?.[t]);
  const draftSvc = drafter ?? createDrafter({ config, run, logger });
  const site = config.jira.baseUrl?.replace(/\/$/, '') ?? '';
  const cache = new Map(); // key -> { at, value }
  const jobs = new Map(); // id -> { kind, status, startedAt, result, error }

  const needJira = () => {
    if (!jira) throw new Error('Jira is not connected (needs jira.baseUrl, jira.email and the jira-api-token secret)');
  };
  const needProject = (p) => {
    if (!tc.projects[p]) throw new Error(`Unknown project ${String(p).slice(0, 20)}`);
  };
  const needType = (t) => {
    if (!types.includes(t)) throw new Error(`Unknown issue type ${String(t).slice(0, 20)}`);
  };

  async function cached(key, ttl, fresh, load) {
    const hit = cache.get(key);
    if (!fresh && hit && Date.now() - hit.at < ttl) return hit.value;
    const value = await load();
    cache.set(key, { at: Date.now(), value });
    return value;
  }

  const components = (project, { fresh = false } = {}) => {
    needJira();
    needProject(project);
    return cached(`c|${project}`, COMPONENT_TTL_MS, fresh, async () => (await jira.getComponents(project)).sort((a, b) => a.localeCompare(b)));
  };

  /** Jira's create rules for project + type, turned into the portal's field plan. */
  const plan = (project, type, { fresh = false } = {}) => {
    needJira();
    needProject(project);
    needType(type);
    return cached(`m|${project}|${type}`, META_TTL_MS, fresh, async () => planFields(simplifyMeta(await jira.getCreateMeta(project, tc.issueTypes[type].id)), tc, type));
  };

  async function epics(project, q = '') {
    needJira();
    needProject(project);
    const term = String(q).trim().slice(0, 60);
    const map = (issues) => issues.map((i) => ({ key: i.key, summary: i.fields?.summary ?? '', status: i.fields?.status?.name ?? '' }));
    if (ISSUE_KEY_RE.test(term.toUpperCase())) {
      const i = await jira.getIssue(term.toUpperCase(), { fields: ['summary', 'status', 'issuetype'] }).catch(() => null);
      return i && i.fields?.issuetype?.name === 'Epic' ? map([i]) : [];
    }
    const words = term.toLowerCase().match(/[a-z0-9]+/g)?.slice(0, 5) ?? [];
    const jql = `project = "${project}" AND issuetype = Epic AND statusCategory != Done${words.map((w) => ` AND summary ~ "${w}*"`).join('')} ORDER BY updated DESC`;
    if (words.length) return map(await jira.searchIssues(jql, { fields: ['summary', 'status'], pageSize: 20, maxPages: 1 }));
    return cached(`e|${project}`, COMPONENT_TTL_MS, false, async () => map(await jira.searchIssues(jql, { fields: ['summary', 'status'], pageSize: 40, maxPages: 1 })));
  }

  const planView = (p) => ({
    extras: p.extras,
    epic: p.epic ? { id: p.epic.id, name: p.epic.name, required: p.epic.required } : null,
    blockers: p.blockers,
    componentsRequired: p.componentsRequired,
  });

  /** Everything Claude needs to know about the projects for these issue types. */
  async function context(forTypes) {
    const ctx = { components: {}, plans: {}, epics: {} };
    for (const p of Object.keys(tc.projects)) {
      ctx.components[p] = await components(p).catch(() => []);
      for (const t of forTypes) {
        const pl = await plan(p, t).catch((err) => {
          logger.warn('tickets.meta_failed', { project: p, type: t, err });
          return null;
        });
        if (pl) ctx.plans[`${p}|${t}`] = pl;
      }
      if (forTypes.includes('Story')) ctx.epics[p] = await epics(p).catch(() => []);
    }
    return ctx;
  }

  const loggedUrl = (project) => `${site}/issues/?jql=${encodeURIComponent(`project = ${project} AND labels = "${tc.label}" ORDER BY created DESC`)}`;

  /** Auto-fix = the existing Claude fix → Draft MR pipeline; only for bugs it would pick up itself. */
  const autoFixEligible = (t) => Boolean(runner) && Boolean(config.jira.accountId) && t.assigneeId === config.jira.accountId
    && (config.jira.projects ?? []).includes(t.project) && (config.jira.issueTypes ?? []).includes(t.issueType);

  async function findDuplicates(t) {
    const words = searchWords(t);
    if (!words.length) return [];
    const issues = await jira.searchIssues(duplicateJql(t.project, words, t.issueType), { fields: ['summary', 'status', 'created', 'description'], pageSize: 30, maxPages: 1 });
    const cands = issues.map((i) => ({
      key: i.key,
      url: jira.browseUrl(i.key),
      summary: i.fields?.summary ?? '',
      status: i.fields?.status?.name ?? '',
      created: String(i.fields?.created ?? '').slice(0, 10),
      description: adfToMarkdown(i.fields?.description).slice(0, 1500),
    }));
    return rankDuplicates(t, cands, { threshold: tc.duplicateThreshold ?? 70 }).map(({ description, ...m }) => ({ ...m, excerpt: description.slice(0, 300) }));
  }

  const handle = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      logger.warn('tickets.action_failed', { path: req.path, err, status: err?.status });
      const msg = String(err?.message ?? err);
      res.status(err?.status === 401 ? 502 : 400).json({ error: err?.status === 401 ? 'Jira rejected the API token (401). Set it again with: ngauto secret set jira-api-token' : msg.slice(0, 500) });
    }
  };

  r.get('/api/tickets/meta', (req, res) => {
    res.json({
      jiraReady: Boolean(jira),
      killed: killSwitch.isActive(),
      site,
      label: tc.label,
      issueTypes: types.map((t) => ({ key: t, summaryMax: tc.issueTypes[t].summaryMax ?? 100 })),
      projects: Object.entries(tc.projects).map(([key, p]) => ({ key, name: p.name, useFor: p.useFor })),
      priorities: tc.priorities,
      severities: Object.entries(tc.severity.map).map(([key, label]) => ({ key, label })),
      assignees: tc.assignees.map((a) => ({ name: a.name, accountId: a.accountId, covers: a.covers })),
      me: config.jira.accountId || null,
      autoFix: { available: Boolean(runner), projects: config.jira.projects ?? [], types: config.jira.issueTypes ?? ['Bug'] },
      duplicateThreshold: tc.duplicateThreshold ?? 70,
      maxAttachmentMb: tc.attachments?.maxMb ?? 20,
      attachmentTypes: [...ATTACH_EXT],
    });
  });

  r.get('/api/tickets/components', handle(async (req, res) => {
    res.json({ project: req.query.project, components: await components(String(req.query.project ?? ''), { fresh: req.query.fresh === '1' }) });
  }));

  r.get('/api/tickets/fields', handle(async (req, res) => {
    res.json(planView(await plan(String(req.query.project ?? ''), String(req.query.type ?? ''), { fresh: req.query.fresh === '1' })));
  }));

  r.get('/api/tickets/epics', handle(async (req, res) => {
    res.json({ epics: await epics(String(req.query.project ?? ''), String(req.query.q ?? '')) });
  }));

  r.get('/api/tickets/users', handle(async (req, res) => {
    needJira();
    const project = String(req.query.project ?? '');
    needProject(project);
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2 || q.length > 60) return res.json({ users: [] });
    res.json({ users: await jira.searchAssignableUsers(project, q) });
  }));

  // --- Claude steps (background, polled by the page) ---
  function readInput(body) {
    const text = String(body?.text ?? '').trim();
    if (text.length < 5 || text.length > 8000) throw new Error('Describe the ticket in 5-8000 characters');
    const h = body?.hints ?? {};
    const pick = (v, allowed) => (allowed.includes(v) ? v : '');
    const type = types.includes(body?.type) ? body.type : '';
    const answers = (Array.isArray(body?.answers) ? body.answers : []).slice(0, 10).map((a) => ({
      question: String(a?.question ?? '').trim().slice(0, 300),
      answer: String(a?.answer ?? '').trim().slice(0, 2000),
    })).filter((a) => a.question && a.answer);
    return {
      text, type, answers,
      hints: {
        environment: pick(h.environment, ['Live / production', 'Staging / QA']),
        platform: pick(h.platform, ['Android', 'iOS', 'Desktop', 'mSite']),
        project: pick(h.project, Object.keys(tc.projects)),
      },
    };
  }

  function startJob(kind, res, work) {
    needJira();
    if (killSwitch.isActive()) throw new Error('Kill switch is active: Claude runs are blocked');
    for (const [id, j] of jobs) if (Date.now() - j.startedAt > JOB_TTL_MS) jobs.delete(id);
    const running = [...jobs.values()].filter((j) => j.status === 'running').length;
    if (running >= (tc.draft?.maxConcurrent ?? 2)) throw new Error('Claude is busy with other tickets; try again in a moment');
    const id = randomUUID();
    const job = { kind, status: 'running', startedAt: Date.now(), result: null, error: null };
    jobs.set(id, job);
    res.status(202).json({ id });
    work().then((result) => {
      job.result = result;
      job.status = 'done';
    }).catch((err) => {
      job.status = 'error';
      job.error = String(err?.message ?? err).slice(0, 500);
      logger.warn(`tickets.${kind}_failed`, { err });
    });
  }

  r.post('/api/tickets/questions', handle(async (req, res) => {
    const input = readInput(req.body);
    startJob('questions', res, async () => {
      const ctx = await context(input.type ? [input.type] : types);
      return draftSvc.questions({ ...input, ctx });
    });
  }));

  r.post('/api/tickets/draft', handle(async (req, res) => {
    const input = readInput(req.body);
    startJob('draft', res, async () => {
      const ctx = await context(input.type ? [input.type] : types);
      const out = await draftSvc.draft({ ...input, ctx });
      // duplicate search per draft; a failure only hides the matches
      const drafts = await Promise.all(out.drafts.map(async (d) => {
        try {
          return { ...d, duplicates: await findDuplicates(d), autoFixEligible: autoFixEligible(d) };
        } catch (err) {
          return { ...d, duplicates: [], duplicateError: String(err?.message ?? err).slice(0, 200), autoFixEligible: autoFixEligible(d) };
        }
      }));
      return { drafts, costUsd: out.costUsd };
    });
  }));

  r.get('/api/tickets/draft/:id', (req, res) => {
    const j = jobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: 'Not found (expired or service restarted)' });
    res.json({ kind: j.kind, status: j.status, elapsedSec: Math.round((Date.now() - j.startedAt) / 1000), error: j.error, ...(j.result ?? {}) });
  });

  r.post('/api/tickets/duplicates', handle(async (req, res) => {
    needJira();
    const t = { ...normalizeTicket(req.body), keywords: String(req.body?.keywords ?? '').slice(0, 120) };
    needProject(t.project);
    res.json({ matches: await findDuplicates(t), autoFixEligible: autoFixEligible(t) });
  }));

  // --- create ---
  r.post('/api/tickets', handle(async (req, res) => {
    needJira();
    let t = normalizeTicket(req.body);
    needType(t.issueType);
    const known = Boolean(tc.projects[t.project]);
    const live = known ? await components(t.project, { fresh: true }) : null;
    const pl = known ? await plan(t.project, t.issueType, { fresh: true }) : null;
    if (pl) t = applyPlan(t, pl);
    const problems = validateTicket(t, tc, live, pl);
    if (problems.length) return res.status(422).json({ error: problems.join('; '), problems });

    const created = await jira.createIssue(buildFields(t, tc, pl));
    if (!created?.key || !ISSUE_KEY_RE.test(created.key)) throw new Error('Jira did not return the new issue key');
    const wantFix = req.body?.autoFix === true && autoFixEligible(t);
    // Recorded before anything else so the poller sees auto_fix=0 and leaves the issue alone.
    jobStore.recordCreatedTicket({ issueKey: created.key, issueType: t.issueType, project: t.project, summary: t.summary, assignee: t.assigneeName || t.assigneeId || null, priority: t.priority, severity: t.issueType === 'Bug' ? t.severity : null, autoFix: wantFix });
    logger.info('tickets.created', { issueKey: created.key, project: t.project, type: t.issueType, autoFix: wantFix });
    notify(`${created.key}: ${t.issueType} created`, `${t.summary}${wantFix ? ' · auto-fix queued' : ''}`);

    const warnings = [];
    for (const k of t.links) {
      try {
        await jira.linkIssues(created.key, k);
      } catch (err) {
        warnings.push(`Could not link ${k}: ${String(err?.message ?? err).slice(0, 150)}`);
      }
    }
    let jobId = null;
    if (wantFix) {
      const q = jobStore.enqueue({ issueKey: created.key, issueId: created.id ?? null, source: 'portal', dedupeKey: `${created.key}:created` });
      jobId = q.job?.id ?? null;
      if (jobId) jobStore.updateCreatedTicket(created.key, { jobId });
      if (killSwitch.isActive()) warnings.push('Kill switch is active: the fix job waits until you run ngauto unkill');
    } else if (req.body?.autoFix === true) {
      warnings.push(`Auto-fix skipped: it only runs for ${(config.jira.issueTypes ?? []).join('/')} tickets assigned to you in ${(config.jira.projects ?? []).join(', ')} while the agent runner is on`);
    }
    res.json({ key: created.key, url: jira.browseUrl(created.key), loggedUrl: loggedUrl(t.project), jobId, warnings });
  }));

  // --- attachments (only for tickets created here) ---
  const maxBytes = (tc.attachments?.maxMb ?? 20) * 1024 * 1024;
  r.post('/api/tickets/:key/attachments', express.raw({ type: () => true, limit: maxBytes }), handle(async (req, res) => {
    needJira();
    const key = String(req.params.key);
    if (!ISSUE_KEY_RE.test(key) || !jobStore.getCreatedTicket(key)) return res.status(404).json({ error: 'Attachments can only be added to tickets created in this portal' });
    let filename;
    try {
      filename = decodeURIComponent(String(req.get('x-filename') ?? ''));
    } catch {
      filename = '';
    }
    filename = path.basename(filename).replace(/[^\w.() -]/g, '_').slice(-120);
    const ext = path.extname(filename).toLowerCase();
    if (!filename || !ATTACH_EXT.has(ext)) throw new Error(`File type not allowed (${ext || 'none'}); allowed: ${[...ATTACH_EXT].join(' ')}`);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new Error('Empty file');
    const ct = String(req.get('x-content-type') ?? '');
    const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(ct) ? ct : 'application/octet-stream';
    const out = await jira.addAttachment(key, { filename, contentType, data: req.body });
    jobStore.updateCreatedTicket(key, { addAttachments: 1 });
    logger.info('tickets.attachment', { issueKey: key, bytes: req.body.length });
    res.json({ ok: true, attachments: out });
  }));

  r.get('/api/tickets', (req, res) => {
    res.json(jobStore.listCreatedTickets(50).map((t) => {
      const job = t.job_id ? jobStore.getJob(t.job_id) : null;
      return { key: t.issue_key, type: t.issue_type || 'Bug', url: jira?.browseUrl(t.issue_key) ?? null, project: t.project, summary: t.summary, assignee: t.assignee, priority: t.priority, severity: t.severity, autoFix: Boolean(t.auto_fix), jobId: t.job_id, jobState: job?.state ?? null, attachments: t.attachments, createdAt: t.created_at };
    }));
  });
}
