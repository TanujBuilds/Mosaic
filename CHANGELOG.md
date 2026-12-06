# Changelog

This file tracks source checkpoints. Local archive version labels are not published releases. The repository is an experimental MIT source preview; no qualified binary release is declared here.

## Unreleased

- Split goals with an independent reviewer now reserve one extra goal-level review for the combined commit. Finalize waits for an accepted review of the combined diff and receipts its binding; revise blocks finalization until the affected piece is repaired, recombined, checked and reviewed again.
- Mosaic Desktop, the Mac app, is back on `main`, ported from the old desktop branch onto the current code. It shows your coding app's handoffs and projects and edits the same host and worker connections as `mosaic config`. It bundles the Mosaic Beta .297 runtime unchanged and builds with an ad-hoc signature only: `node desktop/macos/package.mjs --archive <beta.297 archive> --output <new folder>`. It is not signed, notarized or published, and the installer does not offer it yet. Its tests run with `npm run test:desktop`; set `MOSAIC_DESKTOP_TEST_APP` and `MOSAIC_DESKTOP_TEST_ARCHIVE` to include the packaged-runtime tests.
- More of the Node sources opt into `// @ts-check` so `npm run typecheck` covers the coordinator, store, worker, tools, beta modules and most scripts (R43). Comment-only JSDoc; frozen project/sandbox/check-backend files stay unchecked on purpose.

