# North star

Draft, December 6, 2026. The owner set this direction; it replaces the surface-first parts of the roadmap. The engine described in [product context](PRODUCT_CONTEXT.md) stays.

## The one sentence

**Mosaic is an MCP. In your coding chat you say "delegate task #3 to DeepSeek" and keep working, and the result comes back to the same chat as one checked, reviewed commit.**

There is no separate app or terminal to learn. Your coding agent (Claude Code, Codex or another app that speaks MCP) is the only place you work.

## What it feels like

1. **Setup.** Paste the Mosaic repository link into your coding chat and say "set this up." The agent follows Mosaic's agent instructions: it installs Mosaic, adds it to the app's MCP settings after showing you the change, and confirms it works. A manual install stays documented for anyone who wants to run each step themselves: the installer, then one command or config line to add Mosaic to their app.
2. **Workers from chat.** Say "what workers do I have?", "add Kimi" or "use OpenRouter for DeepSeek." When a key is needed, Mosaic opens its own small prompt for it. The key never passes through the chat or the model.
3. **Delegate by name.**
   - "Send this to DeepSeek." Mosaic uses the configured DeepSeek worker.
   - "Use Kimi." If Kimi is not set up but OpenRouter is, Mosaic offers Kimi through OpenRouter. You say yes once.
   - "Split this plan across Kimi, DeepSeek and Astra." Each piece goes to the worker you named.
4. **Keep working.** Mosaic returns right away. Your agent and the workers run at the same time, each in its own copy of the repository, so nobody edits the same files.
5. **See it in the chat.** Your agent can ask for status at any time. When a worker finishes, the result shows in the chat in a few plain lines: what changed, whether the checks passed, the review verdict, and the commit. Then you decide to merge it or not.
6. **Ask Mosaic anything.** Mosaic is a tool your agent can call, so it can answer questions about itself too. "Which models are set up?" "What was the last run Mosaic did?" "Why did task #3 fail?" "What did DeepSeek cost this week?" The agent reads Mosaic's workers, history, checks, reviews and cost records through read-only tools and answers in plain words. Reading never changes anything and needs no approval.

## What stays under the hood

The parts that make delegation safe already exist and do not change:

- each task runs in an isolated Git checkout, and your own checkout and unsaved edits are never touched;
- the checks you approved run before anything is accepted;
- an independent reviewer checks the work, at most twice per assignment;
- one reviewed commit comes back, even after a crash or restart;
- spending, deadlines and cost per task are tracked and reported as measured.

You should not need to know any of this to use Mosaic. It shows only when something needs a decision.

## Rules that stay strict

- **Keys never enter the chat.** They go through Mosaic's own prompt and are stored outside the repository.
- **You approve money and new providers.** Spending, a new paid provider, or sending code to a cloud service each need one explicit yes. Model text is never permission.
- **The agent shows changes to your app settings before it makes them.**
- **Honest cost.** Mosaic reports cost per task as measured. It does not claim a general saving.

## The tools the coding app sees

A small set, in plain words. Everything else stays available to the coordinator but is hidden from the chat by default.

| Tool | What it does |
| --- | --- |
| `workers` | Lists configured workers, and what OpenRouter can reach. |
| `worker_add` | Adds a worker by name; asks for a key through Mosaic's own prompt. |
| `delegate` | A task, optional worker names, optional "split into N". Returns a handle right away. |
| `status` | Short progress for one handle or all of them. |
| `result` | The finished result: changes, checks, review and commit, with a merge choice. |
| `history` | Read-only: past runs, what each worker did, checks, reviews, cost and why something failed. |

These names are a proposal. The per-task scorecard you can already ask about in chat (R26) becomes part of `history`. The existing tools stay for recovery and advanced use until the new set covers them.

## What this means for the roadmap

**First, in this order:**
1. Agent-driven install: agent instructions in the repository, and app registration that shows its changes. Keep the manual install documented next to it.
2. Delegate by name: name to configured worker, then an OpenRouter fallback, with one approval.
3. Background delegation with short status and results in chat.
4. Workers and keys set up from chat, with keys entered through Mosaic's own prompt.
5. Ask Mosaic anything: one read-only `history` tool over workers, runs, checks, reviews and cost.

**Keep:** the engine (isolation, checks, review, one commit, restart safety), splitting across workers (R33/R34), worker presets (R35), storage work (R28/R29).

**Park, not delete:** the Mac app and its views (R37 and R40 Mac parts, R41 signing), terminal views as the main surface (they become repair and power-user tools), and deep per-app qualification (R13–R15) beyond Claude Code and Codex.

## Open questions

- **The shipped path.** Product context says the shipped release path is Codex-only through a signed-in Codex app. This direction makes any MCP-capable coding app the path, starting with Claude Code and Codex. The owner confirms before the docs change.
- **Unattended install.** Whether the current installer can run without someone at the keyboard is not yet checked.
- **Notifications.** An MCP server cannot wake a chat on its own today. Results arrive when the agent asks, or when the app supports server notifications.
