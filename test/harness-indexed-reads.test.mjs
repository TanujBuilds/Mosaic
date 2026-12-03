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

test('capacity snapshot write-scope decisions match a full task scan (R30)', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs');
  const {capacitySnapshot, writeScopeWait, canClaim} = await import('../src/harness/scheduling/capacity.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-capacity-reads-'));
  const c = new Coordinator({root});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  // A small deterministic generator, so a failure reproduces.
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  const pick = list => list[next() % list.length];
  const repo = path.join(root, 'repo');
  const statuses = [
    'queued',
    'running',
    'blocked',
    'stopped',
    'codex_active',
    'accepted',
    'failed',
    'partial',
    'cancelled',
  ];
  const writers = [undefined, false, true, 0, '', 'yes', {}];
  const goalIds = Array.from({length: 6}, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const taskIds = [];
  for (let i = 0; i < 60; i++) {
    const native = pick([null, 'plain', 'candidate']);
    const writerActive = pick(writers);
    const task = {
      id: `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      goalId: pick(goalIds),
      status: pick(statuses),
      spec: {
        kind: pick(['coding', 'coding', 'research']),
        permissions: {writePaths: [pick(['src/', 'docs/', 'src/a.mjs'])]},
      },
      ...(next() % 2 ? {startedAt: 1} : {}),
      ...(next() % 5 === 0 ? {owner: 'lease'} : {}),
      ...(native
        ? {
            native: {
              ...(writerActive === undefined ? {} : {writerActive}),
              ...(native === 'candidate' ? {layout: 'candidate_v1'} : {}),
            },
          }
        : {}),
    };
    taskIds.push(task.id);
    c.store.put('task', task);
  }
  for (const id of goalIds)
    c.store.put('goal', {
      id,
      status: pick(['active', 'completed', 'partial']),
      manifest: {project: {repo: pick([repo, path.join(root, 'other')]), writePaths: ['src/', 'docs/']}},
      ...(next() % 2 ? {integrationOwner: pick(taskIds)} : {}),
      receipt: {tasks: [{status: pick(['stopped', 'accepted'])}]},
    });
  const fast = capacitySnapshot(c);
  const full = {
    ...fast,
    scopeTasks: undefined,
    tasksOf: undefined,
    hasTask: undefined,
    tasks: c.store.all('task'),
  };
  assert.deepEqual(
    fast.activeTasks.map(task => task.id),
    full.tasks
      .filter(
        task =>
          ['running', 'uncertain', 'taking_over'].includes(task.status) && task.spec.actor === 'deepseek',
      )
      .map(task => task.id),
  );
  assert.ok(fast.scopeTasks.length < full.tasks.length, 'the snapshot reads fewer tasks than a full scan');
  const outcomes = new Set();
  for (const goalId of goalIds)
    for (const writePath of ['src/a.mjs', 'docs/b.md', 'lib/c.mjs']) {
      const task = {
        id: '20000000-0000-4000-8000-000000000000',
        goalId,
        status: 'queued',
        spec: {kind: 'coding', actor: 'deepseek', permissions: {writePaths: [writePath]}},
      };
      const goal = c.store.get('goal', goalId);
      const a = writeScopeWait({task, goal, snapshot: fast}),
        b = writeScopeWait({task, goal, snapshot: full});
      assert.deepEqual(a, b, `${goalId} ${writePath}`);
      assert.deepEqual(canClaim({task, goal, snapshot: fast}), canClaim({task, goal, snapshot: full}));
      outcomes.add(a?.reasonCode ?? 'free');
    }
  // Both answers occur, so the comparison is not vacuous.
  assert.ok(outcomes.has('free') && outcomes.has('write_scope_busy'), [...outcomes].join());
});

test('finished writer candidates follow JavaScript truthiness for writerActive', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-writer-candidates-'));
  const c = new Coordinator({root});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const values = {t: true, f: false, z: 0, e: '', s: 'x', zs: '0', o: {}, a: [], n: null};
  for (const [id, writerActive] of Object.entries(values))
    c.store.put('task', {id, goalId: 'g', status: 'accepted', native: {writerActive}});
  c.store.put('task', {id: 'unfinished', goalId: 'g', status: 'queued', native: {writerActive: true}});
  c.store.put('task', {id: 'missing', goalId: 'g', status: 'failed', native: {}});
  const ids = c.store
    .finishedWriterTaskCandidates()
    .map(task => task.id)
    .sort();
  assert.deepEqual(
    ids,
    Object.keys(values)
      .filter(id => values[id])
      .sort(),
  );
});
