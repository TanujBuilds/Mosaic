// Approved split (roadmap R33): the owner approves which pieces exist and which
// worker takes each one together with the goal, and activation creates them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {ProviderRegistry} from '../src/harness/providers/registry.mjs';
import {MAX_BACKLOG_ITEMS, Registry, digest, normalizeGoal} from '../src/harness/contracts.mjs';
import {scopesOverlap} from '../src/harness/scheduling/write-scope.mjs';
import {prepareAssignment} from '../src/harness/assignment-intake.mjs';
import {assignmentSummary, splitLines} from '../src/harness/assignment-summary.mjs';
import {ownerInbox} from '../src/harness/owner-inbox.mjs';
import {runOwnerAction} from '../src/beta/owner-actions.mjs';
import {profile} from './fixtures/mosaic-pb13/public-fixture.mjs';

const profiles = [profile('a', 'http://127.0.0.1:9/v1'), profile('b', 'http://127.0.0.1:10/v1')];
const providers = () => ProviderRegistry({profiles, credentialResolver: () => 'dummy-bearer'});
const project = {
  repo: '/tmp/split-fixture',
  baseCommit: 'a'.repeat(40),
  readPaths: ['src/', 'test/', 'package.json'],
  writePaths: ['src/', 'test/'],
  checks: [
    {id: 'unit', argv: ['node', 'checks/unit.mjs']},
    {id: 'lint', argv: ['node', 'checks/lint.mjs']},
  ],
};
const pool = registry => ({
  providerPolicy: {
    version: 1,
    workers: registry.snapshot(profiles.map(({id, revision}) => ({id, revision}))),
    plannerWorkerId: 'worker-a',
    defaultWorkerId: 'worker-a',
    maxConcurrentTasks: 2,
    capacityGroups: [
      {id: 'group-a', limit: 1},
      {id: 'group-b', limit: 1},
    ],
  },
  routingPolicy: {version: 1, rules: [], defaultWorkerId: 'worker-a'},
  reviewPolicy: {version: 1, source: 'host', hostId: 'codex', fallback: 'wait'},
});
const plain = {
  submissionId: 'legacy',
  objective: 'Keep an approved goal stable',
  acceptance: ['Same hash'],
  mode: 'collaborative',
  environment: 'fixture',
  project,
  limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 2},
};
const pieces = () => [
  {
    key: 'api',
    objective: 'Add the export endpoint',
    readPaths: ['src/', 'package.json'],
    writePaths: ['src/api/'],
    checkIds: ['unit'],
    dependsOnKeys: [],
    worker: 'worker-b',
  },
  {
    key: 'ui',
    objective: 'Show the export button',
    readPaths: ['src/'],
    writePaths: ['src/ui/'],
    dependsOnKeys: ['api'],
    worker: 'coding_app',
  },
  {
    key: 'tests',
    objective: 'Cover the export',
    acceptance: ['The export tests pass'],
    readPaths: ['src/', 'test/'],
    writePaths: ['test/'],
    dependsOnKeys: [],
    worker: 'worker-a',
  },
];
// An undefined value in `extra` removes that field from the draft.
const planned = (registry, change = plan => plan, extra = {}) =>
  Object.fromEntries(
    Object.entries({
      ...plain,
      submissionId: 'split',
      ...pool(registry),
      // Each piece is reviewed separately, so the budget covers one review per piece.
      limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 3},
      plan: change({version: 1, pieces: pieces()}),
      ...extra,
    }).filter(([, value]) => value !== undefined),
  );

function rejects(raw, field, message, {registry = new Registry(), providerRegistry = providers()} = {}) {
  assert.throws(
    () => normalizeGoal(raw, registry, providerRegistry),
    error => {
      assert.equal(error.field, field, error.message);
      assert.match(error.message, message);
      return true;
    },
  );
}

async function coordinator(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-split-'));
  const c = new Coordinator({
    root,
    now: () => 1_000_000,
    providerRegistry: providers(),
    selectedHost: 'codex',
    ...options,
  });
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  return {root, c};
}
const count = (c, table) => c.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const eventTypes = c => c.store.events(0, 1000).map(event => event.type);

