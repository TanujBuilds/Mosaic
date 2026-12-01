import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {mkdtemp, writeFile, mkdir, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Registry, normalizeGoal, normalizeTask, digest} from '../src/harness/contracts.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Worker} from '../src/harness/worker.mjs';

const project = {
  repo: '/tmp/overnight-test',
  baseCommit: 'a'.repeat(40),
  readPaths: ['src/', 'checks/', '.gitignore'],
  writePaths: ['src/'],
  checks: [
    {id: 'starter', argv: ['node', 'checks/starter.mjs']},
    {id: 'unit', argv: ['node', 'checks/unit.mjs']},
    {id: 'final', argv: ['node', 'checks/final.mjs']},
  ],
};
const policy = {preflightCheckIds: ['starter'], finalOnlyCheckIds: ['final']};
const raw = (extra = {}) => ({
  submissionId: 'overnight',
  objective: 'Build staged fixture',
  acceptance: ['Full protected final suite'],
  mode: 'overnight_review',
  environment: 'fixture',
  project,
  ...extra,
});
function fixture(t, extra = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'overnight-v2-')),
    c = new Coordinator({root});
  t.after(() => {
    c.close();
    rmSync(root, {recursive: true, force: true});
  });
  const g = c.prepareGoal(raw({overnightPolicy: policy, ...extra}), 'prepare');
  return {c, g, config: {environment: 'fixture'}};
}
const stage = (key, role = 'implementation', dependsOn = []) => ({
  key,
  kind: 'coding',
  role,
  objective: key,
  acceptance: ['Verified stage'],
  dependsOn,
  permissions: {
    readPaths: project.readPaths,
    writePaths: ['src/'],
    checks: role === 'final' ? ['starter', 'unit', 'final'] : ['unit'],
  },
});

test('new overnight uses v2, legacy and other modes keep exact manifests', () => {
  const r = new Registry();
  assert.equal(r.mode('overnight_review').version, 2);
  assert.equal(r.mode('overnight_review', 1).version, 1);
  const legacy = normalizeGoal(raw({modeVersion: 1}), r);
  assert.equal(Object.hasOwn(legacy, 'overnightPolicy'), false);
  for (const mode of ['collaborative', 'deepseek_only', 'codex_only'])
    assert.equal(Object.hasOwn(normalizeGoal(raw({mode}), r), 'overnightPolicy'), false);
  const v2 = normalizeGoal(raw({overnightPolicy: policy}), r);
  assert.equal(v2.limits.taskLimits.coding.seconds, 7200);
  assert.equal(v2.overnightPolicy.maxBatches, 20);
  assert.throws(
    () =>
      normalizeTask({submissionId: 'stage', kind: 'coding', objective: 'work', acceptance: ['works']}, v2, r),
    /permissions/,
  );
});
test('v2 refuses activation without exact successful preflight and spends nothing', t => {
  const {c, g} = fixture(t);
  assert.throws(() => c.activateGoal({goalId: g.id, hash: g.hash}, 'activate'), /preflight/i);
  assert.deepEqual(c.store.spent(g.id), {});
  assert.equal(c.getGoal(g.id).status, 'draft');
});
test('v2 graph rejection is atomic for missing permissions, missing final, future gates and disconnected stages', async t => {
  for (const bad of [
    () => {
      const a = stage('a');
      delete a.permissions;
      return [a, stage('z', 'final', ['a'])];
    },
    () => [stage('a')],
    () => [
      {...stage('a'), permissions: {...stage('a').permissions, checks: ['final']}},
      stage('z', 'final', ['a']),
    ],
    () => [stage('a'), stage('b'), stage('z', 'final', ['b'])],
  ]) {
    const f = fixture(t);
    f.c.store.tx(() => {
      const g = f.c.store.get('goal', f.g.id);
      g.status = 'active';
      g.activatedAt = f.c.now();
      g.deadline = f.c.now() + 3600000;
      f.c.store.put('goal', g);
    });
    let calls = 0;
    const w = new Worker({
      ...f,
      provider: {
        complete: async () => {
          calls++;
          return {content: JSON.stringify({tasks: bad()})};
        },
      },
    });
    for (let i = 0; i < 3; i++) await w.planner.tick();
    const g = f.c.getGoal(f.g.id);
    assert.equal(g.tasks.length, 0);
    assert.equal(g.planning.status, 'blocked');
    assert.equal(calls, 3);
    assert.equal(g.planning.spent, 3);
  }
});
test('v2 valid graph pins explicit gates and final transitively depends on all stages', async t => {
  const f = fixture(t);
  f.c.store.tx(() => {
    const g = f.c.store.get('goal', f.g.id);
    Object.assign(g, {status: 'active', activatedAt: f.c.now(), deadline: f.c.now() + 3600000});
    f.c.store.put('goal', g);
  });
  const w = new Worker({
    ...f,
    provider: {
      complete: async () => ({
        content: JSON.stringify({
          tasks: [stage('a'), stage('b', 'implementation', ['a']), stage('z', 'final', ['b'])],
        }),
      }),
    },
  });
  await w.planner.tick();
  const g = f.c.getGoal(f.g.id);
  assert.equal(g.tasks.length, 3);
  assert.deepEqual(g.tasks[0].spec.permissions.checks, ['unit']);
  assert.equal(g.tasks.at(-1).spec.role, 'final');
});

import {execFileSync} from 'node:child_process';
import {OvernightPreflight} from '../src/harness/overnight-preflight.mjs';
async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'overnight-repo-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  await mkdir(path.join(root, 'src'));
  await mkdir(path.join(root, 'checks'));
  await writeFile(path.join(root, '.gitignore'), 'node_modules/\n');
  await writeFile(path.join(root, 'src/a.mjs'), 'export const a=1;\n');
  await writeFile(
    path.join(root, 'checks/starter.mjs'),
    "import fs from 'node:fs';fs.copyFileSync('.gitignore','.overnight-output/staged-ignore');\n",
  );
  for (const args of [
    ['init'],
    ['config', 'user.name', 'Fixture'],
    ['config', 'user.email', 'fixture@invalid'],
    ['add', '.'],
    ['commit', '-m', 'base'],
  ])
    execFileSync('git', args, {cwd: root, stdio: 'pipe'});
  return {
    ...project,
    readPaths: [...project.readPaths],
    writePaths: [...project.writePaths],
    repo: root,
    baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim(),
    checks: project.checks.map(c =>
      c.id === 'starter' ? {...c, argv: [process.execPath, 'checks/starter.mjs']} : c,
    ),
  };
}
test('exact sandbox preflight rejects undeclared tracked input before model spending', async t => {
  const p = await repository(t),
    f = fixture(t, {project: {...p, readPaths: ['src/', 'checks/']}});
  const receipt = await new OvernightPreflight({c: f.c}).run({goalId: f.g.id, hash: f.g.hash}, 'preflight');
  assert.equal(receipt.passed, false);
  assert.match(JSON.stringify(receipt), /starter|permission|denied/i);
  assert.throws(() => f.c.activateGoal({goalId: f.g.id, hash: f.g.hash}, 'activate'), /preflight/i);
  assert.deepEqual(f.c.store.spent(f.g.id), {});
});
test('successful exact preflight permits activation but changed dependencies invalidate receipt', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  const preflight = new OvernightPreflight({c: f.c});
  const receipt = await preflight.run({goalId: f.g.id, hash: f.g.hash}, 'preflight');
  assert.equal(receipt.passed, true, JSON.stringify(receipt));
  assert.equal(receipt.approvalHash, f.g.hash);
  await mkdir(path.join(p.repo, 'node_modules'), {recursive: true});
  await writeFile(path.join(p.repo, 'node_modules/changed.txt'), 'different dependency');
  assert.throws(() => f.c.activateGoal({goalId: f.g.id, hash: f.g.hash}, 'activate'), /preflight|changed/i);
  assert.equal(f.c.getGoal(f.g.id).status, 'draft');
});

