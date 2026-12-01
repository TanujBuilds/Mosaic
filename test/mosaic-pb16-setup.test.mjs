import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable, Writable} from 'node:stream';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {locations, privateDirectories, saveJson} from '../src/beta/files.mjs';
import {setup, readSettings, setupComplete, removeCodexBindings} from '../src/beta/setup.mjs';
import {normalizeSettings, configuredPolicies} from '../src/beta/settings.mjs';
import {redactStream} from '../src/harness/stream.mjs';
const fingerprint = 'a'.repeat(64);
function configuration(host = 'cursor', providers = []) {
  return {
    schema: 2,
    host: {id: host, options: {}},
    providers,
    defaults: {
      workerId: providers.find(p => p.roles.includes('worker'))?.id ?? null,
      plannerWorkerId: providers.find(p => p.roles.includes('worker'))?.id ?? null,
      review: {source: 'host', hostId: host},
    },
    execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: fingerprint},
    nativeCheckRuntime: {
      schema: 1,
      artifactManifestPath: '/fixture/runtime/check-artifact/artifact-manifest.json',
      artifactManifestSha256: fingerprint,
    },
    serviceMaxConcurrentTasks: 1,
    capacityGroups: providers.length ? [{id: 'local', limit: 1}] : [],
  };
}
function profile(id = 'local', baseUrl = 'http://127.0.0.1:11434/v1', roles = ['worker']) {
  return {
    schema: 1,
    id,
    revision: 'r1',
    displayName: id,
    transport: 'openai-chat',
    baseUrl,
    model: 'fixture-model',
    roles,
    capabilities: {
      workerProtocol: roles.includes('worker') ? 'mosaic-structured-v1' : null,
      transports: ['json'],
      modelDiscovery: 'manual',
      taskKinds: roles.includes('worker') ? ['coding', 'consult'] : [],
    },
    maxContextTokens: null,
    maxOutputTokens: 4096,
    concurrency: 1,
    capacityGroup: 'local',
    credentialRef: null,
    streaming: false,
  };
}
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic pb16 setup '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  await mkdir(path.dirname(paths.launcher), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return paths;
}
function streams(input) {
  let output = '';
  return {
    input: Readable.from([input]),
    output: new Writable({
      write(c, e, cb) {
        output += c;
        cb();
      },
    }),
    text: () => output,
  };
}
for (const host of ['codex', 'claude-code', 'cursor', 'antigravity'])
  test(`guided schema2 setup selects ${host} with managed ownership and no hidden executable`, async t => {
    const paths = await fixture(t),
      io = streams(`${['codex', 'claude-code', 'cursor', 'antigravity'].indexOf(host) + 1}\n4\nn\nn\nn\ny\n`);
    assert.equal(
      await setup(paths, {
        ...io,
        portable: true,
        execution: configuration().execution,
        nativeCheckRuntime: configuration().nativeCheckRuntime,
        verifyExecution: () => {},
      }),
      true,
    );
    const saved = await readSettings(paths);
    assert.equal(saved.schema, 2);
    assert.equal(saved.host.id, host);
    assert.equal(saved.providers.length, 0);
    assert.equal(saved.codexPath, undefined);
    assert.equal(await setupComplete(paths), true);
    assert.match(io.text(), /fixture-tested/);
    assert.match(io.text(), /No fallback/);
    await removeCodexBindings(paths, io.output);
    assert.equal(await setupComplete(paths), false);
  });
test('exact setup preview handles two local/remote workers, specialties and explicit API reviewer with zero default POST', async t => {
  let posts = 0,
    bodies = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'POST') {
      posts++;
      bodies.push(body);
      res.end(
        JSON.stringify({
          choices: [{message: {content: 'setup ok'}, finish_reason: 'stop'}],
          model: 'fixture-model',
        }),
      );
    } else res.end(JSON.stringify({data: [{id: 'fixture-model'}]}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const paths = await fixture(t),
    url = `http://127.0.0.1:${server.address().port}/v1`,
    raw = configuration('cursor', [
      profile('local', url),
      profile('remote', 'https://explicit.invalid/v1'),
      profile('reviewer', url, ['reviewer']),
    ]);
  raw.defaults.review = {source: 'api', reviewer: {id: 'reviewer', revision: 'r1'}};
  raw.defaults.routing = {
    version: 1,
    rules: [{id: 'front', category: 'frontend', providerId: 'remote'}],
    defaultWorkerId: 'local',
  };
  let io = streams('n\nn\ny\n');
  assert.equal(await setup(paths, {...io, portable: true, settings: raw, verifyExecution: () => {}}), true);
  assert.equal(posts, 0);
  assert.match(io.text(), /frontend/);
  assert.equal(configuredPolicies(await readSettings(paths)).reviewPolicy.source, 'api');
  const paths2 = await fixture(t);
  io = streams('n\ny\ny\n');
  assert.equal(
    await setup(paths2, {
      ...io,
      portable: true,
      settings: configuration('cursor', [profile('local', url)]),
      verifyExecution: () => {},
    }),
    true,
  );
  assert.equal(posts, 1);
  assert.ok(bodies.every(body => !body.includes('repository') && !body.includes(paths.home)));
  assert.match(bodies[0], /Mosaic setup connectivity probe/);
});
test('cancel, invalid duplicate profiles and unavailable backend write no configuration', async t => {
  const paths = await fixture(t);
  let io = streams('n\nn\nn\n');
  assert.equal(
    await setup(paths, {...io, portable: true, settings: configuration(), verifyExecution: () => {}}),
    false,
  );
  await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
  const invalid = configuration('cursor', [profile(), profile()]);
  assert.throws(() => normalizeSettings(invalid), /Duplicate/);
  io = streams('n\nn\ny\n');
  await assert.rejects(
    setup(paths, {
      ...io,
      portable: true,
      settings: configuration(),
      verifyExecution: () => {
        throw Error('backend unavailable');
      },
    }),
    /backend unavailable/,
  );
  await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
});
for (const step of ['intent', 'credentials', 'settings', 'binding', 'complete'])
  test(`portable setup recovers interruption after ${step} and preserves unrelated host entries`, async t => {
    const paths = await fixture(t),
      target = path.join(paths.home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(target), {recursive: true});
    await saveJson(target, {theme: 'dark', mcpServers: {other: {command: 'keep'}}});
    await assert.rejects(
      setup(paths, {
        ...streams('n\nn\ny\n'),
        portable: true,
        settings: configuration(),
        verifyExecution: () => {},
        afterStep: at => {
          if (at === step) throw Error('interrupted');
        },
      }),
      /interrupted/,
    );
    assert.equal(await setup(paths, {...streams(''), portable: true, verifyExecution: () => {}}), true);
    assert.equal(await setupComplete(paths), true);
    assert.equal(JSON.parse(await readFile(target, 'utf8')).mcpServers.other.command, 'keep');
    const modified = JSON.parse(await readFile(target, 'utf8'));
    modified.mcpServers['mosaic-beta'].args.push('custom');
    await saveJson(target, modified);
    await removeCodexBindings(paths, streams('').output);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), modified);
  });
