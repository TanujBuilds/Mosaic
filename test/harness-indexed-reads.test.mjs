import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {withDeliveryRecords} from '../src/harness/delivery-records.mjs';
import {Store} from '../src/harness/store.mjs';

async function store(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-indexed-reads-'));
  const s = new Store(root);
  t.after(async () => {
    s.close();
    await rm(root, {recursive: true, force: true});
  });
  return s;
}

const task = (id, goalId, extra = {}) => ({id, goalId, spec: {kind: 'coding'}, status: 'queued', ...extra});
const goalA = 'aaaaaaaa-0000-4000-8000-000000000001';
const goalB = 'bbbbbbbb-0000-4000-8000-000000000002';

test('tasksForGoal returns the same tasks in the same order as a full scan', async t => {
  const s = await store(t);
  const ids = [];
  for (let i = 0; i < 12; i++) {
    const id = `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
    ids.push(id);
    s.put('task', task(id, i % 3 ? goalA : goalB));
  }
  // Rewriting a row keeps its rowid, so order is unchanged.
  s.put('task', task(ids[4], goalA, {status: 'running'}));
  // SQLite rejects nesting deeper than 1000; JSON.parse accepts it.
  // Store.put cannot serialize this depth, so insert historical bytes directly.
  s.db
    .prepare("INSERT INTO records(kind,id,data) VALUES('task','deep',?)")
    .run(
      JSON.stringify(task('deep', goalA)).replace(
        '{"id"',
        `{"result":${'['.repeat(1300)}0${']'.repeat(1300)},"id"`,
      ),
    );
  // SQLite resolves $.goalId to a key that only starts with goalId before an escaped NUL.
  s.db
    .prepare("INSERT INTO records(kind,id,data) VALUES('task','nul',?)")
    .run(`{"goalId\\u0000x":"${goalB}","goalId":"${goalA}","id":"nul","spec":{"kind":"coding"}}`);
  for (const goal of [goalA, goalB, 'cccccccc-0000-4000-8000-000000000003']) {
    const ids = list => list.map(item => item.id);
    assert.deepEqual(ids(s.tasksForGoal(goal)), ids(s.all('task').filter(item => item.goalId === goal)));
  }
  assert.ok(s.tasksForGoal(goalA).some(item => item.id === 'deep'));
  assert.ok(s.tasksForGoal(goalA).some(item => item.id === 'nul'));
  assert.equal(s.taskCount(), 14);
});

test('delivery record filters match an unfiltered scan and still reject duplicate members', async t => {
  const s = await store(t);
  const ids = [
    '10000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000003',
  ];
  s.put('task', task(ids[0], goalA, {status: 'awaiting_user'}));
  s.put('task', task(ids[1], goalB, {status: 'awaiting_user'}));
  s.put('task', task(ids[2], goalA, {status: 'accepted'}));
  // A tampered row whose JSON names goalA first and goalB last. JSON.parse keeps goalB;
  // json_extract may read goalA. decode rejects duplicates, so neither scan returns it.
  const tampered = '10000000-0000-4000-8000-000000000004';
  s.db
    .prepare("INSERT INTO records(kind,id,data) VALUES('task',?,?)")
    .run(
      tampered,
      `{"id":"${tampered}","goalId":"${goalA}","spec":{"kind":"coding"},"status":"awaiting_user","goalId":"${goalB}"}`,
    );
  const matches = item => item.goalId === goalA && item.status === 'awaiting_user';
  const [plain, filtered, none] = withDeliveryRecords(s.db, records => [
    [...records.matching('task', matches)].map(item => item.id),
    [...records.matching('task', matches, {where: {goalId: goalA, status: ['awaiting_user']}})].map(
      item => item.id,
    ),
    [...records.matching('task', matches, {where: {status: []}})],
  ]);
  assert.deepEqual(filtered, plain);
  assert.deepEqual(filtered, [ids[0]]);
  assert.deepEqual(none, []);
  assert.throws(
    () =>
      withDeliveryRecords(s.db, records => [
        ...records.matching('task', matches, {where: {"x') OR 1=1 --": 1}}),
      ]),
    /Invalid delivery record filter/,
  );
});

test('queue priorities from unfinished tasks match a full scan for every unfinished task', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-queue-priorities-'));
  const c = new Coordinator({root});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const row = (id, status, priority, dependsOn = []) => ({
    id,
    goalId: goalA,
    status,
    spec: {kind: 'coding', priority, dependsOn},
  });
  // A blocking task raises its unfinished dependency, including through another
  // unfinished task, but a finished task in the middle stops the chain.
  for (const value of [
    row('dep-deep', 'queued', 'background'),
    row('dep', 'suspended', 'background', ['dep-deep']),
    row('top', 'queued', 'blocking', ['dep']),
    row('done-mid', 'accepted', 'background', ['behind-done']),
    row('behind-done', 'queued', 'background'),
    row('wants-done', 'running', 'blocking', ['done-mid']),
    row('old', 'failed', 'blocking', ['loose']),
    row('loose', 'queued', 'normal'),
  ])
    c.store.put('task', value);
  const unfinished = c.store.unfinishedTasks();
  const full = c.effectivePriorities(c.store.all('task')),
    fast = c.effectivePriorities(unfinished);
  for (const task of unfinished) assert.equal(fast.get(task.id), full.get(task.id), task.id);
  assert.equal(fast.get('dep-deep'), fast.get('top'));
  assert.ok(fast.get('behind-done') < fast.get('wants-done'));
  assert.ok(fast.get('loose') < full.get('old'));
});