import {Journal} from '../src/project/journal.mjs';
import {parseOvernightReply} from '../src/harness/overnight-protocol.mjs';
import {effectiveIntegrationChecks} from '../src/harness/overnight.mjs';
test('raw failure classes receive precise diagnostics without JSON repair', () => {
  for (const [raw, diagnostic] of [
    ['{"type":"finish_stage","summary":"done"} trailing summary', /JSON/],
    ['{"type":"finish_stage" "summary":"done"}', /JSON/],
    [JSON.stringify({type: 'apply_changes', edits: []}), /summary/],
    [
      JSON.stringify({
        type: 'apply_changes',
        summary: 'x',
        edits: [{path: 'src/a.mjs', action: 'write', baseHash: 'a'.repeat(63) + 'x', content: 'x'}],
      }),
      /baseHash/,
    ],
  ])
    assert.throws(() => parseOvernightReply(raw), diagnostic);
});
function activateFixture(f) {
  f.c.store.tx(() => {
    const g = f.c.store.get('goal', f.g.id);
    Object.assign(g, {status: 'active', activatedAt: f.c.now(), deadline: f.c.now() + 3600000});
    f.c.store.put('goal', g);
  });
}
test('more than two files apply in multiple durable batches before the first stage gate', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  let calls = 0,
    gates = 0;
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      actor: 'deepseek',
      role: 'implementation',
      objective: 'Create three files',
      acceptance: ['three files'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  const provider = {
    complete: async () => {
      calls++;
      if (calls <= 2)
        return {
          finishReason: 'stop',
          content: JSON.stringify({
            type: 'apply_changes',
            summary: 'batch',
            edits: (calls === 1 ? ['b', 'c'] : ['d']).map(name => ({
              path: `src/${name}.mjs`,
              action: 'write',
              baseHash: null,
              content: `export const ${name}=1;`,
            })),
          }),
        };
      return {
        finishReason: 'stop',
        content: JSON.stringify({type: 'finish_stage', summary: 'Three complete files'}),
      };
    },
  };
  const checksFactory = () => ({
    verify: async () => ({verified: true}),
    run: async checks => {
      if (checks.some(c => c.id === 'unit')) gates++;
      return checks.map(c => ({id: c.id, passed: true}));
    },
  });
  const w = new Worker({...f, provider, checksFactory});
  for (let n = 0; n < 20 && f.c.getTask(task.id).status !== 'awaiting_legacy_review'; n++) await w.tick();
  const done = f.c.getTask(task.id);
  assert.equal(done.status, 'awaiting_legacy_review', JSON.stringify(done.feedback));
  assert.equal(done.attempts, 1);
  assert.equal(done.spent.model, 3);
  assert.equal(gates, 1);
  for (const name of ['b', 'c', 'd'])
    assert.match(await readFile(path.join(done.result.worktree, `src/${name}.mjs`), 'utf8'), /export/);
  const journal = await new Journal(path.join(f.c.store.root, 'coding'), task.id).load();
  assert.equal(journal.events.filter(e => e.type === 'edits.applied').length, 2);
  assert.equal(done.checkpoint.batch, 2);
});
test('three protocol failures spend three requests and exhaust one attempt', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'One attempt',
      acceptance: ['works'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
      limits: {attempts: 1},
    },
    'submit',
  );
  const w = new Worker({
    ...f,
    provider: {complete: async () => ({content: '{"type":"apply_changes","edits":[]}'})},
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => {
        if (checks.some(c => c.id === 'unit')) throw Error('Invalid output must not run stage checks');
        return checks.map(c => ({id: c.id, passed: true}));
      },
    }),
  });
  for (let n = 0; n < 12 && f.c.getTask(task.id).status !== 'blocked'; n++) await w.tick();
  const failed = f.c.getTask(task.id);
  assert.equal(failed.attempts, 1);
  assert.equal(failed.spent.model, 3);
  assert.equal(failed.status, 'blocked');
  assert.equal(failed.feedback.filter(f => f.kind === 'protocol').length, 3);
});
test('intermediate integration excludes future gates; final includes every check', t => {
  const f = fixture(t);
  const task = {id: 'b', goalId: f.g.id, spec: {role: 'implementation', permissions: {checks: ['unit']}}};
  assert.deepEqual(
    effectiveIntegrationChecks(f.c, task, f.g.manifest).map(c => c.id),
    ['starter', 'unit'],
  );
  assert.deepEqual(
    effectiveIntegrationChecks(f.c, {...task, spec: {...task.spec, role: 'final'}}, f.g.manifest).map(
      c => c.id,
    ),
    ['starter', 'unit', 'final'],
  );
});

