import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {readFile, writeFile, chmod} from 'node:fs/promises';
import {fixture, goal, candidate, accept} from './fixtures/mosaic-pb14-integration/fixture.mjs';
import {digest} from '../src/harness/contracts.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {git} from '../src/project/process.mjs';
import {
  endpoint,
  profile,
  fixture as runtimeFixture,
  advance,
  evidence,
} from './fixtures/mosaic-pb14/runtime.mjs';
import {claimAvailable} from '../src/harness/routing/runtime.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Worker} from '../src/harness/worker.mjs';
import {inferenceResource} from '../src/harness/scheduling/capacity.mjs';

async function accepted(t, {legacy = false, finalize = true} = {}) {
  const f = await fixture(t),
    g = goal(f, 'prior', {legacy}),
    a = await candidate(f, g, 'a');
  await a.finish();
  const done = await accept(f, a.task);
  if (finalize)
    new Goals(f.c).finalize({goalId: g.id, summary: 'Completed checked prior result'}, 'prior-complete');
  return {...f, g, a, done};
}
async function sourceAt(f, commit = f.done.integration.commit) {
  await git(f.repo, 'merge', '--ff-only', commit);
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
}
for (const legacy of [false, true])
  test(
    `new exact approved base succeeds after finalized ${legacy ? 'private' : 'shared'} result while preserving prior state`,
    {timeout: 30000},
    async t => {
      const f = await accepted(t, {legacy}),
        old = f.c.store.get('goal', f.g.id),
        oldTask = f.c.store.get('task', f.a.task.id),
        oldJournal = await f.i.integrationJournal(old),
        oldBytes = await readFile(oldJournal.file, 'utf8');
      await sourceAt(f);
      const h = goal(f, 'successor'),
        first = await f.i.executionBase(h.id),
        same = goal(f, 'same-successor-base'),
        second = await f.i.executionBase(same.id);
      assert.equal(first, f.base);
      assert.equal(second, f.base);
      assert.equal(f.c.getGoal(h.id).integration.journalId, f.c.getGoal(same.id).integration.journalId);
      assert.notEqual(f.c.getGoal(h.id).integration.worktree, old.integration.worktree);
      const b = await candidate(f, h, 'b');
      await b.finish();
      const done = await accept(f, b.task);
      assert.match(await readFile(path.join(done.integration.worktree, 'src/a.mjs'), 'utf8'), /a=1/);
      assert.match(await readFile(path.join(done.integration.worktree, 'src/b.mjs'), 'utf8'), /b=1/);
      assert.deepEqual(f.c.store.get('goal', f.g.id), old);
      assert.deepEqual(f.c.store.get('task', f.a.task.id), oldTask);
      assert.equal(await readFile(oldJournal.file, 'utf8'), oldBytes);
      await evidence('successor-' + (legacy ? 'private' : 'shared'), {
        priorGoalId: f.g.id,
        priorStatus: old.status,
        priorAcceptedCommit: f.done.integration.commit,
        newApprovedBase: f.base,
        successorCommit: done.integration.commit,
        oldGoalHash: digest(old),
        oldTaskHash: digest(oldTask),
        oldJournalHash: digest(oldBytes),
        oldStateUnchanged: true,
        newTarget: done.integration.worktree,
      });
    },
  );

test(
  'terminal inert draft revision does not prevent a correctly approved successor',
  {timeout: 30000},
  async t => {
    const f = await accepted(t, {finalize: false}),
      goals = new Goals(f.c),
      m = f.c.getGoal(f.g.id).manifest,
      raw = {
        submissionId: m.submissionId,
        objective: 'Unused draft without authority',
        acceptance: m.acceptance,
        mode: m.mode.id,
        modeVersion: m.mode.version,
        environment: m.environment,
        project: m.project,
        providerPolicy: m.providerPolicy,
        reviewPolicy: m.reviewPolicy,
        limits: m.limits,
      },
      revision = goals.prepareRevision(
        {goalId: f.g.id, expectedHash: f.g.hash, manifest: raw},
        'inert-draft',
      );
    goals.finalize({goalId: f.g.id, summary: 'Complete current approved work'}, 'complete-with-draft');
    const before = f.c.store.get('goal_revision', revision.id);
    await sourceAt(f);
    const h = goal(f, 'successor-after-inert');
    assert.equal(await f.i.executionBase(h.id), f.base);
    assert.deepEqual(f.c.store.get('goal_revision', revision.id), before);
  },
);

