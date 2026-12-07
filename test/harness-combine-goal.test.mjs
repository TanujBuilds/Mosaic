// Approved split (R34, slice 1): a split goal's accepted pieces land as one
// combined commit, so a crash-safe replay produces the same commit id.
import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import path from 'node:path';
import {git} from '../src/project/process.mjs';
import {Journal} from '../src/project/journal.mjs';
import {Integration} from '../src/harness/integration.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {ProviderRegistry} from '../src/harness/providers/registry.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {ownerInbox} from '../src/harness/owner-inbox.mjs';
import {
  fixture as baseFixture,
  goal as plainGoal,
  task as plainTask,
  checksFactory,
  connect,
  profile as workerProfile,
} from './fixtures/mosaic-pb14-integration/fixture.mjs';

// Three pieces each own one new source file, so their write scopes never overlap.
const pieces = [
  {key: 'a', objective: 'Write alpha', file: 'src/alpha.mjs'},
  {key: 'b', objective: 'Write beta', file: 'src/beta.mjs'},
  {key: 'c', objective: 'Write gamma', file: 'src/gamma.mjs'},
];

// Portable goals with a provider policy share one integration branch per
// repository and base, like real work, so another goal's commit can land on it.
async function fixture(t, {plan = true, limits} = {}) {
  const f = await baseFixture(t);
  f.integration = f.i;
  f.g = plan ? splitGoal(f, limits) : plainGoal(f, 'single');
  return f;
}

function splitGoal(f, limits = {hours: 2, maxTasks: 3, reviewAgentRuns: 4}) {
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

// Review the combined commit, then let the coordinator move the branch to it.
async function deliver(f, integration = f.integration, key = 'deliver') {
  await acceptCombinedReview(f, `${key}-review`);
  return integration.deliverCombined(f.g.id, key);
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
  // Review comes first, so combining alone leaves the branch where it was.
  assert.equal(await head(f), oldTip);
  assert.equal(f.c.store.get('goal', f.g.id).combinedDelivery, undefined);
  const delivered = await deliver(f);
  assert.equal(delivered.commit, combined.commit);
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
  assert.equal(await head(f), oldTip);
  await deliver(f);
  assert.equal(await head(f), intent.commit);
});

test('a crash after the branch moves and before it is recorded finishes on restart', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  await acceptCombinedReview(f, 'crash-review');
  const restore = crashOn(
    t,
    (type, data) => type === 'stage.accepted' && data.stageId?.startsWith('combine-'),
  );
  await assert.rejects(f.integration.deliverCombined(f.g.id, 'deliver'), /Simulated crash/);
  restore();
  const moved = await head(f);
  assert.equal(moved, combined.commit);
  // Reopen from disk, as after a restart.
  const integration = new Integration({c: f.c, checksFactory: checksFactory()});
  const delivered = await integration.deliverCombined(f.g.id, 'deliver-after-restart');
  assert.equal(delivered.commit, moved);
  assert.equal(await head(f), moved);
});

