import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {startApi} from '../src/harness/api.mjs';
import {ownerInbox} from '../src/harness/owner-inbox.mjs';
import {runOwnerAction} from '../src/beta/owner-actions.mjs';

async function setup(t, {coding = false} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-owner-'));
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
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const d = new Dispatcher({c, config: {beta: true}});
  const invoke = (name, input) => d.invoke(name, input);
  const goal = c.prepareGoal(
    {
      submissionId: 'demo',
      objective: 'Inspect saved work',
      acceptance: ['Evidence'],
      mode: 'deepseek_only',
      environment: 'fixture',
      ...(coding
        ? {
            project: {
              repo: root,
              baseCommit: 'a'.repeat(40),
              readPaths: ['src/', 'checks/'],
              writePaths: ['src/'],
              checks: [{id: 'unit', argv: ['node', 'checks/unit.mjs']}],
            },
          }
        : {}),
    },
    'prepare',
  );
  const output = {
    isTTY: true,
    text: '',
    write(value) {
      this.text += value;
    },
  };
  const perform = (args, ...answers) =>
    runOwnerAction({}, args, {input: {isTTY: true}, output, invoke, ask: async () => answers.shift()});
  return {goal, c, d, invoke, perform, output};
}

test('terminal approves only the exact prepared goal and submits a bound control', async t => {
  const {goal, c, invoke, perform, output} = await setup(t);
  const {items} = await invoke('owner_inbox', {});
  assert.deepEqual(items, (await invoke('observer_snapshot', {})).needsYou.items);
  assert.equal(items[0].binding, goal.hash);
  await perform([items[0].id], 'no');
  assert.equal(c.getGoal(goal.id).status, 'draft');
  await perform([items[0].id], 'yes');
  assert.equal(c.getGoal(goal.id).status, 'active');
  assert.match(output.text, /acceptance/);
  const original = await invoke('owner_action_context', {goalId: goal.id});
  await perform(['pause', goal.id], 'yes');
  await assert.rejects(
    invoke('work_control', {
      goalId: goal.id,
      action: 'resume',
      expectedControlBinding: original.controlBinding,
      idempotencyKey: 'stale',
    }),
    /changed/,
  );
  await perform(['control-' + goal.id], 'yes');
  assert.equal(c.getGoal(goal.id).status, 'active');
  await assert.rejects(
    invoke('work_control', {
      goalId: goal.id,
      action: 'stop',
      expectedControlBinding: original.controlBinding,
      idempotencyKey: 'aba',
    }),
    /changed/,
  );
  await perform(['stop', goal.id], 'yes');
  assert.equal(c.getGoal(goal.id).status, 'stopped');
});

test('question identity rejects stale answers and exact replay does not answer the next question', async t => {
  const {c, goal, invoke, perform} = await setup(t, {coding: true});
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  const task = c.submitTask(
    {
      goalId: goal.id,
      submissionId: 'question',
      kind: 'coding',
      objective: 'Ask',
      acceptance: ['Answers'],
      limits: {questions: 2},
    },
    'submit',
  );
  const ask = text => {
    c.claimNext('worker');
    c.ask(task.id, text, {}, 'worker');
  };
  ask('First?');
  const first = (await invoke('owner_inbox', {})).items[0];
  const body = {
    taskId: task.id,
    expectedQuestionId: first.binding,
    responder: 'user',
    answer: 'One',
    idempotencyKey: 'first-answer',
  };
  await invoke('question_answer', body);
  ask('Second\x1b[31m?');
  assert.equal((await invoke('owner_inbox', {})).items[0].detail, 'Second?');
  await invoke('question_answer', body);
  assert.equal(c.getTask(task.id).status, 'awaiting_user');
  await assert.rejects(
    invoke('question_answer', {...body, idempotencyKey: 'stale-answer'}),
    /question changed/,
  );
  await perform([first.id], 'Two', 'yes');
  assert.deepEqual(
    c.getTask(task.id).answers.map(row => row.text),
    ['One', 'Two'],
  );
});

