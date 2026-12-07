// R34 combined review through an API reviewer: the combined commit takes the
// same reservation, no-retry and budget rules as a task review.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {writeFile} from 'node:fs/promises';
import {git} from '../src/project/process.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Integration} from '../src/harness/integration.mjs';
import {ProviderRegistry} from '../src/harness/providers/registry.mjs';
import {profileIdentity} from '../src/harness/providers/contracts.mjs';
import {
  fixture as baseFixture,
  profile as workerProfile,
  checksFactory,
} from './fixtures/mosaic-pb14-integration/fixture.mjs';

const pieces = [
  {key: 'a', objective: 'Write alpha', file: 'src/alpha.mjs'},
  {key: 'b', objective: 'Write beta', file: 'src/beta.mjs'},
];

async function apiFixture(t, {limits = {hours: 2, maxTasks: 2, reviewAgentRuns: 3}} = {}) {
  const f = await baseFixture(t);
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    bodies.push(JSON.parse(data));
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        model: 'reported-alias',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                decision: 'accept',
                feedback: 'Combined change is coherent',
                findings: [],
              }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: {prompt_tokens: 7, completion_tokens: 9, total_tokens: 16},
      }),
    );
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const reviewer = {
    ...workerProfile,
    id: 'reviewer',
    displayName: 'Fixture reviewer',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model: 'requested-alias',
    roles: ['reviewer'],
    capabilities: {workerProtocol: null, transports: ['json'], modelDiscovery: 'manual', taskKinds: []},
    concurrency: 1,
    capacityGroup: 'review-service',
    credentialRef: 'dummy',
  };
  f.c.close();
  f.c = new Coordinator({
    root: path.join(f.root, 'state'),
    selectedHost: 'cursor',
    serviceMaxConcurrentTasks: 2,
    providerRegistry: ProviderRegistry({
      profiles: [workerProfile, reviewer],
      credentialResolver: () => 'dummy-token',
    }),
  });
  f.integration = new Integration({c: f.c, checksFactory: checksFactory()});
  const draft = f.c.preparePortableGoal(
    {
      submissionId: 'api-split',
      objective: 'Build the split',
      acceptance: ['Protected checks pass'],
      mode: 'collaborative',
      environment: 'fixture',
      reviewPolicy: {version: 1, source: 'api', reviewer: profileIdentity(reviewer), fallback: 'wait'},
      project: {
        repo: f.repo,
        baseCommit: f.base,
        readPaths: ['src/', 'checks/'],
        writePaths: ['src/'],
        checks: [{id: 'verify', argv: [process.execPath, 'checks/verify.mjs'], timeoutMs: 10000}],
      },
      providerPolicy: {
        version: 1,
        workers: f.c.providerRegistry.snapshot([{id: 'worker', revision: 'r1'}]),
        plannerWorkerId: 'worker',
        defaultWorkerId: 'worker',
        maxConcurrentTasks: 2,
        capacityGroups: [{id: 'fixture', limit: 2}],
      },
      limits,
      plan: {
        version: 1,
        pieces: pieces.map(({key, objective, file}) => ({
          key,
          objective,
          readPaths: ['src/', 'checks/'],
          writePaths: [file],
          dependsOnKeys: [],
          worker: 'coding_app',
        })),
      },
    },
    'prepare-api-split',
  );
  f.g = f.c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate-api-split');
  f.bodies = bodies;
  return f;
}

async function landViaApi(f, task, file) {
  const started = await f.integration.startNative(
    {taskId: task.id, layout: 'candidate_v1'},
    `start-${task.id}`,
  );
  await writeFile(path.join(started.native.worktree, file), `export const x='${task.id}';\n`);
  const finished = await f.integration.finishNative({taskId: task.id, summary: file}, `finish-${task.id}`);
  assert.equal(finished.status, 'awaiting_review', finished.reason);
  const item = (await f.c.reviewService.inbox({goalId: f.g.id, limit: 10})).items.find(
    x => x.taskId === task.id,
  );
  await f.c.reviewService.runApi(item.binding, `run-${task.id}`);
  const done = await f.integration.accept({taskId: task.id, feedback: 'Verified'}, `accept-${task.id}`);
  assert.equal(done.status, 'accepted', done.reason);
}

test('an API reviewer reviews the combined commit once, and the branch moves only after accept', async t => {
  const f = await apiFixture(t);
  for (const task of f.c.store.tasksForGoal(f.g.id)) {
    await landViaApi(f, task, pieces.find(p => p.objective === task.spec.objective).file);
  }
  const posts = f.bodies.length;
  const goal = () => f.c.store.get('goal', f.g.id);
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  const worktree = goal().integration.worktree,
    tip = await git(worktree, 'rev-parse', goal().integration.branch);
  assert.notEqual(tip, combined.commit);
  const item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
    row => row.subject === 'goal-combined',
  );
  assert.equal(item.delivery, 'api');
  const input = {subject: 'goal-combined', ...item.binding};
  const result = await f.c.reviewService.runApi(input, 'api-combined');
  assert.equal(result.decision, 'accept');
  assert.equal(f.bodies.length, posts + 1);
  // The same key replays the saved result without another request.
  assert.deepEqual(await f.c.reviewService.runApi(input, 'api-combined'), result);
  assert.equal(f.bodies.length, posts + 1);
  // The model saw the combined evidence, with the piece keys.
  assert.match(JSON.stringify(f.bodies.at(-1)), /src\/alpha\.mjs/);
  assert.ok(f.c.reviewService.assertCombinedAccepted(goal()));
  const delivered = await f.integration.deliverCombined(f.g.id, 'deliver');
  assert.equal(await git(worktree, 'rev-parse', goal().integration.branch), delivered.commit);
  assert.ok(f.c.store.tasksForGoal(f.g.id).every(task => task.reviews === 1));
});

test('an API combined review spends the extra goal slot', async t => {
  const f = await apiFixture(t, {limits: {hours: 2, maxTasks: 2, reviewAgentRuns: 3}});
  for (const task of f.c.store.tasksForGoal(f.g.id)) {
    await landViaApi(f, task, pieces.find(p => p.objective === task.spec.objective).file);
  }
  await f.integration.combineGoal(f.g.id, 'combine');
  assert.equal(f.c.reviewService.budget(f.c.store.get('goal', f.g.id)).remaining, 1);
  const item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
    row => row.subject === 'goal-combined',
  );
  await f.c.reviewService.runApi({subject: 'goal-combined', ...item.binding}, 'spend');
  assert.equal(f.c.reviewService.budget(f.c.store.get('goal', f.g.id)).remaining, 0);
});
