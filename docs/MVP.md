# Milestones: current coding scope and original handoff

> **Historical.** The code this page describes (the text-handoff demo, staged overnight runner and task queue) was removed on November 30, 2026. Git history before that date keeps it. The current coordinator's overnight mode is documented in [the coding core](MOSAIC_CODING_CORE.md).

Current orientation: November 17, 2026. For the usable source entry point, start with the [README](../README.md); for implementation structure, read the [architecture](ARCHITECTURE.md). The [six-stage roadmap](ROADMAP.md) gives current exit criteria and prerequisites. This page preserves the original milestone without treating its October build order as the current backlog.

## Current milestone boundary

Mosaic now contains the original fake/text handoff, preserved staged overnight runner, opt-in four-mode coding core and separate portable beta entry points. The current source supports exact goal preparation, scoped candidates, worker routing/shared capacity, protected checks, review/corrections, recovery and guarded integration. Portable setup and diagnostics provide bounded evidence about configured workers and manual host previews.

The latest accepted checkpoint documented here is [the November 17 owner-workflow foundation](../CHANGELOG.md#source-checkpoint--november-17-2026-owner-workflow-foundation), source `202338e0a143fef4150d1cca3ccdb49661778890`. Its source, owned native/browser fixtures and disposable installed-package evidence includes bounded provider recovery, manual-model eligibility without discovery or health claims, strict UTF-8 intake, current-state backup consistency and primary storage-error preservation. Required Mac and portable source CI passed at that named revision; local beta192/193 supplied the fresh installed-fixture pair.

The [earlier November 17 checkpoint](../CHANGELOG.md#source-checkpoint--november-17-2026), source `ddd922c`, retains its support/private-read, staging/notice, package-limit and terminal/PTY scope, including the separate beta188/189 wrapper install/update/support proof. The [November 16 checkpoint](../CHANGELOG.md#source-checkpoint--november-16-2026), M027 and beta184/185 also retain their original scope. These records report named accepted runs without qualifying later source commits or rerunning broad checks.

That evidence does not qualify actual coding-app accounts, useful ordinary owner projects, three real independently addressable workers, clean-Mac setup or a public binary download. M001 remains blocked by protected TCP/Unix denial and missing Postgres proof; M063 remains unproven. Reading a milestone, choosing a workflow or inspecting an old execution packet grants no scope, spending or mode-transition authority.

The next proof is concrete use under explicit limits: verify actual host discovery and a successful call, then useful owner-project work, followed by any separately authorized multi-worker proof. M003, M079 and M063 are distinct gates; one small owner task alone does not close M079, and three workers are not required to try a supported one-worker workflow. Actual host/auth isolation, owner-project selection and provider scope/limits remain prerequisites. Native networking/Postgres capability and clean-machine/distribution work have independent prerequisites. No provider calls or changes to those boundaries are authorized here.

## Original first live milestone — October 2026

The original milestone was a **text-only** Mac terminal design handoff:

1. The user supplies a substantial project-design brief.
2. Codex proposes one focused assignment and short plan; the user accepts the exact plan before dispatch.
3. DeepSeek answers through an already-running OpenAI-compatible API.
4. Codex reviews the answer and accepts, reports a blocker or requests one focused revision.
5. The terminal displays the answer, review, final status and job ID; the JSONL event log retains the same handoffs.

This path gives the model no application tool for editing files or running commands. It allows at most two local answers and preserves approval/results when a provider fails. “Reviewed” means assessed against the brief, not independently fact-checked in every detail. A distributed service spanning two Sparks is one endpoint, not two independent workers.

The offline foundation remains [`src/demo.mjs`](../src/demo.mjs), [`src/coordinator.mjs`](../src/coordinator.mjs), the [fake adapters](../src/adapters/fake.mjs) and JSONL store. Every model response in the original demo is fake. It automatically approves its fake plan, records a revision and finishes without model calls, task file edits or coding checks. Contributors can run it without credentials or special hardware using the README commands.

The separate [`src/live.mjs`](../src/live.mjs) terminal path uses real adapters unless `--fake` is selected. A real brief goes to the signed-in Codex CLI for planning/review, and the assignment/revision goes to the configured worker API. That path needs deliberately configured credentials/endpoints and a brief authorized for those providers; the source smoke does not invoke it.

## Historical observations, not current universal qualification

[Verification records](VERIFICATION.md) retain the dated runs and limitations:

- **October 20, 2026:** separate real Codex planning/review calls worked; the worker connection failed. A local HTTP stub exercised orchestration but did not establish DeepSeek availability.
- **October 21, 2026:** the real text handoff returned two DeepSeek answers and two Codex reviews, ending `needs_review` at its one-revision limit. A narrow two-stage coding pilot was accepted with protected layout checks; it did not cover the complete Night Shift feature gate.
- **October 22, 2026:** a DeepSeek-planned two-stage pilot used passing checks and exactly two review calls, with no Codex planning/guidance. A remaining mobile-layout quality issue and the broader feature gate stayed open.

These results concern their recorded source, providers, tasks and dates. They do not establish reachability now, modern portable host registration, clean-Mac behavior or current model coding quality.

## Preserved overnight contract and explicit exceptions

The [legacy overnight workflow](OVERNIGHT.md) grew from that handoff into sequential coding stages in an isolated Mac worktree. DeepSeek drafts the plan and implements; automatic Codex use is review after protected checks pass. Defaults are five attempts and at most two reviews per stage, an eight-hour deadline and a thirty-minute reconnect window. One optional pre-stage guidance call requires explicit request. Codex does not write routine assignments, edit code or rescue exhausted stages in this mode. Further attempts or expanded scope need the supported approval/recovery path.

The later [four-mode coding core](MOSAIC_CODING_CORE.md) explicitly permits native Codex implementation in collaborative and Codex-only goals. DeepSeek-only excludes Codex implementation, review and fallback. These are scoped exceptions selected for a goal; they do not erase the historical overnight restriction or reset spending and ownership. Research remains parked.

The [portable beta guide](TERMINAL_BETA.md) describes a separate coordinator/bridge and local package path. App selection, model discovery, inference, actual host connection and reviewed coding results are different evidence states. Pull-based host review can remain durably waiting while its conversation is inactive; there is no automatic wakeup promise.
