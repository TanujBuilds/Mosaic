#!/usr/bin/env node
// @ts-check
// Provision every input `npm run test:darwin` needs, from public bytes only:
// the pinned public archive (its check runtime and native manifest), a fresh
// source build as the update archive, the lockfile-pinned headless shell and
// the offline demo-project archive. Writes DIR/env.sh for the test run.
//
//   node scripts/prepare-darwin-tests.mjs --dir /private/tmp/mosaic-darwin [--archive FILE]
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const option = name => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const dir = option('--dir');
if (!dir || !path.isAbsolute(dir))
  throw Error('Usage: prepare-darwin-tests.mjs --dir ABSOLUTE_DIR [--archive FILE]');
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('Darwin arm64 required');
const repo = process.cwd();
if (!existsSync(path.join(repo, 'scripts/test-source.mjs'))) throw Error('Run from the repository root');

const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (cmd, argv, opts = {}) =>
  execFileSync(cmd, argv, {stdio: ['ignore', 'inherit', 'inherit'], ...opts});
const step = text => console.error(`prepare-darwin-tests: ${text}`);
mkdirSync(dir, {recursive: true, mode: 0o700});

// 1. The public archive the installer pins. On a release branch the pin names
// an unpublished archive, so fall back to the one on the default branch.
function pin(text) {
  const version = text.match(/^my \$version = '(\d+\.\d+\.\d+(?:-beta\.\d+)?)';$/m)?.[1];
  const digest = text.match(/^my \$archive_sha = '([0-9a-f]{64})';$/m)?.[1];
  if (!version || !digest) throw Error('Could not read the installer pin');
  return {version, digest};
}
const pins = [pin(readFileSync(path.join(repo, 'install.sh'), 'utf8'))];
try {
  pins.push(pin(execFileSync('git', ['show', 'origin/main:install.sh'], {encoding: 'utf8', stdio: 'pipe'})));
} catch {
  /* No fetched default branch; the local pin must be public. */
}
let archive = option('--archive') && path.resolve(option('--archive'));
let publicPin;
if (archive) {
  publicPin = pins.find(p => p.digest === sha(archive));
  if (!publicPin) throw Error('--archive does not match the installer pin');
} else {
  for (const p of pins) {
    const name = `mosaic-beta-${p.version}-darwin-arm64.tar.gz`;
    const file = path.join(dir, name);
    if (!existsSync(file) || sha(file) !== p.digest) {
      step(`downloading ${name}`);
      try {
        run('curl', [
          '-q',
          '-fsSL',
          '--retry',
          '3',
          '--max-time',
          '600',
          '-o',
          file,
          `https://github.com/TanujBuilds/Mosaic/releases/download/v${p.version}/${name}`,
        ]);
      } catch {
        continue;
      }
    }
    if (sha(file) !== p.digest) throw Error(`${name} does not match the installer pin`);
    archive = file;
    publicPin = p;
    break;
  }
  if (!archive) throw Error('No pinned public archive could be downloaded');
}
step(`public archive ${publicPin.version} verified`);

// 2. Its check runtime: the independently built fork-only Node and manifest.
const bundle = `mosaic-beta-${publicPin.version}-darwin-arm64`;
const extracted = path.join(dir, 'public');
mkdirSync(extracted, {recursive: true});
run('/usr/bin/tar', [
  '-xpf',
  archive,
  '-C',
  extracted,
  `${bundle}/payload/runtime/bin/node`,
  `${bundle}/payload/runtime/NODE-LICENSE`,
  `${bundle}/payload/runtime/check-artifact`,
]);
const runtime = path.join(extracted, bundle, 'payload/runtime');
const checkArtifact = path.join(runtime, 'check-artifact');
const manifest = path.join(checkArtifact, 'artifact-manifest.json');

// 3. The update archive: this checkout built as a newer version. A beta goes to
// the next beta number; a public release X.Y.Z goes to X.Y.(Z+1)-beta.1.
const next = /-beta\.\d+$/.test(publicPin.version)
  ? publicPin.version.replace(/\d+$/, n => String(Number(n) + 1))
  : publicPin.version.replace(/\d+$/, n => `${Number(n) + 1}-beta.1`);
