import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Worker} from '../src/harness/worker.mjs';
import {ResearchAdapter} from '../src/harness/research.mjs';
import {digest} from '../src/harness/contracts.mjs';
import {fixture, policy} from '../test-support/research-review-binding.mjs';
test('valid_local_acceptance_still_completes through actual adapter collection', async t => {
  const f = await fixture(t),
    before = f.c.getTask(f.task.id);
  await f.accept();
  await f.collect();
  const after = f.c.getTask(f.task.id);
  assert.equal(after.status, 'accepted');
  assert.equal(after.deadline, before.deadline);
  assert.equal(after.reviews, 1);
  assert.deepEqual(after.spent, before.spent);
});
test('returned_candidate_differs_from_local_acceptance cannot complete through actual adapter', async t => {
  const f = await fixture(t);
  await f.accept();
  f.replace();
  await f.collect();
  assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
});
test('fabricated_remote_ticket_without_local_acceptance cannot complete through actual adapter', async t => {
  const f = await fixture(t);
  f.replace();
  f.c.store.tx(() => {
    const task = f.c.store.get('task', f.task.id);
    task.status = 'queued';
    f.c.store.put('task', task);
  });
  await f.collect();
  assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
});
test('coordinator rejects forged bound result without durable local acceptance', async t => {
  const f = await fixture(t);
  f.c.store.tx(() => {
    const task = f.c.store.get('task', f.task.id);
    task.status = 'queued';
    f.c.store.put('task', task);
  });
  f.c.claimNext('owner');
  assert.throws(
    () =>
      f.c.completeTask(
        f.task.id,
        {receiptStatus: 'completed', reviewBinding: f.packet.descriptor, independentReview: 'accepted'},
        'owner',
      ),
    /local|authority/i,
  );
});
for (const [label, change] of Object.entries({
  candidate: r => ({...r, candidateHash: 'e'.repeat(64)}),
  rubric: r => ({...r, rubricSha256: 'e'.repeat(64)}),
  ticket: r => ({...r, id: ''}),
  shape: r => ({...r, dispatchRequired: 'yes'}),
}))
  test('reserve acknowledgment rejects ' + label, async t => {
    const f = await fixture(t);
    f.ack(change);
    await assert.rejects(f.reserve(), /acknowledgment/i);
    assert.equal(f.c.getTask(f.task.id).reviews, 1);
    assert.equal(f.c.store.all('reviewer')[0].status, 'reserved');
    assert.equal(f.c.getTask(f.task.id).researchReviewAcceptance, undefined);
  });
for (const [label, change] of Object.entries({
  job: r => ({...r, jobId: 'other'}),
  candidate: r => ({...r, candidateHash: 'e'.repeat(64)}),
  ticket: r => ({...r, ticketId: 'other'}),
  decision: r => ({...r, decision: 'revise'}),
  status: r => ({...r, status: 'completed'}),
}))
  test('submit acknowledgment rejects ' + label, async t => {
    const f = await fixture(t);
    await f.reserve();
    f.ack(change);
    await assert.rejects(f.accept(), /acknowledgment/i);
    const task = f.c.getTask(f.task.id);
    assert.equal(task.status, 'awaiting_review');
    assert.equal(task.researchReviewAcceptance, undefined);
    assert.equal(f.c.store.all('reviewer')[0].status, 'reserved');
  });
