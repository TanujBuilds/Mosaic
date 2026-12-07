# Outcome measurement

Use the coordinator's read-only `outcomes_report` tool to report the current
saved evidence for a Mosaic goal. It has two formats: `json` (the default), the
full summary with evidence references, and `scorecard`, a short per-job summary
with text to show the owner. The Markdown format, the `scripts/mosaic-outcomes.mjs`
command and the cohort comparison helper were removed on December 3, 2026; a
`format: markdown` request is refused with a message naming the formats that
remain. `mosaic first-task demo` still builds the disposable demo fixture.

The tool reads from the coordinator's existing connection. SQLite can update its
existing shared-memory reader marks while the persisted database, WAL bytes and
execution state stay intact. The tool accepts `goalId`, `projectKey`, `from`,
`to`, `limit`, `cursor` and `format`. Report generation does not contact a
provider or run checks.

Omit the goal to select across saved goals, or filter by the stored project key
with `projectKey`. The key is a hash of the saved project repository
identifier, falling back to the goal ID for projectless goals. Use `from` and
`to` for UTC ISO timestamps. The half-open window selects tasks by creation
time and shows the selected tasks' saved lifecycle as of the read. It is not an
event-window or a historical rewind.

Each snapshot uses one transaction, with 100 tasks per page by default and a
maximum of 500. A report with incomplete coverage describes the returned
evidence only. Inspect JSON coverage and use its continuation cursor with the
same filters. Each continuation reads a new snapshot, so use one complete
snapshot for a project-wide ratio. The reader examines up to 10,000 task
rows, 10,000 event rows, and 10,000 request rows per snapshot. It caps decoded
rows at 2 MiB each and decoded payload at 24 MiB. Goal-level event discovery
uses the most recent 100,000 sequence slots. Large scopes or oversized evidence
can require a narrower filter. Historical schema v1 databases that lack current
scan indexes are accepted only below a conservative 10,000-row high-water
limit. Use the current coordinator's report for larger stores.

## Reading the numbers

- Attempted counts distinct tasks with saved execution evidence. Repeated
  claims or revisions remain one task. Queued-only work is reported separately.
  Terminal and nonterminal dispositions describe current saved state. The
  acceptance denominator includes unsuccessful and unverified attempts.
- Accepted coding requires matching integration evidence, approved checks and
  the pinned mode's review policy. A check-only mode uses its own acceptance
  route. A passing candidate pending review or integration remains visible.
- Research was removed. Old saved research tasks stay in the report, and an old
  accepted research result is classified as unverified.
- Model usage comes from the saved response on each authoritative request ID.
  A captured outcome or stream event can refer to an already counted request.
  Input and output coverage are separate. A genuine zero is recorded usage,
  while absent or invalid fields are unknown. Goal-owned planning requests are
  included only for an explicitly selected, unwindowed goal that fits on the
  first page. An unresolved reservation can be held under uncertain task or
  planner ownership even when no event links the exact request ID. Remote
  reservation counters saved by old research tasks are shown separately, with
  their own coverage. Provider detail fields can overlap
  totals. Native host token totals are unknown where Mosaic lacks telemetry.
- Elapsed intervals come from saved clocks and lifecycle evidence, with open
  intervals measured as of the snapshot where known. Per-task intervals can
  overlap. Recorded reviews, revisions and answers reflect saved interactions.

| Evidence | Where to inspect it |
| --- | --- |
| Goal approval, source revision, policy | Goal ID, `goal_get` |
| Task disposition and candidate | Task ID, `task_get` and `task_evidence` |
| Checked integration or full review | Classification evidence references and task evidence |
| Starts, waits, stops and recorded interactions | Event sequence and task ID, `observer_timeline` |
| Reservations, saved responses and recorded usage | Request ID and usage fields in the JSON report |

Corrupt or omitted records produce diagnostics and incomplete or unverified
evidence. A zero eligible denominator gives an unknown ratio. Use the JSON
output for the complete evidence references and the scorecard for a compact
reading view.

## Per-job scorecard

`format: scorecard` returns `{scorecard, text}`. The JSON object keeps older
fields and adds reviewer/host detail from the same saved evidence. It never
estimates a saving or invents missing meters.

| Field | Source | When it stays null |
| --- | --- | --- |
| Worker tokens (`usage.worker`) | Completed `model` request rows with reported usage | No completed worker requests, or the provider omitted usage |
| Reviewer/host tokens (`usage.reviewerHost`, also `usage.apiReview`) | Completed `apiReview` request usage when the provider reported it; coding-app reviews in the same job are counted in `hostReviews` and shown as not metered | Host/coding-app review (`not_reported_by_the_coding_app`); API review with no usage (`usage_not_recorded`); no review yet (`no_review_yet`) |
| Coding-app tokens (`usage.codingApp`) | Never metered; the card counts implementations and host reviews instead | Always null (`not_reported_by_the_coding_app`) |
| Plain-app estimate (`usage.plainAppEstimate`) | Not measured here | Always null (`not_measured`; needs the R22 benchmark) |
| First try (`firstTry.checksPassed`, `reviewAccepted`, `clean`) | Event order: first `task.result` / `task.native_finished` vs `checks.failed`, and the first review decision | No finished candidate or no review yet |
| Fix rounds (`fixRounds`) | Count of `checks.failed` plus review `revise` decisions | Reported as `0` when none are recorded |
| Wall-clock (`elapsedMs`) | Task timing from saved start/end clocks | Missing or invalid clocks (`elapsedReason`, for example `start_not_recorded`) |

`text` is the plain-words view for chat and `mosaic scorecard`. It labels
wall-clock, first-try checks/review/both, fix rounds, worker usage and
reviewer/host usage, and repeats the same null reasons in the limitations
footer.