for (const reason of ['active', 'omitted', 'divergent', 'uncertain', 'pending', 'mode-change'])
  test(
    `successor rejects ${reason} prior state and preserves prior accepted work`,
    {timeout: 30000},
    async t => {
      const f = await accepted(t, {finalize: reason !== 'active'}),
        before = f.c.store.get('goal', f.g.id),
        beforeCommit = f.done.integration.commit;
      if (reason === 'omitted') {
        await git(f.repo, 'commit', '--allow-empty', '-qm', 'New approved base omits accepted result');
        f.base = await git(f.repo, 'rev-parse', 'HEAD');
      } else if (reason === 'divergent') {
        await writeFile(path.join(f.repo, 'src/unrelated.mjs'), 'export const unrelated=1;\n');
        await git(f.repo, 'add', '.');
        await git(f.repo, 'commit', '-qm', 'Divergent approved branch');
        f.base = await git(f.repo, 'rev-parse', 'HEAD');
      } else await sourceAt(f);
      if (reason === 'uncertain')
        f.c.store.db
          .prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)')
          .run('uncertain-old', f.a.task.id, 'late-old', 'model', 'reserved', '{malformed');
      if (reason === 'pending')
        f.c.store.tx(() => {
          const g = f.c.store.get('goal', f.g.id);
          g.integrationPending = {
            taskId: f.a.task.id,
            importKey: 'unknown-pending',
            candidateCommit: beforeCommit,
          };
          f.c.store.put('goal', g);
        });
      if (reason === 'mode-change') await chmod(path.join(f.done.integration.worktree, 'src/a.mjs'), 0o755);
      const h = goal(f, 'unsafe-' + reason);
      await assert.rejects(
        f.i.executionBase(h.id),
        /prior|Incompatible|pending|uncertain|mode|executable bit|accepted|contains|finaliz/i,
      );
      assert.equal(await git(f.done.integration.worktree, 'rev-parse', 'HEAD'), beforeCommit);
      assert.equal(f.c.getTask(f.a.task.id).status, 'accepted');
      assert.equal(f.c.getGoal(h.id).integration, undefined);
      if (reason !== 'pending') assert.deepEqual(f.c.store.get('goal', f.g.id), before);
    },
  );

test(
  'selected API review passes twenty stale inbox entries without spending on them',
  {timeout: 20000},
  async t => {
    const ep = await endpoint(t, 'page-review'),
      p = {...profile('page-review', ep.baseUrl), roles: ['worker', 'reviewer']},
      {credentialRef, ...reviewer} = p,
      f = await runtimeFixture(t, [p], {
        reviewPolicy: {version: 1, source: 'api', reviewer, fallback: 'wait'},
      }),
      raw = {...f.raw, submissionId: 'large-reviewed', limits: {maxTasks: 30, reviewAgentRuns: 10}},
      draft = f.c.prepareGoal(raw, 'large-prepare'),
      g = f.c.activateGoal({goalId: draft.id, hash: draft.hash}, 'large-active');
    const finish = async name => {
      const task = f.c.submitTask(
          {
            goalId: g.id,
            submissionId: name,
            kind: 'consult',
            objective: 'Approved bounded answer',
            acceptance: ['Answer'],
          },
          'submit-' + name,
        ),
        claimed = await claimAvailable(f.worker.taskContext('page-fixture'));
      assert.equal(claimed.id, task.id);
      f.c.completeTask(task.id, {content: 'Fixture completed answer'}, 'page-fixture', {
        reviewRequired: true,
      });
      return task;
    };
    const old = [];
    for (let n = 0; n < 20; n++) old.push(await finish('old-' + n));
    const snapshots = old.map(t => f.c.store.get('task', t.id)),
      goals = new Goals(f.c),
      revision = goals.prepareRevision(
        {goalId: g.id, expectedHash: g.hash, manifest: {...raw, objective: 'New approved outcome'}},
        'page-revision',
      );
    goals.activateRevision({revisionId: revision.id, hash: revision.hash}, 'page-active');
    const fresh = await finish('fresh'),
      inbox = await f.c.reviewService.inbox({goalId: g.id, limit: 20});
    assert.equal(inbox.items.length, 20);
    assert.ok(inbox.cursor);
    assert.ok(inbox.items.every(x => x.status === 'unavailable'));
    ep.state.reply = JSON.stringify({
      decision: 'accept',
      feedback: 'Exact selected candidate review',
      findings: [],
    });
    f.c.store.waitForChange = async () => {};
    await f.worker.tick();
    await Promise.all([...f.worker.legacyReview.inflight.values()]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.c.getTask(fresh.id).status, 'accepted');
    assert.equal(ep.posts().length, 1);
    assert.equal(f.c.getTask(fresh.id).spent.apiReview, 1);
    assert.equal(f.c.store.all('review_ticket').length, 1);
    for (let n = 0; n < old.length; n++) {
      assert.deepEqual(f.c.store.get('task', old[n].id), snapshots[n]);
      assert.equal(f.c.getTask(old[n].id).spent.apiReview, 0);
    }
    await evidence('selected-review-after-stale-page', {
      staleCount: old.length,
      oldSpend: old.map(t => f.c.getTask(t.id).spent.apiReview),
      freshTask: f.c.getTask(fresh.id),
      postCount: ep.posts().length,
    });
  },
);

