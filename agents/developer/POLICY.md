# Developer - policy

**Tools:** Read, Glob, Grep, Edit, MultiEdit, Write, TodoWrite. Always denied: Bash, WebFetch, WebSearch, MCP servers, sub-agents.
**Mode:** may edit files in the issue worktree. **Mandatory:** yes.

- May edit files only inside the issue worktree and only under repo.appSubdir.
- Forbidden paths are enforced again in code after the run (commit is refused).
- No shell, no network, no MCP; cannot commit, push or touch Jira/GitLab.
- Mandatory agent: if it fails the job fails (nothing to review).
