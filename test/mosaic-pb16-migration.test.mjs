import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {locations, privateDirectories, saveJson} from '../src/beta/files.mjs';
import * as settings from '../src/beta/settings.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
const legacy = {
  schema: 1,
  host: {id: 'codex', options: {}},
  codexPath: '/fixture/codex',
  worker: {
    profile: {
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'local-model',
      displayName: 'Local',
      revision: 'r1',
      streaming: false,
    },
    apiKey: 'dummy-"key\\value',
  },
};
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mosaic-pb16-migration-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  await saveJson(paths.config, legacy);
  return paths;
}
test('legacy migration preview is secret-free and cancel leaves config and logical goals intact', async t => {
  const paths = await fixture(t),
    c = new Coordinator({root: paths.state});
  const goal = c.prepareLegacyGoal(
    {
      submissionId: 'saved',
      objective: 'Preserve saved state',
      acceptance: ['No edits'],
      mode: 'codex_only',
      environment: 'fixture',
    },
    'saved',
  );
  c.close();
  const before = await readFile(paths.config),
    db = await readFile(path.join(paths.state, 'harness.sqlite3'));
  assert.equal((await settings.readSettings(paths)).schema, 1);
  const preview = await settings.previewSettingsMigration(paths);
  assert.equal(preview.settings.schema, 2);
  assert.equal(preview.settings.defaults.workerId, 'legacy-worker');
  assert.ok(!JSON.stringify(preview).includes(legacy.worker.apiKey));
  assert.ok(!JSON.stringify(preview).includes(JSON.stringify(legacy.worker.apiKey).slice(1, -1)));
  assert.deepEqual(await readFile(paths.config), before);
  assert.deepEqual(await readFile(path.join(paths.state, 'harness.sqlite3')), db);
  assert.equal(goal.status, 'draft');
});
for (const step of ['intent', 'credentials', 'settings', 'complete'])
  test(`explicit migration resumes after durable ${step} without credential loss`, async t => {
    const paths = await fixture(t),
      preview = await settings.previewSettingsMigration(paths);
    await assert.rejects(
      settings.applySettingsMigration(paths, preview, {
        afterStep: at => {
          if (at === step) throw Error('fixture interruption');
        },
      }),
      /interruption/,
    );
    await settings.resumeSettingsMigration(paths);
    const current = await settings.readSettings(paths),
      credentials = JSON.parse(await readFile(path.join(paths.configDir, 'credentials.json'), 'utf8'));
    assert.equal(current.schema, 2);
    assert.equal(credentials.entries['legacy-worker-key'], legacy.worker.apiKey);
    assert.equal((await stat(path.join(paths.configDir, 'credentials.json'))).mode & 0o777, 0o600);
    assert.equal(current.codexPath, legacy.codexPath);
    assert.equal(await settings.resumeSettingsMigration(paths), false);
  });
test('migration preserves existing credentials and rejects changed settings or credentials after preview', async t => {
  const paths = await fixture(t),
    file = path.join(paths.configDir, 'credentials.json');
  await saveJson(file, {schema: 1, entries: {other: 'unrelated'}});
  const preview = await settings.previewSettingsMigration(paths);
  await saveJson(file, {schema: 1, entries: {other: 'newer'}});
  await assert.rejects(settings.applySettingsMigration(paths, preview), /changed/);
  assert.equal((await settings.readSettings(paths)).schema, 1);
  const next = await settings.previewSettingsMigration(paths);
  await settings.applySettingsMigration(paths, next);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).entries.other, 'newer');
});
test('migration rejects unknown legacy fields losslessly and corrupt or unsafe credential files', async t => {
  const paths = await fixture(t);
  await saveJson(paths.config, {...legacy, unknown: 'must not drop'});
  await assert.rejects(settings.previewSettingsMigration(paths), /lossless|unknown|configuration/i);
  await saveJson(paths.config, legacy);
  await writeFile(path.join(paths.configDir, 'credentials.json'), '{}', {mode: 0o600});
  await assert.rejects(settings.previewSettingsMigration(paths), /credential/i);
});
for (const step of ['intent', 'credentials', 'settings', 'complete'])
  test(`SIGKILL migration at ${step} resumes through public CLI with unchanged credential ownership`, async t => {
    const {spawnSync} = await import('node:child_process'),
      {fileURLToPath} = await import('node:url');
    const paths = await fixture(t),
      module = new URL('../src/beta/settings.mjs', import.meta.url).href;
    const script = `import {previewSettingsMigration,applySettingsMigration} from ${JSON.stringify(module)};const paths=${JSON.stringify(paths)};await applySettingsMigration(paths,await previewSettingsMigration(paths),{afterStep:step=>{if(step===${JSON.stringify(step)})process.kill(process.pid,'SIGKILL');}});`;
    const killed = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    const resumed = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', paths.home, 'migrate'],
      {encoding: 'utf8', timeout: 10000},
    );
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.match(resumed.stdout, /Resumed approved settings migration/);
    assert.equal((await settings.readCredentials(paths)).entries['legacy-worker-key'], legacy.worker.apiKey);
    assert.equal((await stat(path.join(paths.configDir, 'credentials.json'))).uid, process.getuid());
  });

