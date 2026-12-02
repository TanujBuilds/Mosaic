# Mosaic

## What it is

Mosaic is a local tool for solo developers on a Mac. It sits behind your coding app (Claude Code, Codex and similar) and takes a request from your project chat to one reviewed Git commit.

## Who it is for

Developers who keep hitting the usage limits of frontier models. A lot of their work could be done by cheaper models, but doing that by hand is painful and the output is hard to trust.

## The idea

Your frontier model becomes the manager. It hands pieces of a job to cheaper workers (a local model, or a hosted one such as Kimi, GLM or OpenRouter). Mosaic adds the safety:

- each worker gets its own copy of the code
- protected checks that workers cannot edit
- independent review of the checked change
- one clean commit that survives interruption and restart
- a usage meter (planned)

You approve the plan and limits once. You decide per task whether to use Mosaic. Workers are bring-your-own.

## Where it stands

Today: reviewed delivery with Codex and Claude Code, one API worker, keys in the macOS Keychain, a prompt before a change lands, and `mosaic config` / `mosaic worker add` for setup.

Planned: team mode (several workers in parallel, combined into one commit) and a savings meter. See the [roadmap](docs/ROADMAP.md).

Mosaic does not claim to save usage yet. Benchmarks so far have not shown a general saving. The value today is delivery you can trust and recover.

## Constraints

- Mac only for now (Apple Silicon, macOS 26 or later).
- Model text is a proposal. It never approves a command, file edit, spend or mode change. The coordinator owns approvals, limits and recovery.
- Mosaic does not install or tune model servers. It connects to one that is already running.
- Keys, personal paths and raw logs stay out of tracked files.

## Read more

[README](README.md) · [User guide](docs/USER_GUIDE.md) · [Architecture](docs/ARCHITECTURE.md) · [Product context](docs/PRODUCT_CONTEXT.md)
