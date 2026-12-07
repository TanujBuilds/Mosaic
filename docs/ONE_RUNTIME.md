# One Node runtime

Investigation date: 6 December 2026. Repository revision inspected: `cc355c4c625ad4e7dc2c06ea7edf7d4a56bc771b`. Public archive measured: `mosaic-beta-0.1.0-beta.297-darwin-arm64.tar.gz`, the archive pinned in `install.sh` on that revision.

This is an investigation. It does not change the installer, the package builder, or the runtime. No Node source was compiled, and nothing was signed or notarized.

Labels:

- **Verified:** read from this repository, or measured on the published .297 archive after its SHA-256 and byte length matched `install.sh` and the GitHub release asset.
- **Estimated:** arithmetic on those measurements whose method is stated here.
- **Unknown:** not established by the repository, the archive, or the Node.js documents read on the date above.

The roadmap's "about 40% smaller" is the question this note answers. The measured estimate for the current public download is about 45%, or 39.3 MB. The recommendation is to keep both runtimes.

## The two runtimes

**Verified.** A current Apple Silicon archive ships two Node 24.22.3 executables. They are the same upstream version and they are not the same binary.

| Role | Where it comes from | Archive path | What runs on it |
| --- | --- | --- | --- |
| Coordinator | Official Darwin arm64 binary from nodejs.org | `payload/runtime/bin/node` | Install, the `mosaic` launcher, launchd, and the coordinator process |
| Protected checks | Node built locally from the official source plus one reviewed patch | `payload/runtime/check-artifact/node` | The check command, inside the seatbelt, with `mosaic-check-supervisor` beside it |

The launcher execs the coordinator binary on `src/beta/cli.mjs` (`src/beta/install.mjs:86-94`). launchd starts that launcher (`src/beta/service.mjs:54-55`). The archive's own bootstrap does the same with `payload/runtime/bin/node` (`scripts/package-beta.mjs:179`).

Protected checks must use the artifact's `node` as their literal argv. The 24.22.3 backend refuses any other executable (`src/project/check-backends/darwin-seatbelt-v2-node-24223.mjs:260-263`). That backend's seatbelt profile is `compileDarwinSeatbeltPolicyV2` (`darwin-seatbelt-v2-node-24223.mjs:246`), which denies `SYS_posix_spawn` and allows the supervisor (`src/project/check-backends/darwin-seatbelt-v2.mjs:87`).

Pins for 24.22.3 live in `src/project/check-backends/native-node-releases.mjs:13-21`:

| Pin | SHA-256 | Meaning |
| --- | --- | --- |
| Official Darwin arm64 tarball | `ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd` | `archiveSha256` |
| Official source tarball | `48ca3aa8a9b02133356922ef4fc80200e00598c80a4ef446f7c39a459222593d` | `sourceSha256` |
| Coordinator `bin/node` | `ba7073582822078d8c90bca3facacc46690bc5366fab4b815aeef9148cd6e854` | `coordinatorSha256` |
| Fork-path check `node` | `59cbb026a9e3f4eda74b7cbdb5d959356fb30d8b8d56dca9f391b92f6d678aa2` | `checkSha256` |

**Verified** on the published .297 archive: the coordinator bytes hash to `coordinatorSha256`, and `payload/runtime/check-artifact/node` hashes to `checkSha256`. The artifact manifest in that archive records Node 24.22.3, the source URL and hash above, and patch `840109e32a582faf92ed07f75987c6eb03c9b5659cf74b2f5231ac1e72594741`.

How each binary is obtained:

