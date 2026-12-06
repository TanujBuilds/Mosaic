#!/usr/bin/env node
// @ts-check
// The Mac release steps from docs/RELEASE_CHECKLIST.md, as commands.
//
//   node scripts/release.mjs build   --version NNN --out DIR   Build the candidate from this clean checkout
//   node scripts/release.mjs pin     --candidate FILE          Point installer, README and tests at it
//   node scripts/release.mjs publish --candidate FILE [--commit SHA]  Draft, upload, verify digest, publish
//   node scripts/release.mjs verify  [--version NNN]           Check the public side anonymously
//
// NNN is the full version: 0.2.0 for a public release, 0.2.0-beta.1 for a
// pre-release before it. Versions must go up. Qualification
// (tests, journeys, signed-in host runs) stays a human gate between build and pin.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {compareVersions, isPrerelease, VERSION, versionLabel} from './lib/release-version.mjs';

const REPO = 'TanujBuilds/Mosaic';
const DOWNLOAD = `https://github.com/${REPO}/releases/download`;
const RAW_MAIN = `https://raw.githubusercontent.com/${REPO}/main`;

const [command, ...rest] = process.argv.slice(2);
const option = name => {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
};
const say = text => console.error(`release: ${text}`);
const fail = text => {
  throw Error(text);
};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const sh = (cmd, argv, opts = {}) =>
  execFileSync(cmd, argv, {encoding: 'utf8', maxBuffer: 64 << 20, ...opts}).trim();
const fullVersion = value => {
  if (VERSION.test(value ?? '')) return value;
  fail('Give --version as X.Y.Z (0.2.0) or X.Y.Z-beta.N (0.2.0-beta.1)');
};
const stem = version => `mosaic-beta-${version}-darwin-arm64`;

// The installer's pin, read from install.sh text.
const PIN = {
  version: /^my \$version = '(\d+\.\d+\.\d+(?:-beta\.\d+)?)';$/m,
  archiveSha: /^my \$archive_sha = '([0-9a-f]{64})';$/m,
  archiveBytes: /^my \$archive_bytes = (\d+);$/m,
  manifestSha: /^my \$manifest_sha = '([0-9a-f]{64})';$/m,
  contentSha: /^my \$content_sha = '([0-9a-f]{64})';$/m,
};
function readPin(text) {
  const pin = {};
  for (const [key, re] of Object.entries(PIN))
    pin[key] = text.match(re)?.[1] ?? fail(`install.sh has no ${key}`);
  pin.archiveBytes = Number(pin.archiveBytes);
  return pin;
}
function readCandidate(file) {
  if (!file || !existsSync(file)) fail('Give --candidate path/to/*.candidate.json from the build step');
  const c = JSON.parse(readFileSync(file, 'utf8'));
  if (c.kind !== 'mosaic-portable-beta-candidate' || c.fixture !== false)
    fail('Not a release candidate manifest');
  if (c.source?.dirty !== false) fail('Candidate was built from a dirty tree');
  const archive = path.join(path.dirname(file), c.archive.file);
  const bytes = readFileSync(archive);
  if (sha(bytes) !== c.archive.sha256) fail('Archive bytes do not match the candidate manifest');
  return {
    file,
    archive,
    pin: {
      version: c.version,
      archiveSha: c.archive.sha256,
      archiveBytes: bytes.length,
      manifestSha: c.inventory.sha256,
      contentSha: c.inventory.contentHash,
    },
    commit: c.source.commit,
  };
}
async function fetchBytes(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {redirect: 'follow', headers: {'cache-control': 'no-cache'}});
      if (response.status === 404) return null;
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt >= 4) throw Error(`${url}: ${error.message}`);
      await sleep(attempt * 5000);
    }
  }
}