for (const optedIn of [false, true])
  test(
    `unchanged ${optedIn ? 'opt-in nonrouted' : 'legacy'} inference capacity wait is idle and resumes only after resource change`,
    {timeout: 10000},
    async t => {
      let f,
        c,
        w,
        task,
        calls = 0;
      if (optedIn) {
        const ep = await endpoint(t, 'idle'),
          rt = await runtimeFixture(t, [profile('idle', ep.baseUrl)], {serviceLimit: 1, goalLimit: 1});
        f = rt;
        c = rt.c;
        w = rt.worker;
        const raw = {...rt.raw, submissionId: 'nonrouted'};
        delete raw.routingPolicy;
        const draft = c.prepareGoal(raw, 'nonrouted-prepare'),
          g = c.activateGoal({goalId: draft.id, hash: draft.hash}, 'nonrouted-active');
        task = c.submitTask(
          {
            goalId: g.id,
            submissionId: 'idle',
            kind: 'consult',
            objective: 'Bounded idle answer',
            acceptance: ['Answer'],
          },
          'idle-task',
        );
        f.posts = () => ep.posts().length;
      } else {
        f = await fixture(t);
        const registry = f.c.providerRegistry;
        f.c.close();
        c = new Coordinator({
          root: path.join(f.root, 'state'),
          selectedHost: 'cursor',
          serviceMaxConcurrentTasks: 1,
          providerRegistry: registry,
        });
        f.c = c;
        const draft = c.prepareLegacyGoal(
          {
            submissionId: 'legacy-idle',
            objective: 'Bounded legacy idle',
            acceptance: ['Answer'],
            mode: 'collaborative',
            environment: 'fixture',
          },
          'legacy-idle-prepare',
        );
        c.activateGoal({goalId: draft.id, hash: draft.hash}, 'legacy-idle-active');
        task = c.submitTask(
          {
            goalId: draft.id,
            submissionId: 'idle',
            kind: 'consult',
            objective: 'Bounded idle answer',
            acceptance: ['Answer'],
          },
          'idle-task',
        );
        w = new Worker({
          c,
          owner: 'idle-owner',
          config: {environment: 'fixture'},
          provider: {
            complete: async () => {
              calls++;
              return {content: 'Fixture resumed answer'};
            },
          },
        });
        t.after(() => w.close());
        f.posts = () => calls;
      }
      c.store.db
        .prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)')
        .run('idle-held', 'historical-orphan', 'idle-held', 'apiReview', 'reserved', '{malformed');
      const first = await w.executeTick(),
        suspended = c.getTask(task.id),
        before = c.store.revision(),
        events = c.store.events(0, 1000).length;
      assert.equal(first?.waiting, true);
      assert.equal(first.taskId, undefined);
      assert.equal(c.eligible(suspended), false);
      for (let n = 0; n < 6; n++) await w.executeTick();
      assert.equal(c.store.revision(), before);
      assert.equal(c.store.events(0, 1000).length, events);
      assert.equal(f.posts(), 0);
      assert.equal(c.getTask(task.id).spent.model, 0);
      assert.equal(w.nextIdleCheck(c.now()) >= suspended.deadline, true);
      c.store.tx(() => c.store.db.prepare('DELETE FROM requests WHERE id=?').run('idle-held'));
      assert.equal(c.eligible(c.getTask(task.id)), true);
      await advance(w, () => c.getTask(task.id).status === 'awaiting_review');
      assert.equal(f.posts(), 1);
      assert.equal(c.getTask(task.id).spent.model, 1);
      assert.equal(c.getTask(task.id).deadline, suspended.deadline);
      assert.equal(c.getTask(task.id).capacityWait, undefined);
      await evidence('capacity-idle-' + (optedIn ? 'nonrouted' : 'legacy'), {
        revisionAfterFirstWait: before,
        unchangedIdleEventCount: events,
        providerCallsAfterResume: f.posts(),
        deadlineBefore: suspended.deadline,
        deadlineAfter: c.getTask(task.id).deadline,
        spent: c.getTask(task.id).spent,
      });
    },
  );

test(
  'inert draft of a finalized goal cannot permanently block later quiescent capacity configuration',
  {timeout: 30000},
  async t => {
    const f = await accepted(t, {finalize: false}),
      goals = new Goals(f.c),
      m = f.c.getGoal(f.g.id).manifest,
      raw = {
        submissionId: m.submissionId,
        objective: m.objective,
        acceptance: m.acceptance,
        mode: m.mode.id,
        modeVersion: m.mode.version,
        environment: m.environment,
        project: m.project,
        providerPolicy: m.providerPolicy,
        reviewPolicy: m.reviewPolicy,
        limits: m.limits,
      },
      revision = goals.prepareRevision(
        {goalId: f.g.id, expectedHash: f.g.hash, manifest: {...raw, objective: 'Inert old draft'}},
        'capacity-inert-draft',
      );
    goals.finalize({goalId: f.g.id, summary: 'Completed exact approved goal'}, 'capacity-old-complete');
    const before = f.c.store.get('goal_revision', revision.id),
      old = f.c.store.get('goal', f.g.id);
    const reconfigured = new Coordinator({
      root: path.join(f.root, 'state'),
      serviceMaxConcurrentTasks: 3,
      providerRegistry: f.c.providerRegistry,
      selectedHost: 'cursor',
    });
    reconfigured.close();
    assert.equal(f.c.store.get('capacity_config', 'service').limit, 3);
    const fresh = f.c.preparePortableGoal(
      {
        ...raw,
        submissionId: 'new-capacity-policy',
        providerPolicy: {...raw.providerPolicy, capacityGroups: [{id: 'fixture', limit: 1}]},
      },
      'new-capacity-prepare',
    );
    assert.equal(fresh.manifest.providerPolicy.capacityGroups[0].limit, 1);
    assert.deepEqual(f.c.store.get('goal_revision', revision.id), before);
    assert.deepEqual(f.c.store.get('goal', f.g.id), old);
  },
);