- **Verified.** If packaging is not given `--node`, it downloads `https://nodejs.org/dist/v24.22.3/node-v24.22.3-darwin-arm64.tar.gz` and rejects it unless the tarball, the `bin/node` bytes, and the license match the pins (`scripts/package-beta.mjs:120-151`). The release checklist does not use that download. It copies `runtime/bin/node`, `NODE-LICENSE`, and `check-artifact` out of the current public archive (`docs/RELEASE_CHECKLIST.md:26-36`).
- **Verified.** The check Node is not produced by `scripts/build-native-check-artifact.mjs`. That script only compiles `native-supervisor.c` and packages a Node binary the caller already built (`docs/NATIVE_CHECK_ARTIFACT.md:4-8` and `12-30`). The build instructions are: verify the signed Node 24.22.3 source checksum, apply `test/fixtures/mosaic-pb15-v2-composition/fork-only.patch`, then `./configure` and `make -j4`. The patch replaces `#if defined(__APPLE__)` with `#if 0` in `deps/uv/src/unix/process.c` (`fork-only.patch:6-9`), so the Apple `posix_spawn` block is compiled out and libuv uses its existing fork path.

An older pair is still accepted. Previously approved checks can keep a Node 24.22.0 artifact (`docs/NATIVE_CHECK_ARTIFACT.md:3`, `docs/PORTABLE_BETA_INSTALL.md:258`). New packaging requires the coordinator and the check artifact to be the same version, 24.22.3 (`scripts/lib/beta-archive.mjs:101-102`).

## Why there are two

**Verified.** Revision 1 of the Darwin seatbelt cannot contain a detached child. On macOS, `posix_spawn` with `POSIX_SPAWN_SETSID` can start a new session even when the seatbelt denies `setsid` and `setpgid`. A child in that session can outlive the process group Mosaic kills. Direct denial of `posix_spawn` also blocks the child processes Node and the Chromium fixture need. That defect, and the absence of another unprivileged fix, is recorded in `docs/CHECK_BACKENDS.md:23-40` and `132-141`.

Revision 2 therefore does two things at once. The seatbelt denies `posix_spawn` (`darwin-seatbelt-v2.mjs:87`). The check process is a Node whose libuv never takes the Apple `posix_spawn` path, so its children are created with fork instead (`docs/NATIVE_CHECK_ARTIFACT.md:19-24`). The patch is not itself the sandbox. Kernel denial and the supervisor are the containment. The same document says the same-version stock runtime fails the spawn preflight (`docs/NATIVE_CHECK_ARTIFACT.md:30`).

Packaging enforces the split. The check binary's SHA-256 must differ from `coordinatorSha256`, and its license must be the pinned Node license (`scripts/lib/beta-archive.mjs:104-110`). The candidate verifier repeats that inequality (`scripts/release/verify-portable-candidate.mjs:833-834`). The coordinator binary must be the official bytes (`scripts/package-beta.mjs:146-151`, `scripts/release/verify-portable-candidate.mjs:719-722`).

**Verified.** `checkSha256` is recorded and the .297 check binary matches it. Package verification does not compare the check binary with `checkSha256`. A search of the revision above finds that name only in `native-node-releases.mjs`. The check binary is bound by the artifact manifest's own hashes, the source URL, the source SHA-256, and the patch SHA-256 (`verify-portable-candidate.mjs:788-799`).

