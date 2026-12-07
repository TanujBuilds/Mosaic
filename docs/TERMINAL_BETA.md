# Mosaic Beta for Apple Silicon Macs

Mosaic Beta connects your selected coding host to a local coordinator. Setup offers Codex, Claude Code, Cursor and Antigravity, one or more explicitly configured API workers, specialty routing and optional API review. Review defaults to the selected host. The initial archive targets native Apple Silicon macOS and includes its coordinator Node.js runtime and dependencies. The separate native check artifact supports protected checks without Codex. A clean Mac may prompt you to install Apple Command Line Tools when coding checks first need Git. Actual host versions and clean-account installation remain separate release gates; see [release evidence](PORTABLE_BETA_RELEASE.md).

## Install

For a local macOS Installer candidate, open the Apple Silicon `.pkg` and install for the current user. In Finder, open your Home folder, then **Mosaic Setup**, the candidate version and **Finish Installing Mosaic.command**. That step verifies the archive and activates Mosaic for your account. Follow the setup prompt or run `~/.local/bin/mosaic setup`. See [the installer build and recovery guide](PORTABLE_BETA_INSTALL.md) for the unsigned candidate and the remaining public download checks.

### Install from an archive

From the directory containing the matching archive and SHA256 file, substitute the version you received:

```sh
shasum -a 256 -c mosaic-beta-VERSION-darwin-arm64.tar.gz.sha256
(
  umask 022
  tar -xzf mosaic-beta-VERSION-darwin-arm64.tar.gz
)
cd mosaic-beta-VERSION-darwin-arm64
./install
~/.local/bin/mosaic setup
```

The subshell keeps the archive's packaged file permissions during extraction. If the installer reports a mode mismatch, extract the verified archive into an empty directory with the command above and retry.

The installer checks package integrity and offers to append a managed PATH block to `~/.zshrc` when needed. Use `./install --no-path` to skip that prompt. Open a fresh terminal after accepting a PATH change. Setup previews the selected host, profiles, review source, routing, concurrency and exact native artifact identity. Private configuration lives under `~/Library/Application Support/Mosaic Beta/config`; bearer values use a separate owned `0600` credentials file. Existing schema-1 settings remain readable until explicit preview/cancel/apply migration. Migration does not rewrite saved goal identities or approvals.

First interactive setup opens with a compact blue Mosaic mark with a plain-text title in narrow windows. The app menu checks usual application and executable locations and recommends Codex if found. Select any supported app. Use Up/Down and Enter to pick options. Menus redraw when you resize Terminal. Esc goes back from the worker and save menus. Press q in a menu or Ctrl+C during setup to exit. Before saving, you can restart with `~/.local/bin/mosaic setup`. With `NO_COLOR`, `TERM=dumb` or redirected input/output, setup offers numbered prompts.

After registration, run `~/.local/bin/mosaic connect` to get the prompt for starting a Mosaic task in your coding app. If the selected app calls `registry_list` successfully, Mosaic can show the time the bridge last answered. That result checks the bridge at that moment. Setup uses the prompt you send in your coding app to begin, with mode choice and approval before work starts.

First setup asks for your coding app and an existing worker on this Mac, another computer, or a hosted API; you can also choose no worker yet. For a hosted worker, choose OpenAI Platform, Kimi Platform, Z.ai GLM, or OpenRouter, or supply the base URL of a custom OpenAI-compatible endpoint. Enter the exact Chat Completions model ID your account can access. The named services use their own Platform API keys and billing. Enter a key only at the hidden prompt.

