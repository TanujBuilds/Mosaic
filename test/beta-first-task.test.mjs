import assert from 'node:assert/strict';
import {access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {execFileSync} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {runFirstTask} from '../src/beta/first-task.mjs';
import {promptForChecks} from '../src/beta/first-task-checks.mjs';
import {recordHostConnection, hostConnectionIdentity} from '../src/beta/hosts/connection-evidence.mjs';
import {locations, privateDirectories, saveJson} from '../src/beta/files.mjs';
import {configuredPolicies} from '../src/beta/settings.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {git} from '../src/project/process.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {ProviderRegistry} from '../src/harness/providers/registry.mjs';
import {sourceClosure} from '../scripts/lib/beta-archive.mjs';
import {repository, repositoryBytes} from './fixtures/mosaic-assignment/repository.mjs';
import {artifact} from './fixtures/mosaic-pb15-v2-backend/artifact.mjs';

const profile = id => ({
  schema: 1,
  id,
  revision: 'r1',
  displayName: id,
  transport: 'openai-chat',
  baseUrl: 'https://worker.invalid/v1',
  model: 'fixture-model',
  roles: ['worker'],
  capabilities: {
    workerProtocol: 'mosaic-structured-v1',
    transports: ['json'],
    modelDiscovery: 'manual',
    taskKinds: ['coding'],
  },
  maxContextTokens: null,
  maxOutputTokens: 4096,
  concurrency: 1,
  capacityGroup: 'shared',
  credentialRef: null,
  streaming: false,
});

async function fixture(t, providers = [], native) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mosaic-first-task-test-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const home = path.join(root, 'home');
  await mkdir(home, {mode: 0o700});
  const paths = locations(home, true);
  await privateDirectories(paths);
  const settings = {
    schema: 2,
    host: {id: 'cursor', options: {}},
    providers,
    defaults: {
      workerId: providers[0]?.id ?? null,
      plannerWorkerId: providers[0]?.id ?? null,
      review: {source: 'host', hostId: 'cursor'},
    },
    execution: native
      ? {
          backend: 'darwin-seatbelt',
          backendRevision: 2,
          runtimeFingerprint: native.config.artifactManifestSha256,
        }
      : {backend: 'codex-sandbox', backendRevision: 1},
    ...(native ? {nativeCheckRuntime: native.config} : {codexPath: '/fixture/codex'}),
    serviceMaxConcurrentTasks: 1,
    capacityGroups: providers.length ? [{id: 'shared', limit: 1}] : [],
  };
  if (providers.length) settings.defaults.routing = {version: 1, defaultWorkerId: providers[0].id, rules: []};
  await saveJson(paths.config, settings);
  const c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'cursor',
    ...(native
      ? {executionPolicy: {version: 1, ...settings.execution}, nativeCheckRuntime: native.config}
      : {}),
    ...(providers.length
      ? {
          providerRegistry: ProviderRegistry({profiles: providers}),
          configuredPolicies: configuredPolicies(settings),
        }
      : {}),
  });
  t.after(() => c.close());
  const dispatcher = new Dispatcher({c, config: {beta: true}});
  const calls = [];
  const invoke = (name, input) => {
    calls.push(name);
    return dispatcher.invoke(name, input);
  };
  const env = {PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
  return {root, env, paths, c, invoke, calls, settings};
}

const answers = () => [
  'codex-only',
  'Add CSV export',
  'Every row is exported',
  'src/, checks/',
  'src/',
  'node checks/verify.mjs',
];
function terminal(input = []) {
  let text = '';
  return {
    ask: async () => input.shift() ?? '',
    output: {
      write: chunk => {
        text += chunk;
      },
    },
    read: () => text,
  };
}

test('a corrected list binds every command to the runtime verified after the latest answer', async () => {
  const commands = Array.from({length: 24}, (_, index) => ['node', '--check', 'file' + index]);
  commands[23] = ['npm', 'test'];
  const responses = [JSON.stringify(commands), 'node corrected.mjs'];
  let validations = 0;
  const checks = await promptForChecks(
    async () => responses.shift(),
    () => {},
    () => '/node-' + ++validations,
  );
  assert.equal(validations, 2);
  assert.equal(checks.length, 24);
  assert.ok(checks.every(({argv}) => argv[0] === '/node-2'));
  assert.deepEqual(checks.at(-1), {id: 'check-24', argv: ['/node-2', 'corrected.mjs']});
});

test(
  'the first-task wizard binds the bundled check launcher before asking for approval',
  {skip: process.platform !== 'darwin' || process.arch !== 'arm64'},
  async t => {
    const native = await artifact();
    t.after(() => rm(native.root, {recursive: true, force: true}));
    const f = await fixture(t, [profile('spark')], native);
    const repo = await repository(f);
    const choices = answers();
    choices[0] = 'collaborative';
    const rejected = terminal([...choices.slice(0, -1), 'npm test']);
    assert.equal(await runFirstTask(f.paths, [repo.root], {...rejected, invoke: f.invoke}), 1);
    assert.match(rejected.read(), /bundled Node/);
    assert.equal(f.calls.length, 0);

    choices[5] = JSON.stringify(['node', 'checks/verify.mjs', 'a b']);
    const io = terminal(choices);
    assert.equal(await runFirstTask(f.paths, [repo.root], {...io, invoke: f.invoke}), 0);
    const [goal] = f.c.store.all('goal');
    const argv = [path.join(native.root, 'node'), 'checks/verify.mjs', 'a b'];
    assert.deepEqual(goal.manifest.project.checks, [{id: 'check-1', argv}]);
    assert.ok(io.read().includes(JSON.stringify(argv)));
    assert.equal(goal.status, 'draft');
    assert.equal(f.c.store.db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);

    const invalid = f.c.preparePortableGoal(
      {
        submissionId: 'unbound-check',
        mode: 'collaborative',
        objective: goal.manifest.objective,
        acceptance: goal.manifest.acceptance,
        project: {...goal.manifest.project, checks: [{id: 'check-1', argv: ['node', 'checks/verify.mjs']}]},
      },
      'prepare-unbound-check',
    );
    await assert.rejects(
      f.c.preflightExecution(
        {goalId: invalid.id, hash: invalid.hash},
        {
          checksFactory: () => ({
            backendIdentity: {id: 'darwin-seatbelt', revision: 2},
            verify: async () => ({passed: true}),
          }),
        },
      ),
      /check-1.*bundled Node/,
    );
    assert.equal(f.c.getGoal(invalid.id).status, 'draft');
    assert.equal(f.c.store.all('native_preflight').length, 0);
  },
);