test('a valid plan is hashed with the goal, and manifests without one hash exactly as before', () => {
  const registry = providers();
  // Pinned from the source before R33: the approved split must not move these hashes.
  assert.equal(
    digest(normalizeGoal(plain, new Registry())),
    'e6bad80f71f74e23b4a605fc7a3bf870cc46d3e10ee256778656e170a3031316',
  );
  const without = normalizeGoal({...plain, ...pool(registry)}, new Registry(), registry);
  assert.equal(digest(without), '8817c41c817dc125482d9bf804be340073018c0092f886704ae43c60e9ab03db');
  assert.equal(Object.hasOwn(without, 'plan'), false);

  const raw = planned(registry);
  const manifest = normalizeGoal(raw, new Registry(), registry);
  const {plan, ...rest} = manifest;
  const {plan: omitted, ...unplanned} = raw;
  assert.ok(omitted);
  assert.deepEqual(rest, normalizeGoal(unplanned, new Registry(), registry));
  // Omitted acceptance and checkIds stay omitted: the hash covers only the proposal.
  assert.deepEqual(plan, {version: 1, pieces: pieces()});
  assert.notEqual(digest(manifest), digest({...manifest, plan: {version: 1, pieces: pieces().slice(0, 2)}}));
});

test('the goal contract rejects each invalid split with the field at fault', () => {
  const registry = providers();
  const edit = (index, change) => plan => {
    plan.pieces[index] = change(plan.pieces[index]);
    return plan;
  };
  rejects(
    planned(registry, plan => ({...plan, extra: true})),
    'plan',
    /only version and pieces/,
  );
  rejects(
    planned(
      registry,
      edit(0, piece => ({...piece, notes: 'x'})),
    ),
    'plan.pieces.0',
    /unknown field notes/,
  );
  rejects(
    planned(registry, plan => ({...plan, pieces: []})),
    'plan.pieces',
    /List 1–3 pieces/,
  );
  rejects(
    planned(registry, plan => plan, {limits: {hours: 2, maxTasks: 2, reviewAgentRuns: 2}}),
    'plan.pieces',
    /List 1–2 pieces/,
  );
  const many = Array.from({length: MAX_BACKLOG_ITEMS + 1}, (_, index) => ({
    ...pieces()[1],
    key: 'piece' + index,
    writePaths: ['src/part' + index + '.mjs'],
    dependsOnKeys: [],
  }));
  rejects(
    planned(registry, plan => ({...plan, pieces: many}), {
      limits: {hours: 2, maxTasks: 30, reviewAgentRuns: 2},
    }),
    'plan.pieces',
    new RegExp(`List 1–${MAX_BACKLOG_ITEMS} pieces`),
  );
  rejects(
    planned(
      registry,
      edit(2, piece => ({...piece, key: 'api'})),
    ),
    'plan.pieces.2.key',
    /unique key/,
  );
  rejects(
    planned(
      registry,
      edit(1, piece => ({...piece, dependsOnKeys: ['web']})),
    ),
    'plan.pieces.1.dependsOnKeys',
    /No piece has the key web/,
  );
  rejects(
    planned(
      registry,
      edit(0, piece => ({...piece, dependsOnKeys: ['ui']})),
    ),
    'plan.pieces.0.dependsOnKeys',
    /Remove the cycle/,
  );
  rejects(
    planned(
      registry,
      edit(0, piece => ({...piece, readPaths: ['docs/']})),
    ),
    'plan.pieces.0.readPaths',
    /within the approved project readPaths/,
  );
  rejects(
    planned(
      registry,
      edit(0, piece => ({...piece, writePaths: ['package.json']})),
    ),
    'plan.pieces.0.writePaths',
    /within the approved project writePaths/,
  );
  rejects(
    planned(
      registry,
      edit(2, piece => ({...piece, writePaths: ['src/ui/button.mjs']})),
    ),
    'plan.pieces.2.writePaths',
    /overlap piece ui/,
  );
  rejects(
    planned(
      registry,
      edit(1, piece => ({...piece, writePaths: ['src/']})),
    ),
    'plan.pieces.1.writePaths',
    /overlap piece api/,
  );
  rejects(
    planned(registry, plan => plan, {limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 2}}),
    'plan.pieces',
    /This split has 3 pieces but the plan allows 2 review\(s\)\. Set reviewAgentRuns to at least 3/,
  );
  // A Mac disk usually ignores case, so these name the same files.
  assert.equal(scopesOverlap(['src/API/x.mjs'], ['src/api/']), true);
  assert.equal(scopesOverlap(['src/Api/'], ['src/ui/']), false);
  rejects(
    planned(
      registry,
      edit(2, piece => ({...piece, readPaths: ['src/'], writePaths: ['src/API/x.mjs']})),
    ),
    'plan.pieces.2.writePaths',
    /overlap piece api/,
  );
  rejects(
    planned(
      registry,
      edit(0, piece => ({...piece, checkIds: ['e2e']})),
    ),
    'plan.pieces.0.checkIds',
    /approved check IDs: unit, lint/,
  );
  rejects(
    planned(
      registry,
      edit(0, piece => ({...piece, worker: 'worker-z'})),
    ),
    'plan.pieces.0.worker',
    /not in the approved worker pool/,
  );
  // The worker must be allowed by the selected mode.
  rejects(
    planned(registry, plan => plan, {
      mode: 'deepseek_only',
      reviewPolicy: undefined,
      limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 0},
    }),
    'plan.pieces.1.worker',
    /no coding app implementation/,
  );
  const codexOnly = planned(registry, plan => plan, {mode: 'codex_only'});
  delete codexOnly.providerPolicy;
  delete codexOnly.routingPolicy;
  rejects(codexOnly, 'plan.pieces.0.worker', /no API worker/);
  // Without a routing policy only the default worker can be named.
  const unrouted = planned(registry);
  delete unrouted.routingPolicy;
  rejects(unrouted, 'plan.pieces.0.worker', /only the default worker worker-a/);
  rejects(
    planned(registry, plan => plan, {
      mode: 'overnight_review',
      modeVersion: 1,
      reviewPolicy: undefined,
      limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 0},
    }),
    'plan',
    /Overnight review plans its own stages/,
  );
});

