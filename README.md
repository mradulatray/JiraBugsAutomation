# ng-automation

Local Jira → Claude Code → GitLab **Draft** MR automation for the NaukriGulf iOS app.
Lives outside the iOS repo on purpose: the agent never sees or edits its own guardrails.

## Status

| Phase | Scope | State |
|---|---|---|
| 1 | Scaffold, config, Keychain secrets, redacting logger, CLI, launchd | ✅ done |
| 2 | Express listener on 127.0.0.1, raw body, rate limit, kill switch | ✅ done |
| 3 | HMAC verification, Jira event filter, dedupe, SQLite job queue | ✅ done |
| 4 | Jira REST fetch, TICKET.md builder, reconciler (polling) | ✅ done |
| 5 | Agent runner: worktree, headless Claude fix, commit, xcodebuild check, macOS notifications | ✅ done |
| 6 | Push branch + GitLab Draft MR (VALIDATED → PUSHING → MR_DRAFT); needs `gitlab-token` | ✅ done |
| 7–10 | MR watcher: review threads → Claude fix, merge → Jira comment/status, beta1 tag, cleanup | ✅ done |
| 11 | Multi-agent: investigator, reviewer loop, risk/impact, security, QA tests, memory, health, MR analysis | ✅ done |

### Multi-agent pipeline (`agents.enabled`, default on)

```
ANALYZING   memory search → Investigator (read-only: requirement, root cause, plan; may stop with NEEDS_INFO)
            → Developer (mandatory, edits)                                           → commit → build (+fix loop)
REVIEWING   Reviewer/Challenger (read-only) ⇄ Developer, ≤ agents.reviewer.maxRounds, rebuild each round
            → Risk ∥ Security (read-only, parallel, independent)
            → QA: impact-selected XCTests (whole target for HIGH/CRITICAL) on the simulator; on failure the same
              tests on the base commit = proof (pre-existing vs regression); regression → Developer, ≤ qa.maxFixAttempts
            → analysis.json
MR_DRAFT    MR description risk summary + 16-section analysis comment (once per commit) + Jira comment with risk
MERGED      … + verified fix stored in memory; MR closed → rejected approach stored
```

- Agents live in `agents/<name>/` (`SKILL.md` = prompt, `POLICY.md`, `CONTRACT.json`); see `agents/README.md`.
- Optional agents degrade gracefully: a failure is recorded and the report says what did not run. A
  security-sensitive change (`agents.security.sensitivePaths`) whose Security run failed is flagged
  **SECURITY REVIEW REQUIRED** on the MR, in Jira and in the portal.
- Every attempt is audited in `agent_runs` (portal: job → Details → Agents; **Agents** tab = health: success
  rate, failures, retries, time, cost). Evidence per job: `~/.ngauto/workspaces/<KEY>/evidence/`.
- Human approval gateway: nothing is ever approved or merged by the service; your GitLab merge is the approval.
- Cost: roughly 4–7 Claude runs per bug instead of 1. Turn single agents off with `agents.<name>.enabled: false`,
  everything with `agents.enabled: false` (previous single-run behaviour).

### Approval gate for risky changes (`approval` in config)

A risky job stops in **NEEDS_APPROVAL** (portal: *Needs you* → Approve / Reject with instructions):

| Checkpoint | When | Asks if |
|---|---|---|
| plan | after the Investigator, **before any code is written** | plan touches library code (`ThirdParty/`, `Frameworks/`, `LocalPods/`, `*.framework`…), security-sensitive code (login/auth/payment/keychain/network…), > `maxFiles` files, or the Investigator flags it (`approvalNeeded`: dependency, API contract, migration, removing a feature, shared core component) |
| change | after build + analysis, **before anything is pushed** | the real diff touches library/sensitive code, > `maxFiles` files or > `maxLines` lines, risk in `onRisk` (HIGH/CRITICAL), Security verdict in `onSecurity` (fail/concerns) |

Approve plan → Claude writes exactly the approved plan; approve change → push + Draft MR. Reject → fresh run with
your instructions (given to Investigator and Developer). Categories you approved are not asked again in the same run.
`Pods/` and `Podfile` stay hard-blocked (need `pod install`). Turn off with `approval.enabled: false`.

### After the Draft MR (`gitlab-integration/mrWatcher.js`, every `gitlab.watch.intervalSec` = 180 s)

