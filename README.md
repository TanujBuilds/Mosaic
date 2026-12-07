# Mosaic

Mosaic lets your coding app hand work to cheaper models and still get one clean, reviewed Git commit.

It is a free, open source (MIT) tool for solo developers on a Mac. It works with coding apps like Claude Code and Codex. If you keep hitting your usage limits, this is for you.

## Agents start here

If someone pasted this repository into a coding chat and said "set this up," start at [agent install](docs/AGENT_INSTALL.md). That page is for Claude Code, Codex, Cursor and Grok Build. Show every change to the app's MCP settings and wait for a plain yes before it is made. Never ask for an API key in chat, never edit the app's config files, and never run the installer as root. The user runs the installer in Terminal, because it needs a real terminal. To run every step yourself, use [Install on an Apple Silicon Mac](#install-on-an-apple-silicon-mac) below.

## The idea

Frontier models are the best, but their usage runs out fast. A lot of coding work could be done by cheaper models. Doing that by hand is a pain, and you can't just trust what they write.

Mosaic's plan:

- Your frontier model (for example Opus in Claude Code) is the **manager**.
- Cheaper **workers** (a local model, Kimi, GLM, OpenRouter and so on) do the pieces.
- Mosaic adds the safety around them:
  - **Their own copy of the code.** Workers never touch your checkout.
  - **Protected checks.** Workers can't edit the tests that judge them.
  - **Review.** Someone independent looks at the checked change.
  - **One clean commit.** It survives restarts and crashes.
  - **A usage meter.** A per-job scorecard exists; a measured saving does not yet.

You stay in control. You approve the plan and the limits once, and you choose per task whether to use Mosaic at all.

## What works today, and what doesn't

Works today:

- Reviewed delivery: approved scope, isolated copy, protected checks, review, one commit. Release trials ran with a signed-in Codex app. Claude Code passed the same journey on beta.297.
- One API worker, any OpenAI-compatible service, local or hosted.
- API keys kept in the macOS Keychain.
- Mosaic asks you before a reviewed change lands.
- `mosaic config` and `mosaic worker add` for easy setup. See the [user guide](docs/USER_GUIDE.md).
- A job scorecard (`mosaic scorecard`, or ask in chat): time, first-try checks and review, fix rounds and recorded worker usage per job.

Planned (see the [roadmap](docs/ROADMAP.md)):

- Team mode: the manager splits a job, and two or three workers run in parallel.
- A savings meter that compares a job's usage against doing it in the plain coding app. That needs measured comparisons first.
- Cursor, Grok Build and Antigravity tested end to end. Cursor, Grok Build and Antigravity can register Mosaic's connection, but their signed-in journeys are not qualified yet.

Honest note on cost: matched benchmarks against plain Codex have not shown a general saving in cost or speed. Independent review also uses model calls. Mosaic's value today is safe, recoverable delivery. Don't expect a cheaper bill yet.

## Install on an Apple Silicon Mac

<!-- mosaic-desktop-release -->

You need macOS 26 or later. Paste this into Terminal from any folder. It installs the [Mosaic Beta .297 release](https://github.com/TanujBuilds/Mosaic/releases/tag/v0.1.0-beta.297) for your Mac account and guides you to your first task.

```sh
curl -fsSL https://raw.githubusercontent.com/TanujBuilds/Mosaic/main/install.sh | /bin/sh
```

[Read the installer](install.sh) · [Release downloads](https://github.com/TanujBuilds/Mosaic/releases/tag/v0.1.0-beta.297)

To recover from an interruption, run the same line again.

## Use it

1. **Connect.** The guide asks which coding app you use and, if you want a worker, which model service. API keys are collected privately.
2. **Ask in your project chat.** Open your Git project in the coding app and say "Use Mosaic to fix the failing test." Review the plan, checks and limits, then approve in the same chat.
3. **Find your commit.** Say "Land the reviewed change and tell me the Git branch and commit." Then run `git show <commit>` in your project.

The full walkthrough, with every command, is in the [user guide](docs/USER_GUIDE.md).

## Privacy

Approved task context goes to your worker. A hosted or remote worker receives it off your Mac. Review inside a coding app can also use that app's cloud. Mosaic never trusts model text to approve a command, edit, spend or mode change. Keep keys, logs and private settings out of public issues and commits.

## Try the source

Use Git and Node.js **24.22.x** (`node --version`). The portable tests take several minutes and make no model calls.

```sh
git clone https://github.com/TanujBuilds/Mosaic.git
cd Mosaic
npm ci --ignore-scripts --no-audit --no-fund
npm test
```

On a Mac, `npm run test:darwin` adds the sandbox, installer and packaging tests.

## Learn more and contribute

- [User guide](docs/USER_GUIDE.md) · [Architecture](docs/ARCHITECTURE.md) · [Roadmap](docs/ROADMAP.md) · [Product context](docs/PRODUCT_CONTEXT.md)
- [Contributing](CONTRIBUTING.md) · [Development setup](docs/DEVELOPMENT.md) · [Testing](docs/TESTING.md) · [Changelog](CHANGELOG.md)
- [Security policy](SECURITY.md). Read it before sharing vulnerability details.
- Report bugs through [GitHub issues](https://github.com/TanujBuilds/Mosaic/issues) with the version, platform and a small redacted reproduction.

Mosaic is licensed under [MIT](LICENSE). Internal `frontier-*` package and protocol names are kept for compatibility.
