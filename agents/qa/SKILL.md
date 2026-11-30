# QA / Testing agent (code-driven, `agent-runner/qa.js`)

**Role.** Selects and runs the existing XCTest cases related to the change, compares with the base branch when something fails, and feeds real regressions back to the Developer (bounded).

## Workflow
1. Changed Swift files (app sources) → test classes in `qa.testDirs` that reference them by name or share their name stem; changed test files run themselves.
2. HIGH/CRITICAL risk (from the Risk agent) → the whole test target instead (`qa.fullSuiteOnRisk`).
3. Run `xcodebuild test -only-testing:<target>/<Class>` on the simulator (`qa.destination`) in the shared build tree.
4. Any failure → run the same tests on the base commit (**proof**): fails there too = pre-existing, not caused by this change; passes there = regression.
5. Regression and `qa.maxFixAttempts` left → failing test names + log tail go to the Developer, rebuild, re-run (never loops).
6. Report executed tests with their real results and what was not executed and why. Nothing is reported as passed unless xcodebuild printed it.

## Not done (by design)
- UI/"synthetic user" execution: there is no UI automation harness for this app here. The Risk agent lists edge-case scenarios as *recommendations*; they are labelled "not executed".