test('migration rejects stopped legacy API approval before writes and the original worker context resumes', async t => {
  const paths = await fixture(t);
  let c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'codex',
    workerProfile: legacy.worker.profile,
  });
  let goal;
  try {
    goal = c.prepareGoal(
      {
        submissionId: 'legacy-stopped-api',
        objective: 'Resume the original legacy worker',
        acceptance: ['Keep approved worker'],
        environment: 'live',
        mode: 'collaborative',
      },
      'prepare-legacy-stopped',
    );
    c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate-legacy-stopped');
    c.control({goalId: goal.id, action: 'stop'}, 'stop-legacy-stopped');
  } finally {
    c.close();
  }
  const beforeSettings = await readFile(paths.config),
    beforeDb = await readFile(path.join(paths.state, 'harness.sqlite3')),
    preview = await settings.previewSettingsMigration(paths);
  await assert.rejects(
    settings.applySettingsMigration(paths, preview),
    /legacy.*worker.*resume|resume.*finalize|stopped.*approval/i,
  );
  assert.deepEqual(await readFile(paths.config), beforeSettings);
  assert.deepEqual(await readFile(path.join(paths.state, 'harness.sqlite3')), beforeDb);
  for (const name of ['credentials.json', 'migration-intent.json', 'migration-legacy.json'])
    await assert.rejects(readFile(path.join(paths.configDir, name)), {code: 'ENOENT'});
  const original = await settings.readSettings(paths);
  c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'codex',
    workerProfile: original.worker.profile,
  });
  try {
    const saved = c.getGoal(goal.id);
    assert.equal(saved.hash, goal.hash);
    c.verifyWorkerBinding(saved);
    assert.equal(c.control({goalId: goal.id, action: 'resume'}, 'resume-original').status, 'active');
    const task = c.submitTask(
      {
        goalId: goal.id,
        submissionId: 'original-worker-task',
        kind: 'consult',
        actor: 'deepseek',
        objective: 'Use the approved legacy worker',
        acceptance: ['Exact worker remains usable'],
      },
      'original-worker-task',
    );
    assert.equal(c.claimNext('original-owner').id, task.id);
    assert.equal(c.getTask(task.id).status, 'running');
    assert.equal(c.getTask(task.id).owner, 'original-owner');
  } finally {
    c.close();
  }
});