test(
  'the customer can correct the protected check while keeping the first-task answers',
  {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  },
  async t => {
    const native = await artifact();
    t.after(() => rm(native.root, {recursive: true, force: true}));
    const f = await fixture(t, [], native);
    const repo = await repository(f);
    const prefix = answers().slice(0, -1);
    const io = terminal([
      ...prefix,
      'npm test',
      '[broken',
      JSON.stringify(['node', 'checks/verify.mjs', 'a b']),
    ]);
    const prompts = [];
    assert.equal(
      await runFirstTask(f.paths, [repo.root], {
        ...io,
        invoke: f.invoke,
        ask: prompt => {
          prompts.push(prompt);
          return io.ask(prompt);
        },
      }),
      0,
    );
    const [goal] = f.c.store.all('goal');
    assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
    assert.equal(prompts.filter(prompt => prompt.includes('workflow')).length, 1);
    assert.equal(prompts.filter(prompt => prompt.startsWith('Correct the protected check')).length, 2);
    assert.equal(goal.status, 'draft');
    assert.equal(goal.manifest.objective, prefix[1]);
    assert.deepEqual(goal.manifest.acceptance, [prefix[2]]);
    assert.deepEqual(goal.manifest.project.readPaths, ['src/', 'checks/']);
    assert.deepEqual(goal.manifest.project.checks, [
      {id: 'check-1', argv: [path.join(native.root, 'node'), 'checks/verify.mjs', 'a b']},
    ]);
    assert.deepEqual(f.c.store.all('task'), []);
    assert.match(io.read(), /bundled Node/);
    assert.match(io.read(), /Enter a JSON argument list/);
  },
);

test(
  'correcting the middle command keeps both neighboring checks and their IDs',
  {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  },
  async t => {
    const native = await artifact();
    t.after(() => rm(native.root, {recursive: true, force: true}));
    const f = await fixture(t, [], native);
    const repo = await repository(f);
    const args = [
      ['node', '--check', 'src/export.mjs'],
      ['npm', 'test'],
      ['node', '--version'],
    ];
    const io = terminal([
      ...answers().slice(0, -1),
      JSON.stringify(args),
      JSON.stringify(['node', 'a\0b']),
      JSON.stringify(['node', 'checks/verify.mjs', 'a b']),
    ]);
    assert.equal(await runFirstTask(f.paths, [repo.root], {...io, invoke: f.invoke}), 0);
    assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
    const [goal] = f.c.store.all('goal');
    assert.equal(goal.status, 'draft');
    assert.match(io.read(), /free of null characters/);
    assert.deepEqual(
      goal.manifest.project.checks.map(({id, argv}) => [id, ...argv.slice(1)]),
      [
        ['check-1', '--check', 'src/export.mjs'],
        ['check-2', 'checks/verify.mjs', 'a b'],
        ['check-3', '--version'],
      ],
    );
  },
);

test('a malformed first item never discards later literal commands', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  const io = terminal([
    ...answers().slice(0, -1),
    JSON.stringify([null, ['node', '--version']]),
    '2',
    'node checks/verify.mjs',
  ]);
  assert.equal(await runFirstTask(f.paths, [repo.root], {...io, invoke: f.invoke}), 0);
  const [goal] = f.c.store.all('goal');
  assert.equal(goal.status, 'draft');
  assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
  assert.deepEqual(goal.manifest.project.checks, [
    {id: 'check-1', argv: ['node', 'checks/verify.mjs']},
    {id: 'check-2', argv: ['node', '--version']},
  ]);
});

test('a list with a leading object and a later string keeps both neighboring commands', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  const first = ['node', 'checks/verify.mjs'],
    last = ['node', '--check', 'checks/verify.mjs'];
  const second = ['node', '--version'],
    fourth = ['node', '--help', ' a b ', ''];
  const listed = JSON.stringify([{}, second, 'malformed', fourth]);
  const io = terminal([...answers().slice(0, -1), listed, JSON.stringify(first), JSON.stringify(last)]);
  const prompts = [];
  assert.equal(
    await runFirstTask(f.paths, [repo.root], {
      ...io,
      invoke: f.invoke,
      ask: prompt => {
        prompts.push(prompt);
        return io.ask(prompt);
      },
    }),
    0,
  );
  assert.deepEqual(
    prompts.filter(prompt => prompt.startsWith('Replace check')).map(prompt => prompt.slice(0, 15)),
    ['Replace check 1', 'Replace check 3'],
  );
  assert.equal(
    prompts.some(prompt => prompt.includes('Did you mean one command')),
    false,
  );
  const [goal] = f.c.store.all('goal');
  assert.deepEqual(
    goal.manifest.project.checks,
    [first, second, last, fourth].map((argv, i) => ({id: 'check-' + (i + 1), argv})),
  );
});

test('repairing a single listed check keeps that list to one command', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  const io = terminal([
    ...answers().slice(0, -1),
    JSON.stringify([[null]]),
    JSON.stringify([
      ['node', '--version'],
      ['node', 'extra.mjs'],
    ]),
    'node checks/verify.mjs',
  ]);
  assert.equal(await runFirstTask(f.paths, [repo.root], {...io, invoke: f.invoke}), 0);
  const [goal] = f.c.store.all('goal');
  assert.match(io.read(), /Enter one replacement command/);
  assert.deepEqual(goal.manifest.project.checks, [{id: 'check-1', argv: ['node', 'checks/verify.mjs']}]);
});

test('an ambiguous nested argument prepares just the checks the owner intended', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  for (const [choice, expected] of [
    ['1', [['node', 'invoice.mjs']]],
    [
      '2',
      [
        ['node', 'invoice.mjs'],
        ['node', '--version'],
      ],
    ],
  ]) {
    const attemptedList = choice === '1' ? ['[["node","a"],["node","b"]]'] : [];
    const io = terminal([
      ...answers().slice(0, -1),
      '["node",["node","--version"]]',
      choice,
      ...attemptedList,
      'node invoice.mjs',
    ]);
    assert.equal(await runFirstTask(f.paths, [repo.root], {...io, invoke: f.invoke}), 0);
    const g = f.c.store.all('goal').find(g => g.manifest.project.checks.length === expected.length);
    assert.equal(g.status, 'draft');
    assert.deepEqual(
      g.manifest.project.checks.map(check => check.argv),
      expected,
    );
  }
  assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get', 'assignment_prepare', 'goal_get']);
});

test('a malformed non-string executable can still be corrected as one command', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  const malformed = JSON.stringify([null, 'checks/verify.mjs', ['--quiet']]);
  const corrected = ['node', 'checks/verify.mjs', '--quiet'];
  const io = terminal([...answers().slice(0, -1), malformed, '1', JSON.stringify(corrected)]);
  const prompts = [];
  assert.equal(
    await runFirstTask(f.paths, [repo.root], {
      ...io,
      invoke: f.invoke,
      ask: prompt => {
        prompts.push(prompt);
        return io.ask(prompt);
      },
    }),
    0,
  );
  assert.equal(prompts.filter(prompt => prompt.includes('Did you mean one command')).length, 1);
  const [goal] = f.c.store.all('goal');
  assert.deepEqual(goal.manifest.project.checks, [{id: 'check-1', argv: corrected}]);
  assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
});

