// Approved split (R34, slice 1): a split goal's accepted pieces land as one
// combined commit, so a crash-safe replay produces the same commit id.
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {git} from '../src/project/process.mjs';
import {Journal} from '../src/project/journal.mjs';
import {Integration} from '../src/harness/integration.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {ownerInbox} from '../src/harness/owner-inbox.mjs';
import {
  fixture as baseFixture,
  goal as plainGoal,
  task as plainTask,
  checksFactory,
} from './fixtures/mosaic-pb14-integration/fixture.mjs';

// Three pieces each own one new source file, so their write scopes never overlap.
const pieces = [
  {key: 'a', objective: 'Write alpha', file: 'src/alpha.mjs'},
  {key: 'b', objective: 'Write beta', file: 'src/beta.mjs'},
  {key: 'c', objective: 'Write gamma', file: 'src/gamma.mjs'},
];

// Portable goals with a provider policy share one integration branch per
// repository and base, like real work, so another goal's commit can land on it.
async function fixture(t, {plan = true} = {}) {
  const f = await baseFixture(t);
  f.integration = f.i;
  f.g = plan ? splitGoal(f) : plainGoal(f, 'single');
  return f;
}

function splitGoal(f) {
  const draft = f.c.preparePortableGoal(
    {
      submissionId: 'split',
      objective: 'Build the split',
      acceptance: ['Protected checks pass'],
      mode: 'collaborative',
      environment: 'fixture',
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
      limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 4},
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
    'prepare-split',
  );
  return f.c.activateGoal({goalId: draft.id, hash: draft.hash}, 'activate-split');
}

// Land one coding-app candidate that writes `file`, through the real native and
// review path.
async function land(f, task, file, content) {
  const started = await f.integration.startNative(
    {taskId: task.id, layout: 'candidate_v1'},
    `start-${task.id}`,
  );
  await writeFile(path.join(started.native.worktree, file), content);
  const finished = await f.integration.finishNative({taskId: task.id, summary: file}, `finish-${task.id}`);
  assert.equal(finished.status, 'awaiting_review', finished.reason);
  const g = f.c.getGoal(task.goalId);
  if (g.manifest.reviewPolicy) {
    const inbox = await f.c.reviewService.inbox({goalId: g.id, limit: 10}),
      item = inbox.items.find(x => x.taskId === task.id),
      ticket = await f.c.reviewService.reserve({taskId: task.id, ...item.binding}, `reserve-${task.id}`);
    await f.c.reviewService.submit(
      {
        ticketId: ticket.id ?? ticket.ticketId,
        ...item.binding,
        verdict: {decision: 'accept', feedback: 'Fixture host inspected the diff and checks', findings: []},
      },
      `submit-${task.id}`,
    );
  }
  const done = await f.integration.accept({taskId: task.id, feedback: 'Verified'}, `accept-${task.id}`);
  assert.equal(done.status, 'accepted', done.reason);
  assert.ok(done.integration.commit);
  return done;
}

// Accept every piece; each writes only its own file.
async function acceptAll(f) {
  for (const task of f.c.store.tasksForGoal(f.g.id)) {
    const piece = pieces.find(p => p.objective === task.spec.objective);
    await land(f, task, piece.file, `export const x='${piece.key}';\n`);
  }
  return f.c.store.tasksForGoal(f.g.id);
}

async function acceptCombinedReview(f, key = 'combined-review', decision = 'accept') {
  const item = (await f.c.reviewService.inbox({goalId: f.g.id, limit: 20})).items.find(
    row => row.subject === 'goal-combined',
  );
  assert.ok(item, 'combined review is available');
  const d = new Dispatcher({c: f.c, config: {}}),
    reservation = await d.invoke('review_reserve', {
      subject: 'goal-combined',
      ...item.binding,
      idempotencyKey: `${key}-reserve`,
    });
  assert.equal(
    reservation.evidence.baseCommit,
    f.g.combined?.base ?? f.c.store.get('goal', f.g.id).combined.base,
  );
  assert.deepEqual(
    reservation.evidence.pieces.map(piece => piece.key),
    f.c.store.get('goal', f.g.id).combined.pieceKeys,
  );
  assert.deepEqual(
    reservation.evidence.checks.map(check => check.id),
    ['verify'],
  );
  assert.ok(reservation.evidence.files.some(file => file.path === 'src/alpha.mjs'));
  assert.deepEqual(
    await d.invoke('review_reserve', {
      subject: 'goal-combined',
      ...item.binding,
      idempotencyKey: `${key}-reserve`,
    }),
    reservation,
  );
  const submitted = await d.invoke('review_submit', {
    subject: 'goal-combined',
    ticketId: reservation.ticketId,
    ...item.binding,
    verdict: {decision, feedback: 'Combined tree checked', findings: []},
    idempotencyKey: `${key}-submit`,
  });
  assert.deepEqual(
    await d.invoke('review_submit', {
      subject: 'goal-combined',
      ticketId: reservation.ticketId,
      ...item.binding,
      verdict: {decision, feedback: 'Combined tree checked', findings: []},
      idempotencyKey: `${key}-submit`,
    }),
    submitted,
  );
  return submitted;
}

