import path from 'node:path';
import { formatImpact, readFixResult } from '../agent-runner/claudeAgent.js';
import { mrSummary, readAnalysis } from '../agent-runner/report.js';
// Phase 6: push the bug branch and open (or update) a Draft MR into the target branch.
// The MR is always a Draft; merging stays a human decision.

/** MR iid from its web URL (…/-/merge_requests/80). */
export function mrIid(url) {
  const m = /\/merge_requests\/(\d+)(?:[/?#]|$)/.exec(String(url ?? ''));
  return m ? Number(m[1]) : null;
}

export function mrTitle(issueKey, summary) {
  const s = String(summary ?? '').replace(new RegExp(`^${issueKey}:\\s*`), '').trim() || 'automated fix';
  return `Draft: ${issueKey}: ${s}`.slice(0, 250);
}

export function mrDescription({ issueKey, jiraUrl, messages, diffStat, buildCmd, impact = [], summary = [] }) {
  const first = messages[0] ?? '';
  const body = first.split('\n').slice(1).join('\n').replace(/\n*Automated fix by[\s\S]*$/, '').trim();
  const followUps = messages.slice(1).map((m) => `- ${m.split('\n')[0]}`).join('\n');
  return [
    `**Jira:** [${issueKey}](${jiraUrl})`,
    '',
    ...(summary.length ? ['### Risk summary', ...summary, ''] : []),
    '### What changed',
    body || '_See commits._',
    followUps ? `\n### Follow-up commits\n${followUps}` : '',
    impact.length ? `\n### Impact area\n${impact.join('\n')}` : '',
    '',
    '### Files',
    '```',
    diffStat.trim() || '(none)',
    '```',
    '',
    '### Checks',
    `- [x] Compiles: \`${buildCmd}\``,
    '- [ ] Reviewed by a developer',
    '- [ ] Tested on simulator/device',
    '',
    '---',
    '_Created automatically by JiraBugAutomation (Claude Code). This is a Draft: review and test before marking ready._',
  ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}

export function createPublisher({ config, gitlab, workspace, jira, logger, getToken = null }) {
  // Risk summary only when analysis.json describes exactly the commit being published.
  async function currentAnalysisSummary(worktree) {
    const a = readAnalysis(path.dirname(worktree));
    if (!a?.headSha || !workspace.revParse) return [];
    try {
      return a.headSha === (await workspace.revParse(worktree, 'HEAD')) ? mrSummary(a) : [];
    } catch {
      return [];
    }
  }

  const remoteUrl = getToken ? `${config.gitlab.baseUrl.replace(/\/+$/, '')}/${config.gitlab.projectPath}.git` : null;
  const target = config.gitlab.defaultTargetBranch;
  return {
    async publish({ job, worktree, branch }) {
      // Each job keeps the branch it was cut from (gitlab.defaultTargetBranch may change between jobs).
      const tgt = job.target_branch || target;
      await workspace.push(worktree, branch, { protectedBranches: config.gitlab.protectedBranches, ...(getToken ? { remoteUrl, token: await getToken() } : {}) });
      logger.info('job.pushed', { jobId: job.id, issueKey: job.issue_key, branch });

      const messages = await workspace.commitMessages(worktree, tgt);
      const summary = (messages[0] ?? '').split('\n')[0];
      const mr = {
        source_branch: branch,
        target_branch: tgt,
        title: mrTitle(job.issue_key, summary),
        description: mrDescription({
          issueKey: job.issue_key,
          jiraUrl: jira.browseUrl(job.issue_key),
          messages,
          diffStat: await workspace.diffStat(worktree, tgt),
          buildCmd: 'xcodebuild NaukriGulf_Debug (iOS Simulator)',
          impact: formatImpact(readFixResult(path.dirname(worktree))?.impact, { markdown: true }),
          summary: await currentAnalysisSummary(worktree),
        }),
        remove_source_branch: true,
        labels: (config.gitlab.mrLabels ?? []).join(',') || undefined,
      };
      const existing = await gitlab.findOpenMr(branch);
      if (existing) {
        // Keep the reviewer's choice: once the MR was marked ready, an update must not turn it back into a Draft.
        const isDraft = existing.draft ?? existing.work_in_progress ?? true;
        const title = isDraft ? mr.title : mr.title.replace(/^Draft:\s*/, '');
        const u = await gitlab.updateMr(existing.iid, { title, description: mr.description });
        return { mrUrl: u?.web_url ?? existing.web_url, created: false };
      }
      const created = await gitlab.createMr(mr);
      return { mrUrl: created.web_url, created: true };
    },
    /** Adds a comment unless one containing `marker` already exists (idempotent on resume). Returns true if posted. */
    async noteOnce(job, marker, body) {
      const iid = mrIid(job.mr_url);
      if (!iid) throw new Error('job has no MR');
      const ds = await gitlab.mrDiscussions(iid);
      if (ds.some((d) => (d.notes ?? []).some((n) => String(n.body ?? '').includes(marker)))) return false;
      await gitlab.createMrNote(iid, body);
      return true;
    },
    /** Adds a comment to the job's MR. */
    async note(job, body) {
      const iid = mrIid(job.mr_url);
      if (!iid) throw new Error('job has no MR');
      return gitlab.createMrNote(iid, body);
    },
  };
}