test('guided task prepares an exact draft from the current Git project and prints the app handoff', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  const io = terminal(answers());
  const before = await repositoryBytes(repo.root);
  await recordHostConnection(f.paths, hostConnectionIdentity(f.settings));
  assert.equal(
    await runFirstTask(f.paths, [], {...io, invoke: f.invoke, cwd: path.join(repo.root, 'src')}),
    0,
  );
  assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
  const [goal] = f.c.store.all('goal');
  assert.equal(goal.status, 'draft');
  assert.equal(goal.activatedAt, null);
  assert.equal(goal.deadline, null);
  assert.deepEqual(f.c.store.all('task'), []);
  assert.equal(f.c.store.db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
  assert.equal(goal.manifest.mode.id, 'codex_only');
  assert.deepEqual(goal.manifest.project, {
    repo: repo.root,
    baseCommit: repo.baseCommit,
    readPaths: ['src/', 'checks/'],
    writePaths: ['src/'],
    checks: [{id: 'check-1', argv: ['node', 'checks/verify.mjs']}],
  });
  assert.equal(goal.manifest.limits.hours, 1);
  assert.equal(goal.manifest.limits.maxTasks, 1);
  assert.equal(goal.manifest.limits.reviewAgentRuns, 1);
  assert.equal(goal.manifest.limits.taskLimits.coding.reviews, 1);
  assert.match(io.read(), /Last bridge registry call/);
  assert.match(io.read(), /Cursor/);
  assert.match(io.read(), /goal_get/);
  assert.match(io.read(), /After I approve activation and work, run one coding assignment/);
  assert.match(io.read(), /saved check, review, and integration state/);
  assert.match(io.read(), new RegExp(goal.id));
  assert.match(io.read(), new RegExp(goal.hash));
  assert.match(io.read(), /mosaic first-task result --goal/);
  assert.match(io.read(), /checks\/verify\.mjs/);
  assert.match(io.read(), /checks\//);
  assert.deepEqual(await repositoryBytes(repo.root), before);
  await assert.rejects(access(repo.marker), {code: 'ENOENT'});
});

for (const kind of ['dirty', 'unborn']) {
  test(`guided task leaves a ${kind} explicit Git project intact`, async t => {
    const f = await fixture(t);
    const repo = await repository(f, {committed: kind !== 'unborn'});
    if (kind === 'dirty') await writeFile(path.join(repo.root, 'src', 'export.mjs'), 'owner edits\n');
    const before = await repositoryBytes(repo.root);
    const io = terminal(answers());
    assert.equal(await runFirstTask(f.paths, ['--repo', repo.root], {...io, invoke: f.invoke}), 1);
    assert.match(
      io.read(),
      kind === 'dirty' ? /staged, unstaged or untracked changes/ : /no resolvable committed HEAD/,
    );
    assert.deepEqual(await repositoryBytes(repo.root), before);
    assert.deepEqual(f.c.store.all('goal'), []);
    assert.deepEqual(f.calls, ['assignment_prepare']);
  });
}

test('without a configured worker, an explicit setup choice exits without preparing a draft', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  const io = terminal(['setup']);
  assert.equal(await runFirstTask(f.paths, ['--repo', repo.root], {...io, invoke: f.invoke}), 0);
  assert.match(io.read(), /mosaic setup/);
  assert.match(io.read(), /Codex-only/);
  assert.doesNotMatch(io.read(), /Last bridge registry call/);
  assert.deepEqual(f.calls, []);
});

test('first-task result shows the current review and integration operation', async () => {
  const goalId = 'fixture-goal',
    taskId = 'fixture-task',
    io = terminal();
  const invoke = async (name, args) => {
    assert.equal(name, 'owner_goal_view');
    if (args.view === 'coding_result')
      return {
        id: goalId,
        status: 'active',
        manifest: {objective: 'Preserve state', reviewPolicy: {source: 'host'}},
        tasks: [
          {
            id: taskId,
            status: 'awaiting_review',
            spec: {kind: 'coding', objective: 'Checked candidate'},
            feedback: [{kind: 'review', decision: 'accept'}, {kind: 'review_superseded'}],
          },
        ],
      };
    assert.equal(name, 'owner_goal_view');
    return {tasks: [{id: taskId, lastIntegrationOperation: {id: 'fixture-operation', status: 'failed'}}]};
  };
  assert.equal(await runFirstTask({}, ['result', '--goal', goalId], {...io, invoke}), 0);
  assert.match(io.read(), /Review: awaiting a current review/);
  assert.match(io.read(), /Integration: last operation failed.*fixture-operation/);
});

test('first-task result identifies the saved delivery branch for each accepted commit', async () => {
  const goalId = 'fixture-goal',
    io = terminal();
  const task = (id, integration) => ({
    id,
    status: 'accepted',
    spec: {kind: 'coding', objective: id},
    integration,
  });
  const invoke = async (name, args) => {
    assert.equal(name, 'owner_goal_view');
    assert.equal(args.view, 'coding_result');
    return {
      id: goalId,
      status: 'completed',
      manifest: {objective: 'Find reviewed changes'},
      integration: {branch: 'legacy/landing', worktree: '/landing'},
      tasks: [
        task('current', {branch: 'reviewed/current', commit: 'a'.repeat(40), worktree: '/landing'}),
        task('legacy', {commit: 'b'.repeat(40), worktree: '/landing'}),
        task('unknown', {commit: 'c'.repeat(40), worktree: '/older'}),
      ],
    };
  };
  assert.equal(await runFirstTask({}, ['result', '--goal', goalId], {...io, invoke}), 0);
  const lines = io
    .read()
    .split('\n')
    .filter(line => /Integrated (branch|commit):/.test(line));
  assert.deepEqual(
    lines.map(line => line.trim()),
    [
      'Integrated branch: reviewed/current',
      'Integrated commit: ' + 'a'.repeat(40),
      'Integrated branch: legacy/landing',
      'Integrated commit: ' + 'b'.repeat(40),
      'Integrated commit: ' + 'c'.repeat(40),
    ],
  );
});

