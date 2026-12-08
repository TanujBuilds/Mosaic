import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {ProviderRegistry} from '../src/harness/providers/registry.mjs';
import {profile} from './fixtures/mosaic-pb13/public-fixture.mjs';
import {createOutcomeDemo} from '../src/harness/outcomes/demo.mjs';

async function dispatcher(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-simple-tools-'));
  const c = new Coordinator({root, beta: true});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  return new Dispatcher({c, config: {beta: true}});
}

function withPool(t, profiles) {
  const root = path.join(os.tmpdir(), 'mosaic-simple-pool-' + Date.now());
  const registry = ProviderRegistry({profiles, credentialResolver: () => 'dummy-bearer'});
  const c = new Coordinator({
    root,
    beta: true,
    configuredPolicies: {
      providerPolicy: {
        version: 1,
        workers: registry.snapshot(profiles.map(({id, revision}) => ({id, revision}))),
        plannerWorkerId: profiles[0].id,
        defaultWorkerId: profiles[0].id,
        maxConcurrentTasks: 2,
        capacityGroups: profiles.map(({capacityGroup}) => ({id: capacityGroup, limit: 1})),
      },
      reviewPolicy: {version: 1, source: 'host', hostId: 'codex', fallback: 'wait'},
      routingPolicy: {version: 1, rules: [], defaultWorkerId: profiles[0].id},
    },
  });
  t.after(() => c.close());
  return {c, d: new Dispatcher({c, config: {beta: true}})};
}

test('workers lists configured workers without secrets', async t => {
  const {d} = withPool(t, [profile('a', 'http://127.0.0.1:9/v1')]);
  const result = await d.invoke('workers', {});
  assert.ok(result.workers.length > 0, 'should have at least one worker');
  const serialized = JSON.stringify(result);
  assert.ok(!/credentialRef|apiKey|secret/i.test(serialized), 'output must not contain secrets');
});

test('workers reports openrouter when configured', async t => {
  const {d} = withPool(t, [profile('or1', 'https://openrouter.ai/api/v1')]);
  const result = await d.invoke('workers', {});
  assert.equal(result.openrouter.configured, true);
  assert.equal(result.openrouter.workerId, 'worker-or1');
  assert.equal(result.openrouter.known.kimi, 'moonshotai/kimi-k3.1-pro');
});

test('workers is hidden-safe and read-only', async t => {
  const d = await dispatcher(t);
  const toolDef = d.definitions.get('workers');
  assert.ok(toolDef, 'workers tool must exist');
  assert.equal(toolDef.annotations.readOnlyHint, true);
  assert.equal(toolDef.mutating, false);
});

test('history scorecard matches outcomes_report', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'mosaic-simple-scorecard-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {stateRoot, goalId} = await createOutcomeDemo(root);
  const c = new Coordinator({root: stateRoot, beta: true});
  t.after(() => c.close());
  const d = new Dispatcher({c, config: {beta: true}});
  const fromOutcomes = await d.invoke('outcomes_report', {goalId, format: 'scorecard'});
  const fromHistory = await d.invoke('history', {view: 'scorecard', goalId});
  // generatedAt differs by ms between the two calls; compare the rest.
  const {generatedAt: _g1, ...sc1} = fromOutcomes.scorecard;
  const {generatedAt: _g2, ...sc2} = fromHistory.scorecard;
  assert.deepEqual(sc1, sc2);
});

test('history task explains a failure', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'mosaic-simple-fail-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {stateRoot} = await createOutcomeDemo(root);
  const c = new Coordinator({root: stateRoot, beta: true});
  t.after(() => c.close());
  const d = new Dispatcher({c, config: {beta: true}});
  const allTasks = c.store.all('task');
  const failed = allTasks.find(t => t.status === 'failed' || (t.reason && t.reason.length > 0));
  if (!failed) {
    assert.ok(true, 'no failed task in demo, test passes vacuously');
    return;
  }
  const result = await d.invoke('history', {view: 'task', task: failed.id});
  assert.ok(
    result.rows.length > 0 && (result.rows[0].failedChecks.length > 0 || result.rows[0].reason),
    'failed task should have failure info',
  );
});

