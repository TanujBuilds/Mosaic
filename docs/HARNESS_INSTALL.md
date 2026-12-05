# Installation and rollback

This produces a candidate package. Do not activate the owner's final service
before the combined corrected runtime and release gates in
[HARNESS_VERIFICATION.md](HARNESS_VERIFICATION.md) pass. Disposable fixture SDK
calls, skill validation and a configuration file do not establish actual native
host discovery or live runtime acceptance.

## Prepare one version

Use Node24 from the reviewed checkout and a new destination:

```sh
node src/harness/package.mjs --source-root /ABS/REVIEWED_CHECKOUT --destination /ABS/NEW_VERSION --dependencies --offline
```

Since R46 (December 3, 2026) the runtime needs no npm packages: the MCP server is
in source and the SDK is a development dependency. `--dependencies` copies the
exact lockfile and refuses to build if it declares any runtime package; it runs
no npm install, so `--offline` no longer matters here. A refused build leaves an
inspectable failed candidate without a valid manifest. Select a new directory
after correcting the cause; no build overwrites a previous version. Builds before
R46 ran `npm ci --omit=dev --ignore-scripts --bin-links=false` to install the SDK.

```text
VERSION/
  SKILL.md, agents/, scripts/, references/, roles/, examples/  (primary compatibility)
  skills/
    frontier-harness/       (shared operations/references/launcher/templates)
    frontier-collaborate/   (thin entry + MCP metadata)
    frontier-deepseek-only/ (thin entry + MCP metadata)
    frontier-codex-only/    (thin entry + MCP metadata)
  runtime/                 (one standalone source; no npm packages since R46)
  package-manifest.json
```

Expose the complete `VERSION/skills/` root to the host's supported skill discovery
mechanism. Keep siblings together: focused entries link to
`../frontier-harness/references/`. The top-level primary entry and launcher preserve
the old layout and resolve the same runtime; they do not start another scheduler.
Each entry declares MCP dependency value `frontier-harness`, transport `stdio`,
without a URL or explicit-only policy. Discovery/invocation remains normally
available. Do not copy a runtime into each focused skill.

`package-manifest.json` records source commit/dirty state, layout, four skill
names and SHA256/size of reviewed skill data, source and installed dependency
files. `contentHash` hashes that inventory. `verifyPackage()` rejects changed
files, unlisted files/directories, duplicate/traversing paths and every symlink. For packages built
before R46, which ship the MCP SDK, it also checks the installed SDK against the lock. Checksums detect modification against the saved manifest;
they are not a signature authenticating an untrusted replacement manifest.
Keep a trusted source/package hash receipt outside the package. Role/skill/runtime
tampering and dependency absence are tested.

Reviewed portable sources include the four entry skills, shared references,
three opt-in native role templates and placeholder examples. The deep-research
skill and its Python worker were removed on December 3, 2026 and are no longer
packaged. Adjacent private settings, credentials, connection files, databases,
saved project sources and personal skills are excluded. Existing personal
`deepseek-delegate` is not silently vendored or overwritten. The legacy
compatibility reference preserves historical backend routing; old approvals/IDs
must never become fresh harness tasks.

## Rollback or uninstall

Unload the user service first and verify quiescence. Retain ambiguous request
ownership and spent counters. Restore the prior skill/runtime binding and
matching plist; use the same private state only when schemas are compatible.
Unknown database versions fail closed. Never restore an old database/delete a
lease to manufacture fresh budgets. Record package hash, paths, PID/owner,
preserved deadlines/counters and receipt hashes locally, without credentials.

Uninstalling the service retains private settings, packages, evidence, artifacts
and worktrees for explicit recovery.