test('assignment_prepare lists every plan problem with its field, then saves a valid split', async t => {
  const {root, c} = await coordinator(t);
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
  const manifest = plan => ({
    ...planned(c.providerRegistry),
    project: {
      repo,
      readPaths: ['src/', 'test/', 'package.json', 'checks/'],
      writePaths: ['src/', 'test/'],
      checks: [
        {id: 'unit', argv: ['node', 'checks/unit.mjs']},
        {id: 'lint', argv: ['node', 'checks/unit.mjs']},
      ],
    },
    plan,
  });

  const bad = pieces();
  bad[0].worker = 'worker-z';
  bad[1].writePaths = ['src/api/view.mjs'];
  bad[2].dependsOnKeys = ['docs'];
  bad[2].checkIds = ['e2e'];
  const needs = await prepareAssignment(
    c,
    {...manifest({version: 1, pieces: bad}), limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 2}},
    'bad',
  );
  assert.equal(needs.status, 'needs_input');
  assert.deepEqual(
    needs.issues.map(({code, field}) => [code, field]),
    [
      ['review_budget', 'plan.pieces'],
      ['worker_unavailable', 'plan.pieces.0.worker'],
      ['unknown_check', 'plan.pieces.2.checkIds'],
      ['unknown_dependency', 'plan.pieces.2.dependsOnKeys'],
      ['overlapping_write_scope', 'plan.pieces.1.writePaths'],
    ],
  );
  assert.ok(needs.issues.every(item => !item.message.startsWith('plan.')));
  assert.equal(c.store.all('goal').length, 0);

  const prepared = await prepareAssignment(c, manifest({version: 1, pieces: pieces()}), 'good');
  assert.equal(prepared.status, 'prepared', JSON.stringify(prepared.issues));
  assert.deepEqual(c.store.get('goal', prepared.goalId).manifest.plan, {version: 1, pieces: pieces()});
  assert.deepEqual(
    prepared.summary.plan.pieces.map(({key, worker, writePaths}) => [key, worker, writePaths]),
    [
      ['api', 'Worker b', ['src/api/']],
      ['ui', 'your coding app', ['src/ui/']],
      ['tests', 'Worker a', ['test/']],
    ],
  );
  assert.match(prepared.summary.next, /Activation creates one task per piece/);
  assert.equal(c.store.all('task').length, 0, 'preparing a split creates no task');
});