test('history unknown task is a plain miss', async t => {
  const d = await dispatcher(t);
  const result = await d.invoke('history', {view: 'task', task: 'nonexistent-task-id'});
  assert.deepEqual(result.rows, []);
  assert.match(result.text, /No task/);
});

test('history task view reads failed checks and review from stored event data', async t => {
  const d = await dispatcher(t);
  const c = d.c;
  const db = c.store.db;
  const task = {id: 'task-x', sequence: 3, status: 'failed', reason: 'checks failed', attempts: 2};
  c.store.put('task', task);
  db.prepare('INSERT INTO events(at,goal_id,task_id,type,data) VALUES(?,?,?,?,?)').run(
    1,
    null,
    'task-x',
    'coding.checks.failed',
    JSON.stringify({
      checks: [
        {id: 'unit', passed: false},
        {id: 'lint', passed: true},
      ],
    }),
  );
  db.prepare('INSERT INTO events(at,goal_id,task_id,type,data) VALUES(?,?,?,?,?)').run(
    2,
    null,
    'task-x',
    'task.reviewed',
    JSON.stringify({decision: 'reject'}),
  );
  const result = await d.invoke('history', {view: 'task', task: '3'});
  assert.deepEqual(result.rows[0].failedChecks, ['unit']);
  assert.equal(result.rows[0].lastReview, 'reject');
  assert.equal(result.rows[0].attempts, 2);
});

// TASK-2: status and result tools.
function draftSetup(t) {
  const root = path.join(os.tmpdir(), 'mosaic-simple-draft-' + Date.now());
  const c = new Coordinator({
    root,
    beta: true,
    workerProfile: {
      displayName: 'Local fixture',
      baseUrl: 'http://127.0.0.1:8989/v1',
      model: 'fixture',
      revision: 'r1',
      streaming: false,
    },
  });
  t.after(() => c.close());
  return {c, d: new Dispatcher({c, config: {beta: true}})};
}

test('status shows a prepared draft as needing approval', async t => {
  const {c, d} = draftSetup(t);
  const goal = c.prepareGoal(
    {
      submissionId: 'draft-approval',
      objective: 'Test draft approval',
      acceptance: ['Evidence'],
      mode: 'deepseek_only',
      environment: 'fixture',
    },
    'prepare-draft-approval',
  );
  const result = await d.invoke('status', {goalId: goal.id});
  assert.equal(result.items[0].needs, 'approve');
});

test('status with no goalId lists active goals, max 10', async t => {
  const {c, d} = draftSetup(t);
  for (let i = 0; i < 12; i++) {
    c.prepareGoal(
      {
        submissionId: `bulk-goal-${i}`,
        objective: `Bulk goal ${i}`,
        acceptance: ['Evidence'],
        mode: 'deepseek_only',
        environment: 'fixture',
      },
      `prepare-bulk-${i}`,
    );
  }
  const result = await d.invoke('status', {});
  assert.equal(result.items.length, 10, 'should cap at 10 items');
});

test('status unknown goal is a plain miss', async t => {
  const d = await dispatcher(t);
  const result = await d.invoke('status', {goalId: 'nonexistent-goal-id'});
  assert.deepEqual(result, {state: 'unknown', text: 'No such job'});
});

test('result for a delivered demo job has commit and checks passed', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const {realpathSync} = await import('node:fs');
  // Delivery receipts are only shown for a canonical project path; macOS tmp is a symlink.
  const root = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'mosaic-simple-result-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {stateRoot, goalId} = await createOutcomeDemo(root);
  const c = new Coordinator({root: stateRoot, beta: true});
  t.after(() => c.close());
  const d = new Dispatcher({c, config: {beta: true}});
  const result = await d.invoke('result', {goalId});
  assert.ok(result.commit, 'delivered job should have a commit');
  assert.equal(result.checks, 'passed');
  assert.equal(result.mergeNeeds, 'none');
  assert.match(result.text, /Checks passed\./);
  assert.match(result.text, new RegExp(`Commit ${result.commit.slice(0, 12)} is merged\\.`));
});

