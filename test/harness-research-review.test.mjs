import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Worker} from '../src/harness/worker.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {ResearchAdapter, ResearchClient} from '../src/harness/research.mjs';
import {command} from '../src/project/process.mjs';
const policy = {
  version: 3,
  finish: 'selectors_only',
  discovery: 'search_required',
  review: {
    version: 1,
    role: 'independent_operator',
    maxRounds: 2,
    maxRevisions: 1,
    maxCorrectionModelCalls: 2,
    rubricSha256: 'a'.repeat(64),
  },
};
test('public review mutation runs same-job correction and bound acceptance through local RPC', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-rpc-')),
    c = new Coordinator({root: path.join(root, 'parent')});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const config = {
      environment: 'fixture',
      research: {
        python: process.env.FRONTIER_TEST_PYTHON ?? 'python3',
        dataDir: path.join(root, 'remote'),
        pollMs: 0,
      },
    },
    g = c.prepareGoal(
      {
        submissionId: 'g',
        objective: 'Fixture research',
        acceptance: ['Reviewed report'],
        environment: 'fixture',
        researchPolicy: policy,
      },
      'p',
    );
  c.activateGoal({goalId: g.id, hash: g.hash}, 'a');
  const task = c.submitTask(
      {
        goalId: g.id,
        submissionId: 'r',
        kind: 'research',
        objective: 'Fixture research',
        acceptance: ['Reviewed report'],
        limits: {questions: 0},
      },
      't',
    ),
    w = new Worker({c, config}),
    d = new Dispatcher({c, worker: w, config}),
    client = new ResearchClient(config.research);
  assert.equal(d.tools().find(x => x.name === 'research_review')?.annotations.readOnlyHint, false);
  await w.tick();
  await w.tick();
  const original = c.getTask(task.id),
    jid = original.checkpoint.remoteJobId;
  const drive = async action => {
    const r = await command([
      config.research.python,
      fileURLToPath(new URL('./research/review_fixture_driver.py', import.meta.url)),
      config.research.dataDir,
      jid,
      action,
    ]);
    assert.equal(r.code, 0, r.stderr + r.stdout);
  };
  await drive('initial');
  await w.tick();
  let waiting = c.getTask(task.id);
  assert.equal(waiting.status, 'awaiting_review');
  assert.equal(waiting.owner, null);
  assert.notEqual(waiting.result.independentReview, 'accepted');
  assert.throws(
    () => c.review({taskId: task.id, decision: 'accept', feedback: 'bypass'}, 'bypass'),
    /research_review/,
  );
  const invoke = async input => {
    const op = await d.invoke('research_review', {taskId: task.id, ...input});
    await d.whenIdle();
    const saved = c.store.get('operation', op.id);
    assert.equal(saved.status, 'completed', saved.error);
    return saved.result;
  };
  const p = await client.call({command: 'proposal_export', job: jid}),
    binding = {candidateHash: p.descriptor.candidateHash, rubricHash: p.descriptor.rubricSha256};
  const ticket = await invoke({action: 'reserve', ...binding, idempotencyKey: 'reserve0'});
  assert.equal(ticket.dispatchRequired, true);
  const findings = [
    {
      unit: 'claims:C8',
      code: 'missing_context',
      message: 'Fixture: include antecedent or narrow claim.',
      evidence: [],
    },
  ];
  await invoke({
    action: 'submit',
    ...binding,
    ticketId: ticket.id,
    decision: 'revise',
    findings,
    coverage: [],
    idempotencyKey: 'submit0',
  });
  assert.equal(c.getTask(task.id).status, 'queued');
  await drive('correct');
  await w.tick();
  const p2 = await client.call({command: 'proposal_export', job: jid});
  assert.notEqual(p2.descriptor.candidateHash, binding.candidateHash);
  const b2 = {candidateHash: p2.descriptor.candidateHash, rubricHash: p2.descriptor.rubricSha256},
    t2 = await invoke({action: 'reserve', ...b2, idempotencyKey: 'reserve1'});
  await invoke({
    action: 'submit',
    ...b2,
    ticketId: t2.id,
    decision: 'accept',
    findings: [],
    coverage: p2.descriptor.units,
    idempotencyKey: 'submit1',
  });
  await client.call({command: 'yield', job: jid});
  await drive('finalize');
  await w.tick();
  const done = c.getTask(task.id);
  assert.equal(done.status, 'accepted');
  assert.equal(done.deadline, original.deadline);
  assert.equal(done.checkpoint.remoteJobId, jid);
  assert.equal(done.spent.model, 2);
  assert.equal(done.reviews, 2);
  assert.equal(done.result.independentReview, 'accepted');
  const receipt = JSON.parse(await readFile(path.join(done.result.directory, 'receipt.json')));
  assert.equal(receipt.quality.accepted_candidate_hash, b2.candidateHash);
});
test('review union is an MCP object schema and alternate controls cannot accept v3', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-contract-')),
    c = new Coordinator({root});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const g = c.prepareGoal(
    {submissionId: 'g', objective: 'Fixture research', acceptance: ['Reviewed'], researchPolicy: policy},
    'p',
  );
  c.activateGoal({goalId: g.id, hash: g.hash}, 'a');
  const task = c.submitTask(
      {
        goalId: g.id,
        submissionId: 'r',
        kind: 'research',
        objective: 'Fixture research',
        acceptance: ['Reviewed'],
      },
      't',
    ),
    d = new Dispatcher({c});
  assert.equal(d.tools().find(x => x.name === 'research_review').inputSchema.type, 'object');
  c.claimNext('owner');
  assert.throws(
    () => c.completeTask(task.id, {receiptStatus: 'completed', independentReview: 'passed'}, 'owner'),
    /bound receipt/,
  );
  await assert.rejects(
    d.invoke('research_review', {
      taskId: task.id,
      action: 'reserve',
      candidateHash: 'a'.repeat(64),
      rubricHash: 'a'.repeat(64),
      decision: 'accept',
      idempotencyKey: 'wrong-fields',
    }),
  );
  assert.throws(
    () => c.answer({taskId: task.id, answer: 'accepted', responder: 'codex'}, 'answer'),
    /not waiting/,
  );
});
test('proposal checks reject changed report, source and offer bytes', async () => {
  const {verifyProposal} = await import('../src/harness/research-review.mjs'),
    {digest} = await import('../src/harness/contracts.mjs');
  const canonical = {
      report: JSON.stringify({
        title: 'Fixture',
        complete: true,
        claims: [],
        summary: [],
        comparisons: [],
        recommendations: [],
        contradictions: [],
        unanswered: [],
      }),
      sources: '{}',
      offers: '[]',
    },
    sha = (await import('node:crypto')).createHash;
  const h = s => sha('sha256').update(s).digest('hex');
  const d = {
    version: 1,
    jobId: 'remote',
    manifestHash: 'a'.repeat(64),
    rubricSha256: policy.review.rubricSha256,
    reportSha256: h(canonical.report),
    sourcesSha256: h('{}'),
    offersSha256: h('[]'),
    request: {
      operationId: 'op',
      requestSha256: 'b'.repeat(64),
      resultSha256: 'c'.repeat(64),
      offersSha256: h('[]'),
    },
    units: ['title'],
  };
  d.candidateHash = digest(d);
  const task = {
    checkpoint: {remoteJobId: 'remote', remoteHash: 'a'.repeat(64)},
    spec: {researchPolicy: policy},
  };
  verifyProposal({descriptor: d, canonical}, task);
  for (const key of Object.keys(canonical))
    assert.throws(
      () => verifyProposal({descriptor: d, canonical: {...canonical, [key]: canonical[key] + ' '}}, task),
      /checksum/,
    );
});
test('lost review RPC reply remains spent and retry recovers the same reservation', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'review-ambiguous-')),
    c = new Coordinator({root});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const g = c.prepareGoal(
    {submissionId: 'g', objective: 'Fixture', acceptance: ['Reviewed'], researchPolicy: policy},
    'p',
  );
  c.activateGoal({goalId: g.id, hash: g.hash}, 'a');
  const task = c.submitTask(
    {goalId: g.id, submissionId: 'r', kind: 'research', objective: 'Fixture', acceptance: ['Reviewed']},
    't',
  );
  c.claimNext('owner');
  const binding = {candidateHash: 'b'.repeat(64), rubricSha256: policy.review.rubricSha256};
  c.boundary(
    task.id,
    {phase: 'poll', remoteHash: 'c'.repeat(64), remoteJobId: 'remote', reviewCandidate: binding},
    'owner',
  );
  c.store.tx(() => {
    const v = c.store.get('task', task.id);
    v.status = 'awaiting_review';
    v.owner = null;
    c.store.put('task', v);
  });
  const w = new Worker({c, config: {research: {}}}),
    d = new Dispatcher({c, worker: w});
  let attempts = 0;
  w.adapters.research = new ResearchAdapter(w, {
    rpc: async () => {
      if (++attempts === 1) throw Error('Lost reply after backend reserved ticket');
      return {id: 'same-ticket', ...binding, dispatchRequired: false};
    },
  });
  const args = {
    taskId: task.id,
    action: 'reserve',
    candidateHash: binding.candidateHash,
    rubricHash: binding.rubricSha256,
    idempotencyKey: 'r0',
  };
  const op = await d.invoke('research_review', args);
  await d.whenIdle();
  assert.equal(c.store.get('operation', op.id).status, 'retryable');
  assert.equal(c.getTask(task.id).reviews, 1);
  await d.invoke('research_review', args);
  await d.whenIdle();
  const recovered = c.store.get('operation', op.id);
  assert.equal(recovered.status, 'completed');
  assert.equal(recovered.result.dispatchRequired, false);
  assert.equal(c.getTask(task.id).reviews, 1);
  assert.equal(c.store.all('reviewer').length, 1);
});
test('accepted receipt cannot swap a source snapshot using a new internally valid checksum', async () => {
  const {verifyReviewedReceipt} = await import('../src/harness/research-review.mjs'),
    {digest} = await import('../src/harness/contracts.mjs');
  const d = {
    jobId: 'j',
    manifestHash: 'a'.repeat(64),
    rubricSha256: policy.review.rubricSha256,
    reportSha256: 'b'.repeat(64),
    sourcesSha256: 'c'.repeat(64),
    units: ['title'],
  };
  d.candidateHash = digest(d);
  const task = {checkpoint: {remoteJobId: 'j', remoteHash: d.manifestHash}, spec: {researchPolicy: policy}},
    r = {
      deadline: 100,
      semantic_finalization_intent_at: 90,
      quality: {
        independent_semantic_review: 'passed',
        accepted_candidate_hash: d.candidateHash,
        review_binding: d,
        report_sha256: d.reportSha256,
        source_artifact_sha256: 'd'.repeat(64),
      },
      semantic_reviews: [
        {
          binding: {candidateHash: d.candidateHash},
          submission: {decision: 'accept', rubricSha256: d.rubricSha256, coverage: d.units, findings: []},
        },
      ],
    };
  assert.throws(() => verifyReviewedReceipt(r, task), /source|artifact/i);
});
test('terminal artifact verification rejects changed source bytes despite internally updated checksums', async () => {
  const {verifyAcceptedArtifacts} = await import('../src/harness/research-review.mjs'),
    {createHash} = await import('node:crypto');
  const h = s => createHash('sha256').update(s).digest('hex'),
    report = '{"claims":[]}',
    sourceA = '{"text":"reviewed A"}',
    sourceB = '{"text":"replacement B"}',
    d = {reportSha256: h(report), sourcesSha256: h(sourceA)};
  verifyAcceptedArtifacts(d, report, sourceA);
  assert.throws(() => verifyAcceptedArtifacts(d, report, sourceB), /source|artifact/i);
});
