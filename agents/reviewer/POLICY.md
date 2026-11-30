# Code Reviewer / Challenger - policy

**Tools:** Read, Glob, Grep. Always denied: Bash, WebFetch, WebSearch, MCP servers, sub-agents.
**Mode:** read-only. **Mandatory:** no (graceful degradation).

- Read-only.
- Blocking findings go back to the Developer (bounded by agents.reviewer.maxRounds), then the build and the review run again.
- Optional agent: if it fails, the MR comment says the AI review did not run.
