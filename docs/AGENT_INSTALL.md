# Set up Mosaic with a coding agent

Written December 6, 2026, for Mosaic Beta .297. This page is for a coding agent (Claude Code, Codex). A user pasted the Mosaic repository link into your chat and said "set this up." Follow the steps in order.

The facts below come from reading `install.sh`, `distribution/onboarding/` and `src/beta/` on that date. None of it was run for this page. Anything not read is listed under [What is unknown](#what-is-unknown).

## Rules for you, the agent

- **Do not type, ask for or read an API key or token.** If a step needs one, say who enters it and where. The user enters it in their own Terminal, not in this chat.
- **STOP means stop.** At each STOP, show the user the exact command or change, then wait for a plain yes. A yes to one STOP does not cover the next one.
- **Show before you change.** Show any change to the coding app's MCP settings before you make it.
- **Money and cloud need a yes.** Anything that spends money, adds a paid provider or sends code or keys to a cloud service needs its own yes.
- **Do not fake a terminal.** Do not use `script`, `expect` or a pseudo-terminal to get past the installer's terminal check.
- **Do not touch Mosaic's own files by hand.** That means anything under `~/Library/Application Support/Mosaic Beta`, and `~/.local/bin/mosaic`. Use the commands below.
- **Do not edit the coding app's config files directly.** Use the app's own command or the user's own hands.
- **Do not start a coding task.** Setup ends at "confirm it works."

Examples below say `claude-code` or `codex` for the app. Use the one the user is running. If you are not sure, ask.

## Step 1. Check the Mac

Mosaic's installer runs only on an Apple Silicon Mac with macOS 26 or newer, as a normal user (`install.sh:280-288`).

```sh
uname -sm
sw_vers -productVersion
id -u
```

**Success:** the first line is `Darwin arm64`, the second starts with `26` or higher, and the third is not `0`.

**On failure:** STOP. Tell the user which check failed and that this release does not install there. Do not try another install route. Windows and Linux are not supported yet (roadmap R47).

## Step 2. See whether Mosaic is already installed

```sh
"$HOME/.local/bin/mosaic" --version
```

**Success:** it prints `Mosaic Beta` and a version, such as `Mosaic Beta 0.1.0-beta.297`. Go to Step 4.

**If the file is missing:** that means it is not installed. Go to Step 3.

**If it fails some other way:** show the user the output. Do not delete anything. Go to Step 3 and let the installer judge the state. It refuses to overwrite files it does not recognize (`install.sh:39`, `install.sh:157-196`).

## Step 3. STOP: the user runs the installer in Terminal

You cannot run the installer. It exits unless it has a real terminal: standard output must be a terminal and it reopens `/dev/tty` for input (`install.sh:289-290`). After it installs, its guided setup asks the user questions and stops without a terminal (`distribution/onboarding/guide.sh:17-19`). The answers are the user's choices, not yours.

Ask the user to open the Terminal app and paste this line. It is the same line as in the [README](../README.md#install-on-an-apple-silicon-mac).

```sh
curl -fsSL https://raw.githubusercontent.com/TanujBuilds/Mosaic/main/install.sh | /bin/sh
```

Tell the user what to expect:

- It downloads the pinned release (about 86 MB) and checks its checksum before it installs anything (`install.sh:17-22`, `install.sh:267-270`).
- Then it guides them through choosing a coding app and, if they want one, a worker. It can add Mosaic to the coding app itself, with its own prompt (`distribution/onboarding/host.mjs:335`).
- API keys are typed into hidden prompts there. Never in this chat.
- It may ask to install Apple's Command Line Tools if Git is missing (`guide.sh:331-354`).
- If it is interrupted, running the same line again resumes it (`install.sh:28`).

Wait until the user says it finished. Then run Step 2 again.

**Success:** `mosaic --version` prints a version.

**On failure:** ask the user to paste the last lines of the installer's output. Do not paste anything back that looks like a key. Common causes: the Mac check in Step 1, no network, or a leftover file from an earlier install. The installer prints its own recovery line.

## Step 4. Check the install

```sh
"$HOME/.local/bin/mosaic" doctor
```

This only reads. It makes no network calls to a worker (`src/beta/cli.mjs:366-396`).

**Success:** the exit code is 0 and no line starts with `CHECK`. The first line is `OK  Package integrity`. Lines that say a host call is `UNVERIFIED` are neutral information (`docs/PORTABLE_BETA_INSTALL.md`, "Verify the selected coding app connection").

**On failure:** a line starts with `CHECK`, or the exit code is 1. Show the user the output and read the line.

- `Settings` or `Setup` lines: setup is not finished. STOP. Ask the user to run `"$HOME/.local/bin/mosaic" setup` in their own Terminal. It asks questions and needs a terminal for key entry.
- `Package integrity` line: STOP. Ask before running `"$HOME/.local/bin/mosaic" recover`, which resumes an interrupted install (`src/beta/cli.mjs:329`). If that does not fix it, ask the user to run the installer line from Step 3 again.
- A `Git` line: ask the user to run `xcode-select --install` in Terminal, finish Apple's dialog, then rerun Step 4.

Run Step 4 again after each fix. Do not go on until it passes.

## Step 5. STOP, then add Mosaic to the coding app

Mosaic registers an MCP server named `mosaic-beta`. The command it runs is `"$HOME/.local/bin/mosaic" mcp` (`src/beta/hosts/claude-code.mjs:8-19`, `src/beta/hosts/codex.mjs:8`).

The installer's guide may already have done this. If the user chose to add it there, skip to Step 7. Otherwise do this step.

### 5a. Preview. This writes nothing.

```sh
"$HOME/.local/bin/mosaic" host-preview --host claude-code
```

Use `--host codex` for Codex. The command prints JSON and changes nothing (`src/beta/cli.mjs:229-235`).

**Success:** JSON with `command`, `argv`, `launcher` and `target`.

**If it says an existing `mosaic-beta` entry is foreign:** STOP. Do not replace it. Tell the user another entry already uses that name. Let them decide in the app (`src/beta/hosts/shared.mjs:121-124`).

### 5b. STOP: show the change and get a yes

Show the user, in plain words:

- the app that will change (for example, "Claude Code, for your user account");
- the exact command, built from the preview: `command` followed by `argv`;
- that it adds one MCP server named `mosaic-beta` that starts `"$HOME/.local/bin/mosaic" mcp`;
- that it changes nothing else.

Ask: "Add Mosaic to your MCP settings with this command?" Wait for a yes. If the answer is no, stop and offer the manual route at the end of this page.

### 5c. Run it, after a yes

**Claude Code.** Run the `argv` from the preview. It is the command `claude mcp add --transport stdio --scope user mosaic-beta -- <launcher> mcp`. Do not run `claude mcp get` or `claude mcp list` first. They may start another server to check it (`distribution/onboarding/host.mjs:331-332`). The add command itself refuses an existing name.

**Success:** the output starts with `Added stdio MCP server mosaic-beta` (`host.mjs:339`).

**On failure:** show the output. Do not remove or replace an existing entry. Ask the user to open `/mcp` in Claude Code and look at `mosaic-beta`.

**Codex.** `codex mcp add` replaces an existing entry of the same name (`host.mjs:204-206`). Check first:

```sh
codex mcp get --json mosaic-beta
```

Only go on if it exits 1 and says `No MCP server named 'mosaic-beta' found.` (`host.mjs:193`). Then run the `argv` from the preview. If the entry exists, STOP and show the user. If `codex` is not on your PATH, ask the user to run the installer line again so its guide can do a guarded write, or to add the server in Codex Settings → MCP Servers.

**Cursor and Antigravity.** These have no command here. Show the user the `entry` from the preview and ask them to add it in the app's MCP settings. Their signed-in journeys are not qualified yet (see the README).

**Grok Build (docs-checked only; not qualified yet).** Preview with `"$HOME/.local/bin/mosaic" host-preview --host grok-build` or `mosaic connect --host grok-build`. See [HOST_COMPATIBILITY.md](HOST_COMPATIBILITY.md#grok-build-xai). The signed-in journey is not qualified yet (see the README). Keep the Step 5b STOP rule: show the exact change and wait for a plain yes before changing any settings. Mosaic never edits `~/.grok/config.toml` or `~/.cursor/mcp.json`, and it never runs `grok`. Use the `command` and `argv` from that preview.

- *Terminal UI (`grok` CLI):* check `grok mcp list --json` first, because overwrite behavior for an existing name is unconfirmed and Grok Build also imports Claude Code and Cursor MCP configs. If `mosaic-beta` already exists, STOP and show the user. Only after a plain yes to the exact command, run `grok mcp add mosaic-beta -- "$HOME/.local/bin/mosaic" mcp` (then refresh in `/mcps` with `r` or open a new session).
- *Agents Window (desktop app):* there is no CLI command here. Show the user the `stdio` JSON entry (`type: "stdio"`, `command`: `"$HOME/.local/bin/mosaic"`, `args`: `["mcp"]`) and ask them to add it in `~/.cursor/mcp.json` (same format as Cursor), restarting Grok Build if it does not appear.

## Step 6. Optional: workers and keys

A worker is a model that does pieces of work in its own copy of the project. Mosaic works without one. Ask the user:

> Do you want to add a worker now? A hosted worker receives your task's code, which leaves your Mac. It may cost money. You can add one later.

If no, skip to Step 7.

**STOP before any worker work.** If yes, ask which service, and say plainly that the worker sees approved task code and may bill the user's account with that provider.

**Keys.** You never handle the key. After the user says yes, run this yourself:

```sh
"$HOME/.local/bin/mosaic" worker add kimi
```

Replace `kimi` with another type the user wants: `openai`, `deepseek`, `openrouter`, `glm`, `ollama`, `lmstudio` or `custom`. `mosaic worker help` lists them. With no terminal attached, Mosaic opens its own Mac pop-up that shows the change and asks the user for the key. Tell the user to type the key there, never in the chat. The command prints only `Key prompt: saved`, `Key prompt: cancelled` or `Key prompt: timed out` and exits non-zero unless saved (`src/beta/config-command.mjs:565-595`, `src/beta/key-prompt.mjs`). If the pop-up cannot open, ask the user to run the same command in their own Terminal, where it asks with a hidden prompt and then asks to confirm (`src/beta/config-command.mjs:375-385`, `src/beta/config-command.mjs:547-551`). Mosaic stores the key outside the repository. Do not use `--key-stdin` for this. It reads the key from standard input, which would route it through you.

You can read the result:

```sh
"$HOME/.local/bin/mosaic" worker list
```

**STOP before the provider check.** `mosaic doctor --providers` sends an authenticated model-list request (`GET`) to each worker's URL. It sends no inference (`docs/PORTABLE_BETA_INSTALL.md`, "Install outside the checkout"). Ask the user first, then run:

```sh
"$HOME/.local/bin/mosaic" doctor --providers
```

**Success:** exit code 0 and no `CHECK` line. **On failure:** show the output. A provider failure here is an endpoint or key problem. Ask the user to fix it in their own Terminal with `mosaic worker`, not in chat.

Do not run `mosaic first-task`. It starts a real task and needs the user at the keyboard (`src/beta/first-task.mjs:115`).

## Step 7. Confirm it works

1. Check the install and settings again:

   ```sh
   "$HOME/.local/bin/mosaic" --version
   "$HOME/.local/bin/mosaic" doctor
   ```

   **Success:** a version, exit code 0 and no `CHECK` line.

2. Tell the user the coding app has to reload to see a new MCP server. In this session the new tools may not appear. Ask them to open a new session of the same app, in the same profile, for their project. For Claude Code they can open `/mcp` and check `mosaic-beta`. For Codex they can use `/mcp` in the CLI or MCP Servers in Settings (`host.mjs:22`, `host.mjs:28`, `host.mjs:361`).

3. In that new session, call the `registry_list` tool from `mosaic-beta` with `{}`. This only checks the connection. It makes no model call and starts no task (`docs/PORTABLE_BETA_INSTALL.md`, "Verify the selected coding app connection").

   **Success:** a bounded list comes back with no error.

   **On failure:** keep the error text. Check `/mcp` shows `mosaic-beta` running, then Step 5. Do not prepare any goal until this call works.

When it works, tell the user Mosaic is ready. The next step is theirs. They can open their Git project and say "Use Mosaic to fix the failing test." Mosaic then shows a plan, checks and limits for approval before it does anything.

## Which steps need a terminal and a human

This answers the open question "Unattended install" in the [north star](NORTH_STAR.md). Short answer: **no, the first install cannot run unattended today.** It needs a real terminal and the user's answers. Once Mosaic is installed, the read-only and preview commands do not need one.

Read on December 6, 2026. Nothing was run, and no real install or app config was touched.

| Step | Needs a terminal or a human? | Evidence |
| --- | --- | --- |
| `install.sh` checks | Needs Apple Silicon, macOS 26+, not root. | `install.sh:280-288` |
| `install.sh` terminal check | **Yes.** Exits unless stdout is a terminal and `/dev/tty` opens as input. | `install.sh:289-290` |
| Download and checksum | No. Runs by itself once past the check. | `install.sh:207-272` |
| Package `install` and PATH block | A terminal is only needed for the "Append the PATH block? [y/N]" question. Without one it prints the line to run instead. The installer from `install.sh` runs it without arguments. | `src/beta/install.mjs:117-128` |
| Guided setup start | **Yes.** Stops with "Open a Terminal window to continue setup." when stdin or stdout is not a terminal. | `distribution/onboarding/guide.sh:17-19` |
| Settings migration question | Human. Asks y/N. | `guide.sh:302-318` |
| `mosaic setup` (app, worker, review choices) | Human. Choices are the user's. Menus need a terminal, with numbered prompts as the fallback for redirected input. Hidden key entry needs a terminal. | `src/beta/setup.mjs:291`, `setup.mjs:314-315`, `docs/TERMINAL_BETA.md:28` |
| Apple Command Line Tools for Git | Human. Asks y/N, then Apple's dialog, waits up to 20 minutes. | `guide.sh:331-354` |
| Coding app sign-in and add-to-app | **Yes.** Needs stdin to be a terminal. Prompts for install, sign-in, then add or inspect. | `distribution/onboarding/host.mjs:384`, `host.mjs:171-183`, `host.mjs:284`, `host.mjs:335` |
| Project path and Git author identity | Human. Free-text questions. | `guide.sh:400-452` |
| `mosaic worker add` key | No terminal needed on a real Mac install: without one, Mosaic asks for the key in its own Mac pop-up. The hidden terminal prompt is used when a terminal is attached. Isolated `--home` installs still refuse without a terminal. `--key-stdin` avoids both prompts but means the key goes through standard input. | `src/beta/config-command.mjs:612-620`, `src/beta/key-prompt.mjs`, `src/beta/setup.mjs:314-315`, `config-command.mjs:621-627` |
| `mosaic --version`, `doctor`, `worker list` | No. These do not prompt. | `src/beta/cli.mjs:181`, `cli.mjs:366-396`, `config-command.mjs:376` |
| `mosaic host-preview`, `mosaic connect --host ID` | No. They print and write nothing. | `src/beta/cli.mjs:229-272` |
| Adding `mosaic-beta` with the app's own command | No terminal needed. Needs the user's yes (Step 5). | `src/beta/hosts/claude-code.mjs:8-19`, `host.mjs:335-345` |

What this means:

- **The agent's part is everything after the install:** checks, preview, a confirmed registration, diagnostics and the final check.
- **The user's part is the installer run and any key entry,** in their own Terminal.
- **Making the first install unattended would need a code change,** such as a non-interactive mode. This page does not propose one. Doing so would touch `install.sh` and the onboarding scripts, which this task does not edit. The owner would need to decide it.

## What is verified, and what is unknown

**Verified by reading source on December 6, 2026:**

- the installer's platform and terminal checks and its resume line;
- which prompts need a terminal, as in the table above;
- the exact commands that register `mosaic-beta` for Claude Code and Codex, and the success text of the Claude Code add;
- that `host-preview`, `connect --host`, `doctor`, `--version` and `worker list` do not prompt and, for the preview, write nothing;
- that `mosaic worker add` asks for the key with a hidden prompt.

**Not verified. Treat as unknown:**

- Whether any coding app's shell tool gives a command a real terminal. If one does, the `install.sh` check would pass, but the guide would still wait on the user's answers. Do not answer those for them.
- Whether `claude mcp add` and `codex mcp add` work when run from inside a session of that same app, and whether the session then sees the new tools without a restart. Step 7 assumes a new session is needed.
- Whether the plain `codex mcp add` is safe against a change made between the Step 5c check and the add. The installer's own guide uses a guarded write for this (`host.mjs:204-206`).
- Whether `mosaic doctor --providers` costs anything at any provider. It sends no inference. Billing for a model-list call depends on the provider.
- Whether the archive's own `./install` runs fully without a terminal. Only its PATH prompt was read to degrade (`src/beta/install.mjs:121-123`).
- Cursor and Antigravity end-to-end. See the README.
- Grok Build end-to-end, including whether `grok mcp add` overwrites or refuses an existing entry. See [HOST_COMPATIBILITY.md](HOST_COMPATIBILITY.md#grok-build-xai).

## Manual install

Prefer to run each step yourself, or the agent route did not work? Use the existing docs:

- [User guide](USER_GUIDE.md): the installer line, `mosaic connect`, and a first task.
- [Terminal beta install](TERMINAL_BETA.md#install): installing from a downloaded archive.
- [Portable beta install and recovery](PORTABLE_BETA_INSTALL.md): `mosaic host-preview`, verifying the app connection, updates and rollback.
- [Coding app compatibility](HOST_COMPATIBILITY.md).
- [README install section](../README.md#install-on-an-apple-silicon-mac): the one-line installer.
