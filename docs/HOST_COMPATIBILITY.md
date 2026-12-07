# Host review compatibility

## Portable candidate status — November 12, 2026

Stage 16 guided setup uses the selected host as the default reviewer and allows
an explicitly configured API reviewer. Native protected checks bind the separate
`darwin-seatbelt@2` artifact fingerprint and literal installed Node path; a
non-Codex host has no hidden Codex login or executable requirement. Historical
goals keep their original policy, and native revision 1 remains unavailable.

| Component | Version/protocol | Evidence level | Date | Evidence and limits |
|---|---|---|---|---|
| Codex connector | stdio / pull review | fixture-tested | 2026-11-12 | Host schema, registration preview and SDK protocol fixtures; actual host version/account NOT RUN for this candidate. |
| Claude Code connector | stdio / pull review | fixture-tested | 2026-11-12 | Same coordinator contract and manual registration preview; actual app NOT RUN. |
| Cursor connector | stdio / pull review | fixture-tested | 2026-11-12 | Generation-3 actual installed SDK-host lifecycle passed, with simulated Cursor host identity and disposable managed registration. Actual Cursor application/account remains NOT RUN. |
| Antigravity connector | stdio / pull review | fixture-tested | 2026-11-12 | Configuration and protocol fixtures; actual app NOT RUN. |
| OpenAI-compatible worker | Chat Completions JSON/SSE | fixture-tested | 2026-11-12 | Loopback transport, identity, routing, repair and capacity fixtures; no particular vendor/model quality or live availability claim. |
| Optional reviewer | Chat Completions, Responses, Messages adapters | fixture-tested | 2026-11-12 | Strict structured review and durable reservations; live provider accounts NOT RUN. |
| Native checks | Darwin arm64 / seatbelt revision 2 | fixture-tested | 2026-11-12 | Generation-3 extracted host/API fixtures passed with actual native Node/supervisor, OS/kernel probes, Chromium and Git; exact source/archive evidence is in the release record. This is offline fixture evidence, not a live model/host certification. |
| Linux/Windows distribution | — | unsupported | 2026-11-12 | Outside this release's platform scope. |

For every real host in the new portable setup path, setup emits an exact manual
snippet and records manual/unprobed status. The supported host interfaces do
not provide the required atomic compare-and-swap operation.
It does not overwrite a running app's settings through a best-effort file
rename. Uninstall preserves manually configured and unrelated entries. Isolated
fixture homes use a separately owned adapter, whose tests do not establish safe
writes against real app processes. Configuration saved, protocol discovered,
host connected and host reviewed are distinct evidence states.

Actual app versions, auth, background lifecycle/wake behavior, clean macOS
account setup and live-provider review remain NOT RUN. A closed host retains
its review inbox; no API fallback occurs because it disconnects. See
[release evidence](PORTABLE_BETA_RELEASE.md) for the current candidate boundary.

## Connect a coding app

After setup, run `mosaic connect` to reopen the guide for your selected app.
Use `mosaic connect --host codex|claude-code|cursor|antigravity|grok-build` to view another
app’s instructions. Use `mosaic host-preview --host ID` for the JSON preview.
Both commands print instructions and leave registration to you and your app.

Review the launcher path and its single `mcp` argument. If a
`mosaic-beta` entry already exists, keep an exact match and preserve a differing
entry while resolving the conflict in the app. Keep unrelated settings when
adding an entry.