test('project result lookup preserves dirty checkouts and isolates deliveries before pagination', async t => {
  const f = await fixture(t);
  const a = await repository(f),
    b = await repository(f, {name: 'project2'});
  const seedGoal = (id, repo) =>
    f.c.store.put('goal', {
      id,
      manifest: {project: {repo}},
      integration: {branch: 'historic', worktree: '/saved'},
    });
  const deliver = (id, goalId, integration) =>
    f.c.store.put('task', {
      id,
      goalId,
      status: 'accepted',
      spec: {kind: 'coding', objective: 'Change ' + id},
      integration: {commit: 'a'.repeat(40), ...integration},
    });
  seedGoal('alpha', a.root);
  seedGoal('beta', b.root);
  deliver('first', 'alpha', {worktree: '/saved'});
  deliver('second', 'alpha', {worktree: '/unconfirmed'});
  for (let n = 0; n < 51; n++) deliver('alpha-' + n, 'alpha', {branch: 'landing-' + n});
  for (let n = 0; n < 55; n++) deliver('beta-' + n, 'beta', {branch: 'private-branch'});
  // Unreadable historical records carry no usable project binding and must not hide valid results.
  const damaged = f.c.store.db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)');
  damaged.run('goal', 'damaged-goal', '{');
  damaged.run('task', 'damaged-task', '{');
  await writeFile(path.join(a.root, 'my-note'), 'owner notes');
  const dirty = await a.git('status', '--porcelain');
  const alias = path.join(f.root, 'shortcut');
  await symlink(a.root, alias, 'dir');
  const page = await f.invoke('project_results', {repo: path.join(alias, 'src')});
  assert.equal(page.repo, a.root);
  assert.equal(page.deliveries.length, 50);
  assert.equal(page.deliveries[0].taskId, 'alpha-50');
  assert.equal(page.nextBeforeTaskId, 'alpha-1');
  assert.ok(!JSON.stringify(page).includes('private-branch'));
  const last = await f.invoke('project_results', {repo: a.root, beforeTaskId: page.nextBeforeTaskId});
  assert.deepEqual(
    last.deliveries.map(x => [x.taskId, x.branch]),
    [
      ['alpha-0', 'landing-0'],
      ['second', null],
      ['first', 'historic'],
    ],
  );
  assert.equal(last.nextBeforeTaskId, undefined);
  await assert.rejects(f.invoke('project_results', {repo: a.root, beforeTaskId: 'beta-4'}), /cursor/);
  const other = await repository(f, {name: 'empty-project'});
  assert.deepEqual((await f.invoke('project_results', {repo: other.root})).deliveries, []);
  const io = terminal();
  await runFirstTask(f.paths, ['result', '--repo', 'src', '--before', 'alpha-1'], {
    cwd: a.root,
    ...io,
    invoke: f.invoke,
  });
  assert.match(io.read(), /Integrated branch: historic/);
  assert.ok(!io.read().includes('private-branch'));
  assert.equal(await a.git('status', '--porcelain'), dirty);
  assert.equal(await readFile(path.join(a.root, 'my-note'), 'utf8'), 'owner notes');
  const bare = path.join(a.root, 'nested.git');
  await a.git('init', '--bare', bare);
  for (const repo of [
    'relative',
    f.root,
    path.join(a.root, 'src/export.mjs'),
    path.join(a.root, '.git'),
    bare,
    path.join(bare, 'objects'),
  ]) {
    await assert.rejects(f.invoke('project_results', {repo}), /Git/);
  }
});

test('project results verify canonical bindings and typed historical receipts before returning a page', async t => {
  const f = await fixture(t),
    a = await repository(f),
    b = await repository(f, {name: 'another'});
  const insert = f.c.store.db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)');
  const asGoal = (id, repo, integration = {}) => ({
    id,
    hash: 'fixture-hash',
    version: 1,
    status: 'completed',
    manifest: {project: {repo}},
    integration,
  });
  const asTask = (id, goalId, integration) => ({
    id,
    goalId,
    status: 'accepted',
    spec: {kind: 'coding', objective: id},
    integration: {commit: 'a'.repeat(40), ...integration},
  });
  f.c.store.put('goal', asGoal('a', a.root, {branch: 'valid/fallback', worktree: '/registered'}));
  f.c.store.put('goal', asGoal('b', b.root));
  f.c.store.put('goal', asGoal('invalid-path', a.root, {branch: 'wrong/fallback', worktree: true}));
  const wrongType = asTask('typed', 'invalid-path', {worktree: 1});
  const wrongBranch = asTask('typed-branch', 'a', {branch: ['untrusted']});
  for (const task of [asTask('old', 'a', {worktree: '/registered'}), wrongType, wrongBranch])
    f.c.store.put('task', task);
  const duplicate = (obj, key, first) =>
    JSON.stringify(obj).replace(
      JSON.stringify(key) + ':',
      JSON.stringify(key) + ':' + JSON.stringify(first) + ',' + JSON.stringify(key) + ':',
    );
  insert.run('goal', 'ambiguous', duplicate(asGoal('ambiguous', b.root), 'repo', a.root));
  f.c.store.put('task', asTask('private', 'ambiguous', {branch: 'another/private'}));
  // An incorrect embedded goal id must not seed the read cache for this project's actual goal.
  insert.run(
    'goal',
    'wrong-id',
    JSON.stringify(asGoal('a', a.root, {branch: 'another/private', worktree: '/registered'})),
  );
  f.c.store.put('task', asTask('wrong-id-task', 'wrong-id', {worktree: '/registered'}));
  insert.run('task', 'wrong-task-id', JSON.stringify(asTask('different', 'a', {branch: 'another/private'})));
  for (let n = 0; n < 55; n++) {
    const task = asTask('duplicate-' + n, 'b', {branch: 'another/private'});
    insert.run('task', task.id, duplicate(task, 'goalId', 'a'));
  }
  // Reject duplicate bindings in both directions, even when both values happen to agree.
  for (const [id, first, last] of [
    ['reverse', 'b', 'a'],
    ['same', 'a', 'a'],
  ]) {
    insert.run('task', id, duplicate(asTask(id, last, {branch: 'ambiguous'}), 'goalId', first));
  }
  insert.run(
    'goal',
    'duplicate-project',
    duplicate(asGoal('duplicate-project', a.root), 'project', {repo: a.root}),
  );
  f.c.store.put('task', asTask('duplicate-project-task', 'duplicate-project', {branch: 'ambiguous'}));
  const nul = String.fromCharCode(0) + 'trailing bytes';
  insert.run('goal', 'bad-json', JSON.stringify(asGoal('bad-json', a.root)) + nul);
  f.c.store.put('task', asTask('bad-goal', 'bad-json', {branch: 'invalid'}));
  insert.run('task', 'bad-task', JSON.stringify(asTask('bad-task', 'a', {branch: 'invalid'})) + nul);
  f.c.store.put('task', asTask('invalid-commit', 'a', {commit: {invalid: true}, branch: 'invalid'}));
  await assert.rejects(f.invoke('owner_action_context', {goalId: 'wrong-id'}), /goal identity/);
  await assert.rejects(
    f.invoke('owner_action_context', {goalId: 'a', taskId: 'wrong-task-id'}),
    /task identity/,
  );
  const result = await f.invoke('project_results', {repo: a.root});
  assert.deepEqual(
    result.deliveries.map(item => [item.taskId, item.branch]),
    [
      ['typed-branch', null],
      ['typed', null],
      ['old', 'valid/fallback'],
    ],
  );
  assert.equal(result.nextBeforeTaskId, undefined);
  for (const beforeTaskId of [
    'private',
    'wrong-id-task',
    'wrong-task-id',
    'duplicate-54',
    'reverse',
    'same',
    'duplicate-project-task',
    'bad-goal',
    'bad-task',
    'invalid-commit',
  ]) {
    await assert.rejects(f.invoke('project_results', {repo: a.root, beforeTaskId}), /cursor/);
  }
  const io = terminal();
  const invoke = async () => ({
    id: 'invalid-path',
    status: 'completed',
    manifest: {objective: 'Receipts'},
    integration: {branch: 'wrong/fallback', worktree: true},
    tasks: [wrongType, wrongBranch, asTask('invalid', 'invalid-path', {commit: {value: 'invalid'}})],
  });
  assert.equal(await runFirstTask({}, ['result', '--goal', 'invalid-path'], {...io, invoke}), 0);
  assert.doesNotMatch(io.read(), /Integrated branch:|Integrated commit: \[object Object\]/);
  assert.match(io.read(), /Integrated commit: a{40}/);
});