test('split stream and JSON escaped credential forms are redacted across chunk boundaries', () => {
  const key = 'dummy-"key\\secret';
  let out = '';
  const stream = redactStream(key, x => (out += x));
  for (const char of `before ${key} ${JSON.stringify(key).slice(1, -1)} after`) stream.push(char);
  stream.finish();
  assert.equal(out, 'before [redacted] [redacted] after');
});

test('trusted setup policies apply to fresh preparation and original input replays after defaults change', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs'),
    {ProviderRegistry} = await import('../src/harness/providers/registry.mjs');
  const paths = await fixture(t),
    raw = configuration('cursor', [profile()]);
  raw.defaults.routing = {
    version: 1,
    rules: [{id: 'docs', category: 'docs', providerId: 'local'}],
    defaultWorkerId: 'local',
  };
  const defaults = configuredPolicies(raw),
    registry = ProviderRegistry({profiles: raw.providers});
  const input = {
    submissionId: 'configured-defaults',
    objective: 'Use trusted settings',
    acceptance: ['Policy snapshots'],
    environment: 'fixture',
    mode: 'collaborative',
  };
  let c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'cursor',
    providerRegistry: registry,
    configuredPolicies: defaults,
  });
  let goal;
  try {
    goal = c.prepareGoal(input, 'configured-defaults');
    assert.deepEqual(goal.manifest.providerPolicy, defaults.providerPolicy);
    assert.deepEqual(goal.manifest.routingPolicy, defaults.routingPolicy);
  } finally {
    c.close();
  }
  c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'cursor',
    providerRegistry: registry,
    configuredPolicies: {...defaults, routingPolicy: {version: 1, rules: [], defaultWorkerId: 'local'}},
  });
  try {
    assert.deepEqual(c.prepareGoal(input, 'configured-defaults'), goal);
    const native = c.prepareGoal({...input, submissionId: 'native', mode: 'codex_only'}, 'native');
    assert.equal(native.manifest.providerPolicy, undefined);
    assert.equal(native.manifest.reviewPolicy.source, 'host');
    const checks = c.prepareGoal({...input, submissionId: 'checks', mode: 'deepseek_only'}, 'checks');
    assert.equal(checks.manifest.reviewPolicy, undefined);
  } finally {
    c.close();
  }
});
test('stopped native approvals allow generic maintenance but block settings changes without rewriting approval bytes', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs'),
    {assertMaintenanceIdle} = await import('../src/beta/service.mjs');
  const paths = await fixture(t);
  const c = new Coordinator({root: paths.state});
  try {
    const g = c.prepareGoal(
      {
        executionPolicy: {
          version: 1,
          backend: 'darwin-seatbelt',
          backendRevision: 2,
          runtimeFingerprint: fingerprint,
        },
        submissionId: 'stopped',
        objective: 'Keep literal check approvals',
        acceptance: ['No migration'],
        mode: 'codex_only',
        environment: 'fixture',
      },
      'prepare',
    );
    c.control({goalId: g.id, action: 'stop'}, 'stop');
    const before = JSON.stringify(c.store.get('goal', g.id));
    await assertMaintenanceIdle(paths);
    await assert.rejects(
      assertMaintenanceIdle(paths, {settingsChange: true}),
      /prepared|active|unresolved|stopped/i,
    );
    assert.equal(JSON.stringify(c.store.get('goal', g.id)), before);
  } finally {
    c.close();
  }
});