// A second goal on the same repository and base shares the integration branch.
function otherGoal(f) {
  return plainTask(f, plainGoal(f, 'other'), 'a');
}

const head = async f => {
  const goal = f.c.store.get('goal', f.g.id);
  return git(goal.integration.worktree, 'rev-parse', goal.integration.branch);
};

// Drop the last piece's check record, as if its integration ran only some of
// the approved checks, so combining has to run them on the combined tree.
function narrowLastProof(f, tip) {
  f.c.store.tx(() => {
    const task = f.c.store.tasksForGoal(f.g.id).find(t => t.integration.commit === tip);
    task.integration.checks = [];
    f.c.store.put('task', task);
  });
}

// A check runner that records each run's key and reports `outcome` for every check.
function scriptedChecks(outcome = {code: 0}) {
  const keys = [];
  return {
    keys,
    factory: () => ({
      verify: async () => ({fixture: true}),
      run: async (checks, key) => {
        keys.push(key);
        return checks.map(check => ({
          id: check.id,
          stdout: '',
          stderr: '',
          screenshots: [],
          ...outcome,
          passed: outcome.code === 0,
        }));
      },
    }),
  };
}

// Make the next matching journal append fail once, like a crash at that point.
function crashOn(t, match, {after = false} = {}) {
  const append = Journal.prototype.append;
  let fired = false;
  Journal.prototype.append = async function (type, data) {
    if (fired || !match(type, data)) return append.call(this, type, data);
    fired = true;
    if (after) await append.call(this, type, data);
    throw Error('Simulated crash');
  };
  const restore = () => (Journal.prototype.append = append);
  t.after(restore);
  return restore;
}

test('three accepted pieces combine into one commit on the start commit', async t => {
  const f = await fixture(t);
  const tasks = await acceptAll(f);
  const goal = f.c.store.get('goal', f.g.id),
    root = goal.integration.worktree,
    oldTip = await head(f),
    oldTree = await git(root, 'rev-parse', 'HEAD^{tree}'),
    oldIdentity = await git(root, 'log', '-1', '--format=%an <%ae>', oldTip),
    start = await git(root, 'rev-parse', `${tasks[0].integration.commit}^`);
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  assert.equal(combined.branch, goal.integration.branch);
  assert.equal(combined.fromCommit, oldTip);
  assert.equal(combined.baseCommit, start);
  assert.equal(combined.tree, oldTree);
  assert.deepEqual(new Set(combined.taskIds), new Set(tasks.map(task => task.id)));
  assert.equal(await head(f), combined.commit);
  assert.equal(await git(root, 'rev-parse', `${combined.commit}^`), start);
  assert.equal(await git(root, 'rev-parse', `${combined.commit}^{tree}`), oldTree);
  assert.equal(await git(root, 'status', '--porcelain'), '');
  assert.deepEqual((await git(root, 'rev-list', `${start}..${combined.commit}`)).split('\n'), [
    combined.commit,
  ]);
  // The combined commit keeps the identity the piece commits used.
  assert.equal(await git(root, 'log', '-1', '--format=%an <%ae>', combined.commit), oldIdentity);
  assert.match(
    await git(root, 'log', '-1', '--format=%B', combined.commit),
    /combined 3 pieces\n\n- a: Write alpha\n/,
  );
  assert.deepEqual(f.c.store.get('goal', f.g.id).combined, combined);
  assert.equal(f.c.store.events(0, 1000).filter(event => event.type === 'goal.combined').length, 1);
  // The last piece's integration already passed every approved check on this tree.
  assert.deepEqual(combined.checks, [{id: 'verify', passed: true}]);
  assert.equal(combined.checksFrom, 'integration');
});

test('combining twice returns the same commit and adds none', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const first = await f.integration.combineGoal(f.g.id, 'combine');
  const tip = await head(f);
  assert.deepEqual(await f.integration.combineGoal(f.g.id, 'combine'), first);
  assert.deepEqual(await f.integration.combineGoal(f.g.id, 'combine-again'), first);
  assert.equal(await head(f), tip);
  assert.equal(f.c.store.events(0, 1000).filter(event => event.type === 'goal.combined').length, 1);
});