test('a later goal lands on top of the combined commit', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  await deliver(f);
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
  await deliver(f);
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

test('a reject decision is refused for a combined review, so the branch stays put and the ticket stays open', async t => {
  const f = await fixture(t);
  const tasks = await acceptAll(f);
  const start = await git(f.repo, 'rev-parse', `${tasks[0].integration.commit}^`);
  const d = new Dispatcher({c: f.c, config: {}}),
    input = {goalId: f.g.id, summary: 'Done', idempotencyKey: 'reject-final'};
  assert.equal((await d.invoke('goal_finalize', input)).status, 'awaiting_combined_review');
  const before = await git(
    f.c.store.get('goal', f.g.id).integration.worktree,
    'rev-list',
    '--count',
    `${start}..${await head(f)}`,
  );
  const item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
      row => row.subject === 'goal-combined',
    ),
    reserved = await d.invoke('review_reserve', {
      subject: 'goal-combined',
      ...item.binding,
      idempotencyKey: 'reject-reserve',
    });
  await assert.rejects(
    d.invoke('review_submit', {
      subject: 'goal-combined',
      ticketId: reserved.ticketId,
      ...item.binding,
      verdict: {decision: 'reject', feedback: 'Do not land this combination', findings: []},
      idempotencyKey: 'reject-submit',
    }),
    /Invalid decision/,
  );
  const goal = f.c.store.get('goal', f.g.id);
  assert.equal(goal.combinedReview, undefined);
  assert.equal(goal.combinedDelivery, undefined);
  assert.equal(goal.status, 'active');
  assert.equal(
    await git(goal.integration.worktree, 'rev-list', '--count', `${start}..${await head(f)}`),
    before,
  );
  assert.equal((await d.invoke('goal_finalize', input)).status, 'awaiting_combined_review');
  const ticket = f.c.store.get('review_ticket', reserved.ticketId);
  assert.equal(ticket.status, 'reserved');
  const inbox = ownerInbox(f.c, {goalId: f.g.id}).items.find(row => row.kind === 'combined-review');
  assert.equal(inbox.status, 'awaiting_review');
  assert.equal(inbox.ticketId, reserved.ticketId);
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
  await deliver(f);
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
  assert.equal(await head(f), tip);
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
  assert.equal(await head(f), tip);
  assert.ok(combined.commit);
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

const count = async (f, from) =>
  Number(
    await git(
      f.c.store.get('goal', f.g.id).integration.worktree,
      'rev-list',
      '--count',
      `${from}..${await head(f)}`,
    ),
  );

test('accept lets finalize move the branch, and replaying finalize adds no commit', async t => {
  const f = await fixture(t);
  const tasks = await acceptAll(f);
  const start = await git(f.repo, 'rev-parse', `${tasks[0].integration.commit}^`);
  const d = new Dispatcher({c: f.c, config: {}}),
    input = {goalId: f.g.id, summary: 'Done', idempotencyKey: 'once'};
  const waiting = await d.invoke('goal_finalize', input);
  assert.equal(waiting.status, 'awaiting_combined_review');
  assert.equal(waiting.subject, 'goal-combined');
  // The branch still holds the three piece commits until the review accepts.
  assert.equal(await count(f, start), 3);
  await acceptCombinedReview(f, 'once');
  const done = await d.invoke('goal_finalize', input);
  assert.equal(done.status, 'completed');
  assert.equal(await count(f, start), 1);
  assert.equal(await head(f), done.receipt.combined.commit);
  const after = await d.invoke('goal_finalize', input);
  assert.deepEqual(after, done);
  const again = await d
    .invoke('goal_finalize', {...input, idempotencyKey: 'other-key'})
    .catch(error => error);
  assert.equal(await count(f, start), 1);
  assert.equal(await head(f), done.receipt.combined.commit);
  assert.ok(again);
  assert.equal(f.c.store.events(0, 1000).filter(e => e.type === 'goal.combined_delivered').length, 1);
});

test('a stale combined binding is rejected at reserve, submit and finalize', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  await f.integration.combineGoal(f.g.id, 'combine');
  const d = new Dispatcher({c: f.c, config: {}}),
    item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
      row => row.subject === 'goal-combined',
    ),
    reserved = await d.invoke('review_reserve', {
      subject: 'goal-combined',
      ...item.binding,
      idempotencyKey: 'r',
    });
  const tamper = change =>
    f.c.store.tx(() => {
      const goal = f.c.store.get('goal', f.g.id);
      change(goal);
      f.c.store.put('goal', goal);
    });
  const saved = structuredClone(f.c.store.get('goal', f.g.id).combined);
  tamper(goal => (goal.combined.checkReceipts[0].stdout = 'changed after the review was reserved'));
  await assert.rejects(
    d.invoke('review_submit', {
      subject: 'goal-combined',
      ticketId: reserved.ticketId,
      ...item.binding,
      verdict: {decision: 'accept', feedback: 'late', findings: []},
      idempotencyKey: 's',
    }),
    /stale|changed|binding|proof/i,
  );
  assert.equal(f.c.store.get('goal', f.g.id).combinedReview, undefined);
  tamper(goal => (goal.combined = saved));
  // A saved acceptance goes stale when the combined tree changes afterwards.
  await acceptCombinedReview(f, 'ok');
  assert.ok(f.c.reviewService.assertCombinedAccepted(f.c.store.get('goal', f.g.id)));
  tamper(goal => (goal.combined.tree = 'f'.repeat(40)));
  assert.equal(f.c.reviewService.assertCombinedAccepted(f.c.store.get('goal', f.g.id)), false);
  await assert.rejects(f.integration.deliverCombined(f.g.id, 'deliver-stale'), /./);
});

