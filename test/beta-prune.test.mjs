import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {deflateRawSync} from 'node:zlib';
import {mkdtemp, mkdir, writeFile, readdir, rm} from 'node:fs/promises';
import {locations, privateDirectories} from '../src/beta/files.mjs';
import {compareVersions, formatPrunePlan, planVersionPrune, runPrune} from '../src/beta/prune.mjs';
import {Store, blobMinBytes} from '../src/harness/store.mjs';

async function fixture(t, versions, current) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic prune '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  for (const version of versions) {
    await mkdir(path.join(paths.versions, version, 'runtime'), {recursive: true});
    await writeFile(path.join(paths.versions, version, 'runtime', 'file'), 'x'.repeat(1024));
  }
  if (current) await writeFile(paths.installation, JSON.stringify({version: current}), {mode: 0o600});
  return paths;
}
const out = () => {
  let text = '';
  return {write: v => (text += v), text: () => text};
};
const names = async paths => (await readdir(paths.versions)).sort(compareVersions);

test('versions sort numerically, with a release after its betas', () => {
  const sorted = ['0.2.0', '0.1.0-beta.10', '0.2.0-beta.1', '0.1.0-beta.9'].sort(compareVersions);
  assert.deepEqual(sorted, ['0.1.0-beta.9', '0.1.0-beta.10', '0.2.0-beta.1', '0.2.0']);
});

