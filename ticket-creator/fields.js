// Ticket content -> Jira fields, validation and duplicate scoring for the portal's "Create ticket" tab.
// Bug rules follow the bug-logger skill: summary "[Platform] - ..." <= 100 chars, P1-P4, S1-S4,
// components copied exactly from the live project list, label on every ticket.
// Story: user story + description + acceptance criteria; Epic Link and other project rules come from Jira (jiraFields.js).
import { extrasToJira, normalizeExtraValue, validateExtras } from './jiraFields.js';

export const ISSUE_TYPES = ['Bug', 'Story'];
const ACCOUNT_ID_RE = /^[A-Za-z0-9:_-]{6,128}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

const clean = (s, max) => String(s ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const oneLine = (s, max) => clean(s, max * 2).replace(/\s+/g, ' ').slice(0, max);
const lines = (v, max, n) => (Array.isArray(v) ? v : String(v ?? '').split('\n'))
  .map((s) => oneLine(String(s).replace(/^\s*(\d+[.)]|[-*•])\s*/, ''), max))
  .filter(Boolean)
  .slice(0, n);

/** Normalises a ticket coming from the browser or the drafter (no checks against Jira yet). */
export function normalizeTicket(t = {}) {
  const extra = {};
  if (t.extra && typeof t.extra === 'object' && !Array.isArray(t.extra)) {
    for (const [k, v] of Object.entries(t.extra).slice(0, 40)) if (/^(customfield_\d+|[a-z][A-Za-z]{1,30})$/.test(k)) extra[k] = v;
  }
  const epic = oneLine(t.epicKey, 30).toUpperCase();
  return {
    issueType: ISSUE_TYPES.includes(t.issueType) ? t.issueType : 'Bug',
    project: oneLine(t.project, 20).toUpperCase(),
    summary: oneLine(t.summary, 300),
    description: clean(t.description, 10_000),
    steps: lines(t.steps, 500, 30),
    expected: clean(t.expected, 2000),
    actual: clean(t.actual, 4000),
    userStory: clean(t.userStory, 2000),
    acceptance: lines(t.acceptance, 500, 30),
    priority: oneLine(t.priority, 4).toUpperCase(),
    severity: oneLine(t.severity, 4).toUpperCase(),
    assigneeId: oneLine(t.assigneeId ?? t.assignee?.accountId, 128),
    assigneeName: oneLine(t.assigneeName ?? t.assignee?.displayName ?? t.assignee?.name, 120),
    components: [...new Set((Array.isArray(t.components) ? t.components : []).map((c) => oneLine(c, 200)).filter(Boolean))].slice(0, 15),
    links: [...new Set((Array.isArray(t.links) ? t.links : []).map((k) => oneLine(k, 30).toUpperCase()))].filter((k) => ISSUE_KEY_RE.test(k)).slice(0, 5),
    epicKey: ISSUE_KEY_RE.test(epic) ? epic : '',
    extra,
  };
}

/** Keeps only the extras the plan knows, normalised (labels, not ids). */
export function applyPlan(t, plan) {
  const extra = {};
  for (const f of plan?.extras ?? []) {
    const v = normalizeExtraValue(f, t.extra?.[f.id]);
    if (v !== undefined) extra[f.id] = v;
  }
  return { ...t, extra };
}

/**
 * Returns a list of problems (empty = valid).
 * liveComponents = names from Jira, or null when unknown; plan = planFields() result, or null when unknown.
 */
export function validateTicket(t, cfg, liveComponents, plan = null) {
  const problems = [];
  const bug = t.issueType === 'Bug';
  const required = bug
    ? ['project', 'summary', 'description', 'expected', 'actual', 'priority', 'severity']
    : ['project', 'summary', 'description', 'userStory', 'priority'];
  const label = { userStory: 'user story', expected: 'expected result', actual: 'actual result' };
  for (const f of required) if (!t[f]) problems.push(`${label[f] ?? f} is missing`);
  if (bug && !t.steps.length) problems.push('add at least one step to reproduce');
  if (!bug && !t.acceptance.length) problems.push('add at least one acceptance criterion');
  if (bug && !t.assigneeId) problems.push('choose an assignee');
  if (problems.length) return problems;
  if (!cfg.projects[t.project]) problems.push(`project must be one of ${Object.keys(cfg.projects).join(', ')}`);
  const max = cfg.issueTypes?.[t.issueType]?.summaryMax ?? 100;
  if (t.summary.length > max) problems.push(`summary is ${t.summary.length} characters; the limit is ${max}`);
  if (!cfg.priorities.includes(t.priority)) problems.push(`priority must be one of ${cfg.priorities.join(', ')}`);
  if (bug && !cfg.severity.map[t.severity]) problems.push(`severity must be one of ${Object.keys(cfg.severity.map).join(', ')}`);
  if (t.assigneeId && !ACCOUNT_ID_RE.test(t.assigneeId)) problems.push('assignee is not a valid Jira account');
  if (liveComponents) {
    const unknown = t.components.filter((c) => !liveComponents.includes(c));
    if (unknown.length) problems.push(`these components don't exist in ${t.project}: ${unknown.join(', ')}`);
  }
  const compsRequired = plan ? plan.componentsRequired : bug && cfg.projects[t.project]?.componentsRequired;
  if (!t.components.length && compsRequired) problems.push(`${t.project} ${t.issueType} needs at least one component`);
  if (plan) {
    if (plan.epic?.required && !t.epicKey) problems.push('choose an epic (Epic Link is required)');
    problems.push(...validateExtras(t.extra, plan));
    if (plan.blockers.length) problems.push(`Jira requires fields this form can't fill: ${plan.blockers.join(', ')}. Create it in Jira instead.`);
  }
  return problems;
}