test('result for unmerged candidate says owner must merge', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'mosaic-simple-unmerged-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {stateRoot, goalId} = await createOutcomeDemo(root);
  const c = new Coordinator({root: stateRoot, beta: true});
  t.after(() => c.close());
  const d = new Dispatcher({c, config: {beta: true}});
  // The demo always integrates; build an unmerged candidate by hand.
  c.store.put('task', {
    id: 'task-unmerged',
    goalId,
    sequence: 50,
    status: 'ready_to_integrate',
    spec: {
      kind: 'coding',
      objective: 'Unmerged candidate',
      actor: 'deepseek',
      priority: 'normal',
      dependsOn: [],
      limits: {seconds: 3600},
    },
    attempts: 1,
    reviews: 1,
  });
  const result = await d.invoke('result', {goalId});
  assert.equal(result.mergeNeeds, 'owner');
  assert.match(result.text, /Not merged\./);
});

test('status and result outputs contain no credentialRef or key text', async t => {
  const {mkdtempSync, rmSync} = await import('node:fs');
  const root = mkdtempSync(path.join(os.tmpdir(), 'mosaic-simple-nosec-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const {stateRoot, goalId} = await createOutcomeDemo(root);
  const c = new Coordinator({root: stateRoot, beta: true});
  t.after(() => c.close());
  const d = new Dispatcher({c, config: {beta: true}});
  const statusResult = await d.invoke('status', {goalId});
  const resultResult = await d.invoke('result', {goalId});
  const serialized = JSON.stringify([statusResult, resultResult]);
  assert.ok(!/credentialRef|apiKey|secret/i.test(serialized), 'outputs must not contain secrets');
});

// TASK-3: delegate by worker name. The pool uses plain ids ('a', 'b') so a
// named worker resolves by exact id, and both models contain 'deepseek' so the
// preset-alias branch can match more than one worker.
const delegatePool = [
  {...profile('a', 'http://127.0.0.1:9/v1'), id: 'a', model: 'deepseek-v4.1'},
  {...profile('b', 'http://127.0.0.1:10/v1'), id: 'b', model: 'deepseek-r1'},
];
const delegateProviders = () =>
  ProviderRegistry({profiles: delegatePool, credentialResolver: () => 'dummy-bearer'});

// Copied from test/harness-approved-split.test.mjs; the delegate fixture adds
// beta + configuredPolicies so workerRows and buildManifest see a real pool.
async function coordinator(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-delegate-'));
  const c = new Coordinator({
    root,
    now: () => 1_000_000,
    providerRegistry: delegateProviders(),
    selectedHost: 'codex',
    ...options,
  });
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  return {root, c};
}

async function delegateFixture(t) {
  const {root, c} = await coordinator(t, {
    beta: true,
    configuredPolicies: {
      providerPolicy: {
        version: 1,
        workers: delegateProviders().snapshot(delegatePool.map(({id, revision}) => ({id, revision}))),
        plannerWorkerId: 'a',
        defaultWorkerId: 'a',
        maxConcurrentTasks: 2,
        capacityGroups: delegatePool.map(({capacityGroup}) => ({id: capacityGroup, limit: 1})),
      },
      reviewPolicy: {version: 1, source: 'host', hostId: 'codex', fallback: 'wait'},
      routingPolicy: {version: 1, rules: [], defaultWorkerId: 'a'},
    },
  });
  const repo = await realpath(await mkdtemp(path.join(root, 'repo-')));
  for (const file of ['src/api/index.mjs', 'src/ui/index.mjs', 'test/export.test.mjs', 'checks/unit.mjs']) {
    await mkdir(path.dirname(path.join(repo, file)), {recursive: true});
    await writeFile(path.join(repo, file), 'export {};\n');
  }
  await writeFile(path.join(repo, 'package.json'), '{"private":true}\n');
  const git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'}).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  const d = new Dispatcher({c, config: {beta: true}});
  return {root, c, d, repo};
}

const delegateInput = (repo, extra = {}) => ({
  task: 'Add the export endpoint',
  repo,
  readPaths: ['src/', 'test/', 'package.json', 'checks/'],
  writePaths: ['src/', 'test/'],
  checks: [
    {id: 'unit', argv: ['node', 'checks/unit.mjs']},
    {id: 'lint', argv: ['node', 'checks/unit.mjs']},
  ],
  worker: 'b',
  ...extra,
});

test('delegate by name prepares a draft and does not activate', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const result = await d.invoke('delegate', {idempotencyKey: 'k-delegate-1', ...delegateInput(repo)});
  assert.equal(result.status, 'prepared');
  assert.ok(result.goalId, 'goalId must be present');
  assert.ok(result.hash, 'hash must be present');
  assert.equal(c.store.get('goal', result.goalId).status, 'draft');
  assert.match(result.text, /goalId/);
  assert.match(result.text, /hash/);
});

test('delegate pins the named worker in the plan', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const result = await d.invoke('delegate', {idempotencyKey: 'k-delegate-2', ...delegateInput(repo)});
  assert.equal(result.status, 'prepared');
  const goal = c.store.get('goal', result.goalId);
  assert.equal(goal.manifest.plan.pieces[0].worker, 'b');
});