```
MR_DRAFT ⇄ CHANGES_REQUESTED   unresolved review threads (new ones flip it; all resolved flips back)
           └─ "Fix review comments" (portal) or review.autoFix → QUEUED (mode review): Claude edits the
              same branch → build → push (MR updated, stays Ready if a human marked it so) → MR note
MR merged → MERGED, then each step once (retried ≤ 5×, "Retry failed steps" in the portal):
   beta        postMerge.betaBuild.auto (default off; portal button "Start debug build"): next free
               vX.Y.N-beta1 tag on the merge commit → Jenkins archive_debug + Firebase
   comment     postMerge.jiraComment (on): Jira comment with MR link, change, merge commit, tag
   transition  postMerge.jiraTransition ("" = off, e.g. "Resolved"): move the Jira issue
   cleanup     postMerge.cleanup (on): remove ~/.ngauto/workspaces/<KEY>/repo + local bugfix/ branch
MR closed → MR_CLOSED (+ cleanup)
```
X.Y of the beta tag = `postMerge.betaBuild.marketingVersion`, else the newest release tag's version;
N = highest build number of X.Y across beta1/alpha1/rc1 tags + 1. Portal "Clean up" also works for
cancelled/failed jobs. MERGED is terminal: a re-assigned bug starts a new job.

Jobs are enqueued (state `QUEUED`) by the webhook **or** the poller. The agent runner (in the same
service) takes one job at a time:

```
QUEUED → FETCHING   TICKET.md + git worktree ~/.ngauto/workspaces/<KEY>/repo on bugfix/<KEY>-<slug> from origin/release
       → ANALYZING  claude -p in the worktree (no Bash/web/MCP; edits only; $agent.maxBudgetUsd cap)
       → IMPLEMENTING  forbidden-path check (fastlane, Pods, Jenkinsfile, signing…), local commit
       → VALIDATING xcodebuild NaukriGulf_Debug (simulator); on errors Claude retries ≤ agent.maxFixAttempts
       → VALIDATED  compiled, committed locally
       → PUSHING → MR_DRAFT  push bugfix/* branch + open a Draft MR into release (only with gitlab-token)
exits: NEEDS_INFO (agent's question in `ngauto show`), VALIDATION_FAILED, FAILED, INTERRUPTED
```

**Portal:** open http://127.0.0.1:8787/ (this Mac only) — all jobs, current step, Claude's questions with an
answer box (posted to Jira as your comment, then re-queued), Retry/Cancel, ticket, code diff and build log.

### Create ticket tab (portal → Jira NGRES / NGBUGS, Bug or Story)

Portal tab **Create ticket** turns a plain description into a complete Jira **Bug** or **Story**:

```
type (Auto / Bug / Story) + description + optional hints (environment / platform / project)
  → "Next: ask me what's missing": Claude reads it and asks ≤ 6 questions only about missing facts
     (bug: env, platform/device, steps, expected/actual, error, frequency, impact;
      story: user, goal/benefit, scope, acceptance criteria, epic, tracking, priority) — options to click or free text
  → Claude drafts (claude -p, NO tools, empty dir, ticketCreator.draft.maxBudgetUsd cap; ~10 s, ~$0.08 per step)
     Bug:   "[Platform] - summary" ≤100, description, steps, expected/actual, P1-P4, S1-S4, assignee, components
     Story: summary ≤150, user story, description, acceptance criteria, priority, epic, (optional) assignee, components
     + every field Jira requires for that project + type, read live from Jira (createmeta), e.g.
       Story → Epic Link + Tracking Requirements (required), Story Points / Work Category (optional)
       Bug   → Platform (List), Bug Category, Device, OS, Browser (optional, ticketCreator.optionalFields)
  → you edit every field (values limited to what Jira allows; epic search; Jira user search)
  → duplicate check in the same project + type (≥ duplicateThreshold 70% must be confirmed; optional "relates to" link)
  → confirm → created with label Logged-by-Agent → attachments uploaded
  → Bugs only: optional auto-fix (assigned to you in jira.projects) → Claude fix → Draft MR pipeline
```
"Draft now" skips the questions; "Fill in manually" skips Claude. Several tickets in one text become separate cards.
A required Jira field the form can't fill (e.g. a user picker) is shown as a blocker instead of failing in Jira.
A portal bug assigned to you with auto-fix **off** is not picked up by the poller (a later re-assignment still is).
Settings: `ticketCreator` in `config/default.json` (projects, issue type ids, severity field/map, assignees,
optionalFields, threshold, questions.max, draft model/budget, attachment size).

`ngauto show <id>` shows history, the question/error and the workspace (agent-*.json, build-*.log);
`ngauto retry <id>` re-queues; `ngauto cancel <id>`; `ngauto kill` aborts a running agent/build.

### Polling (no tunnel / Jira admin needed)

Every `jira.poll.intervalSec` (120 s) the service runs, as you, roughly:

```
assignee = <accountId> AND project in (NGBUGS) AND issuetype in (Bug)
AND (assignee CHANGED TO <accountId> AFTER "-Nm" OR created >= "-Nm")
```

It confirms each hit from the issue changelog and enqueues it with the same dedupe key the
webhook uses (`KEY:assign:<changelogId>` / `KEY:created`), so both paths never double-enqueue.
First poll after start looks back `maxEventAgeSec` (6 h); later polls look back since the last
success + 5 min. Errors back off exponentially (honours `Retry-After`). Needs `jira.baseUrl`,
`jira.email` and the `jira-api-token` secret (a *classic* Atlassian API token for that email).

