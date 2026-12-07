# User guide

A short, practical guide for a solo developer on a Mac. Every command here comes from the current CLI. Run `mosaic help` and `mosaic help advanced` for the full list.

## Install

On an Apple Silicon Mac running macOS 26 or later, paste this into Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/TanujBuilds/Mosaic/main/install.sh | /bin/sh
```

It verifies the download, brings its own Node runtime and guides you through setup. If it is interrupted, run the same line again.

## First run: `mosaic setup`

`mosaic setup` walks you through choosing your coding app (Codex, Claude Code, Cursor or Antigravity), a worker if you want one, and who reviews. It also collects any API key privately. Run it again any time to change those choices.

Then connect your coding app with `mosaic connect`, which shows what to do for the app you chose. To try a guided first task in a project, run `mosaic first-task [REPO]`.

## See and change settings: `mosaic config`

```sh
mosaic config                  # your settings in plain words
mosaic config --json           # the settings file as JSON (it never holds keys)
mosaic config path             # where the settings file is
mosaic config set KEY VALUE    # change one setting
mosaic config apply FILE       # save a whole settings file you edited
```

`apply` needs an absolute path. Every change is previewed and asks `Save? [y/N]` first. Add `--yes` to skip the question. After you say yes, Mosaic restarts with the new settings.

Keys for `mosaic config set`:

| Key | Value |
| --- | --- |
| `default-worker` | A worker ID. It takes tasks with no chosen route. |
| `planner` | A worker ID. It drafts plans. |
| `review` | `app` for your coding app, or the ID of an API reviewer profile. |
| `max-tasks` | A whole number from 1 to 4. How many tasks run at once overall. |
| `worker-limit` | `WORKER_ID=N`, with N from 1 to 4. How many tasks one worker runs at once. |

Example: `mosaic config set worker-limit kimi=2`.

## Add a worker: `mosaic worker add`

```sh
mosaic worker add TYPE [--model MODEL] [--id ID] [--name NAME] [--url URL] [--no-key] [--key-stdin] [--yes]
```

Types: `kimi`, `glm`, `openrouter`, `openai`, `deepseek`, `ollama`, `lmstudio`, `custom`.

- `--model` is the model name your service uses. Hosted types suggest one when you leave it out, and `--model` always overrides it. Suggestions (checked against each provider's docs on 2026-12-03, so they can age): `kimi` kimi-k3.1-pro, `openai` gpt-6.2-sol, `deepseek` deepseek-flash, `openrouter` moonshotai/kimi-k3.1-pro. `glm`, `ollama`, `lmstudio` and `custom` have none, so they need `--model`.
- A suggested type also sets how many tasks the worker runs at once (2 hosted, 1 local) and its token limits. The preview says when a suggested model is used.
- Hosted types ask for an API key, hidden as you type. The key goes into the macOS Keychain, not the settings file.
- Without a terminal, for example when your coding chat runs the command for you, Mosaic opens its own Mac pop-up for the key instead. The pop-up shows the change, and choosing Save key saves it, so `--yes` is not needed. The chat only sees whether the key was saved, cancelled or timed out (after 5 minutes). Isolated `--home` installs never open the pop-up.
- `--key-stdin` reads the key from standard input instead. Add `--yes` with it, because stdin can't also answer the prompt.
- `ollama` and `lmstudio` point at the usual address on this Mac and need no key.
- `custom` needs `--url` with any OpenAI-compatible API base URL.
- `--no-key` skips the key for an API that needs none.
- `--id` and `--name` set the worker's ID and display name. The ID defaults to the type.
- `--url` overrides the preset address.

Examples: `mosaic worker add kimi`, or `mosaic worker add kimi --model MODEL_NAME`.

A hosted worker receives your approved task context, so that context leaves your Mac. Mosaic says so in the preview.

After adding, check it answers with `mosaic doctor --providers`.

Other worker commands:

```sh
mosaic worker list             # your workers; the default is marked
mosaic worker remove ID [--yes]
```

Removing a worker moves the default and planner to the next worker. Its saved key stays in the private key store until setup replaces it.

## Run a task

1. Open your Git project in the connected coding app.
2. Say "Use Mosaic to fix the failing test."
3. Review the proposed scope, checks and limits. Approve in the same chat.
4. Protected checks run, then review. Mosaic asks you before the reviewed change lands.

If a worker gets stuck, your coding app tells you it is taking over, finishes the saved work under the same approved plan, and sends it through the normal review. The plan you approve says how many takeovers it allows (new drafts propose 1). When they are used up, the coding app tells you instead and can prepare a revised plan for you to approve. `mosaic scorecard` shows takeovers against that number.

When a request has separate parts, your coding app may propose a split in the draft: each piece, who takes it (one of your approved workers or the app itself) and which files it may change. Pieces never share files. `mosaic act` lists the split before you approve, and approving creates every piece's task at once. Each piece is reviewed on its own. The plan budgets one review per piece, and one more for the combined change when an independent reviewer is approved. When you finish the goal, Mosaic combines the accepted pieces into one commit, checks that tree, and reviews the combined diff. The branch moves only after that review accepts. If the review asks for changes, the branch stays put so a piece can be repaired and the pieces combined again. A goal with one piece, or a mode with no independent reviewer, finishes as before. If another goal's work landed on the same branch in between, Mosaic stops and asks you to combine the pieces by hand.

If you have uncommitted work and want Mosaic to start from your last commit, run `git worktree add --detach ../mosaic-clean HEAD` and open that folder in the app.

Projects that use Git LFS work, with LFS files read-only. Mosaic never runs git-lfs: workers and checks see the small pointer files Git stores, and a change that edits or deletes an LFS file does not land. Change LFS files yourself. Other Git clean or smudge filters are still refused.

## Find your commit

After review, say "Land the reviewed change and tell me the Git branch and commit." Then run `git show <commit>` in your project. If you reopen the app later, ask "Where is my commit?" An expired task keeps its original deadline.

## See how jobs went: `mosaic scorecard`

`mosaic scorecard` (or `mosaic scorecard GOAL_ID` for one goal) lists each coding job with wall-clock time, whether the first try passed checks and review, how many fix rounds it needed, worker tokens the provider reported, and reviewer/host tokens when an API reviewer reported usage. In your coding app you can just ask "How did that Mosaic job go?".

Your coding app does not tell Mosaic how many of its own tokens it used, so the scorecard counts how often the app implemented or reviewed instead. Host review tokens stay blank for that reason. It does not estimate a saving.

## Check and control

```sh
mosaic doctor                  # check that everything works
mosaic doctor --providers      # also ask each worker for its model list (no inference)
mosaic off                     # stop starting new work; running work and saved results stay
mosaic on                      # allow new work again with the same settings
mosaic --version               # the installed version
```

If your chat can't start a task, ask it "Which Mosaic version is this chat connected to?" and compare with `mosaic --version`. `mosaic repair` can diagnose a connection.

## Uninstall

```sh
mosaic uninstall
```

This removes the launcher and app bindings and keeps your work.

## Next

[Architecture](ARCHITECTURE.md) · [Roadmap](ROADMAP.md) · [Terminal Beta](TERMINAL_BETA.md) · [Installation and recovery](PORTABLE_BETA_INSTALL.md)