test('viewer may read the inbox and cannot submit any owner mutation', async t => {
  const {d, goal} = await setup(t),
    token = '1'.repeat(64),
    viewerToken = '2'.repeat(64);
  const api = await startApi({dispatcher: d, token, viewerToken});
  try {
    const call = (name, input) =>
      fetch(api.url + '/api/invoke', {
        method: 'POST',
        headers: {authorization: 'Bearer ' + viewerToken, 'content-type': 'application/json'},
        body: JSON.stringify({name, input}),
      });
    assert.equal((await (await call('owner_inbox', {})).json()).items[0].goalId, goal.id);
    for (const name of [
      'owner_action_context',
      'goal_activate',
      'work_control',
      'question_answer',
      'task_integrate',
    ])
      assert.equal((await call(name, {})).status, 403);
  } finally {
    await api.close();
  }
});

test('older decisions remain addressable after the list fills and terminal confirmation rechecks state', async t => {
  const {c, goal, invoke, output} = await setup(t);
  for (let n = 0; n < 53; n++)
    c.prepareGoal(
      {
        submissionId: 'other-' + n,
        objective: 'Other goal',
        acceptance: ['Evidence'],
        mode: 'deepseek_only',
        environment: 'fixture',
      },
      'other-' + n,
    );
  const list = await invoke('owner_inbox', {});
  assert.equal(list.hasMore, true);
  assert.equal(list.items.length, 50);
  assert.ok(list.items.every(row => row.goalId !== goal.id));
  const [item] = (await invoke('owner_inbox', {itemId: 'approval-' + goal.id})).items;
  assert.equal(item.binding, goal.hash);
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  await assert.rejects(
    runOwnerAction({}, ['pause', goal.id], {
      input: {isTTY: true},
      output,
      invoke,
      ask: async () => {
        c.control({goalId: goal.id, action: 'stop'}, 'concurrent-stop');
        return 'yes';
      },
    }),
    /Control state changed/,
  );
  assert.equal(c.getGoal(goal.id).status, 'stopped');
});

test('a scoped inbox counts and returns only records with unambiguous ownership', async t => {
  const {c, goal, invoke} = await setup(t, {coding: true});
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  const other = c.prepareGoal(
    {
      submissionId: 'elsewhere',
      objective: 'Neighbor-only',
      acceptance: ['Evidence'],
      mode: 'deepseek_only',
      environment: 'fixture',
    },
    'neighbor',
  );
  const put = c.store.db.prepare("INSERT INTO records(kind,id,data) VALUES('task',?,?)");
  const task = {
    id: 'valid',
    goalId: goal.id,
    goalVersion: 1,
    status: 'awaiting_review',
    spec: {kind: 'coding', actor: 'codex', objective: 'Local review'},
  };
  put.run(task.id, JSON.stringify(task));
  for (const [id, version] of [
    ['old', 0],
    ['future', 2],
    ['unversioned', undefined],
  ]) {
    put.run(id, JSON.stringify({...task, id, goalVersion: version}));
    assert.deepEqual((await invoke('owner_inbox', {goalId: goal.id, itemId: 'review-' + id})).items, []);
  }
  for (let i = 0; i < 55; i++) {
    const old = {
      ...task,
      id: 'historical-' + i,
      goalId: other.id,
      spec: {...task.spec, objective: 'Neighbor-only'},
    };
    put.run(
      old.id,
      JSON.stringify(old).replace('"goalId":', '"goalId":' + JSON.stringify(goal.id) + ',"goalId":'),
    );
  }
  const asked = await invoke('owner_inbox', {goalId: goal.id});
  assert.deepEqual(
    asked.items.map(item => item.taskId),
    ['valid'],
  );
  assert.equal(asked.hasMore, false);
  assert.ok(!JSON.stringify(asked).includes('Neighbor-only'));
  assert.equal(
    (await invoke('owner_inbox', {goalId: goal.id, itemId: 'review-historical-3'})).items.length,
    0,
  );
  assert.equal(ownerInbox(c, {goalId: goal.id, actor: 'deepseek'}).items.length, 0);
  const local = await invoke('owner_inbox', {goalId: goal.id, itemId: 'review-valid'});
  assert.deepEqual(local.items, asked.items);
});

test('a question on an unversioned historical goal has no answer action or binding', async t => {
  const {c, goal, invoke} = await setup(t, {coding: true});
  const historical = {...goal, id: 'old-goal', status: 'active'};
  delete historical.version;
  c.store.put('goal', historical);
  const task = {
    id: 'old-question',
    goalId: historical.id,
    status: 'awaiting_user',
    spec: {kind: 'coding', objective: 'Question'},
    questions: [{id: 'old-answer', text: 'Open question'}],
  };
  c.store.put('task', task);
  const item = (await invoke('owner_inbox', {goalId: historical.id, itemId: 'question-' + task.id})).items[0];
  assert.equal(item.action, null);
  assert.equal(item.binding, null);
  assert.equal(
    (await invoke('owner_action_context', {goalId: historical.id, taskId: task.id})).question,
    undefined,
  );
});

