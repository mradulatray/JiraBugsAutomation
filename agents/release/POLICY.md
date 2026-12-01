# Release - policy

- Pushes only `bugfix/<KEY>-…` (bugs) and `feature/<KEY>-…` (stories) branches, never protected branches; force-with-lease against the automation's own branch only.
- MRs are always created as Draft; an MR a human marked Ready is never turned back into Draft.
- Never merges, approves, deploys or deletes remote branches. Beta1 tags only via the portal button unless `postMerge.betaBuild.auto`.
- Jira writes: comments, the configured status move, the default Work Category when empty.