const para = (text) => ({ type: 'paragraph', content: text ? text.split('\n').flatMap((line, i) => [...(i ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : [])]) : [] });
const heading = (text) => ({ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text }] });
const paras = (text) => text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map(para);
const list = (type, items) => ({ type, content: items.map((s) => ({ type: 'listItem', content: [para(s)] })) });

/** Description in Atlassian Document Format. Bug: Description/Steps/Expected/Actual. Story: User Story/Description/Acceptance Criteria. */
export function buildAdf(t) {
  const content = t.issueType === 'Story'
    ? [heading('User Story'), ...paras(t.userStory), heading('Description'), ...paras(t.description), heading('Acceptance Criteria'), list('bulletList', t.acceptance)]
    : [heading('Description'), ...paras(t.description), heading('Steps to Reproduce'), list('orderedList', t.steps), heading('Expected Result'), ...paras(t.expected), heading('Actual Result'), ...paras(t.actual)];
  return { type: 'doc', version: 1, content };
}

export function buildFields(t, cfg, plan = null) {
  const fields = {
    project: { key: t.project },
    issuetype: { id: cfg.issueTypes?.[t.issueType]?.id ?? cfg.issueTypeId ?? '1' },
    summary: t.summary,
    description: buildAdf(t),
    priority: { name: t.priority },
    labels: [cfg.label],
    components: t.components.map((name) => ({ name })),
  };
  if (t.assigneeId) fields.assignee = { accountId: t.assigneeId };
  if (t.issueType === 'Bug') fields[cfg.severity.field] = { value: cfg.severity.map[t.severity] };
  if (plan) Object.assign(fields, extrasToJira(t.extra, plan, t.epicKey));
  return fields;
}

// ---------- duplicate detection ----------

const STOP = new Set(('a an the and or but if on in at to for of with from by is are was were be been not no it its this that ' +
  'when while after before user users page screen getting shows showing shown issue issues problem bug bugs error ' +
  'should does do did not able unable instead there their they them then than into also only same click clicking tap tapping ' +
  'android ios desktop msite app web mobile platform want need needs story new add adding allow').split(' '));

function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

export function tokens(text) {
  return new Set(String(text ?? '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').match(/[a-z0-9]+/g)?.filter((w) => w.length > 2 && !STOP.has(w)).map(stem) ?? []);
}

/** The text that describes the ticket's symptom/goal besides the summary. */
const body = (t) => (t.issueType === 'Story' ? `${t.userStory ?? ''} ${(t.acceptance ?? []).join(' ')}` : t.actual ?? '');

/** Up to 8 search words: the drafter's keywords first, then summary words. */
export function searchWords(t) {
  const out = [];
  for (const w of [...tokens(t.keywords), ...tokens(t.summary), ...tokens(body(t))]) if (!out.includes(w)) out.push(w);
  return out.slice(0, 8);
}

export function duplicateJql(project, words, issueType = 'Bug') {
  // words are [a-z0-9]+ only (from tokens()), issueType is from ISSUE_TYPES: both safe inside quotes
  const type = ISSUE_TYPES.includes(issueType) ? issueType : 'Bug';
  return `project = "${project}" AND issuetype = "${type}" AND (${words.map((w) => `text ~ "${w}*"`).join(' OR ')}) ORDER BY created DESC`;
}

const dice = (a, b) => (a.size + b.size ? (2 * [...a].filter((x) => b.has(x)).length) / (a.size + b.size) : 0);
const coverage = (a, b) => (a.size ? [...a].filter((x) => b.has(x)).length / a.size : 0);

/**
 * 0-100. Summary-to-summary similarity carries most weight; the rest is how much of the new ticket's
 * wording (summary + actual result / user story) shows up anywhere in the existing issue.
 */
export function similarity(t, candidate) {
  const s1 = tokens(t.summary);
  const s2 = tokens(candidate.summary);
  const all1 = tokens(`${t.summary} ${body(t)} ${t.keywords ?? ''}`);
  const all2 = tokens(`${candidate.summary} ${candidate.description ?? ''}`);
  return Math.round(100 * (0.6 * dice(s1, s2) + 0.4 * coverage(all1, all2)));
}

const SHARED = (a, b) => [...tokens(a)].filter((w) => tokens(b).has(w)).slice(0, 6);

/** Ranks Jira search hits; keeps those scoring >= minScore, best first. */
export function rankDuplicates(t, issues, { minScore = 30, limit = 5, threshold = 70 } = {}) {
  return issues
    .map((c) => {
      const score = similarity(t, c);
      return { ...c, score, likely: score >= threshold, shared: SHARED(`${t.summary} ${body(t)}`, `${c.summary} ${c.description ?? ''}`) };
    })
    .filter((c) => c.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