- Combining a split goal now proves every approved check passed on the combined tree before the branch moves. The last piece's integration usually ran them all on that same tree, and then its record is reused. Otherwise Mosaic runs the checks again. A failing check stops the combine and leaves the branch where it was; an infrastructure failure can be retried. The result is journaled, so a restart doesn't run the checks twice. It is also saved in `goal.combined.checks`, and finishing refuses without it.
- A split goal now lands as one commit: when you finish it, Mosaic combines the accepted pieces into one commit on the integration branch (`goal.combined`, also in the receipt) and finishing refuses until that is done. The combine is journaled first, so a restart finishes the same commit id. If another goal's commit landed on the same branch in between, Mosaic stops and asks you to combine the pieces by hand. A final review of the combined change comes later.
- Research missions and the deep-research skill are removed (about 26,000 lines, most of it the Python worker and its tests): the `research_*` and `research_mission_*` tools, the research release gates and the Markdown outcomes report. Old research tasks stay readable; new ones are refused with a clear message, and a pending research operation from an old version is marked failed at startup. `outcomes_report` keeps `json` and `scorecard` and refuses `format: markdown`.
- Learning is removed (about 3,300 lines): the `memory_retrieve` and `learning_*` tools, project guidance and the dashboard Learning view. Old learning tasks stay readable; new ones are refused with a clear message, and a pending learning operation from an old version is marked failed at startup instead of running.
- The legacy web console is removed (about 1,000 lines, `/legacy-console` and `/app.js` now return 404). The read-only web observer and the terminal (`mosaic observe`, `mosaic act`) are the monitoring views; instructions, approvals and execution happen in your coding app.
- Mosaic's two MCP servers (`frontier-harness` and `mosaic-beta`) now run on a small in-house stdio layer, not `@modelcontextprotocol/sdk`. New packages ship no `node_modules` and no dependency notices, and their manifest says `dependenciesInstalled: false`; an older installer or verifier that expects the SDK will refuse them, so update through the new installer. The SDK stays as a development dependency for tests. The layer never replies to a message with no id, matches elicitation replies by exact id, closes the connection on a line over 10 MiB, and shares one `drain` wait between concurrent writers. See [architecture](docs/ARCHITECTURE.md).
- Your coding app can propose a split in the draft: which pieces, which files each may change and which worker takes each one (your coding app or an approved worker). You see the split in `mosaic act` and the owner inbox, approve it once with the goal, and activation creates every piece's task together. Pieces never share files, and the plan must budget a review for each piece. Each piece still lands as its own reviewed commit for now.
- The approved split can say how many pieces run at the same time (`plan.width`, 1 to 4, no more than the pieces). The machine's "Tasks at once" limit still wins: a wider plan is refused with the `mosaic config set max-tasks` command that raises it. A plan without a width behaves as before and keeps its hash. `mosaic act` and the owner inbox show "Runs up to N pieces at once" before you approve. Only pieces on approved workers count; your coding app's pieces never took a slot.
- Write-scope overlap checks now ignore letter case, since a Mac disk usually does: `src/API/` and `src/api/` count as the same files.
- The plan you approve now says how many times your coding app may take over a stuck worker (`limits.takeovers`; new drafts propose 1). Mosaic refuses a takeover past that number, the owner inbox stops offering one, and `mosaic scorecard` shows takeovers against the limit. Plans approved before this change have no limit.
- Type checking: `npm run typecheck` checks the source files that opt in with `// @ts-check` (51 so far), and CI runs it. See `docs/TESTING.md`.
- Storage version 2: large saved replies are kept once, compressed, instead of a full task copy in every reply; replays return the same bytes. Mosaic upgrades the database on start after writing a private backup (`harness.sqlite3.v1-backup`); it waits if an older coordinator is still running and stops with a clear message if the disk is too full. Older versions refuse the upgraded database, so to go back, use `mosaic rollback` with the backup.
- Projects that use Git LFS now work, with LFS files read-only: Mosaic never runs git-lfs, workers and checks see pointer files, and a change that edits or deletes an LFS file does not land.
- The capacity and write-scope check no longer reads every past task. It reads unfinished tasks, finished tasks that still hold a writer, and a goal's tasks only when a check needs them; a test compares its decisions with a full scan.
- The native check supervisor is now built for macOS 15 and later (it was built for macOS 26 only). The macOS 15 probe also checks the shipped binaries. The installer still requires macOS 26 until a release ships the rebuilt supervisor; the release checklist says how to lower it.
- `mosaic worker add kimi` (also openai, deepseek, openrouter) works without `--model`: each hosted type suggests a model, checked against the provider's docs on 2026-12-03, and sets how many tasks it runs at once and its token limits. `--model` always wins.
- `mosaic observe` has a Team section: each worker's running jobs against its limit, your coding app's jobs, and how many service slots are in use.
- A test install made with `./install --home DIR` gets its own background service name, so it can run next to your real install. Add `--service` to run it as a background service; without it, run `mosaic serve` yourself as before.
- Workflow recipes are removed (about 3,000 lines). Use `backlog_submit` for grouped work. Saved recipe runs still show in the backlog, and a pending recipe operation from an old version is marked failed at startup instead of running.
- A macOS 15 probe workflow runs the Mac test suite on macOS 15 to show what still needs macOS 26. It only gathers evidence; the installer still requires macOS 26.
- Another review before landing: the landing pop-up and your coding app's approval form offer "Another review" while the approved plan has a review left. Asking in chat works too (`task_review_again`). Every change is still reviewed at least once; nothing can skip review. New drafts now budget two reviews so a correction or an extra review fits.
- When a worker gets stuck, your coding app now tells you the frontier model is taking over, takes over the saved work with `task_takeover` and finishes it under the same approved plan and review. The owner inbox marks a stuck worker's job as one the coding app can take over, and `mosaic scorecard` shows which jobs were taken over and why.
- `mosaic prune` also removes the cached data of goals completed more than 7 days ago, while the coordinator is stopped: saved model replies (their model name and token usage stay), live model output and coding job journals. It removes the storage version 1 backup once no kept version needs it to roll back, then compacts the database and shows the size before and after. Settings, keys, tasks, commits, reviews and saved command replies are never touched, and your scorecard, reports and results read the same. With the coordinator running, the preview shows the command to stop it; with unfinished work saved, it says what to resolve. Either way, unused versions are still removed.
- `mosaic prune` removes installed versions nothing uses any more, after a preview. It always keeps the current version, the newest older one for `mosaic rollback`, and any version a saved setting, pending change or saved approval still names.
- The full task queue (`queue_get` with no goal) reads only unfinished tasks instead of every past task.
- `mosaic config` shows your settings in plain words, `mosaic config set KEY VALUE` changes one value after a preview, and `mosaic worker add kimi --model MODEL` adds a worker in one step (also glm, openrouter, openai, deepseek, ollama, lmstudio, custom). Changes save through the same crash-safe path as setup. See the [user guide](docs/USER_GUIDE.md).
- Job scorecard: `mosaic scorecard` and `outcomes_report` with `format: scorecard` show, per coding job, the time, first-try checks and review, fix rounds and recorded worker usage. The coding app's own token use is shown as not recorded, not estimated. Coding apps are told to use it when you ask how a job went.
- README and product page rewritten around the manager-and-workers direction; new short [user guide](docs/USER_GUIDE.md); old internal plans removed from `docs/`.
- Browser logins: expired sessions are dropped and at most 20 stay live; after 5 wrong connection keys in 15 minutes the login form pauses. Error replies show your home folder as `~`, and viewers see no local paths at all.
- Mosaic asks you itself before a reviewed change lands: in your coding app's approval form, a Mac pop-up and `mosaic act`, and your first answer wins. A coding app calling `task_integrate` alone no longer lands a change. See the [terminal guide](docs/TERMINAL_BETA.md).
- Provider API keys are encrypted at rest, with the key that opens them kept in the macOS login Keychain. Earlier plain key files are converted the next time you run `mosaic` or `mosaic doctor`, and `mosaic rollback` to a 0.1 version converts them back. See [provider flexibility](docs/MOSAIC_PROVIDER_FLEXIBILITY.md).
- New version numbers from 0.2.0: `X.Y.Z` for public releases and `X.Y.Z-beta.N` for pre-releases. The release script checks the shape, refuses a version that does not go up, and publishes `X.Y.Z` as a normal (latest) GitHub release. See the [release checklist](docs/RELEASE_CHECKLIST.md#version-numbers).
- Checkpoint documentation follows verified acceptance; later source changes require their own qualification.

## Source checkpoint — November 17, 2026: owner workflow foundation

Commit [`202338e0a143fef4150d1cca3ccdb49661778890`](https://github.com/TanujBuilds/Mosaic/commit/202338e0a143fef4150d1cca3ccdb49661778890), tree `017013b441fe62ed2e2744d2050731069ac74964`. Accepted on November 17 for source, owned native/browser fixtures and disposable installed-package composition, with the source checkpoint verified on GitHub. This is the latest checkpoint documented here. The earlier November 17 and November 16 records below preserve their original revisions and scope.

Changes since `ddd922c` include:

- Add [bounded provider recovery](docs/PROVIDER_RECOVERY.md): validated retry hints respect the original reconnect cutoff, spending and uncertain outcomes. An explicitly manual model permits an authorized attempt without discovery GETs and without claiming provider health; advertised membership checks remain.
- Add [strict UTF-8 request intake and checkout guidance](docs/OWNER_INTAKE.md), preserving valid fragmented text, existing byte limits, authentication, exact preparation and replay contracts.
- Qualify [current-state SQLite backups](docs/CURRENT_BACKUP_QUALIFICATION.md) against a real Coordinator/Store and committed WAL. External artifact references are preserved; artifact bytes and restoration remain separate.
- Preserve the primary `Store.tx` failure when rollback cleanup also fails. [Bounded storage-fault fixtures](docs/STORAGE_FAULT_QUALIFICATION.md) retain the original negative measurement, accounting and unknown ownership; SQLite page exhaustion does not establish physical disk-full or ACL qualification.
- Add the public [six-stage roadmap](docs/ROADMAP.md), keeping source/fixture progress separate from actual owner use and launch evidence.

### Dated local verification summary

The required Mac run passed **2,555/2,555 tests across 167 entry files**, with zero failures, cancellations, skips or TODOs and unchanged frozen source/browser inputs. Separate [Ubuntu portable source CI](https://github.com/TanujBuilds/Mosaic/actions/runs/44088034305) passed **2,156/2,156 tests across 130 entries**, with the same zero counts; 37 entries require separate qualification. These results belong to the named source revision and are not a product-completion percentage.

Real local staging produced `0.1.0-beta.192` and `0.1.0-beta.193`. Each archive's 3,805 payload entries, including 131 runtime source modules, passed byte/mode, source/runtime/input and installer-checksum checks. The required Mac suite used this fresh pair for owned native/browser/installed fixtures. Seven-record strict integrity sidecars and independent actual-evidence review passed, with original build-time and external gates preserved. The separate beta188/189 wrapper/support composition belongs only to the earlier checkpoint below.

Qualification-wrapper outer groups were observed absent. Intentional uncertain-owner negative fixtures retained their roots, SQLite state, approvals and unresolved ownership.

These are **local archives and disposable installed fixtures, not public releases**. M001 remains blocked by protected TCP/Unix denial and missing Postgres proof. The three-worker proof is scripted fixture evidence, not M063. Actual host discovery/calls (M003), useful ordinary owner projects (M079), clean-Mac use and authenticated public distribution remain separate. Publisher authenticity is not established. This prose reports accepted evidence without rerunning qualification or granting new execution or publication authority.

## Source checkpoint — November 17, 2026

Commit [`ddd922cd141bcc1a58f26969f4cc23847f6c955c`](https://github.com/TanujBuilds/Mosaic/commit/ddd922cd141bcc1a58f26969f4cc23847f6c955c), tree `922ed8752b9b6cccd5553b3fe672b6f7deefb115`. Accepted on November 17 for source, owned native/browser fixtures and disposable installed-package composition; the public source checkpoint was verified on GitHub. The November 16 tag and archive record below retain their original identities.

Changes since that historical checkpoint include:

- Add safe worker reconfiguration, saved-key identity guards and truthful setup/doctor readiness with explicit next actions. Actual host and model qualification remains separate.
- Add contributor setup, explicit portable and required Darwin test profiles, and pinned read-only source CI. Correct malformed reviewer and startup-timing fixtures without relaxing production checks.
- Record dependency/native notices and unresolved provenance questions. The newer staged archives include the unchanged third-party notices and distribution-provenance documents, including the additional fdlibm/Sun/V8 notice texts. This corrects notice inclusion for these newer archives; it does not retrofit beta184/185 or resolve the remaining applicability/legal findings.
- Add an explicit version/URL/trusted-digest archive downloader prototype and bounded read-only candidate/evidence verification. No qualified public binary or publisher authentication is declared.
- Reorient the README, architecture and project guidance around the current coding workflow while preserving the original fake/text demo and legacy overnight roles.
- Add lightweight bug, feature and pull-request templates with bounded, redacted evidence expectations.
- Record the unresolved private security-reporting channel instead of advertising an unconfigured route.
- Add [bounded redacted support export](docs/SUPPORT_BUNDLE.md), with an explicit home, preview by default and an optional new private output file. The installed CLI uses the same contract; no provider call, service startup or upload is performed by collection.
- Bound beta private JSON reads and reject unsafe file types, oversized inputs and observed replacements before accepting metadata. This is finite read protection, not a hostile-writer filesystem sandbox or full storage-failure qualification.
- Add [exact reviewed candidate staging](docs/REVIEWED_CANDIDATE_STAGING.md), composing the existing builder, verifier and notice inventory with retained ownership and unchanged external gates.
- Bound [package verification](docs/PACKAGE_VERIFICATION_LIMITS.md) by bytes, files, directories and path depth, using descriptor-based reads and incremental payload hashing. Integrity checking does not authenticate the publisher.
- Correct terminal display-cell wrapping and padding, with [runtime-specific measurement and owned-PTY checks](docs/TERMINAL_QUALIFICATION.md). This does not certify every Unicode sequence, terminal or platform.

### Dated local verification summary

The accepted required Mac run passed **2,433/2,433 tests across 163 entry files**, with zero failures, cancellations, skips or TODOs. The separate Ubuntu portable source CI passed **2,034/2,034 tests across 126 entries**, also with zero failures, cancellations, skips or TODOs. These are accepted results at the named source revision, not full-suite reruns by this documentation change or a percentage of product completion.

Real local staging produced `0.1.0-beta.188` and `0.1.0-beta.189`; each archive's 3,803 payload entries, including 129 runtime source modules, passed byte/mode and source/runtime/input binding checks. A finite owned loopback transfer exercised the existing wrapper: disposable install of `.188`, installed support export, update to `.189` in the same disposable home, then installed support export again. The owned processes were verified quiescent. Subsequent strict integrity sidecars and independent evidence review passed; original build-time gates were preserved.

These are **local archives and disposable installed fixtures, not public releases**. No actual host/account or live-model owner run, three independently qualified endpoints, clean-Mac journey, signing/notarization or authenticated distribution was established. M001 remains blocked by protected TCP/Unix denial and missing Postgres proof. The [roadmap](docs/ROADMAP.md) retains the separate evidence and approval prerequisites. No package/build/full-suite qualification was rerun for this prose.

## Source checkpoint — November 16, 2026

Commit [`a23bae40d733fd711075ca798f83fbe9cc5ac633`](https://github.com/TanujBuilds/Mosaic/commit/a23bae40d733fd711075ca798f83fbe9cc5ac633), tree `49f2b66d21c53950eff6127daf68e2ae2819a5d7`, tagged [`mosaic-checkpoint-2026-11-16`](https://github.com/TanujBuilds/Mosaic/tree/mosaic-checkpoint-2026-11-16). The source was made public on November 16. Earlier internal package and personal-installation numbers are not a public release series.

The checkpoint includes:

- Versioned goals, exact scope/approval bindings, four workflow modes, native candidate worktrees, protected checks, checked integration and durable review/recovery.
- Explicit worker selection and specialty routing, shared physical-capacity groups, service/goal/profile limits and retained capacity for uncertain work. Three-worker source/fixture rehearsal is separate from three qualified real endpoints.
- Portable Darwin arm64 package construction and guarded install, migration, update, rollback and uninstall. Ordinary coordinator Node 24.22.0 and the separate fingerprinted native check artifact have different roles.
- Setup for one existing worker or guided two/three-worker profiles, separate optional hidden keys, default/planner/specialty choices and conservative shared-capacity limits. Real-host portable registration remains manual/unprobed.
- Separate default-no discovery and inference consent, transient connectivity evidence, bounded JSON/SSE provider diagnostics and GET-only `doctor --providers`. Model listing and a small inference probe do not prove coding quality or an actual host connection.
- Credential identity checks before setup preview, probes or persistence, including the coordinating corrections for composed JSON escapes and raw/normalized identities with merged saved keys.

### Dated local verification summary

The **M027 coordinating acceptance, November 16, 2026**, binds the checkpoint above to 2,208 passing tests across 150 committed entry files, with zero failures, cancellations, skips or TODOs in its final required native/Chromium/installed run. Its independent evidence audit records unchanged tracked bytes/modes, HEAD and tree through verification. This is a report of the accepted run, not a new full-suite result from this documentation change. Detailed logs and private machine bindings remain in the local acceptance handoff rather than this public repository.

That record also verifies local archives `0.1.0-beta.184` and `0.1.0-beta.185`: 3,800 payload entries each, including 128 runtime source modules, with byte/mode and input-fingerprint checks. These are **local artifacts, not public GitHub releases or downloads**. The earlier [portable release record](docs/PORTABLE_BETA_RELEASE.md) documents the historical installed-fixture contract and remaining gates; its stage-specific dates and versions are retained.

Acceptance covers source, owned fixtures and disposable installed proof. It does not establish actual coding-app accounts, current live-model quality, ordinary owner projects, clean-Mac use, signing/notarization or authenticated distribution. M001 remains blocked by the protected TCP/Unix boundary and missing Postgres proof. M063 remains unproven; one distributed API across two machines is not multiple independent workers. Public source availability does not close those gates.

## Earlier workflow history

October text-handoff and narrow overnight pilot results remain in [milestone history](docs/MVP.md) and [dated verification](docs/VERIFICATION.md). The November 4 personal coding core has a separate [scope and lifecycle](docs/MOSAIC_CODING_CORE.md). Those observations are not portable-beta compatibility claims.
