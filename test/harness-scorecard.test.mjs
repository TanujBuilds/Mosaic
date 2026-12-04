import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {createOutcomeDemo} from '../src/harness/outcomes/demo.mjs';
import {buildScorecard, renderScorecard} from '../src/harness/outcomes/scorecard.mjs';
import {runScorecard} from '../src/beta/queue.mjs';

function temp(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'mosaic-scorecard-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

// The demo lands one job after a review revision and leaves one blocked and one queued.
test('scorecard over real coordinator records counts first tries, fix rounds and usage', async t => {
  const {stateRoot, goalId} = await createOutcomeDemo(temp(t));
  const c = new Coordinator({root: stateRoot});
  t.after(() => c.close());
  const {scorecard, text} = await new Dispatcher({c}).invoke('outcomes_report', {
    goalId,
    format: 'scorecard',
  });
  assert.equal(scorecard.totals.jobs, 3);
  assert.equal(scorecard.totals.landed, 1);
  const landed = scorecard.jobs.find(job => job.landed);
  assert.match(landed.commit, /^[0-9a-f]{40}$/);
  assert.equal(landed.firstTry.checksPassed, true);
  assert.equal(landed.firstTry.reviewAccepted, false, 'the first review asked for a revision');
  assert.equal(landed.firstTry.clean, false);
  assert.equal(landed.fixRounds, 1);
  assert.equal(landed.reviews.revisions, 1);
  assert.equal(landed.attempts, 2);
  assert.equal(landed.usage.worker.requests, 2);
  assert.equal(landed.usage.worker.requestsWithUsage, 1);
  assert.equal(landed.usage.worker.inputTokens, 10);
  assert.equal(landed.usage.worker.outputTokens, 5);
  assert.equal(landed.usage.codingApp.tokens, null);
  assert.equal(landed.usage.plainAppEstimate.tokens, null);
  assert.ok(Number.isSafeInteger(landed.elapsedMs));
  const queued = scorecard.jobs.find(job => job.status === 'queued');
  assert.equal(queued.firstTry.checksPassed, null);
  assert.equal(queued.fixRounds, 0);
  assert.equal(scorecard.totals.workerInputTokens, 10);
  assert.equal(scorecard.totals.codingAppTokens, null);
  assert.match(text, /^Mosaic job scorecard\n3 jobs · 1 landed/);
  assert.match(text, /First try: checks yes, review no · fix rounds 1 \(0 check, 1 review\)/);
  assert.match(text, /15 tokens \(10 in, 5 out\) over 2 requests, 1 not reported/);
  assert.match(text, /token use is not reported to Mosaic/);
});

const task = (id, extra = {}) => ({
  id,
  goalId: 'g',
  status: 'accepted',
  attempts: 1,
  spec: {kind: 'coding', actor: 'deepseek', objective: 'Job ' + id},
  ...extra,
});
const event = (seq, taskId, type, data = {}) => ({
  seq,
  at: 1000 + seq,
  goal_id: 'g',
  task_id: taskId,
  type,
  data,
});

test('a check failure before the first result is not a first-try pass', () => {
  const card = buildScorecard({
    generatedAt: new Date(5000).toISOString(),
    goals: [],
    tasks: [task('a', {attempts: 2}), task('b')],
    events: [
      event(1, 'a', 'attempt.started', {attempt: 1}),
      event(2, 'a', 'checks.failed', {attempt: 1}),
      event(3, 'a', 'attempt.started', {attempt: 2}),
      event(4, 'a', 'task.result', {status: 'awaiting_review'}),
      event(5, 'a', 'task.reviewed', {decision: 'accept', source: 'api'}),
      event(6, 'b', 'attempt.started', {attempt: 1}),
      event(7, 'b', 'task.result', {status: 'awaiting_review'}),
      event(8, 'b', 'task.reviewed', {decision: 'accept', source: 'host'}),
    ],
    requests: [
      {
        id: 'r1',
        task_id: 'b',
        kind: 'apiReview',
        status: 'completed',
        data: {result: {usage: {inputTokens: 7, outputTokens: 3}}},
      },
    ],
    evidence: [],
  });
  const [a, b] = card.jobs;
  assert.equal(a.firstTry.checksPassed, false);
  assert.equal(a.fixRounds, 1);
  assert.equal(a.reviews.throughApi, 1);
  assert.equal(b.firstTry.clean, true);
  assert.equal(b.reviews.inCodingApp, 1);
  assert.equal(b.usage.codingApp.reviews, 1);
  assert.equal(b.usage.apiReview.inputTokens, 7);
  assert.deepEqual(card.totals.checksPassedFirstTry, {yes: 1, of: 2});
  assert.deepEqual(card.totals.reviewAcceptedFirstTry, {yes: 2, of: 2});
  assert.equal(card.totals.workerInputTokens, null, 'no worker usage was recorded');
});

test('non-coding tasks are left out and an empty card says so', () => {
  const card = buildScorecard({
    generatedAt: new Date(5000).toISOString(),
    goals: [],
    tasks: [{...task('r'), spec: {kind: 'research', objective: 'Look something up'}}],
    events: [],
    requests: [],
    evidence: [],
  });
  assert.equal(card.jobs.length, 0);
  assert.equal(renderScorecard(card), 'No coding jobs yet.\n');
});

test('mosaic scorecard asks the coordinator for the scorecard and prints its text', async () => {
  const calls = [];
  let printed = '';
  const code = await runScorecard({}, ['goal-1'], {
    invoke: async (name, input) => {
      calls.push([name, input]);
      return {text: 'card\n'};
    },
    output: {write: value => (printed += value)},
  });
  assert.equal(code, 0);
  assert.deepEqual(calls, [['outcomes_report', {goalId: 'goal-1', limit: 100, format: 'scorecard'}]]);
  assert.equal(printed, 'card\n');
  await assert.rejects(runScorecard({}, ['a', 'b'], {invoke: async () => ({})}), /mosaic scorecard/);
});

test('a job the coding app took over from a stuck worker says so', () => {
  const card = buildScorecard({
    generatedAt: new Date(5000).toISOString(),
    goals: [],
    tasks: [task('t', {status: 'awaiting_review'})],
    events: [
      event(1, 't', 'attempt.started', {attempt: 1}),
      event(2, 't', 'checks.failed', {attempt: 1}),
      event(3, 't', 'task.blocked', {reason: 'Original review, attempt or request budget exhausted'}),
      event(4, 't', 'task.taken_over', {reason: 'Worker got stuck on the parser'}),
      event(5, 't', 'task.native_started', {}),
    ],
    requests: [],
    evidence: [],
  });
  const [job] = card.jobs;
  assert.deepEqual(job.takenOver, {reason: 'Worker got stuck on the parser'});
  assert.equal(job.implementedBy, 'coding_app');
  assert.equal(card.totals.takenOver, 1);
  const text = renderScorecard(card);
  assert.match(text, /1 job · 0 landed · 1 taken over by your coding app/);
  assert.match(text, /done by a worker, then your coding app took over/);
  assert.match(text, /Why it took over: Worker got stuck on the parser/);
});

test('the scorecard shows takeovers against the approved limit (R25)', () => {
  const card = buildScorecard({
    generatedAt: new Date(5000).toISOString(),
    goals: [
      {id: 'g', manifest: {limits: {takeovers: 2}}},
      {id: 'goal-old', manifest: {limits: {}}},
    ],
    tasks: [task('t', {status: 'awaiting_review'})],
    events: [event(1, 't', 'task.taken_over', {reason: 'Stuck'})],
    requests: [],
    evidence: [],
  });
  assert.deepEqual(card.totals.takeoverLimits, [{goalId: 'g', used: 1, allowed: 2}]);
  assert.match(renderScorecard(card), /^Takeovers 1 of 2 allowed$/m);
});

test('the owner inbox says a stuck worker can be taken over by the coding app', async t => {
  const {stateRoot, goalId} = await createOutcomeDemo(temp(t));
  const c = new Coordinator({root: stateRoot});
  t.after(() => c.close());
  const {ownerInbox} = await import('../src/harness/owner-inbox.mjs');
  const blocker = ownerInbox(c, {goalId}).items.find(item => item.kind === 'blocker');
  assert.match(blocker.detail, /^The worker is stuck\. Your coding app can take over/);
  assert.equal(blocker.action, null, 'mosaic act has no takeover action; the coding app does it');
});