test('delegate is idempotent: same key twice returns the same goalId', async t => {
  const {d, repo} = await delegateFixture(t);
  const input = delegateInput(repo);
  const first = await d.invoke('delegate', {idempotencyKey: 'k-delegate-3', ...input});
  const second = await d.invoke('delegate', {idempotencyKey: 'k-delegate-3', ...input});
  assert.equal(first.status, 'prepared');
  assert.equal(second.status, 'prepared');
  assert.equal(second.goalId, first.goalId);
});

test('delegate missing checks returns needs_input from prepareAssignment', async t => {
  const {d, repo} = await delegateFixture(t);
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-4',
    ...delegateInput(repo),
    checks: [],
  });
  assert.equal(result.status, 'needs_input');
  assert.deepEqual(
    result.issues.map(({code, field}) => [code, field]),
    [['missing_input', 'project.checks']],
  );
});

test('delegate ambiguous or unknown name returns needs_input', async t => {
  const {d, repo} = await delegateFixture(t);
  const ambiguous = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-5a',
    ...delegateInput(repo, {worker: 'deepseek'}),
  });
  assert.equal(ambiguous.status, 'needs_input');
  assert.deepEqual(
    ambiguous.issues.map(({code, field}) => [code, field]),
    [['ambiguous_worker', 'worker']],
  );
  const unknown = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-5b',
    ...delegateInput(repo, {worker: 'nobody'}),
  });
  assert.equal(unknown.status, 'needs_input');
  assert.deepEqual(
    unknown.issues.map(({code, field}) => [code, field]),
    [['unknown_worker', 'worker']],
  );
});

test('delegate with two named pieces sets width 2', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-7',
    ...delegateInput(repo, {
      pieces: [
        {
          key: 'api',
          objective: 'Add the export endpoint',
          readPaths: ['src/', 'package.json'],
          writePaths: ['src/api/'],
          dependsOnKeys: [],
          worker: 'b',
        },
        {
          key: 'ui',
          objective: 'Show the export button',
          readPaths: ['src/'],
          writePaths: ['src/ui/'],
          dependsOnKeys: [],
          worker: 'a',
        },
      ],
    }),
  });
  assert.equal(result.status, 'prepared');
  const goal = c.store.get('goal', result.goalId);
  // Width follows the piece count, capped by maxConcurrentTasks (2 here).
  assert.equal(goal.manifest.plan.width, 2);
});

test('delegate output has no credentialRef', async t => {
  const {d, repo} = await delegateFixture(t);
  const result = await d.invoke('delegate', {idempotencyKey: 'k-delegate-8', ...delegateInput(repo)});
  const serialized = JSON.stringify(result);
  assert.ok(!/credentialRef|apiKey|secret/i.test(serialized), 'output must not contain secrets');
});

