// Job lifecycle. Every state change goes through canTransition(); nothing skips the
// human gate at MR_DRAFT (no transition leads from automation to an approved/merged MR -
// MERGED is only ever set by observing GitLab after a human merges).
export const TRANSITIONS = Object.freeze({
  QUEUED: ['FETCHING', 'CANCELLED'],
  FETCHING: ['ANALYZING', 'NEEDS_INFO', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  // CHANGES_REQUESTED: a review-fix run (re-queue mode 'review') that produced no change / asked a question.
  // NEEDS_APPROVAL: the plan is risky (library / sensitive / large) - a human approves before code is written.
  ANALYZING: ['IMPLEMENTING', 'NEEDS_INFO', 'NEEDS_APPROVAL', 'CHANGES_REQUESTED', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  IMPLEMENTING: ['VALIDATING', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  VALIDATING: ['VALIDATED', 'REVIEWING', 'PUSHING', 'NEEDS_APPROVAL', 'VALIDATION_FAILED', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  // Multi-agent analysis after a green build: reviewer ⇄ developer loop, then risk/impact, security, QA tests.
  // NEEDS_APPROVAL: the finished change is risky - a human approves before anything is pushed.
  REVIEWING: ['VALIDATED', 'NEEDS_APPROVAL', 'VALIDATION_FAILED', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  // Compiled OK, committed locally, waiting for Phase 6 to push + open the Draft MR.
  VALIDATED: ['PUSHING', 'QUEUED', 'CANCELLED'],
  PUSHING: ['MR_DRAFT', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  MR_DRAFT: ['MERGED', 'CHANGES_REQUESTED', 'MR_CLOSED', 'QUEUED', 'CANCELLED'],
  // Set by the MR watcher (new unresolved review threads); QUEUED = review-fix run; MR_DRAFT = threads resolved.
  CHANGES_REQUESTED: ['QUEUED', 'MR_DRAFT', 'MERGED', 'MR_CLOSED', 'CANCELLED'],
  // Post-merge steps (Jira comment/transition, beta tag, cleanup) run while the job stays MERGED.
  MERGED: ['STAGING_PENDING', 'CANCELLED'],
  STAGING_PENDING: ['PIPELINE_RUNNING', 'CANCELLED'],
  PIPELINE_RUNNING: ['STAGING_DEPLOYED', 'PIPELINE_FAILED'],
  PIPELINE_FAILED: ['STAGING_PENDING', 'CANCELLED'],
  NEEDS_INFO: ['QUEUED', 'CANCELLED'],
  // Approve -> QUEUED (write the code / push the MR) or VALIDATED (no GitLab token); Reject -> QUEUED with instructions.
  NEEDS_APPROVAL: ['QUEUED', 'VALIDATED', 'CANCELLED'],
  VALIDATION_FAILED: ['QUEUED', 'CANCELLED'],
  FAILED: ['QUEUED', 'CANCELLED'],
  INTERRUPTED: ['QUEUED', 'CANCELLED'],
  CANCELLED: [],
  MR_CLOSED: [],
  STAGING_DEPLOYED: [],
});

export const STATES = Object.freeze(Object.keys(TRANSITIONS));

// Finished for good: a new assignment of the same issue may start a new job.
// MERGED counts as finished: if the bug is reopened and re-assigned, a new job may start.
export const TERMINAL_STATES = Object.freeze(['CANCELLED', 'MR_CLOSED', 'MERGED', 'STAGING_DEPLOYED']);

// States where a process is doing work; after a crash/restart they become INTERRUPTED
// and only resume when the user explicitly runs `ngauto resume`.
export const TRANSIENT_STATES = Object.freeze(['FETCHING', 'ANALYZING', 'IMPLEMENTING', 'VALIDATING', 'REVIEWING', 'PUSHING']);

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to));
}
