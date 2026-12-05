# Frontier Harness

Approved 2026-10-28. This opt-in workflow supersedes the review-only role split
only for harness goals. Legacy project and queue commands retain their policies.

## Outcome

Use the existing Codex conversation to select an execution mode, approve a goal
once, and coordinate bounded coding and consultation. The coordinator
owns authority, dependencies, budgets and evidence. Models do not grant authority.

Initial presets are collaborative (Codex leads and delegates), deepseek_only
(no Codex review/fallback), codex_only (no DeepSeek), and overnight_review
(legacy bounded review-only coding). Modes, capabilities and workflow templates
are versioned registries, not scheduler branches. New executable adapters need
reviewed code. Profiles compose existing primitives and cannot invent tools.

## Contract

A manifest binds objective, acceptance, mode, repository/base, read/write scopes,
trusted check argv and limits. Activation requires the
exact normalized hash. Derived tasks are narrower and individually hashed.
Scope changes require approval; old counters and deadlines survive revisions.

Defaults: eight hours, ten delegated tasks, one active DeepSeek task globally;
coding five attempts/50 requests/two review decisions; three clarification rounds; two optional
native Codex reviewer runs per collaborative goal, one at a time. Requests are
reserved before dispatch; ambiguous calls remain spent. Cached results replay.

SQLite WAL/FULL owns parent state; existing coding JSONL owns backend evidence. Stable IDs and recorded intents reconcile interrupted effects.
Single worker ownership is fenced; unknown remote execution retains its slot.

The execution queue and review inbox are separate. Questions save checkpoints,
release quiescent workers and await Codex (or the user in deepseek_only).
Revisions retain IDs and spending. Priority blocking/normal/background inherits
through dependencies, FIFO ties, no cycles. Urgent work yields only after a
bounded request/check and durable checkpoint. Manual pauses are not yield states.

Codex may work concurrently in a separate integration worktree. Takeover stops
and verifies the worker, freezes evidence and transfers permitted partial edits;
never manually edit the DeepSeek worktree. Integration is idempotent, checks
actual changed paths and reruns trusted checks. No automatic main merge/push.

Codex-only uses native Codex. DeepSeek-only
plans in at most three requests, validates stages and integrates passing work
without Codex. Collaborative runtime never spawns a Codex CLI supervisor.
Overnight alone retains its legacy bounded CLI reviewer. Host Codex usage is
reported as unknown unless supplied; helper zero calls does not mean free chat.

## Outcomes

The coordinator records outcomes, failures, corrections, checks, feedback, versions,
requests, time and reported usage as durable events. `outcomes_report` reads them
back. The earlier learning feature (managed procedures, memory retrieval and its
dashboard view) was removed. Old learning assignments stay readable in task lists,
a new one is refused, and the old database tables are left in place unused until a
storage migration drops them.

Research missions and the deep-research skill were removed on December 3, 2026,
with their tools, Python worker and release gates. The research task kind,
policies and capability versions stay in the contracts because old approvals hash
them. Old research tasks stay readable; a new research task is refused, and a
pending research operation from an older version is marked failed at startup. The
outcomes report shows an old accepted research result as unverified. It offers the
`json` and `scorecard` formats; the Markdown format was removed.

## Surfaces and deployment

Node 24 SQLite coordinator, Mac LaunchAgent, local stdio MCP bridge and a skill.
Authenticated loopback API; Host/Origin/CSRF checks, escaped untrusted output,
allowlisted artifacts. Mutations have idempotency keys; waits max30 seconds.
Dashboard extends existing history with dark Carbon/Nunito styling, queue,
questions, review, budgets, evidence and actual work controls.
Mac work waits for Mac. Host /goal lifecycle
is distinct from coordinator work controls. No native app state manipulation.

## Acceptance

All old and new suites; duplicate commands and process death around reservations,
saving, finalization and integration; mode isolation, poisoning, scope, browser,
deadlines and single ownership. Register a fifth narrower preset without scheduler
edits. Independent branch review and installed skill forward-test.

Live: three collaborative assignments plus question/answer/review/revision;
urgent yield/resume; real partial takeover; DeepSeek-only complete coding;
Codex-only coding without DeepSeek; legacy compatibility. External blockers keep
release incomplete. Fixtures are not live.

No model training, unrestricted core self-upgrades, public hosting/publication,
unlimited recurring experimentation or additional workload skills in this build.
