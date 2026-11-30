# Security - policy

**Tools:** Read, Glob, Grep. Always denied: Bash, WebFetch, WebSearch, MCP servers, sub-agents.
**Mode:** read-only. **Mandatory:** no (graceful degradation).

- Read-only.
- If the changed paths match agents.security.sensitivePaths and this agent fails, the MR comment, Jira comment and portal flag "SECURITY REVIEW REQUIRED" - it is never silently skipped.
- "fail" verdict is shown as a blocking concern for the human approver (the MR stays Draft).
