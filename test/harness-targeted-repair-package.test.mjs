// Historical no-policy workflows explicitly select the legacy preparation tool.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn, execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {packageHarness, verifyPackage} from '../src/harness/package.mjs';
const execute = promisify(execFile),
  source = fileURLToPath(new URL('..', import.meta.url));
test('standalone targeted @6 CLI/SDK review, local authority and recovery use only frozen runtime', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'review-package-')),
    candidate = process.env.FRONTIER_TARGETED_CANDIDATE ?? path.join(root, 'candidate');
  let child, client;
  const stop = async () => {
    await client?.close();
    client = null;
    if (child) {
      const p = child;
      child = null;
      const end = new Promise(resolve => p.once('exit', resolve));
      p.kill('SIGTERM');
      await end;
    }
  };
  t.after(async () => {
    await stop();
    await fs.rm(root, {recursive: true, force: true});
  });
  if (!process.env.FRONTIER_TARGETED_CANDIDATE)
    await packageHarness({sourceRoot: source, destination: candidate, dependencies: true, offline: true});
  assert.equal(await verifyPackage(candidate), true);
  const loader = path.join(root, 'deny-development.mjs');
  await fs.writeFile(
    loader,
    `export async function resolve(s,c,n){const r=await n(s,c);if(r.url.startsWith(${JSON.stringify(new URL('../', import.meta.url).href)}))throw Error('Development import forbidden');return r;}`,
  );
  const runtime = path.join(candidate, 'runtime'),
    state = path.join(root, 'state'),
    remote = path.join(root, 'remote'),
    config = path.join(root, 'config.json'),
    fixtureRoot = path.join(root, 'fixtures');
  await fs.mkdir(fixtureRoot);
  for (const name of ['targeted-valid.json'])
    await fs.copyFile(path.join(source, 'test/research/fixtures', name), path.join(fixtureRoot, name));
  let driver = await fs.readFile(path.join(source, 'test/research/targeted_fixture_driver.py'), 'utf8');
  driver = driver.replace(
    "sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'.agents/skills/deep-research/scripts'))",
    `sys.dont_write_bytecode=True\nsys.path.insert(0,${JSON.stringify(path.join(runtime, '.agents/skills/deep-research/scripts'))})\ndef guard(event,args):\n if event=='open' and isinstance(args[0],str) and args[0].startswith(${JSON.stringify(source)}) and args[0].endswith(('.py','.pyc')):raise RuntimeError('Development Python import forbidden')\nsys.addaudithook(guard)`,
  );
  driver = driver.replaceAll("Path(__file__).parent/'fixtures/", `Path(${JSON.stringify(fixtureRoot)})/'`);
  const driverFile = path.join(root, 'fixture-driver.py');
  await fs.writeFile(driverFile, driver);
  const python = process.env.FRONTIER_TEST_PYTHON ?? 'python3',
    env = {...process.env, PYTHONDONTWRITEBYTECODE: '1', NODE_OPTIONS: `--experimental-loader ${loader}`};
  delete env.PYTHONPATH;
  delete env.PYTHONPYCACHEPREFIX;
  await fs.writeFile(
    config,
    JSON.stringify({environment: 'fixture', research: {python, dataDir: remote, pollMs: 0}}),
  );
  const launcher = path.join(candidate, 'scripts/harness.mjs');
  const start = async () => {
    child = spawn(process.execPath, [launcher, 'serve', '--root', state, '--config', config, '--port', '0'], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let out = '',
        err = '';
      child.stdout.on('data', b => {
        out += b;
        if (out.includes('\n')) resolve();
      });
      child.stderr.on('data', b => (err += b));
      child.once('exit', code => reject(Error(`Fixture server ${code}: ${err}`)));
    });
    client = new Client({name: 'review-standalone-fixture', version: '1'});
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [launcher, 'mcp', '--root', state],
        cwd: root,
        env,
        stderr: 'pipe',
      }),
    );
  };
  const call = async (name, args = {}) => {
    const r = await client.callTool({name, arguments: args});
    assert.ok(!r.isError, JSON.stringify(r));
    return JSON.parse(r.content[0].text);
  };
  const poll = async (name, args, predicate) => {
    let last;
    for (let i = 0; i < 160; i++) {
      last = await call(name, args);
      if (predicate(last)) return last;
      await delay(50);
    }
    throw Error(
      'Bounded fixture poll expired: ' +
        JSON.stringify({
          status: last?.status,
          reason: last?.reason,
          remotePaused: last?.checkpoint?.remotePaused,
        }),
    );
  };
  const mutate = async args => {
    const op = await call('research_review', args);
    const done = await poll(
      'operation_get',
      {operationId: op.id},
      x => !['pending', 'retryable'].includes(x.status),
    );
    assert.equal(done.status, 'completed', done.error);
    return done.result;
  };
  await start();
  const tools = await client.listTools();
  assert.equal(tools.tools.find(x => x.name === 'research_review').annotations.readOnlyHint, false);
  const policy = {
      repairContextVersion: 1,
      correctionStrategy: 'targeted_v1',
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
    },
    g = await call('legacy_goal_prepare', {
      manifest: {
        submissionId: 'g',
        objective: 'Fixture only',
        acceptance: ['Reviewed artifact'],
        environment: 'fixture',
        researchPolicy: policy,
      },
      idempotencyKey: 'p',
    });
  await call('goal_activate', {goalId: g.id, hash: g.hash, idempotencyKey: 'a'});
  const task = await call('task_submit', {
    goalId: g.id,
    task: {
      submissionId: 'r',
      kind: 'research',
      objective: 'Fixture only',
      acceptance: ['Reviewed artifact'],
      limits: {questions: 0},
    },
    idempotencyKey: 't',
  });
  const linked = await poll('task_get', {taskId: task.id}, x => x.checkpoint.remoteJobId),
    jid = linked.checkpoint.remoteJobId,
    drive = async action => {
      await execute(python, ['-B', driverFile, remote, jid, action], {
        cwd: root,
        env,
        maxBuffer: 1024 * 1024,
      });
    };
  await drive('initial');
  let waiting = await poll('task_get', {taskId: task.id}, x => x.status === 'awaiting_review'),
    binding = {
      taskId: task.id,
      candidateHash: waiting.result.reviewCandidate.candidateHash,
      rubricHash: policy.review.rubricSha256,
    };
  const r0 = await mutate({...binding, action: 'reserve', idempotencyKey: 'r0'});
  await stop();
  await start();
  const replay = await mutate({...binding, action: 'reserve', idempotencyKey: 'r0'});
  assert.equal(replay.id, r0.id);
  await mutate({
    ...binding,
    action: 'submit',
    ticketId: r0.id,
    decision: 'revise',
    findings: [
      {unit: 'claims:C1', code: 'missing_context', message: 'Curated fixture finding.', evidence: []},
    ],
    coverage: [],
    idempotencyKey: 's0',
  });
  await drive('correct');
  waiting = await poll('task_get', {taskId: task.id}, x => x.status === 'awaiting_review');
  binding = {...binding, candidateHash: waiting.result.reviewCandidate.candidateHash};
  const r1 = await mutate({...binding, action: 'reserve', idempotencyKey: 'r1'});
  await mutate({
    ...binding,
    action: 'submit',
    ticketId: r1.id,
    decision: 'accept',
    findings: [],
    coverage: waiting.result.reviewCandidate.units,
    idempotencyKey: 's1',
  });
  const committed = await call('task_get', {taskId: task.id});
  assert.equal(committed.researchReviewAcceptance.state, 'accepted');
  // Reproduce the persisted-cursor fault deterministically. Real SDK operations
  // create approval; only the nonauthoritative cursor is injected while stopped.
  await poll('task_get', {taskId: task.id}, x => x.status === 'running');
  await call('work_control', {taskId: task.id, action: 'pause', idempotencyKey: 'terminal-pause'});
  const paused = await poll('task_get', {taskId: task.id}, x => x.status === 'paused');
  assert.deepEqual(paused.researchReviewAcceptance, committed.researchReviewAcceptance);
  await stop();
  const {DatabaseSync} = await import('node:sqlite'),
    db = new DatabaseSync(path.join(state, 'harness.sqlite3'));
  try {
    const saved = JSON.parse(
      db.prepare("SELECT data FROM records WHERE kind='task' AND id=?").get(task.id).data,
    );
    assert.equal(saved.status, 'paused');
    saved.checkpoint.remotePaused = true;
    db.prepare("UPDATE records SET data=? WHERE kind='task' AND id=?").run(JSON.stringify(saved), task.id);
  } finally {
    db.close();
  }
  await drive('finalize');
  await start();
  const restarted = await call('task_get', {taskId: task.id});
  assert.equal(restarted.status, 'paused');
  assert.equal(restarted.checkpoint.remotePaused, true);
  assert.equal(restarted.deadline, paused.deadline);
  assert.deepEqual(restarted.spent, paused.spent);
  await call('work_control', {taskId: task.id, action: 'resume', idempotencyKey: 'terminal-resume'});
  const done = await poll('task_get', {taskId: task.id}, x => x.status === 'accepted');
  assert.equal(done.checkpoint.remotePaused, false);
  assert.equal(done.spent.model, 2);
  assert.equal(done.reviews, 2);
  assert.equal(done.checkpoint.remoteJobId, jid);
  assert.equal(done.deadline, linked.deadline);
  await stop();
  await start();
  const after = await call('task_get', {taskId: task.id});
  assert.equal(after.status, 'accepted');
  assert.deepEqual(after.spent, done.spent);
  assert.deepEqual(after.result, done.result);
  {
    const {readResearchAuthority} = await import(
      new URL('file://' + path.join(runtime, 'src/harness/release-authority.mjs'))
    );
    const receipt = JSON.parse(await fs.readFile(path.join(done.result.directory, 'receipt.json'))),
      authorityArgs = {
        stateRoot: state,
        taskId: task.id,
        receipt,
        policy,
        reportBytes: await fs.readFile(path.join(done.result.directory, 'claims.json')),
        sourceBytes: await fs.readFile(path.join(done.result.directory, 'sources.json')),
      };
    assert.equal(done.result.reviewBinding.version, 2);
    assert.ok(receipt.targetedRepair);
    assert.equal((await readResearchAuthority(authorityArgs)).status, 'verified');
    const proofPath = path.join(
        state,
        'research-proposals',
        task.id,
        done.result.reviewBinding.candidateHash + '.json',
      ),
      proofBytes = await fs.readFile(proofPath);
    await fs.writeFile(proofPath, Buffer.concat([proofBytes, Buffer.from(' ')]));
    await assert.rejects(readResearchAuthority(authorityArgs), /invalid_authority_snapshot/);
    await fs.writeFile(proofPath, proofBytes);
    const changed = structuredClone(receipt);
    changed.targetedRepair.patch.replacements[0].value.text += '!';
    await assert.rejects(
      readResearchAuthority({...authorityArgs, receipt: changed}),
      /invalid_authority_snapshot/,
    );
    assert.equal((await readResearchAuthority(authorityArgs)).status, 'verified');
  }
  // A second disposable goal returns a substituted candidate with fully recomputed remote hashes.
  const g2 = await call('legacy_goal_prepare', {
    manifest: {
      submissionId: 'tamper-goal',
      objective: 'Tamper fixture',
      acceptance: ['Reviewed'],
      environment: 'fixture',
      researchPolicy: policy,
    },
    idempotencyKey: 'tp',
  });
  await call('goal_activate', {goalId: g2.id, hash: g2.hash, idempotencyKey: 'ta'});
  const task2 = await call('task_submit', {
      goalId: g2.id,
      task: {
        submissionId: 'tamper-task',
        kind: 'research',
        objective: 'Tamper fixture',
        acceptance: ['Reviewed'],
        limits: {questions: 0},
      },
      idempotencyKey: 'tt',
    }),
    linked2 = await poll('task_get', {taskId: task2.id}, x => x.checkpoint.remoteJobId),
    jid2 = linked2.checkpoint.remoteJobId;
  const drive2 = async action =>
    execute(python, ['-B', driverFile, remote, jid2, action], {cwd: root, env, maxBuffer: 1024 * 1024});
  await drive2('initial');
  const waiting2 = await poll('task_get', {taskId: task2.id}, x => x.status === 'awaiting_review'),
    b3 = {
      taskId: task2.id,
      candidateHash: waiting2.result.reviewCandidate.candidateHash,
      rubricHash: policy.review.rubricSha256,
    };
  const ticket2 = await mutate({...b3, action: 'reserve', idempotencyKey: 'tr'});
  await mutate({
    ...b3,
    action: 'submit',
    ticketId: ticket2.id,
    decision: 'accept',
    findings: [],
    coverage: waiting2.result.reviewCandidate.units,
    idempotencyKey: 'ts',
  });
  await stop();
  await drive2('finalize');
  const jobDir = path.join(remote, 'jobs', jid2),
    receiptFile = path.join(jobDir, 'receipt.json'),
    receipt = JSON.parse(await fs.readFile(receiptFile)),
    claimsFile = path.join(jobDir, 'claims.json'),
    sourcesFile = path.join(jobDir, 'sources.json');
  const {createHash} = await import('node:crypto'),
    {digest} = await import('../src/harness/contracts.mjs'),
    hash = s => createHash('sha256').update(s).digest('hex');
  const claims = JSON.parse(await fs.readFile(claimsFile));
  claims.title += ' substituted';
  const reportBytes = JSON.stringify(claims),
    sourceBytes = (await fs.readFile(sourcesFile, 'utf8')) + ' ';
  await fs.writeFile(claimsFile, reportBytes);
  await fs.writeFile(sourcesFile, sourceBytes);
  const descriptor = {
    ...receipt.quality.review_binding,
    reportSha256: hash(reportBytes),
    sourcesSha256: hash(sourceBytes),
  };
  delete descriptor.candidateHash;
  descriptor.candidateHash = digest(descriptor);
  receipt.quality = {
    ...receipt.quality,
    review_binding: descriptor,
    accepted_candidate_hash: descriptor.candidateHash,
    report_sha256: descriptor.reportSha256,
    source_artifact_sha256: descriptor.sourcesSha256,
  };
  receipt.artifacts['claims.json'] = descriptor.reportSha256;
  receipt.artifacts['sources.json'] = descriptor.sourcesSha256;
  receipt.semantic_reviews = [
    {
      id: 'invented-ticket',
      key: 'invented',
      binding: {candidateHash: descriptor.candidateHash, rubricSha256: descriptor.rubricSha256},
      submission: {
        ticketId: 'invented-ticket',
        candidateHash: descriptor.candidateHash,
        rubricSha256: descriptor.rubricSha256,
        decision: 'accept',
        findings: [],
        coverage: descriptor.units,
        key: 'invented',
      },
      result: {
        jobId: jid2,
        ticketId: 'invented-ticket',
        decision: 'accept',
        candidateHash: descriptor.candidateHash,
        status: 'queued',
      },
    },
  ];
  await fs.writeFile(receiptFile, JSON.stringify(receipt));
  await start();
  const uncertain = await poll('task_get', {taskId: task2.id}, x => x.status === 'uncertain');
  assert.match(uncertain.reason, /local acceptance|authoritative/i);
  assert.equal(uncertain.researchReviewAcceptance.descriptor.candidateHash, b3.candidateHash);
  assert.equal(uncertain.reviews, 1);
  assert.equal(uncertain.deadline, linked2.deadline);
  assert.equal(uncertain.spent.model, 1);
  await stop();
  await start();
  const preserved = await call('task_get', {taskId: task2.id});
  assert.equal(preserved.status, 'uncertain');
  assert.deepEqual(preserved.spent, uncertain.spent);
  assert.deepEqual(preserved.researchReviewAcceptance, uncertain.researchReviewAcceptance);
  await stop();
  assert.equal(await verifyPackage(candidate), true);
  const walk = async dir => {
    for (const e of await fs.readdir(dir, {withFileTypes: true})) {
      assert.ok(e.name !== '__pycache__' && !e.name.endsWith('.pyc'));
      if (e.isDirectory()) await walk(path.join(dir, e.name));
    }
  };
  await walk(candidate);
});