test('project lookup and explicit receipt reads agree on exact JSON keys and ambiguous records', async t => {
  const f = await fixture(t),
    a = await repository(f),
    b = await repository(f, {name: 'another'});
  const insert = f.c.store.db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)');
  const goal = (id, repo) => ({
    id,
    hash: 'saved',
    version: 1,
    status: 'completed',
    manifest: {objective: id, project: {repo}},
  });
  const task = (id, goalId) => ({
    id,
    goalId,
    status: 'accepted',
    spec: {kind: 'coding', objective: id},
    integration: {commit: 'c'.repeat(40), branch: 'landing/' + id},
  });
  f.c.store.put('goal', goal('a', a.root));
  f.c.store.put('goal', goal('b', b.root));
  const withEarlierKey = (text, key, before, value) =>
    text.replace(
      JSON.stringify(key) + ':',
      JSON.stringify(before) + ':' + JSON.stringify(value) + ',' + JSON.stringify(key) + ':',
    );
  const ambiguous = withEarlierKey(JSON.stringify(goal('ambiguous', a.root)), 'repo', 'repo', b.root);
  const shadow = withEarlierKey(ambiguous, 'manifest', 'manifest\u0000suffix', {project: {repo: a.root}});
  insert.run('goal', 'ambiguous', shadow);
  f.c.store.put('task', task('wrong-project', 'ambiguous'));
  insert.run('task', 'other', withEarlierKey(JSON.stringify(task('other', 'a')), 'goalId', 'goalId', 'b'));
  // These are distinct names, and historical formatting need not match the current serializer.
  const unique = task('unique', 'a');
  unique.spec.objective = 'Keep a:b, quotes "x:y", a backslash \\ and arrays [{nested:1}] intact.';
  unique.notes = [{'escaped:key': 'value:with:colons'}, {}];
  insert.run(
    'task',
    'unique',
    withEarlierKey(JSON.stringify(unique, null, 0), 'goalId', 'goalId\u0000suffix', 'b'),
  );
  // Extremely deep, valid metadata is unrelated to project binding.
  const deep = JSON.stringify(task('deep', 'a')).replace(
    '{"id"',
    '{"metadata":' + '['.repeat(1300) + '0' + ']'.repeat(1300) + ',"id"',
  );
  insert.run('task', 'deep', deep);
  insert.run(
    'task',
    'missing-spec',
    JSON.stringify({
      id: 'missing-spec',
      goalId: 'a',
      status: 'accepted',
      integration: {branch: 'invalid', commit: '123'},
    }),
  );
  const unfinished = {...task('unfinished', 'a'), status: 'queued'};
  f.c.store.put('task', unfinished);
  const page = await f.invoke('project_results', {repo: a.root});
  assert.deepEqual(
    page.deliveries.map(x => x.taskId),
    ['deep', 'unique'],
  );
  assert.equal(page.deliveries[1].objective, unique.spec.objective);
  const local = await f.invoke('owner_goal_view', {goalId: 'a', view: 'coding_result'});
  assert.deepEqual(
    local.tasks.map(x => x.id),
    ['unique', 'deep', 'unfinished'],
  );
  assert.deepEqual((await f.invoke('owner_action_context', {goalId: 'a', taskId: 'unique'})).delivery, {
    branch: unique.integration.branch,
    commit: unique.integration.commit,
  });
  await assert.rejects(f.invoke('owner_action_context', {goalId: 'a', taskId: 'other'}), /ambiguous/);
  await assert.rejects(
    f.invoke('owner_goal_view', {goalId: 'ambiguous', view: 'coding_result'}),
    /ambiguous/,
  );
  await assert.rejects(f.invoke('project_results', {repo: a.root, beforeTaskId: 'other'}), /cursor/);
  const io = terminal();
  assert.equal(await runFirstTask(f.paths, ['result', '--goal', 'a'], {...io, invoke: f.invoke}), 0);
  assert.match(io.read(), /Integrated branch: landing\/unique/);
  assert.doesNotMatch(
    io.read(),
    /landing\/other|landing\/wrong-project|landing\/unfinished|Integrated commit: 123/,
  );
});