test('a revise verdict blocks finalize until a repaired piece is recombined and reviewed again', async t => {
  // 3 pieces + 1 repair review + 2 combined reviews.
  const f = await fixture(t, {limits: {hours: 2, maxTasks: 4, reviewAgentRuns: 6}});
  const tasks = await acceptAll(f);
  const start = await git(f.repo, 'rev-parse', `${tasks[0].integration.commit}^`);
  const d = new Dispatcher({c: f.c, config: {}}),
    input = {goalId: f.g.id, summary: 'Done', idempotencyKey: 'repair-final'};
  assert.equal((await d.invoke('goal_finalize', input)).status, 'awaiting_combined_review');
  const first = f.c.store.get('goal', f.g.id).combined;
  await acceptCombinedReview(f, 'rev1', 'revise');
  assert.equal((await d.invoke('goal_finalize', input)).status, 'combined_review_revise');
  assert.equal(await count(f, start), 3);
  assert.equal(f.c.store.get('goal', f.g.id).status, 'active');
  // Repair: one more checked piece lands through the normal review path.
  await land(f, plainTask(f, f.g, 'fix'), 'src/fix.mjs', 'export const fix=1;\n');
  assert.ok(!f.c.store.get('goal', f.g.id).combined);
  const again = await d.invoke('goal_finalize', input);
  assert.equal(again.status, 'awaiting_combined_review');
  const second = f.c.store.get('goal', f.g.id).combined;
  assert.notEqual(second.commit, first.commit);
  assert.equal(second.taskIds.length, 4);
  await acceptCombinedReview(f, 'rev2');
  const done = await d.invoke('goal_finalize', input);
  assert.equal(done.status, 'completed');
  assert.equal(done.receipt.combined.commit, second.commit);
  assert.equal(await count(f, start), 1);
  const tickets = f.c.store.all('review_ticket').filter(x => x.subject === 'goal-combined');
  assert.equal(tickets.length, 2);
  assert.notEqual(tickets[0].binding.candidateHash, tickets[1].binding.candidateHash);
});

test('a restart while awaiting review keeps the same ticket and combined commit', async t => {
  const f = await fixture(t);
  await acceptAll(f);
  const d = new Dispatcher({c: f.c, config: {}});
  await d.invoke('goal_finalize', {goalId: f.g.id, summary: 'Done', idempotencyKey: 'rs'});
  const item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
      row => row.subject === 'goal-combined',
    ),
    reserved = await d.invoke('review_reserve', {
      subject: 'goal-combined',
      ...item.binding,
      idempotencyKey: 'rs-r',
    }),
    combined = f.c.store.get('goal', f.g.id).combined;
  const reopened = connect(f.root);
  f.c.close();
  f.c = reopened.c;
  f.integration = reopened.i;
  const d2 = new Dispatcher({c: f.c, config: {}});
  assert.deepEqual(f.c.store.get('goal', f.g.id).combined, combined);
  const after = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
    row => row.subject === 'goal-combined',
  );
  assert.equal(after.ticketId, reserved.ticketId);
  assert.equal(
    (await d2.invoke('goal_finalize', {goalId: f.g.id, summary: 'Done', idempotencyKey: 'rs'})).status,
    'awaiting_combined_review',
  );
  assert.equal(f.c.store.all('review_ticket').filter(x => x.subject === 'goal-combined').length, 1);
  await d2.invoke('review_submit', {
    subject: 'goal-combined',
    ticketId: reserved.ticketId,
    ...item.binding,
    verdict: {decision: 'accept', feedback: 'ok', findings: []},
    idempotencyKey: 'rs-s',
  });
  const done = await d2.invoke('goal_finalize', {goalId: f.g.id, summary: 'Done', idempotencyKey: 'rs'});
  assert.equal(done.status, 'completed');
  assert.equal(done.receipt.combined.commit, combined.commit);
});

test('a goal with no independent reviewer skips the combined review', async t => {
  const f = await fixture(t);
  // Operator-only review: no reviewPolicy, so nothing to dispatch.
  f.c.store.tx(() => {
    const goal = f.c.store.get('goal', f.g.id);
    delete goal.manifest.reviewPolicy;
    f.c.store.put('goal', goal);
  });
  for (const task of f.c.store.tasksForGoal(f.g.id)) {
    const piece = pieces.find(p => p.objective === task.spec.objective);
    await land(f, task, piece.file, `export const x='${piece.key}';\n`);
  }
  const combined = await f.integration.combineGoal(f.g.id, 'combine');
  assert.equal(await head(f), combined.commit);
  const done = new Goals(f.c).finalize({goalId: f.g.id, summary: 'Done'}, 'no-review');
  assert.equal(done.status, 'completed');
  assert.equal(Object.hasOwn(done.receipt, 'combinedReview'), false);
  assert.equal(f.c.store.all('review_ticket').filter(x => x.subject === 'goal-combined').length, 0);
});

