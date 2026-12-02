import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {actionContext, ownerInbox} from '../src/harness/owner-inbox.mjs';
import {
  fixture as historicalFixture,
  goal as historicalGoal,
  candidate as historicalCandidate,
} from './fixtures/mosaic-pb14-integration/fixture.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {Worker} from '../src/harness/worker.mjs';
import {ProviderRegistry} from '../src/harness/providers/registry.mjs';
import {git} from '../src/project/process.mjs';

// Scripted inference/review; real workspace, protected checks and Git integration.
const file = 'src/value.mjs',
  original = 'export const value = 0;\n',
  fixed = 'export const value = 42;\n';
async function fixture(t, beta, {api = false, taskSeconds, reviewFindings = []} = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mosaic-pb12-composition-'))),
    repo = path.join(root, 'repo'),
    state = path.join(root, 'state');
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({url: req.url, body});
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') return res.end(JSON.stringify({data: [{id: 'fixture-worker'}]}));
    if (body.model === 'fixture-reviewer')
      return res.end(
        JSON.stringify({
          model: 'reported-reviewer-alias',
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  decision: 'accept',
                  feedback: 'Scripted API assessment of protected evidence',
                  findings: reviewFindings,
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: {prompt_tokens: 31, completion_tokens: 8, total_tokens: 39},
        }),
      );
    const inventory = JSON.parse(body.messages.at(-1).content).inventory;
    res.end(
      JSON.stringify({
        model: 'fixture-worker',
        choices: [
          {
            message: {
              role: 'assistant',
              content: JSON.stringify({
                type: 'submit_changes',
                paths: [],
                summary: 'Return the required value',
                edits: [
                  {
                    path: file,
                    action: 'write',
                    baseHash: inventory.find(x => x.path === file).hash,
                    content: fixed,
                  },
                ],
              }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: {prompt_tokens: 11, completion_tokens: 5, total_tokens: 16},
      }),
    );
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const outsideMarker = 'OUTSIDE_REVIEW_SCOPE_CANARY';
  const profile = {
    schema: 1,
    id: 'worker',
    revision: 'r1',
    displayName: 'Scripted worker',
    transport: 'openai-chat',
    baseUrl,
    model: 'fixture-worker',
    roles: ['worker'],
    capabilities: {
      workerProtocol: 'mosaic-structured-v1',
      transports: ['json'],
      modelDiscovery: 'advertised',
      taskKinds: ['coding'],
    },
    maxContextTokens: null,
    maxOutputTokens: 2048,
    concurrency: 1,
    capacityGroup: 'fixture-service',
    credentialRef: null,
    streaming: false,
  };
  const reviewer = {
    ...profile,
    id: 'reviewer',
    displayName: 'Scripted reviewer',
    model: 'fixture-reviewer',
    roles: ['reviewer'],
    capabilities: {workerProtocol: null, transports: ['json'], modelDiscovery: 'manual', taskKinds: []},
  };
  let c,
    d,
    worker,
    generation = 0,
    owner,
    seq = 0;
  const connect = () => {
    c = new Coordinator({
      root: state,
      beta,
      selectedHost: 'cursor',
      providerRegistry: ProviderRegistry({profiles: [profile, reviewer]}),
    });
    owner = `composition-${++generation}`;
    c.acquireWorker(owner);
    worker = new Worker({c, owner, config: {environment: 'fixture', beta}});
    d = new Dispatcher({c, worker, config: {environment: 'fixture', beta}});
  };
  connect();
  t.after(async () => {
    await d.whenIdle();
    c.releaseWorker(owner);
    c.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, {recursive: true, force: true});
  });
  await mkdir(path.join(repo, 'src'), {recursive: true});
  await mkdir(path.join(repo, 'checks'));
  await writeFile(path.join(repo, file), original);
  await writeFile(path.join(repo, 'outside.txt'), outsideMarker);
  await writeFile(
    path.join(repo, 'checks/value.mjs'),
    "import assert from 'node:assert/strict';import {value} from '../src/value.mjs';assert.equal(value,42);\n",
  );
  await git(repo, 'init', '-q');
  await git(repo, 'add', '.');
  await git(
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'base',
  );
  const project = {
    repo,
    baseCommit: await git(repo, 'rev-parse', 'HEAD'),
    readPaths: ['src/', 'checks/'],
    writePaths: ['src/'],
    checks: [{id: 'value-check', argv: [process.execPath, 'checks/value.mjs'], timeoutMs: 10000}],
    behavioralChecks: [
      {criterionId: 'value', description: 'Returns the approved value', checkIds: ['value-check']},
    ],
  };
  const invoke = (name, input = {}) => d.invoke(name, input),
    mutate = (name, input, key = `composition-${++seq}`) => invoke(name, {...input, idempotencyKey: key});
  const workers = c.providerRegistry.snapshot([{id: 'worker', revision: 'r1'}]);
  const manifest = {
    submissionId: 'review-composition',
    objective: 'Set the value to 42',
    acceptance: ['Value is 42'],
    environment: 'fixture',
    mode: 'collaborative',
    limits: {hours: 1, maxTasks: 1, reviewAgentRuns: 4},
    project,
    providerPolicy: {
      version: 1,
      workers,
      plannerWorkerId: 'worker',
      defaultWorkerId: 'worker',
      maxConcurrentTasks: 1,
      capacityGroups: [{id: 'fixture-service', limit: 1}],
    },
    ...(api
      ? {
          reviewPolicy: {
            version: 1,
            source: 'api',
            reviewer: c.providerRegistry.get('reviewer', 'r1'),
            fallback: 'wait',
          },
        }
      : {}),
  };
  const draft = await mutate('assignment_prepare', {manifest});
  assert.equal(draft.status, 'prepared', JSON.stringify(draft));
  const goal = await mutate('goal_activate', {goalId: draft.goalId, hash: draft.hash});
  const task = await mutate('task_submit', {
    goalId: goal.id,
    task: {
      submissionId: 'value',
      ...(taskSeconds ? {limits: {seconds: taskSeconds}} : {}),
      kind: 'coding',
      actor: 'deepseek',
      objective: 'Set src/value.mjs to 42',
      acceptance: ['Value is 42'],
      permissions: {readPaths: ['src/', 'checks/'], writePaths: [file], checks: ['value-check']},
    },
  });
  const operation = async (name, input, key) => {
    const op = await mutate(name, input, key);
    await d.whenIdle();
    const result = await invoke('operation_get', {operationId: op.id});
    assert.equal(result.status, 'completed', result.error);
    return result.result;
  };
  return {
    root,
    repo,
    file,
    goal,
    task,
    manifest,
    calls,
    baseUrl,
    outsideMarker,
    invoke,
    mutate,
    operation,
    current: () => c,
    worker: () => worker,
    waitIdle: () => d.whenIdle(),
    recover: () => d.recoverOperations(owner),
    restart: async (nextBeta = beta) => {
      await d.whenIdle();
      c.releaseWorker(owner);
      c.close();
      beta = nextBeta;
      connect();
    },
  };
}
async function candidate(f) {
  for (let n = 0; n < 12; n++) {
    const task = await f.invoke('task_get', {taskId: f.task.id});
    if (task.status === 'awaiting_review') return task;
    assert.ok(['queued', 'running'].includes(task.status), JSON.stringify(task));
    await f.worker().tick();
  }
  assert.fail('Candidate did not finish within bounded fixture');
}
async function row(f) {
  const inbox = await f.invoke('review_inbox', {goalId: f.goal.id, limit: 5});
  return (inbox.items ?? inbox.tasks ?? inbox.entries ?? inbox)[0];
}
function binding(item) {
  return item.binding ?? item;
}
const numericFindings = [
  {path: 'src/value.mjs:5:5:2', message: 'first'},
  {path: 'src/value.mjs:7:5:2', message: 'second'},
];
const storedFindings = [
  {path: 'src/value.mjs:5', line: 5, message: 'Column 2: first'},
  {path: 'src/value.mjs:7', line: 5, message: 'Column 2: second'},
];

test('a saved API review preserves numeric filenames on first submission and restart', async t => {
  const f = await fixture(t, true, {api: true, reviewFindings: numericFindings});
  await candidate(f);
  const input = binding(await row(f));
  const receipt = await f.current().reviewService.runApi(input, 'numeric-review');
  assert.deepEqual(receipt.feedback.at(-1).findings, storedFindings);
  await f.restart();
  assert.deepEqual(await f.current().reviewService.runApi(input, 'numeric-review'), receipt);
  assert.equal(f.calls.filter(call => call.body?.model === 'fixture-reviewer').length, 1);
  assert.equal((await f.invoke('task_get', {taskId: f.task.id})).reviews, 1);
});

test('a completed pre-fix API ticket returns its original filename and command receipt', async t => {
  // .278 stored this shortened path after parsing the same response twice.
  const previous = {path: 'src/value.mjs', line: 5, message: 'Column 2: first'};
  const f = await fixture(t, true, {api: true, reviewFindings: [previous]});
  await candidate(f);
  const input = binding(await row(f));
  const receipt = await f.current().reviewService.runApi(input, 'old-review');
  assert.deepEqual(receipt.feedback.at(-1).findings, [previous]);
  // Restore the raw response bytes that produced this historical ticket on .278.
  const db = f.current().store.db;
  const request = db.prepare("SELECT id,data FROM requests WHERE kind='apiReview'").get();
  const data = JSON.parse(request.data);
  const raw = JSON.parse(data.result.content);
  raw.findings = [numericFindings[0]];
  data.result.content = JSON.stringify(raw);
  db.prepare('UPDATE requests SET data=? WHERE id=?').run(JSON.stringify(data), request.id);
  await f.restart();
  assert.deepEqual(await f.current().reviewService.runApi(input, 'old-review'), receipt);
  assert.equal(f.calls.filter(call => call.body?.model === 'fixture-reviewer').length, 1);
});

test('a completed host ticket replays its returned findings after restart', async t => {
  const f = await fixture(t, true);
  await candidate(f);
  const input = binding(await row(f));
  const {ticketId} = await f.mutate('review_reserve', input, 'reserve');
  const submit = (verdict, key, fields = {}) =>
    f.mutate('review_submit', {...input, ticketId, ...fields, verdict}, key);
  const raw = {decision: 'accept', feedback: 'Recorded location.', findings: numericFindings};
  const receipt = await submit(raw, 'submit');
  const findings = receipt.feedback.at(-1).findings;
  assert.deepEqual(findings, storedFindings);
  await f.restart();
  const saved = {...raw, findings};
  assert.deepEqual(await submit(raw, 'original-recovery'), receipt);
  assert.deepEqual(await submit(saved, 'submit'), receipt);
  assert.deepEqual(await submit(saved, 'receipt-recovery'), receipt);
  await assert.rejects(submit(saved, 'wrong-binding', {generation: input.generation + 1}), /binding/i);
  await assert.rejects(submit({...saved, feedback: 'Different'}, 'changed-verdict'));
  assert.equal((await f.invoke('task_get', {taskId: f.task.id})).reviews, 1);
});

for (const beta of [false, true])
  test(
    `common host review composes actual checks, disconnect, bound verdict, exactly-once integration (${beta ? 'beta' : 'core'})`,
    {timeout: 120000},
    async t => {
      const f = await fixture(t, beta),
        ready = await candidate(f);
      assert.ok(ready.result.checks.every(x => x.passed));
      // Old review/integration tools cannot silently confer acceptance on a new-policy candidate.
      await assert.rejects(
        f.mutate('task_review', {taskId: f.task.id, decision: 'accept', feedback: 'Attempt old bypass'}),
        /review|ticket|bound/i,
      );
      const bypass = await f.mutate('task_integrate', {
        taskId: f.task.id,
        feedback: 'Attempt integration before assessment',
        ...(beta ? {expectedIntegrationBinding: '0'.repeat(64)} : {}),
      });
      await f.waitIdle();
      // Asynchronous tool failures are recorded in the durable operation.
      const pre = await f.invoke('operation_get', {operationId: bypass.id});
      assert.equal(pre.status, 'failed');
      assert.match(pre.error, /review|ticket|bound|inbox/i);
      // Reconnect closes only the fixture service and leaves the durable inbox intact.
      await f.restart();
      const item = await row(f);
      assert.equal(item.taskId, f.task.id);
      const ticket = await f.mutate('review_reserve', {taskId: f.task.id, ...binding(item)}, 'host-reserve');
      assert.equal(JSON.stringify(ticket).includes('dummy-'), false);
      await f.restart();
      const input = {
        ticketId: ticket.ticketId ?? ticket.id,
        ...binding(item),
        verdict: {
          decision: 'accept',
          feedback: 'Scripted host assessment of the diff and protected evidence',
          findings: [],
        },
      };
      const reviewed = await f.mutate('review_submit', input, 'host-submit');
      assert.equal(reviewed.status, 'ready_to_integrate');
      assert.deepEqual(await f.mutate('review_submit', input, 'host-submit'), reviewed);
      assert.equal((await f.invoke('outcomes_report', {goalId: f.goal.id})).counts.usefulAccepted, 0);
      let integrationBinding;
      assert.deepEqual(reviewed, f.current().store.get('review_ticket', ticket.ticketId).result);
      if (beta) {
        const tools = await f.invoke('tools_list');
        assert.match(
          tools.find(tool => tool.name === 'review_submit').description,
          /owner_action_context with goalId and taskId.*candidate\.binding as expectedIntegrationBinding/,
        );
        await assert.rejects(
          f.mutate('task_integrate', {taskId: f.task.id, feedback: 'Missing the confirmed plan'}),
          /owner_action_context with goalId and taskId.*candidate\.binding as expectedIntegrationBinding/,
        );
        const stale = await f.mutate('task_integrate', {
          taskId: f.task.id,
          feedback: 'Prior candidate',
          expectedIntegrationBinding: '0'.repeat(64),
        });
        await f.waitIdle();
        const failure = await f.invoke('operation_get', {operationId: stale.id});
        assert.equal(failure.status, 'failed');
        assert.match(failure.error, /Reviewed candidate or goal changed/);
        assert.match(
          tools.find(tool => tool.name === 'task_integrate').inputSchema.properties.expectedIntegrationBinding
            .description,
          /stale-binding failure.*new idempotencyKey/,
        );
        const {candidate} = await f.invoke('owner_action_context', {goalId: f.goal.id, taskId: f.task.id});
        assert.deepEqual(candidate.changedFiles, [file]);
        integrationBinding = candidate.binding;
        assert.equal((await f.invoke('outcomes_report', {goalId: f.goal.id})).counts.usefulAccepted, 0);
      }
      const integrate = {
        taskId: f.task.id,
        feedback: 'Import reviewed candidate',
        ...(integrationBinding ? {expectedIntegrationBinding: integrationBinding} : {}),
      };
      const accepted = await f.operation('task_integrate', integrate, 'integrate');
      assert.equal(accepted.status, 'accepted');
      assert.equal(await readFile(path.join(accepted.integration.worktree, file), 'utf8'), fixed);
      assert.equal(await readFile(path.join(f.repo, file), 'utf8'), original);
      assert.equal((await f.invoke('outcomes_report', {goalId: f.goal.id})).counts.usefulAccepted, 1);
      assert.deepEqual(await f.mutate('review_submit', input, 'host-submit'), reviewed);
      const originalOperation = await f.mutate('task_integrate', integrate, 'integrate');
      const posts = f.calls.filter(x => x.body).length;
      await f.restart();
      assert.deepEqual(await f.operation('task_integrate', integrate, 'integrate'), accepted);
      assert.equal((await f.invoke('outcomes_report', {goalId: f.goal.id})).counts.usefulAccepted, 1);
      assert.equal(f.calls.filter(x => x.body).length, posts);
      if (!beta) {
        // Restore a pre-binding command after upgrading to the portable dispatcher.
        await f.restart(true);
        assert.equal((await f.mutate('task_integrate', integrate, 'integrate')).id, originalOperation.id);
        assert.deepEqual(await f.operation('task_integrate', integrate, 'integrate'), accepted);
        await assert.rejects(
          f.mutate('task_integrate', integrate, 'fresh-import'),
          /Exact owner integration binding is required/,
        );
        await assert.rejects(
          f.mutate('task_integrate', {...integrate, feedback: 'Changed feedback'}, 'integrate'),
          /Exact owner integration binding is required/,
        );
        assert.equal(
          f
            .current()
            .store.events(0, 1000)
            .filter(e => e.type === 'task.integrated' && e.task_id === f.task.id).length,
          1,
        );
      }
    },
  );

async function acceptReview(f) {
  await candidate(f);
  const item = await row(f),
    ticket = await f.mutate('review_reserve', binding(item));
  return f.mutate('review_submit', {
    ...binding(item),
    ticketId: ticket.ticketId,
    verdict: {decision: 'accept', feedback: 'Verified the candidate and checks', findings: []},
  });
}

test('portable discovery requires the binding and retry after pause imports exactly once', async t => {
  const f = await fixture(t, true);
  await acceptReview(f);
  const def = (await f.invoke('tools_list')).find(tool => tool.name === 'task_integrate');
  assert.ok(def.inputSchema.required.includes('expectedIntegrationBinding'));
  const ids = {goalId: f.goal.id, taskId: f.task.id};
  const context = () => f.invoke('owner_action_context', ids);
  const confirmed = (await context()).candidate.binding;
  const input = {
    taskId: f.task.id,
    feedback: 'Owner confirmed this candidate',
    expectedIntegrationBinding: confirmed,
  };
  await f.mutate('work_control', {taskId: f.task.id, action: 'pause'});
  const paused = await context();
  assert.equal(paused.candidate, undefined);
  assert.match(paused.integrationUnavailable, /paused/i);
  const old = await f.mutate('task_integrate', input, 'interrupted-import');
  await f.waitIdle();
  const failed = await f.invoke('operation_get', {operationId: old.id});
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /paused/i);
  await f.restart();
  await f.mutate('work_control', {taskId: f.task.id, action: 'resume'});
  assert.equal((await context()).candidate.binding, confirmed);
  const replay = await f.mutate('task_integrate', input, 'interrupted-import');
  assert.equal(replay.id, old.id);
  assert.equal(replay.status, 'failed');
  const accepted = await f.operation('task_integrate', input, 'reconfirmed-import');
  await f.restart();
  assert.deepEqual(await f.operation('task_integrate', input, 'reconfirmed-import'), accepted);
  assert.equal(
    await git(
      f.repo,
      'rev-list',
      '--count',
      f.goal.manifest.project.baseCommit + '..' + accepted.integration.commit,
    ),
    '1',
  );
  assert.equal(
    f
      .current()
      .store.events(0, 2000)
      .filter(e => e.type === 'task.integrated' && e.task_id === ids.taskId).length,
    1,
  );
});

test('expired task has no integration binding or task-level resume after restart', async t => {
  const f = await fixture(t, true, {taskSeconds: 120}),
    ready = await acceptReview(f),
    ids = {goalId: f.goal.id, taskId: f.task.id};
  const confirmed = (await f.invoke('owner_action_context', ids)).candidate.binding;
  const deadline = ready.deadline;
  assert.ok(deadline < f.goal.deadline);
  await f.restart();
  f.current().now = () => deadline;
  const expired = await f.invoke('owner_action_context', ids);
  assert.equal(expired.candidate, undefined);
  assert.match(expired.integrationUnavailable, /deadline/i);
  const inbox = await f.invoke('owner_inbox', {goalId: ids.goalId});
  assert.ok(!inbox.items.some(item => item.taskId === ids.taskId && item.action === 'integrate'));
  const op = await f.mutate('task_integrate', {
    taskId: ids.taskId,
    feedback: 'Was confirmed earlier',
    expectedIntegrationBinding: confirmed,
  });
  await f.waitIdle();
  const failed = await f.invoke('operation_get', {operationId: op.id});
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /deadline/i);
  await f.mutate('work_control', {taskId: ids.taskId, action: 'pause'});
  await assert.rejects(f.mutate('work_control', {taskId: ids.taskId, action: 'resume'}), /task deadline/i);
  assert.equal(f.current().getTask(ids.taskId).deadline, deadline);
  assert.equal(
    f
      .current()
      .store.events(0, 2000)
      .filter(e => e.type === 'task.integrated').length,
    0,
  );
});

test('a saved legacy approval never offers integration after its goal deadline', async t => {
  const f = await historicalFixture(t),
    g = historicalGoal(f, 'expired-legacy', {legacy: true});
  const a = await historicalCandidate(f, g, 'a');
  await a.finish();
  const reviewed = f.c.review(
    {taskId: a.task.id, decision: 'accept', feedback: 'Historical operator accepted this patch'},
    'legacy-review',
  );
  assert.equal(reviewed.status, 'ready_to_integrate');
  assert.equal(g.manifest.reviewPolicy, undefined);
  const ids = {goalId: g.id, taskId: a.task.id},
    confirmed = actionContext(f.c, ids).candidate.binding;
  f.c.now = () => g.deadline;
  const context = actionContext(f.c, ids);
  assert.equal(context.candidate, undefined);
  assert.match(context.integrationUnavailable, /goal deadline/i);
  assert.ok(
    !ownerInbox(f.c, {goalId: g.id}).items.some(
      item => item.taskId === a.task.id && item.action === 'integrate',
    ),
  );
  await assert.rejects(
    f.i.accept(
      {taskId: a.task.id, feedback: 'Old approval', expectedIntegrationBinding: confirmed},
      'late-import',
    ),
    /goal deadline/i,
  );
  assert.equal(f.c.store.events(0, 2000).filter(e => e.type === 'task.integrated').length, 0);
});

test('an old verdict has no integration handoff between goal revision and task rebind', async t => {
  const f = await fixture(t, true);
  await candidate(f);
  const item = await row(f),
    ticket = await f.mutate('review_reserve', binding(item));
  const input = {
    ...binding(item),
    ticketId: ticket.ticketId,
    verdict: {decision: 'accept', feedback: 'Reviewed', findings: []},
  };
  const receipt = await f.mutate('review_submit', input, 'review-before-revision');
  const revision = await f.mutate('goal_revision_prepare', {
    goalId: f.goal.id,
    expectedHash: f.goal.hash,
    manifest: {
      ...f.manifest,
      reviewPolicy: f.goal.manifest.reviewPolicy,
      acceptance: ['Value is 42', 'Record the reviewed result'],
    },
  });
  await f.mutate('goal_revision_activate', {revisionId: revision.id, hash: revision.hash});
  assert.equal((await f.invoke('task_get', {taskId: f.task.id})).status, 'ready_to_integrate');
  assert.equal(
    (await f.invoke('owner_action_context', {goalId: f.goal.id, taskId: f.task.id})).candidate,
    undefined,
  );
  assert.deepEqual(await f.mutate('review_submit', input, 'review-before-revision'), receipt);
});

test('portable startup completes a pending integration authorized before binding was required', async t => {
  const f = await fixture(t, false);
  await candidate(f);
  const item = await row(f),
    ticket = await f.mutate('review_reserve', binding(item));
  await f.mutate('review_submit', {
    ...binding(item),
    ticketId: ticket.ticketId,
    verdict: {decision: 'accept', feedback: 'Reviewed protected change', findings: []},
  });
  // Reproduce the durable boundary after launch was saved and before the importer ran.
  const store = f.current().store,
    name = 'task_integrate',
    key = 'legacy-pending';
  const input = {taskId: f.task.id, feedback: 'Import the reviewed result'};
  const saved = store.command(key, {op: 'operation.launch', name, input}, () => {
    const operation = {
      id: 'legacy-pending-operation',
      name,
      key,
      input,
      taskId: f.task.id,
      status: 'pending',
      createdAt: f.current().now(),
    };
    store.put('operation', operation);
    return operation;
  });
  await f.restart(true);
  await f.recover();
  await f.waitIdle();
  const recovered = await f.invoke('operation_get', {operationId: saved.id});
  assert.equal(recovered.status, 'completed', recovered.error);
  assert.equal(recovered.result.status, 'accepted');
  await f.restart(true);
  await f.recover();
  const replay = await f.mutate(name, input, key);
  assert.equal(replay.id, saved.id);
  assert.deepEqual(replay.result, recovered.result);
  assert.equal(
    f
      .current()
      .store.events(0, 1000)
      .filter(e => e.type === 'task.integrated' && e.task_id === f.task.id).length,
    1,
  );
});

test(
  'API reviewer shares the checked integration gate and reports provider attribution separately',
  {timeout: 120000},
  async t => {
    const f = await fixture(t, false, {api: true});
    await candidate(f);
    const item = await row(f);
    assert.deepEqual(item.disclosure.recipient, {
      source: 'api',
      baseUrl: f.baseUrl,
      model: 'fixture-reviewer',
      transport: 'openai-chat',
    });
    assert.deepEqual(item.disclosure.files, ['checks/value.mjs', file]);
    assert.equal(f.calls.filter(x => x.body?.model === 'fixture-reviewer').length, 0);
    await assert.rejects(
      f.mutate('review_reserve', binding(item), 'try-host-reservation'),
      /API review evidence/i,
    );
    assert.equal(f.current().getTask(f.task.id).reviews, 0);
    const apiInput = {taskId: f.task.id, ...binding(item)};
    const result = await f.current().reviewService.runApi(apiInput, 'api-review');
    assert.equal(result.status, 'ready_to_integrate');
    const captured = f.calls.find(({body}) => body?.model === 'fixture-reviewer');
    const evidence = JSON.parse(captured.body.messages.at(-1).content);
    assert.deepEqual(
      evidence.files.map(candidate => candidate.path),
      item.disclosure.files,
    );
    assert.equal(evidence.files.find(candidate => candidate.path === file).content, fixed);
    assert.equal(
      evidence.files.find(candidate => candidate.path === 'checks/value.mjs').content,
      await readFile(path.join(f.repo, 'checks/value.mjs'), 'utf8'),
    );
    assert.deepEqual(
      evidence.checks.map(({id, stdout, stderr}) => ({
        id,
        stdoutCharacters: stdout.length,
        stderrCharacters: stderr.length,
      })),
      item.disclosure.checks,
    );
    assert.ok(!JSON.stringify(evidence).includes(f.outsideMarker));

    assert.equal(f.calls.filter(x => x.body?.model === 'fixture-reviewer').length, 1);
    await f.operation(
      'task_integrate',
      {taskId: f.task.id, feedback: 'Import API reviewed candidate'},
      'api-integrate',
    );
    const report = await f.invoke('outcomes_report', {goalId: f.goal.id});
    assert.equal(report.counts.usefulAccepted, 1);
    const review = report.usage.requests.find(x => x.kind === 'apiReview');
    assert.equal(review.requestedModel, 'fixture-reviewer');
    assert.equal(review.reportedModel, 'reported-reviewer-alias');
    assert.equal(review.role, 'reviewer');
    assert.equal(report.usage.nativeHost.tokens, null);
    assert.equal(report.usage.requests.find(x => x.kind === 'apiReview').knownInputTokens, 31);
    await f.restart();
    assert.deepEqual(await f.current().reviewService.runApi(apiInput, 'api-review'), result);
    assert.equal(f.calls.filter(x => x.body?.model === 'fixture-reviewer').length, 1);
    assert.equal((await f.invoke('outcomes_report', {goalId: f.goal.id})).counts.usefulAccepted, 1);
  },
);

test('the owner can ask for another review of an accepted change, within the approved budget', async t => {
  const f = await fixture(t, true);
  await acceptReview(f);
  const ids = {goalId: f.goal.id, taskId: f.task.id};
  const first = (await f.invoke('owner_action_context', ids)).candidate;
  assert.equal(first.anotherReviewAvailable, true);
  await assert.rejects(
    f.mutate('task_review_again', {taskId: f.task.id, expectedIntegrationBinding: 'a'.repeat(64)}),
    /differs from the one shown/,
  );
  const again = await f.mutate('task_review_again', {
    taskId: f.task.id,
    expectedIntegrationBinding: first.binding,
  });
  assert.equal(again.status, 'awaiting_review');
  assert.equal(again.reviewAcceptance, undefined);
  assert.equal((await f.invoke('owner_action_context', ids)).candidate, undefined, 'nothing can land now');
  assert.equal(
    f
      .current()
      .store.events(0, 2000)
      .filter(e => e.type === 'review.another_requested' && e.task_id === f.task.id).length,
    1,
  );

  // The second review uses the last review the approved plan allows.
  const item = await row(f),
    ticket = await f.mutate('review_reserve', binding(item));
  await f.mutate('review_submit', {
    ...binding(item),
    ticketId: ticket.ticketId,
    verdict: {decision: 'accept', feedback: 'Second look also passes', findings: []},
  });
  const second = (await f.invoke('owner_action_context', ids)).candidate;
  assert.equal(second.anotherReviewAvailable, false);
  await assert.rejects(
    f.mutate('task_review_again', {taskId: f.task.id, expectedIntegrationBinding: second.binding}),
    /no review left/,
  );
  const landed = await f.operation('task_integrate', {
    taskId: f.task.id,
    feedback: 'Owner confirmed after two reviews',
    expectedIntegrationBinding: second.binding,
  });
  assert.equal(
    await git(
      f.repo,
      'rev-list',
      '--count',
      f.goal.manifest.project.baseCommit + '..' + landed.integration.commit,
    ),
    '1',
  );
  await assert.rejects(
    f.mutate('task_review_again', {taskId: f.task.id, expectedIntegrationBinding: second.binding}),
    /has not landed/,
  );
});