const pack = path.join(dir, 'pack');
// A second, newer build of this checkout. Storage version 2 means a rollback to
// a published release that knows only database version 1 is refused, so the
// installed proof needs two builds that share the database version for its
// compatible update and rollback.
const second = next.replace(/\d+$/, n => String(Number(n) + 1));
const archiveFor = version => path.join(pack, `mosaic-beta-${version}-darwin-arm64.tar.gz`);
const update = archiveFor(next),
  secondUpdate = archiveFor(second);
for (const version of [next, second]) {
  if (existsSync(archiveFor(version))) continue;
  step(`building this checkout as ${version}`);
  run(
    process.execPath,
    [
      'scripts/package-beta.mjs',
      '--version',
      version,
      '--output',
      pack,
      '--offline',
      '--node',
      path.join(runtime, 'bin/node'),
      '--node-license',
      path.join(runtime, 'NODE-LICENSE'),
      '--check-artifact',
      checkArtifact,
    ],
    {env: {...process.env, NODE_OPTIONS: ''}},
  );
}

// 4. The lockfile-pinned headless shell and ffmpeg in the repository cache.
const browsers = path.join(repo, 'node_modules/.cache/ms-playwright');
if (
  !existsSync(path.join(browsers, 'chromium_headless_shell-1248')) ||
  !existsSync(path.join(browsers, 'ffmpeg-1013'))
) {
  step('installing the pinned headless shell');
  run('npx', ['--no-install', 'playwright', 'install', '--only-shell', 'chromium', 'ffmpeg'], {
    env: {...process.env, PLAYWRIGHT_BROWSERS_PATH: browsers},
  });
}

// 5. The offline demo-project archive, built from those exact bytes.
const demo = path.join(dir, 'demo-input.tar.gz');
if (!existsSync(demo)) {
  step('building the offline demo-project archive');
  run(process.execPath, [
    'test/fixtures/mosaic-pb16-installed/build-demo-input.mjs',
    path.join(repo, 'node_modules'),
    browsers,
    demo,
  ]);
}

// 6. Owned neutral parents and evidence folders outside the checkout.
const folder = name => {
  const p = path.join(dir, name);
  mkdirSync(p, {recursive: true, mode: 0o700});
  return p;
};
const env = {
  MOSAIC_NATIVE_TEST_NODE: path.join(checkArtifact, 'node'),
  MOSAIC_NATIVE_TEST_LICENSE: path.join(checkArtifact, 'NODE-LICENSE'),
  MOSAIC_NATIVE_ARTIFACT_MANIFEST: manifest,
  MOSAIC_NATIVE_ARTIFACT_SHA256: sha(manifest),
  MOSAIC_THREE_WORKER_NATIVE_MANIFEST: manifest,
  MOSAIC_THREE_WORKER_NATIVE_SHA256: sha(manifest),
  MOSAIC_INSTALLED_ARCHIVE: archive,
  MOSAIC_INSTALLED_UPDATE_ARCHIVE: update,
  MOSAIC_INSTALLED_SECOND_UPDATE_ARCHIVE: secondUpdate,
  MOSAIC_INSTALLED_DEMO_ARCHIVE: demo,
  MOSAIC_INSTALLED_ROOT_PARENT: folder('installed-roots'),
  MOSAIC_FEASIBILITY_TEST_PARENT: folder('feasibility'),
  MOSAIC_THREE_WORKER_TEST_PARENT: folder('three-worker'),
  MOSAIC_NATIVE_EVIDENCE_DIR: folder('evidence/native'),
  MOSAIC_INSTALLED_EVIDENCE_DIR: folder('evidence/installed'),
};
const quote = value => `'${value.replaceAll("'", `'\\''`)}'`;
const envFile = path.join(dir, 'env.sh');
// Run the suite on the official Node the archive ships: the fork-only check
// runtime is built from that same release, and the tests expect them to match.
writeFileSync(
  envFile,
  `export PATH=${quote(path.join(runtime, 'bin'))}:"$PATH"\n` +
    Object.entries(env)
      .map(([k, v]) => `export ${k}=${quote(v)}\n`)
      .join(''),
);
step(`ready: source ${envFile}, then run npm run test:darwin`);
if (readdirSync(pack).length === 0) throw Error('Package build produced nothing');