// 1. Build from this clean checkout with the current public runtime inputs.
async function build() {
  const version = fullVersion(option('--version'));
  const out = path.resolve(option('--out') ?? fail('Give --out DIR'));
  if (sh('git', ['status', '--porcelain']))
    fail('Commit or remove local changes first; the candidate records the tree');
  const current = readPin(readFileSync('install.sh', 'utf8'));
  if (compareVersions(version, current.version) <= 0)
    fail(`${version} must be newer than the pinned public version ${current.version}`);
  say(
    `building ${version} from ${sh('git', ['rev-parse', 'HEAD'])} with runtime inputs from ${current.version}`,
  );
  const work = mkdtempSync('/private/tmp/mosaic-release-');
  try {
    const name = stem(current.version);
    const bytes =
      (await fetchBytes(`${DOWNLOAD}/v${current.version}/${name}.tar.gz`)) ??
      fail(`The public ${current.version} archive is not downloadable`);
    if (sha(bytes) !== current.archiveSha) fail('Public archive does not match the installer pin');
    writeFileSync(path.join(work, 'public.tar.gz'), bytes);
    const runtime = `${name}/payload/runtime`;
    sh('/usr/bin/tar', [
      '-xpf',
      path.join(work, 'public.tar.gz'),
      '-C',
      work,
      `${runtime}/bin/node`,
      `${runtime}/NODE-LICENSE`,
      `${runtime}/check-artifact`,
    ]);
    const r = path.join(work, runtime);
    execFileSync(
      '/bin/sh',
      [
        '-c',
        'umask 022 && exec "$0" "$@"',
        process.execPath,
        'scripts/package-beta.mjs',
        '--version',
        version,
        '--output',
        out,
        '--offline',
        '--node',
        `${r}/bin/node`,
        '--node-license',
        `${r}/NODE-LICENSE`,
        '--check-artifact',
        `${r}/check-artifact`,
      ],
      {stdio: 'inherit', env: {...process.env, NODE_OPTIONS: ''}},
    );
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
  const candidate = readCandidate(path.join(out, `${stem(version)}.candidate.json`));
  console.log(
    JSON.stringify({candidate: candidate.file, ...candidate.pin, commit: candidate.commit}, null, 2),
  );
  say(
    'next: qualify this exact archive (docs/RELEASE_CHECKLIST.md section 2), then run pin on a release branch',
  );
}

// 3. Change exactly the pinned values from the public release to the candidate.
function pin() {
  const {pin: next} = readCandidate(option('--candidate'));
  const installer = readFileSync('install.sh', 'utf8');
  const old = readPin(installer);
  if (compareVersions(next.version, old.version) <= 0)
    fail(`${next.version} must be newer than the pinned ${old.version}`);
  const swaps = [
    [old.version, next.version],
    [old.archiveSha, next.archiveSha],
    [old.manifestSha, next.manifestSha],
    [old.contentSha, next.contentSha],
    [`my $archive_bytes = ${old.archiveBytes};`, `my $archive_bytes = ${next.archiveBytes};`],
  ];
  const edit = (file, pairs, expect) => {
    let text = readFileSync(file, 'utf8');
    for (const [from, to] of pairs) {
      if (!text.includes(from)) {
        if (expect.includes(from)) fail(`${file} does not contain ${from}`);
        continue;
      }
      text = text.replaceAll(from, to);
    }
    writeFileSync(file, text);
    say(`pinned ${file}`);
  };
  edit(
    'install.sh',
    swaps,
    swaps.map(s => s[0]),
  );
  edit(
    'README.md',
    [
      [old.version, next.version],
      [`Mosaic ${versionLabel(old.version)} release`, `Mosaic ${versionLabel(next.version)} release`],
    ],
    [old.version, `Mosaic ${versionLabel(old.version)} release`],
  );
  edit('.github/scripts/installer-smoke.exp', [[old.version, next.version]], [old.version]);
  edit(
    'test/release-bootstrap.test.mjs',
    [
      [old.version, next.version],
      [old.archiveSha, next.archiveSha],
      [old.manifestSha, next.manifestSha],
      [`= ${old.archiveBytes};`, `= ${next.archiveBytes};`],
    ],
    [old.version, old.archiveSha, old.manifestSha, `= ${old.archiveBytes};`],
  );
  say(
    'next: node --test test/release-bootstrap.test.mjs test/release-guide.test.mjs test/release-host-onboarding.test.mjs',
  );
  say(
    'then commit "Pin the tested Mac release", push, open a pull request and wait for the installer workflow',
  );
}

// 4. Publish the exact archive as a draft first, verify, then make it public.
async function publish() {
  const candidate = readCandidate(option('--candidate'));
  const {version} = candidate.pin;
  const tag = `v${version}`;
  const commit = sh('git', ['rev-parse', option('--commit') ?? 'HEAD']);
  const pinned = readPin(sh('git', ['show', `${commit}:install.sh`]));
  for (const key of Object.keys(PIN))
    if (pinned[key] !== candidate.pin[key])
      fail(`install.sh at ${commit.slice(0, 12)} does not pin this candidate (${key})`);
  const onRemote = sh('git', ['ls-remote', 'origin'])
    .split('\n')
    .some(line => line.startsWith(commit));
  if (!onRemote) fail('Push the pin commit first; the release must target a commit GitHub has');
  const releases = JSON.parse(sh('gh', ['api', `repos/${REPO}/releases?per_page=100`]));
  let release = releases.find(r => r.tag_name === tag);
  if (release && !release.draft) fail(`${tag} is already published`);
  const work = mkdtempSync('/private/tmp/mosaic-publish-');
  try {
    const installer = path.join(work, 'install.sh');
    writeFileSync(installer, execFileSync('git', ['show', `${commit}:install.sh`]));
    const sumFile = path.join(work, `${stem(version)}.tar.gz.sha256`);
    writeFileSync(sumFile, `${candidate.pin.archiveSha}  ${stem(version)}.tar.gz\n`);
    if (!release) {
      say(`creating draft ${isPrerelease(version) ? 'pre-release' : 'release'} ${tag} at ${commit}`);
      sh('gh', [
        'release',
        'create',
        tag,
        '--repo',
        REPO,
        '--draft',
        ...(isPrerelease(version) ? ['--prerelease'] : []),
        '--target',
        commit,
        '--title',
        `Mosaic ${versionLabel(version)}`,
        '--notes',
        option('--notes') ??
          `Mosaic ${version} for Apple Silicon Macs. Install with the command in the README.`,
      ]);
    }
    for (const file of [candidate.archive, sumFile, installer]) {
      for (let attempt = 1; ; attempt++) {
        try {
          say(
            `uploading ${path.basename(file)} (${Math.round(statSync(file).size / 1e6)} MB, attempt ${attempt})`,
          );
          sh('gh', ['release', 'upload', tag, file, '--repo', REPO, '--clobber'], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          break;
        } catch (error) {
          if (attempt >= 5) throw error;
          await sleep(attempt * 10000);
        }
      }
    }
    release = JSON.parse(sh('gh', ['api', `repos/${REPO}/releases?per_page=100`])).find(
      r => r.tag_name === tag,
    );
    const expected = new Map([
      [path.basename(candidate.archive), candidate.pin.archiveSha],
      [path.basename(sumFile), sha(readFileSync(sumFile))],
      ['install.sh', sha(readFileSync(installer))],
    ]);
    for (const [name, digest] of expected) {
      const asset = release.assets.find(a => a.name === name) ?? fail(`Draft is missing ${name}`);
      if (asset.digest !== `sha256:${digest}`)
        fail(`GitHub reports ${name} as ${asset.digest}, expected sha256:${digest}`);
    }
    if (release.target_commitish !== commit)
      fail(`Draft targets ${release.target_commitish}, expected ${commit}`);
    say('draft digests match; publishing');
    sh('gh', [
      'release',
      'edit',
      tag,
      '--repo',
      REPO,
      '--draft=false',
      ...(isPrerelease(version) ? ['--prerelease'] : ['--prerelease=false', '--latest']),
    ]);
  } finally {
    rmSync(work, {recursive: true, force: true});
  }
  say('next: merge the release pull request, then run: node scripts/release.mjs verify');
}

// 5. Anonymous checks of what a new user gets.
async function verify() {
  const installer = (await fetchBytes(`${RAW_MAIN}/install.sh`)) ?? fail('main has no install.sh');
  const pinned = readPin(installer.toString('utf8'));
  const wanted = option('--version') && fullVersion(option('--version'));
  if (wanted && pinned.version !== wanted) fail(`main/install.sh pins ${pinned.version}, not ${wanted}`);
  say(`main/install.sh pins ${pinned.version}`);
  const archive =
    (await fetchBytes(`${DOWNLOAD}/v${pinned.version}/${stem(pinned.version)}.tar.gz`)) ??
    fail('Pinned archive is not publicly downloadable');
  if (sha(archive) !== pinned.archiveSha || archive.length !== pinned.archiveBytes)
    fail('Public archive bytes do not match the installer pin');
  say(`archive downloads and matches (${archive.length} bytes)`);
  const readme = ((await fetchBytes(`${RAW_MAIN}/README.md`)) ?? fail('main has no README')).toString('utf8');
  if (!readme.includes(`releases/tag/v${pinned.version}`))
    fail('README on main does not link the pinned release');
  say('README links the release');
  const runs = JSON.parse(
    sh('gh', [
      'run',
      'list',
      '--repo',
      REPO,
      '--branch',
      'main',
      '--limit',
      '10',
      '--json',
      'workflowName,conclusion,status,headSha',
    ]),
  );
  const head = runs[0]?.headSha;
  for (const run of runs.filter(r => r.headSha === head))
    say(
      `${run.workflowName} on main ${head.slice(0, 12)}: ${run.status === 'completed' ? run.conclusion : run.status}`,
    );
  console.log(
    JSON.stringify({version: pinned.version, archiveSha256: pinned.archiveSha, bytes: archive.length}),
  );
}

const commands = {build, pin, publish, verify};
if (!commands[command]) {
  console.error(
    readFileSync(new URL(import.meta.url), 'utf8')
      .split('\n')
      .slice(1)
      .filter((line, i, all) => all.slice(0, i + 1).every(l => l.startsWith('//')))
      .join('\n')
      .replace(/^\/\/ ?/gm, ''),
  );
  process.exitCode = 2;
} else {
  try {
    await commands[command]();
  } catch (error) {
    console.error(`release: ${error.message}`);
    process.exitCode = 1;
  }
}