test('activation creates exactly the planned tasks, once, in the same transaction', async t => {
  const {c} = await coordinator(t);
  const draft = c.prepareGoal(planned(c.providerRegistry), 'prepare');
  assert.equal(c.store.all('task').length, 0);
  // A coding app can compute the old per-piece command keys from the draft, and a
  // mutating tool passes its idempotencyKey straight into this command namespace.
  // Claim them first: activation must not depend on them.
  for (const key of ['api', 'ui', 'tests'])
    c.store.command(
      `plan-task-${digest({goalId: draft.id, goalHash: draft.hash, key})}`,
      {op: 'claim'},
      () => ({}),
    );
  const goal = c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate');
  assert.equal(goal.status, 'active');

  const tasks = c.store.tasksForGoal(goal.id);
  const byObjective = new Map(tasks.map(task => [task.spec.objective, task]));
  const [api, ui, tests] = pieces().map(piece => byObjective.get(piece.objective));
  assert.equal(tasks.length, 3);
  for (const [task, key] of [
    [api, 'api'],
    [ui, 'ui'],
    [tests, 'tests'],
  ])
    assert.equal(task.spec.submissionId, `plan-${digest({goalId: goal.id, goalHash: goal.hash, key})}`);
  assert.deepEqual(
    [api, ui, tests].map(task => [task.spec.kind, task.spec.actor, task.status]),
    [
      ['coding', 'deepseek', 'queued'],
      ['coding', 'codex', 'codex_ready'],
      ['coding', 'deepseek', 'queued'],
    ],
  );
  assert.equal(api.spec.routing.preferredProviderId, 'worker-b');
  assert.equal(tests.spec.routing.preferredProviderId, 'worker-a');
  assert.equal(Object.hasOwn(ui.spec, 'routing'), false);
  assert.deepEqual(api.spec.permissions, {
    readPaths: ['src/', 'package.json'],
    writePaths: ['src/api/'],
    checks: ['unit'],
  });
  assert.deepEqual(ui.spec.permissions, {
    readPaths: ['src/'],
    writePaths: ['src/ui/'],
    checks: ['unit', 'lint'],
  });
  assert.deepEqual(tests.spec.permissions.writePaths, ['test/']);
  assert.deepEqual(api.spec.acceptance, ['Add the export endpoint']);
  assert.deepEqual(tests.spec.acceptance, ['The export tests pass']);
  assert.deepEqual(ui.spec.dependsOn, [api.id]);
  assert.deepEqual(api.spec.dependsOn, []);
  assert.ok(tasks.every(task => task.goalVersion === goal.version));

  const types = eventTypes(c);
  assert.deepEqual(types.slice(types.indexOf('goal.activated')), [
    'goal.activated',
    'task.submitted',
    'task.submitted',
    'task.submitted',
    'plan.activated',
  ]);
  const [activated] = c.store.events(0, 1000).filter(event => event.type === 'plan.activated');
  assert.deepEqual(activated.data.items, [
    {key: 'api', taskId: api.id},
    {key: 'ui', taskId: ui.id},
    {key: 'tests', taskId: tests.id},
  ]);
  assert.deepEqual(new Set(activated.data.taskIds), new Set(tasks.map(task => task.id)));

  // Replays, with the same or a new key, create nothing new.
  const before = {tasks: count(c, 'submissions'), events: count(c, 'events')};
  assert.deepEqual(c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate'), goal);
  c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate-again');
  assert.deepEqual({tasks: count(c, 'submissions'), events: count(c, 'events')}, before);
  assert.equal(c.store.tasksForGoal(goal.id).length, 3);

  // A revision cannot add or change the split: its tasks already exist.
  const revised = planned(c.providerRegistry, plan => ({...plan, pieces: plan.pieces.slice(0, 2)}));
  assert.throws(
    () =>
      new Goals(c).prepareRevision({goalId: goal.id, expectedHash: goal.hash, manifest: revised}, 'revise'),
    /cannot add or change the approved split/,
  );
});

test('without a routing policy, pool pieces go to the default worker with no routing pin', async t => {
  const {c} = await coordinator(t);
  const raw = planned(
    c.providerRegistry,
    plan => ({
      ...plan,
      pieces: plan.pieces.map(piece =>
        piece.worker === 'worker-b' ? {...piece, worker: 'worker-a'} : piece,
      ),
    }),
    {routingPolicy: undefined},
  );
  const draft = c.prepareGoal(raw, 'prepare');
  assert.equal(Object.hasOwn(draft.manifest, 'routingPolicy'), false);
  c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate');
  const workers = c.store.tasksForGoal(draft.id).filter(task => task.spec.actor === 'deepseek');
  assert.equal(workers.length, 2);
  for (const task of workers) {
    assert.equal(Object.hasOwn(task.spec, 'routing'), false);
    assert.equal(task.providerBinding.providerId, 'worker-a');
  }
});

test('a failed piece fails the whole activation and leaves no task', async t => {
  const {c} = await coordinator(t);
  const draft = c.prepareGoal(planned(c.providerRegistry), 'prepare');
  const before = {submissions: count(c, 'submissions'), events: count(c, 'events')};
  const submit = c.submitTaskInCommand;
  let calls = 0;
  c.submitTaskInCommand = function (...args) {
    if (++calls === 2) throw Error('Fixture refuses the second piece');
    return submit.apply(this, args);
  };
  assert.throws(() => c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate'), /second piece/);
  assert.equal(c.store.get('goal', draft.id).status, 'draft');
  assert.equal(c.store.all('task').length, 0);
  assert.deepEqual({submissions: count(c, 'submissions'), events: count(c, 'events')}, before);
  assert.equal(eventTypes(c).includes('goal.activated'), false);

  // The same approval activates cleanly once the fault is gone.
  c.submitTaskInCommand = submit;
  c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate');
  assert.equal(c.store.tasksForGoal(draft.id).length, 3);
});

test('the owner sees the split before approving it', async t => {
  const {c} = await coordinator(t, {beta: true});
  const draft = c.prepareGoal(planned(c.providerRegistry), 'prepare');
  const summary = assignmentSummary(draft.manifest);
  assert.deepEqual(splitLines(summary.plan), [
    'Split you approve with this goal (3 pieces):',
    '  1. api: Add the export endpoint · worker: Worker b · files: src/api/ · reads: src/, package.json · checks: unit (skips lint)',
    '  2. ui: Show the export button · worker: your coding app · files: src/ui/ · reads: src/ · after api',
    '  3. tests: Cover the export · worker: Worker a · files: test/ · reads: src/, test/',
  ]);
  // A piece that reads the whole project and runs every check says nothing extra.
  const whole = normalizeGoal(
    planned(c.providerRegistry, plan => ({
      ...plan,
      pieces: [{...plan.pieces[2], readPaths: ['package.json', 'test/', 'src/']}],
    })),
    new Registry(),
    c.providerRegistry,
  );
  assert.deepEqual(splitLines(assignmentSummary(whole).plan), [
    'Split you approve with this goal (1 piece):',
    '  1. tests: Cover the export · worker: Worker a · files: test/',
  ]);
  assert.equal(Object.hasOwn(assignmentSummary(normalizeGoal(plain, new Registry())), 'plan'), false);
  assert.deepEqual(splitLines(undefined), []);

  const [item] = ownerInbox(c).items;
  assert.equal(item.action, 'activate');
  assert.equal(
    item.detail,
    'Review the prepared goal, scope, limits and its split: api (Worker b; skips lint), ui (your coding app), tests (Worker a).',
  );

  // mosaic act shows the split lines right before asking, then activates it.
  const d = new Dispatcher({c, config: {beta: true}});
  const output = {
    isTTY: true,
    text: '',
    write(value) {
      this.text += value;
    },
  };
  await runOwnerAction({}, [item.id], {
    input: {isTTY: true},
    output,
    invoke: (name, input) => d.invoke(name, input),
    ask: async () => 'yes',
  });
  assert.match(
    output.text,
    /Split you approve with this goal \(3 pieces\):\n {2}1\. api: Add the export endpoint · worker: Worker b · files: src\/api\/ · reads: src\/, package\.json · checks: unit \(skips lint\)\n/,
  );
  assert.equal(c.store.get('goal', draft.id).status, 'active');
  assert.equal(c.store.tasksForGoal(draft.id).length, 3);
});
