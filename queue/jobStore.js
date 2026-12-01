// Durable job queue + state on SQLite (node:sqlite, no extra dependency).
// Interface is intentionally small so it can be re-implemented on Postgres/SQS/DynamoDB.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { canTransition, TERMINAL_STATES, TRANSIENT_STATES } from './stateMachine.js';

const PATCHABLE = new Set(['branch', 'target_branch', 'mr_url', 'error', 'agent_pid', 'review_note_id', 'post_merge']);
// Columns added after the first release (ALTER TABLE on open; existing DBs keep their data).
const ADDED_COLUMNS = { review_note_id: 'INTEGER', post_merge: 'TEXT' };
const inList = (arr) => arr.map((s) => `'${s}'`).join(',');

export function openJobStore(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_key     TEXT NOT NULL,
      issue_id      TEXT,
      state         TEXT NOT NULL,
      source        TEXT NOT NULL,
      dedupe_key    TEXT NOT NULL UNIQUE,
      attempts      INTEGER NOT NULL DEFAULT 0,
      branch        TEXT,
      target_branch TEXT,
      mr_url        TEXT,
      agent_pid     INTEGER,
      error         TEXT,
      created_at    TEXT NOT NULL,
      updated_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_issue ON jobs(issue_key);
    CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);
    CREATE TABLE IF NOT EXISTS job_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id     INTEGER NOT NULL REFERENCES jobs(id),
      from_state TEXT,
      to_state   TEXT NOT NULL,
      note       TEXT,
      at         TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      delivery_id TEXT PRIMARY KEY,
      received_at TEXT NOT NULL
    );
    -- One row per agent attempt: audit trail + health metrics (agents never share state except via outputs).
    CREATE TABLE IF NOT EXISTS agent_runs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id      INTEGER NOT NULL REFERENCES jobs(id),
      agent       TEXT NOT NULL,
      attempt     INTEGER NOT NULL DEFAULT 1,
      status      TEXT NOT NULL,           -- running | succeeded | failed | skipped
      started_at  TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER,
      cost_usd    REAL,
      error       TEXT,
      summary     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_runs_job ON agent_runs(job_id);
    CREATE INDEX IF NOT EXISTS idx_agent_runs_agent ON agent_runs(agent, started_at);
    -- Engineering memory. Rows are never edited (versioned by insert); verified = came from a merged fix.
    CREATE TABLE IF NOT EXISTS knowledge (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL,            -- fix | failed_approach | build_failure | review_finding
      issue_key  TEXT,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL,
      files      TEXT NOT NULL DEFAULT '[]',
      source_job INTEGER,
      verified   INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_kind ON knowledge(kind, created_at);
    -- Tickets created from the portal's "Create ticket" tab.
    CREATE TABLE IF NOT EXISTS created_tickets (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      issue_key   TEXT NOT NULL UNIQUE,
      issue_type  TEXT NOT NULL DEFAULT 'Bug',
      project     TEXT NOT NULL,
      summary     TEXT NOT NULL,
      assignee    TEXT,
      priority    TEXT,
      severity    TEXT,
      auto_fix    INTEGER NOT NULL DEFAULT 0,
      job_id      INTEGER,
      attachments INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL
    );
  `);
  const have = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
  for (const [col, type] of Object.entries(ADDED_COLUMNS)) if (!have.has(col)) db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${type}`);
  const haveT = new Set(db.prepare('PRAGMA table_info(created_tickets)').all().map((c) => c.name));
  if (!haveT.has('issue_type')) db.exec("ALTER TABLE created_tickets ADD COLUMN issue_type TEXT NOT NULL DEFAULT 'Bug'");

  const stmt = {
    insertDelivery: db.prepare('INSERT OR IGNORE INTO deliveries (delivery_id, received_at) VALUES (?, ?)'),
    pruneDeliveries: db.prepare('DELETE FROM deliveries WHERE received_at < ?'),
    byDedupe: db.prepare('SELECT * FROM jobs WHERE dedupe_key = ?'),
    activeForIssue: db.prepare(`SELECT * FROM jobs WHERE issue_key = ? AND state NOT IN (${inList(TERMINAL_STATES)}) ORDER BY id DESC LIMIT 1`),
    insertJob: db.prepare(`INSERT INTO jobs (issue_key, issue_id, state, source, dedupe_key, created_at, updated_at) VALUES (?, ?, 'QUEUED', ?, ?, ?, ?)`),
    insertEvent: db.prepare('INSERT INTO job_events (job_id, from_state, to_state, note, at) VALUES (?, ?, ?, ?, ?)'),
    byId: db.prepare('SELECT * FROM jobs WHERE id = ?'),
    list: db.prepare('SELECT * FROM jobs ORDER BY id DESC LIMIT ?'),
    events: db.prepare('SELECT * FROM job_events WHERE job_id = ? ORDER BY id'),
    transient: db.prepare(`SELECT * FROM jobs WHERE state IN (${inList(TRANSIENT_STATES)})`),
    countByState: db.prepare('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state'),
    nextQueued: db.prepare(`SELECT * FROM jobs WHERE state = 'QUEUED' ORDER BY id LIMIT 1`),
    patchOnly: (cols) => db.prepare(`UPDATE jobs SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`),
  };

  const nowIso = () => new Date().toISOString();

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Returns true if this webhook delivery id has not been seen before. */
  function recordDelivery(deliveryId) {
    return stmt.insertDelivery.run(deliveryId, nowIso()).changes === 1;
  }

  function pruneDeliveries(olderThanDays = 14) {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
    return stmt.pruneDeliveries.run(cutoff).changes;
  }

  function enqueue({ issueKey, issueId = null, source, dedupeKey }) {
    return tx(() => {
      const dup = stmt.byDedupe.get(dedupeKey);
      if (dup) return { status: 'duplicate_event', job: dup };
      const active = stmt.activeForIssue.get(issueKey);
      if (active) return { status: 'active_job_exists', job: active };
      const t = nowIso();
      const { lastInsertRowid } = stmt.insertJob.run(issueKey, issueId, source, dedupeKey, t, t);
      const id = Number(lastInsertRowid);
      stmt.insertEvent.run(id, null, 'QUEUED', `source=${source}`, t);
      return { status: 'enqueued', job: stmt.byId.get(id) };
    });
  }

  function transition(jobId, to, { note = null, patch = {} } = {}) {
    return tx(() => {
      const job = stmt.byId.get(jobId);
      if (!job) throw new Error(`Job ${jobId} not found`);
      if (!canTransition(job.state, to)) throw new Error(`Illegal transition ${job.state} -> ${to} for job ${jobId}`);
      const sets = ['state = ?', 'updated_at = ?'];
      const vals = [to, nowIso()];
      for (const [k, v] of Object.entries(patch)) {
        if (!PATCHABLE.has(k)) throw new Error(`Field ${k} is not patchable`);
        sets.push(`${k} = ?`);
        vals.push(v);
      }
      if (to === 'FETCHING') sets.push('attempts = attempts + 1');
      db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, jobId);
      stmt.insertEvent.run(jobId, job.state, to, note, nowIso());
      return stmt.byId.get(jobId);
    });
  }

  /** Patch fields without a state change (watcher bookkeeping). Optionally records a history note. */
  function update(jobId, patch, { note = null } = {}) {
    return tx(() => {
      const job = stmt.byId.get(jobId);
      if (!job) throw new Error(`Job ${jobId} not found`);
      const cols = Object.keys(patch);
      for (const k of cols) if (!PATCHABLE.has(k)) throw new Error(`Field ${k} is not patchable`);
      if (cols.length) stmt.patchOnly(cols).run(...cols.map((k) => patch[k]), nowIso(), jobId);
      if (note) stmt.insertEvent.run(jobId, job.state, job.state, note, nowIso());
      return stmt.byId.get(jobId);
    });
  }

  // ---- agent runs (audit + health) ----
  function startAgentRun(jobId, agent, attempt = 1) {
    const r = db.prepare('INSERT INTO agent_runs (job_id, agent, attempt, status, started_at) VALUES (?, ?, ?, ?, ?)').run(jobId, agent, attempt, 'running', nowIso());
    return Number(r.lastInsertRowid);
  }

  function finishAgentRun(runId, { status, error = null, costUsd = null, summary = null }) {
    const row = db.prepare('SELECT started_at FROM agent_runs WHERE id = ?').get(runId);
    if (!row) return;
    const ms = Date.now() - Date.parse(row.started_at);
    db.prepare('UPDATE agent_runs SET status = ?, finished_at = ?, duration_ms = ?, cost_usd = ?, error = ?, summary = ? WHERE id = ?')
      .run(status, nowIso(), ms, Number.isFinite(costUsd) ? costUsd : null, error ? String(error).slice(0, 1000) : null, summary ? String(summary).slice(0, 300) : null, runId);
  }

  const agentRuns = (jobId) => db.prepare('SELECT * FROM agent_runs WHERE job_id = ? ORDER BY id').all(jobId);

  /** Per-agent health over the last `days` days. */
  function agentHealth(days = 30) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    const rows = db.prepare(`
      SELECT agent,
             COUNT(*) AS runs,
             SUM(status = 'succeeded') AS succeeded,
             SUM(status = 'failed') AS failed,
             SUM(status = 'skipped') AS skipped,
             SUM(attempt > 1) AS retries,
             CAST(AVG(CASE WHEN status != 'skipped' THEN duration_ms END) AS INTEGER) AS avg_ms,
             ROUND(SUM(COALESCE(cost_usd, 0)), 2) AS cost_usd
      FROM agent_runs WHERE started_at >= ? AND status != 'running' GROUP BY agent ORDER BY agent`).all(since);
    const errors = db.prepare(`
      SELECT agent, error, COUNT(*) AS n FROM agent_runs
      WHERE started_at >= ? AND status = 'failed' AND error IS NOT NULL GROUP BY agent, error ORDER BY n DESC LIMIT 20`).all(since);
    const jobs = db.prepare(`SELECT state, COUNT(*) AS n FROM jobs WHERE created_at >= ? GROUP BY state`).all(since);
    return { days, agents: rows.map((r) => ({ ...r, successRate: r.runs - r.skipped ? Math.round((100 * r.succeeded) / (r.runs - r.skipped)) : null })), topErrors: errors, jobs: Object.fromEntries(jobs.map((j) => [j.state, j.n])) };
  }

  // ---- knowledge (memory) ----
  function addKnowledge({ kind, issueKey = null, title, body, files = [], sourceJob = null, verified = false }) {
    const r = db.prepare('INSERT INTO knowledge (kind, issue_key, title, body, files, source_job, verified, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(kind, issueKey, String(title).slice(0, 300), String(body).slice(0, 4000), JSON.stringify(files.slice(0, 50)), sourceJob, verified ? 1 : 0, nowIso());
    return Number(r.lastInsertRowid);
  }

  const listKnowledge = (limit = 500) => db.prepare('SELECT * FROM knowledge ORDER BY id DESC LIMIT ?').all(limit).map((k) => ({ ...k, files: JSON.parse(k.files || '[]'), verified: Boolean(k.verified) }));
  const hasKnowledge = (kind, sourceJob) => Boolean(db.prepare('SELECT 1 FROM knowledge WHERE kind = ? AND source_job = ? LIMIT 1').get(kind, sourceJob));

  function listByStates(states) {
    return db.prepare(`SELECT * FROM jobs WHERE state IN (${inList(states)}) ORDER BY id`).all();
  }

  function recordCreatedTicket({ issueKey, issueType = 'Bug', project, summary, assignee = null, priority = null, severity = null, autoFix = false }) {
    db.prepare('INSERT OR IGNORE INTO created_tickets (issue_key, issue_type, project, summary, assignee, priority, severity, auto_fix, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(issueKey, issueType, project, summary, assignee, priority, severity, autoFix ? 1 : 0, nowIso());
    return getCreatedTicket(issueKey);
  }
  const getCreatedTicket = (issueKey) => db.prepare('SELECT * FROM created_tickets WHERE issue_key = ?').get(issueKey);
  const listCreatedTickets = (limit = 50) => db.prepare('SELECT * FROM created_tickets ORDER BY id DESC LIMIT ?').all(limit);
  function updateCreatedTicket(issueKey, { jobId, addAttachments } = {}) {
    if (jobId !== undefined) db.prepare('UPDATE created_tickets SET job_id = ? WHERE issue_key = ?').run(jobId, issueKey);
    if (addAttachments) db.prepare('UPDATE created_tickets SET attachments = attachments + ? WHERE issue_key = ?').run(addAttachments, issueKey);
  }

  /** On boot: anything that was mid-flight is marked INTERRUPTED (never auto-resumed). */
  function recoverInterrupted() {
    return stmt.transient.all().map((job) => transition(job.id, 'INTERRUPTED', { note: 'service restarted during processing' }));
  }

  return {
    recordDelivery,
    pruneDeliveries,
    enqueue,
    transition,
    update,
    listByStates,
    startAgentRun,
    finishAgentRun,
    agentRuns,
    agentHealth,
    addKnowledge,
    listKnowledge,
    hasKnowledge,
    recoverInterrupted,
    recordCreatedTicket,
    getCreatedTicket,
    listCreatedTickets,
    updateCreatedTicket,
    getJob: (id) => stmt.byId.get(id),
    listJobs: (limit = 20) => stmt.list.all(limit),
    jobEvents: (id) => stmt.events.all(id),
    countByState: () => Object.fromEntries(stmt.countByState.all().map((r) => [r.state, r.n])),
    nextQueued: () => stmt.nextQueued.get(),
    close: () => db.close(),
  };
}