test('question lists and both inboxes only offer the same unambiguous current answer', async t => {
  const {c, goal, invoke} = await setup(t, {coding: true});
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  const good = {
    id: 'live-question',
    goalId: goal.id,
    goalVersion: 1,
    status: 'awaiting_user',
    spec: {kind: 'coding', objective: 'Ask'},
    questions: [{id: 'live-answer', text: 'Choose.'}],
  };
  const put = c.store.db.prepare("INSERT INTO records(kind,id,data) VALUES('task',?,?)");
  const expired = {...good, id: 'stale-question', goalVersion: 2};
  const missing = {...good, id: 'no-version'};
  delete missing.goalVersion;
  for (const task of [good, expired, missing]) put.run(task.id, JSON.stringify(task));
  const duplicate = {...good, id: 'ambiguous-question'};
  put.run(
    duplicate.id,
    JSON.stringify(duplicate).replace('"goalVersion":1', '"goalVersion":2,"goalVersion":1'),
  );
  for (const shortScope of [{}, {goalId: goal.id}]) {
    const questions = await invoke('questions_list', shortScope);
    assert.deepEqual(
      questions.map(row => [row.taskId, row.question.id]),
      [[good.id, 'live-answer']],
    );
    const inbox = (await invoke('owner_inbox', shortScope)).items;
    assert.deepEqual(
      inbox.filter(item => item.action === 'answer').map(item => [item.taskId, item.binding]),
      [[good.id, 'live-answer']],
    );
    assert.ok(!inbox.some(item => item.taskId === duplicate.id));
  }
});

test('unanswerable history does not hide current actions on the first inbox page', async t => {
  const {c, goal, invoke} = await setup(t, {coding: true});
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  const fresh = {
    id: 'live-answer',
    goalId: goal.id,
    goalVersion: 1,
    status: 'awaiting_user',
    spec: {kind: 'coding', objective: 'Choose a field'},
    questions: [{id: 'live-id', text: 'Which field?'}],
  };
  c.store.put('task', fresh);
  for (let i = 0; i < 60; i++) c.store.put('task', {...fresh, id: 'stale-' + i, goalVersion: 2});
  for (const scope of [{}, {goalId: goal.id}]) {
    const page = await invoke('owner_inbox', scope);
    assert.deepEqual(
      page.items.map(row => [row.taskId, row.action, row.binding]),
      [[fresh.id, 'answer', 'live-id']],
    );
    assert.equal(page.hasMore, false);
    const history = (await invoke('owner_inbox', {...scope, itemId: 'question-stale-59'})).items;
    assert.deepEqual(
      history.map(row => [row.taskId, row.action, row.binding]),
      [['stale-59', null, null]],
    );
  }
});

test('unusable saved control identities cannot interrupt or crowd out a resumable goal', async t => {
  const {c, goal, invoke} = await setup(t);
  c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  c.control({goalId: goal.id, action: 'pause'}, 'pause');
  for (let i = 0; i < 55; i++) {
    const old = {...goal, id: 'unavailable-' + i, status: i % 2 ? 'paused' : 'stopped'};
    if (i % 4 === 0) delete old.version;
    else if (i % 4 === 1) old.version = -1;
    else if (i % 4 === 2) delete old.hash;
    else old.hash = '';
    c.store.put('goal', old);
    const exact = await invoke('owner_inbox', {goalId: old.id, itemId: 'control-' + old.id});
    assert.deepEqual(
      exact.items.map(row => [row.action, row.binding]),
      [[null, null]],
    );
    assert.equal((await invoke('owner_action_context', {goalId: old.id})).controlBinding, null);
  }
  const page = await invoke('owner_inbox', {});
  assert.equal(page.hasMore, false);
  assert.deepEqual(
    page.items.map(item => [item.goalId, item.action]),
    [[goal.id, 'resume']],
  );
  const expected = await invoke('owner_action_context', {goalId: goal.id});
  assert.equal(page.items[0].binding, expected.controlBinding);
  assert.match(expected.controlBinding, /^[a-f0-9]{64}$/);
});
