# Big-task benchmark (R22)

This kit compares two ways of doing a large, multi-file coding job:

- **plain**: Claude Code alone, headless (`claude -p`), editing the repository directly.
- **mosaic**: Claude Code as the manager, headless, using Mosaic's collaborative workflow. An API worker
  (the owner's DeepSeek service in the recorded runs) implements; Claude plans, approves the draft on the
  owner's standing instruction, and reviews. The run stops at "reviewed and ready to land".

It records Claude usage, wall time, whether hidden acceptance checks pass, and fix or review rounds. It is
a measurement tool, not evidence of a general saving. Results are in [docs/BENCHMARK.md](../docs/BENCHMARK.md).

## Contents

| Path | What it is |
| --- | --- |
| `fixture/` | `tock`, a small time-tracking library and CLI (25 source files, 33 `node --test` tests, no dependencies). Every run starts from a fresh copy. |
| `tasks/<id>.json` | One task: `id`, `kind`, `title`, `objective` and plain-words `acceptance`. Both arms get the same objective and acceptance text. |
| `tasks/<id>.check.mjs` | The hidden acceptance test for that task. The driver copies it into the result only after the arm has finished. |
| `run.mjs` | The driver. |

The four tasks each need coordinated edits across at least four files:

| Task | Kind | Gist |
| --- | --- | --- |
| `budgets` | feature | `tock budget set/clear/list`, a `budgetStatus` library function, over-budget lines in `report`, tests |
| `errors` | refactor | a typed error hierarchy with codes and exit codes, threaded through parsers, store, argument parsing and CLI |
| `store-v2` | migration | store format v1 to v2 (integer-cent rates), transparent upgrade with a backup, `tock migrate` |
| `bugfix` | bug hunt | eight planted bugs in eight files, found from a ten-point behaviour spec (two points already hold) |

## Running it

Requirements: Node 24, Git, a signed-in `claude` CLI, and for the mosaic arm an isolated Mosaic install with a
worker.

```sh
node bench/run.mjs --arm plain  --task budgets --out /private/tmp/mosaic-bench-runs/results
node bench/run.mjs --arm mosaic --task budgets --out /private/tmp/mosaic-bench-runs/results \
  --mosaic-home /private/tmp/mosaic-bench-home
```

Options: `--model M` (default: the CLI's default model), `--runs-root DIR` (default
`/private/tmp/mosaic-bench-runs` on macOS), `--timeout-minutes N` (default 90) and `--max-budget-usd N`
(passed to `claude` as a runaway guard). `--out` must be outside this repository.

Each run creates `<runs-root>/<time>-<task>-<arm>/` with:

- `repo/`: the fixture as a fresh Git repository with one baseline commit, where the arm works;
- `raw/`: the prompt, the exact `claude` arguments, the full `stream-json` transcript, stderr, the result diff,
  TAP output of every check and, for the mosaic arm, Mosaic's own records (goal, tasks, scorecard);
- `eval/` and `eval-original-tests/`: the copies the checks ran in.

It writes one result JSON per run to `--out`. Raw logs stay outside the repository; do not commit them.

A run that the service stopped (a plan usage limit, or an API 429 or 529 error), or that produced no result
record, is **invalid**: its JSON goes to `--out/invalid/` with the reason in `invalid`. It is not a measurement;
rerun it. A run that hits `--timeout-minutes` is a real result and counts as a failure. After an invalid mosaic
run, stop its goal (`work_control` with `action: stop`) so the worker does not keep going.

### Setting up the isolated Mosaic install

Never point the benchmark at your real Mosaic install or your real Claude Code MCP settings.

```sh
mkdir /private/tmp/mosaic-bench-extract && cd /private/tmp/mosaic-bench-extract
tar -xzf mosaic-beta-VERSION-darwin-arm64.tar.gz && cd mosaic-beta-VERSION-darwin-arm64
./install --home /private/tmp/mosaic-bench-home --no-path
M=/private/tmp/mosaic-bench-home/.local/bin/mosaic   # this launcher always passes its --home
$M setup                          # choose Claude Code, then your worker's URL and model
$M serve &                        # isolated installs have no login service; stop it when done
$M doctor
```

An isolated install registers its bridge in `<home>/.claude.json` (for Claude Code). The driver turns that entry
into a `--mcp-config` file and passes `--strict-mcp-config`, so the run sees only that one server. Before the
arm starts it checks `connection_status` and stops if the coordinator is not reachable.

## How each arm runs

Both arms run `claude -p` in the run repository with:

- `--output-format stream-json --verbose`, so the transcript is kept. The final `result` line is the same
  record that `--output-format json` prints;
- `--permission-mode acceptEdits --permission-prompts none`, so anything not allowed is denied, never asked.
  The kit never uses `bypassPermissions` or `--dangerously-skip-permissions`;
- `--setting-sources project,local`, which leaves out the user's own settings, CLAUDE.md, hooks, plugins and
  permission rules, so both arms start from the same clean setup;
- `--strict-mcp-config`, with no servers for plain and only the isolated Mosaic server for mosaic;
- environment variables from a surrounding Claude Code or desktop session removed (session IDs, effort level,
  proxy URL), so the CLI uses its own stored login and default settings.

Allowed tools:

| Arm | Allowed | Denied |
| --- | --- | --- |
| plain | `Read(./**)`, `Edit(./**)`, `Write(./**)`, `Bash(node:*)`, `Bash(npm test:*)`, `Bash(npm run test:*)`, `Bash(git status:*)`, `Bash(git diff:*)` | everything else |
| mosaic | `Read(./**)`, `Bash(git status/diff/log/rev-parse:*)`, all `mosaic-beta` tools | `task_integrate` (landing), `Edit`, `Write`, `NotebookEdit` |

File reads, edits and writes are limited to the run repository. Glob and Grep inside it need no rule, and
Claude Code also allows, without a rule, shell commands it classifies as read-only (such as `cat`, `ls` or
`git ls-files`) inside the run repository. Anything else is denied and listed in `claude.permissionDenials`.

The plain prompt gives the objective and acceptance criteria and asks Claude to make the test suite pass
without committing. The mosaic prompt gives the same text and, in the owner's voice: choose the collaborative
workflow; the worker implements and Claude manages and reviews; the owner approves in advance activating a
draft that stays in the repository, covers only the files the task needs and uses `node --test` as its
protected check; limits of 2 hours, 3 worker attempts and 2 reviews; stop when reviewed and ready to land, and
do not land. The exact prompts are saved in each run's `raw/prompt.txt`.

## What is checked

After the arm finishes, the driver takes the result tree, without `.git` and `node_modules`:

- plain: the run repository's working tree;
- mosaic: the candidate checkout Mosaic created for the task. Mosaic keeps it as a linked Git worktree of the
  run repository on branch `orchestrator/<task id>`; the driver finds it with `git worktree list`, keeps only
  worktrees that `task_get` knows as tasks (a goal also owns integration and preflight worktrees on
  `orchestrator/` branches), then reads the task, goal, scorecard and owner action context through Mosaic's MCP
  tools. If a goal has several assignments, their diffs are applied in order.

It copies that tree onto a fresh baseline repository and records the diff, then runs:

1. **own suite**: `node --test` on the result, including any tests the arm added or changed;
2. **original suite**: the fixture's original `test/` files against the result's code, which catches weakened
   or deleted tests;
3. **hidden check**: `node --test .bench-check/<id>.check.mjs`.

A run counts as passing when all three pass. The hidden checks were validated against private reference
solutions (each passes all three) and against the untouched fixture (each fails).

## What each number means

| Field | Meaning |
| --- | --- |
| `claude.usage` | Tokens the CLI reported for the whole headless session, by type: input, output, cache read and cache creation. Cache reads are cheap but still count toward plan usage. |
| `claude.numTurns`, `claude.durationMs` | Turns and wall time as the CLI reports them. |
| `claude.apiPriceEquivalentUsd` | `total_cost_usd` from the CLI: what the same tokens would cost at API list prices. **API-price equivalent, not a bill.** A subscription pays a flat fee with usage windows. |
| `claude.models` | Models that actually answered, from the CLI's `modelUsage`. |
| `wallMs` | Driver wall time for the `claude` process, including waiting for the worker and checks. |
| `transcript` | Tool calls by name; for plain, how often Claude ran the tests and how many of those runs failed. |
| `fixRounds` | plain: failing test runs Claude saw before finishing. mosaic: Mosaic's scorecard count of check failures plus review revisions. These are different measures; compare with care. |
| `mosaic.scorecard` | From Mosaic's `outcomes_report` scorecard: worker requests and tokens as the provider reported them, attempts, check failures, reviews and revisions. |
| `evaluation` | Diff stats, and pass counts for the own suite, original suite and hidden check. |

## Limits

- One run per task and arm is a sample of one. Model output varies between runs; a single result does not
  show a trend.
- The fixture is small enough to fit in context. Larger, older code bases may behave differently.
- The worker's speed depends on the owner's hardware and service, so wall time does not transfer.
- Claude usage is measured for the headless session only. A person using the app interactively would add their
  own turns. Plan usage windows are not reported by the CLI, so token counts stand in for them.
- The mosaic arm stops before landing, so landing time and its approval step are not measured.
- Tokens the worker used are only as accurate as the provider's own usage reports.