test('saved receipts require usable IDs and repository bindings and tolerate malformed ancillary check data', async t => {
  const f = await fixture(t),
    repo = await repository(f);
  const goal = (id, project) => ({
    id,
    hash: 'saved',
    status: 'completed',
    version: 1,
    manifest: {objective: id, project},
  });
  const task = (id, goalId, details = {}) => ({
    id,
    goalId,
    status: 'accepted',
    spec: {kind: 'coding', objective: id},
    integration: {commit: 'c'.repeat(40), branch: 'landing/' + id},
    ...details,
  });
  f.c.store.put('goal', goal('valid', {repo: repo.root}));
  f.c.store.put('task', task('old', 'valid'));
  f.c.store.put('task', task('bad id', 'valid'));
  for (let n = 0; n < 50; n++) f.c.store.put('task', task('new-' + n, 'valid'));
  const page = await f.invoke('project_results', {repo: repo.root});
  assert.equal(page.nextBeforeTaskId, 'new-0');
  assert.deepEqual(
    (
      await f.invoke('project_results', {repo: repo.root, beforeTaskId: page.nextBeforeTaskId})
    ).deliveries.map(x => x.taskId),
    ['old'],
  );
  await assert.rejects(f.invoke('project_results', {repo: repo.root, beforeTaskId: 'bad id'}), /cursor/);
  const io = terminal();
  assert.equal(
    await runFirstTask(f.paths, ['result', '--before', page.nextBeforeTaskId], {
      cwd: repo.root,
      ...io,
      invoke: f.invoke,
    }),
    0,
  );
  assert.match(io.read(), /landing\/old/);
  for (const [id, project] of [
    ['missing', null],
    ['relative', {repo: 'relative'}],
    ['typed', {repo: {name: 'bad'}}],
  ]) {
    f.c.store.put('goal', goal(id, project));
    f.c.store.put('task', task(id + '-receipt', id));
    assert.equal(
      (await f.invoke('owner_action_context', {goalId: id, taskId: id + '-receipt'})).delivery,
      undefined,
    );
    const io = terminal();
    assert.equal(await runFirstTask(f.paths, ['result', '--goal', id], {...io, invoke: f.invoke}), 0);
    assert.ok(io.read().includes('Goal ID: ' + id));
    assert.doesNotMatch(io.read(), /Integrated (branch|commit):/);
  }
  const mixed = task('mixed', 'valid', {
    feedback: 'historical detail',
    checkpoint: {repairFailure: {checks: 'historical detail'}},
  });
  mixed.integration.checks = 'old format';
  f.c.store.put('task', mixed);
  const array = task('mixed-array', 'valid');
  array.integration.checks = [null, {id: 'unit', passed: true}];
  f.c.store.put('task', array);
  const checks = terminal();
  assert.equal(await runFirstTask(f.paths, ['result', '--goal', 'valid'], {...checks, invoke: f.invoke}), 0);
  assert.match(checks.read(), /Integrated branch: landing\/mixed/);
  assert.match(checks.read(), /Integration checks: unit passed/);
  assert.doesNotMatch(checks.read(), /landing\/bad id/);
});

test('a saved result command reopens the explicitly selected project from another directory', async t => {
  const f = await fixture(t),
    current = await repository(f),
    selected = await repository(f, {name: "John's invoices"});
  const io = terminal(answers());
  assert.equal(
    await runFirstTask(f.paths, ['--repo', selected.root], {cwd: current.root, ...io, invoke: f.invoke}),
    0,
  );
  const command = io
    .read()
    .split('\n')
    .find(line => line.startsWith('Find delivered changes from this project: '))
    .split(': ')[1];
  // Capture shell arguments without invoking any installed Mosaic or modifying either project.
  const args = execFileSync('/bin/sh', ['-c', 'mosaic() { printf "%s\\n" "$@"; }\n' + command], {
    cwd: current.root,
    encoding: 'utf8',
  })
    .trimEnd()
    .split('\n');
  assert.deepEqual(args, ['first-task', 'result', '--repo', selected.root]);
  const result = terminal();
  const invoke = async (name, {repo}) => {
    assert.equal(name, 'project_results');
    assert.equal(repo, selected.root);
    return {deliveries: []};
  };
  assert.equal(await runFirstTask(f.paths, args.slice(1), {cwd: current.root, ...result, invoke}), 0);
});

test('saved Git receipts retain valid commits and only name a valid known branch', async t => {
  const f = await fixture(t),
    project = await repository(f),
    sha = 'a'.repeat(40);
  const goal = (id, repo) => ({
    id,
    hash: 'h',
    version: 1,
    status: 'completed',
    manifest: {objective: id, project: {repo}},
    integration: {branch: 'older/valid', worktree: '/original'},
  });
  const task = (id, goalId, integration) => ({
    id,
    goalId,
    status: 'accepted',
    spec: {kind: 'coding', objective: id},
    integration,
  });
  f.c.store.put('goal', goal('good', project.root));
  f.c.store.put('goal', goal('alias', project.root + '/src/..'));
  f.c.store.put('task', task('alias-task', 'alias', {branch: 'fake', commit: sha}));
  f.c.store.put('task', task('historical', 'good', {commit: sha, worktree: '/unknown'}));
  f.c.store.put('task', task('bad-hash', 'good', {commit: 'not-a-git-commit', branch: 'wrong'}));
  f.c.store.put('task', task('null-oid', 'good', {commit: '0'.repeat(40), branch: 'wrong'}));
  const invalid = [
    '\n',
    'HEAD',
    '-dash',
    'topic..x',
    'topic/.hidden',
    'name.lock',
    'topic//sub',
    'topic/',
    'x@{y',
    'a:b',
    'a\\b',
    'bad name',
  ];
  for (const [i, branch] of invalid.entries())
    f.c.store.put('task', task('invalid-' + i, 'good', {branch, commit: sha}));
  const valid = ['topic/résumé', 'release/1.2', 'topic/tag]', 'topic/#22'];
  for (const [i, branch] of valid.entries())
    f.c.store.put('task', task('valid-' + i, 'good', {branch, commit: sha}));
  const page = await f.invoke('project_results', {repo: project.root});
  assert.deepEqual(
    page.deliveries.filter(x => x.branch !== null).map(x => x.branch),
    valid.toReversed(),
  );
  assert.equal(page.deliveries.length, invalid.length + valid.length + 1);
  for (const taskId of ['historical', 'invalid-0']) {
    assert.deepEqual((await f.invoke('owner_action_context', {goalId: 'good', taskId})).delivery, {
      branch: null,
      commit: sha,
    });
  }
  for (const taskId of ['bad-hash', 'null-oid']) {
    await assert.rejects(f.invoke('project_results', {repo: project.root, beforeTaskId: taskId}), /cursor/);
    assert.equal((await f.invoke('owner_action_context', {goalId: 'good', taskId})).delivery, undefined);
  }
  assert.equal(
    (await f.invoke('owner_action_context', {goalId: 'alias', taskId: 'alias-task'})).delivery,
    undefined,
  );
  const alias = terminal(),
    good = terminal();
  await runFirstTask(f.paths, ['result', '--goal', 'alias'], {...alias, invoke: f.invoke});
  assert.match(alias.read(), /Goal ID: alias/);
  assert.doesNotMatch(alias.read(), /Integrated (branch|commit):/);
  await runFirstTask(f.paths, ['result', '--goal', 'good'], {...good, invoke: f.invoke});
  assert.doesNotMatch(good.read(), /Integrated commit: (not-a-git-commit|0{40})|Integrated branch: $/mu);
});