| Host | User registration and refresh |
| --- | --- |
| Codex | Check MCP Servers in Codex settings or run `codex mcp get mosaic-beta` from the same profile. If the name is available, use the quoted `codex mcp add` command printed by Mosaic. A same-name add can replace the existing entry. Refresh MCP Servers or start a new session when ready. [OpenAI MCP guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) · [Codex CLI source](https://github.com/openai/codex/blob/main/codex-rs/cli/src/mcp_cmd.rs) |
| Claude Code | Check `/mcp` in the intended project. Use the printed `claude mcp add --transport stdio --scope user` command to register for your account. Open a new Claude Code session and check `/mcp` again. [Claude Code MCP guide](https://code.claude.com/docs/en/mcp) |
| Cursor | Add the displayed entry to `~/.cursor/mcp.json`. Restart Cursor when ready and check Customize → MCPs. A project entry with the same name takes precedence. [Cursor MCP help](https://prod.cursor.com/help/customization/mcp) |
| Antigravity | In the app, find MCP Servers under Customizations → Installed and check the user configuration path. In the IDE, use MCP Servers → Manage MCP Servers → View raw config. The documented global path is `~/.gemini/config/mcp_config.json`. Add the displayed entry and refresh it in the MCP manager. [Google MCP guide](https://antigravity.google/docs/mcp?app=antigravity) |
| Grok Build | Not qualified yet, the same limit as Cursor and Antigravity. Run `grok mcp list --json` first and stop if `mosaic-beta` already exists; whether `grok mcp add` replaces an existing name is unconfirmed. If the name is available, use the quoted `grok mcp add mosaic-beta -- <launcher> mcp` command printed by Mosaic. Do not edit `~/.grok/config.toml`. The Agents Window uses the displayed stdio entry (`type`, `command`, `args`) in `~/.cursor/mcp.json`. Refresh `/mcps` with `r` or open a new session; restart Grok Build if the Agents Window does not list the server. [Terminal UI MCP servers](https://docs.grok.com/build/features/mcp-servers) |

Record three observations from the intended app and profile separately.
Confirm the entry was saved, check that the app lists the Mosaic tools, and
inspect a successful call to `mosaic-beta` tool `registry_list` with `{}`.
The tool dispatches no Mosaic work. An app conversation can use the app’s own
model to request the call. The terminal guide and disposable fixture runs
leave actual app discovery and calls unverified.

The dated stage 12 account below is retained as historical evidence. Its
statement that native checks await stage 15 describes that earlier stage.

Portable-beta stage 12 provides one durable coordinator and pull-based review
contract for Codex, Claude Code, Cursor and Antigravity. The source and SDK
fixtures exercise configuration previews and MCP behavior; they do not certify
any actual installed app or model. No host credential files are read by these
adapters. API reviewer credentials and billing are separate from an app login.

## Grok Build (xAI)

Checked December 6, 2026 from xAI's official documentation only. No installed
Grok Build binary, desktop app, account, tool discovery, or `registry_list`
call was run. Mosaic ships a preview-only `grok-build` host.
`mosaic host-preview --host grok-build` and `mosaic connect --host grok-build`
print a stdio entry, the argv `grok mcp add mosaic-beta -- <launcher> mcp`,
and a check-first step, `grok mcp list --json`. Those commands do not write
`~/.grok/config.toml` or any app configuration, and they do not run `grok`.
The signed-in journey is not qualified yet, the same limit as Cursor and
Antigravity. Installed-app evidence: **docs-checked / not run**. The
registration preview is fixture-tested.

Based on the vendor docs below, Grok Build can connect to Mosaic as a `stdio`
MCP server on both of its documented surfaces: the **Terminal UI (`grok`
CLI/TUI)** and the **Agents Window (desktop app)**.

| Question | Finding (read December 6, 2026) | Official vendor source |
| --- | --- | --- |
| Supports MCP servers? | **Yes** on both surfaces. The Terminal UI exposes configured MCP tools alongside built-in tools, namespaced as `<server>__<tool>` and called through `search_tool` / `use_tool` (`mosaic-beta` and Mosaic's lowercase underscore tool names satisfy the documented catalog admission rules). The Agents Window supports MCP Tools, Prompts, Resources, Roots, Elicitation, and the MCP Apps extension. | [Terminal UI MCP servers](https://docs.grok.com/build/features/mcp-servers) · [Shipped user guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md) · [Agents Window MCP](https://docs.grok.com/build/agents-window/mcp) |
| Supported transports | **`stdio`**, **HTTP (`http`)**, and **`SSE` (`sse`)** on both surfaces (`stdio` is the CLI default). Mosaic advertises `stdio` only (`<launcher> mcp`); vendor HTTP/SSE support does not establish Mosaic support for those paths. | [Terminal UI MCP servers](https://docs.grok.com/build/features/mcp-servers) · [Shipped user guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md) · [Agents Window MCP](https://docs.grok.com/build/agents-window/mcp) |
| Server registration | **Terminal UI:** CLI command `grok mcp add mosaic-beta -- /absolute/path/to/mosaic mcp` (defaults to `stdio` and `--scope user`, writing `$GROK_HOME/config.toml`, default `~/.grok/config.toml`; `--scope project` writes `.grok/config.toml`), or `[mcp_servers.mosaic-beta]` (`command`, `args`) directly in TOML. Inspect with `grok mcp list [--json]`, `grok inspect [--json]`, `grok mcp doctor [name] [--json]`, or `/mcps` in the TUI (`r` refreshes after config edits). Also imports `~/.claude.json`, `~/.cursor/mcp.json`, project `.cursor/mcp.json`, and project `.mcp.json` below `config.toml` priority (`config.toml` > Claude > Cursor > `.mcp.json`). **Agents Window:** `~/.cursor/mcp.json` (user) or `.cursor/mcp.json` (project; a same-name project entry replaces the global one) under `mcpServers.mosaic-beta` with `type: "stdio"`, `command`, and `args`. The docs mention restarting Grok Build after updating servers. | [Terminal UI MCP servers](https://docs.grok.com/build/features/mcp-servers) · [Shipped user guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/07-mcp-servers.md) · [Config reference](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md) · [Agents Window MCP](https://docs.grok.com/build/agents-window/mcp) |
| Shows tool annotations? | **Unknown.** Neither the Terminal UI nor Agents Window MCP user docs state whether MCP `ToolAnnotations` (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are displayed in the UI or permission prompts. The [Origin MCP guide](https://docs.grok.com/build/agents-window/api/origin/mcp) documents a vendor `_meta["cursor/requiresConfirmation"]: true` flag for Grok Build confirmation prompts rather than standard `destructiveHint`. The Agents Window asks for approval before MCP tool calls by default. | Checked across all pages linked above (read December 6, 2026) |
| Supports server notifications? | **Unknown.** The Terminal UI MCP docs, shipped user guide, and Agents Window protocol support table do not document handling of MCP server-to-client notifications (`notifications/tools/list_changed`, `notifications/resources/list_changed`, `notifications/message`, `notifications/progress`). The [config reference](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md) documents internal `features.mcp_liveness_watchers` and `features.mcp_push_server_status` flags for transport polling and pager status push, without documenting MCP protocol server notifications. Mosaic's review contract is pull-based (`review_inbox`) and does not rely on server notifications to wake a host. | Checked across all pages linked above (read December 6, 2026) |

### Comparison with existing Mosaic hosts

- **Terminal UI vs. Codex:** Closest structural match. Both store native user
  MCP entries in TOML under `[mcp_servers.<name>]` (`~/.grok/config.toml` vs.
  `~/.codex/config.toml`) and register `stdio` servers via a CLI command of the
  same shape (`grok mcp add mosaic-beta -- /absolute/path/to/mosaic mcp` vs.
  `codex mcp add mosaic-beta -- /absolute/path/to/mosaic mcp`). The `grok-build`
  preview prints that argv and lets `grok` own TOML serialization. Mosaic does
  not edit `config.toml` and does not run `grok`. Because the vendor docs read
  December 6, 2026 do **not** state whether `grok mcp add` overwrites or refuses
  an existing same-name entry, the instructions say to check
  `grok mcp list --json` first and stop if `mosaic-beta` already exists.
- **Agents Window vs. Cursor:** Uses the same JSON config path
  (`~/.cursor/mcp.json`, plus project `.cursor/mcp.json`) and the same
  `mcpServers.mosaic-beta` `stdio` schema (`type`, `command`, `args`) that
  Mosaic already previews for Cursor, with no CLI registration command.
- **Cross-host compatibility overlap:** Unlike Codex, Claude Code, Cursor, or
  Antigravity, the Grok Build Terminal UI also loads `~/.claude.json`,
  `~/.cursor/mcp.json`, project `.cursor/mcp.json`, and project `.mcp.json`
  below `config.toml` priority. An existing `mosaic-beta` entry configured for
  Claude Code or Cursor may therefore appear in `grok inspect` automatically
  unless disabled via `[compat.claude] mcps = false` or `[compat.cursor] mcps =
  false`, while an entry in `config.toml` takes precedence over imported ones.

### Unknowns remaining before qualification

- Whether `grok mcp add` replaces or rejects an existing `mosaic-beta` entry.
- Whether Grok Build shows MCP tool annotations in Terminal UI or Agents Window
  permission prompts.
- Whether Grok Build handles MCP server-to-client notifications.
- Actual installed app/CLI discovery, `registry_list` call, approval UX,
  auth/lifecycle behavior, and end-to-end review flow (all NOT RUN).

## Configuration references

Checked November 11, 2026. Exact installed product versions remain untested;
mutable vendor documentation must be rechecked before an installed pilot.

| Host | Configuration path and supported route | Evidence |
|---|---|---|
| Codex | `codex mcp add mosaic-beta -- /absolute/path/to/mosaic mcp`; Codex owns TOML serialization. Local CLI 0.167.0 `mcp --help` and `mcp add --help` were read without reading its settings or auth files. | Local CLI help, normalized CLI-registration fixture, SDK stdio fixture. [Official MCP reference](https://developers.openai.com/codex/mcp). |
| Claude Code | User scope in `~/.claude.json`, `mcpServers` entry with `type: stdio`, `command` and `args`; preview also supplies `claude mcp add --transport stdio --scope user mosaic-beta -- /absolute/path/to/mosaic mcp` as argv. | Documented schema, mixed JSON/file fixtures, SDK stdio fixture. [Official MCP reference](https://code.claude.com/docs/en/mcp). |
| Cursor | `~/.cursor/mcp.json`, merge one `mcpServers.mosaic-beta` stdio entry. Project `.cursor/mcp.json` is another vendor-supported scope; stage 12 previews the personal path only. | Documented schema, mixed JSON/file fixtures, SDK stdio fixture. [Official MCP reference](https://cursor.com/docs/mcp). |
| Antigravity | `~/.gemini/config/mcp_config.json`, merge a `mcpServers.mosaic-beta` entry with `command` and `args`. Vendor also documents workspace `.agents/mcp_config.json`; use the installed surface's raw-config manager to confirm its actual location. | Documented schema, mixed JSON/file fixtures, SDK stdio fixture. [Official MCP reference](https://antigravity.google/docs/mcp?app=antigravity). |
| Grok Build | `grok mcp add mosaic-beta -- /absolute/path/to/mosaic mcp` after `grok mcp list --json`. Default user file is `~/.grok/config.toml`; Mosaic does not edit it and does not run `grok`. The Agents Window uses `~/.cursor/mcp.json` with `type: "stdio"`, `command`, and `args`. Signed-in journey not qualified. | Vendor docs read December 6, 2026, plus the registration-preview fixture. Installed CLI and app NOT RUN. [Terminal UI MCP servers](https://docs.grok.com/build/features/mcp-servers). |

Only stdio is advertised by Mosaic's host registry in this stage. Vendor support
for HTTP, SSE, WebSocket, hooks or notifications does not establish Mosaic
support for those paths. SDK tests identify the simulated client by host name;
they are the same actual MCP protocol client, not four installed coding apps.

## Review and lifecycle

The active main conversation discovers tools, calls `review_inbox` with bounded
paging, inspects exact checked evidence, reserves the complete binding and
submits a strict structured verdict through `review_submit`. Review acceptance
and protected integration are separate operations. Mode policy remains the
coordinator's authority. Historical protocol actor `codex` is the host actor
alias and `deepseek` is the API worker alias; the aliases do not identify a
model or provider. Other-host reported model aliases carry `reported`
provenance. Unknown host model identity and token usage remain null. A correlated legacy
agent reconnect preserves its saved no-host registration/hash even when the
upgraded service now supplies trusted host inference; explicit conflicting
host/model/task/role claims still reject.

A closed or disconnected app is not guaranteed to wake. Its inbox and ticket
persist in SQLite, including through process restart; return to the main
conversation to pull pending review. This integration never guarantees an
automatic native subagent or background review. An API reviewer must be
explicitly selected and separately authenticated. There is no paid fallback.
Host-reviewed overnight work can wait for the host to return. Protected check
execution still uses the existing Codex sandbox until stage 15; these connectors
do not establish Codex-free execution.

## Preview and ownership

`mosaic host-preview --host codex|claude-code|cursor|antigravity|grok-build` emits a read-only
JSON preview and manual instructions. It does not inspect or change personal
host settings. `previewRegistration({paths,launcher,existing})` accepts an
explicitly supplied parsed snapshot; previews contain the new owned entry and
hashes rather than unrelated config contents. Commands use argv arrays, with
shell quoting only for display. Existing host credentials stay host-owned.

`applyRegistration(preview, {io})` requires an explicit configuration/receipt
adapter. No default file writer or host CLI executor is installed in this
stage. The caller's adapter supplies `read`, `compareAndSwap`, `readReceipt`,
`writeReceipt` and `removeReceipt`. Codex uses a normalized CLI-registration
snapshot (`registration` plus opaque `unrelated` data), so Mosaic never edits
TOML itself. JSON hosts use the parsed full document. The adapter must implement
`compareAndSwap(value, target, {expectedHash, ...commandMetadata})` as one atomic
comparison and replacement: return `true` only when the current canonical JSON
SHA-256 equals `expectedHash` and the replacement succeeds; return `false` on a
conflict without writing. An atomic file rename or a reread followed by a write
is insufficient. An adapter unable to guarantee this must use the manual path.
Tests use injected memory CAS and a single-process-owned temporary-file fixture;
there is no claim of a safe writer against noncooperating actual app processes.

A preview binds the prior config hash, intended entry, exact command argv,
target and receipt path. Apply records pending ownership before writing and
marks complete only after reading back the intended entry. An interrupted apply
may resume the same preview; a changed config or changed owned entry blocks it.
Apply and uninstall use conditional updates, so an intervening config edit
rejects and preserves both that edit and the recoverable ownership receipt.
Uninstall removes only the matching owned entry and preserves unrelated/later
settings. A foreign entry with the same name is never overwritten. Full
interactive host selection, actual managed registration and migration are
stage 16 work; the existing interactive Codex setup remains a compatibility
path and is not an implicit selection of another app.

Private schema-1 settings may explicitly add `host: {id, options: {}}` for the
trusted service host context. Options are strictly enumerated (none in this
stage). The existing Codex setup now saves that explicit host selection; older schema-1
Codex settings remain readable and their trusted codexPath supplies the Codex
default for fresh service preparation. Persisted goals retain their own policy
bytes. A non-Codex host can
load settings without pretending to possess Codex host authentication; the
separate sandbox dependency still applies to coding checks.

## Fixture scope

`test/mosaic-pb12-hosts.test.mjs` covers four registration paths, malformed
configuration, unrelated config preservation, spaces in paths, stale/tampered
previews, foreign/changed entries, interruption/retry, selective uninstall,
neutral host metadata, and fresh stdio clients through disconnect/restart.
The same file covers the Grok Build preview: stdio entry, argv, the
check-first instruction, unknown-host refusal, and no write to disk or launch
of `grok`. That fixture does not certify an installed Grok Build app.
The stdio server fixture scripts one saved consultation in a disposable database;
no provider is contacted. It exercises the same Dispatcher and ReviewService as
normal MCP calls. Real protected coding/check/integration behavior is verified
by the stage's separate integration tests. Personal settings, actual app
lifecycle and clean-machine installation remain release gates.