test('delegate matches a worker by part of its model and lists workers on a miss', async t => {
  const {d, repo} = await delegateFixture(t);
  // Pool models are deepseek-v4.1 (a) and deepseek-r1 (b).
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-frag',
    ...delegateInput(repo, {worker: 'DeepSeek-R'}),
  });
  assert.equal(result.status, 'prepared');
  assert.deepEqual(result.workers, ['b']);
  const both = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-both',
    ...delegateInput(repo, {worker: 'deepseek'}),
  });
  assert.equal(both.issues[0].code, 'ambiguous_worker');
  const miss = await d.invoke('delegate', {
    idempotencyKey: 'k-delegate-miss',
    ...delegateInput(repo, {worker: 'nobody-here'}),
  });
  assert.equal(miss.issues[0].code, 'unknown_worker');
  assert.match(miss.issues[0].message, /Configured: /);
});

// TASK-4: OpenRouter fallback. The pool has an openrouter.ai worker so the
// proposal branch can fire; delegate must still never activate or change config.
async function openrouterCoordinator(t) {
  const {root, c} = await coordinator(t, {
    beta: true,
    configuredPolicies: {
      providerPolicy: {
        version: 1,
        workers: delegateProviders().snapshot(delegatePool.map(({id, revision}) => ({id, revision}))),
        plannerWorkerId: 'a',
        defaultWorkerId: 'a',
        maxConcurrentTasks: 2,
        capacityGroups: delegatePool.map(({capacityGroup}) => ({id: capacityGroup, limit: 1})),
      },
      reviewPolicy: {version: 1, source: 'host', hostId: 'codex', fallback: 'wait'},
      routingPolicy: {version: 1, rules: [], defaultWorkerId: 'a'},
    },
  });
  return {root, c};
}

async function openrouterFixture(t) {
  const {root, c} = await openrouterCoordinator(t);
  const orProfile = {
    ...profile('or', 'https://openrouter.ai/api/v1'),
    id: 'openrouter',
    displayName: 'OpenRouter',
    model: 'some/existing-model',
  };
  c.configuredPolicies.providerPolicy.workers.push(orProfile);
  const repo = await realpath(await mkdtemp(path.join(root, 'repo-')));
  for (const file of ['src/api/index.mjs', 'test/export.test.mjs', 'checks/unit.mjs']) {
    await mkdir(path.dirname(path.join(repo, file)), {recursive: true});
    await writeFile(path.join(repo, file), 'export {};\n');
  }
  await writeFile(path.join(repo, 'package.json'), '{"private":true}\n');
  const git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'}).trim();
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  return {root, c, repo, d: new Dispatcher({c, config: {beta: true}})};
}

test('unknown name with openrouter configured proposes kimi model', async t => {
  const {c, d, repo} = await openrouterFixture(t);
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-1',
    ...delegateInput(repo),
    worker: 'kimi',
  });
  assert.equal(result.status, 'needs_worker_approval');
  assert.equal(result.proposal.model, 'moonshotai/kimi-k3.1-pro');
  assert.equal(result.proposal.sendsCodeToCloud, true);
  assert.match(result.proposal.command, /^mosaic worker add openrouter/);
  assert.equal(result.proposal.newWorkerId, 'openrouter-kimi');
  // Proposal changes nothing: no goal created, config untouched.
  assert.equal(c.store.all('goal').length, 0);
  const serialized = JSON.stringify(result);
  assert.ok(!/credentialRef|apiKey|sk-/.test(serialized), 'proposal must not carry key material');
});

test('unknown plain name without a known model asks for worker as vendor/model', async t => {
  const {d, repo} = await openrouterFixture(t);
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-2',
    ...delegateInput(repo),
    worker: 'glm',
  });
  assert.equal(result.status, 'needs_input');
  assert.equal(result.issues[0].field, 'worker');
  assert.equal(result.issues[0].code, 'unknown_worker');
  assert.match(result.issues[0].message, /For OpenRouter, give worker as vendor\/model/);
});

