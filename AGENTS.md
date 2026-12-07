# Mosaic project guidance

Mosaic is a local coordinator that takes a request from a project chat to one reviewed Git commit. The product goal is reliable delivery: an approved plan and exact scope, an isolated checkout, protected checks, independent review, and a delivery that survives interruption and restart. Saving frontier-model usage is not the main goal. Measure cost honestly per task, and do not claim a general saving.

Before project questions or changes, read `docs/PRODUCT_CONTEXT.md`, then `PROJECT_MEMORY.md` when present. The memory file is ignored by Git and holds the owner's machine-specific handoff; tracked docs are the public handoff. `docs/MVP.md` and `docs/OVERNIGHT.md` are historical. Keep confirmed facts, proposals and unknowns distinct. Date anything that can change, such as release version, repository revision or host behavior.

## Roles

- **Coordinator:** owns approvals, plan versions, scopes, attempts, spending, deadlines, check receipts, review bindings, execution ownership, Git integration and replay.
- **Coding app (Codex, Claude Code and others):** the user's control surface. In Codex-only and collaborative modes it may implement inside a separately owned candidate. The shipped release path is Codex-only through a signed-in Codex app.
- **Independent reviewer:** judges checked evidence against the approved scope. Keep the two-review maximum per bounded assignment.
- **API worker (optional):** an already-running model API can implement in collaborative, API-worker-only or overnight modes. Mosaic does not install or tune model servers.

Model text is a proposal or result. It never authorizes a command, file edit, mode change, spending or exposing files to a cloud provider.

## Working rules

- Keep retries scoped to the approved task. Preserve the user's original checkout and its staged, unstaged and untracked edits. A reviewed delivery creates exactly one commit and stays idempotent.
- Use deterministic checks before any metered model call.
- Use Node 24.22.x. Install with `npm ci --ignore-scripts --no-audit --no-fund`; run `npm test` (portable) and, on a Mac, `npm run test:darwin`.
- If a user asks you to set Mosaic up, follow `docs/AGENT_INSTALL.md`. Do not run the installer yourself, and never take a key in chat.
- Keep release promotion separate from ordinary source commits. Follow `docs/RELEASE_CHECKLIST.md`.
- `frontier-*` package and protocol names, and the `codex` and `deepseek` actor names, are compatibility identifiers. Do not rename them without a migration.
- Keep credentials, machine-specific addresses, personal paths and raw logs or databases out of tracked files. The repository is public.
- Commits are authored and committed by the owner's configured Git identity. Do not add AI co-author trailers.