import {OvernightLifecycle, deriveOvernightState} from '../src/harness/overnight-lifecycle.mjs';
test('durable blocker and failed local alert survive deadline and service recreation', async t => {
  const f = fixture(t);
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'stage',
      acceptance: ['works'],
      permissions: {readPaths: project.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  f.c.store.tx(() => {
    const t = f.c.store.get('task', task.id);
    Object.assign(t, {status: 'blocked', reason: 'Protected starter input missing'});
    f.c.store.put('task', t);
    f.c.emit('task.blocked', t.goalId, t.id, {reason: t.reason});
  });
  let delivery = 0;
  const monitor = new OvernightLifecycle({
    c: f.c,
    notify: async () => {
      delivery++;
      throw Error('OS suppressed alert');
    },
    power: {sync() {}, close() {}},
  });
  await monitor.tick();
  const first = f.c.store.get('overnight_run', f.g.id);
  assert.equal(first.phase, 'blocked');
  assert.match(first.firstBlocker.reason, /starter input/);
  assert.equal(delivery, 1);
  await new OvernightLifecycle({
    c: f.c,
    notify: async () => {
      delivery++;
    },
    power: {sync() {}, close() {}},
  }).tick();
  assert.equal(delivery, 1);
  f.c.now = () => f.g.createdAt + 10 * 3600000;
  await monitor.tick();
  const expired = f.c.store.get('overnight_run', f.g.id);
  assert.equal(expired.phase, 'expired');
  assert.deepEqual(expired.firstBlocker, first.firstBlocker);
  assert.ok(f.c.store.all('notification_delivery').some(d => d.status === 'failed'));
  const report = JSON.parse(await readFile(expired.reportPath, 'utf8'));
  assert.equal(report.result, 'expired');
  assert.match(report.continuation, /original|separate|authorization/i);
});
test('completion automatically finalizes only all reviewed integrations and writes report', async t => {
  const f = fixture(t);
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'z',
      kind: 'coding',
      role: 'final',
      objective: 'Final',
      acceptance: ['all checks'],
      permissions: {
        readPaths: project.readPaths,
        writePaths: ['src/'],
        checks: project.checks.map(c => c.id),
      },
    },
    'submit',
  );
  const monitor = new OvernightLifecycle({c: f.c, notify: async () => {}, power: {sync() {}, close() {}}});
  f.c.store.tx(() => {
    const t = f.c.store.get('task', task.id);
    t.status = 'accepted';
    t.result = {checks: []};
    t.integration = {
      commit: 'b'.repeat(40),
      checks: project.checks.map(c => ({id: c.id, passed: true})),
      review: 'codex_legacy',
    };
    t.legacyDecision = {decision: 'accept'};
    t.reviews = 1;
    f.c.store.put('task', t);
    f.c.store.put('overnight_plan', {
      id: f.g.id,
      approvalHash: f.g.hash,
      tasks: [t.id],
      specHashes: [t.hash],
    });
  });
  await monitor.tick();
  const goal = f.c.getGoal(f.g.id);
  assert.equal(goal.status, 'completed');
  assert.ok(goal.receiptHash);
  const run = f.c.store.get('overnight_run', f.g.id),
    report = JSON.parse(await readFile(run.reportPath, 'utf8'));
  assert.equal(report.receiptHash, goal.receiptHash);
  assert.equal(report.tasks[0].reviews, 1);
  await monitor.tick();
  assert.equal(f.c.store.all('notification').filter(n => n.kind === 'completion').length, 1);
});
test('questions and uncertain owners derive attention even when goal label says active', () => {
  const goal = {status: 'active', deadline: 1000},
    task = {
      id: 'x',
      status: 'awaiting_user',
      questions: [{id: 'q', text: 'Need decision'}],
      spec: {dependsOn: []},
    };
  assert.equal(deriveOvernightState(goal, [task], null, 0).phase, 'waiting-answer');
  assert.equal(
    deriveOvernightState(
      goal,
      [{...task, status: 'uncertain', owner: 'unknown', reason: 'Ambiguous inference'}],
      null,
      0,
    ).phase,
    'blocked',
  );
});

import {waitForState} from '../src/harness/wait.mjs';
test('observer continuation starts at supplied cursor and never replays old storm history', async () => {
  let clock = 0;
  const inputs = [];
  const result = await waitForState({
    target: 'task',
    id: 'test',
    cursor: 9100,
    timeoutMs: 50,
    now: () => clock,
    sleep: async ms => {
      clock += ms;
    },
    invoke: async (name, input) => {
      inputs.push({name, input});
      if (name === 'task_get') return {id: 'test', status: inputs.length > 2 ? 'accepted' : 'running'};
      clock += 1;
      return {events: [{seq: 9101}], cursor: 9101};
    },
  });
  assert.equal(inputs[0].name, 'task_get');
  assert.equal(inputs[1].input.after, 9100);
  assert.equal(result.cursor, 9101);
  assert.equal(result.outcome, 'ready');
});

test('known non-dispatch waits inside original reconnect window; ambiguous inference never resends', async t => {
  for (const outcome of ['not_dispatched', 'unknown']) {
    const p = await repository(t),
      f = fixture(t, {project: p});
    activateFixture(f);
    const task = f.c.submitTask(
      {
        goalId: f.g.id,
        submissionId: 'a',
        kind: 'coding',
        role: 'implementation',
        objective: 'Wait safely',
        acceptance: ['works'],
        permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
      },
      'submit',
    );
    let calls = 0;
    const provider = {
      complete: async () => {
        calls++;
        const e = Error('provider unavailable');
        e.requestOutcome = outcome;
        throw e;
      },
      availability: async () => {
        throw Error('offline');
      },
    };
    const w = new Worker({
      ...f,
      provider,
      checksFactory: () => ({verify: async () => ({}), run: async () => []}),
    });
    for (let n = 0; n < 5; n++) await w.tick();
    let saved = f.c.getTask(task.id);
    assert.equal(saved.status, outcome === 'unknown' ? 'uncertain' : 'suspended');
    assert.equal(calls, 1);
    const deadline = saved.deadline,
      attempts = saved.attempts;
    for (let n = 0; n < 5; n++) await w.tick();
    assert.equal(calls, 1);
    assert.equal(f.c.getTask(task.id).deadline, deadline);
    assert.equal(f.c.getTask(task.id).attempts, attempts);
    if (outcome === 'not_dispatched') {
      assert.ok(saved.providerWait.until <= deadline);
      f.c.now = () => saved.providerWait.until + 1;
      await w.tick();
      saved = f.c.getTask(task.id);
      assert.equal(saved.status, 'blocked');
      assert.match(saved.reason, /reconnect/i);
    }
  }
});