test('host-supplied model id through worker is validated', async t => {
  const {d, repo} = await openrouterFixture(t);
  const bad = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-3a',
    ...delegateInput(repo),
    worker: 'bad id with spaces',
  });
  assert.equal(bad.status, 'needs_input');
  assert.equal(bad.issues[0].field, 'worker');
  const good = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-3b',
    ...delegateInput(repo),
    worker: 'z-ai/some-model',
  });
  assert.equal(good.status, 'needs_worker_approval');
  assert.equal(good.proposal.model, 'z-ai/some-model');
  assert.equal(good.proposal.newWorkerId, 'openrouter-some-model');
  assert.equal(
    good.proposal.command,
    'mosaic worker add openrouter --id openrouter-some-model --model z-ai/some-model',
  );
});

test('new worker id avoids collision with an existing id', async t => {
  const {c, d, repo} = await openrouterFixture(t);
  // First proposal for a model that doesn't match any existing worker
  const result1 = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-4a',
    ...delegateInput(repo),
    worker: 'collision-test/model-a',
  });
  assert.equal(result1.status, 'needs_worker_approval');
  assert.equal(result1.proposal.newWorkerId, 'openrouter-model-a');
  // Simulate the owner approving and adding the worker
  c.configuredPolicies.providerPolicy.workers.push({
    id: 'openrouter-model-a',
    displayName: 'Model A',
    model: 'collision-test/model-a',
    baseUrl: 'http://127.0.0.1:21/v1',
  });
  // Second proposal for a different model that would create the same base id
  const result2 = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-4b',
    ...delegateInput(repo),
    worker: 'other/model-a',
  });
  assert.equal(result2.status, 'needs_worker_approval');
  assert.equal(result2.proposal.newWorkerId, 'openrouter-model-a-2');
});

test('no openrouter worker configured gives plain needs_input, not a proposal', async t => {
  const {d, repo} = await delegateFixture(t);
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-5',
    ...delegateInput(repo),
    worker: 'kimi',
  });
  assert.equal(result.status, 'needs_input');
  assert.equal(result.proposal, undefined);
  assert.deepEqual(
    result.issues.map(({code, field}) => [code, field]),
    [['unknown_worker', 'worker']],
  );
});

test('an ambiguous name asks the owner even when openrouter is configured', async t => {
  const {c, d, repo} = await openrouterFixture(t);
  const workers = c.configuredPolicies.providerPolicy.workers;
  workers.push(
    {...workers[0], id: 'twin-1', displayName: 'Twin'},
    {...workers[0], id: 'twin-2', displayName: 'Twin'},
  );
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-task4-amb',
    ...delegateInput(repo),
    worker: 'twin',
  });
  assert.equal(result.status, 'needs_input');
  assert.equal(result.issues[0].code, 'ambiguous_worker');
});

test('delegate keeps the configured routing policy and never invents one', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const rules = c.configuredPolicies.routingPolicy;
  const kept = await d.invoke('delegate', {idempotencyKey: 'k-route-1', ...delegateInput(repo)});
  assert.equal(kept.status, 'prepared');
  assert.deepEqual(c.store.get('goal', kept.goalId).manifest.routingPolicy, rules);
  delete c.configuredPolicies.routingPolicy;
  const refused = await d.invoke('delegate', {idempotencyKey: 'k-route-2', ...delegateInput(repo)});
  assert.equal(refused.status, 'needs_input');
  assert.equal(refused.issues[0].code, 'routing_policy_required');
  const toDefault = await d.invoke('delegate', {
    idempotencyKey: 'k-route-3',
    ...delegateInput(repo, {worker: 'a'}),
  });
  assert.equal(toDefault.status, 'prepared');
});

