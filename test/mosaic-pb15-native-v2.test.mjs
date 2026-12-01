import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp, rm, readFile, writeFile, chmod, rename, symlink} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {artifact, workspace} from './fixtures/mosaic-pb15-v2-backend/artifact.mjs';
const moduleUrl = new URL('../src/project/check-backends/darwin-seatbelt-v2.mjs', import.meta.url);
const explicitNode = process.env.MOSAIC_NATIVE_CHECK_NODE ?? process.env.MOSAIC_NATIVE_TEST_NODE;
const mac = {skip: process.platform !== 'darwin' || process.arch !== 'arm64', timeout: 20000};
async function api() {
  assert.ok(existsSync(fileURLToPath(moduleUrl)), 'explicit native revision 2 backend must exist');
  return import(moduleUrl);
}
async function own(t, node) {
  const a = await artifact(node);
  t.after(() => rm(a.root, {recursive: true, force: true}));
  return a;
}
function ownership(root, events = []) {
  return {
    async begin(binding) {
      events.push(['begin', binding]);
      const requestId = randomUUID(),
        receiptPath = path.join(root, requestId + '.json');
      return {
        requestId,
        receiptPath,
        async prepared(e) {
          events.push(['prepared', e]);
        },
        authorizeGo() {},
        async complete(e) {
          events.push(['complete', e]);
        },
        async uncertain(e) {
          events.push(['uncertain', e]);
        },
      };
    },
  };
}
test('native artifact pins reject byte, mode and alias changes before execution', mac, async t => {
  const {validateNativeCheckRuntime} = await api(),
    a = await own(t);
  const identity = validateNativeCheckRuntime(a.config, a.config.artifactManifestSha256);
  assert.equal(identity.runtime.executable, path.join(a.root, 'node'));
  await chmod(identity.runtime.executable, 0o644);
  assert.throws(
    () => validateNativeCheckRuntime(a.config),
    e => e.code === 'isolation',
  );
  await chmod(identity.runtime.executable, 0o755);
  await rename(identity.runtime.executable, path.join(a.root, 'real-node'));
  await symlink('real-node', identity.runtime.executable);
  assert.throws(
    () => validateNativeCheckRuntime(a.config),
    e => e.code === 'isolation',
  );
});
test('native literal argv preparation is explicit and stock launcher is never rewritten', mac, async t => {
  const {nativeCheckArgv} = await api(),
    a = await own(t);
  assert.deepEqual(nativeCheckArgv(a.config, 'checks/test.mjs', ['a b']), [
    path.join(a.root, 'node'),
    'checks/test.mjs',
    'a b',
  ]);
  const root = await mkdtemp('/private/tmp/mosaic-v2-work-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const w = await workspace(root, a.root),
    {CheckRunner} = await import('../src/project/sandbox.mjs');
  const runner = new CheckRunner(w, {
    backend: 'darwin-seatbelt',
    backendRevision: 2,
    backendOptions: {
      nativeCheckRuntime: a.config,
      expectedRuntimeFingerprint: a.config.artifactManifestSha256,
      ownership: ownership(a.root),
    },
  });
  await assert.rejects(
    runner.execute([process.execPath, 'checks/value.mjs'], 1000),
    e => e.code === 'isolation' && /literal|pinned|launcher/i.test(e.message),
  );
});
test(
  'native runtime verify exercises actual fork-only children and real sandbox canaries',
  {...mac, skip: mac.skip || !explicitNode},
  async t => {
    await api();
    const a = await own(t, explicitNode),
      root = await mkdtemp('/private/tmp/mosaic-v2-work-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const w = await workspace(root, a.root),
      events = [],
      {CheckRunner} = await import('../src/project/sandbox.mjs');
    const runner = new CheckRunner(w, {
      backend: 'darwin-seatbelt',
      backendRevision: 2,
      backendOptions: {
        nativeCheckRuntime: a.config,
        expectedRuntimeFingerprint: a.config.artifactManifestSha256,
        ownership: ownership(a.root, events),
      },
    });
    const verified = await runner.verify();
    assert.equal(verified.childProcessWorks, true);
    assert.equal(verified.backend.revision, 2);
    const results = await runner.run(
      [{id: 'native', argv: [path.join(a.root, 'node'), 'checks/value.mjs']}],
      'native-test',
    );
    assert.equal(results[0].passed, true);
    assert.equal(results[0].quiescence.groupESRCH, true);
    assert.ok(events.some(([kind]) => kind === 'complete'));
  },
);
test(
  'native staging binds executable modes and makes staged input immutable',
  {...mac, skip: mac.skip || !explicitNode},
  async t => {
    await api();
    const a = await own(t, explicitNode),
      root = await mkdtemp('/private/tmp/mosaic-v2-work-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const w = await workspace(root, a.root),
      {CheckRunner} = await import('../src/project/sandbox.mjs');
    await chmod(path.join(root, 'src/value.mjs'), 0o755);
    await chmod(path.join(root, 'checks/value.mjs'), 0o755);
    let mode = '100755';
    w.fileMode = async () => mode;
    const runner = new CheckRunner(w, {
      backend: 'darwin-seatbelt',
      backendRevision: 2,
      backendOptions: {nativeCheckRuntime: a.config, ownership: ownership(a.root)},
    });
    const first = await runner.stageInputs();
    mode = '100644';
    await chmod(path.join(root, 'src/value.mjs'), 0o644);
    await chmod(path.join(root, 'checks/value.mjs'), 0o644);
    const second = await runner.stageInputs();
    assert.notEqual(first.inventoryHash, second.inventoryHash);
    const result = await runner.execute(
      [
        path.join(a.root, 'node'),
        '-e',
        'const fs=require("node:fs");try{fs.writeFileSync(process.env.MOSAIC_APPROVED_INPUTS+"/src/value.mjs","bad");process.exit(2)}catch(e){if(!["EPERM","EACCES"].includes(e.code))throw e}',
      ],
      5000,
    );
    const diagnostics = JSON.stringify(result);
    assert.equal(result.code, 0, diagnostics);
    assert.equal(result.stopped, false, diagnostics);
    assert.equal(result.quiescence.reason, 'exit', diagnostics);
  },
);
test('native durable completion persistence failure retains unknown execution outcome', mac, async t => {
  await api();
  const a = await own(t),
    root = await mkdtemp('/private/tmp/mosaic-v2-work-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const w = await workspace(root, a.root),
    base = ownership(a.root),
    events = [],
    owner = {
      async begin(binding) {
        const handle = await base.begin(binding);
        return {
          ...handle,
          complete() {
            throw new Error('completion store unavailable');
          },
          uncertain(reason) {
            events.push(reason);
          },
        };
      },
    },
    {CheckRunner} = await import('../src/project/sandbox.mjs');
  const runner = new CheckRunner(w, {
    backend: 'darwin-seatbelt',
    backendRevision: 2,
    backendOptions: {nativeCheckRuntime: a.config, ownership: owner},
  });
  await assert.rejects(
    runner.execute([path.join(a.root, 'node'), 'checks/value.mjs'], 3000),
    e => e.executionOutcome === 'unknown',
  );
  assert.ok(events.some(s => s.includes('completion store unavailable')));
});
for (const change of ['stop', 'pause', 'expiry', 'lease'])
  test(`native GO rechecks ${change} after asynchronous inventory validation`, mac, async t => {
    const {nativeDependencyInventory} = await api();
    const a = await own(t),
      root = await mkdtemp('/private/tmp/mosaic-v2-work-'),
      state = await mkdtemp('/private/tmp/mosaic-v2-owner-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const {Coordinator} = await import('../src/harness/coordinator.mjs'),
      {digest} = await import('../src/harness/contracts.mjs');
    const c = new Coordinator({root: path.join(state, 'state')});
    t.after(async () => {
      c.close();
      await rm(state, {recursive: true, force: true});
    });
    let g = c.prepareLegacyGoal(
      {
        submissionId: 'late-go',
        objective: 'Prove final GO control',
        acceptance: ['No child execution after control'],
        mode: 'deepseek_only',
      },
      'prepare',
    );
    c.activateGoal({goalId: g.id, hash: g.hash}, 'activate');
    const task = c.submitTask(
      {
        goalId: g.id,
        submissionId: 'task',
        kind: 'consult',
        objective: 'Bounded ownership fixture',
        acceptance: ['Controls'],
      },
      'submit',
    );
    c.claimNext('worker');
    if (change === 'lease') c.acquireWorker('worker');
    g = c.store.get('goal', g.id);
    g.manifest.executionPolicy = {
      version: 1,
      backend: 'darwin-seatbelt',
      backendRevision: 2,
      runtimeFingerprint: a.config.artifactManifestSha256,
    };
    g.hash = digest(g.manifest);
    c.store.put('goal', g);
    const w = await workspace(root, a.root),
      entered = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      base = c.executionOwnership.forContext({
        goalId: g.id,
        taskId: task.id,
        operationKey: 'late-go',
        workspaceRoot: root,
        expectedDependencyHash: nativeDependencyInventory(path.join(root, 'node_modules')).hash,
      });
    let prepared = false,
      held = false;
    const inventory = w.inventory;
    w.inventory = async () => {
      if (prepared && !held) {
        held = true;
        entered.resolve();
        await resume.promise;
      }
      return inventory();
    };
    const owner = {
      async begin(binding) {
        const handle = await base.begin(binding);
        return {
          ...handle,
          prepared(event) {
            const result = handle.prepared(event);
            prepared = true;
            return result;
          },
        };
      },
    };
    const {CheckRunner} = await import('../src/project/sandbox.mjs');
    const runner = new CheckRunner(w, {
        backend: 'darwin-seatbelt',
        backendRevision: 2,
        backendOptions: {nativeCheckRuntime: a.config, ownership: owner},
      }),
      marker = path.join(root, '.overnight-output/late-go');
    const running = runner.execute(
      [
        path.join(a.root, 'node'),
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`,
      ],
      3000,
    );
    await entered.promise;
    if (change === 'stop' || change === 'pause') c.control({taskId: task.id, action: change}, 'late-control');
    else if (change === 'expiry') c.now = () => c.getTask(task.id).deadline + 1;
    else c.store.put('lease', {...c.store.get('lease', 'coordinator'), generation: 'replacement-lease'});
    resume.resolve();
    await assert.rejects(running, /paused|stopped|deadline|lease|control|ownership/i);
    await assert.rejects(readFile(marker), {code: 'ENOENT'});
    assert.ok(
      c.store.all('execution_owner').every(row => row.status === 'quiescent' && row.receipt.groupESRCH),
    );
  });
test('native GO refuses an asynchronous authority callback without executing child code', mac, async t => {
  await api();
  const a = await own(t),
    root = await mkdtemp('/private/tmp/mosaic-v2-work-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const w = await workspace(root, a.root),
    base = ownership(a.root),
    owner = {
      async begin(binding) {
        return {
          ...(await base.begin(binding)),
          async authorizeGo() {
            return true;
          },
        };
      },
    },
    {CheckRunner} = await import('../src/project/sandbox.mjs');
  const runner = new CheckRunner(w, {
      backend: 'darwin-seatbelt',
      backendRevision: 2,
      backendOptions: {nativeCheckRuntime: a.config, ownership: owner},
    }),
    marker = path.join(root, '.overnight-output/async-go');
  await assert.rejects(
    runner.execute(
      [
        path.join(a.root, 'node'),
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`,
      ],
      3000,
    ),
    e => e.code === 'isolation',
  );
  await assert.rejects(readFile(marker), {code: 'ENOENT'});
});
test(
  'native dependency inventory binds bytes, executable modes and canonical internal links',
  mac,
  async t => {
    const {nativeDependencyInventory} = await api();
    assert.equal(typeof nativeDependencyInventory, 'function');
    const root = await mkdtemp('/private/tmp/mosaic-v2-deps-');
    t.after(() => rm(root, {recursive: true, force: true}));
    await writeFile(path.join(root, 'tool'), 'first', {mode: 0o644});
    const first = nativeDependencyInventory(root).hash;
    await chmod(path.join(root, 'tool'), 0o755);
    assert.notEqual(nativeDependencyInventory(root).hash, first);
    const executable = nativeDependencyInventory(root).hash;
    await writeFile(path.join(root, 'tool'), 'second');
    assert.notEqual(nativeDependencyInventory(root).hash, executable);
    await symlink('/usr/bin/true', path.join(root, 'outside'));
    assert.throws(
      () => nativeDependencyInventory(root),
      e => e.code === 'isolation',
    );
  },
);
for (const drift of ['bytes', 'mode'])
  test(`native copied dependency ${drift} drift during inventory wait prevents GO`, mac, async t => {
    const {nativeDependencyInventory} = await api();
    assert.equal(typeof nativeDependencyInventory, 'function');
    const a = await own(t),
      root = await mkdtemp('/private/tmp/mosaic-v2-work-');
    t.after(() => rm(root, {recursive: true, force: true}));
    const w = await workspace(root, a.root);
    await (await import('node:fs/promises')).mkdir(path.join(root, 'node_modules'));
    const dependency = path.join(root, 'node_modules/tool');
    await writeFile(dependency, 'first', {mode: 0o644});
    const expectedDependencyHash = nativeDependencyInventory(path.join(root, 'node_modules')).hash,
      entered = Promise.withResolvers(),
      resume = Promise.withResolvers(),
      base = ownership(a.root);
    let prepared = false,
      held = false;
    const inventory = w.inventory;
    w.inventory = async () => {
      if (prepared && !held) {
        held = true;
        entered.resolve();
        await resume.promise;
      }
      return inventory();
    };
    const owner = {
        async begin(binding) {
          const handle = await base.begin(binding);
          return {
            ...handle,
            async prepared(event) {
              await handle.prepared(event);
              prepared = true;
            },
          };
        },
      },
      {CheckRunner} = await import('../src/project/sandbox.mjs');
    const runner = new CheckRunner(w, {
        backend: 'darwin-seatbelt',
        backendRevision: 2,
        backendOptions: {nativeCheckRuntime: a.config, expectedDependencyHash, ownership: owner},
      }),
      marker = path.join(root, '.overnight-output/dependency-go');
    const running = runner.execute(
      [
        path.join(a.root, 'node'),
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed')`,
      ],
      3000,
    );
    await entered.promise;
    if (drift === 'bytes') await writeFile(dependency, 'changed');
    else await chmod(dependency, 0o755);
    resume.resolve();
    await assert.rejects(running, e => e.code === 'isolation');
    await assert.rejects(readFile(marker), {code: 'ENOENT'});
  });
test('native dependency mutation after quiescence cannot produce passing evidence', mac, async t => {
  const {nativeDependencyInventory} = await api();
  assert.equal(typeof nativeDependencyInventory, 'function');
  const a = await own(t),
    root = await mkdtemp('/private/tmp/mosaic-v2-work-');
  t.after(() => rm(root, {recursive: true, force: true}));
  const w = await workspace(root, a.root);
  await (await import('node:fs/promises')).mkdir(path.join(root, 'node_modules'));
  const dependency = path.join(root, 'node_modules/tool');
  await writeFile(dependency, 'first', {mode: 0o644});
  const expectedDependencyHash = nativeDependencyInventory(path.join(root, 'node_modules')).hash,
    base = ownership(a.root),
    owner = {
      async begin(binding) {
        const h = await base.begin(binding);
        return {
          ...h,
          async complete(receipt) {
            await h.complete(receipt);
            await writeFile(dependency, 'mutated-after-proof');
          },
        };
      },
    },
    {CheckRunner} = await import('../src/project/sandbox.mjs');
  const runner = new CheckRunner(w, {
    backend: 'darwin-seatbelt',
    backendRevision: 2,
    backendOptions: {nativeCheckRuntime: a.config, expectedDependencyHash, ownership: owner},
  });
  await assert.rejects(
    runner.execute([path.join(a.root, 'node'), 'checks/value.mjs'], 3000),
    e => e.code === 'isolation',
  );
});
