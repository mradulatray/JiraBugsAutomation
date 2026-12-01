# Release agent (code-driven)

Existing, unchanged behaviour, now documented as an agent:
- `gitlab-integration/publisher.js` - push `bugfix/*` / `feature/*`, open/update the **Draft** MR, post the analysis comment (once per commit).
- `gitlab-integration/mrWatcher.js` - follow the MR; after **a human merges it in GitLab**: optional beta1 tag (Jenkins debug build), Jira comment, Jira status, memory record, cleanup.

## Human approval gateway
The service never approves or merges. Your merge in GitLab *is* the approval. Review threads or "changes requested" go back to the Developer (portal button or `review.autoFix`) and update the same MR.