test(
  'finalized partial successor preserves isolated unfinished candidate and accepted integration',
  {timeout: 30000},
  async t => {
    const f = await accepted(t, {finalize: false}),
      b = await candidate(f, f.g, 'b');
    f.c.control({taskId: b.task.id, action: 'stop'}, 'partial-stop');
    await f.i.releaseNative(
      {taskId: b.task.id, reason: 'Fixture host confirms unfinished writer exited'},
      'partial-release',
    );
    new Goals(f.c).finalize(
      {goalId: f.g.id, partial: true, summary: 'Preserve bounded partial outcome'},
      'partial-finalize',
    );
    const old = f.c.store.get('goal', f.g.id),
      oldTask = f.c.store.get('task', b.task.id),
      bytes = await readFile(path.join(b.started.native.worktree, 'src/b.mjs'), 'utf8');
    await sourceAt(f);
    const h = goal(f, 'partial-successor');
    assert.equal(await f.i.executionBase(h.id), f.base);
    assert.deepEqual(f.c.store.get('goal', f.g.id), old);
    assert.deepEqual(f.c.store.get('task', b.task.id), oldTask);
    assert.equal(await readFile(path.join(b.started.native.worktree, 'src/b.mjs'), 'utf8'), bytes);
    assert.match(
      await readFile(path.join(f.c.getGoal(h.id).integration.worktree, 'src/b.mjs'), 'utf8'),
      /b=0/,
    );
  },
);
for (const changed of [false, true])
  test(
    `sealed finalized private partial ${changed ? 'rejects changed snapshot' : 'permits fresh same-base generation without importing partial edits'}`,
    {timeout: 30000},
    async t => {
      const f = await fixture(t),
        g = goal(f, 'sealed-prior', {legacy: true}),
        a = f.c.submitTask(
          {
            goalId: g.id,
            submissionId: 'partial',
            kind: 'coding',
            actor: 'codex',
            objective: 'Unfinished native edits',
            acceptance: ['Preserve partial'],
            permissions: {readPaths: ['src/', 'checks/'], writePaths: ['src/a.mjs'], checks: ['verify']},
          },
          'sealed-task',
        ),
        started = await f.i.startNative({taskId: a.id}, 'sealed-start');
      await writeFile(path.join(started.native.worktree, 'src/a.mjs'), 'export const a=99;\n');
      f.c.control(changed ? {taskId: a.id, action: 'stop'} : {goalId: g.id, action: 'stop'}, 'sealed-stop');
      await f.i.releaseNative(
        {taskId: a.id, reason: 'Host confirms stopped legacy writer'},
        'sealed-release',
      );
      new Goals(f.c).finalize(
        {goalId: g.id, partial: true, summary: 'Preserve sealed legacy partial'},
        'sealed-finalize',
      );
      const old = f.c.store.get('goal', g.id),
        oldTask = f.c.store.get('task', a.id),
        journal = await f.i.integrationJournal(old),
        journalBytes = await readFile(journal.file, 'utf8');
      if (changed) await writeFile(path.join(started.native.worktree, 'src/a.mjs'), 'export const a=88;\n');
      const h = goal(f, 'after-sealed');
      if (changed) await assert.rejects(f.i.executionBase(h.id), /changed|snapshot|prior|seal/i);
      else {
        assert.equal(await f.i.executionBase(h.id), f.base);
        assert.notEqual(f.c.getGoal(h.id).integration.worktree, started.native.worktree);
        assert.match(
          await readFile(path.join(f.c.getGoal(h.id).integration.worktree, 'src/a.mjs'), 'utf8'),
          /a=0/,
        );
      }
      assert.deepEqual(f.c.store.get('goal', g.id), old);
      assert.deepEqual(f.c.store.get('task', a.id), oldTask);
      assert.equal(await readFile(journal.file, 'utf8'), journalBytes);
      assert.match(
        await readFile(path.join(started.native.worktree, 'src/a.mjs'), 'utf8'),
        changed ? /a=88/ : /a=99/,
      );
    },
  );

test(
  'approval changed during successor proof cannot pin stale target and approved retry can proceed',
  {timeout: 30000},
  async t => {
    const f = await accepted(t);
    await sourceAt(f);
    const h = goal(f, 'proof-version'),
      original = f.i.assertClosedPredecessor.bind(f.i);
    let once = true;
    f.i.assertClosedPredecessor = async (...args) => {
      await original(...args);
      if (once) {
        once = false;
        await git(f.repo, 'commit', '--allow-empty', '-qm', 'New exact approved source');
        const m = f.c.getGoal(h.id).manifest,
          raw = {
            submissionId: m.submissionId,
            objective: m.objective,
            acceptance: m.acceptance,
            mode: m.mode.id,
            modeVersion: m.mode.version,
            environment: m.environment,
            project: {...m.project, baseCommit: await git(f.repo, 'rev-parse', 'HEAD')},
            providerPolicy: m.providerPolicy,
            reviewPolicy: m.reviewPolicy,
            limits: m.limits,
          },
          goals = new Goals(f.c),
          revision = goals.prepareRevision(
            {goalId: h.id, expectedHash: h.hash, manifest: raw},
            'proof-revise',
          );
        goals.activateRevision({revisionId: revision.id, hash: revision.hash}, 'proof-activate');
      }
    };
    await assert.rejects(f.i.executionBase(h.id), /approval|version.*changed/i);
    assert.equal(f.c.getGoal(h.id).integration, undefined);
    assert.equal(await f.i.executionBase(h.id), await git(f.repo, 'rev-parse', 'HEAD'));
    assert.equal(f.c.getGoal(h.id).integration.baseCommit, f.c.getGoal(h.id).manifest.project.baseCommit);
  },
);