test('compact goal inspection rejects ambiguous neighboring rows before its limit and suppresses aliased checkout receipts', async t => {
  const f = await fixture(t),
    project = await repository(f),
    other = await repository(f, {name: 'other'});
  const alias = path.join(f.root, 'selected-link');
  await symlink(project.root, alias, 'dir');
  const goal = (id, repo) => ({
    id,
    hash: 'h',
    version: 1,
    status: 'completed',
    manifest: {objective: id, project: {repo}},
  });
  const task = (id, goalId) => ({
    id,
    goalId,
    status: 'accepted',
    spec: {kind: 'coding', objective: id},
    integration: {commit: 'a'.repeat(40), branch: 'saved/' + id},
  });
  const insert = f.c.store.db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)');
  for (const [id, repo] of [
    ['a', project.root],
    ['b', other.root],
    ['alias', alias],
    ['missing', path.join(project.root, 'gone')],
  ])
    f.c.store.put('goal', goal(id, repo));
  for (let n = 0; n < 105; n++) {
    const row = task('neighbor-' + n, 'b');
    insert.run('task', row.id, JSON.stringify(row).replace('"goalId":"b"', '"goalId":"a","goalId":"b"'));
  }
  const good = task('visible', 'a');
  f.c.store.put('task', good);
  const aliasTask = task('alias-task', 'alias');
  f.c.store.put('task', aliasTask);
  const old = task('archived-task', 'missing');
  f.c.store.put('task', old);
  const op = {id: 'real-op', name: 'task_integrate', status: 'completed', taskId: 'visible'};
  f.c.store.put('operation', op);
  insert.run('operation', 'unreadable', '{');
  insert.run(
    'operation',
    'foreign-op',
    JSON.stringify({...op, id: 'foreign-op'}).replace(
      '"taskId":"visible"',
      '"taskId":"visible","taskId":"neighbor-1"',
    ),
  );
  const compact = await f.invoke('owner_goal_view', {goalId: 'a'});
  assert.equal(compact.overflow, false);
  assert.deepEqual(
    compact.tasks.map(row => row.id),
    ['visible'],
  );
  assert.deepEqual(compact.tasks[0].integration, good.integration);
  assert.deepEqual(compact.tasks[0].lastIntegrationOperation, {id: op.id, status: op.status});
  assert.deepEqual(
    (await f.invoke('owner_goal_view', {goalId: 'a', view: 'coding_result'})).tasks.map(row => row.id),
    ['visible'],
  );
  assert.deepEqual(
    (await f.invoke('project_results', {repo: alias})).deliveries.map(row => row.taskId),
    ['visible'],
  );
  assert.equal(
    (await f.invoke('owner_action_context', {goalId: 'alias', taskId: aliasTask.id})).delivery,
    undefined,
  );
  assert.equal((await f.invoke('owner_goal_view', {goalId: 'alias'})).tasks[0].integration, null);
  const io = terminal();
  await runFirstTask(f.paths, ['result', '--goal', 'alias'], {...io, invoke: f.invoke});
  assert.match(io.read(), /Goal ID: alias/);
  assert.doesNotMatch(io.read(), /Integrated (branch|commit):/);
  assert.deepEqual(
    (await f.invoke('owner_action_context', {goalId: 'missing', taskId: old.id})).delivery,
    old.integration,
  );
});

test('coding result returns validated receipts and keeps the proven commit when a branch is unavailable', async t => {
  const f = await fixture(t),
    project = await repository(f);
  const id = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
    registered = 'orchestrator/' + id,
    root = '/registered',
    sha = 'a'.repeat(40);
  f.c.store.put('goal', {
    id,
    hash: 'h',
    version: 1,
    status: 'active',
    deadline: 5000,
    manifest: {
      mode: {id: 'codex_only', version: 1},
      capabilities: [],
      environment: 'fixture',
      objective: 'Actual persisted receipt shapes',
      project: {repo: project.root},
    },
    integration: {worktree: root, branch: registered},
  });
  const task = (name, integration) => ({
    id: name,
    goalId: id,
    hash: 'task-' + name,
    goalVersion: 1,
    attempts: 1,
    reviews: 1,
    deadline: 5000,
    result: {summary: name},
    status: 'accepted',
    spec: {kind: 'coding', objective: name},
    integration,
  });
  f.c.store.put(
    'task',
    task('native', {commit: sha, branch: registered, worktree: root, checks: [{id: 'unit', passed: true}]}),
  );
  f.c.store.put('task', task('legacy', {commit: sha, worktree: root}));
  f.c.store.put('task', task('unbound', {commit: sha, worktree: '/elsewhere'}));
  f.c.store.put('task', task('invalid', {commit: 'not-an-object-id', branch: 'foo..bar'}));
  const hidden = 'release' + String.fromCodePoint(0x202e) + 'fix';
  f.c.store.put('task', task('undisplayable', {commit: sha, worktree: root, branch: hidden}));
  const finalized = await f.invoke('goal_finalize', {
    goalId: id,
    summary: 'Record the saved deliveries.',
    idempotencyKey: 'finalize-delivery-output',
  });
  assert.equal(
    finalized.receipt.tasks.find(row => row.id === 'invalid').integration.commit,
    'not-an-object-id',
  );
  const result = await f.invoke('owner_goal_view', {goalId: id, view: 'coding_result'});
  assert.equal(Object.hasOwn(result, 'receipt'), false);
  assert.equal(Object.hasOwn(result, 'receiptHash'), false);
  assert.ok(!JSON.stringify(result).includes('not-an-object-id'));
  assert.ok(!JSON.stringify(result).includes(hidden));
  const inspected = await f.invoke('goal_get', {goalId: id});
  assert.equal(inspected.receiptHash, finalized.receiptHash);
  assert.deepEqual(inspected.receipt, finalized.receipt);
  const receipts = Object.fromEntries(result.tasks.map(row => [row.id, row.integration]));
  assert.deepEqual(receipts.native, {
    commit: sha,
    branch: registered,
    worktree: root,
    checks: [{id: 'unit', passed: true}],
  });
  assert.equal(receipts.legacy.branch, registered);
  assert.equal(receipts.unbound.branch, null);
  assert.equal(receipts.invalid, undefined);
  assert.deepEqual(receipts.undisplayable, {commit: sha, worktree: root, branch: null});
  const projectPage = await f.invoke('project_results', {repo: project.root});
  const compact = await f.invoke('owner_goal_view', {goalId: id});
  assert.equal(projectPage.deliveries.find(row => row.taskId === 'undisplayable').branch, null);
  assert.deepEqual(compact.tasks.find(row => row.id === 'undisplayable').integration, {commit: sha});
  assert.deepEqual((await f.invoke('owner_action_context', {goalId: id, taskId: 'undisplayable'})).delivery, {
    commit: sha,
    branch: null,
  });
  for (const args of [['result'], ['result', '--goal', id]]) {
    const io = terminal();
    await runFirstTask(f.paths, args, {cwd: project.root, ...io, invoke: f.invoke});
    assert.ok(io.read().includes(sha));
    assert.ok(!io.read().includes(hidden));
    assert.ok(!io.read().includes('release fix'));
    assert.equal(
      io
        .read()
        .split('\n')
        .filter(line => line.includes('Integrated branch:')).length,
      2,
    );
  }
});

