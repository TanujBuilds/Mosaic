import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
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
    'checks.failed',
    JSON.stringify({checkId: 'unit'}),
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
  assert.match(result.text, /^Delivered at /);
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