test(
  'nonrouted capacity wait permits independent group and exact cached reply without releasing held inference',
  {timeout: 12000},
  async t => {
    const a = await endpoint(t, 'cached-a'),
      b = await endpoint(t, 'cached-b'),
      f = await runtimeFixture(t, [profile('cached-a', a.baseUrl), profile('cached-b', b.baseUrl)]),
      raw = {...f.raw, submissionId: 'cached-wait'};
    delete raw.routingPolicy;
    const draft = f.c.prepareGoal(raw, 'cached-prepare'),
      g = f.c.activateGoal({goalId: draft.id, hash: draft.hash}, 'cached-active'),
      other = f.c.prepareGoal(
        {
          ...raw,
          submissionId: 'independent',
          providerPolicy: {...raw.providerPolicy, defaultWorkerId: 'worker-cached-b'},
        },
        'independent-prepare',
      ),
      h = f.c.activateGoal({goalId: other.id, hash: other.hash}, 'independent-active');
    const waiting = f.c.submitTask(
        {
          goalId: g.id,
          submissionId: 'waiting',
          kind: 'consult',
          objective: 'Cached exact result',
          acceptance: ['Answer'],
        },
        'waiting-submit',
      ),
      independent = f.c.submitTask(
        {
          goalId: h.id,
          submissionId: 'independent',
          kind: 'consult',
          objective: 'Independent eligible result',
          acceptance: ['Answer'],
        },
        'independent-submit',
      ),
      binding = f.c.getTask(waiting.id).providerBinding;
    const held = {
      providerBinding: binding,
      capacityResource: inferenceResource(f.c, g, binding),
      requestOutcome: 'unknown',
      owner: 'historical-owner',
    };
    f.c.store.tx(() =>
      f.c.store.db
        .prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)')
        .run('held-group', g.id, 'held-group', 'model', 'reserved', JSON.stringify(held)),
    );
    await advance(f.worker, () => f.c.getTask(independent.id).status === 'awaiting_review');
    assert.equal(b.posts().length, 1);
    assert.equal(a.posts().length, 0);
    const before = f.c.getTask(waiting.id);
    assert.equal(before.status, 'suspended');
    assert.equal(before.spent.model, 0);
    assert.equal(f.c.eligible(before), false);
    const oldHeld = f.c.store.db.prepare('SELECT * FROM requests WHERE id=?').get('held-group');
    // A pre-existing completed receipt can safely arrive through reconciliation.
    // No new provider request is sent; immutable request/pin checks still run.
    const data = {
      providerBinding: binding,
      owner: 'prior-generation',
      requestOutcome: 'completed',
      reservedAt: f.c.now() - 1,
      savedAt: f.c.now(),
      result: {
        content: 'Durable reconciled answer',
        requestedModel: 'alias-cached-a',
        model: 'reported-cached-a',
      },
    };
    f.c.store.tx(() =>
      f.c.store.db
        .prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)')
        .run('completed-exact', waiting.id, 'consult-1', 'model', 'completed', JSON.stringify(data)),
    );
    f.c.store.tx(() => {
      const oldShape = f.c.store.get('task', waiting.id);
      delete oldShape.capacityWait.requestKey;
      f.c.store.put('task', oldShape);
    });
    assert.equal(f.c.eligible(f.c.getTask(waiting.id)), true);
    await advance(f.worker, () => f.c.getTask(waiting.id).status === 'awaiting_review');
    const done = f.c.getTask(waiting.id);
    assert.equal(done.result.content, 'Durable reconciled answer');
    assert.equal(done.spent.model, 1);
    assert.equal(done.deadline, before.deadline);
    assert.equal(done.attempts, before.attempts);
    assert.equal(a.posts().length, 0);
    assert.deepEqual(f.c.store.db.prepare('SELECT * FROM requests WHERE id=?').get('held-group'), oldHeld);
    assert.equal(done.capacityWait, undefined);
  },
);

test('unstarted incompatible prior goal uses exact base revision without refreshing its original deadline or limits', async t => {
  const f = await fixture(t),
    old = goal(f, 'unstarted'),
    before = f.c.getGoal(old.id);
  await git(f.repo, 'commit', '--allow-empty', '-qm', 'New approved source before work starts');
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
  const fresh = goal(f, 'unstarted-successor');
  await assert.rejects(f.i.executionBase(fresh.id), /unstarted.*revision|revision.*unstarted/i);
  const m = before.manifest,
    raw = {
      submissionId: m.submissionId,
      objective: m.objective,
      acceptance: m.acceptance,
      mode: m.mode.id,
      modeVersion: m.mode.version,
      environment: m.environment,
      project: {...m.project, baseCommit: f.base},
      providerPolicy: m.providerPolicy,
      reviewPolicy: m.reviewPolicy,
      limits: m.limits,
    },
    goals = new Goals(f.c),
    revision = goals.prepareRevision(
      {goalId: old.id, expectedHash: old.hash, manifest: raw},
      'unstarted-revise',
    ),
    updated = goals.activateRevision({revisionId: revision.id, hash: revision.hash}, 'unstarted-approve');
  assert.equal(updated.deadline, before.deadline);
  assert.deepEqual(updated.manifest.limits, before.manifest.limits);
  assert.equal(await f.i.executionBase(fresh.id), f.base);
});