test('the review budget is pieces plus one, and tickets are capped at two', async t => {
  // At exactly pieces+1 the one combined review fits and nothing else does.
  const f = await fixture(t);
  await acceptAll(f);
  await f.integration.combineGoal(f.g.id, 'combine');
  assert.equal(f.c.reviewService.budget(f.c.store.get('goal', f.g.id)).remaining, 1);
  await acceptCombinedReview(f, 'first', 'revise');
  assert.equal(f.c.reviewService.budget(f.c.store.get('goal', f.g.id)).remaining, 0);
  // The piece counters did not move.
  assert.ok(f.c.store.tasksForGoal(f.g.id).every(task => task.reviews === 1));
  // A fresh binding is needed for another review; with no budget left it is refused.
  f.c.store.tx(() => {
    const goal = f.c.store.get('goal', f.g.id);
    goal.combined.reviewFiles = [...goal.combined.reviewFiles];
    delete goal.combinedReview;
    f.c.store.put('goal', goal);
  });
  const item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
    row => row.subject === 'goal-combined',
  );
  await assert.rejects(
    f.c.reviewService.reserve({subject: 'goal-combined', ...item.binding}, 'over'),
    /budget exhausted/i,
  );
  // Plenty of budget still stops at two tickets.
  const g = await fixture(t, {limits: {hours: 2, maxTasks: 3, reviewAgentRuns: 9}});
  await acceptAll(g);
  await g.integration.combineGoal(g.g.id, 'combine');
  await acceptCombinedReview(g, 'one', 'revise');
  await acceptCombinedReview(g, 'two', 'revise');
  const next = (await g.c.reviewService.inbox({goalId: g.g.id})).items.find(
    row => row.subject === 'goal-combined',
  );
  await assert.rejects(
    g.c.reviewService.reserve({subject: 'goal-combined', ...next.binding}, 'three'),
    /limited to two reviews/i,
  );
});

test('a large combined packet uses the adaptive view and review_file returns exact bytes', async t => {
  const f = await baseFixture(t);
  // A big unchanged reference file makes the full packet too large.
  const reference = '// reference line\n'.repeat(6500);
  for (const name of ['ref1', 'ref2', 'ref3'])
    await writeFile(path.join(f.repo, `src/${name}.mjs`), reference);
  await git(f.repo, 'add', '.');
  await git(f.repo, 'commit', '-qm', 'reference');
  f.base = await git(f.repo, 'rev-parse', 'HEAD');
  f.c.close();
  f.c = new Coordinator({
    root: path.join(f.root, 'state'),
    selectedHost: 'codex',
    serviceMaxConcurrentTasks: 2,
    providerRegistry: ProviderRegistry({profiles: [workerProfile]}),
  });
  f.integration = new Integration({c: f.c, checksFactory: checksFactory()});
  f.g = splitGoal(f);
  await acceptAll(f);
  await f.integration.combineGoal(f.g.id, 'combine');
  const d = new Dispatcher({c: f.c, config: {}}),
    item = (await f.c.reviewService.inbox({goalId: f.g.id})).items.find(
      row => row.subject === 'goal-combined',
    );
  const ticket = await d.invoke('review_reserve', {
    subject: 'goal-combined',
    ...item.binding,
    evidenceView: 'adaptive',
    idempotencyKey: 'big',
  });
  assert.equal(ticket.evidence.fileDelivery.view, 'changed');
  assert.equal(ticket.evidence.fileDelivery.readTool, 'review_file');
  assert.deepEqual(ticket.evidence.files.map(file => file.path).sort(), pieces.map(p => p.file).sort());
  assert.ok(Object.hasOwn(ticket.evidence.snapshot, 'src/ref1.mjs'));
  assert.match(ticket.reviewInstructions, /review_file/);
  assert.ok(Buffer.byteLength(JSON.stringify(ticket.evidence)) <= 512 * 1024);
  const read = await d.invoke('review_file', {ticketId: ticket.ticketId, path: 'src/ref1.mjs'});
  assert.equal(read.file.content, reference);
  assert.equal(read.file.hash, ticket.evidence.snapshot['src/ref1.mjs']);
  await assert.rejects(
    d.invoke('review_file', {ticketId: ticket.ticketId, path: 'src/missing.mjs'}),
    /absent|snapshot/i,
  );
});