| Preset | API base URL | Account to use |
| --- | --- | --- |
| OpenAI Platform | `https://api.openai.com/v1` | [OpenAI Platform API](https://developers.openai.com/api/reference/overview) |
| Kimi Platform | `https://api.moonshot.ai/v1` | [Kimi Platform API](https://www.kimi.ai/help/kimi-api/api-overview) |
| OpenRouter | `https://openrouter.ai/api/v1` | [OpenRouter API key](https://openrouter.ai/settings/keys) |
| Z.ai GLM | `https://api.z.ai/api/paas/v4` | [Z.ai general API](https://docs.z.ai/api-reference/llm/chat-completion) |

For Kimi through OpenRouter, choose OpenRouter and enter the full model ID, such as `moonshotai/kimi-k3.1-pro`. Enter your OpenRouter key at the hidden key prompt. In an interactive terminal, Mosaic hides a custom or local URL while you type it and shows the validated endpoint in the setup summary. Internal profile/planner/capacity identifiers are generated with one task slot. On another computer, localhost still means the computer running Mosaic. The readable summary offers optional technical details. Choose Guided setup for two or three workers: enter each URL, manual model ID and optional hidden key; use numbered choices for specialties, default worker and planner. Conflicting specialties require an explicit choice. These are chosen routes, not measured model quality. Total concurrency, worker slots and shared-service slots default to one; explicitly choose up to four if appropriate. Canonical endpoint aliases share capacity automatically. Group different URLs explicitly when they reach the same physical server; extra worker names do not create slots. The summary shows each worker’s roles, routes, target, key status and shared limits. Discovery and inference consent are separate for each numbered worker. Advanced retains full technical configuration, larger pools and separate API review. Existing schema-2 settings use that advanced configuration path; cancellation preserves them.

Mosaic requires HTTPS for worker and API-reviewer URLs on other machines, including private-network addresses. HTTP is supported at loopback URLs on the Mac. If you use a model server that exposes plaintext HTTP on another computer, configure an HTTPS endpoint or maintain an encrypted forward whose listener is on this Mac's loopback interface. Set Mosaic's worker URL to that HTTPS or loopback address. Update previously saved remote HTTP profiles before upgrading from a version that accepts them. Existing approvals remain bound to their original provider. See [installation and recovery](PORTABLE_BETA_INSTALL.md#revisit-configuration-safely).

Mosaic does not install models, discover endpoints or change model servers. Approved context goes to the worker endpoint you supplied; remote/hosted endpoints send it off the Mac. The planner gets only the objective, acceptance criteria, relative scope, check IDs and planning limits. The coding app reviews by default and may use its cloud service even when the worker is local. Coding review can include changed and unchanged files in the approved read scope, plus up to 4,096 characters each of stdout and stderr per check. The complete evidence packet is capped at 512 KiB and 128 files. For host review, the inbox lists the exact candidate file paths, check output sizes and recipient before you reserve the evidence. A separately configured API reviewer uses its own authentication and billing; a closed app has no automatic wakeup or paid fallback. Setup offers independent default-no model-discovery and inference choices after validating credentials. Discovery sends GET to the supplied worker base URL plus `/models`, with configured authentication. Unsupported listing or an unlisted manual model still permits saving that explicit configuration. Inference discloses its exact fixed setup-only message, target and possible provider cost; it sends no repository data, task evidence or review request. The limit is 16 output tokens and one total 10-second deadline per worker. Some reasoning models use the short budget for internal reasoning and return no visible response. You can skip the optional inference test and save the exact model as untested. Advertised-model profiles also require a fresh membership GET before POST within that same deadline, including when standalone discovery was declined. Skipping both checks or choosing no worker sends zero provider requests. Failed inference leaves saved settings unchanged. Success establishes that fixed transport request; coding quality, context capacity and the actual app connection remain unverified.

In the interactive one-worker setup, **Finish setup** lets you save, view technical details, or choose optional connection checks. Save sends no provider requests. Mosaic then shows the command to get connection instructions for your coding app. Run `mosaic connect` for those instructions, or `mosaic connect --host codex|claude-code|cursor|antigravity|grok-build` for another app. Register through the app’s controls and preserve any existing entry with the same name. The connection guide leaves your app settings untouched. Disposable-home tests use a private fixture registration adapter. Only unchanged installer-owned bindings can be removed; manual and unrelated host entries are preserved. Historical schema-1 Codex setup remains a separate compatibility path. See [host compatibility](HOST_COMPATIBILITY.md) and [installation and recovery](PORTABLE_BETA_INSTALL.md).

## Run

Reopen or refresh the selected host after reviewing its manual registration.
First inspect the actual app/profile's discovered **mosaic-beta** tools and call
**registry_list** with `{}` through that connection. This bounded connection-only
call reads the Mosaic registry without preparing a goal or dispatching a worker. The coding app may use its own model if you ask it to make the call in chat. Preserve any error
and resolve registration, discovery or the call before continuing. The terminal
viewer's `tools_list`, fixture registration and worker probes do not prove that
the coding app discovered or called Mosaic. Once the connection works, start a
chat in the intended repository and use this prompt:

> Use Mosaic Beta in this repository. Inspect the mosaic-beta registry, ask me to choose a workflow if needed, then prepare an exact goal and show me its scope and limits for approval before activation.

The four available workflow policies are collaborative, API-worker-only (`deepseek_only` in the MCP protocol), host-only (`codex_only`) and overnight review. Confirm the approved manifest, Git base, literal file/check scope, provider pool, routing and budgets in the host. Host review waits durably when the app closes; an inactive chat is not guaranteed to wake. Use `mosaic` to observe activity in another terminal. Press ↑ or ↓ to select an assignment, Enter to see bounded saved evidence, g to choose a goal, and q or Ctrl-C to close the observer. Press **a** from any screen to jump to the current project. It prefers running work, then the most recently worked project, and says when nothing is running or native activity is unconfirmed. The result is labeled as the last check. Press **a** again to refresh the selection.

Use **[** for older handoffs and **]** for newer handoffs. In goal selection and details, these keys page up and down. Page Up/Down (Fn + ↑/↓ on a Mac keyboard) still work.

Press **c** for Connections and **v** for Activity. Connections shows the selected coding app and worker with the last recorded evidence when available. Press **r** there for connection diagnosis and focused repair. **e** and **h** show the setup and connection commands. In Activity, use the arrow keys to select an assignment. **Esc** returns to the previous view.


### Your first task

Run `mosaic first-task` from a committed Git checkout, or supply its root with
`mosaic first-task --repo PATH`. Choose a small task, the workflow, file scope
and protected checks. Mosaic prepares an exact draft and prints a prompt for
the selected coding app. Review the saved draft and approve it before starting
work. `mosaic first-task result --goal GOAL_ID` shows saved results and their
next action. `mosaic first-task --demo` runs a scripted sample in a separate
temporary Git workspace. It makes zero provider calls.

If macOS prompts to install Apple's Command Line Tools, finish that installation
before preparing the task. On the bundled check runtime, enter a Node check such
as `node checks/verify.mjs`. The draft shows the exact bundled launcher and
arguments that Mosaic will use.

For a task reviewed by your coding app, use an interactive chat that can ask for
tool approval. If the app asks whether you trust the project folder, review the
path before continuing. Return to the chat while the task is still active and
respond to its prompts to reserve and save the Mosaic review. In Codex, choose
**Allow** to authorize just the displayed call. Mosaic requires the saved review
before it can integrate the candidate.

Before a reviewed change lands, Mosaic asks you itself, even when your coding
app asked first. It asks everywhere it can reach at once, and your first answer
wins:

- an approval form in your coding app, when the app supports MCP forms;
- a Mosaic pop-up on your Mac (**Land** or **Not now**);
- `mosaic act` in Terminal, which lists the change under Needs You.

**Not now** leaves your project as it is. If you don't answer within about a
minute, the coding app is told Mosaic is waiting. The pop-up stays open for 30
minutes and the change stays ready in `mosaic act`. Installs made with `--home`
(tests and qualification) show no pop-up; there, the app form is the only
prompt, and without one the change lands as before.

### Decisions and overnight work

Press **n** for **Needs You**, then select an item and press Enter to review it.
`mosaic act` opens the same list from a plain terminal. Review exact scope
before approving, answer the saved question, or confirm integration after the
assigned reviewer's saved acceptance. To inspect the same list in your coding
app, ask it to call `owner_inbox` through `mosaic-beta` and show the saved
decisions. Ask it to show the current `owner_action_context` for your selected
item before confirming an action. Manual integration uses the exact candidate
binding from that context. Refresh it if the reviewed candidate changes. A
waiting review stays assigned to its configured reviewer.

Press **b** for **Queue**. Enter opens full saved dependency and priority
details, **f** guides you through adding assignments within an active approval,
and **m** opens the morning report. Pause, stop, and resume require a separate
confirmation. For the plain terminal, use `mosaic queue GOAL_ID`,
`mosaic queue GOAL_ID --add`, `mosaic act pause|stop|resume GOAL_ID`, or
`mosaic morning-report GOAL_ID`. Planner-owned overnight graphs keep their
own stage list. The report shows saved checks, candidate and integrated commits,
recorded model usage, elapsed time and outstanding decisions.

If you maintain a batch as JSON, preview it with
`mosaic queue GOAL_ID --preview BATCH.json`. The file contains an array of
items with `key`, `task` and `dependsOnKeys` fields. Each task names its
`kind`, `objective` and `acceptance`. Use `--submit` with the same file
to review the exact batch and confirm submission. The selected goal keeps its
existing deadline and task limits.

`mosaic repair --host` shows current app registration steps.
`mosaic repair --worker ID` previews a targeted worker edit for confirmation.
Model diagnostics require separate consent. Use `mosaic repair --resume` for
an interrupted repair you already approved.

`mosaic preset save --goal GOAL_ID` asks before saving mode, worker and check
suggestions for the project's Git worktrees. See or clear them with
`mosaic preset show|clear --repo PATH`. A saved preset can suggest options
in a fresh draft. The current approval governs active work.

If the existing Mosaic coding core is installed in its standard user location, the terminal also discovers its read-only viewer connection. A chat using `frontier-harness` writes to that existing service; a chat using `mosaic-beta` writes to the separate beta service. The terminal labels the service it is watching, follows work when the current service is empty or another service becomes active, and retains the selected service when both have active work. Use `mosaic --source core` or `mosaic --source beta` to choose explicitly. No goals, approvals or settings are migrated between services. Older core versions load saved handoffs in bounded pages; the terminal shows a loading message while catching up. If the watched service disconnects, its last saved view stays visible as stale.

```sh
mosaic status --once
mosaic doctor
mosaic doctor --providers
mosaic connect
mosaic setup
mosaic off
mosaic on
mosaic uninstall
```

Plain doctor checks saved configuration and local capabilities without contacting schema-2 workers. `doctor --providers` explicitly adds bounded GET-only model discovery, with separate endpoint/listing evidence and inference, coding and host limitations. Authentication, transport or protocol failures fail that diagnostic; unsupported listing for a manual model remains usable. Legacy schema-1 doctor preserves its existing read-only discovery. Neither doctor path sends a completion. The status command also works when redirected to a file. `off` stops new dispatch while retaining recoverable state and execution ownership; `on` resumes the service's admission policy. Uninstall removes only owned, unchanged beta bindings and retains versions, private settings and evidence. Existing core, manual or modified registrations are preserved. Resolve active or prepared beta work in its host before maintenance. If a prepared worker-bound revision blocks maintenance, stop its goal and finalize it as partial to retire the revision. Native uncertainty cannot be cleared merely by timeout, process exit or switching a version pointer. Setup can resume an approved interrupted change. Relocation or a different native artifact needs a new exact approval; saved literal check paths are never rewritten silently.

To revisit setup, run `mosaic setup`. Existing schema-2 settings enter an
explicit advanced replacement: re-enter all profiles you intend to retain and
inspect the exact catalog, review, routes and limits before confirming. The
existing execution backend, native artifact identity and Codex executable stay
as configured by default. For each profile, `k` at the key question explicitly
retains a saved key for the same identifier, canonical URL and API protocol;
`y` requires a nonempty hidden replacement and `n` makes that profile keyless.
Rotating a shared credential reference affects every profile using it; unused
keys are retained. A different endpoint requires a new key or keyless choice.
A full private `mosaic setup --config /absolute/path/to/settings.json` remains
available for an explicit schema-2 replacement. Keys belong in the separate
credential store. Cancellation, EOF and Ctrl-C before approval preserve saved
bytes and return nonzero. Rerun `mosaic setup` to resume an already approved
interrupted change. Concurrent edits and retained approval/owner conflicts stay
preserved; follow the reported resolution instead of clearing state.

Setup and doctor report saved instructions separately from actual registration,
discovery and successful calls. `UNVERIFIED` host stages are neutral; doctor
keeps its existing local-check exit behavior and supplies one `Next action`.
Real portable setup cannot observe app discovery or calls, so those stages
remain unverified in doctor even after you check them in the app. They do not
imply a transport failure. See the [connection steps and safe reconfiguration
instructions](PORTABLE_BETA_INSTALL.md#verify-the-selected-coding-app-connection).

For isolated local verification, use `./install --home /absolute/disposable/directory --no-path`, run the installed `mosaic setup`, then start the isolated coordinator with `mosaic serve`. Select a non-Codex host to exercise the native check path with Codex absent. This mode uses a private fixture registration and dummy loopback credentials. It does not certify an actual host app, account, login startup or clean-machine installation.

## Validation scope

November 12, 2026: both generation-3 extracted-package lifecycles passed on product source `9f251552`, with recorded test-only fixture corrections. Host-SDK and optional API review each accepted two routed CSV changes using actual native checks, Chromium download, Git integration, restart and maintenance. The inference/review replies were scripted on loopback; the sample project's inventoried browser dependencies were separate from Mosaic's runtime. [Release evidence](PORTABLE_BETA_RELEASE.md) records the exact scope and archive hashes. The final candidate's checksummed handoff supplies its final source/full-suite disposition. Real host/account versions, live two-provider operation, clean-machine setup, signing/notarization, public license/source audit and publication remain NOT RUN for this candidate unless a distinct dated receipt records them.

On November 9, 2026, the Apple Silicon package `0.1.0-beta.102` (`fb368a1`) completed a live overnight coding task in an isolated home on the development Mac. The existing Spark service handled one planning request and one coding request. The protected check passed, Codex accepted the candidate in one independent review, and the coordinator integrated the change and finalized the goal. The fixture processes shut down after the run.

The full test suite passed 690 tests at `4372a38`. The beta and harness observer suites passed 26 tests at `f931136`, including the 20-column renderer change made after the live-tested build.

Setup and LaunchAgent registration on a separate clean macOS account or VM and a live hosted-provider coding task remain unverified.