test(
  'successor refuses a finalized isolated partial whose released snapshot changed',
  {timeout: 30000},
  async t => {
    const f = await accepted(t, {finalize: false}),
      b = await candidate(f, f.g, 'b');
    f.c.control({taskId: b.task.id, action: 'stop'}, 'changed-partial-stop');
    await f.i.releaseNative(
      {taskId: b.task.id, reason: 'Host confirms partial writer ended'},
      'changed-partial-release',
    );
    new Goals(f.c).finalize(
      {goalId: f.g.id, partial: true, summary: 'Preserve isolated partial'},
      'changed-partial-finalize',
    );
    await sourceAt(f);
    await writeFile(path.join(b.started.native.worktree, 'src/b.mjs'), 'export const b=88;\n');
    const old = f.c.store.get('goal', f.g.id),
      h = goal(f, 'changed-partial-successor');
    await assert.rejects(f.i.executionBase(h.id), /partial|snapshot|changed/i);
    assert.deepEqual(f.c.store.get('goal', f.g.id), old);
    assert.match(await readFile(path.join(b.started.native.worktree, 'src/b.mjs'), 'utf8'), /b=88/);
    assert.equal(f.c.getGoal(h.id).integration, undefined);
  },
);

for (const withAccepted of [false, true])
  test(
    `historical private targets remain independent across bases (${withAccepted ? 'accepted prior' : 'empty active prior'})`,
    {timeout: 30000},
    async t => {
      let f, prior;
      if (withAccepted) {
        f = await accepted(t, {legacy: true, finalize: false});
        prior = f.g;
        await sourceAt(f);
      } else {
        f = await fixture(t);
        prior = goal(f, 'private-old', {legacy: true});
        await f.i.executionBase(prior.id);
        await git(f.repo, 'commit', '--allow-empty', '-qm', 'Independent private source');
        f.base = await git(f.repo, 'rev-parse', 'HEAD');
      }
      const old = f.c.store.get('goal', prior.id),
        journal = await f.i.integrationJournal(old),
        bytes = await readFile(journal.file, 'utf8'),
        fresh = goal(f, 'private-independent', {legacy: true});
      assert.equal(await f.i.executionBase(fresh.id), f.base);
      assert.notEqual(f.c.getGoal(fresh.id).integration.worktree, old.integration.worktree);
      assert.equal(f.c.getGoal(fresh.id).integration.journalId, undefined);
      assert.deepEqual(f.c.store.get('goal', prior.id), old);
      assert.equal(await readFile(journal.file, 'utf8'), bytes);
    },
  );

test('private/private exemption retains universal native owner and canonical repository locks', async t => {
  const f = await fixture(t),
    old = goal(f, 'private-writer', {legacy: true}),
    a = f.c.submitTask(
      {
        goalId: old.id,
        submissionId: 'writer',
        kind: 'coding',
        actor: 'codex',
        objective: 'Owned native editing',
        acceptance: ['Checked'],
      },
      'private-writer-task',
    ),
    native = await f.i.startNative({taskId: a.id}, 'private-writer-start');
  await git(f.repo, 'commit', '--allow-empty', '-qm', 'Later independent private base');
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
  const fresh = goal(f, 'private-after-writer', {legacy: true});
  await assert.rejects(f.i.executionBase(fresh.id), /Native legacy owner/);
  assert.equal(f.c.getGoal(fresh.id).integration, undefined);
  assert.equal(f.c.getTask(a.id).status, 'codex_active');
  f.c.control({taskId: a.id, action: 'stop'}, 'private-writer-stop');
  await f.i.releaseNative(
    {taskId: a.id, reason: 'Host confirms private writer ended'},
    'private-writer-release',
  );
  assert.equal(await f.i.executionBase(fresh.id), f.base);
  const held = await f.i.lockedGoal(fresh.id);
  try {
    await assert.rejects(f.i.lockedGoal(old.id), /owns|runner|locked/i);
  } finally {
    await held.release();
  }
  assert.equal(await git(native.native.worktree, 'rev-parse', 'HEAD'), old.manifest.project.baseCommit);
});

test('private/private exemption never bypasses a real pending failed import', {timeout: 30000}, async t => {
  const f = await fixture(t, {check: 'if(a+b>1)process.exit(1);'}),
    old = goal(f, 'private-pending', {legacy: true}),
    a = await candidate(f, old, 'a'),
    b = await candidate(f, old, 'b');
  await a.finish();
  await b.finish();
  const done = await accept(f, a.task);
  await assert.rejects(accept(f, b.task), /Integrated checks failed/);
  await git(f.repo, 'merge', '--ff-only', done.integration.commit);
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
  const fresh = goal(f, 'private-after-pending', {legacy: true});
  await assert.rejects(f.i.executionBase(fresh.id), /pending integration/);
  assert.equal(f.c.getGoal(old.id).integrationPending.taskId, b.task.id);
  assert.equal(f.c.getGoal(fresh.id).integration, undefined);
  assert.match(await readFile(path.join(b.started.native.worktree, 'src/b.mjs'), 'utf8'), /b=1/);
});