test('public service uses schema2 defaults and off preserves a pending model owner while blocking a new request', async t => {
  const {spawn, spawnSync} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {client} = await import('../src/beta/client.mjs'),
    {setTimeout: delay} = await import('node:timers/promises');
  const paths = await fixture(t);
  let posts = 0,
    respond;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST') {
      for await (const chunk of req) {
      }
      posts++;
      respond = () =>
        res.end(
          JSON.stringify({
            model: 'fixture-model',
            choices: [
              {
                message: {content: JSON.stringify({action: 'result', content: 'Fixed fixture result'})},
                finish_reason: 'stop',
              },
            ],
          }),
        );
    } else res.end(JSON.stringify({data: [{id: 'fixture-model'}]}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const raw = configuration('cursor', [profile('local', `http://127.0.0.1:${server.address().port}/v1`)]);
  raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
  raw.codexPath = process.execPath;
  delete raw.nativeCheckRuntime;
  raw.defaults.routing = {version: 1, rules: [], defaultWorkerId: 'local'};
  assert.equal(await setup(paths, {...streams('n\nn\ny\n'), portable: true, settings: raw}), true);
  const cli = fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)),
    child = spawn(process.execPath, [cli, '--home', paths.home, 'serve'], {
      env: {PATH: '/usr/bin:/bin', HOME: paths.home},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let errors = '';
  child.stderr.on('data', x => (errors += x));
  child.stdout.resume();
  t.after(async () => {
    respond?.();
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
  const {repository, assignment} = await import('./fixtures/mosaic-assignment/repository.mjs'),
    repo = await repository({root: paths.home, env: {PATH: process.env.PATH, HOME: paths.home}});
  const intake = await invoke('assignment_prepare', {
    idempotencyKey: 'public-assignment',
    manifest: assignment(repo),
  });
  assert.equal(intake.status, 'prepared', JSON.stringify(intake));
  const intakeGoal = await invoke('goal_get', {goalId: intake.goalId});
  assert.equal(intakeGoal.manifest.providerPolicy.defaultWorkerId, 'local');
  assert.deepEqual(
    await invoke('assignment_prepare', {idempotencyKey: 'public-assignment', manifest: assignment(repo)}),
    intake,
  );
  const goal = await invoke('goal_prepare', {
    idempotencyKey: 'public-goal',
    manifest: {
      submissionId: 'public-goal',
      objective: 'Use trusted setup defaults',
      acceptance: ['No silent changes'],
      environment: 'live',
      mode: 'collaborative',
    },
  });
  assert.equal(goal.manifest.providerPolicy.defaultWorkerId, 'local');
  assert.equal(goal.manifest.reviewPolicy.hostId, 'cursor');
  assert.equal(goal.manifest.routingPolicy.defaultWorkerId, 'local');
  await invoke('goal_activate', {idempotencyKey: 'activate', goalId: goal.id, hash: goal.hash});
  const task = await invoke('task_submit', {
    idempotencyKey: 'first',
    goalId: goal.id,
    task: {
      submissionId: 'first',
      kind: 'consult',
      actor: 'deepseek',
      objective: 'Wait for fixed fixture response',
      acceptance: ['Owned request'],
    },
  });
  for (let i = 0; i < 100 && !respond; i++) await delay(20);
  assert.equal(posts, 1, JSON.stringify(await invoke('task_get', {taskId: task.id})));
  const before = await invoke('task_get', {taskId: task.id});
  assert.ok(before.owner);
  const off = spawnSync(process.execPath, [cli, '--home', paths.home, 'off'], {encoding: 'utf8'});
  assert.equal(off.status, 0, off.stderr);
  const after = await invoke('task_get', {taskId: task.id});
  assert.equal(after.owner, before.owner);
  assert.equal(after.status, 'running');
  const native = await invoke('task_submit', {
    idempotencyKey: 'native-host',
    goalId: goal.id,
    task: {
      submissionId: 'native-host',
      kind: 'consult',
      actor: 'codex',
      objective: 'Selected host contribution',
      acceptance: ['Host label'],
    },
  });
  await assert.rejects(
    invoke('native_text_start', {idempotencyKey: 'off-native-start', taskId: native.id}),
    /off|dispatch/i,
  );
  const snapshot = await invoke('observer_snapshot', {goalId: goal.id});
  const {actorRows} = await import('../src/beta/observer.mjs');
  assert.equal(actorRows({snapshot, goalId: goal.id}).find(row => row.id === native.id).actor, 'Cursor');
  await invoke('task_submit', {
    idempotencyKey: 'second',
    goalId: goal.id,
    task: {
      submissionId: 'second',
      kind: 'consult',
      actor: 'deepseek',
      objective: 'Must not dispatch while off',
      acceptance: ['Zero request'],
    },
  });
  await delay(100);
  assert.equal(posts, 1);
  respond();
  respond = null;
  await delay(500);
  assert.equal(posts, 1);
  const on = spawnSync(process.execPath, [cli, '--home', paths.home, 'on'], {encoding: 'utf8'});
  assert.equal(on.status, 0, on.stderr);
});
for (const step of ['intent', 'credentials', 'settings', 'binding', 'complete'])
  test(`SIGKILL setup at ${step} resumes through installed-style public CLI`, async t => {
    const {spawnSync} = await import('node:child_process'),
      {fileURLToPath} = await import('node:url');
    const paths = await fixture(t),
      raw = configuration();
    raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
    raw.codexPath = process.execPath;
    delete raw.nativeCheckRuntime;
    const module = new URL('../src/beta/setup.mjs', import.meta.url).href;
    const script = `import {setup} from ${JSON.stringify(module)};import {Readable,Writable} from 'node:stream';await setup(${JSON.stringify(paths)},{portable:true,settings:${JSON.stringify(raw)},input:Readable.from(['n\\nn\\ny\\n']),output:new Writable({write(c,e,cb){cb();}}),afterStep:step=>{if(step===${JSON.stringify(step)})process.kill(process.pid,'SIGKILL');}});`;
    const killed = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    const resumed = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', paths.home, 'setup'],
      {input: '', encoding: 'utf8', timeout: 10000},
    );
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.match(resumed.stdout, /Resumed interrupted setup/);
    assert.equal(await setupComplete(paths), true);
  });

test('real non-Codex host preview offers manual snippet and cancel never writes host configuration', async t => {
  const paths = await fixture(t);
  paths.isolated = false;
  const target = path.join(paths.home, '.cursor', 'mcp.json');
  await mkdir(path.dirname(target), {recursive: true});
  await saveJson(target, {mcpServers: {unrelated: {command: 'preserve'}}});
  const before = await readFile(target);
  const io = streams('n\nn\nn\n');
  assert.equal(
    await setup(paths, {...io, portable: true, settings: configuration(), verifyExecution: () => {}}),
    false,
  );
  assert.match(io.text(), /manual configuration required/);
  assert.match(io.text(), /host discovery remains unverified/);
  assert.deepEqual(await readFile(target), before);
  await assert.rejects(readFile(paths.plist), {code: 'ENOENT'});
});

test('schema2 real Codex cleanup avoids CLI CAS microtask race and preserves customized entries', async t => {
  const {getHost} = await import('../src/beta/hosts/index.mjs'),
    {hash} = await import('../src/beta/files.mjs'),
    {canonical} = await import('../src/harness/contracts.mjs'),
    {removePortableBindings} = await import('../src/beta/portable-setup.mjs');
  const paths = await fixture(t);
  paths.isolated = false;
  const preview = getHost('codex').previewRegistration({paths, launcher: paths.launcher}),
    owned = preview.ownedEntry,
    customized = {...owned, transport: {...owned.transport, args: ['mcp', 'customized']}};
  let current = owned,
    reads = 0,
    removes = 0,
    adds = 0;
  await saveJson(preview.receiptFile, {
    schema: 1,
    hostId: 'codex',
    target: preview.target,
    previewHash: preview.previewHash,
    entryHash: hash(canonical(owned)),
    hadMcpServers: false,
    state: 'complete',
  });
  await saveJson(path.join(paths.configDir, 'portable-binding.json'), {
    schema: 1,
    hostId: 'codex',
    hostReceipt: preview.receiptFile,
    complete: true,
  });
  const registrations = {
    get: async () => {
      const result = structuredClone(current);
      if (++reads === 2)
        queueMicrotask(() => {
          current = customized;
        });
      return result;
    },
    remove: async () => {
      removes++;
      current = null;
    },
    add: async () => {
      adds++;
      current = owned;
    },
  };
  const io = streams('');
  await removePortableBindings(paths, io.output, {codexRegistrations: registrations});
  assert.equal(removes, 0, 'A CLI read followed by remove cannot establish conditional ownership');
  assert.equal(adds, 0);
  assert.equal(reads, 0, 'Real schema2 cleanup must not enter the unsupported CLI CAS path');
  current = customized;
  await removePortableBindings(paths, io.output, {codexRegistrations: registrations});
  assert.deepEqual(current, customized);
  assert.ok(await readFile(preview.receiptFile));
  assert.match(io.text(), /Manual codex configuration was preserved/);
});
test('real schema2 Codex preview provides reviewed CLI instructions without executing login or registration', async t => {
  const paths = await fixture(t);
  paths.isolated = false;
  let gets = 0,
    adds = 0,
    removes = 0;
  const io = streams('n\nn\nn\n'),
    registrations = {
      get: async () => {
        gets++;
        throw Error('must not inspect real host');
      },
      add: async () => {
        adds++;
      },
      remove: async () => {
        removes++;
      },
    };
  assert.equal(
    await setup(paths, {
      ...io,
      portable: true,
      settings: configuration('codex'),
      registrations,
      verifyExecution: () => {},
    }),
    false,
  );
  assert.equal(gets + adds + removes, 0);
  assert.match(io.text(), /manual configuration required/);
  assert.match(io.text(), /'codex' 'mcp' 'add' 'mosaic-beta' '--'/);
  assert.match(io.text(), /host discovery remains unverified/);
  await assert.rejects(readFile(paths.plist), {code: 'ENOENT'});
});

for (const [choice, transport] of [
  ['1', 'openai-chat'],
  ['2', 'openai-responses'],
  ['3', 'anthropic-messages'],
])
  test(`guided API reviewer selects ${transport} explicitly and sends zero setup POST`, async t => {
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') posts++;
      res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const paths = await fixture(t),
      url = `http://127.0.0.1:${server.address().port}`;
    const io = streams(
      `3\n5\n1\nworker\nWorker\n${url}\nworker-model\nn\ny\nreviewer\nReviewer\n${url}\nreview-model\n${choice}\nn\n1\nn\nn\ny\n`,
    );
    assert.equal(
      await setup(paths, {
        ...io,
        portable: true,
        execution: configuration().execution,
        nativeCheckRuntime: configuration().nativeCheckRuntime,
        verifyExecution: () => {},
      }),
      true,
    );
    const saved = await readSettings(paths),
      policy = configuredPolicies(saved).reviewPolicy;
    assert.equal(policy.source, 'api');
    assert.equal(policy.reviewer.transport, transport);
    assert.equal(policy.reviewer.streaming, false);
    assert.deepEqual(policy.reviewer.capabilities.transports, ['json']);
    assert.equal(posts, 0);
    assert.match(io.text(), /Reviewer API protocol/);
  });

for (const source of ['ap1', 'unknown', undefined])
  test(`setup rejects invalid review source ${source} before writes or provider POST`, async t => {
    let posts = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') posts++;
      res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const paths = await fixture(t),
      url = `http://127.0.0.1:${server.address().port}`,
      raw = configuration('cursor', [profile('worker', url), profile('reviewer', url, ['reviewer'])]);
    raw.defaults.review = {
      ...(source !== undefined ? {source} : {}),
      reviewer: {id: 'reviewer', revision: 'r1'},
    };
    await assert.rejects(
      setup(paths, {...streams('n\nn\ny\n'), portable: true, settings: raw, verifyExecution: () => {}}),
      /review/i,
    );
    assert.equal(posts, 0);
    for (const file of [paths.config, paths.setupIntent, path.join(paths.configDir, 'credentials.json')])
      await assert.rejects(readFile(file), {code: 'ENOENT'});
  });

test('stopped native approval permits exact setup reapply and blocks changed settings before writes', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs');
  const paths = await fixture(t),
    raw = configuration();
  await setup(paths, {...streams('n\nn\ny\n'), portable: true, settings: raw, verifyExecution: () => {}});
  const c = new Coordinator({root: paths.state});
  let goal;
  try {
    goal = c.prepareGoal(
      {
        submissionId: 'native-no-op',
        objective: 'Retain exact stopped approval',
        acceptance: ['No runtime rewrite'],
        mode: 'codex_only',
        environment: 'fixture',
        executionPolicy: {version: 1, ...raw.execution},
      },
      'native-no-op',
    );
    c.control({goalId: goal.id, action: 'stop'}, 'stop-native-no-op');
  } finally {
    c.close();
  }
  const before = await readFile(paths.config),
    db = await readFile(path.join(paths.state, 'harness.sqlite3'));
  assert.equal(
    await setup(paths, {...streams('n\nn\ny\n'), portable: true, settings: raw, verifyExecution: () => {}}),
    true,
  );
  assert.deepEqual(await readFile(paths.config), before);
  assert.deepEqual(await readFile(path.join(paths.state, 'harness.sqlite3')), db);
  const changed = structuredClone(raw);
  changed.execution.runtimeFingerprint = 'b'.repeat(64);
  changed.nativeCheckRuntime.artifactManifestSha256 = 'b'.repeat(64);
  await assert.rejects(
    setup(paths, {...streams('n\nn\ny\n'), portable: true, settings: changed, verifyExecution: () => {}}),
    /stopped native approval|reconfiguration/i,
  );
  assert.deepEqual(await readFile(paths.config), before);
  assert.deepEqual(await readFile(path.join(paths.state, 'harness.sqlite3')), db);
});

test('public setup rejects nonnative stopped executable changes before writes and original context resumes', async t => {
  const {spawnSync} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {Coordinator} = await import('../src/harness/coordinator.mjs');
  const paths = await fixture(t),
    raw = configuration('cursor');
  raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
  raw.codexPath = process.execPath;
  delete raw.nativeCheckRuntime;
  const proposal = path.join(paths.home, 'private-proposal.json'),
    cli = fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url));
  await saveJson(proposal, raw);
  const run = () =>
    spawnSync(process.execPath, [cli, '--home', paths.home, 'setup', '--config', proposal], {
      input: 'n\nn\ny\n',
      encoding: 'utf8',
      timeout: 10000,
    });
  assert.equal(run().status, 0);
  let c = new Coordinator({
      root: paths.state,
      beta: true,
      selectedHost: 'cursor',
      codexPath: raw.codexPath,
      executionPolicy: {version: 1, ...raw.execution},
    }),
    goal;
  try {
    goal = c.preparePortableGoal(
      {
        submissionId: 'stopped-nonnative',
        objective: 'Resume original nonnative context',
        acceptance: ['Retain approved executable'],
        mode: 'codex_only',
        environment: 'live',
      },
      'prepare-nonnative',
    );
    c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate-nonnative');
    c.control({goalId: goal.id, action: 'stop'}, 'stop-nonnative');
  } finally {
    c.close();
  }
  const before = await readFile(paths.config),
    database = await readFile(path.join(paths.state, 'harness.sqlite3')),
    credentials = await readFile(paths.credentials).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  assert.equal(run().status, 0, 'Exact setup reapply remains compatible with stopped work');
  await saveJson(proposal, {...raw, codexPath: '/usr/bin/true'});
  const rejected = run();
  assert.notEqual(rejected.status, 0, 'Changed executable must be rejected before saving');
  assert.match(rejected.stderr, /stopped.*approval|resume.*finalize|reconfiguration/i);
  assert.deepEqual(await readFile(paths.config), before);
  assert.deepEqual(await readFile(path.join(paths.state, 'harness.sqlite3')), database);
  assert.deepEqual(
    await readFile(paths.credentials).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }),
    credentials,
  );
  for (const name of [
    'setup-intent.json',
    'setup-credentials.json',
    'migration-intent.json',
    'migration-legacy.json',
  ])
    await assert.rejects(readFile(path.join(paths.configDir, name)), {code: 'ENOENT'});
  const unchanged = await readSettings(paths);
  c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: unchanged.host.id,
    codexPath: unchanged.codexPath,
    executionPolicy: {version: 1, ...unchanged.execution},
  });
  try {
    const saved = c.getGoal(goal.id);
    c.verifyGoalBinding(saved);
    assert.equal(saved.hash, goal.hash);
    assert.equal(c.control({goalId: goal.id, action: 'resume'}, 'resume-nonnative').status, 'active');
    assert.equal(c.getGoal(goal.id).hash, goal.hash);
  } finally {
    c.close();
  }
});