Upstream's reason for the Apple path is different from Mosaic's. **Verified** in the Node 24.22.3 tree, read 6 December 2026: libuv uses `posix_spawn` on macOS 11 and later because `fork`/`exec` became much slower for a process with many `MAP_JIT` pages, which is what a JavaScript engine has. `posix_spawn` does not show that slowdown. The comment is in [`deps/uv/src/unix/process.c` at v24.22.3](https://github.com/nodejs/node/blob/v24.22.3/deps/uv/src/unix/process.c), in `uv__spawn_and_init_child`. The fork path remains the fallback when `posix_spawn` returns `UV_ENOSYS`.

So the official binary is the coordinator because it is the unmodified upstream executable. The patched binary exists so a check can still create children after the seatbelt has denied `posix_spawn`.

## If the coordinator ran on the self-built runtime

"One runtime" in the roadmap means the coordinator process uses the fork-path binary and the official `bin/node` is no longer shipped. The check artifact can keep its current bytes. The launcher would have to exec that binary instead of `runtime/bin/node`.

That is a product change, not a file that can be deleted from today's archive. Packaging and verification reject a coordinator that is not the official hash, and they reject a check Node that is the official hash.

### Provenance

**Verified, today.**

- The coordinator input is the official tarball. Its SHA-256 is pinned. The provenance note says the Node.js signed checksum file for 24.22.3 was verified against the Node.js release keys (`docs/DISTRIBUTION_PROVENANCE.md:5-14`).
- Node's own instructions, read 6 December 2026, are: verify `SHASUMS256.txt.asc` with the keyring from [nodejs/release-keys](https://github.com/nodejs/release-keys), then check the file with `shasum`. Source: [Verifying binaries](https://github.com/nodejs/node/blob/v24.22.3/README.md#verifying-binaries) in the v24.22.3 README.
- The check input is the official source tarball plus the reviewed patch. The November 16 provenance audit compared the source tree and found one changed file, `deps/uv/src/unix/process.c`. It also says an independent second rebuild, a hermetic toolchain record, and a reproducible upstream binary were not shown (`docs/DISTRIBUTION_PROVENANCE.md:68` and the reproducibility row at line 94). Those limits are unchanged by this investigation: Node was not rebuilt here.
- The .297 check manifest's compiler field is `Apple clang version 21.0.0 (clang-2100.3.34.2); /usr/bin/clang -std=c11 -O2 -Wall -Wextra -Werror`. That string describes the supervisor compile. It is not a Node build attestation (`docs/NATIVE_CHECK_ARTIFACT.md:71-75`).

**Verified, after the move.** The coordinator process image would be the binary whose provenance is the source hash, the patch hash, and a local build. There would be no official `bin/node` hash left to pin. The artifact manifest would still not prove that those source bytes were what produced the executable. Saved check approvals pin the artifact fingerprint, not the coordinator binary (`docs/PORTABLE_BETA_INSTALL.md:253-258`). Leaving the check bytes in place would leave those fingerprints valid. The process that holds credentials and talks to the network would still have changed image.

### Signing and notarization

**Verified** on the .297 binaries with `otool` and `codesign` (display and `codesign --verify --strict` only):

| Binary | Signature | `codesign --verify --strict` | Mach-O `minos` | Mach-O `sdk` |
| --- | --- | --- | --- | --- |
| Coordinator `bin/node` | Developer ID Application: Node.js Foundation (team `HX7739G8FX`), Developer ID Certification Authority, Apple Root CA. Hardened runtime flag. Timestamp displayed as 10 November 2026. | Valid on disk; satisfies its designated requirement | 13.5 | 15.0 |
| Check `node` | Ad-hoc, linker-signed. `TeamIdentifier` not set | Valid on disk in the ad-hoc sense | 13.5 | 27.0 |
| `mosaic-check-supervisor` | Ad-hoc, linker-signed. `TeamIdentifier` not set | Valid on disk in the ad-hoc sense | 26.0 | 27.0 |

An ad-hoc signature satisfying its designated requirement means the signature matches the file. It does not name a publisher. The November 16 audit already reported an upstream Developer ID signature on the 24.22.0 coordinator and ad-hoc signatures on the check binary and supervisor (`docs/DISTRIBUTION_PROVENANCE.md:49` and `66`). The .297 measurement is the same split, on the binaries the installer ships now.

**Verified** from Node's build documentation, read 6 December 2026. [release-overview.md](https://github.com/nodejs/build/blob/main/doc/release-overview.md) says the macOS release images sign `bin/node` with the Node.js Foundation Developer ID, and that notarizing a tarball binary does not change its bytes: Gatekeeper looks the ticket up by code-directory hash. A Node.js organization member, on [nodejs/build issue 4573](https://github.com/nodejs/build/issues/4573) (30 November 2026), said the project's verification reference for v24.22.3 is the signed `SHASUMS256.txt`, and that the Apple identity names in the build images are build configuration, not a published verification policy.

**Unknown.** Whether the .297 coordinator binary has an Apple notarization ticket. This investigation did not ask Apple's ticket service. `codesign -R=notarized` reads a local cache, so it was not used as evidence.

**Verified.** Mosaic's own archive is not a signed or notarized publisher artifact. The provenance findings still say no Mosaic release signing, notarization, or authenticated public installer is established (`docs/DISTRIBUTION_PROVENANCE.md:95-96`). Signing an executable changes its bytes and has to happen before the fingerprints are computed (same table, "Final-byte order"). R41, a signed and notarized Mac app, is parked (`docs/ROADMAP.md` R41).

After the move, the always-running coordinator would be the ad-hoc binary unless Mosaic signed and notarized it. That signing does not exist for this archive. The check binary is already ad-hoc and is already executed, inside the seatbelt. The coordinator is the process launchd starts, and it is the one that is upstream-signed today.

**Unknown.** Whether Gatekeeper would block or slow an ad-hoc coordinator extracted from the downloaded archive. That was not tested.

### Update cadence and security patches

**Verified** from the Node.js release schedule, read 6 December 2026. [schedule.json](https://github.com/nodejs/Release/blob/main/schedule.json) and the [Release README](https://github.com/nodejs/Release/blob/main/README.md) put Node 24 (Krypton) in Maintenance LTS from 20 October 2026 through 30 April 2028. The README says dates can change, and that Maintenance for release lines through Node 26 is critical bug fixes and security updates. New features in that phase are exceptional.

**Verified** from [nodejs.org/dist/index.json](https://nodejs.org/dist/index.json), read 6 December 2026:

| Version | Date | `security` field | OpenSSL in that index entry |
| --- | --- | --- | --- |
| v24.22.0 | 2026-10-14 | false | 3.5.8 |
| v24.22.3 | 2026-11-10 | true | 3.5.9 |
| v24.23.0 | 2026-11-30 | false | 3.5.9 |

Mosaic's current pin is 24.22.3. On the day this was read, 24.23.0 was the newest 24.x in that index and was not marked as a security release. **Unknown** what in 24.23.0 would matter to Mosaic. This note does not treat "not the newest 24.x" as a missed security fix.

**Verified.** A newer Node cannot be dropped in on one side only. The check artifact has to report the same version as the coordinator (`scripts/lib/beta-archive.mjs:101-102`), and a new check artifact is a local rebuild plus the spawn preflight (`docs/NATIVE_CHECK_ARTIFACT.md:26-30`). Old approvals keep the previous artifact path and fingerprint.

Today the coordinator half of that pair is still a checksum swap of an official binary. After the move, both halves wait on the patch applying cleanly, a local rebuild, and a new qualification. The fork patch is the nine-line `#if 0` above. **Unknown** whether a future security release will touch that hunk. If it does, the pin cannot move until the patch is re-reviewed.

The coordinator would also take libuv's fork path for every child it starts, including git, the coding app, and the check supervisor. That path is the one upstream left in place because `posix_spawn` is faster for a JIT-heavy process. **Unknown** how large that slowdown is for Mosaic. It was not measured. **Unknown** whether the coordinator's spawn patterns have been qualified on the fork-path binary. The documented qualification of that binary is the check preflight, which is a different process and a different seatbelt.

### macOS version floor (R45)

**Verified.** The installer on this revision refuses a macOS major version below 26 (`install.sh:280-286`). R45's remaining step is a release whose check artifact was rebuilt with `-mmacosx-version-min=15.0`, and only then lowering that installer check (`docs/RELEASE_CHECKLIST.md:60-67`, `docs/ROADMAP.md` R45). `scripts/build-native-check-artifact.mjs:18-21` now passes that flag. The .297 manifest's compiler string does not include it.

**Verified** with `otool -l` on the .297 binaries: the supervisor's `minos` is 26.0. Both Node binaries' `minos` is 13.5. The official one reports `sdk` 15.0. The check Node reports `sdk` 27.0.

**Verified** in the Node 24.22.3 sources, read 6 December 2026. [BUILDING.md](https://github.com/nodejs/node/blob/v24.22.3/BUILDING.md) says the darwin-arm64 release binaries are produced on macOS 13 with Xcode 16 and `-mmacosx-version-min=13.5`, and that macOS arm64 is Tier 1 for macOS 13.5 and newer. [`common.gypi`](https://github.com/nodejs/node/blob/v24.22.3/common.gypi) sets `MACOSX_DEPLOYMENT_TARGET` to `13.5`. The check-Node instructions do not pass a deployment target (`docs/NATIVE_CHECK_ARTIFACT.md:26-28`). The shipped check binary's `minos` 13.5 matches that gypi default.

Running the coordinator on this self-built Node would not, by these load commands, raise the floor above 13.5, and it would not lower the installer or rebuild the supervisor. R45 stays a supervisor-and-installer change.

**Unknown.** Whether this check binary, linked against SDK 27.0, actually runs on macOS 15. The Mach-O `minos` says 13.5. R45 records that the portable and Mac suites passed on macOS 15.8.2, and that the shipped supervisor was built for macOS 26. This investigation did not re-run those suites and did not load either Node binary on macOS 15.

## Size

**Verified.** The published .297 asset is 86,385,439 bytes. That matches `install.sh:21` (`archive_bytes`) and the GitHub release asset size and digest `sha256:dbf49183b2d1da75ca7defbb10b532031fd4cb758aa20872e187eb7307ba5f62`. The local copy's SHA-256 was `dbf49183b2d1da75ca7defbb10b532031fd4cb758aa20872e187eb7307ba5f62`.

**Verified** from the ustar listing of that archive (regular-file sizes, not gzip sizes):

| Member | Uncompressed bytes |
| --- | ---: |
| `payload/runtime/bin/node` | 122,586,000 |
| `payload/runtime/check-artifact/node` | 126,740,776 |
| `payload/runtime/check-artifact/mosaic-check-supervisor` | 35,832 |
| Every regular file | 270,532,905 across 3,870 files |

The two Node binaries are 249,326,776 of those 270,532,905 bytes, which is 92.2% of the uncompressed file bytes. The November 16 audit's sizes (122,503,472 and 126,650,264) are the Node 24.22.0 pair in `docs/DISTRIBUTION_PROVENANCE.md:46` and `59`. They are not these files.

The archive still contains `payload/runtime/node_modules/`. **Verified** by the member names. .297 was published 1 December 2026. R46, which stopped shipping npm packages, is dated 3 December 2026 in `docs/DISTRIBUTION_PROVENANCE.md:74` and `docs/PORTABLE_BETA_INSTALL.md:35-38`. The next archive built from current source will not contain those packages. This investigation did not build that archive.

**Estimated** compressed contribution. The published file is one gzip stream, so deleting a member does not subtract a stored per-file size. The file bodies were compressed with zlib gzip level 9, which is the level `deterministicArchive` uses (`scripts/lib/beta-archive.mjs:250`), in the order the published tar lists them. Ustar headers and block padding were not fed in. Gzip's 32 KiB window can attribute a few kilobytes to the neighboring member.

| Body | Gzip level 9 bytes |
| --- | ---: |
| Coordinator `bin/node` | 39,314,247 |
| Check `node` | 40,196,615 |
| All other regular files | 4,248,187 |
| Sum of those bodies | 83,759,049 |

The published archive is 2,626,390 bytes larger than that sum. That gap is gzip framing, ustar headers, and padding, not split per file. The coordinator member's own header and padding are 624 bytes uncompressed (a 512-byte header plus 112 bytes of padding for a 122,586,000-byte file). That cannot move the result by a meaningful fraction of 39 MB.

Dropping the official coordinator binary and keeping the check binary removes about 39,314,247 bytes of the 86,385,439-byte download, which is 45.5%. Dropping the check binary instead would remove about 40,196,615 bytes, 46.5%, and is the option the preflight rejects. The roadmap's "about 40%" is the right order of magnitude for this archive. The figure to use is 45.5% and 39.3 MB, and it is an estimate by the method above.

**Unknown.** The exact byte size of the next archive after R46. Omitting `node_modules` removes some of the 4,248,187-byte "other" bucket. It does not change the coordinator binary's own 39,314,247-byte contribution. That contribution would then be a larger share of a smaller download. How much of the 4.2 MB is npm packages was not separated.

Shipping two copies of the patched binary does not save this space. **Verified.** `deterministicArchive` writes every file's full bytes (`scripts/lib/beta-archive.mjs:240-244`). It does not store a hard link.

## Options

| Option | Download | What breaks or stays open | Recommendation |
| --- | --- | --- | --- |
| Keep both runtimes | Stays 86,385,439 bytes for .297. The next archive is smaller by whatever R46 removes, and still carries both Node binaries. | The archive stays dominated by two Node executables. Provenance of the coordinator stays the official binary. | Choose this. |
| One runtime: the self-built fork-path Node for the coordinator and for checks | About 39.3 MB less than .297, about 45.5% of that download. | The coordinator leaves the only upstream-signed executable. Its children take the fork path. Every Node security update waits on the patch and a rebuild. Packaging must stop requiring the official hash and the inequality. Independent rebuild of that binary is still not shown. Gatekeeper behavior of an ad-hoc coordinator is untested. | Do not do this for the size win alone. |
| One runtime: the official binary for both | About 40.2 MB less than .297. | Stock Node fails the spawn preflight. The detached-session hole in `docs/CHECK_BACKENDS.md` comes back unless containment is redesigned. | Not available with the current sandbox. |
| Two copies of the patched binary | No meaningful saving. | The official signature is gone and the archive does not shrink. | Does not meet the goal. |

The size win and the safety win point at different binaries. The bytes to delete for a smaller download, if the sandbox can someday use stock Node, are the self-built ones. The bytes the roadmap would delete are the official ones, because the sandbox cannot use them today.

## Recommendation

Keep both runtimes. Status of R27 stays Later.

The saving is real: about 39.3 MB, about 45% of the download the installer pins today. Taking it means the process that holds credentials, opens network connections, and is started by launchd runs on a locally patched, ad-hoc-signed build. That build's source pin is reviewed. Its binary has not been reproduced by a second build, and it is not the binary Node.js signs. The patch exists so checks can spawn children while `posix_spawn` is denied. The coordinator is outside that denial. Nothing in the measured macOS load commands makes one runtime a step toward the R45 floor.

Revisit the size goal if a later containment design can pass the spawn preflight on the official binary. That would remove the check Node, which is the slightly larger compressed file, and it would leave the coordinator on the signed one. That design is not this packaging change. It is **unknown** whether such a design exists.

## Unknowns

- Whether the shipped coordinator binary has an Apple notarization ticket.
- Whether Gatekeeper would block or delay an ad-hoc coordinator from the downloaded archive.
- The slowdown, if any, of running the coordinator's own child processes on the fork path.
- Whether those coordinator spawns are correct on that binary. Only the check preflight is documented.
- Whether a future Node security release will conflict with `fork-only.patch`.
- Whether the self-built Node, `minos` 13.5 and `sdk` 27.0, runs on macOS 15.
- The exact size of the first archive built without npm packages.
- What in Node 24.23.0, if anything, Mosaic would need. The index did not mark it as a security release.
- A second, independent rebuild of the check Node. Not attempted.