function emptyPortable(f, id, {activate = true, mode = 'collaborative'} = {}) {
  const raw = {
    submissionId: id,
    objective: 'Scoped empty authority',
    acceptance: ['Bounded result'],
    mode,
    environment: 'fixture',
    project: {
      repo: f.repo,
      baseCommit: f.base,
      readPaths: ['src/', 'checks/'],
      writePaths: ['src/'],
      checks: [{id: 'verify', argv: [process.execPath, 'checks/verify.mjs']}],
    },
    providerPolicy: {
      version: 1,
      workers: f.c.providerRegistry.snapshot([{id: 'worker', revision: 'r1'}]),
      plannerWorkerId: 'worker',
      defaultWorkerId: 'worker',
      maxConcurrentTasks: 2,
      capacityGroups: [{id: 'fixture', limit: 2}],
    },
  };
  const draft = f.c.preparePortableGoal(raw, 'prepare-' + id);
  return {
    raw,
    goal: activate ? f.c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate-' + id) : draft,
  };
}

test('expired empty core approval permits fresh exact base and quiescent capacity changes without old-state refresh', async t => {
  const {configureServiceCapacity} = await import('../src/harness/scheduling/capacity.mjs'),
    f = await fixture(t),
    {goal: old, raw} = emptyPortable(f, 'expired-empty');
  assert.equal(f.c.beta, false);
  await f.i.integrationJournal(old);
  const before = f.c.store.get('goal', old.id);
  f.c.now = () => old.deadline + 1;
  f.c.store.tx(() => configureServiceCapacity(f.c, 3));
  assert.equal(f.c.store.get('capacity_config', 'service').limit, 3);
  await git(f.repo, 'commit', '--allow-empty', '-qm', 'Fresh source after unused expiry');
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
  const freshDraft = f.c.preparePortableGoal(
      {
        ...raw,
        submissionId: 'after-unused-expiry',
        project: {...raw.project, baseCommit: f.base},
        providerPolicy: {...raw.providerPolicy, capacityGroups: [{id: 'fixture', limit: 1}]},
      },
      'prepare-after-unused-expiry',
    ),
    fresh = f.c.activateGoal({goalId: freshDraft.id, hash: freshDraft.hash}, 'activate-after-unused-expiry');
  assert.equal(await f.i.executionBase(fresh.id), f.base);
  assert.deepEqual(f.c.store.get('goal', old.id), before);
  assert.equal(f.c.getGoal(old.id).deadline, old.deadline);
  assert.equal(f.c.store.all('task').filter(t => t.goalId === old.id).length, 0);
});

test('unactivated empty draft owns no physical baseline but still fences prepared capacity settings', async t => {
  const {configureServiceCapacity} = await import('../src/harness/scheduling/capacity.mjs'),
    f = await fixture(t),
    {goal: old, raw} = emptyPortable(f, 'unactivated-empty', {activate: false}),
    before = f.c.store.get('goal', old.id);
  assert.equal(old.status, 'draft');
  assert.equal(old.activatedAt, null);
  assert.throws(() => f.c.store.tx(() => configureServiceCapacity(f.c, 3)), /quiescence/);
  assert.throws(
    () =>
      f.c.preparePortableGoal(
        {
          ...raw,
          submissionId: 'incompatible-capacity',
          providerPolicy: {...raw.providerPolicy, capacityGroups: [{id: 'fixture', limit: 1}]},
        },
        'incompatible-capacity',
      ),
    /Contradictory/,
  );
  await git(f.repo, 'commit', '--allow-empty', '-qm', 'Fresh source beside never-activated draft');
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
  const fresh = goal(f, 'beside-draft');
  assert.equal(await f.i.executionBase(fresh.id), f.base);
  assert.deepEqual(f.c.store.get('goal', old.id), before);
  assert.equal(f.c.getGoal(old.id).status, 'draft');
  assert.equal(f.c.getGoal(old.id).deadline, null);
});

for (const hazard of [
  'task',
  'artifact',
  'shared-artifact',
  'unknown-request',
  'planner-owner',
  'pending-operation',
])
  test(`expired empty exemption rejects ${hazard} evidence`, async t => {
    const {mkdir} = await import('node:fs/promises'),
      {Journal} = await import('../src/project/journal.mjs'),
      {configureServiceCapacity} = await import('../src/harness/scheduling/capacity.mjs'),
      f = await fixture(t),
      {goal: old} = emptyPortable(f, 'expired-' + hazard);
    if (hazard === 'task')
      f.c.submitTask(
        {
          goalId: old.id,
          submissionId: 'unstarted-task',
          kind: 'consult',
          objective: 'Retained task evidence',
          acceptance: ['Answer'],
        },
        'retained-task',
      );
    if (hazard === 'artifact') {
      const dir = path.join(f.c.store.root, 'integration', 'artifacts', old.id);
      await mkdir(dir, {recursive: true});
      await writeFile(path.join(dir, 'pending-edit'), 'Unattributed saved project bytes');
    }
    if (hazard === 'shared-artifact') {
      const journal = await new Journal(
        path.join(f.c.store.root, 'integration'),
        f.i.baseJournalId(old),
      ).load();
      await journal.append('integration.repository', {repository: 'fixture-unknown', baseCommit: f.base});
    }
    if (hazard === 'unknown-request') {
      f.c.store.put('planning', {id: old.id, goalId: old.id, status: 'queued', owner: null, attempt: 1});
      f.c.store.db
        .prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)')
        .run('expired-unknown', old.id, 'plan-unknown', 'model', 'reserved', '{malformed');
    }
    if (hazard === 'planner-owner')
      f.c.store.put('planning', {
        id: old.id,
        goalId: old.id,
        status: 'running',
        owner: 'old-owned-planner',
        attempt: 1,
      });
    if (hazard === 'pending-operation')
      f.c.store.put('operation', {
        id: 'pending-old',
        name: 'unknown-project-operation',
        input: {goalId: old.id},
        status: 'pending',
      });
    const before = f.c.store.get('goal', old.id);
    f.c.now = () => old.deadline + 1;
    assert.throws(() => f.c.store.tx(() => configureServiceCapacity(f.c, 3)), /quiescence/);
    await git(f.repo, 'commit', '--allow-empty', '-qm', 'Fresh source with old unresolved evidence');
    f.base = await git(f.repo, 'rev-parse', 'HEAD');
    const fresh = goal(f, 'blocked-' + hazard);
    await assert.rejects(f.i.executionBase(fresh.id), /prior|Unstarted|incompatible|pending|owner/i);
    assert.deepEqual(f.c.store.get('goal', old.id), before);
    assert.equal(f.c.getGoal(fresh.id).integration, undefined);
  });