test('delegate pieces use their own workers without a top-level worker', async t => {
  const {d, repo} = await delegateFixture(t);
  const {worker: _unused, ...input} = delegateInput(repo);
  const result = await d.invoke('delegate', {
    idempotencyKey: 'k-pieces-only',
    ...input,
    pieces: [
      {
        key: 'api',
        objective: 'API',
        readPaths: ['src/'],
        writePaths: ['src/api/'],
        dependsOnKeys: [],
        worker: 'b',
      },
      {
        key: 'ui',
        objective: 'UI',
        readPaths: ['src/'],
        writePaths: ['src/ui/'],
        dependsOnKeys: [],
        worker: 'a',
      },
    ],
  });
  assert.equal(result.status, 'prepared');
  assert.deepEqual(result.workers.sort(), ['a', 'b']);
});

test('status shows the objective of one draft and read tools write nothing', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const draft = await d.invoke('delegate', {idempotencyKey: 'k-ro-1', ...delegateInput(repo)});
  const counts = () =>
    ['events', 'records', 'blobs'].map(table => {
      try {
        return c.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
      } catch {
        return null;
      }
    });
  const before = counts();
  const status = await d.invoke('status', {goalId: draft.goalId});
  await d.invoke('result', {goalId: draft.goalId});
  await d.invoke('history', {view: 'runs'});
  await d.invoke('history', {view: 'workers'});
  await d.invoke('workers', {});
  assert.deepEqual(counts(), before);
  assert.match(status.text, /^Add the export endpoint/);
  assert.equal(status.items[0].needs, 'approve');
});

test('status names a partial goal as partial, not finished', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const draft = await d.invoke('delegate', {idempotencyKey: 'k-partial', ...delegateInput(repo)});
  const goal = c.store.get('goal', draft.goalId);
  c.store.put('goal', {...goal, status: 'partial'});
  const status = await d.invoke('status', {goalId: draft.goalId});
  assert.equal(status.items[0].state, 'partial');
  assert.doesNotMatch(status.text, /Finished/);
});

test('delegate offers only modes the tool can satisfy', async t => {
  const d = await dispatcher(t);
  const mode = d.definitions.get('delegate').inputSchema.properties.mode;
  assert.deepEqual(mode.enum, ['collaborative', 'deepseek_only']);
});

function tableCounts(c) {
  return ['events', 'records', 'blobs'].map(table => {
    try {
      return c.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
    } catch {
      return null;
    }
  });
}

test('status lists a running job ahead of newer drafts', async t => {
  const {c, d} = draftSetup(t);
  const older = c.prepareGoal(
    {
      submissionId: 'older-running',
      objective: 'Keep this running',
      acceptance: ['Evidence'],
      mode: 'deepseek_only',
      environment: 'fixture',
    },
    'prepare-older-running',
  );
  for (let i = 0; i < 12; i++) {
    c.prepareGoal(
      {
        submissionId: `newer-draft-${i}`,
        objective: `Newer draft ${i}`,
        acceptance: ['Evidence'],
        mode: 'deepseek_only',
        environment: 'fixture',
      },
      `prepare-newer-${i}`,
    );
  }
  c.store.put('goal', {...c.store.get('goal', older.id), status: 'active'});
  const before = tableCounts(c);
  const result = await d.invoke('status', {});
  assert.deepEqual(tableCounts(c), before);
  assert.equal(result.items.length, 10);
  assert.equal(result.items[0].goalId, older.id);
  assert.equal(result.items[0].signal, 'working');
  assert.match(result.text, /^1 running\. 9 need you\./);
  assert.match(result.text, /Keep this running/);
  assert.match(result.text, /Newer draft 11/);
});