for (const portable of [false, true])
  test(`${portable ? 'portable' : 'legacy'} owned setup restart acquires startup mutex before public ready`, async t => {
    const {spawn} = await import('node:child_process'),
      {fileURLToPath} = await import('node:url'),
      {withLock} = await import('../src/beta/files.mjs'),
      {client} = await import('../src/beta/client.mjs'),
      {setTimeout: delay} = await import('node:timers/promises');
    const paths = await fixture(t);
    if (!portable)
      await writeFile(path.join(paths.home, '.local', 'bin', 'codex'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
    let acquired = false,
      restarted = false,
      child;
    const invoke = client(paths, {timeoutMs: 400});
    t.after(async () => {
      if (child?.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    });
    const lifecycle = {
      verifyLaunchAgent: async () => true,
      stopForMaintenance: async () => false,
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
        await invoke('goal_prepare', {
          idempotencyKey: 'setup-restart-ready',
          manifest: {
            submissionId: 'setup-restart-ready',
            objective: 'Use committed setup while receipt finalizes',
            acceptance: ['No startup deadlock'],
            mode: 'codex_only',
            environment: 'live',
          },
        });
      },
    };
    const raw = configuration();
    raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
    raw.codexPath = process.execPath;
    delete raw.nativeCheckRuntime;
    const options = portable ? {portable: true, settings: raw} : {};
    assert.equal(
      await setup(paths, {...streams(portable ? 'n\nn\ny\n' : '1\ny\n'), ...options, lifecycle}),
      true,
    );
    assert.equal(acquired, true);
    assert.equal(restarted, true);
    assert.equal(await setupComplete(paths), true);
  });

for (const portable of [false, true])
  test(`${portable ? 'portable' : 'legacy'} setup closes existing public admission before writing its intent`, async t => {
    const {spawn} = await import('node:child_process'),
      {fileURLToPath} = await import('node:url'),
      {client} = await import('../src/beta/client.mjs'),
      {setTimeout: delay} = await import('node:timers/promises');
    const paths = await fixture(t);
    if (!portable)
      await writeFile(path.join(paths.home, '.local', 'bin', 'codex'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
    const raw = configuration();
    raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
    raw.codexPath = process.execPath;
    delete raw.nativeCheckRuntime;
    const options = portable ? {portable: true, settings: raw} : {};
    assert.equal(await setup(paths, {...streams(portable ? 'n\nn\ny\n' : '1\ny\n'), ...options}), true);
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
    const invoke = client(paths, {timeoutMs: 500}),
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
    let current = launch();
    assert.equal(await ready(current), true);
    let closedAtIntent = false,
      stopCount = 0;
    const lifecycle = {
      verifyLaunchAgent: async () => true,
      stopForMaintenance: async () => {
        stopCount++;
        if (current.exitCode === null) {
          const exited = new Promise(resolve => current.once('exit', resolve));
          await invoke('service_stop', {idempotencyKey: 'owned-stop-' + stopCount});
          await exited;
        }
        return true;
      },
      startLaunchAgent: async () => {
        current = launch();
        assert.equal(await ready(current), true);
      },
    };
    assert.equal(
      await setup(paths, {
        ...streams(portable ? 'n\nn\ny\n' : '1\ny\n'),
        ...options,
        lifecycle,
        afterStep: async step => {
          if (step !== 'intent') return;
          await assert.rejects(
            invoke('goal_prepare', {
              idempotencyKey: 'must-not-admit',
              manifest: {
                submissionId: 'must-not-admit',
                objective: 'Reject admission after intent',
                acceptance: ['Quiesced original API'],
                mode: 'codex_only',
                environment: 'live',
              },
            }),
          );
          closedAtIntent = true;
        },
      }),
      true,
    );
    assert.equal(closedAtIntent, true);
    const all = await invoke('goal_get');
    assert.equal(all.goals.length, 0);
    assert.equal(await setupComplete(paths), true);
  });

test('cached host-only omitted mode replays after legacy defaults add a worker without configured policies', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs'),
    {Goals} = await import('../src/harness/goals.mjs');
  const paths = await fixture(t),
    raw = {
      submissionId: 'host-only-omitted-mode',
      objective: 'Keep saved mode during replay',
      acceptance: ['No mutable default use'],
      environment: 'live',
    };
  let c = new Coordinator({
      root: paths.state,
      beta: true,
      selectedHost: 'codex',
      codexPath: process.execPath,
    }),
    cached;
  try {
    cached = c.preparePortableGoal(raw, 'host-only-key');
    assert.equal(cached.manifest.mode.id, 'codex_only');
    c.activateGoal({goalId: cached.id, hash: cached.hash}, 'activate-host-only');
    c.control({goalId: cached.id, action: 'stop'}, 'stop-host-only');
    new Goals(c).finalize(
      {goalId: cached.id, partial: true, summary: 'Retire before changing defaults'},
      'finalize-host-only',
    );
  } finally {
    c.close();
  }
  let probes = 0;
  c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'codex',
    codexPath: process.execPath,
    workerProfile: {
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'new-default',
      displayName: 'New worker',
      revision: 'r2',
      streaming: false,
    },
    verifyCurrentWorker: () => {
      probes++;
      throw Error('Mosaic is off');
    },
  });
  try {
    assert.equal(c.configuredPolicies, undefined);
    const worker = c.workerProfile,
      before = c.store.revision();
    assert.deepEqual(c.preparePortableGoal(raw, 'host-only-key'), cached);
    assert.deepEqual(c.preparePortableGoal({...raw, mode: 'codex_only'}, 'host-only-key'), cached);
    for (const change of [
      {objective: 'Different'},
      {acceptance: ['Different']},
      {mode: 'collaborative'},
      {modeVersion: 999},
    ])
      assert.throws(() => c.preparePortableGoal({...raw, ...change}, 'host-only-key'), /conflict/i);
    assert.equal(c.store.revision(), before);
    assert.equal(c.workerProfile, worker);
    assert.equal(probes, 0);
    assert.throws(() => c.preparePortableGoal({...raw, submissionId: 'fresh-work'}, 'fresh-key'), /off/);
    assert.equal(probes, 1);
    assert.equal(c.store.revision(), before);
  } finally {
    c.close();
  }
});

test('cached policy defaults restore only policy types supplied by the trusted setup context', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs'),
    {ProviderRegistry} = await import('../src/harness/providers/registry.mjs');
  const paths = await fixture(t),
    old = configuration('cursor', [profile()]);
  old.defaults.routing = {
    version: 1,
    rules: [{id: 'old-docs', category: 'docs', providerId: 'local'}],
    defaultWorkerId: 'local',
  };
  const oldDefaults = configuredPolicies(old),
    input = {
      submissionId: 'default-type-boundary',
      objective: 'Retain supplied default types during replay',
      acceptance: ['No catalog omission fallback'],
      mode: 'collaborative',
      environment: 'fixture',
    };
  let c = new Coordinator({
      root: paths.state,
      beta: true,
      selectedHost: 'cursor',
      providerRegistry: ProviderRegistry({profiles: old.providers}),
      configuredPolicies: oldDefaults,
    }),
    cached;
  try {
    cached = c.preparePortableGoal(input, 'default-boundary');
  } finally {
    c.close();
  }
  const next = structuredClone(old);
  next.providers[0].revision = 'r2';
  next.providers[0].model = 'changed-current-model';
  next.defaults.routing.rules = [{id: 'new-front', category: 'frontend', providerId: 'local'}];
  const changedDefaults = configuredPolicies(next),
    registry = ProviderRegistry({profiles: next.providers});
  c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'cursor',
    providerRegistry: registry,
    configuredPolicies: changedDefaults,
  });
  try {
    const before = c.store.revision();
    assert.deepEqual(c.preparePortableGoal(input, 'default-boundary'), cached);
    for (const field of ['providerPolicy', 'routingPolicy'])
      assert.throws(
        () => c.preparePortableGoal({...input, [field]: changedDefaults[field]}, 'default-boundary'),
        /conflict/i,
      );
    assert.equal(c.store.revision(), before);
  } finally {
    c.close();
  }
  for (const defaults of [
    {reviewPolicy: changedDefaults.reviewPolicy},
    {providerPolicy: changedDefaults.providerPolicy, reviewPolicy: changedDefaults.reviewPolicy},
  ]) {
    c = new Coordinator({
      root: paths.state,
      beta: true,
      selectedHost: 'cursor',
      providerRegistry: registry,
      configuredPolicies: defaults,
    });
    try {
      const before = c.store.revision();
      assert.throws(() => c.preparePortableGoal(input, 'default-boundary'), /conflict/i);
      assert.equal(c.store.revision(), before);
    } finally {
      c.close();
    }
  }
});