test('saved model response and applied batch replay without a duplicate provider call or write', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Crash safe batch',
      acceptance: ['file exists'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  let calls = 0;
  const provider = {
    complete: async () => {
      calls++;
      return {
        content: JSON.stringify({
          type: 'apply_changes',
          summary: 'saved',
          edits: [{path: 'src/new.mjs', action: 'write', baseHash: null, content: 'export const saved=1;'}],
        }),
      };
    },
  };
  const checksFactory = () => ({
    verify: async () => ({}),
    run: async checks => checks.map(c => ({id: c.id, passed: true})),
  });
  const worker = new Worker({...f, provider, checksFactory, owner: 'replay-owner'});
  await worker.tick();
  await worker.model(f.c.getTask(task.id), 'replay-owner', 'code-1-0', []);
  await worker.tick();
  let pending = f.c.getTask(task.id);
  assert.equal(pending.checkpoint.phase, 'apply');
  const source = await worker.adapters.coding.open(pending);
  await source.workspace.apply(
    `${task.id}/attempt-1/batch-0`,
    {writePaths: ['src/']},
    pending.checkpoint.reply.edits,
  );
  const before = await readFile(path.join(source.workspace.root, 'src/new.mjs'), 'utf8');
  await new Worker({...f, provider, checksFactory, owner: 'replay-owner'}).tick();
  pending = f.c.getTask(task.id);
  assert.equal(pending.checkpoint.batch, 1);
  assert.equal(calls, 1);
  assert.equal(pending.spent.model, 1);
  assert.equal(await readFile(path.join(source.workspace.root, 'src/new.mjs'), 'utf8'), before);
  const journal = await new Journal(path.join(f.c.store.root, 'coding'), task.id).load();
  assert.equal(journal.events.filter(e => e.type === 'edits.applied').length, 1);
});

test('three stages complete through real sandbox gates, check-gated revision, serial integration and automatic report', async t => {
  const p = await repository(t);
  await mkdir(path.join(p.repo, 'docs'));
  await writeFile(
    path.join(p.repo, 'checks/unit.mjs'),
    "import fs from 'node:fs';import assert from 'node:assert/strict';for(const n of ['one','two','three'])assert.ok(fs.existsSync('src/'+n+'.mjs'));\n",
  );
  await writeFile(
    path.join(p.repo, 'checks/app.mjs'),
    "import fs from 'node:fs';import assert from 'node:assert/strict';assert.ok(fs.existsSync('src/app.mjs'));\n",
  );
  await writeFile(
    path.join(p.repo, 'checks/final.mjs'),
    "import fs from 'node:fs';import assert from 'node:assert/strict';for(const n of ['src/app.mjs','src/reviewed.mjs','docs/implementation.md'])assert.ok(fs.existsSync(n),n);\n",
  );
  execFileSync('git', ['add', '.'], {cwd: p.repo});
  execFileSync('git', ['commit', '-m', 'protected staged fixture'], {cwd: p.repo});
  p.baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: p.repo, encoding: 'utf8'}).trim();
  p.readPaths = [...p.readPaths, 'docs/'];
  p.writePaths = ['src/', 'docs/'];
  p.checks = [
    p.checks[0],
    {id: 'unit', argv: [process.execPath, 'checks/unit.mjs']},
    {id: 'app', argv: [process.execPath, 'checks/app.mjs']},
    {id: 'final', argv: [process.execPath, 'checks/final.mjs']},
  ];
  const f = fixture(t, {project: p});
  const receipt = await new OvernightPreflight({c: f.c}).run({goalId: f.g.id, hash: f.g.hash}, 'preflight');
  assert.equal(receipt.passed, true, JSON.stringify(receipt));
  f.c.activateGoal({goalId: f.g.id, hash: f.g.hash}, 'activate');
  const planned = [
    stage('schema'),
    stage('app', 'implementation', ['schema']),
    stage('final', 'final', ['app']),
  ].map(s => ({
    ...s,
    permissions: {
      readPaths: p.readPaths,
      writePaths: p.writePaths,
      checks: s.key === 'schema' ? ['unit'] : s.key === 'app' ? ['unit', 'app'] : p.checks.map(c => c.id),
    },
  }));
  let reviews = 0;
  const responses = new Map();
  const write = (file, content) => ({path: file, action: 'write', baseHash: null, content});
  const provider = {
    complete: async messages => {
      const input = JSON.parse(messages.at(-1).content);
      if (input.goal) return {content: JSON.stringify({tasks: planned}), finishReason: 'stop'};
      const key = input.task.objective + '-' + input.attempt,
        n = responses.get(key) ?? 0;
      responses.set(key, n + 1);
      let edits = [];
      if (key === 'schema-1' && n === 0)
        edits = [write('src/one.mjs', 'export const one=1;'), write('src/two.mjs', 'export const two=2;')];
      if (key === 'schema-1' && n === 1)
        edits = [
          write('src/three.mjs', 'export const three=3;'),
          write('docs/implementation.md', '# DeepSeek implementation plan\nSchema, app, final verification.'),
        ];
      if (key === 'schema-2' && n === 0) edits = [write('src/reviewed.mjs', 'export const reviewed=true;')];
      if (key === 'app-1' && n === 0) edits = [write('src/app.mjs', 'export const app=true;')];
      return {
        finishReason: 'stop',
        content: JSON.stringify(
          edits.length
            ? {type: 'apply_changes', summary: 'bounded batch', edits}
            : {type: 'finish_stage', summary: 'Stage ready'},
        ),
      };
    },
  };
  const reviewer = {
    reviewCode: async ({stage}) => {
      reviews++;
      return {
        decision: stage.objective === 'schema' && reviews === 1 ? 'revise' : 'accept',
        feedback:
          stage.objective === 'schema' && reviews === 1
            ? 'Add src/reviewed.mjs to capture requested review correction'
            : 'Protected stage accepted',
        unverified: [],
      };
    },
  };
  await new Worker({...f, provider, reviewer}).drain({maxSteps: 100});
  const goal = f.c.getGoal(f.g.id);
  assert.equal(
    goal.status,
    'completed',
    JSON.stringify(goal.tasks.map(t => ({status: t.status, reason: t.reason}))),
  );
  assert.equal(reviews, 4);
  assert.equal(goal.tasks[0].attempts, 2);
  assert.equal(goal.tasks[0].reviews, 2);
  assert.deepEqual(
    goal.tasks[0].integration.checks.map(c => c.id),
    ['starter', 'unit'],
  );
  assert.deepEqual(
    goal.tasks[1].integration.checks.map(c => c.id),
    ['starter', 'unit', 'app'],
  );
  assert.deepEqual(
    goal.tasks[2].integration.checks.map(c => c.id),
    ['starter', 'unit', 'app', 'final'],
  );
  assert.ok(goal.receiptHash);
  const saved = JSON.parse(await readFile(goal.overnightRun.reportPath, 'utf8'));
  assert.equal(saved.result, 'completed');
  assert.equal(saved.tasks.length, 3);
});

