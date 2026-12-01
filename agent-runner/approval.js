// Human approval gate for risky changes. Two checkpoints:
//   'plan'   - after the Investigator, BEFORE any code is written (planned files + the Investigator's own judgement)
//   'change' - after build + analysis, BEFORE anything is pushed (actual diff, risk level, security verdict)
// A job that hits a checkpoint stops in NEEDS_APPROVAL; the portal's Approve / Reject (with instructions) re-queues it.
// State per issue lives in <workspace>/approval.json: { request, approved: [category], feedback }.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const CATEGORIES = {
  library: 'Third-party / library code',
  sensitive: 'Security-sensitive area',
  size: 'Large change',
  risk: 'High risk',
  security: 'Security concerns',
  agent: 'Risky change flagged by the Investigator',
};

export const DEFAULT_APPROVAL = {
  enabled: true,
  // vendored libraries inside the app (matched against repo-relative paths); Pods/ + Podfile stay hard-blocked
  libraryPaths: ['(^|/)LocalPods/', '(?i)(^|/)(third_?party|3rdparty|vendors?|external_?librar(y|ies)|libraries|libs)/', '(^|/)Frameworks/', '\\.(xc)?framework/', '\\.bundle/', '(^|/)(Carthage|SourcePackages)/'],
  sensitive: true, // ask for login/auth/payment/keychain/network/deep-link code (agents.security.sensitivePaths)
  maxFiles: 10,
  maxLines: 500,
  onRisk: ['HIGH', 'CRITICAL'],
  onSecurity: ['fail', 'concerns'],
};

// notes on the QUEUED event set by the portal (the runner reads them)
export const APPROVED_PLAN_NOTE = 'approved: plan';
export const INSTRUCTIONS_NOTE = 'rejected: new instructions';

const toRegex = (p) => (p instanceof RegExp ? p : p.startsWith('(?i)') ? new RegExp(p.slice(4), 'i') : new RegExp(p));
const list = (xs, n = 6) => xs.slice(0, n).join(', ') + (xs.length > n ? ` +${xs.length - n} more` : '');

export function approvalSettings(config, sensitiveDefault = []) {
  const a = { ...DEFAULT_APPROVAL, ...(config.approval ?? {}) };
  return {
    ...a,
    library: (a.libraryPaths ?? []).map(toRegex),
    sensitiveRes: a.sensitive === false ? [] : (config.agents?.security?.sensitivePaths ?? sensitiveDefault).map(toRegex),
  };
}

function fileReasons(files, s) {
  const out = [];
  const lib = files.filter((f) => s.library.some((re) => re.test(f)));
  if (lib.length) out.push({ category: 'library', text: `changes library code: ${list(lib)}`, files: lib });
  const sens = files.filter((f) => !lib.includes(f) && s.sensitiveRes.some((re) => re.test(f)));
  if (sens.length) out.push({ category: 'sensitive', text: `touches security-sensitive code: ${list(sens)}`, files: sens });
  return out;
}

/** Checkpoint 1: the Investigator's plan (before code). */
export function planReasons(inv, s) {
  if (!inv || !s.enabled) return [];
  const files = (Array.isArray(inv.relevantFiles) ? inv.relevantFiles : []).map(String);
  const out = fileReasons(files, s);
  if (files.length > s.maxFiles) out.push({ category: 'size', text: `plan touches ${files.length} files (limit ${s.maxFiles})` });
  if (inv.approvalNeeded === true || inv.approvalNeeded === 'true') {
    out.push({ category: 'agent', text: String(inv.approvalReason || 'the Investigator marked this change as risky').slice(0, 400) });
  }
  return out;
}

/** Checkpoint 2: the actual change (after build + analysis, before push). */
export function changeReasons({ files = [], lines = 0, analysis = null }, s) {
  if (!s.enabled) return [];
  const out = fileReasons(files, s);
  if (files.length > s.maxFiles || lines > s.maxLines) out.push({ category: 'size', text: `change is ${files.length} files / ${lines} lines (limits ${s.maxFiles} files / ${s.maxLines} lines)` });
  const level = analysis?.risk?.output?.riskLevel;
  if (level && s.onRisk.includes(level)) out.push({ category: 'risk', text: `Risk agent: ${level} - ${String(analysis.risk.output.justification ?? '').slice(0, 300)}` });
  const verdict = analysis?.security?.output?.verdict;
  if (verdict && s.onSecurity.includes(verdict)) out.push({ category: 'security', text: `Security agent: ${verdict} - ${String(analysis.security.output.summary ?? '').slice(0, 300)}` });
  if (analysis?.security?.required) out.push({ category: 'security', text: 'security-sensitive change and the Security agent did not complete' });
  return out;
}

/** "3 files changed, 40 insertions(+), 2 deletions(-)" -> 42 */
export function diffLines(stat) {
  const last = String(stat ?? '').trim().split('\n').at(-1) ?? '';
  return [...last.matchAll(/(\d+) (insertion|deletion)/g)].reduce((n, m) => n + Number(m[1]), 0);
}

const file = (dir) => path.join(dir, 'approval.json');

export function readApproval(dir) {
  try {
    return JSON.parse(readFileSync(file(dir), 'utf8'));
  } catch {
    return { approved: [], feedback: null, request: null };
  }
}

export function writeApproval(dir, state) {
  writeFileSync(file(dir), JSON.stringify(state, null, 2), { mode: 0o600 });
}

export function clearApproval(dir) {
  if (existsSync(file(dir))) rmSync(file(dir), { force: true });
}

/** Reasons not covered by an earlier approval of the same category. */
export function pendingReasons(reasons, state) {
  const ok = new Set(state?.approved ?? []);
  return reasons.filter((r) => !ok.has(r.category));
}

/** Extra prompt text for the Developer/Investigator after an approval or a rejection with instructions. */
export function approvalPrompt(state) {
  const parts = [];
  if (state?.approved?.length) {
    parts.push(`## Approved by the developer\nThe developer reviewed the plan and approved: ${state.approved.map((c) => CATEGORIES[c] ?? c).join(', ')}. You may make those changes, but keep them as small as possible.`);
  }
  if (state?.feedback) {
    parts.push(`## Instructions from the developer (they rejected the previous approach)\n${String(state.feedback).slice(0, 4000)}`);
  }
  return parts.join('\n\n');
}

/** "Approve": the pending request's categories become approved. Returns the stage that was approved ('plan' | 'change'). */
export function approveRequest(dir) {
  const st = readApproval(dir);
  if (!st.request) throw new Error('Nothing is waiting for approval');
  const stage = st.request.stage;
  st.approved = [...new Set([...(st.approved ?? []), ...st.request.reasons.map((r) => r.category)])];
  st.history = [...(st.history ?? []), { decision: 'approved', stage, categories: st.request.reasons.map((r) => r.category), at: new Date().toISOString() }].slice(-20);
  st.request = null;
  writeApproval(dir, st);
  return stage;
}

/** "Reject": nothing is approved; the developer's instructions steer a fresh run. */
export function rejectRequest(dir, instructions) {
  const text = String(instructions ?? '').trim();
  if (text.length < 3 || text.length > 4000) throw new Error('Tell Claude what to do instead (3-4000 characters)');
  const st = readApproval(dir);
  st.history = [...(st.history ?? []), { decision: 'rejected', stage: st.request?.stage ?? null, at: new Date().toISOString() }].slice(-20);
  writeApproval(dir, { approved: [], feedback: text, request: null, history: st.history });
}