test('demo records real fixture checks, reviews and commits in its own store and can be revisited', async t => {
  const f = await fixture(t);
  const io = terminal();
  const unexpected = () => {
    throw Error('Demo accessed live configuration or coordinator');
  };
  assert.equal(
    await runFirstTask(f.paths, ['--demo'], {
      ...io,
      cwd: f.root,
      demoParent: f.root,
      invoke: unexpected,
      loadSettings: unexpected,
    }),
    0,
  );
  assert.match(io.read(), /scripted demo/i);
  assert.match(io.read(), /no live providers/i);
  assert.match(io.read(), /Goal ID: [a-z0-9-]+ · Complete/);
  assert.doesNotMatch(io.read(), / · (blocked|queued)/);
  assert.match(io.read(), /Candidate checks.*verify.*passed/i);
  assert.match(io.read(), /Review.*accepted/i);
  assert.match(io.read(), /Candidate commit.*[0-9a-f]{40}/i);
  assert.match(io.read(), /Integrated commit.*[0-9a-f]{40}/i);
  const match = /mosaic first-task result --goal (\S+) --demo-run (\S+)/.exec(io.read());
  assert.ok(match, io.read());
  const integrated = /Integrated commit.*?([0-9a-f]{40})/i.exec(io.read())[1];
  const demoRepo = path.join(f.root, 'mosaic-first-task-' + match[2], 'repo');
  const branch = /Integrated branch: (.+)/.exec(io.read())[1];
  assert.equal(await git(demoRepo, 'rev-parse', 'refs/heads/' + branch), integrated);
  assert.equal(
    await git(demoRepo, 'show', '-s', '--format=%an <%ae>', integrated),
    'Fixture <fixture@example.invalid>',
  );
  const result = terminal();
  assert.equal(
    await runFirstTask(f.paths, ['result', '--goal', match[1], '--demo-run', match[2]], {
      ...result,
      demoParent: f.root,
      invoke: unexpected,
      loadSettings: unexpected,
    }),
    0,
  );
  assert.match(result.read(), /Integrated commit.*[0-9a-f]{40}/i);
  assert.ok(result.read().includes('Integrated branch: ' + branch));
  assert.match(result.read(), /Goal ID: [a-z0-9-]+ · Complete/);
  assert.deepEqual(f.c.store.all('goal'), []);
});

test('preset worker, literal checks and overnight preflight are recorded only in the approved draft details', async t => {
  const f = await fixture(t, [profile('default-worker'), profile('project-worker')]);
  const repo = await repository(f);
  const io = terminal();
  const input = Readable.from([
    'overnight-review\nAdd CSV export\nEvery row is exported\nsrc/, checks/\nsrc/\n',
    '[["node","--check","checks/verify.mjs"],["node","checks/verify.mjs"]]\ncheck-1\ncheck-2\ny\n',
  ]);
  const before = await readFile(f.paths.config);
  assert.equal(
    await runFirstTask(f.paths, [repo.root], {
      input,
      output: io.output,
      invoke: f.invoke,
      readPreset: async requestedRepo => {
        assert.equal(requestedRepo, repo.root);
        return {
          mode: 'overnight_review',
          workerId: 'project-worker',
          checks: [{id: 'old-check', definitionHash: 'a'.repeat(64)}],
        };
      },
    }),
    0,
  );
  const [goal] = f.c.store.all('goal');
  assert.equal(goal.status, 'draft');
  assert.equal(goal.manifest.mode.id, 'overnight_review');
  assert.equal(goal.manifest.mode.version, 2);
  assert.equal(goal.manifest.reviewPolicy.source, 'host');
  assert.equal(goal.manifest.limits.reviewAgentRuns, 1);
  assert.equal(goal.manifest.providerPolicy.defaultWorkerId, 'project-worker');
  assert.equal(goal.manifest.providerPolicy.plannerWorkerId, 'default-worker');
  assert.equal(goal.manifest.routingPolicy.defaultWorkerId, 'project-worker');
  assert.deepEqual(goal.manifest.overnightPolicy.preflightCheckIds, ['check-1']);
  assert.deepEqual(goal.manifest.overnightPolicy.finalOnlyCheckIds, ['check-2']);
  assert.deepEqual(
    goal.manifest.project.checks.map(check => check.id),
    ['check-1', 'check-2'],
  );
  assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
  assert.match(io.read(), /Saved protected check suggestions: old-check/);
  assert.doesNotMatch(io.read(), /a{64}/);
  assert.match(io.read(), /before running overnight_preflight/);
  assert.match(io.read(), /let the coordinator's overnight planner/);
  assert.deepEqual(await readFile(f.paths.config), before);
  await assert.rejects(access(repo.marker), {code: 'ENOENT'});
});

test('another guided run prepares against the new committed base instead of replaying an older draft', async t => {
  const f = await fixture(t);
  const repo = await repository(f);
  assert.equal(await runFirstTask(f.paths, [repo.root], {...terminal(answers()), invoke: f.invoke}), 0);
  await repo.git('commit', '--allow-empty', '-m', 'Advance baseline');
  const newBase = await repo.git('rev-parse', 'HEAD');
  assert.equal(await runFirstTask(f.paths, [repo.root], {...terminal(answers()), invoke: f.invoke}), 0);
  assert.deepEqual(
    f.c.store.all('goal').map(goal => goal.manifest.project.baseCommit),
    [repo.baseCommit, newBase],
  );
});

test('the package source closure includes the scripted demo runner', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const sources = await sourceClosure(root, ['src/beta/first-task.mjs']);
  assert.ok(sources.includes('src/harness/outcomes/demo.mjs'));
});

for (const [mode, reviewerRuns] of [
  ['collaborative', 1],
  ['deepseek_only', 0],
]) {
  test(`guided ${mode} budgets match the saved review policy`, async t => {
    const f = await fixture(t, [profile('default-worker')]);
    const repo = await repository(f);
    const prompts = [mode, ...answers().slice(1)];
    const io = terminal(prompts);
    assert.equal(await runFirstTask(f.paths, [repo.root], {...io, invoke: f.invoke}), 0);
    const [goal] = f.c.store.all('goal');
    assert.equal(goal.manifest.limits.reviewAgentRuns, reviewerRuns);
    assert.equal(goal.manifest.limits.taskLimits.coding.reviews, reviewerRuns);
    assert.equal(goal.manifest.reviewPolicy?.source, reviewerRuns ? 'host' : undefined);
    assert.match(
      io.read(),
      reviewerRuns ? /run one coding assignment/ : /let the coordinator's API-worker planner/,
    );
    assert.equal(/interactive Cursor chat that can ask for tool approval/.test(io.read()), !!reviewerRuns);
    assert.deepEqual(f.calls, ['assignment_prepare', 'goal_get']);
  });
}
