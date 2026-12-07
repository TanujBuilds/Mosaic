# Mosaic roadmap

Last updated: December 6, 2026. Current public release: **0.1.0-beta.297**. Next: **0.2.0**.

This is the single list of planned work. Every item has an ID (R1, R2, …) so it can be picked up by name ("work on R12"). When an item ships, its status changes here in the same pull request. `npm run roadmap:board` turns this file into a kanban board page.

## Where Mosaic is going

**North star (December 6, 2026):** Mosaic is an MCP. In your coding chat you say "delegate task #3 to DeepSeek" and keep working, and the result comes back to the same chat as one checked, reviewed commit. There is no separate app or terminal to learn. See [the north star](NORTH_STAR.md). The [chat-first items](#chat-first-mcp--next-top-priority) (R49–R55, at the end of this file because IDs stay in order) come first. The notes below are the earlier vision and still describe the engine.

- **Who it's for:** solo developers who use Claude Code, Codex, Cursor, Antigravity or similar coding apps and keep hitting their usage limits.
- **The problem:** frontier models are the best, but their usage windows run out fast. Plenty of the work could be done by cheaper models, yet juggling them by hand is painful and their output is hard to trust.
- **The idea:** your frontier model (for example Opus in Claude Code) becomes **the manager**. It splits a big job and hands pieces to **a team of cheaper models** (a local DeepSeek, Kimi, GLM and so on) working at the same time. Mosaic runs the team.
- **What makes it different:** other tools can call other models or give each agent a model. Mosaic adds the safety around it: each worker gets its own copy of the code, checks the workers can't touch, review when it's needed, one clean commit at the end, and a meter showing **how much of your usage limit you saved**.
- **You stay in control:** the manager proposes who does what and you approve once. You choose per task whether to use Mosaic at all, and Mosaic can tell you when a task is or isn't a good fit.
- **When a cheap worker gets stuck,** the manager steps in automatically within a limit you set, and you see what it cost.
- **Review happens when it's needed:** automatic in overnight mode, and in other modes Mosaic asks whether you want another review.
- **Workers are bring-your-own:** cheap hosted APIs (OpenRouter and similar) and local models.
- **Setup is easy:** one simple way to configure Mosaic, not a pile of wizards.
- **Mac only for now,** working in every major coding app, each one tested for real.
- **Free and open source (MIT).** Success means daily personal use, real outside users, and a strong portfolio piece.

## Overnight runs

Work is packed into big batches sized for one night. Before bed, open Claude Code in the Mosaic folder and type `/overnight`. Claude picks the first night below that isn't done, builds every item in it on its own branch, runs the tests, and opens one pull request with a morning report. If every check passes, it merges. If it runs out of usage before finishing, the work so far is saved on the branch and the next `/overnight` picks up from there.

Some work can't happen while you sleep, because it needs you signed in to a coding app, clicking a Mac prompt, or approving a public release. Those are the **With you** steps, done in a short daytime session.

| Night | What gets built | Status |
| --- | --- | --- |
| N1 | **Finish 0.2.0 code:** easy configuration and `mosaic worker add` (R12), new README and docs (R20) | Done |
| You | Sign in and test Cursor, Grok Build and Antigravity (R13–R15); check the Keychain and landing pop-up on a real install; publish 0.2.0 | Later |
| N2 | **The scorecard:** per-job usage, first-try quality and fix rounds (R21), answerable in chat (R26) | Done (Mac app view waits for the Mac app) |
| N3 | **Prove it on big jobs:** run the large-task benchmark on the live DeepSeek service (R22), then build the "should I use Mosaic?" advisor from the results (R23) | Later (benchmark kit built; live runs not yet done) |
| N4 | **Smarter review and rescue:** review on request (R24) and capped frontier rescue for stuck workers (R25). Ends with 0.3.0 ready | Done (code only; no release cut) |
| N5 | **Lean, part 1:** slimmer storage with a migration (R28), pruning (R29), faster views (R30), side-by-side test installs (R32) | Done |
| N6 | **Lean, part 2:** remove the remaining parked features (R31); one-runtime investigation (R27). Ends with 0.4.0 ready | Done (R27 investigated; the recommendation is to keep both runtimes) |
| N7 | **Team mode, part 1:** the manager proposes a split you approve once (R33), ready-made worker profiles (R35) | Done |
| N8 | **Team mode, part 2:** two or three workers in parallel, combined into one reviewed commit (R34), live team view (R37) | In progress (R34 done; R37 later) |
| N9 | **Chat-first, part 1:** the small tool set (R50), delegate by name with the OpenRouter fallback (R51), ask Mosaic anything (R55) | Done |
| N10 | **Chat-first, part 2:** background delegation with results in chat (R54), workers and keys from chat (R53), per-piece workers (R52), agent-driven install (R49) | Done |
| You | Live proof with three real workers (R36); publish 0.5.0 | Later |

Each night is a guess at what fits in one run. If a night finishes early, the run starts on the next one; if it runs long, the next night continues it.

## How version numbers work

Mosaic uses `MAJOR.MINOR.PATCH`:

- **Each release below bumps the middle number:** 0.2.0, 0.3.0, 0.4.0 and so on.
- **Bug-fix-only releases bump the last number:** 0.2.1, 0.2.2.
- **Test builds before a release** are `0.2.0-beta.1`, `0.2.0-beta.2`. (Not `-rc.N`: the setup guide inside every install only accepts `-beta.N`, and it is locked.) This replaces the old `beta.297` counter, which went up with every build and stopped meaning anything to users.
- **1.0.0 is a promise:** the vision is proven (manager plus team, with a usage meter that holds up), the main coding apps pass every release, and updates never break your settings or history without a migration. Until then, `0.x` means "usable, still changing."

## Status key

- **Done:** merged into `main`. Items merged after beta.297 ship in the next release.
- **In progress:** being worked on now, usually with an open pull request.
- **Next:** in the next release, not started.
- **Later:** planned, but not in the next release.

---

## 0.1 · Beta foundation · Done

**Goal:** prove reviewed, crash-safe delivery on a Mac with one coding app.

| ID | Item | Status |
| --- | --- | --- |
| R1 | Reviewed delivery core: approved scope, isolated copy of the repo, protected checks, independent review, one commit that survives restarts | Done |
| R2 | One-line Mac installer with verified downloads and published releases (through beta.297) | Done |
| R3 | Codex qualified end to end with a signed-in account (release gate) | Done |
| R4 | Claude Code qualified end to end (passed on beta.297, Dec 1) | Done |
| R5 | Halved the tool list coding apps load every chat (75 → 55 tools, about 8k fewer tokens per turn) | Done |
| R6 | Automatic code formatting, checked in CI | Done |
| R7 | Faster task lookups (busiest reads 8–10× faster) | Done |
| R8 | Removed the October demo, old overnight runner and old dashboard (about 7,300 lines) | Done |
| R9 | Clearer first run: Enter saves setup, coding-app-only default, two-line status, six-command help, dependency security fix, real release checklist | Done |

**Done when:** a stranger can install from the README and land a reviewed commit in Codex or Claude Code. ✔

---

## 0.2.0 · Public release · Next

**Goal:** a polished, non-beta GitHub release that sets up easily and works in Claude Code, Codex and Cursor (or Grok Build).

| ID | Item | Status |
| --- | --- | --- |
| R10 | Release script plus Mac tests running in CI, so a release is one command instead of loose local scripts (#33) | Done |
| R11 | New version numbers: switch from `beta.N` to `0.2.0` / `0.2.0-beta.N` in the installer, package and release checks (#35) | Done |
| R12 | Easy configuration: one `mosaic config` command and one settings file a person can read, replacing the separate setup flows. Adding a worker is one step (for example `mosaic worker add kimi`). *`mosaic setup` stays as the guided first run; `mosaic repair` still handles a broken worker.* | Done |
| R13 | Cursor qualified end to end, with its own release-gate journey *Parked by the north star (December 6, 2026): Claude Code and Codex come first.* | Later |
| R14 | Grok Build: check whether it can connect to Mosaic; if yes, qualify it like R13. *Done so far: `mosaic host-preview --host grok-build` prints the `grok mcp add` command, and Mosaic writes nothing. Left: a signed-in Grok Build run that lands a reviewed commit.* | In progress |
| R15 | Antigravity qualified end to end (best effort; can slip to 0.2.x) *Parked by the north star (December 6, 2026): Claude Code and Codex come first.* | Later |
| R16 | Provider API keys stored in the macOS Keychain instead of a plain file: encrypted, with the key in the Keychain (#36) | Done |
| R17 | Ask you directly before a reviewed change lands, instead of trusting the coding app to ask: a Mac pop-up or the app's own form (#37) | Done |
| R18 | Small security hardening: clean up old browser logins, limit login attempts, keep local paths out of error messages (#38) | Done |
| R19 | Parked features review: backlogs stay, because team mode (R33) reuses them; removing deep-research is tied into tests and release evidence, so it moved into R31 (removed there on 2026-12-03) | Done |
| R20 | Docs for the new direction: rewrite the README and product page around the vision above, keep a short user guide and architecture page, move internal plans out of the public repo. *Qualification records that the changelog links to stay for now.* | Done |

**Done when:**
- `v0.2.0` is published as a normal (not pre-release) GitHub release, built by the release script.
- A fresh install lands a reviewed commit in Claude Code, Codex and Cursor (or Grok Build), each passing its journey test.
- Setup takes one command and the settings file makes sense to someone who has never seen Mosaic.
- No API key is stored in a plain file.

---

## 0.3.0 · Savings meter · Later

**Goal:** show, with honest numbers, whether Mosaic saves your frontier usage and whether the cheap workers' code is any good, then help you decide when to use it. This comes before team mode on purpose: without it nobody can tell whether Mosaic beats using the frontier model alone.

| ID | Item | Status |
| --- | --- | --- |
| R21 | Job scorecard: for every job, how much frontier usage it took (next to an estimate for doing it in the plain coding app), whether the worker's first try passed checks and review, how many fix rounds it needed, and how long it took. Shown in chat, the terminal and the Mac app. *Done in chat and the terminal. Left: the Mac app view (the Mac app is not merged yet) and the plain-app estimate, which needs the R22 benchmark. Coding apps don't report their own token use, so the card counts their implementations and reviews instead.* | In progress |
| R22 | Big-task benchmark: rerun the comparison on large multi-file jobs, measuring usage-window share rather than dollars. Past benchmarks used tiny tasks, where plain Codex wins | Later |
| R23 | "Should I use Mosaic for this?" advisor: recommends Mosaic or the plain app for a task, based on its size and past results | Later |
| R24 | Review on request: outside overnight mode, Mosaic asks "want another review on this?" instead of always or never reviewing. *Owner decision 2026-12-02: every change is always reviewed; you can add one more review, never skip it. Done: the landing pop-up and the coding app's form offer "Another review" while the approved plan has one left, `task_review_again` sends an accepted change back for one more review, and new drafts budget two reviews so there is room.* | Done |
| R25 | Capped rescue: when a cheap worker is stuck, the frontier model steps in automatically up to a limit you set, and the report says what it spent. *Owner decision 2026-12-02: Mosaic tells you the frontier model is taking over, then it continues with the same approved plan and the normal review. Done: the owner inbox calls a stuck worker's job takeable, coding apps announce the takeover and use `task_takeover`, the approved plan's `limits.takeovers` caps how many takeovers a goal may use (new drafts propose 1; plans approved before have no limit), and the scorecard shows takeovers against that limit. The coding app's own token use is still not reported to Mosaic, so the cap counts takeovers, not tokens.* | Done |
| R26 | Chat-first experience: status, approvals, usage saved and "where's my commit" all answerable inside the chat. *Answerable now: status, approvals, commits and per-job usage. "Usage saved" needs the R22 measurements.* | Done |

**Done when:** on a real large task the meter shows a saving that someone else can reproduce, and the advisor's advice matches the measured results.

---

## 0.4.0 · Lean and solid · Later

**Goal:** a smaller download, storage that stays small, and code that's easier to change safely.

| ID | Item | Status |
| --- | --- | --- |
| R27 | One Node runtime instead of two (about 40% smaller download). Needs a provenance review, because the coordinator would then run on the self-built runtime. Investigation: [One runtime](ONE_RUNTIME.md). *Investigated December 6, 2026: estimated about 45% smaller, but the recommendation is to keep both runtimes.* | Done |
| R28 | Slimmer storage: keep one copy of each task instead of up to four, and move run history into its own table, with a migration and replay tests | *Storage version 2 (December 3) kept large operation, effect and command replies once, compressed. Storage version 3 (December 6) does the same for review tickets, the other big duplicate. Both upgrade on start after a private backup, wait for an older coordinator, check free disk space, run in one transaction, and are refused by older builds; a version 1 database goes straight to 3. Replays return the same bytes, and a damaged or missing stored reply fails closed. On a test database with 141 large tickets, row bytes fell from 5.05 MB to 1.79 MB (ticket rows 3.79 MB to 36 KB); the file shrinks only after `VACUUM` (R29). Run history already lives in the events table; the duplicated data was in saved replies and review tickets, so no separate history table was needed. The unused learning search table was dropped in #66. Task records stay in their own rows: other code queries them with SQL, and compressing them would add decompression and hashing to the hottest read path for a smaller gain (measured in the v3 change). Revisit only if task rows dominate the file.* | Done |
| R29 | Prune old data: cached results for finished goals, and installed versions nothing uses any more. *`mosaic prune` removes installed versions nothing uses and, with the coordinator stopped, the cached data of goals completed more than 7 days ago: saved model replies (a stub keeps the model and token usage), live model output and coding job journals. It also removes the storage version 1 backup once no kept version needs it, then compacts the database. Owner views, the scorecard and saved command replies stay byte-identical.* | Done |
| R30 | Stop the two remaining views from reading every past task (capacity check and full queue). *The full queue reads only unfinished tasks. The capacity check reads unfinished tasks, finished tasks that may still be writing, and per-goal lists on demand; it falls back to reading every task if any stored task row is not in the exact form Mosaic writes. A randomized test checks its decisions match a full scan.* | Done |
| R31 | Remove the remaining parked features carefully (research missions and the deep-research skill, workflow recipes, learning) and shrink outcomes reporting to one summary. These are wired into tests and release evidence, so this is real work. *Workflow recipes, learning, research missions and the deep-research skill are removed; saved recipe runs, old learning tasks and old research tasks stay readable, new learning and research tasks are refused, and a pending operation of a removed tool is marked failed at startup. Release readiness no longer has research gates. Outcomes reporting keeps the JSON summary and the scorecard; the Markdown format is refused.* | Done |
| R32 | Let a second or test install run next to the real one (unique background service name). *An install with `--home` gets its own background service name from its folder, and can opt in to running as a background service with `--service`. The real install keeps `com.mosaic.beta` and its exact service file.* | Done |

**Done when:** the download is clearly smaller, the database stops growing for finished work, and the parked features are gone without any release check failing.

---

## 0.5.0 · Team mode · Later

**Goal:** your frontier model manages several cheap workers at once, safely.

| ID | Item | Status |
| --- | --- | --- |
| R33 | The manager proposes a split: which pieces, and which worker takes each one. You approve once. *Done: a draft may carry a hashed `plan` of pieces, each with its own files, checks, dependencies and worker (your coding app or an approved pool worker). The goal contract and `assignment_prepare` refuse overlapping files, paths outside the approved scope, cycles, a worker the mode or pool does not allow, and more pieces than the goal's assignments or reviews. `mosaic act` and the owner inbox show the split before approval, and activating the goal creates every piece's task in the same step. Each piece is reviewed on its own; R34 combines the accepted pieces into one commit.* | Done |
| R34 | Two or three workers run at the same time, each in its own copy of the repo, combined into one reviewed commit. *Done (December 6, 2026): finishing a split goal combines its accepted pieces into one crash-safe commit, and every approved check must pass on the combined tree before the branch moves. The approved plan can set `width` (1 to 4, within the machine's tasks-at-once limit) and the scheduler holds pieces back at that number. The combined diff then gets one independent review, bound to that commit and its check proof. The branch moves only after that review accepts. A revise verdict leaves the branch untouched so the owner can repair a piece and recombine. One piece, or a mode with no reviewer, skips the review. A combined review is capped at two.* | Done |
| R35 | Ready-made worker profiles: local DeepSeek, Kimi, GLM, OpenRouter, Ollama. Set up through R12. *`mosaic worker add` knows kimi, glm, openrouter, openai, deepseek (hosted), ollama and lmstudio. A local DeepSeek uses `custom --url`. Each hosted type now suggests a model (checked against the provider's docs on 2026-12-03) and sets concurrency and token limits, so `mosaic worker add kimi` needs no `--model`. GLM has no suggestion because its newest models were on the Coding Plan endpoint only.* | Done |
| R36 | Prove three real, separate workers live (the old M063 gate) | Later |
| R37 | Team view: who is doing what, live, in the terminal and the Mac app. *Done in the terminal: `mosaic observe` has a Team section with each worker's running jobs against its limit, the coding app's jobs, and service slots in use. Left: the Mac app view (the Mac app is not merged yet).* *Mac app part parked by the north star (December 6, 2026); status and results belong in the chat (R54).* | Later |

**Done when:** one real job runs with a manager plus three different cheap workers in parallel and lands one reviewed commit, with the usage meter showing the result.

---

## 1.0.0 · Proven · Later

**Goal:** the vision holds up in public, and Mosaic is stable enough to promise not to break.

| ID | Item | Status |
| --- | --- | --- |
| R38 | Public write-up of a real large job: manager plus team, usage saved, what went wrong | Later |
| R39 | Every supported coding app passes its journey test on every release | Later |
| R40 | One monitoring view, shared by the terminal and the Mac menu-bar app; retire the duplicate observers. *The legacy web console is removed; the web observer and the terminal are the monitoring views. Left: the Mac menu-bar app view, which waits for the Mac app branch.* *Mac menu-bar part parked by the north star (December 6, 2026).* | Later |
| R41 | Mac app signed and notarized so it opens without warnings (needs a paid Apple Developer account) *Parked by the north star (December 6, 2026): only needed for a Mac app.* | Later |
| R42 | Launch: README story, video and posts | Later |

**Done when:** all of 0.2–0.5 are done, and an outside user has reproduced a usage saving on their own project.

---

## Someday · Not scheduled

| ID | Item | Status |
| --- | --- | --- |
| R43 | Type checking across the codebase, file by file (TypeScript-level safety without a rewrite). *`npm run typecheck` runs TypeScript over files that opt in with `// @ts-check`, and CI runs it. 160 source files are checked, using JSDoc only. The 10 byte-pinned project, sandbox and check-backend files stay unchecked on purpose.* | Done |
| R44 | Support repos that use Git LFS. *Owner decision 2026-12-03: read-only LFS. Mosaic's Git settings never run git-lfs, so workers and checks see pointer files, and a change that edits or deletes an LFS file does not land. Other filters are still refused.* | Done |
| R45 | Support macOS 15. *A macOS 15 probe workflow runs the Mac suite there. First run (Dec 2026, macOS 15.8.2): the portable and Mac suites passed. The shipped check supervisor was built for macOS 26 only; the artifact build now targets macOS 15, and the release checklist has the steps to lower the floor. Left: a release with a rebuilt check artifact, on which the owner lowers the installer's macOS 26 floor.* | In progress |
| R46 | Replace the MCP library with a small in-house layer (smaller, fewer dependencies) | Done |
| R47 | Windows and Linux | Later |

## Housekeeping (owner's Mac, not product work)

| ID | Item | Status |
| --- | --- | --- |
| R48 | Archive or delete the 124 GB of old test evidence in `.data`, 8 GB of old Codex worktrees, and stale branches in the old private repo. *Done 2026-12-04 with the owner's approval: old worktrees, merged branches and old test evidence removed on the owner's Mac; worktrees with unsaved edits and unmerged branches kept.* | Done |

---

## Chat-first MCP · Next (top priority)

**Goal:** the [north star](NORTH_STAR.md). Set Mosaic up from a coding chat, delegate by worker name, keep working, and see the reviewed result and Mosaic's history in the same chat.

| ID | Item | Status |
| --- | --- | --- |
| R49 | Agent-driven install: paste the repo link into a coding chat and say "set this up". The agent follows instructions in the repo, installs Mosaic, and adds it to the app's MCP settings after showing the change. The manual install stays documented for people who want to run each step themselves. *Done: [Agent install](AGENT_INSTALL.md) walks a coding chat through install, doctor, the app preview and a yes before any settings change, with the manual install kept. A full fresh-Mac run from a chat is not verified yet.* | Done |
| R50 | A small, plain tool set for coding apps: `workers`, `delegate`, `status`, `result` and `history`. Everything else stays available but is hidden from the chat by default | Done |
| R51 | Delegate by name: "send this to DeepSeek" uses the configured worker; if Kimi is not set up but OpenRouter is, Mosaic offers Kimi through OpenRouter and you say yes once | Done |
| R52 | Name a worker per piece when splitting: "split this across Kimi, DeepSeek and Astra". Each piece in `delegate` names its own worker; naming a non-default worker needs the owner's approved routing policy | Done |
| R53 | Workers and keys from chat: "add Kimi" from the chat, with the key typed into Mosaic's own prompt so it never passes through the chat or the model | Done |
| R54 | Background delegation that reports back in chat: `delegate` returns right away, and status and results are a few plain lines (what changed, checks, review, commit, merge or not). *Done: `delegate` only prepares a draft. `goal_activate` returns as soon as the goal is active, and the coordinator loop runs the job. `status` with no id lists running jobs first. `status` and `result` answer in a few plain lines and never merge.* | Done |
| R55 | Ask Mosaic anything: one read-only `history` tool over workers, runs, checks, reviews and cost ("which models are set up?", "what was the last run?", "why did task #3 fail?"). Folds in the chat scorecard (R26) | Done |

**Done when:**
- A fresh coding chat can install Mosaic from the repo link, and a person can still do it by hand from the docs.
- "Delegate this to DeepSeek" in Claude Code or Codex lands one reviewed commit while the chat keeps working, with no terminal step.
- A worker that is not set up is offered through OpenRouter with one approval, and no key ever appears in the chat.
- The agent can answer "which models are set up?" and "what was the last run?" from Mosaic alone.
