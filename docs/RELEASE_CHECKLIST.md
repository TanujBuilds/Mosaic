# Release checklist: Apple Silicon Mac

This is the process used for beta .296 and .297. The public installer (`install.sh` on `main`) pins one exact archive, so a release is two steps: a pin commit on a release branch, then publication. The earlier November checklist for the personal research installation is in Git history before December 2026.

Replace `VER` with the new version and `PPP` with the current public one.

## Version numbers

From 0.2.0 on, versions are `X.Y.Z` for a public release and `X.Y.Z-beta.N` for a pre-release before it: `0.2.0-beta.1`, `0.2.0-beta.2`, then `0.2.0`, then `0.2.1`. A pre-release is published as a GitHub pre-release; `X.Y.Z` is published as a normal release and marked latest. Versions must go up, and the release script refuses one that does not. Releases up to `0.1.0-beta.297` used the old beta numbering ("Beta .297").

Do not use `-rc.N` or any other suffix. The onboarding guide shipped inside every archive, `install.sh` and the install receipts only accept the two shapes above, and the guide is hash-pinned. `test/release-version.test.mjs` checks this.

[`scripts/release.mjs`](../scripts/release.mjs) runs the mechanical steps; the sections below say what each one does and what stays a human gate.

| Step | Command |
| --- | --- |
| 1. Build | `node scripts/release.mjs build --version VER --out /private/tmp/mosaic-VER` |
| 2. Qualify | Manual: tests, scripted journey, upgrade, signed-in host journeys |
| 3. Pin | `node scripts/release.mjs pin --candidate /private/tmp/mosaic-VER/mosaic-beta-VER-darwin-arm64.candidate.json` |
| 4. Publish | `node scripts/release.mjs publish --candidate …candidate.json` (on the pushed pin commit; needs `gh` signed in) |
| 5. Verify | `node scripts/release.mjs verify --version VER` (after merging) |

## 1. Build the candidate from `main`

1. Start from an up-to-date `main` with no uncommitted changes. The candidate manifest records the commit and fails closed on a dirty tree.
2. Take the runtime inputs from the **current public archive**. These are exactly what the clean-Mac workflow uses to rebuild:
   ```sh
   tar -xpf mosaic-beta-PPP-darwin-arm64.tar.gz \
     mosaic-beta-PPP-darwin-arm64/payload/runtime/bin/node \
     mosaic-beta-PPP-darwin-arm64/payload/runtime/NODE-LICENSE \
     mosaic-beta-PPP-darwin-arm64/payload/runtime/check-artifact
   ```
3. Build with `umask 022`:
   ```sh
   node scripts/package-beta.mjs --version VER --output OUT --offline \
     --node RUNTIME/bin/node --node-license RUNTIME/NODE-LICENSE --check-artifact RUNTIME/check-artifact
   ```
4. Record from `OUT/*.candidate.json`: the archive SHA-256, the archive byte size, `inventory.sha256` (the manifest pin) and `inventory.contentHash` (the content pin).

## 2. Qualify the exact archive

Run every isolated install under `/private/tmp`. The installer refuses a test home inside sensitive folders such as `~/Documents`. Never install over your personal setup. The real install owns the background service name `com.mosaic.beta`. An isolated install gets its own name (`com.mosaic.beta.` plus 8 hex characters from its home path) and, by default, runs no background service at all: start it with `mosaic serve`. To test the background service too, install with `./install --home DIR --service`. That opt-in is saved in the home, and its plist stays inside DIR.

- [ ] `npm test` passes on the release commit, and the **Apple Silicon qualification** workflow (the full `npm run test:darwin` suite) is green on it.
- [ ] Scripted installed journey passes in an isolated home (`./install --home DIR --no-path`): reject a candidate, stop, restart the coordinator, close the old goal as partial, then land a same-file replacement as exactly one reviewed commit. Check that the original checkout and the rejected candidate are unchanged.
- [ ] Upgrade from the current public archive in an isolated home keeps the settings bytes and retains the previous version.
- [ ] Signed-in host journey through Codex on this exact archive. Record the host, the sign-in kind, the model and the delivered branch and commit. A Claude Code journey is a separate qualification; record it separately.

## 3. Pin and verify on a branch

1. On a `release-VER` branch, change exactly these values from `PPP` to `VER`:
   - `install.sh`: `$version`, `$archive_sha`, `$archive_bytes`, `$manifest_sha`, `$content_sha`. Leave the guide pins alone unless `distribution/onboarding/` changed; those files are pinned at a fixed revision and are excluded from formatting.
   - `README.md`: both release links.
   - `.github/scripts/installer-smoke.exp`: the versioned runtime path.
   - `test/release-bootstrap.test.mjs`: version, bytes, archive SHA-256 and manifest SHA-256.
2. Run `node --test test/release-bootstrap.test.mjs test/release-guide.test.mjs test/release-host-onboarding.test.mjs`.
3. Commit as "Pin the tested Mac release", push and open a pull request.
4. The **Apple Silicon installer** workflow rebuilds the archive from source and must print `mosaic-beta-VER-darwin-arm64.tar.gz: OK`, then land a first task. Do not publish if the rebuilt bytes differ.

### Lowering the macOS floor to 15 (R45, owner decision)

`install.sh` on `main` is what the README runs, so its macOS floor applies to the release it pins. Lower it only on the release branch of a release whose check artifact was rebuilt with `scripts/build-native-check-artifact.mjs` after December 2026 (its supervisor targets macOS 15; `otool -l mosaic-check-supervisor | grep minos` prints `15.0`). Archives up to .297 carry a supervisor built for macOS 26.

1. Rebuild the check artifact (see [NATIVE_CHECK_ARTIFACT.md](NATIVE_CHECK_ARTIFACT.md)) and build the candidate with it.
2. In `install.sh`, change the `>= 26` check and its message to 15. In `test/release-bootstrap.test.mjs`, change the floor test's refused versions and message to match.
3. Run the **macOS 15 probe** workflow by hand on the release branch and the scripted installed journey on a macOS 15 Mac or VM.
4. Update the README, `docs/USER_GUIDE.md` and `docs/TESTING.md` wording from macOS 26 to macOS 15.

## 4. Publish, then merge

Publish first. Merging first would point `main`'s installer at an archive that does not exist yet.

1. Create a **draft** release `vVER` (a pre-release when `VER` ends in `-beta.N`) targeting the full pin-commit SHA. Upload the archive, its `.sha256` file and `install.sh` from the pin commit, retrying the large upload if it times out.
2. Check that GitHub reports the archive digest as `sha256:<archive SHA-256>`, then publish the draft.
3. Merge the release pull request.

## 5. Verify the public release

- [ ] An anonymous fetch of `main/install.sh` shows the new version and archive SHA-256.
- [ ] An anonymous download of the release archive matches its SHA-256.
- [ ] `README.md` on `main` names the new release.
- [ ] Both post-merge workflows on `main` pass. The installer workflow now installs from the public download.

Keep the previous version installable: never delete an earlier release or its assets. Saved approvals can refer to an older version's check runtime.
