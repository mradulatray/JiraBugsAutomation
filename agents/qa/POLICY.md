# QA - policy

- Runs only `xcodebuild test` with the configured scheme/destination; no network calls of its own, no edits.
- Test failures caused by the environment (simulator missing, build setup) are reported as "not executed", never as passed or failed tests.
- Self-healing is bounded by `qa.maxFixAttempts` (default 1).
- Optional agent: if it cannot run, the MR comment says so and why.
- `qa.destination` must name a simulator that exists on this Mac **with its OS version** (e.g. `platform=iOS Simulator,name=iPhone 16,OS=18.3.1`); without `OS=` xcodebuild looks for the newest SDK's runtime and finds no device. Check with `xcrun simctl list devices available`.
