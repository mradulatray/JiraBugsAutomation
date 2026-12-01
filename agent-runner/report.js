// MR analysis comment (16 sections), short MR-description summary and Jira lines - built only from
// recorded evidence (analysis.json, result.json, agent outputs). Anything that did not run says so.
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const REPORT_MARK = (sha) => `<!-- ngauto-analysis:${sha} -->`;

export function readAnalysis(workspaceDir) {
  try {
    return JSON.parse(readFileSync(path.join(workspaceDir, 'analysis.json'), 'utf8'));
  } catch {
    return null;
  }
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const bullets = (xs, f = (x) => x) => (xs?.length ? xs.map((x) => `- ${f(x)}`).join('\n') : '_None identified._');
const areas = (xs) => bullets(xs, (x) => `**${esc(x.area)}** - ${esc(x.reason)}`);

function securityText(sec) {
  if (!sec || sec.status === 'skipped') return sec?.required ? '⚠️ **SECURITY REVIEW REQUIRED** - the change touches security-sensitive code and the Security agent was disabled.' : '_Security agent disabled._';
  if (sec.status !== 'ok') return `${sec.required ? '⚠️ **SECURITY REVIEW REQUIRED** - security-sensitive change and ' : ''}the Security agent did not complete (${esc(sec.error)}). A human security review is needed.`;
  const o = sec.output;
  return [`Verdict: **${o.verdict}**${o.sensitive ? ' (security-sensitive change)' : ''}. ${esc(o.summary)}`, ...(o.findings ?? []).map((f) => `- [${f.severity}] ${esc(f.file)}: ${esc(f.issue)} → ${esc(f.suggestion)}`)].join('\n');
}

function reviewText(rv) {
  if (!rv || rv.status === 'skipped') return '_AI review disabled._';
  if (rv.status === 'failed') return `The Reviewer agent did not complete (${esc(rv.error)}).`;
  const last = rv.rounds.at(-1);
  const head = rv.status === 'approved'
    ? `Approved by the independent Reviewer agent after ${rv.rounds.length} round(s).`
    : `⚠️ Blocking findings remain after ${rv.rounds.length} round(s) - please check them.`;
  const fixed = rv.rounds.length > 1 ? `\nEarlier rounds: ${rv.rounds.slice(0, -1).map((r) => `round ${r.round}: ${r.findings.filter((f) => f.severity === 'blocking').length} blocking finding(s) fixed by the Developer`).join('; ')}.` : '';
  const open = (last?.findings ?? []).map((f) => `- [${f.severity}] ${esc(f.file)}${f.line ? `:${f.line}` : ''}: ${esc(f.issue)}${f.suggestion ? ` → ${esc(f.suggestion)}` : ''}`).join('\n');
  return `${head}${fixed}${open ? `\n${open}` : ''}${last?.challenge ? `\n\n**Challenger:** ${esc(last.challenge)}` : ''}`;
}

function testsText(qa, buildCmd) {
  const executed = [`- ✅ Compile check: \`${buildCmd}\` - **succeeded**`];
  for (const t of qa?.executed ?? []) executed.push(`- ${t.result === 'passed' ? '✅' : '❌'} \`${t.test}\` - **${t.result}**${qa.preExisting?.includes(t.test) ? ' (also fails on the base branch - pre-existing)' : ''}`);
  const notRun = (qa?.notExecuted ?? []).map((n) => `- ${esc(n.what)} - ${esc(n.reason)}`);
  if (!qa) notRun.push('- XCTest - QA agent disabled');
  notRun.push('- Manual / UI testing on a device or simulator - not automated; see the recommended QA cases');
  return { executed: executed.join('\n'), notExecuted: notRun.join('\n') };
}

/** Full MR comment. */
export function buildMrReport({ key, title, jiraUrl, dev, analysis, buildCmd, branch, target }) {
  const risk = analysis?.risk?.status === 'ok' ? analysis.risk.output : null;
  const inv = analysis?.investigator ?? null;
  const tests = testsText(analysis?.qa, buildCmd);
  const limitations = [...(analysis?.limitations ?? [])];
  if (!risk) limitations.push(`Risk/impact analysis did not run${analysis?.risk?.error ? ` (${analysis.risk.error})` : ''}; the impact below is the Developer agent's own estimate.`);
  if (risk?.limitations) limitations.push(risk.limitations);
  const devImpact = dev?.impact;
  return [
    REPORT_MARK(analysis?.headSha ?? 'none'),
    `## 🤖 ngauto analysis - ${risk ? `risk **${risk.riskLevel}**` : 'risk not assessed'}`,
    '',
    `### 1. Jira\n[${key}](${jiraUrl}) - ${esc(title)}`,
    `### 2. Change summary\n${esc(dev?.summary ?? '(unknown)')}\n\n${esc(dev?.details ?? '')}`,
    `### 3. Reason for the change\n${esc(inv?.rootCause ?? dev?.details ?? 'See the Jira ticket.')}${inv?.expectedBehavior ? `\n\nExpected: ${esc(inv.expectedBehavior)}` : ''}`,
    `### 4. Implementation approach\n${inv?.plan?.length ? bullets(inv.plan, esc) : esc(dev?.details ?? '')}\n\nBranch \`${branch}\` → \`${target}\`.`,
    `### 5. Overall risk\n**${risk?.riskLevel ?? (devImpact?.risk ? `${devImpact.risk.toUpperCase()} (Developer estimate)` : 'not assessed')}**`,
    `### 6. Risk justification\n${esc(risk?.justification ?? 'Risk agent did not run.')}`,
    `### 7. Directly modified\n${risk ? areas(risk.direct) : bullets(analysis?.files ?? [], (f) => `\`${f}\``)}`,
    `### 8. Indirectly affected\n${risk ? areas(risk.indirect) : bullets(devImpact?.areas ?? [], esc)}${risk?.potential?.length ? `\n\n**Potentially affected (inferred from dependencies):**\n${areas(risk.potential)}` : ''}`,
    `### 9. Potential regression scenarios\n${bullets(risk?.regressionScenarios ?? [], esc)}`,
    `### 10. Security\n${securityText(analysis?.security)}`,
    `### 11. Performance\n${esc(risk?.performance ?? 'Not assessed.')}${risk?.compatibility ? `\n\n**Compatibility:** ${esc(risk.compatibility)}` : ''}`,
    `### 12. Tests executed (actual results)\n${tests.executed}`,
    `### 13. Tests not executed\n${tests.notExecuted}`,
    `### 14. Build and validation\nCompile check passed. AI code review: ${reviewText(analysis?.review)}`,
    `### 15. Remaining concerns and limitations\n${bullets(limitations, esc)}`,
    `### 16. Recommended QA test cases\n${bullets(risk?.qaTestCases ?? devImpact?.retest ?? [], esc)}${risk?.edgeCases?.length ? `\n\n**Real-user edge cases (recommended, not executed):**\n${bullets(risk.edgeCases, esc)}` : ''}`,
    '',
    '_Generated from recorded agent evidence. Nothing above is marked as passed unless it actually ran. The MR stays Draft until a human reviews and merges it._',
  ].join('\n\n');
}