test('migration rejects stopped legacy host-only approval before writes and original context resumes', async t => {
  const paths = await fixture(t),
    hostOnly = {schema: 1, host: {id: 'codex', options: {}}, codexPath: process.execPath, worker: null};
  await saveJson(paths.config, hostOnly);
  let c = new Coordinator({
      root: paths.state,
      beta: true,
      selectedHost: 'codex',
      codexPath: hostOnly.codexPath,
    }),
    goal;
  try {
    goal = c.prepareGoal(
      {
        submissionId: 'stopped-host-only',
        objective: 'Resume original host-only context',
        acceptance: ['Keep configured executable'],
        mode: 'codex_only',
        environment: 'live',
      },
      'prepare-host-only',
    );
    c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate-host-only');
    c.control({goalId: goal.id, action: 'stop'}, 'stop-host-only');
  } finally {
    c.close();
  }
  const before = await readFile(paths.config),
    database = await readFile(path.join(paths.state, 'harness.sqlite3')),
    preview = await settings.previewSettingsMigration(paths);
  await assert.rejects(
    settings.applySettingsMigration(paths, preview),
    /stopped.*approval|resume.*finalize|reconfiguration/i,
  );
  assert.deepEqual(await readFile(paths.config), before);
  assert.deepEqual(await readFile(path.join(paths.state, 'harness.sqlite3')), database);
  for (const name of ['credentials.json', 'migration-intent.json', 'migration-legacy.json'])
    await assert.rejects(readFile(path.join(paths.configDir, name)), {code: 'ENOENT'});
  const original = await settings.readSettings(paths);
  c = new Coordinator({root: paths.state, beta: true, selectedHost: 'codex', codexPath: original.codexPath});
  try {
    c.verifyGoalBinding(c.getGoal(goal.id));
    assert.equal(c.control({goalId: goal.id, action: 'resume'}, 'resume-host-only').status, 'active');
    assert.equal(c.getGoal(goal.id).hash, goal.hash);
  } finally {
    c.close();
  }
});

test('public migration refuses a live foreground admission race before intent and original MCP remains usable', async t => {
  const {spawn, spawnSync} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {client} = await import('../src/beta/client.mjs'),
    {setTimeout: delay} = await import('node:timers/promises');
  const paths = await fixture(t);
  await saveJson(paths.config, {...legacy, codexPath: process.execPath});
  const cli = fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)),
    child = spawn(process.execPath, [cli, '--home', paths.home, 'serve'], {
      env: {PATH: '/usr/bin:/bin', HOME: paths.home},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let errors = '';
  child.stderr.on('data', x => (errors += x));
  child.stdout.resume();
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
  });
  const invoke = client(paths, {timeoutMs: 2000});
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try {
      await invoke('tools_list');
      ready = true;
    } catch {
      await delay(20);
    }
  }
  assert.ok(ready, errors);
  const before = await readFile(paths.config);
  const cliMigration = spawnSync(process.execPath, [cli, '--home', paths.home, 'migrate'], {
    input: 'y\n',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(
    cliMigration.status,
    0,
    'A foreground service must be stopped by its owner before settings migration',
  );
  assert.match(cliMigration.stderr, /foreground.*coordinator.*maintenance/i);
  let reachedIntent = false;
  await assert.rejects(
    settings.applySettingsMigration(paths, await settings.previewSettingsMigration(paths), {
      afterStep: async step => {
        if (step === 'intent') {
          reachedIntent = true;
          await invoke('goal_prepare', {
            idempotencyKey: 'race-at-intent',
            manifest: {
              submissionId: 'race-at-intent',
              objective: 'Must not race migration',
              acceptance: ['Original binding'],
              mode: 'collaborative',
              environment: 'live',
            },
          });
        }
      },
    }),
    /foreground.*coordinator.*maintenance/i,
  );
  assert.equal(reachedIntent, false);
  assert.deepEqual(await readFile(paths.config), before);
  for (const name of ['credentials.json', 'migration-intent.json', 'migration-legacy.json'])
    await assert.rejects(readFile(path.join(paths.configDir, name)), {code: 'ENOENT'});
  const goal = await invoke('goal_prepare', {
    idempotencyKey: 'original-after-refusal',
    manifest: {
      submissionId: 'original-after-refusal',
      objective: 'Use unchanged original worker context',
      acceptance: ['No migration race'],
      mode: 'collaborative',
      environment: 'live',
    },
  });
  assert.equal(goal.status, 'draft');
  assert.equal(goal.manifest.workerProfile.model, legacy.worker.profile.model);
  assert.equal((await settings.readSettings(paths)).schema, 1);
});

