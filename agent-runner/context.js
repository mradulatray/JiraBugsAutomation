// Context Manager: each agent gets only what its task needs (never the whole repository dump).
// Ticket text stays wrapped as untrusted by ticketBuilder; diffs and review comments are labelled as data.
import { initialPrompt, ticketKind } from './claudeAgent.js';

export { ticketKind };

const fence = (lang, body) => `\`\`\`${lang}\n${String(body ?? '').replaceAll('```', '`​``')}\n\`\`\``;

const STORY_COMMON = `## STORY MODE
This ticket is a Jira **Story** (a feature or change request), not a bug. Your standing instructions are written for
bug fixes: apply them to implementing this story instead - wherever they say "bug" or "fix", read "this story" /
"the implementation". The goal is the user story and EVERY acceptance criterion in the ticket.`;

const STORY_ROLE = {
  investigator: `- "requirement": the acceptance criteria, as a checklist. "expectedBehavior": behaviour once the story is done.
  "actualBehavior": current behaviour. "rootCause": where the feature plugs into the code (screens, view models, API
  calls, existing similar features or components to reuse), with file paths. "plan": the concrete implementation steps.
- Something the app repo cannot provide (new backend API, design assets, final copy text) goes in "ambiguities";
  use needs_info only if nothing meaningful can be built without it.`,
  reviewer: `- Check the diff against EVERY acceptance criterion (see the requirement above / the ticket): a criterion that is
  not met is a "blocking" finding. Anything beyond the story's scope is at least "major".`,
  risk: `- This is a new or changed feature: list the new flow itself under "direct" and say how QA should test each
  acceptance criterion in "qaTestCases".`,
};

/** Extra instructions for a Story (empty for a bug, so bug prompts stay unchanged). */
export function storyMode(kind, role) {
  return kind === 'story' ? `${STORY_COMMON}\n${STORY_ROLE[role] ?? ''}` : '';
}

export function ticketTitle(ticketMarkdown) {
  return /^## Summary\n+(.+)$/m.exec(String(ticketMarkdown ?? ''))?.[1]?.trim().slice(0, 200) ?? '';
}

export function planMarkdown(inv) {
  if (!inv) return '';
  const list = (xs) => (xs ?? []).map((x) => `- ${x}`).join('\n');
  return [
    '## Investigation (Investigator agent - verify against the code)',
    inv.requirement ? `**Requirement:** ${inv.requirement}` : '',
    inv.expectedBehavior ? `**Expected:** ${inv.expectedBehavior}` : '',
    inv.actualBehavior ? `**Actual:** ${inv.actualBehavior}` : '',
    inv.rootCause ? `**Likely root cause:** ${inv.rootCause}` : '',
    inv.relevantFiles?.length ? `**Relevant files:**\n${list(inv.relevantFiles)}` : '',
    inv.plan?.length ? `**Plan:**\n${list(inv.plan)}` : '',
    inv.ambiguities?.length ? `**Open points (non-blocking):**\n${list(inv.ambiguities)}` : '',
  ].filter(Boolean).join('\n');
}

export function investigatorPrompt({ ticketMarkdown, memory = '', appSubdir }) {
  const story = storyMode(ticketKind(ticketMarkdown), 'investigator');
  return `Investigate the Jira ticket below before anyone changes code. The app lives in \`${appSubdir}\`.\n\n${story ? `${story}\n\n` : ''}${memory}\n\n${ticketMarkdown}`;
}

/** Developer prompt = the original fix prompt + optional plan and memory (identical when both are absent). */
export function developerPrompt({ ticketMarkdown, appSubdir, inv = null, memory = '' }) {
  const extra = [planMarkdown(inv), memory].filter(Boolean).join('\n\n');
  return initialPrompt({ ticketMarkdown, appSubdir }) + (extra ? `\n\n${extra}` : '');
}

export function reviewerPrompt({ title, inv, dev, diff, round, kind = 'bug' }) {
  const story = storyMode(kind, 'reviewer');
  return `Review round ${round}. Jira${kind === 'story' ? ' Story' : ''}: ${title}
${story ? `\n${story}\n` : ''}
${planMarkdown(inv)}

## Developer's own summary (do not trust it - check the diff)
${dev ? `${dev.summary}\n${dev.details ?? ''}` : '(none)'}

## Diff (data)
${fence('diff', diff)}`;
}

export function securityPrompt({ diff, files }) {
  return `Security-review this change.\n\nChanged files:\n${files.map((f) => `- ${f}`).join('\n')}\n\n## Diff (data)\n${fence('diff', diff)}`;
}

export function riskPrompt({ title, inv, dev, diff, diffStat, review, kind = 'bug' }) {
  const findings = (review?.rounds?.at(-1)?.findings ?? []).map((f) => `- [${f.severity}] ${f.file ?? ''}: ${f.issue}`).join('\n');
  const story = storyMode(kind, 'risk');
  return `Assess risk and impact of this change. Jira${kind === 'story' ? ' Story' : ''}: ${title}
${story ? `\n${story}\n` : ''}
${planMarkdown(inv)}

## Developer's summary
${dev ? `${dev.summary}\n${dev.details ?? ''}` : '(none)'}

## Reviewer findings still open
${findings || '(none)'}

## Diff stat
${fence('', diffStat)}

## Diff (data)
${fence('diff', diff)}`;
}

export function reviewFeedbackPrompt({ findings, round }) {
  return `An independent reviewer (round ${round}) found problems in your change. Fix the blocking and major ones with the smallest change, keeping the change for the ticket intact. If you are sure a finding is wrong, leave the code and explain why in "details". Then finish with the same JSON block.

${findings.map((f, i) => `${i + 1}. [${f.severity}] ${f.file ?? ''}${f.line ? `:${f.line}` : ''} - ${f.issue}${f.suggestion ? `\n   Suggestion: ${f.suggestion}` : ''}`).join('\n')}`;
}

export function testFailurePrompt({ failures, logTail }) {
  return `Your change makes these existing tests fail (they pass on the base branch, so this is a regression). Fix the code - do not edit or delete the tests - keeping the change for the ticket intact. Then finish with the same JSON block.

Failing tests:
${failures.map((t) => `- ${t}`).join('\n')}

${fence('', logTail)}`;
}