test('local pending submit intent exists before RPC and lost reply replays without spending', async t => {
  const f = await fixture(t);
  await f.reserve();
  const native = f.c.store.all('reviewer')[0],
    deadline = f.c.getTask(f.task.id).deadline;
  let first = true;
  f.ack((r, request) => {
    if (request.command === 'review_submit') {
      const pending = f.c.getTask(f.task.id).researchReviewTickets[0].submissionIntent;
      assert.equal(pending.input.decision, 'accept');
      assert.equal(pending.state, 'pending');
      assert.equal(pending.descriptor.candidateHash, f.packet.descriptor.candidateHash);
      if (first) {
        first = false;
        throw Error('lost saved submit reply');
      }
    }
    return r;
  });
  await assert.rejects(f.accept(), /lost saved/);
  assert.equal(f.c.getTask(f.task.id).researchReviewAcceptance, undefined);
  await f.accept();
  await f.collect();
  assert.equal(f.c.getTask(f.task.id).status, 'accepted');
  assert.equal(f.c.store.all('reviewer').length, 1);
  assert.equal(f.c.store.all('reviewer')[0].id, native.id);
  assert.equal(f.c.getTask(f.task.id).deadline, deadline);
});
test('policy3 partial collection is atomically partial without accepted event', async t => {
  const f = await fixture(t);
  f.c.store.tx(() => {
    const task = f.c.store.get('task', f.task.id);
    task.status = 'queued';
    f.c.store.put('task', task);
  });
  f.c.claimNext('owner');
  assert.equal(f.c.completeTask(f.task.id, {receiptStatus: 'partial'}, 'owner').status, 'partial');
  assert.ok(!f.c.store.events(0, 1000).some(e => e.type === 'task.result' && e.data.status === 'accepted'));
});
for (const [label, change] of Object.entries({
  missing: t => {
    delete t.researchReviewAcceptance;
  },
  pending: t => {
    t.researchReviewAcceptance.state = 'pending';
  },
  revise: t => {
    t.researchReviewAcceptance.input.decision = 'revise';
  },
  reject: t => {
    t.researchReviewAcceptance.input.decision = 'reject';
  },
  wrongGoal: t => {
    t.researchReviewAcceptance.goalId = 'other';
  },
  wrongTask: t => {
    t.researchReviewAcceptance.taskId = 'other';
  },
  wrongTicket: t => {
    t.researchReviewAcceptance.ticketId = 'other';
  },
  wrongReservation: t => {
    t.researchReviewAcceptance.nativeReservationId = 'other';
  },
  missingTicket: t => {
    t.researchReviewTickets = [];
  },
  duplicateCoverage: t => {
    t.researchReviewAcceptance.input.coverage = ['title', 'title'];
  },
  extraCoverage: t => {
    t.researchReviewAcceptance.input.coverage = ['title', 'extra'];
  },
  missingCoverage: t => {
    t.researchReviewAcceptance.input.coverage = [];
  },
  findings: t => {
    t.researchReviewAcceptance.input.findings = [{unit: 'title'}];
  },
}))
  test('local authority rejects ' + label, async t => {
    const f = await fixture(t);
    await f.accept();
    f.c.store.tx(() => {
      const task = f.c.store.get('task', f.task.id);
      change(task);
      f.c.store.put('task', task);
    });
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const field of ['status', 'goalId', 'taskId', 'result'])
  test('local authority rejects reviewer ' + field, async t => {
    const f = await fixture(t);
    await f.accept();
    f.c.store.tx(() => {
      const run = f.c.store.all('reviewer')[0];
      run[field] = field === 'status' ? 'failed' : field === 'result' ? {} : 'other';
      f.c.store.put('reviewer', run);
    });
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const field of [
  'reportSha256',
  'sourcesSha256',
  'offersSha256',
  'rubricSha256',
  'manifestHash',
  'jobId',
  'request',
  'units',
])
  test('full accepted descriptor rejects changed ' + field, async t => {
    const f = await fixture(t);
    await f.accept();
    const d = {
      ...f.packet.descriptor,
      [field]:
        field === 'request'
          ? {...f.packet.descriptor.request, resultSha256: 'e'.repeat(64)}
          : field === 'units'
            ? ['title', 'unanswered:0']
            : field === 'jobId'
              ? 'other'
              : 'e'.repeat(64),
    };
    delete d.candidateHash;
    d.candidateHash = digest(d);
    f.packet.descriptor = d;
    f.tickets[0].binding = {candidateHash: d.candidateHash, rubricSha256: d.rubricSha256};
    f.tickets[0].submission.candidateHash = d.candidateHash;
    f.tickets[0].submission.rubricSha256 = d.rubricSha256;
    f.tickets[0].submission.coverage = d.units;
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const field of ['report', 'sources'])
  test('accepted actual bytes reject ' + field + ' substitution', async t => {
    const f = await fixture(t);
    await f.accept();
    f.packet.canonical[field] += ' ';
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const field of ['id', 'key', 'binding', 'submission', 'result'])
  test('returned ticket rejects changed ' + field, async t => {
    const f = await fixture(t);
    await f.accept();
    f.tickets[0][field] = ['id', 'key'].includes(field) ? 'invented' : {};
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
test('reserve and submit same-key replay conflicts preserve counts and frozen authority', async t => {
  const f = await fixture(t);
  await f.accept();
  const before = f.c.getTask(f.task.id),
    calls = f.calls.length;
  await f.accept();
  assert.equal(f.calls.length, calls);
  await assert.rejects(
    f.a.review({action: 'reserve', ...f.input(), candidateHash: 'e'.repeat(64)}, 'reserve'),
    /conflict/,
  );
  await assert.rejects(
    f.a.review(
      {
        action: 'submit',
        ...f.input(),
        ticketId: f.tickets[0].id,
        decision: 'accept',
        findings: [],
        coverage: [],
      },
      'submit',
    ),
    /conflict/,
  );
  assert.deepEqual(f.c.getTask(f.task.id).researchReviewAcceptance, before.researchReviewAcceptance);
  assert.equal(f.c.store.all('reviewer').length, 1);
});
for (const state of ['paused', 'stopped', 'expired', 'uncertain'])
  test('new submission prohibited while ' + state, async t => {
    let now = Date.now();
    const f = await fixture(t, {now: () => now});
    await f.reserve();
    if (state === 'expired') now = f.c.getTask(f.task.id).deadline;
    else
      f.c.store.tx(() => {
        const task = f.c.store.get('task', f.task.id);
        if (state === 'uncertain') task.status = 'uncertain';
        else task[state === 'paused' ? 'pauseRequested' : 'stopRequested'] = true;
        f.c.store.put('task', task);
      });
    const count = f.calls.length;
    await assert.rejects(f.accept());
    assert.equal(f.calls.length, count);
    assert.equal(f.c.getTask(f.task.id).researchReviewAcceptance, undefined);
  });
test('review input exceeding 32 KiB cannot create intent or dispatch', async t => {
  const f = await fixture(t);
  await f.reserve();
  const count = f.calls.length;
  await assert.rejects(
    f.a.review(
      {
        action: 'submit',
        ...f.input(),
        ticketId: f.tickets[0].id,
        decision: 'revise',
        findings: [{unit: 'title', message: 'x'.repeat(33000)}],
        coverage: [],
      },
      'large',
    ),
    /bound/,
  );
  assert.equal(f.calls.length, count);
  assert.equal(f.c.getTask(f.task.id).researchReviewTickets[0].submissionIntent, undefined);
});

for (const [field, value] of Object.entries({
  job_id: 'other-job',
  manifest_hash: 'e'.repeat(64),
  status: 'partial',
  mode: 'live',
  deadline: 999999999999,
  semantic_finalization_intent_at: 999999999998,
}))
  test('review finding: actual collection rejects outer receipt ' + field, async t => {
    const f = await fixture(t);
    await f.accept();
    const collect = f.a.collect;
    f.a.collect = async (...args) => {
      const result = await collect(...args),
        file = path.join(result.directory, 'receipt.json'),
        receipt = JSON.parse(await readFile(file));
      receipt[field] = value;
      if (field === 'semantic_finalization_intent_at') receipt.deadline = 999999999999;
      await writeFile(file, JSON.stringify(receipt));
      return result;
    };
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const field of [
  'sources',
  'submissionIntent',
  'submissionHash',
  'submissionResult',
  'nativeReservationId',
  'descriptor',
  'reservationKey',
  'goalId',
  'taskId',
  'version',
])
  test('review finding: reserve rejects injected ' + field, async t => {
    const f = await fixture(t);
    f.ack(result => ({...result, [field]: field === 'sources' ? 'x'.repeat(65536) : {injected: true}}));
    await assert.rejects(f.reserve(), /acknowledgment/);
    const task = f.c.getTask(f.task.id);
    assert.equal(task.researchReviewTickets, undefined);
    assert.equal(task.reviews, 1);
    assert.equal(f.c.store.all('reviewer')[0].status, 'reserved');
  });
for (const field of ['operationId', 'requestSha256', 'resultSha256', 'offersSha256'])
  test('literal accepted request lineage rejects ' + field, async t => {
    const f = await fixture(t);
    await f.accept();
    const d = structuredClone(f.packet.descriptor);
    d.request[field] = field === 'operationId' ? 'other-operation' : 'e'.repeat(64);
    delete d.candidateHash;
    d.candidateHash = digest(d);
    f.packet.descriptor = d;
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const [label, mutate] of Object.entries({
  missingVersion: d => {
    delete d.version;
  },
  unsupportedVersion: d => {
    d.version = 2;
  },
  missingRequest: d => {
    delete d.request;
  },
  missingOperation: d => {
    delete d.request.operationId;
  },
  missingRequestHash: d => {
    delete d.request.requestSha256;
  },
  missingResultHash: d => {
    delete d.request.resultSha256;
  },
  missingOffersHash: d => {
    delete d.request.offersSha256;
  },
  invalidOperation: d => {
    d.request.operationId = '';
  },
  invalidRequestHash: d => {
    d.request.requestSha256 = 'bad';
  },
  invalidResultHash: d => {
    d.request.resultSha256 = 'bad';
  },
  invalidOffersHash: d => {
    d.request.offersSha256 = 'bad';
  },
  offersDisagreement: d => {
    d.request.offersSha256 = 'e'.repeat(64);
  },
  missingClaimUnit: d => {
    d.units = ['title'];
  },
  extraUnit: d => {
    d.units.push('claims:C999');
  },
  duplicateUnit: d => {
    d.units.push('title');
  },
}))
  test('review finding: proposal rejects ' + label + ' before native dispatch', async t => {
    const f = await fixture(t);
    mutate(f.packet.descriptor);
    delete f.packet.descriptor.candidateHash;
    f.packet.descriptor.candidateHash = digest(f.packet.descriptor);
    f.c.store.tx(() => {
      const task = f.c.store.get('task', f.task.id);
      task.status = 'queued';
      task.checkpoint.reviewCandidate = null;
      f.c.store.put('task', task);
    });
    f.c.claimNext('owner');
    await f.a.step(f.c.getTask(f.task.id), 'owner');
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
    assert.equal(f.c.store.all('reviewer').length, 0);
    assert.equal(f.c.getTask(f.task.id).researchReviewAcceptance, undefined);
  });
for (const [label, change] of Object.entries({
  job: p => {
    p.job.id = 'other';
  },
  manifest: p => {
    p.job.manifest_hash = 'e'.repeat(64);
  },
  mode: p => {
    p.job.manifest.mode = 'live';
  },
  status: p => {
    p.job.status = 'partial';
  },
  deadline: p => {
    p.job.deadline += 1;
  },
}))
  test('actual collection rejects export envelope ' + label, async t => {
    const f = await fixture(t);
    await f.accept();
    const rpc = f.a.rpc;
    f.a.rpc = async request => {
      const packet = await rpc(request);
      if (request.command === 'export') change(packet);
      return packet;
    };
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
for (const field of ['job_id', 'status'])
  test('actual collection rejects collected ' + field, async t => {
    const f = await fixture(t);
    await f.accept();
    const collect = f.a.collect;
    f.a.collect = async (...args) => ({...(await collect(...args)), [field]: 'other'});
    await f.collect();
    assert.equal(f.c.getTask(f.task.id).status, 'uncertain');
  });
test('valid original deadline uses Python seconds and preserves local millisecond precision', async t => {
  const now = 1793587200123,
    f = await fixture(t, {now: () => now});
  await f.accept();
  await f.collect();
  const task = f.c.getTask(f.task.id),
    receipt = JSON.parse(await readFile(path.join(task.result.directory, 'receipt.json')));
  assert.equal(task.status, 'accepted');
  assert.equal(task.deadline % 1000, 123);
  assert.equal(receipt.deadline, Math.floor(task.deadline / 1000));
});