test('migration rejects a coordinator startup lease before HTTP admission and succeeds after normal release', async t => {
  const paths = await fixture(t),
    c = new Coordinator({root: paths.state}),
    lease = c.acquireWorker('startup-owner'),
    preview = await settings.previewSettingsMigration(paths),
    before = await readFile(paths.config);
  try {
    await assert.rejects(
      settings.applySettingsMigration(paths, preview),
      /coordinator.*lease|startup.*maintenance|stop.*coordinator/i,
    );
    assert.deepEqual(await readFile(paths.config), before);
    assert.deepEqual(c.store.get('lease', 'coordinator'), lease);
    for (const name of ['credentials.json', 'migration-intent.json', 'migration-legacy.json'])
      await assert.rejects(readFile(path.join(paths.configDir, name)), {code: 'ENOENT'});
    c.releaseWorker('startup-owner');
  } finally {
    c.close();
  }
  assert.equal(await settings.applySettingsMigration(paths, preview), true);
  assert.equal((await settings.readSettings(paths)).schema, 2);
});

test('actual startup during approved migration cannot admit an old-worker draft and normal startup follows', async t => {
  const {spawn} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {client} = await import('../src/beta/client.mjs'),
    {setTimeout: delay} = await import('node:timers/promises');
  const paths = await fixture(t);
  await saveJson(paths.config, {...legacy, codexPath: process.execPath});
  const cli = fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)),
    children = [];
  const launch = () => {
    const child = spawn(process.execPath, [cli, '--home', paths.home, 'serve'], {
      env: {PATH: '/usr/bin:/bin', HOME: paths.home},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();
    return child;
  };
  t.after(async () => {
    for (const child of children)
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
  });
  const invoke = client(paths, {timeoutMs: 400}),
    ready = async child => {
      for (let i = 0; i < 80; i++) {
        if (child.exitCode !== null) return false;
        try {
          await invoke('tools_list');
          return true;
        } catch {
          await delay(25);
        }
      }
      return false;
    };
  let admitted = null,
    startAttempted = false;
  await settings.applySettingsMigration(paths, await settings.previewSettingsMigration(paths), {
    afterStep: async step => {
      if (step !== 'intent') return;
      startAttempted = true;
      const racing = launch();
      if (await ready(racing))
        admitted = await invoke('goal_prepare', {
          idempotencyKey: 'r8-old-race',
          manifest: {
            submissionId: 'r8-old-race',
            objective: 'Reject stale worker admission',
            acceptance: ['No migration race'],
            mode: 'collaborative',
            environment: 'live',
          },
        });
    },
  });
  assert.equal(startAttempted, true);
  assert.equal(admitted, null, 'Startup must acquire the maintenance mutex before any public admission');
  const normal = launch();
  assert.equal(await ready(normal), true);
  const goal = await invoke('goal_prepare', {
    idempotencyKey: 'r8-new-context',
    manifest: {
      submissionId: 'r8-new-context',
      objective: 'Use committed migrated settings',
      acceptance: ['New provider policy'],
      mode: 'collaborative',
      environment: 'live',
    },
  });
  assert.equal(goal.manifest.providerPolicy.defaultWorkerId, 'legacy-worker');
  assert.equal(goal.manifest.workerProfile, undefined);
});
test('beta startup rejects a stale prelock settings snapshot without a lease or public connection', async t => {
  const {spawnSync} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url');
  const paths = await fixture(t);
  await saveJson(paths.config, {
    schema: 1,
    host: {id: 'codex', options: {}},
    codexPath: process.execPath,
    worker: null,
  });
  const settingsModule = new URL('../src/beta/settings.mjs', import.meta.url).href,
    filesModule = new URL('../src/beta/files.mjs', import.meta.url).href,
    serviceModule = new URL('../src/beta/service.mjs', import.meta.url).href;
  const code = `import {readSettings} from ${JSON.stringify(settingsModule)};import {saveJson} from ${JSON.stringify(filesModule)};import {serveBeta} from ${JSON.stringify(serviceModule)};const paths=${JSON.stringify(paths)},snapshot=await readSettings(paths);await saveJson(paths.config,{...snapshot,codexPath:'/usr/bin/true'});await serveBeta(paths,snapshot);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    timeout: 2000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /settings changed.*startup|stale.*settings/i);
  await assert.rejects(readFile(path.join(paths.state, 'connection.json')), {code: 'ENOENT'});
});
test('owned migration restart acquires startup mutex before ready and finalizes after new-context admission', async t => {
  const {withLock} = await import('../src/beta/files.mjs'),
    {spawn} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {client} = await import('../src/beta/client.mjs'),
    {setTimeout: delay} = await import('node:timers/promises');
  const paths = await fixture(t);
  await saveJson(paths.config, {...legacy, codexPath: process.execPath});
  let acquired = false,
    restarted = false,
    child,
    admitted;
  const invoke = client(paths, {timeoutMs: 400});
  t.after(async () => {
    if (child?.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
  });
  let oldReady = false;
  child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', paths.home, 'serve'],
    {env: {PATH: '/usr/bin:/bin', HOME: paths.home}, stdio: ['ignore', 'pipe', 'pipe']},
  );
  child.stdout.resume();
  child.stderr.resume();
  for (let i = 0; i < 80 && !oldReady; i++) {
    if (child.exitCode !== null) break;
    try {
      await invoke('tools_list');
      oldReady = true;
    } catch {
      await delay(25);
    }
  }
  assert.equal(oldReady, true);
  let intentClosed = false;
  const lifecycle = {
    verifyLaunchAgent: async () => true,
    stopForMaintenance: async () => {
      if (child.exitCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        await invoke('service_stop', {idempotencyKey: 'migration-owned-stop'});
        await exited;
      }
      return true;
    },
    startLaunchAgent: async () => {
      await withLock(paths, async () => {
        acquired = true;
      });
      child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', paths.home, 'serve'],
        {env: {PATH: '/usr/bin:/bin', HOME: paths.home}, stdio: ['ignore', 'pipe', 'pipe']},
      );
      child.stdout.resume();
      child.stderr.resume();
      let ready = false;
      for (let i = 0; i < 80 && !ready; i++) {
        if (child.exitCode !== null) break;
        try {
          await invoke('tools_list');
          ready = true;
        } catch {
          await delay(25);
        }
      }
      assert.equal(ready, true);
      restarted = true;
      admitted = await invoke('goal_prepare', {
        idempotencyKey: 'restart-admission',
        manifest: {
          submissionId: 'restart-admission',
          objective: 'Use new settings while finalizing migration',
          acceptance: ['No deadlock'],
          mode: 'collaborative',
          environment: 'live',
        },
      });
    },
  };
  assert.equal(
    await settings.applySettingsMigration(paths, await settings.previewSettingsMigration(paths), {
      lifecycle,
      afterStep: async step => {
        if (step === 'intent') {
          await assert.rejects(
            invoke('goal_prepare', {
              idempotencyKey: 'migration-old-after-intent',
              manifest: {
                submissionId: 'migration-old-after-intent',
                objective: 'No old admission after intent',
                acceptance: ['Quiesced original API'],
                mode: 'collaborative',
                environment: 'live',
              },
            }),
          );
          intentClosed = true;
        }
      },
    }),
    true,
  );
  assert.equal(intentClosed, true);
  assert.equal(acquired, true);
  assert.equal(restarted, true);
  assert.equal(admitted.manifest.providerPolicy.defaultWorkerId, 'legacy-worker');
  await assert.rejects(readFile(path.join(paths.configDir, 'migration-intent.json')), {code: 'ENOENT'});
});

test('public cached legacy preparation replays after terminal schema migration while off without current-worker dispatch or writes', async t => {
  const {spawn, spawnSync} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {client} = await import('../src/beta/client.mjs'),
    {setTimeout: delay} = await import('node:timers/promises'),
    {DatabaseSync} = await import('node:sqlite'),
    http = await import('node:http');
  const paths = await fixture(t);
  let posts = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') posts++;
    res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await saveJson(paths.config, {
    ...legacy,
    codexPath: process.execPath,
    worker: {
      ...legacy.worker,
      profile: {...legacy.worker.profile, baseUrl: `http://127.0.0.1:${server.address().port}/v1`},
    },
  });
  const cli = fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)),
    children = [];
  const launch = () => {
    const child = spawn(process.execPath, [cli, '--home', paths.home, 'serve'], {
      env: {PATH: '/usr/bin:/bin', HOME: paths.home},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    child.stdout.resume();
    child.stderr.resume();
    return child;
  };
  t.after(async () => {
    for (const child of children)
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
  });
  const invoke = client(paths, {timeoutMs: 1000}),
    ready = async child => {
      for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) return false;
        try {
          await invoke('tools_list');
          return true;
        } catch {
          await delay(20);
        }
      }
      return false;
    };
  const original = launch();
  assert.equal(await ready(original), true);
  const raw = {
      submissionId: 'historical-mode-omitted',
      objective: 'Preserve original cached approval',
      acceptance: ['Exact command replay'],
      environment: 'live',
    },
    key = 'original-preparation';
  const cached = await invoke('goal_prepare', {idempotencyKey: key, manifest: raw});
  assert.equal(cached.manifest.mode.id, 'collaborative');
  assert.equal(cached.manifest.workerProfile.model, legacy.worker.profile.model);
  await invoke('goal_activate', {
    idempotencyKey: 'activate-historical',
    goalId: cached.id,
    hash: cached.hash,
  });
  await invoke('work_control', {idempotencyKey: 'stop-historical', goalId: cached.id, action: 'stop'});
  await invoke('goal_finalize', {
    idempotencyKey: 'retire-historical',
    goalId: cached.id,
    partial: true,
    summary: 'Retire this goal before explicit schema migration',
  });
  const exited = new Promise(resolve => original.once('exit', resolve));
  await invoke('service_stop', {idempotencyKey: 'stop-old-service'});
  await exited;
  const migrate = spawnSync(process.execPath, [cli, '--home', paths.home, 'migrate'], {
    input: 'y\n',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(migrate.status, 0, migrate.stderr);
  assert.equal((await settings.readSettings(paths)).schema, 2);
  const replacement = launch();
  assert.equal(await ready(replacement), true);
  assert.equal((await invoke('registry_list')).workerProfile, null);
  assert.equal(spawnSync(process.execPath, [cli, '--home', paths.home, 'off'], {encoding: 'utf8'}).status, 0);
  const db = new DatabaseSync(path.join(paths.state, 'harness.sqlite3'), {readOnly: true});
  t.after(() => db.close());
  const snapshot = () =>
      JSON.stringify(
        ['records', 'commands', 'events', 'requests', 'submissions'].map(table => [
          table,
          db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        ]),
      ),
    before = snapshot(),
    version = db.prepare('PRAGMA data_version').get().data_version;
  assert.deepEqual(await invoke('goal_prepare', {idempotencyKey: key, manifest: raw}), cached);
  assert.deepEqual(
    await invoke('goal_prepare', {
      idempotencyKey: key,
      manifest: {...raw, mode: cached.manifest.mode.id, modeVersion: cached.manifest.mode.version},
    }),
    cached,
  );
  const migrated = await settings.readSettings(paths),
    providerPolicy = settings.configuredPolicies(migrated).providerPolicy;
  for (const change of [
    {objective: 'Different objective'},
    {acceptance: ['Different condition']},
    {mode: 'codex_only'},
    {modeVersion: 999},
    {providerPolicy},
    {reviewPolicy: {version: 1, source: 'host', hostId: 'cursor', fallback: 'wait'}},
    {executionPolicy: {version: 1, backend: 'codex-sandbox', backendRevision: 1}},
    {
      project: {
        repo: paths.home,
        baseCommit: 'a'.repeat(40),
        readPaths: ['src/'],
        writePaths: ['src/'],
        checks: [{id: 'verify', argv: ['/usr/bin/true']}],
      },
    },
  ])
    await assert.rejects(
      invoke('goal_prepare', {idempotencyKey: key, manifest: {...raw, ...change}}),
      /conflict/i,
    );
  await assert.rejects(invoke('goal_prepare', {idempotencyKey: 'different-key', manifest: raw}), /conflict/i);
  assert.equal(snapshot(), before);
  assert.equal(db.prepare('PRAGMA data_version').get().data_version, version);
  assert.equal(posts, 0);
  assert.equal((await invoke('goal_get', {goalId: cached.id})).status, 'partial');
  assert.ok(!JSON.stringify(cached).includes(legacy.worker.apiKey));
});