/** One-paragraph summary for the MR description. */
export function mrSummary(analysis) {
  const risk = analysis?.risk?.status === 'ok' ? analysis.risk.output : null;
  if (!analysis) return [];
  const qa = analysis.qa;
  const passed = qa?.executed?.filter((t) => t.result === 'passed').length ?? 0;
  return [
    `**Risk:** ${risk ? `${risk.riskLevel} - ${esc(risk.justification).slice(0, 300)}` : 'not assessed'}`,
    `**AI review:** ${analysis.review?.status ?? 'n/a'} · **Security:** ${analysis.security?.required && analysis.security.status !== 'ok' ? '⚠️ REVIEW REQUIRED' : analysis.security?.output?.verdict ?? analysis.security?.status ?? 'n/a'} · **Tests:** ${qa ? `${passed}/${qa.executed?.length ?? 0} passed` : 'not run'}`,
    '_Full analysis: see the ngauto comment below._',
  ];
}

/** Plain-text lines for Jira comments (risk + impact). */
/** Shortens text at a word boundary (never mid-word) and marks the cut with "…". */
export function clipWords(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = cut.lastIndexOf(' ');
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.(-]+$/, '')}…`;
}

/** Whole sentences of a text up to `max` chars (at least the first one), so a step keeps its expected result. */
export function firstSentence(text, max = 170) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  const parts = s.split(/(?<=[.!?])\s+(?=[A-Z(])/);
  let out = parts[0];
  for (const p of parts.slice(1)) {
    if (`${out} ${p}`.length > max) break;
    out = `${out} ${p}`;
  }
  return out;
}

/**
 * Short risk + impact block for Jira comments: risk level, every impact area, every retest step (each kept short).
 * Empty when the Risk agent did not run; callers then fall back to the developer's impact (impactLines).
 */
export function jiraRiskLines(analysis) {
  const risk = analysis?.risk?.status === 'ok' ? analysis.risk.output : null;
  if (!risk) return [];
  const areas = [...(risk.direct ?? []), ...(risk.indirect ?? [])].map((x) => clipWords(x.area, 100)).filter(Boolean);
  const tests = (risk.qaTestCases ?? []).map((c) => clipWords(firstSentence(c), 200)).filter(Boolean);
  return [
    `Risk: ${risk.riskLevel}`,
    ...(areas.length ? ['', 'Impact area:', ...areas.map((a) => `- ${a}`)] : []),
    ...(tests.length ? ['', 'Please retest:', ...tests.map((t, i) => `${i + 1}. ${t}`)] : []),
    ...(analysis.security?.required && analysis.security.status !== 'ok' ? ['', 'SECURITY REVIEW REQUIRED'] : []),
  ];
}