test('valid stale hash applies nothing and requires explicit fresh read before correction', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Correct stale hash',
      acceptance: ['corrected file'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  let calls = 0;
  const provider = {
    complete: async messages => {
      calls++;
      const input = JSON.parse(messages.at(-1).content),
        entry =
          input.files.find(f => f.path === 'src/a.mjs') ?? input.inventory.find(f => f.path === 'src/a.mjs');
      if (calls === 3)
        return {
          content: JSON.stringify({
            type: 'read_files',
            summary: 'Refresh after stale hash',
            paths: ['src/a.mjs'],
          }),
        };
      if (calls === 5) return {content: JSON.stringify({type: 'finish_stage', summary: 'Done'})};
      const baseHash =
        calls === 1 ? entry.hash.slice(0, -1) + (entry.hash.endsWith('3') ? '7' : '3') : entry.hash;
      return {
        content: JSON.stringify({
          type: 'apply_changes',
          summary: 'Correct',
          edits: [{path: 'src/a.mjs', action: 'write', baseHash, content: 'export const a=2;\n'}],
        }),
      };
    },
  };
  const w = new Worker({
    ...f,
    provider,
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    }),
  });
  for (let n = 0; n < 20 && f.c.getTask(task.id).status !== 'awaiting_legacy_review'; n++) await w.tick();
  const saved = f.c.getTask(task.id);
  assert.equal(saved.status, 'awaiting_legacy_review', JSON.stringify(saved.feedback));
  assert.equal(saved.spent.model, 5);
  assert.equal(saved.attempts, 1);
  assert.equal(saved.feedback.filter(f => f.kind === 'protocol').length, 2);
  assert.match(saved.feedback[1].text, /fresh read/);
  const journal = await new Journal(path.join(f.c.store.root, 'coding'), task.id).load();
  assert.equal(journal.events.filter(e => e.type === 'edits.applied').length, 1);
  assert.equal(await readFile(path.join(saved.result.worktree, 'src/a.mjs'), 'utf8'), 'export const a=2;\n');
});
test('legacy normalized goal hashes match the original source implementation', async () => {
  const {pathToFileURL} = await import('node:url');
  let code = execFileSync(
    'git',
    ['show', 'fa95be6a129b048ecca8010bfb56c2f5f1b5311a:src/harness/contracts.mjs'],
    {encoding: 'utf8'},
  );
  code = code.replace(
    "'../project/contracts.mjs'",
    JSON.stringify(new URL('../src/project/contracts.mjs', import.meta.url).href),
  );
  const original = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  for (const mode of ['collaborative', 'deepseek_only', 'codex_only', 'overnight_review']) {
    const input = raw({mode, modeVersion: 1});
    assert.equal(digest(normalizeGoal(input)), original.digest(original.normalizeGoal(input)), mode);
  }
});

test('trusted build staging copies only approved inventory and never undisclosed root files', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Scoped build',
      acceptance: ['only inputs'],
      permissions: {readPaths: ['src/'], writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  const w = new Worker({...f});
  const {workspace} = await w.adapters.coding.open(task);
  await workspace.initialize();
  const {CheckRunner} = await import('../src/project/sandbox.mjs'),
    runner = new CheckRunner(workspace);
  assert.equal(typeof runner.stageInputs, 'function');
  const staged = await runner.stageInputs();
  assert.deepEqual(staged.files, ['src/a.mjs']);
  assert.equal(await readFile(path.join(staged.root, 'src/a.mjs'), 'utf8'), 'export const a=1;\n');
  await assert.rejects(readFile(path.join(staged.root, '.gitignore')), {code: 'ENOENT'});
});

test('sandbox infrastructure denial stops instead of consuming product-code attempts', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Infra denial',
      acceptance: ['works'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  let calls = 0;
  const w = new Worker({
    ...f,
    provider: {
      complete: async () => {
        calls++;
        return {content: JSON.stringify({type: 'finish_stage', summary: 'Ready'})};
      },
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks =>
        checks.map(c => ({
          id: c.id,
          passed: c.id === 'starter',
          code: c.id === 'starter' ? 0 : 1,
          stderr: c.id === 'starter' ? '' : "EACCES: permission denied, copyfile '.gitignore'",
        })),
    }),
  });
  for (let n = 0; n < 8 && f.c.getTask(task.id).status !== 'blocked'; n++) await w.tick();
  const saved = f.c.getTask(task.id);
  assert.equal(saved.status, 'blocked');
  assert.equal(saved.attempts, 1);
  assert.equal(saved.spent.model, 1);
  assert.equal(calls, 1);
  assert.match(saved.reason, /infrastructure/i);
});