test('keeps the current version and the newest other one, removes the rest', async t => {
  const paths = await fixture(t, ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3', '0.2.0'], '0.2.0');
  const plan = await planVersionPrune(paths);
  assert.deepEqual(plan.keep, [
    {version: '0.1.0-beta.3', reason: 'kept for mosaic rollback'},
    {version: '0.2.0', reason: 'in use'},
  ]);
  assert.deepEqual(
    plan.remove.map(row => row.version),
    ['0.1.0-beta.1', '0.1.0-beta.2'],
  );
  assert.ok(plan.bytes >= 2048);
  assert.match(formatPrunePlan(plan), /remove {2}0\.1\.0-beta\.1[\s\S]*frees/);
});

test('a version named by saved settings or the coordinator database stays', async t => {
  const paths = await fixture(
    t,
    ['0.1.0-beta.1', '0.1.0-beta.10', '0.1.0-beta.2', '0.1.0-beta.3', '0.1.0-beta.4'],
    '0.1.0-beta.10',
  );
  // Settings pin beta.1's check runtime; a saved goal pins beta.2's.
  await writeFile(
    paths.config,
    JSON.stringify({
      nativeCheckRuntime: {
        artifactManifestPath: path.join(paths.versions, '0.1.0-beta.1', 'runtime', 'm.json'),
      },
    }),
    {mode: 0o600},
  );
  await mkdir(paths.state, {recursive: true});
  const db = new DatabaseSync(path.join(paths.state, 'harness.sqlite3'));
  db.exec('CREATE TABLE records(kind TEXT, id TEXT, data TEXT)');
  db.prepare('INSERT INTO records VALUES(?,?,?)').run(
    'goal',
    'g',
    JSON.stringify({
      manifest: {executionPolicy: {path: path.join(paths.versions, '0.1.0-beta.2', 'runtime')}},
    }),
  );
  db.close();
  const plan = await planVersionPrune(paths);
  const kept = Object.fromEntries(plan.keep.map(row => [row.version, row.reason]));
  assert.equal(kept['0.1.0-beta.1'], 'named by saved settings or work');
  assert.equal(kept['0.1.0-beta.2'], 'named by saved settings or work');
  assert.equal(kept['0.1.0-beta.4'], 'kept for mosaic rollback');
  assert.equal(kept['0.1.0-beta.10'], 'in use');
  // beta.1 being named does not protect beta.10's prefix twin or beta.3.
  assert.deepEqual(
    plan.remove.map(row => row.version),
    ['0.1.0-beta.3'],
  );
});

test('a version named only inside a saved result stored as a blob stays', async t => {
  const paths = await fixture(t, ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3'], '0.1.0-beta.3');
  const runtime = path.join(paths.versions, '0.1.0-beta.1', 'runtime', 'check-artifact', 'node');
  const store = new Store(paths.state);
  try {
    // A large operation result: storage version 2 keeps it compressed in `blobs`.
    store.put('operation', {
      id: 'op-1',
      status: 'completed',
      result: {nativeRuntime: runtime, log: 'x'.repeat(blobMinBytes)},
    });
    assert.equal(store.db.prepare("SELECT instr(data, 'beta.1') AS n FROM records").get().n, 0);
  } finally {
    store.close();
  }
  const plan = await planVersionPrune(paths);
  assert.deepEqual(plan.keep, [
    {version: '0.1.0-beta.1', reason: 'named by saved settings or work'},
    {version: '0.1.0-beta.2', reason: 'kept for mosaic rollback'},
    {version: '0.1.0-beta.3', reason: 'in use'},
  ]);
  assert.deepEqual(plan.remove, []);
  const db = new DatabaseSync(path.join(paths.state, 'harness.sqlite3'));
  db.exec("UPDATE blobs SET data=x'00ff'");
  db.close();
  await assert.rejects(planVersionPrune(paths), /saved result .* is damaged\. Nothing was removed/);
  assert.deepEqual(await names(paths), ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3']);
});

test('a saved result whose bytes still inflate but fail their checks blocks pruning', async t => {
  const paths = await fixture(t, ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3'], '0.1.0-beta.3');
  const runtime = path.join(paths.versions, '0.1.0-beta.1', 'runtime', 'node');
  const store = new Store(paths.state);
  try {
    store.put('operation', {
      id: 'op-1',
      status: 'completed',
      result: {nativeRuntime: runtime, log: 'x'.repeat(blobMinBytes)},
    });
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path.join(paths.state, 'harness.sqlite3'));
  const {hash, size} = db.prepare('SELECT hash,size FROM blobs').get();
  // Same length, valid deflate, different text: without the sha256 check the
  // version path would silently disappear and beta.1 would be removed.
  const swap = Buffer.alloc(size, 'y');
  db.prepare('UPDATE blobs SET data=? WHERE hash=?').run(deflateRawSync(swap), hash);
  db.close();
  await assert.rejects(planVersionPrune(paths), /saved result .* is damaged\. Nothing was removed/);
  await assert.rejects(runPrune(paths, ['--yes'], {output: out()}), /damaged/);
  assert.deepEqual(await names(paths), ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3']);
});

test('runPrune asks first and removes only after yes', async t => {
  const paths = await fixture(t, ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3'], '0.1.0-beta.3');
  const declined = out();
  assert.equal(await runPrune(paths, [], {output: declined, ask: async () => 'n'}), false);
  assert.match(declined.text(), /Nothing removed/);
  assert.deepEqual(await names(paths), ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3']);
  const accepted = out();
  assert.equal(await runPrune(paths, [], {output: accepted, ask: async () => 'y'}), true);
  assert.deepEqual(await names(paths), ['0.1.0-beta.2', '0.1.0-beta.3']);
  const again = out();
  assert.equal(await runPrune(paths, ['--yes'], {output: again}), true);
  assert.match(again.text(), /Nothing to remove/);
});

test('a pending install or setup, or a missing receipt, blocks pruning', async t => {
  const paths = await fixture(t, ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3'], null);
  await assert.rejects(planVersionPrune(paths), /mosaic recover/);
  await writeFile(paths.installation, JSON.stringify({version: '0.1.0-beta.3'}), {mode: 0o600});
  await writeFile(path.join(paths.configDir, 'install-transaction.json'), '{}', {mode: 0o600});
  await assert.rejects(planVersionPrune(paths), /installation is pending/);
  await rm(path.join(paths.configDir, 'install-transaction.json'));
  await writeFile(paths.setupIntent, '{}', {mode: 0o600});
  await assert.rejects(planVersionPrune(paths), /setup change is pending/);
  await assert.rejects(runPrune(paths, ['--force'], {output: out()}), /mosaic prune \[--yes\]/);
});

test('odd folders in versions are never touched', async t => {
  const paths = await fixture(t, ['0.1.0-beta.1', '0.1.0-beta.2', '0.1.0-beta.3'], '0.1.0-beta.3');
  await mkdir(path.join(paths.versions, '.staged-abc'));
  await runPrune(paths, ['--yes'], {output: out()});
  assert.ok((await readdir(paths.versions)).includes('.staged-abc'));
});
