import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {createOutcomeDemo} from '../src/harness/outcomes/demo.mjs';
import {readOutcomeSnapshot} from '../src/harness/outcomes/snapshot.mjs';
import {summarizeOutcomes} from '../src/harness/outcomes/aggregate.mjs';

const report = (stateRoot, goalId) => summarizeOutcomes(readOutcomeSnapshot({stateRoot, goalId}));

function temp(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'mosaic-outcomes-public-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

test('a closed fixture snapshot and the Dispatcher agree over its live SQLite connection', async t => {
  const fixture = await createOutcomeDemo(temp(t));
  const {stateRoot, goalId} = fixture;
  const closed = report(stateRoot, goalId);
  assert.equal(closed.counts.acceptedCoding, 1);
  assert.equal(closed.counts.attempted, 2);
  assert.equal(closed.counts.queued, 1);
  assert.equal(closed.usage.input.knownTokens, 10);
  const c = new Coordinator({root: stateRoot});
  t.after(() => c.close());
  const dispatcher = new Dispatcher({c});
  const toolReport = await dispatcher.invoke('outcomes_report', {goalId});
  assert.deepEqual(toolReport.counts, closed.counts);
  assert.deepEqual(toolReport.usage, closed.usage);
  const page = await dispatcher.invoke('outcomes_report', {goalId, limit: 1});
  assert.equal(page.counts.tasks, 1);
  assert.equal(page.coverage.complete, false);
  assert.ok(page.coverage.nextCursor);
  const continuation = await dispatcher.invoke('outcomes_report', {
    goalId,
    limit: 2,
    cursor: page.coverage.nextCursor,
  });
  assert.equal(continuation.counts.tasks, 2);
  assert.equal(continuation.coverage.complete, false);
  assert.equal(continuation.coverage.nextCursor, null);
});

test('a later unreadable integration event prevents acceptance by an older receipt', async t => {
  const {stateRoot, goalId} = await createOutcomeDemo(temp(t));
  const c = new Coordinator({root: stateRoot});
  try {
    const integrated = c.store.all('task').find(task => task.status === 'accepted');
    c.store.db
      .prepare("INSERT INTO events(at,goal_id,task_id,type,data) VALUES(?,?,?,'task.integrated',?)")
      .run(Date.now(), goalId, integrated.id, '{');
  } finally {
    c.close();
  }
  const saved = report(stateRoot, goalId);
  assert.equal(saved.coverage.complete, false);
  assert.equal(saved.counts.acceptedCoding, 0);
  const unverified = saved.tasks.find(task => task.sourceStatus === 'accepted');
  assert.equal(unverified.usefulAccepted, null);
  assert.equal(unverified.reason, 'integration_event_missing_or_mismatched');
});

test('an interrupted live fixture reports uncertainty for a reservation with no saved request link', async t => {
  const c = new Coordinator({root: temp(t)});
  t.after(() => c.close());
  const goal = c.prepareGoal(
    {
      submissionId: 'interrupt-goal',
      objective: 'Observe interruption',
      acceptance: ['Track the reservation'],
      mode: 'collaborative',
      environment: 'fixture',
    },
    'prepare',
  );
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  const task = c.submitTask(
    {
      goalId: goal.id,
      submissionId: 'interrupted',
      kind: 'consult',
      objective: 'Answer a fixture question',
      acceptance: ['Give a short answer'],
    },
    'submit',
  );
  assert.equal(c.claimNext('worker').id, task.id);
  const request = c.reserve(task.id, {key: 'consult-1', kind: 'model'}, 'worker');
  c.interruptWorker();
  assert.equal(c.getTask(task.id).status, 'uncertain');
  const interrupted = c.store.events().find(event => event.type === 'task.uncertain');
  assert.equal(interrupted.data.requestId, null);

  const report = await new Dispatcher({c}).invoke('outcomes_report', {goalId: goal.id});
  const row = report.usage.requests.find(row => row.id === request.id);
  assert.equal(row.status, 'reserved');
  assert.equal(row.uncertain, true);
  assert.equal(row.observedStart, false);
});

for (const beta of [false, true]) {
  test(`Dispatcher exposes a read-only outcomes report in ${beta ? 'beta' : 'core'}`, async t => {
    const root = temp(t);
    const c = new Coordinator({root, beta});
    t.after(() => c.close());
    const dispatcher = new Dispatcher({c, config: {beta}});
    const definition = dispatcher.tools().find(tool => tool.name === 'outcomes_report');
    assert.equal(definition?.annotations.readOnlyHint, true);
    const before = c.store.revision();
    const result = await dispatcher.invoke('outcomes_report', {format: 'json'});
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.counts.tasks, 0);
    assert.equal(result.counts.acceptanceRate.value, null);
    assert.equal(c.store.revision(), before);
    await assert.rejects(
      dispatcher.invoke('outcomes_report', {format: 'markdown'}),
      /Markdown outcome report was removed/,
    );
    await assert.rejects(dispatcher.invoke('outcomes_report', {format: 'html'}), /json or scorecard/);
    assert.equal(c.store.revision(), before);
    await assert.rejects(dispatcher.invoke('outcomes_report', {stateRoot: root}), /stateRoot/i);
    await assert.rejects(dispatcher.invoke('outcomes_report', {idempotencyKey: 'test'}), /idempotencyKey/i);
  });
}