for (const variant of [
  {label: 'raw', key: 'dummy-credential-90210', displayName: 'Worker dummy-credential-90210', suffix: ''},
  {
    label: 'JSON escaped',
    key: 'dummy-"credential\\90210',
    displayName: 'Worker dummy-"credential\\90210',
    suffix: '',
  },
  {
    label: 'percent encoded',
    key: 'dummy-credential-90210',
    displayName: 'Worker',
    suffix: '/%64%75%6d%6d%79%2d%63%72%65%64%65%6e%74%69%61%6c%2d%39%30%32%31%30',
  },
  {
    label: 'double percent encoded',
    key: 'dummy-credential-90210',
    displayName: 'Worker',
    suffix:
      '/%2564%2575%256d%256d%2579%252d%2563%2572%2565%2564%2565%256e%2574%2569%2561%256c%252d%2539%2530%2532%2531%2530',
  },
])
  test(`portable setup rejects ${variant.label} credential identity before preview or opted-in probe`, async t => {
    const paths = await fixture(t);
    let posts = 0;
    const server = http.createServer(async (req, res) => {
      for await (const chunk of req) {
      }
      if (req.method === 'POST') posts++;
      res.end(
        JSON.stringify({
          model: 'fixture-model',
          choices: [{message: {content: 'setup ok'}, finish_reason: 'stop'}],
        }),
      );
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const worker = {
        ...profile('local', `http://127.0.0.1:${server.address().port}/v1${variant.suffix}`),
        displayName: variant.displayName,
        credentialRef: 'worker-key',
      },
      raw = configuration('cursor', [worker]);
    raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
    raw.codexPath = process.execPath;
    delete raw.nativeCheckRuntime;
    await saveJson(paths.credentials, {schema: 1, entries: {'worker-key': variant.key}});
    const before = await readFile(paths.credentials),
      io = streams('n\ny\ny\n');
    await assert.rejects(
      setup(paths, {...io, portable: true, settings: raw}),
      error =>
        /credential.*private|private.*credential/i.test(error.message) &&
        !error.message.includes(variant.key),
    );
    assert.equal(posts, 0);
    assert.ok(!io.text().includes(variant.key));
    assert.ok(!variant.suffix || !io.text().includes(variant.suffix));
    assert.ok(!io.text().includes('Exact private setup preview'));
    assert.deepEqual(await readFile(paths.credentials), before);
    for (const file of [
      paths.config,
      paths.setupIntent,
      path.join(paths.configDir, 'setup-credentials.json'),
      path.join(paths.configDir, 'portable-binding.json'),
    ])
      await assert.rejects(readFile(file), {code: 'ENOENT'});
  });

test('portable coordinator startup rejects persisted encoded credential identity before public admission', async t => {
  const {spawnSync} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url');
  const paths = await fixture(t),
    suffix =
      '/%2564%2575%256d%256d%2579%252d%2563%2572%2565%2564%2565%256e%2574%2569%2561%256c%252d%2539%2530%2532%2531%2530',
    raw = configuration('cursor', [
      {...profile('local', 'http://127.0.0.1:1/v1' + suffix), credentialRef: 'worker-key'},
    ]);
  raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
  raw.codexPath = process.execPath;
  delete raw.nativeCheckRuntime;
  await saveJson(paths.config, raw);
  await saveJson(paths.credentials, {schema: 1, entries: {'worker-key': 'dummy-credential-90210'}});
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', paths.home, 'serve'],
    {env: {PATH: '/usr/bin:/bin', HOME: paths.home}, encoding: 'utf8', timeout: 1500},
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /credential.*private|private.*credential/i);
  assert.ok(!result.stderr.includes(suffix));
  assert.ok(!result.stderr.includes('dummy-credential-90210'));
  await assert.rejects(readFile(path.join(paths.state, 'connection.json')), {code: 'ENOENT'});
});

test('doctor rejects persisted credential identity before printing provider diagnostics', async t => {
  const {doctor} = await import('../src/beta/setup.mjs'),
    paths = await fixture(t),
    key = 'dummy-credential-90210',
    raw = configuration('cursor', [
      {...profile(), displayName: 'Worker dummy-credential-90210', credentialRef: 'worker-key'},
    ]);
  raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
  raw.codexPath = process.execPath;
  delete raw.nativeCheckRuntime;
  await saveJson(paths.config, raw);
  await saveJson(paths.credentials, {schema: 1, entries: {'worker-key': key}});
  const io = streams('');
  assert.equal(await doctor(paths, io.output), false);
  assert.ok(!io.text().includes(key));
  assert.ok(!io.text().includes('Provider local'));
  assert.match(io.text(), /CHECK  Settings/);
});

async function rotationService(t) {
  const {spawn} = await import('node:child_process'),
    {fileURLToPath} = await import('node:url'),
    {client} = await import('../src/beta/client.mjs'),
    {setTimeout: delay} = await import('node:timers/promises'),
    paths = await fixture(t),
    posts = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'POST') posts.push({authorization: req.headers.authorization, body});
    res.end(
      JSON.stringify({
        model: 'fixture-model',
        choices: [{message: {content: 'Fixed private rotation response'}, finish_reason: 'stop'}],
      }),
    );
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const raw = configuration('cursor', [
    {
      ...profile('local', `http://127.0.0.1:${server.address().port}/v1`),
      displayName: 'rotated-key-dummy-731592',
      credentialRef: 'worker-key',
    },
  ]);
  raw.execution = {backend: 'codex-sandbox', backendRevision: 1};
  raw.codexPath = process.execPath;
  delete raw.nativeCheckRuntime;
  const credentials = value => saveJson(paths.credentials, {schema: 1, entries: {'worker-key': value}});
  await saveJson(paths.config, raw);
  await credentials('original-private-key-554');
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', paths.home, 'serve'],
    {env: {PATH: '/usr/bin:/bin', HOME: paths.home}, stdio: ['ignore', 'pipe', 'pipe']},
  );
  let errors = '';
  child.stdout.resume();
  child.stderr.on('data', x => (errors += x));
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
  return {paths, raw, posts, credentials, invoke, delay};
}