test('history storm can exhaust observer calls without ending independent run supervision', async t => {
  const f = fixture(t);
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Still executing',
      acceptance: ['works'],
      permissions: {readPaths: project.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  f.c.store.tx(() => {
    for (let i = 0; i < 5000; i++)
      f.c.store.event('model.output', {
        goalId: f.g.id,
        taskId: task.id,
        data: {content: 'fixture'},
        at: f.c.now(),
      });
  });
  const monitor = new OvernightLifecycle({
    c: f.c,
    notify: async () => assert.fail('No alert for unchanged executing progress'),
    power: {sync() {}, close() {}},
  });
  await monitor.tick();
  const before = f.c.getTask(task.id);
  const observed = await waitForState({
    target: 'task',
    id: task.id,
    cursor: 0,
    timeoutMs: 10000,
    invoke: async (name, input) => {
      if (name === 'task_get') return f.c.getTask(input.taskId);
      const events = f.c.store.events(input.after, 200);
      return {events, cursor: events.at(-1)?.seq ?? input.after};
    },
  });
  assert.equal(observed.reason, 'request_limit');
  await monitor.tick();
  assert.equal(f.c.store.get('overnight_run', f.g.id).phase, 'implementation');
  assert.deepEqual(f.c.getTask(task.id), before);
});

import {Dispatcher} from '../src/harness/tools.mjs';
import http from 'node:http';
test('interrupted preflight operation cannot prevent fresh coordinator startup or duplicate completed checks', async t => {
  for (const completed of [false, true]) {
    const p = await repository(t),
      f = fixture(t, {project: p});
    let receipt = null;
    if (completed)
      receipt = await new OvernightPreflight({c: f.c}).run({goalId: f.g.id, hash: f.g.hash}, 'preflight');
    const key = 'interrupted-preflight',
      input = {goalId: f.g.id, hash: f.g.hash},
      operation = f.c.store.command(key, {op: 'operation.launch', name: 'overnight_preflight', input}, () => {
        const record = {
          id: '9f2390c0-7dd5-4a4a-9c91-8fe867111111',
          name: 'overnight_preflight',
          input,
          key,
          status: 'pending',
          taskId: null,
        };
        f.c.store.put('operation', record);
        return record;
      });
    const fresh = new Coordinator({root: f.c.store.root});
    t.after(() => fresh.close());
    fresh.acquireWorker('fresh-service-owner');
    const dispatcher = new Dispatcher({
      c: fresh,
      worker: new Worker({
        c: fresh,
        config: f.config,
        provider: {complete: async () => assert.fail('Recovery launches no model')},
      }),
    });
    await dispatcher.recoverOperations('fresh-service-owner');
    await dispatcher.whenIdle();
    const recovered = fresh.store.get('operation', operation.id);
    assert.equal(recovered.status, completed ? 'completed' : 'failed');
    if (completed) assert.equal(recovered.result.receiptHash, receipt.receiptHash);
    else assert.match(recovered.error, /interrupted|quiescen/i);
    assert.deepEqual(fresh.store.spent(f.g.id), {});
    assert.equal(fresh.getGoal(f.g.id).status, 'draft');
  }
});
test('healthy provider reconnect is initialized after planner and coding service restart', async t => {
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const b of req) raw += b;
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/models')) return res.end(JSON.stringify({data: [{id: 'fixture-model'}]}));
    const payload = JSON.parse(raw),
      input = JSON.parse(payload.messages.at(-1).content);
    const content = input.goal
      ? JSON.stringify({tasks: [stage('a'), stage('z', 'final', ['a'])]})
      : JSON.stringify({type: 'finish_stage', summary: 'Resumed'});
    res.end(JSON.stringify({model: 'fixture-model', choices: [{message: {content}, finish_reason: 'stop'}]}));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  for (const kind of ['planner', 'coding']) {
    const p = await repository(t),
      f = fixture(t, {project: p});
    activateFixture(f);
    const unavailable = {
      complete: async () => {
        const e = Error('provider unavailable');
        e.requestOutcome = 'not_dispatched';
        throw e;
      },
    };
    const checkFactory = () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    });
    const old = new Worker({...f, provider: unavailable, checksFactory: checkFactory});
    let task;
    if (kind === 'coding') {
      task = f.c.submitTask(
        {
          goalId: f.g.id,
          submissionId: 'a',
          kind: 'coding',
          role: 'implementation',
          objective: 'Restart',
          acceptance: ['works'],
          permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
        },
        'submit',
      );
      await old.tick();
      await old.tick();
    } else await old.planner.tick();
    const record = kind === 'coding' ? f.c.getTask(task.id) : f.c.store.get('planning', f.g.id),
      originalDeadline = f.c.getGoal(f.g.id).deadline;
    assert.ok(record.providerWait);
    f.c.now = () => record.providerWait.retryAt + 1;
    const fresh = new Worker({
      ...f,
      provider: null,
      config: {
        environment: 'fixture',
        deepseekBaseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        deepseekModelId: 'fixture-model',
      },
      checksFactory: checkFactory,
    });
    if (kind === 'planner') {
      await fresh.planner.tick();
      assert.equal(f.c.getGoal(f.g.id).planning.status, 'completed');
      assert.equal(f.c.getGoal(f.g.id).planning.spent, 2);
    } else {
      await fresh.tick();
      const resumed = f.c.getTask(task.id);
      assert.equal(resumed.providerWait, undefined);
      assert.equal(resumed.checkpoint.phase, 'checks');
      assert.equal(resumed.attempts, record.attempts);
      assert.equal(resumed.deadline, record.deadline);
      assert.equal(resumed.spent.model, 2);
    }
    assert.equal(f.c.getGoal(f.g.id).deadline, originalDeadline);
  }
});
test('task pause and stop remain honest controlled phases without false blocker alerts', async t => {
  for (const action of ['pause', 'stop']) {
    const f = fixture(t);
    activateFixture(f);
    const task = f.c.submitTask(
      {
        goalId: f.g.id,
        submissionId: 'a',
        kind: 'coding',
        role: 'implementation',
        objective: 'Controlled',
        acceptance: ['works'],
        permissions: {readPaths: project.readPaths, writePaths: ['src/'], checks: ['unit']},
      },
      'submit',
    );
    f.c.control({taskId: task.id, action}, 'control');
    const power = [];
    const monitor = new OvernightLifecycle({
      c: f.c,
      notify: async () => assert.fail('Control is not a blocker'),
      power: {sync: active => power.push(active), close() {}},
    });
    await monitor.tick();
    const run = f.c.store.get('overnight_run', f.g.id);
    assert.equal(run.phase, action === 'pause' ? 'paused' : 'stopped');
    assert.equal(run.firstBlocker, null);
    assert.equal(power.at(-1), false);
    const report = JSON.parse(await readFile(run.reportPath, 'utf8'));
    assert.doesNotMatch(report.continuation, /continues independently/);
    assert.match(report.continuation, /resume/i);
  }
});
test('blocking review feedback is the durable first blocker even after prior planner correction', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Review blocker',
      acceptance: ['works'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  f.c.store.put('planning', {
    id: f.g.id,
    goalId: f.g.id,
    status: 'completed',
    reason: 'Old planner JSON error',
  });
  const w = new Worker({
    ...f,
    provider: {complete: async () => ({content: JSON.stringify({type: 'finish_stage', summary: 'Ready'})})},
    reviewer: {
      reviewCode: async () => ({
        decision: 'blocked',
        feedback: 'Missing required integer overflow handling',
        unverified: [],
      }),
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    }),
  });
  for (let n = 0; n < 10 && f.c.getTask(task.id).status !== 'blocked'; n++) await w.tick();
  const run = f.c.store.get('overnight_run', f.g.id);
  assert.match(run.firstBlocker.reason, /integer overflow/);
  assert.doesNotMatch(run.firstBlocker.reason, /Old planner/);
  assert.match(await readFile(run.markdownPath, 'utf8'), /integer overflow/);
});

import {fileURLToPath} from 'node:url';
import {spawn as spawnChild} from 'node:child_process';
test('fresh serve recovers an interrupted preflight without shutting down the coordinator', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p}),
    key = 'interrupted-preflight-startup',
    input = {goalId: f.g.id, hash: f.g.hash};
  f.c.store.command(key, {op: 'operation.launch', name: 'overnight_preflight', input}, () => {
    const op = {
      id: '5a199532-9a1c-45ac-9aea-3303d8888888',
      name: 'overnight_preflight',
      input,
      key,
      status: 'pending',
      taskId: null,
    };
    f.c.store.put('operation', op);
    return op;
  });
  const configFile = path.join(f.c.store.root, 'fixture-config.json');
  await writeFile(configFile, JSON.stringify({environment: 'fixture'}));
  const child = spawnChild(
    process.execPath,
    [
      fileURLToPath(new URL('../src/harness/cli.mjs', import.meta.url)),
      'serve',
      '--root',
      f.c.store.root,
      '--config',
      configFile,
      '--port',
      '0',
    ],
    {stdio: ['ignore', 'pipe', 'pipe']},
  );
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });
  let ready = '',
    stderr = '';
  child.stderr.on('data', b => (stderr += b));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Service startup timeout: ' + stderr)), 10000);
    child.stdout.on('data', b => {
      ready += b;
      if (ready.includes('\n')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(Error('Service exited before ready ' + code + ': ' + stderr));
    });
  });
  assert.equal(JSON.parse(ready.trim()).status, 'ready');
  child.kill('SIGTERM');
  const exit = await new Promise(resolve => child.once('exit', code => resolve(code)));
  assert.equal(exit, 0, stderr);
  assert.equal(f.c.store.get('operation', '5a199532-9a1c-45ac-9aea-3303d8888888').status, 'failed');
  assert.equal(f.c.getGoal(f.g.id).status, 'draft');
  assert.deepEqual(f.c.store.spent(f.g.id), {});
});