test('a crash after the intent and before the branch moves finishes the same commit', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const oldTip = await head(f);
  let intent;
  const restore = crashOn(t, (type, data) => type === 'integration.combine.intent' && (intent = data), {
    after: true,
  });
  await assert.rejects(f.integration.combineGoal(f.g.id, 'combine'), /Simulated crash/);
  restore();
  assert.equal(await head(f), oldTip);
  assert.equal(f.c.store.get('goal', f.g.id).combined, undefined);
  // A retry with another key resumes the journaled intent rather than starting over.
  const combined = await f.integration.combineGoal(f.g.id, 'combine-retry');
  assert.equal(combined.commit, intent.commit);
  assert.equal(await head(f), intent.commit);
});

test('a crash after the branch moves and before it is recorded finishes on restart', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const restore = crashOn(
    t,
    (type, data) => type === 'stage.accepted' && data.stageId?.startsWith('combine-'),
  );
  await assert.rejects(f.integration.combineGoal(f.g.id, 'combine'), /Simulated crash/);
  restore();
  const moved = await head(f);
  // Reopen from disk, as after a restart.
  const integration = new Integration({c: f.c, checksFactory: checksFactory()});
  const combined = await integration.combineGoal(f.g.id, 'combine');
  assert.equal(combined.commit, moved);
  assert.equal(await head(f), moved);
});

test('a later goal lands on top of the combined commit', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  await acceptCombinedReview(f, 'prior-goal');
  new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final');
  const done = await land(f, otherGoal(f), 'src/a.mjs', 'export const a=1;\n');
  assert.equal(
    await git(done.integration.worktree, 'rev-parse', `${done.integration.commit}^`),
    combined.commit,
  );
});

test('a foreign commit on top of the branch refuses and changes nothing', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const done = await land(f, otherGoal(f), 'src/a.mjs', 'export const a=1;\n');
  assert.equal(await head(f), done.integration.commit);
  await assert.rejects(
    f.integration.combineGoal(f.g.id, 'combine'),
    /Another goal changed the integration branch; combine the pieces by hand/,
  );
  assert.equal(await head(f), done.integration.commit);
  assert.equal(f.c.store.get('goal', f.g.id).combined, undefined);
});

test('finalize of a split goal requires the combined commit', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  assert.throws(
    () => new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final'),
    /Combine the pieces into one commit before finalizing/,
  );
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  assert.equal(
    new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final-2').status,
    'awaiting_combined_review',
  );
  await acceptCombinedReview(f);
  const receipt = new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final-2').receipt;
  assert.deepEqual(receipt.combined, combined);
});

test('goal_finalize combines the pieces before finalizing', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const d = new Dispatcher({c: f.c, config: {}}),
    result = await d.invoke('goal_finalize', {goalId: f.g.id, summary: 'Done', idempotencyKey: 'final'});
  assert.equal(result.status, 'awaiting_combined_review');
  await acceptCombinedReview(f, 'tool-combined');
  const completed = await d.invoke('goal_finalize', {
    goalId: f.g.id,
    summary: 'Done',
    idempotencyKey: 'final',
  });
  assert.equal(completed.status, 'completed');
  assert.ok(completed.receipt.combined?.commit);
  assert.ok(completed.receipt.combinedReview?.ticketId);
  assert.equal(await head(f), completed.receipt.combined.commit);
  assert.equal(
    ownerInbox(f.c, {goalId: f.g.id}).items.some(row => row.kind === 'combined-review'),
    false,
  );
});

test('a combined revise verdict blocks finalize and the same finalize key resumes', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const d = new Dispatcher({c: f.c, config: {}}),
    input = {goalId: f.g.id, summary: 'Done', idempotencyKey: 'resume-final'};
  const waiting = await d.invoke('goal_finalize', input);
  assert.equal(waiting.status, 'awaiting_combined_review');
  assert.equal(f.c.store.savedCommand('resume-final'), null);
  const before = f.c.store.tasksForGoal(f.g.id).map(task => task.reviews);
  await acceptCombinedReview(f, 'revise-combined', 'revise');
  const blocked = await d.invoke('goal_finalize', input);
  assert.equal(blocked.status, 'combined_review_revise');
  assert.deepEqual(
    f.c.store.tasksForGoal(f.g.id).map(task => task.reviews),
    before,
  );
  assert.equal(f.c.store.savedCommand('resume-final'), null);
});