test('atomic credential rotation is fenced before fresh public goal and assignment preparation or activation', async t => {
  const {paths, posts, credentials, invoke, delay} = await rotationService(t),
    {repository, assignment} = await import('./fixtures/mosaic-assignment/repository.mjs'),
    repo = await repository({root: paths.home, env: {PATH: process.env.PATH, HOME: paths.home}}),
    manifest = {
      submissionId: 'before-rotation',
      objective: 'Preserve approved public identities',
      acceptance: ['No private identity'],
      environment: 'live',
      mode: 'collaborative',
    },
    before = await invoke('goal_prepare', {idempotencyKey: 'before-rotation', manifest});
  await credentials('rotated-key-dummy-731592');
  await assert.rejects(
    invoke('goal_prepare', {
      idempotencyKey: 'unsafe-rotation-goal',
      manifest: {...manifest, submissionId: 'unsafe-rotation-goal'},
    }),
    /credential|settings changed/i,
  );
  await assert.rejects(
    invoke('assignment_prepare', {
      idempotencyKey: 'unsafe-rotation-assignment',
      manifest: assignment(repo, {submissionId: 'unsafe-rotation-assignment'}),
    }),
    /credential|settings changed/i,
  );
  await assert.rejects(
    invoke('goal_activate', {
      idempotencyKey: 'unsafe-rotation-activate',
      goalId: before.id,
      hash: before.hash,
    }),
    /credential|settings changed/i,
  );
  assert.equal((await invoke('goal_get')).goals.length, 1);
  assert.equal(posts.length, 0);
  await credentials('valid-new-header-9988');
  assert.deepEqual(await invoke('goal_prepare', {idempotencyKey: 'before-rotation', manifest}), before);
  const unchanged = await invoke('goal_get', {goalId: before.id});
  assert.equal(unchanged.hash, before.hash);
  assert.deepEqual(unchanged.manifest, before.manifest);
  const fresh = await invoke('goal_prepare', {
    idempotencyKey: 'valid-rotation-goal',
    manifest: {...manifest, submissionId: 'valid-rotation-goal'},
  });
  assert.deepEqual(fresh.manifest.providerPolicy, before.manifest.providerPolicy);
  assert.deepEqual(fresh.manifest.reviewPolicy, before.manifest.reviewPolicy);
  const intake = await invoke('assignment_prepare', {
    idempotencyKey: 'valid-rotation-assignment',
    manifest: assignment(repo, {submissionId: 'valid-rotation-assignment'}),
  });
  assert.equal(intake.status, 'prepared');
  await invoke('goal_activate', {
    idempotencyKey: 'valid-rotation-activate',
    goalId: before.id,
    hash: before.hash,
  });
  const task = await invoke('task_submit', {
    idempotencyKey: 'valid-rotation-task',
    goalId: before.id,
    task: {
      submissionId: 'valid-rotation-task',
      kind: 'consult',
      actor: 'deepseek',
      objective: 'Use the rotated header only',
      acceptance: ['One request'],
    },
  });
  for (let i = 0; i < 100 && !(await invoke('task_get', {taskId: task.id})).result; i++) await delay(20);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].authorization, 'Bearer valid-new-header-9988');
  assert.ok(!posts[0].body.includes('valid-new-header-9988'));
  assert.equal((await invoke('goal_get', {goalId: before.id})).hash, before.hash);
});

