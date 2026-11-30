// Agent runtime: loads each agent's SKILL.md prompt + CONTRACT.json, runs it as its own headless Claude
// session (own tools, timeout, budget, retries), validates the JSON output against the contract, and
// records every attempt in agent_runs (audit + health). Agents share nothing but their JSON outputs,
// which are written to <workspace>/evidence/<agent>.json for the next agents and the MR report.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from './exec.js';
import { claudeArgs, loadSkillPrompt, parseAgentOutput } from './claudeAgent.js';

export const AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agents');

export function loadContract(name, dir = AGENTS_DIR) {
  return JSON.parse(readFileSync(path.join(dir, name, 'CONTRACT.json'), 'utf8'));
}

export function readEvidence(workspaceDir, name) {
  try {
    return JSON.parse(readFileSync(path.join(workspaceDir, 'evidence', `${name}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function summarize(name, o) {
  switch (name) {
    case 'investigator': return `${o.status}: ${String(o.rootCause ?? '').slice(0, 200)}`;
    case 'reviewer': return `${o.verdict}; ${o.findings?.length ?? 0} finding(s), ${o.findings?.filter((f) => f.severity === 'blocking').length ?? 0} blocking`;
    case 'security': return `${o.verdict}${o.sensitive ? ' (sensitive change)' : ''}; ${o.findings?.length ?? 0} finding(s)`;
    case 'risk': return `${o.riskLevel}: ${String(o.justification ?? '').slice(0, 200)}`;
    default: return null;
  }
}

export function createAgents({ config, run, jobStore, logger, dir = AGENTS_DIR }) {
  const cache = {};
  const def = (name) => (cache[name] ??= { contract: loadContract(name, dir), prompt: loadSkillPrompt(name, dir) });
  const settings = (name) => ({ ...loadContract(name, dir).defaults, ...(config.agents?.[name] ?? {}) });
  const enabled = (name) => Boolean(config.agents?.enabled) && settings(name).enabled !== false;

  /**
   * Runs one agent. Never throws for an agent failure (returns { status: 'failed', error }) so independent
   * work can continue; only an abort (kill switch / shutdown) propagates.
   */
  async function invoke(name, { job, cwd, prompt, workspaceDir, signal }) {
    if (!enabled(name)) {
      const id = jobStore.startAgentRun(job.id, name);
      jobStore.finishAgentRun(id, { status: 'skipped', error: 'disabled in config' });
      return { status: 'skipped', reason: 'disabled' };
    }
    const { contract, prompt: system } = def(name);
    const s = settings(name);
    const evidenceDir = path.join(workspaceDir, 'evidence');
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
    let error = 'not run';
    for (let attempt = 1; attempt <= 1 + (s.retries ?? 0); attempt++) {
      const runId = jobStore.startAgentRun(job.id, name, attempt);
      let r;
      try {
        r = await run(config.agent.claudePath, claudeArgs({ model: s.model || config.agent.model || undefined, maxBudgetUsd: s.maxBudgetUsd, tools: contract.tools, systemPrompt: system }), {
          cwd,
          input: prompt,
          signal,
          timeoutMs: (s.timeoutMin ?? 15) * 60_000,
          logFile: path.join(evidenceDir, `${name}-run${runId}.json`),
          env: childEnv({ API_TIMEOUT_MS: String(config.agent.apiTimeoutMs ?? 300_000) }),
        });
      } catch (err) {
        jobStore.finishAgentRun(runId, { status: 'failed', error: String(err?.message ?? err) });
        error = String(err?.message ?? err);
        continue;
      }
      if (r.aborted) {
        jobStore.finishAgentRun(runId, { status: 'failed', error: 'aborted' });
        throw Object.assign(new Error('aborted'), { aborted: true });
      }
      const p = r.timedOut ? { ok: false, reason: `timeout_${s.timeoutMin}m` } : parseAgentOutput(r.stdout, contract.output);
      if (p.ok) {
        jobStore.finishAgentRun(runId, { status: 'succeeded', costUsd: p.costUsd, summary: summarize(name, p.output) });
        writeFileSync(path.join(evidenceDir, `${name}.json`), JSON.stringify(p.output, null, 2));
        logger.info('agent.succeeded', { jobId: job.id, issueKey: job.issue_key, agent: name, attempt, costUsd: p.costUsd });
        return { status: 'ok', output: p.output, costUsd: p.costUsd };
      }
      error = p.reason;
      jobStore.finishAgentRun(runId, { status: 'failed', error, costUsd: p.costUsd });
      logger.warn('agent.failed', { jobId: job.id, issueKey: job.issue_key, agent: name, attempt, reason: error });
    }
    return { status: 'failed', error };
  }

  /** Audit wrapper for code-driven agents (developer, qa): records the attempt and its outcome. */
  async function track(job, name, fn, { summarizeResult = () => null, isOk = () => true, cost = () => null } = {}) {
    const runId = jobStore.startAgentRun(job.id, name);
    try {
      const out = await fn();
      jobStore.finishAgentRun(runId, { status: isOk(out) ? 'succeeded' : 'failed', summary: summarizeResult(out), costUsd: cost(out), error: isOk(out) ? null : (out?.reason ?? out?.error ?? 'failed') });
      return out;
    } catch (err) {
      jobStore.finishAgentRun(runId, { status: 'failed', error: err?.aborted ? 'aborted' : String(err?.message ?? err) });
      throw err;
    }
  }

  const hasAgent = (name) => existsSync(path.join(dir, name, 'CONTRACT.json'));
  return { invoke, track, enabled, settings, hasAgent };
}
