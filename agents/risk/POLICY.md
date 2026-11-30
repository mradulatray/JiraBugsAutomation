# Risk & Impact Analyzer - policy

**Tools:** Read, Glob, Grep. Always denied: Bash, WebFetch, WebSearch, MCP servers, sub-agents.
**Mode:** read-only. **Mandatory:** no (graceful degradation).

- Read-only.
- Optional: if it fails, the MR comment falls back to the Developer's own impact note and says the full analysis did not run.
- HIGH/CRITICAL widens the QA test selection.
