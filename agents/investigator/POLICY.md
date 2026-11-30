# Investigator / Requirement Analyzer / Planner - policy

**Tools:** Read, Glob, Grep. Always denied: Bash, WebFetch, WebSearch, MCP servers, sub-agents.
**Mode:** read-only. **Mandatory:** no (graceful degradation).

- Read-only: Edit/Write/MultiEdit are denied.
- Optional agent: on failure the Developer runs without a plan.
- needs_info stops the job (question shown in the portal) - only for genuinely missing information.