test('v2 reviewer receives approved read-only reference contents before deciding', async t => {
  const p = await repository(t);
  await writeFile(
    path.join(p.repo, 'TASK.md'),
    'Approved integer cents requirements and overflow semantics.\n',
  );
  await writeFile(path.join(p.repo, 'outside.txt'), 'Undisclosed input');
  execFileSync('git', ['add', '.'], {cwd: p.repo});
  execFileSync('git', ['commit', '-m', 'review references'], {cwd: p.repo});
  p.baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: p.repo, encoding: 'utf8'}).trim();
  p.readPaths.push('TASK.md');
  const f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Review supplied references',
      acceptance: ['Read TASK.md'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  let packet;
  const w = new Worker({
    ...f,
    provider: {complete: async () => ({content: JSON.stringify({type: 'finish_stage', summary: 'Ready'})})},
    reviewer: {
      reviewCode: async input => {
        packet = input;
        return {decision: 'blocked', feedback: 'Fixture inspection complete', unverified: []};
      },
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    }),
  });
  for (let n = 0; n < 8 && !packet; n++) await w.tick();
  assert.ok(packet);
  assert.ok(Array.isArray(packet.evidence.referenceFiles));
  assert.match(packet.evidence.referenceFiles.find(f => f.path === 'TASK.md').content, /integer cents/);
  assert.match(
    packet.evidence.referenceFiles.find(f => f.path === 'checks/starter.mjs').content,
    /copyFileSync/,
  );
  assert.ok(!packet.evidence.referenceFiles.some(f => f.path === 'outside.txt' || f.path === 'src/a.mjs'));
});
test('v2 fulfilled read is acknowledged in the next model input rather than replaying an identical prompt', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Read once then finish',
      acceptance: ['Read fulfilled'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
    },
    'submit',
  );
  const inputs = [];
  const w = new Worker({
    ...f,
    provider: {
      complete: async messages => {
        const input = JSON.parse(messages.at(-1).content);
        inputs.push(input);
        return {
          content: JSON.stringify(
            input.previousAction?.type === 'read_files' && input.previousAction.fulfilled
              ? {type: 'finish_stage', summary: 'The read is fulfilled; stage ready'}
              : {type: 'read_files', paths: ['src/a.mjs'], summary: 'Confirm current file'},
          ),
        };
      },
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    }),
  });
  for (let n = 0; n < 6 && f.c.getTask(task.id).status !== 'awaiting_legacy_review'; n++) await w.tick();
  const saved = f.c.getTask(task.id);
  assert.equal(saved.status, 'awaiting_legacy_review');
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1].exchange, 1);
  assert.equal(inputs[1].previousAction.files[0].path, 'src/a.mjs');
  assert.equal(
    inputs[1].previousAction.files[0].hash,
    inputs[1].files.find(f => f.path === 'src/a.mjs').hash,
  );
  assert.equal(saved.spent.model, 2);
});
async function evidenceRetryFixture(t) {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'a',
      kind: 'coding',
      role: 'implementation',
      objective: 'Evidence-only recovery',
      acceptance: ['Reviewed unchanged candidate'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: ['unit']},
      limits: {modelCalls: 1},
    },
    'submit',
  );
  let reviews = 0;
  const w = new Worker({
    ...f,
    provider: {
      complete: async () => ({content: JSON.stringify({type: 'finish_stage', summary: 'Passing candidate'})}),
    },
    reviewer: {
      reviewCode: async () => ({
        decision: ++reviews === 1 ? 'revise' : 'accept',
        feedback:
          reviews === 1 ? 'Supply approved reference contents, no code change required' : 'Evidence complete',
        unverified: [],
      }),
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    }),
  });
  for (let n = 0; n < 10 && f.c.getTask(task.id).reviews !== 1; n++) await w.tick();
  f.c.store.tx(() => {
    const t = f.c.store.get('task', task.id);
    t.status = 'blocked';
    t.reason = 'Request budget limit reached';
    f.c.store.put('task', t);
  });
  const saved = f.c.getTask(task.id);
  return {
    ...f,
    w,
    task: saved,
    input: {
      taskId: saved.id,
      expectedTaskHash: saved.hash,
      expectedResultHash: digest(saved.result),
      reason: 'Coordinator review-reference delivery repaired; candidate bytes unchanged',
    },
  };
}
test('evidence-only retry uses remaining review with no model/attempt/deadline reset and is idempotent', async t => {
  const f = await evidenceRetryFixture(t);
  assert.equal(typeof f.w.legacyReview.repairEvidence, 'function');
  const before = f.c.getTask(f.task.id);
  await f.w.legacyReview.repairEvidence(f.input, 'evidence-repair');
  const queued = f.c.getTask(f.task.id);
  assert.equal(queued.status, 'awaiting_legacy_review');
  assert.equal(queued.attempts, before.attempts);
  assert.deepEqual(queued.spent, before.spent);
  assert.equal(queued.deadline, before.deadline);
  await f.w.legacyReview.repairEvidence(f.input, 'evidence-repair');
  await f.w.drain();
  const accepted = f.c.getTask(f.task.id);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.spent.model, 1);
  assert.equal(accepted.reviews, 2);
  assert.equal(accepted.spent.codexReview, 2);
  assert.equal(accepted.attempts, before.attempts);
  await f.w.legacyReview.repairEvidence(f.input, 'evidence-repair');
  assert.equal(f.c.store.all('review_evidence_repair').length, 1);
  assert.equal(f.c.getTask(f.task.id).spent.codexReview, 2);
});
test('evidence-only retry rejects candidate edits and exhausted or ambiguous review authority', async t => {
  for (const fault of ['changed', 'exhausted', 'reserved']) {
    const f = await evidenceRetryFixture(t);
    assert.equal(typeof f.w.legacyReview.repairEvidence, 'function');
    if (fault === 'changed') {
      const source = await f.w.adapters.coding.open(f.task),
        entry = await source.workspace.content('src/a.mjs');
      await source.workspace.apply('changed-after-review', {writePaths: ['src/']}, [
        {path: 'src/a.mjs', action: 'write', baseHash: entry.hash, content: 'export const a=99;'},
      ]);
    } else
      f.c.store.tx(() => {
        const t = f.c.store.get('task', f.task.id);
        if (fault === 'exhausted') t.reviews = t.spec.limits.reviews;
        else t.checkpoint.legacyReviewKey = 'legacy-review-uncertain';
        f.c.store.put('task', t);
      });
    await assert.rejects(
      () => f.w.legacyReview.repairEvidence(f.input, 'evidence-repair'),
      /changed|review|uncertain|remaining|candidate/i,
    );
    assert.equal(f.c.getTask(f.task.id).status, 'blocked');
    assert.equal(f.c.getTask(f.task.id).spent.model, 1);
  }
});
test('final v2 review includes current source contents even when the final diff is empty', async t => {
  const p = await repository(t),
    f = fixture(t, {project: p});
  activateFixture(f);
  const task = f.c.submitTask(
    {
      goalId: f.g.id,
      submissionId: 'final',
      kind: 'coding',
      role: 'final',
      objective: 'Review integrated final source',
      acceptance: ['Source available'],
      permissions: {readPaths: p.readPaths, writePaths: ['src/'], checks: p.checks.map(c => c.id)},
    },
    'submit',
  );
  let packet;
  const w = new Worker({
    ...f,
    provider: {
      complete: async () => ({
        content: JSON.stringify({type: 'finish_stage', summary: 'Verify existing source'}),
      }),
    },
    reviewer: {
      reviewCode: async input => {
        packet = input;
        return {decision: 'blocked', feedback: 'Fixture inspection complete', unverified: []};
      },
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks => checks.map(c => ({id: c.id, passed: true})),
    }),
  });
  for (let n = 0; n < 8 && !packet; n++) await w.tick();
  assert.ok(packet);
  assert.equal(packet.evidence.diff, '');
  assert.equal(
    packet.evidence.referenceFiles.find(f => f.path === 'src/a.mjs')?.content,
    'export const a=1;\n',
  );
});