test('combined review is disclosed in the owner inbox and stale tickets remain visible', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  await f.integration.combineGoal(f.g.id, 'combine');
  const item = ownerInbox(f.c, {goalId: f.g.id}).items.find(row => row.kind === 'combined-review');
  assert.equal(item.id, `combined-review-${f.g.id}`);
  assert.equal(item.disclosure.recipient.hostId, f.g.manifest.reviewPolicy.hostId);
  assert.ok(item.disclosure.files.includes('src/alpha.mjs'));
  const review = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
      row => row.subject === 'goal-combined',
    ),
    ticket = await f.c.reviewService.reserve({subject: 'goal-combined', ...review.binding}, 'stale-reserve');
  f.c.store.tx(() => {
    const goal = f.c.store.get('goal', f.g.id);
    goal.combined.base = 'f'.repeat(40);
    f.c.store.put('goal', goal);
  });
  const stale = ownerInbox(f.c, {goalId: f.g.id}).items.find(row => row.kind === 'combined-review');
  assert.equal(stale.status, 'stale');
  assert.equal(stale.staleTicketId, ticket.ticketId);
});

test('a single-task goal finalizes exactly as before', async t => {
  const f = await fixture(t, {plan: false});
  await land(f, plainTask(f, f.g, 'a'), 'src/a.mjs', 'export const a=1;\n');
  const result = new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final');
  assert.equal(result.status, 'completed');
  assert.equal(Object.hasOwn(result.receipt, 'combined'), false);
  assert.equal(f.c.store.get('goal', f.g.id).combined, undefined);
});

test('a goal on a base that contains the combined commit does not need the piece commits', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  await acceptCombinedReview(f, 'prior-goal-review');
  new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final');
  // The owner lands the one combined commit on their branch.
  await git(f.repo, 'merge', '--ff-only', combined.commit);
  const next = plainGoal(f, 'next', {project: {baseCommit: combined.commit}});
  assert.equal(await f.integration.executionBase(next.id), combined.commit);
});

test('combining runs every approved check when the last piece did not cover them', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const tip = await head(f),
    keys = [];
  narrowLastProof(f, tip);
  const integration = new Integration({
    c: f.c,
    checksFactory: checksFactory((w, checks, key) => keys.push(key)),
  });
  const combined = await integration.combineGoal(f.g.id, 'combine');
  assert.deepEqual(keys, [`combine-${f.g.id}`]);
  assert.deepEqual(combined.checks, [{id: 'verify', passed: true}]);
  assert.equal(combined.checksFrom, 'combined');
  assert.notEqual(await head(f), tip);
});

test('a failing check on the combined tree refuses and leaves the branch alone', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const tip = await head(f);
  narrowLastProof(f, tip);
  const failing = scriptedChecks({code: 1, stderr: 'assertion failed'});
  await assert.rejects(
    new Integration({c: f.c, checksFactory: failing.factory}).combineGoal(f.g.id, 'combine'),
    /Combined tree failed approved checks: verify\. The branch was not moved/,
  );
  assert.equal(await head(f), tip);
  assert.equal(f.c.store.get('goal', f.g.id).combined, undefined);
  assert.throws(
    () => new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final'),
    /Combine the pieces into one commit before finalizing/,
  );
  // Once the checks pass, the same key combines: a failure is not saved as the result.
  const passing = scriptedChecks();
  const combined = await new Integration({c: f.c, checksFactory: passing.factory}).combineGoal(
    f.g.id,
    'combine',
  );
  assert.deepEqual(passing.keys, [`combine-${f.g.id}`]);
  assert.equal(await head(f), combined.commit);
});

test('an infrastructure failure on the combined tree is retryable and moves nothing', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const tip = await head(f);
  narrowLastProof(f, tip);
  const broken = scriptedChecks({code: null, stopped: true});
  await assert.rejects(
    new Integration({c: f.c, checksFactory: broken.factory}).combineGoal(f.g.id, 'combine'),
    error => error.retryable === true && /infrastructure failed on the combined tree/.test(error.message),
  );
  assert.equal(await head(f), tip);
});

test('a crash after the combined checks reuses their record instead of running them again', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  narrowLastProof(f, await head(f));
  const runs = scriptedChecks(),
    integration = new Integration({c: f.c, checksFactory: runs.factory});
  const restore = crashOn(t, type => type === 'integration.combine.intent');
  await assert.rejects(integration.combineGoal(f.g.id, 'combine'), /Simulated crash/);
  restore();
  const combined = await integration.combineGoal(f.g.id, 'combine');
  assert.equal(runs.keys.length, 1);
  assert.equal(combined.checksFrom, 'combined');
  const journal = await f.integration.integrationJournal(f.c.store.get('goal', f.g.id)),
    saved = journal.events.filter(e => e.type === 'integration.combine.checks');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].data.tree, combined.tree);
});

test('finalize refuses a combined commit without passing checks', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  await f.integration.combineGoal(f.g.id, 'combine');
  f.c.store.tx(() => {
    const goal = f.c.store.get('goal', f.g.id);
    goal.combined.checks = [{id: 'verify', passed: false}];
    f.c.store.put('goal', goal);
  });
  assert.throws(
    () => new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'final'),
    /The combined commit has not passed every approved check/,
  );
});