## Real-time on the Mac: ngrok + Jira Automation

```
Jira Automation rule ──HTTPS──▶ ngrok static domain ──▶ 127.0.0.1:8787/hooks/jira
  (x-ngauto-token header)                                 │ token check, rate limit
                                                          ▼
                                      re-fetch issue + changelog from Jira API ──▶ QUEUED job
```

The request body only names the issue; whether it is really a Bug newly assigned to you is
decided from Jira API data (same rules and dedupe key as the poller, which keeps running as a
backstop for anything missed while the Mac was asleep).

1. ngrok account (free) → copy your authtoken and claim the free **static domain**, then:
   `ngrok config add-authtoken <token>` (Terminal.app).
2. `config/local.json`:
   ```json
   { "jira":   { "webhookAuth": "token" },
     "server": { "trustProxyHeader": "x-forwarded-for" },
     "tunnel": { "domain": "your-name.ngrok-free.app" } }
   ```
3. `node cli/ngauto.js secret generate jira-webhook-secret` (Terminal.app) → copy the value shown once.
4. `node cli/ngauto.js install && node cli/ngauto.js tunnel install`
5. Jira → NGBUGS → Project settings → Automation → Create rule:
   - Trigger **Issue assigned**
   - Condition **Issue fields condition**: Assignee = you; **Issue type** = Bug
   - Action **Send web request**: URL `https://your-name.ngrok-free.app/hooks/jira`, method POST,
     body *Custom data* `{"issueKey":"{{issue.key}}"}`, headers `Content-Type: application/json`
     and `x-ngauto-token: <secret>` (tick *Hidden*).
   - Turn it on, then "Validate" with a test issue and check `logs/ngauto.log`.

`ngauto kill` stops the listener **and** the tunnel.

## Setup

```bash
npm install
cp config/local.example.json config/local.json   # set jira.baseUrl, jira.accountId, jira.email, repo.path
node cli/ngauto.js secret set jira-api-token      # prompts; value never hits argv/logs
node cli/ngauto.js poll --dry-run                 # verify Jira auth + JQL
npm test
npm start                                        # foreground, or:
node cli/ngauto.js install                       # launchd, auto-start at login
```

## Commands

```
ngauto install | uninstall    launchd service
ngauto start | stop | restart
ngauto status                 service, kill switch, secrets, job counts
ngauto kill [reason]          EMERGENCY STOP (blocks webhooks, stops listener, halts jobs)
ngauto unkill
ngauto jobs [limit]
ngauto show <id> | retry <id> | cancel <id>
ngauto rebuild <id>          Xcode build again on the existing fix (no Claude run)
ngauto publish <id>          push + open/update the Draft MR
ngauto secret set <jira-webhook-secret|jira-api-token|gitlab-token>
ngauto sign <payload.json>    HMAC for local curl tests
ngauto poll [--dry-run]       one poll now (dry run shows what would be enqueued)
ngauto ticket <KEY> [--write] print TICKET.md (or write ~/.ngauto/workspaces/<KEY>/TICKET.md)
```

## Configuration

`config/default.json` → `config/local.json` (gitignored) → `$NGAUTO_CONFIG` → env
`NGAUTO__section__key=value`. Secrets: macOS Keychain service `ngauto` (default) or
`NGAUTO_SECRET_*` env vars (`secrets.provider=env`, for future cloud use).

## Security behaviour (implemented)

- Binds to loopback only (refuses otherwise unless `server.allowNonLoopback`).
- Only `POST /hooks/jira` exists publicly; `/healthz` is refused if it arrived via the tunnel.
- HMAC-SHA256 over the exact raw body, constant-time compare; unsigned/invalid → 401.
- Rate limit (global + per client via `cf-connecting-ip`) → 429; body > 1 MB → 413.
- Dedupe by `X-Atlassian-Webhook-Identifier` and by `issueKey + changelogId`; one active job per issue.
- Accepts only: configured project, issue type `Bug`, assignee change **to** `jira.accountId`, event ≤ 6 h old.
- Logs are JSON lines with key/pattern/runtime-secret redaction (`logs/ngauto.log`, 0600).
- Kill switch file `~/.ngauto/KILL`: 503s, listener self-terminates within 5 s, refuses to start.
- Restart recovery: in-flight jobs become `INTERRUPTED` and require a manual resume.
- `TICKET.md`: Jira text is size-capped, control/bidi chars stripped, and fenced between
  per-file random `UNTRUSTED_JIRA_CONTENT` markers; attachments are listed, never downloaded.
- Jira client: https origin only, redirects refused (credentials never leave the site),
  15 s timeout, 5 MB response cap, error messages never include response bodies.