test('fresh runtime preparation rejects unsafe credential files and symlinked private configuration', async t => {
  const {chmod, symlink, unlink, rename} = await import('node:fs/promises'),
    {paths, posts, invoke, credentials} = await rotationService(t),
    manifest = {
      objective: 'Reject unsafe private credential reads',
      acceptance: ['No draft publication'],
      environment: 'live',
      mode: 'collaborative',
    };
  let sequence = 0;
  const rejected = () => {
    const id = 'unsafe-file-' + ++sequence;
    return assert.rejects(
      invoke('goal_prepare', {idempotencyKey: id, manifest: {...manifest, submissionId: id}}),
      /credential|settings changed/i,
    );
  };
  await chmod(paths.credentials, 0o644);
  await rejected();
  await chmod(paths.credentials, 0o600);
  await writeFile(paths.credentials, 'not JSON', {mode: 0o600});
  await rejected();
  await credentials('original-private-key-554');
  const alternate = path.join(paths.configDir, 'alternate-private.json');
  await rename(paths.credentials, alternate);
  await symlink(alternate, paths.credentials);
  await rejected();
  await unlink(paths.credentials);
  await rename(alternate, paths.credentials);
  const actual = paths.configDir + '-actual';
  await rename(paths.configDir, actual);
  await symlink(actual, paths.configDir);
  await rejected();
  await unlink(paths.configDir);
  await rename(actual, paths.configDir);
  assert.equal((await invoke('goal_get')).goals.length, 0);
  assert.equal(posts.length, 0);
  const id = 'restored-private-files';
  assert.equal(
    (await invoke('goal_prepare', {idempotencyKey: id, manifest: {...manifest, submissionId: id}})).status,
    'draft',
  );
});