for (const attempts of [1, 3])
  test(
    `expired taskless known planner history (${attempts} call) is preserved without permanently owning the baseline`,
    {timeout: 15000},
    async t => {
      const {ProviderRegistry} = await import('../src/harness/providers/registry.mjs'),
        {configureServiceCapacity} = await import('../src/harness/scheduling/capacity.mjs'),
        ep = await endpoint(t, 'closed-plan'),
        f = await fixture(t),
        p = f.c.providerRegistry.get('worker', 'r1');
      f.c.providerRegistry = ProviderRegistry({
        profiles: [{...p, credentialRef: null, baseUrl: ep.baseUrl, model: 'alias-closed-plan'}],
      });
      const {goal: old} = emptyPortable(f, 'known-closed-planner', {mode: 'deepseek_only'}),
        w = new Worker({c: f.c, owner: 'known-planner', config: {environment: 'fixture'}});
      t.after(() => w.close());
      ep.state.reply = 'invalid bounded plan';
      for (let n = 0; n < attempts; n++) await w.planner.tick({goalId: old.id});
      const planning = f.c.store.get('planning', old.id);
      assert.equal(planning.status, attempts === 3 ? 'blocked' : 'queued');
      assert.equal(planning.owner, null);
      assert.equal(f.c.store.all('task').length, 0);
      assert.equal(ep.posts().length, attempts);
      const requests = f.c.store.db.prepare('SELECT * FROM requests WHERE task_id=? ORDER BY id').all(old.id),
        before = f.c.store.get('goal', old.id);
      f.c.now = () => old.deadline + 1;
      f.c.store.tx(() => configureServiceCapacity(f.c, 3));
      await git(f.repo, 'commit', '--allow-empty', '-qm', 'Later source after closed unused planning');
      f.base = await git(f.repo, 'rev-parse', 'HEAD');
      const fresh = goal(f, 'after-closed-planning');
      assert.equal(await f.i.executionBase(fresh.id), f.base);
      assert.deepEqual(f.c.store.get('goal', old.id), before);
      assert.deepEqual(f.c.store.get('planning', old.id), planning);
      assert.deepEqual(
        f.c.store.db.prepare('SELECT * FROM requests WHERE task_id=? ORDER BY id').all(old.id),
        requests,
      );
      assert.equal(f.c.store.spent(old.id).model, attempts);
      assert.equal(ep.posts().length, attempts);
    },
  );

for (const phase of ['proof', 'initialize'])
  test(`empty draft activated during ${phase} cannot retain an inert exemption through target pin`, async t => {
    const {Workspace} = await import('../src/project/workspace.mjs'),
      f = await fixture(t),
      {goal: old} = emptyPortable(f, 'race-old-' + phase, {activate: false});
    await git(f.repo, 'commit', '--allow-empty', '-qm', 'Fresh race source');
    f.base = await git(f.repo, 'rev-parse', 'HEAD');
    const fresh = goal(f, 'race-fresh-' + phase);
    let fired = false;
    const activate = () => {
      if (!fired) {
        fired = true;
        f.c.activateGoal({goalId: old.id, hash: old.hash}, 'race-old-activate-' + phase);
      }
    };
    if (phase === 'proof') {
      const original = f.i.assertClosedPredecessor.bind(f.i);
      f.i.assertClosedPredecessor = async (...args) => {
        await original(...args);
        activate();
      };
    } else {
      const original = Workspace.prototype.initialize;
      Workspace.prototype.initialize = async function () {
        await original.call(this);
        if (this.root.startsWith(f.c.store.root) && this.manifest.baseCommit === f.base) activate();
      };
      t.after(() => {
        Workspace.prototype.initialize = original;
      });
    }
    await assert.rejects(f.i.executionBase(fresh.id), /prior.*changed|inert.*changed/i);
    assert.equal(fired, true);
    assert.equal(f.c.getGoal(fresh.id).integration, undefined);
    assert.equal(f.c.getGoal(old.id).status, 'active');
    assert.equal(f.c.getGoal(old.id).manifest.project.baseCommit, old.manifest.project.baseCommit);
  });