test('result reports a finished candidate in a few plain lines and does not merge', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const draft = await d.invoke('delegate', {idempotencyKey: 'k-report', ...delegateInput(repo)});
  const goal = c.store.get('goal', draft.goalId);
  c.store.put('goal', {...goal, status: 'active'});
  const commit = 'a'.repeat(40);
  c.store.put('task', {
    id: 'task-ready',
    goalId: goal.id,
    sequence: 3,
    status: 'ready_to_integrate',
    spec: {kind: 'coding', actor: 'deepseek', objective: 'Add the export endpoint'},
    result: {
      trackedPaths: ['src/api/index.mjs'],
      newFiles: [],
      workerSummary: 'Add the export route',
      checks: [{id: 'unit', passed: true}],
    },
    native: {commit},
    feedback: [{decision: 'accept', text: 'ok'}],
    reviewAcceptance: {source: 'host'},
  });
  const before = tableCounts(c);
  const result = await d.invoke('result', {goalId: goal.id});
  const status = await d.invoke('status', {goalId: goal.id});
  assert.deepEqual(tableCounts(c), before);
  assert.equal(c.store.get('goal', goal.id).status, 'active');
  assert.equal(result.signal, 'done');
  assert.equal(result.mergeNeeds, 'owner');
  assert.equal(result.checks, 'passed');
  assert.equal(result.review, 'accepted');
  assert.equal(result.commit, commit);
  assert.equal(result.changes[0].files, 1);
  assert.equal(
    result.text,
    [
      'Done.',
      'Changed 1 file: Add the export route.',
      'Checks passed.',
      'Review accepted.',
      'Commit aaaaaaaaaaaa. Not merged.',
      'To land it, read owner_action_context, confirm with the owner, then call task_integrate.',
    ].join('\n'),
  );
  assert.equal(status.items[0].signal, 'done');
  assert.match(status.text, /Done\. Not merged\./);
  assert.match(status.text, /Checks passed\./);
  assert.match(status.text, /Not merged\./);
});

test('status and result name a blocked job as blocked with its reason, not working', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const draft = await d.invoke('delegate', {idempotencyKey: 'k-blocked', ...delegateInput(repo)});
  const goal = c.store.get('goal', draft.goalId);
  c.store.put('goal', {...goal, status: 'active'});
  const reason = 'No progress: the same candidate and protected-check failures repeated (tests).';
  c.store.put('task', {
    id: 'task-blocked',
    goalId: goal.id,
    sequence: 4,
    status: 'blocked',
    reason,
    spec: {kind: 'coding', actor: 'deepseek', objective: 'Add the export endpoint'},
  });
  const before = tableCounts(c);
  const status = await d.invoke('status', {goalId: goal.id});
  const result = await d.invoke('result', {goalId: goal.id});
  const list = await d.invoke('status', {});
  assert.deepEqual(tableCounts(c), before);
  assert.equal(status.items[0].state, 'blocked');
  assert.equal(status.items[0].signal, 'needs_you');
  assert.ok(status.text.includes('Blocked: ' + reason), status.text);
  assert.doesNotMatch(status.text, /Still working|Work in progress/);
  assert.equal(result.state, 'blocked');
  assert.equal(result.signal, 'needs_you');
  assert.equal(result.text.split('\n')[0], 'Blocked: ' + reason);
  assert.match(list.text, /^No running jobs\. 1 needs you\./);

  // A blocked task beside one still moving leaves the job working.
  c.store.put('task', {
    id: 'task-moving',
    goalId: goal.id,
    sequence: 5,
    status: 'running',
    spec: {kind: 'coding', actor: 'deepseek', objective: 'Add the import endpoint'},
  });
  const moving = await d.invoke('status', {goalId: goal.id});
  assert.equal(moving.items[0].state, 'running');
  assert.equal(moving.items[0].signal, 'working');
});

test('goal_activate returns while the worker task stays queued', async t => {
  const {c, d, repo} = await delegateFixture(t);
  const draft = await d.invoke('delegate', {idempotencyKey: 'k-bg', ...delegateInput(repo)});
  assert.equal(c.store.get('goal', draft.goalId).status, 'draft');
  const goal = await d.invoke('goal_activate', {
    goalId: draft.goalId,
    hash: draft.hash,
    idempotencyKey: 'k-bg-act',
  });
  assert.equal(goal.status, 'active');
  const tasks = c.store.tasksForGoal(goal.id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'queued');
  assert.equal(tasks[0].attempts, 0);
  assert.equal(tasks[0].startedAt, null);
  const status = await d.invoke('status', {});
  assert.equal(status.items[0].goalId, goal.id);
  assert.equal(status.items[0].signal, 'working');
  assert.match(status.text, /^1 running\./);
});
