# R34: final review of the combined commit

## Recommendation

Keep each piece's existing review before integration, then add one goal-level review of the combined commit after `combineGoal` has created and checked it, and before `goal_finalize` writes the final receipt. Do not replace piece reviews: they authorize importing individual candidates; the final review checks their assembled result and interactions. Do not move the final review inside the branch-move portion of `combineGoal`; review can wait for an owner or a disconnected host, while the combined commit and check proof should remain durable and replayable.

For split goals (`manifest.plan` with at least two integrated accepted tasks), `goal_finalize` should combine if needed, then return a durable “awaiting combined review” result until the review is accepted. A later finalize call should resume and write the receipt. The waiting response must not consume the idempotency key as a completed finalize command; replay with that key after review acceptance must still be able to finalize, or the API must return a distinct resume key. Partial finalization should retain current semantics and should not require this review.

## Review evidence and binding

Create a goal-level review subject bound to `goal.id`, approval hash/version, `goal.combined.commit`, its tree hash, and the combined-check proof. The reviewer should receive:

- The diff from `goal.combined.baseCommit` (the first-parent/base commit recorded by `combineGoal`) to `goal.combined.commit`, including additions, deletions, and executable-mode changes. The diff is the complete combined change, not an individual piece diff.
- The approved goal acceptance/rubric, approved check definitions, and the saved combined check receipts/output. Reject reservation if any required receipt is missing, failed, or bound to a different tree/commit.
- Stable piece keys and task IDs with each piece's objective and accepted commit, so findings can identify the originating piece. Treat these labels as context only; judge the combined diff as one change.
- A bounded changed-file packet with a checked-snapshot `review_file` path for omitted file contents, following the current 512 KiB evidence bound and disclosure-before-cloud-review behavior.

The ticket binding must become stale if the combined record, base, tree, check proof, approval, or piece set changes. Persist a final acceptance on the goal (including ticket ID and binding), and include it in the finalized receipt.

## Code changes

- `src/harness/integration.mjs`: extend `combineGoal`'s saved `goal.combined` record with enough durable review identity (base, commit/tree, ordered piece keys/task IDs, and check-proof identity). Add a combined-review assertion/resume helper beside `combineGoal`; do not dispatch a reviewer from inside its locked Git transaction. Ensure an already-combined replay returns the same record and review target.
- `src/harness/goals.mjs`: in `Goals.finalize`, retain the existing combine/check gates and, for a complete multi-piece split goal, require an accepted current combined-review binding before creating the receipt. Add the final review receipt to `receipt.combined` or an adjacent `receipt.combinedReview` field. Preserve partial-finalize behavior.
- `src/harness/review/evidence.mjs`: add combined-goal evidence collection that diffs the recorded base and combined commit, verifies the combined check proof, and uses the same file/path redaction, size bounds, and adaptive file delivery used by `candidateEvidence`.
- `src/harness/review/service.mjs`: generalize review context, reservation, ticket binding, submission, replay, and budget accounting to support a `goal-combined` subject as well as current task subjects. Do not fake a task or increment a piece's `reviews` counter. Keep verdict normalization and host/API identity rules shared. Persist and validate the goal-level acceptance atomically on submit.
- `src/harness/tools.mjs`: expose the combined subject through the existing review inbox/reserve/file/submit surface (or add explicit combined-review tools if mixed-subject schemas make the existing calls unclear). Finalize must report the waiting state and stable goal/piece keys so the owner can pull the review and resume.
- `src/harness/owner-inbox.mjs`: add a stable `combined-review-<goalId>` item when a combined review is needed or awaiting verdict, disclose reviewer recipient and evidence sizes before reservation, and offer the normal pull/reconnect action. Remove it once an accepted current binding exists; show stale/unavailable state rather than hiding an invalid ticket.
- `src/harness/approved-split.mjs`: update the split review-budget validation to require one review per piece plus one combined review when the approved mode has a reviewer. Keep the error pointed at `reviewAgentRuns`, and cover this in planning/intake tests. The current validator requires only `pieces.length`, so without this change the new charge would be discovered too late.
- `src/harness/mcp-protocol.mjs`: likely no protocol change; it forwards registered tools generically. Update only if the chosen subject shape requires protocol-level validation. Add tests for the actual registered MCP tool schemas and dispatch in `test/harness-mcp.test.mjs` / `test/harness-mcp-protocol.test.mjs`.

## Recovery and review budget

The combined commit and checks remain journaled before the goal's combined record, as today. A crash after combine but before review must resume from `goal.combined`; a crash after ticket reservation must reconnect to the exact reserved ticket; a crash after verdict persistence must replay the saved verdict and acceptance without spending again. Replays with the same key and binding return the same result; changed commit/tree/check/piece bindings fail closed. A stale host ticket may be retired only under the current host-ticket supersession rules; API review requests with uncertain outcomes remain spent and cannot silently retry or fall back.

The final review consumes one additional slot from the approved goal-level `reviewAgentRuns` budget, including historical minimums. It does not consume either piece's per-task two-review allowance, because this is a separate review subject and not a correction pass on a piece candidate. If the goal budget has no slot, block before dispatch and require an owner-approved goal revision to add one. The plan currently requires one review slot per piece; this proposal requires `pieces.length + 1`. If policy requires a strict two-review maximum across the whole goal, the owner must decide that before implementation; do not silently exceed the approved goal budget.

## Tests to add

- Successful split flow: individually reviewed/accepted pieces combine, combined reviewer sees base-to-combined diff, piece keys and correct combined receipts, accepts, then finalize succeeds and records the binding.
- Missing, failed, or wrong-tree combined check proof prevents reservation and finalization.
- Combined review finds a cross-piece defect; revise verdict blocks finalization; corrected/recombined tree requires a fresh binding and review.
- Changed combined commit/tree, piece list, base, approval version, or check receipt invalidates old tickets/acceptance.
- Crash/restart after combine, after reservation, and after persisted verdict resumes the same commit/ticket/acceptance without duplicate review spend.
- Owner inbox disclosure, reconnect, stale-ticket visibility, and removal after accepted review; verify MCP tool schemas and dispatch for the combined subject.
- Goal review budget exhausted blocks before dispatch; combined review does not alter individual task review counters; partial finalization remains unchanged.
- Split-plan approval/intake requires the extra goal-level slot before workers start, while non-split review-budget rules remain unchanged.
- Evidence bounds, deleted/mode-changed files, secret-path filtering, and `review_file` snapshot hash validation apply to the combined diff.

## Owner decisions and risks

- Confirm the additive policy and the goal-level budget charge above. This is the recommended design: piece reviews protect integration, final review protects the delivered combined change.
- Decide whether combined review is required for every multi-piece goal regardless of mode, or only when the approved mode has an independent reviewer. A checks-only mode currently has no review policy/ticket workflow; adding a reviewer there would require explicit approved reviewer configuration.
- Decide how review findings map to repair: combined-level findings should block finalize and require repairing the implicated piece(s), then re-integrating/recombining and obtaining a new combined review. Do not silently amend the combined commit outside the existing checked integration path.
- Keep evidence generation deterministic and bounded: building a diff snapshot from an immutable commit must not read mutable worktree contents, and check receipts must prove the exact combined commit/tree.
- Existing per-piece reviews remain useful but cost-bearing. The extra final review adds latency and may exhaust a tight goal review budget; approval-time budget validation should make this visible before workers start.