test('optional launch check policy is exact-bound, final-only, and preserves existing v2 hashes', () => {
  assert.equal(
    digest(normalizeGoal(raw({overnightPolicy: policy}))),
    '23c8dfbb12aee782f1a01f9c8f80b62dff01248f68dfa85e9ba7a3464db25ff1',
  );
  const p = {...project, checks: [...project.checks, {id: 'launch', argv: ['node', 'checks/launch.mjs']}]};
  const g = normalizeGoal(
    raw({
      project: p,
      overnightPolicy: {...policy, finalOnlyCheckIds: ['final', 'launch'], launchCheckIds: ['launch']},
    }),
  );
  assert.deepEqual(g.overnightPolicy.launchCheckIds, ['launch']);
  assert.throws(
    () => normalizeGoal(raw({project: p, overnightPolicy: {...policy, launchCheckIds: ['launch']}})),
    /final-only/,
  );
  assert.throws(
    () => normalizeGoal(raw({project: p, overnightPolicy: {...policy, launchCheckIds: ['unknown']}})),
    /launch|check/i,
  );
});
test('final reviewer receives actual accepted diffs, batch/revision provenance and declared launch output', async t => {
  const p = await repository(t);
  p.checks = [...p.checks, {id: 'launch', argv: ['node', 'checks/launch.mjs']}];
  const f = fixture(t, {
    project: p,
    overnightPolicy: {...policy, finalOnlyCheckIds: ['final', 'launch'], launchCheckIds: ['launch']},
  });
  activateFixture(f);
  const planned = [stage('core'), stage('final', 'final', ['core'])].map(s => ({
    ...s,
    permissions: {
      readPaths: p.readPaths,
      writePaths: p.writePaths,
      checks: s.role === 'final' ? p.checks.map(c => c.id) : ['unit'],
    },
  }));
  let coreCalls = 0,
    finalPacket;
  const w = new Worker({
    ...f,
    provider: {
      complete: async messages => {
        const input = JSON.parse(messages.at(-1).content);
        if (input.goal) return {content: JSON.stringify({tasks: planned})};
        if (input.task.objective === 'core' && coreCalls++ < 2) {
          const names = coreCalls === 1 ? ['one', 'two'] : ['three'];
          return {
            content: JSON.stringify({
              type: 'apply_changes',
              summary: 'Applied core batch',
              edits: names.map(n => ({
                path: 'src/' + n + '.mjs',
                action: 'write',
                baseHash: null,
                content: 'export const ' + n + '=1;',
              })),
            }),
          };
        }
        return {content: JSON.stringify({type: 'finish_stage', summary: 'Ready'})};
      },
    },
    reviewer: {
      reviewCode: async input => {
        if (input.stage.role === 'final') finalPacket = input;
        return {decision: 'accept', feedback: 'Fixture accepts supplied evidence', unverified: []};
      },
    },
    checksFactory: () => ({
      verify: async () => ({}),
      run: async checks =>
        checks.map(c => ({
          id: c.id,
          passed: true,
          code: 0,
          stdout: c.id === 'launch' ? '{"count":1,"totalCents":125,"total":"1.25"}\n' : '',
        })),
    }),
  });
  await w.drain();
  assert.ok(finalPacket);
  assert.ok(finalPacket.evidence.acceptedDiffs.some(d => d.diff.includes('src/one.mjs')));
  assert.equal(finalPacket.evidence.acceptedStages.length, 1);
  assert.equal(finalPacket.evidence.acceptedStages[0].batchesBeforeFirstGate, 2);
  assert.equal(finalPacket.evidence.acceptedStages[0].reviewHistory[0].decision, 'accept');
  assert.deepEqual(finalPacket.evidence.launchEvidence.checkIds, ['launch']);
  assert.equal(finalPacket.evidence.launchEvidence.checks[0].code, 0);
  assert.match(finalPacket.evidence.launchEvidence.checks[0].stdout, /"totalCents":125/);
  assert.equal(finalPacket.evidence.overnightLifecycle.completionReceipt, 'pending_after_final_integration');
  assert.equal(finalPacket.evidence.overnightLifecycle.execution.coordinatorLeaseMatches, false);
  assert.equal(f.c.getGoal(f.g.id).status, 'completed');
});
import {ProjectFrontier} from '../src/project/providers.mjs';
test('v2 frontier stage review does not require future completion receipts before acceptance', async () => {
  const frontier = Object.create(ProjectFrontier.prototype);
  let prompt;
  frontier.call = async p => {
    prompt = p;
    return {decision: 'accept', feedback: 'Fixture', unverified: []};
  };
  await frontier.reviewCode({
    stage: {role: 'final'},
    evidence: {checks: [], overnightLifecycle: {completionReceipt: 'pending_after_final_integration'}},
  });
  assert.match(prompt, /post-acceptance|post-final|after final integration/i);
  assert.match(prompt, /do not require/i);
});
