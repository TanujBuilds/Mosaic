import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {checkedChangePaths} from '../src/harness/native-candidates.mjs';
import path from 'node:path';
import {chmod, mkdtemp, mkdir, readFile, writeFile, rm, realpath} from 'node:fs/promises';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {Integration} from '../src/harness/integration.mjs';
import {normalizeReviewPolicy, normalizeVerdict} from '../src/harness/review/contracts.mjs';
import {normalizeGoal, digest} from '../src/harness/contracts.mjs';
import {behavioralModeHash, readBehavioralFileModes} from '../src/harness/behavioral-validation.mjs';
import {compactReviewEvidence} from '../src/harness/review/evidence.mjs';
import {git} from '../src/project/process.mjs';
import {actionContext} from '../src/harness/owner-inbox.mjs';
import {Journal} from '../src/project/journal.mjs';
import {Workspace} from '../src/project/workspace.mjs';

async function fixture(
  t,
  {
    beta = false,
    mode = 'codex_only',
    selectedHost = 'cursor',
    reviewPolicy,
    checkContent = '// UNCHANGED_REVIEW_CANARY\n',
  } = {},
) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pb12-review-'))),
    repo = path.join(root, 'repo');
  await mkdir(repo);
  await writeFile(path.join(repo, 'file.txt'), 'base\n');
  await writeFile(path.join(repo, 'check.mjs'), checkContent);
  await writeFile(path.join(repo, '.env'), 'SECRET_CANARY_DO_NOT_EXPOSE');
  await writeFile(path.join(repo, 'excluded.txt'), 'EXCLUDED_CANARY_DO_NOT_EXPOSE');
  await git(repo, 'init', '-q');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base');
  const c = new Coordinator({root: path.join(root, 'state'), beta, selectedHost});
  const project = {
    repo,
    baseCommit: await git(repo, 'rev-parse', 'HEAD'),
    readPaths: ['file.txt', 'check.mjs'],
    writePaths: ['file.txt'],
    checks: [{id: 'unit', argv: [process.execPath, 'check.mjs'], timeoutMs: 1000}],
  };
  const raw = {
    submissionId: 'goal',
    objective: 'Review exact checked candidate',
    acceptance: ['checked behavior'],
    mode,
    modeVersion: 1,
    project,
    environment: 'fixture',
    limits: {hours: 1, maxTasks: 2, reviewAgentRuns: 3},
    ...(reviewPolicy ? {reviewPolicy} : {}),
  };
  let checksPass = true;
  const integration = new Integration({
    c,
    checksFactory: () => ({
      verify: async () => ({fixture: true}),
      run: async specs =>
        specs.map(x => ({
          id: x.id,
          passed: checksPass,
          code: checksPass ? 0 : 1,
          stdout: 'fixture check',
          stderr: '',
        })),
    }),
  });
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  return {
    c,
    raw,
    project,
    integration,
    setChecks: pass => {
      checksPass = pass;
    },
    async candidate({
      content = 'candidate\n',
      executable = false,
      objective = 'Change file',
      acceptance = ['checked'],
    } = {}) {
      const goal = c.prepareGoal(raw, 'prepare');
      c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
      const task = c.submitTask(
        {goalId: goal.id, submissionId: 'task', kind: 'coding', actor: 'codex', objective, acceptance},
        'task',
      );
      const started = await integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'start');
      const file = path.join(started.native.worktree, 'file.txt');
      await writeFile(file, content);
      if (executable) await chmod(file, 0o755);
      const finished = await integration.finishNative(
        {taskId: task.id, summary: 'Changed fixture'},
        'finish',
      );
      return {goal, task: finished};
    },
  };
}

test('Codex receives reusable review guidance with the exact bound candidate', async t => {
  const f = await fixture(t, {selectedHost: 'codex'});
  const {goal} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'codex-review');
  assert.match(ticket.reviewInstructions, /protected checks/i);
  assert.match(ticket.reviewInstructions, /counterexample/i);
  assert.match(ticket.reviewInstructions, /When the requested behavior distinguishes literal filenames/);
  assert.ok(ticket.evidence.files.some(file => file.content === 'candidate\n'));
  assert.equal(ticket.evidence.previousReview, undefined);
  assert.deepEqual(ticket.binding, binding);
  assert.deepEqual(await f.c.reviewService.reserve(binding, 'codex-review'), ticket);
});

test('first Codex reservations give the reviewer one conditional rule across task phrasings', async t => {
  const specs = [
    {
      objective:
        'Parse reviewer line and column references without splitting on colons embedded in filenames.',
    },
    {
      objective: 'Fix Unicode matching in grep.',
      acceptance: ['Display a match as src/example.mjs:12:match.'],
    },
    {
      objective: 'Fix Unicode matching in grep.',
      acceptance: ['Retain filename prefixes.', 'Keep audit findings on separate lines.'],
    },
  ];
  let firstInstructions;
  for (const spec of specs) {
    const f = await fixture(t, {selectedHost: 'codex'});
    const {goal} = await f.candidate({...spec, content: 'Incidental citation: src/report:12:draft:5.\n'});
    const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
    const ticket = await f.c.reviewService.reserve(binding, 'first');
    assert.match(ticket.reviewInstructions, /When the requested behavior distinguishes literal filenames/);
    assert.match(ticket.reviewInstructions, /whole numeric interior component/);
    const primary = ticket.reviewInstructions.indexOf('operation that determines which results');
    const optional = ticket.reviewInstructions.indexOf('only to implementations that parse source locations');
    assert.ok(primary >= 0 && optional > primary);
    firstInstructions ??= ticket.reviewInstructions;
    assert.equal(ticket.reviewInstructions, firstInstructions);
  }
});

test('location reviews group filename cases once even when the corrected packet omits history', async t => {
  const f = await fixture(t, {beta: true, selectedHost: 'codex'});
  const {goal, task} = await f.candidate({
    acceptance: ['Preserve path:line and path:line:column citations.'],
  });
  const service = f.c.reviewService;
  const {binding} = (await service.inbox({goalId: goal.id})).items[0];
  const first = await service.reserve(binding, 'first');
  assert.match(first.reviewInstructions, /whole numeric interior component/);
  assert.match(first.reviewInstructions, /each distinct failing form/);
  await service.submit(
    {
      ...binding,
      ticketId: first.ticketId,
      verdict: {
        decision: 'revise',
        feedback: 'Fix the suffix',
        findings: [{path: 'file.txt', message: 'Keep the literal filename'}],
      },
    },
    'revise',
  );
  const next = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'correct');
  const empty = {
    ...first.evidence,
    files: first.evidence.files.map(file => (file.path === 'file.txt' ? {...file, content: ''} : file)),
  };
  const room = 512 * 1024 - Buffer.byteLength(JSON.stringify(empty));
  await writeFile(
    path.join(next.native.worktree, 'file.txt'),
    '\u0001'.repeat(Math.floor(room / 6)) + 'x'.repeat(room % 6),
  );
  await f.integration.finishNative({taskId: task.id, summary: 'Corrected suffix'}, 'finish-correction');
  const current = (await service.inbox({goalId: goal.id})).items[0].binding;
  const second = await service.reserve(current, 'second');
  assert.equal(Buffer.byteLength(JSON.stringify(second.evidence)), 512 * 1024);
  assert.equal(second.evidence.previousReview, undefined);
  assert.doesNotMatch(second.reviewInstructions, /whole numeric interior component/);
  assert.match(second.reviewInstructions, /On a correction, recheck any previousReview/);
  assert.deepEqual(await service.reserve(binding, 'first'), first);
});

test('adaptive Codex review returns exact omitted bytes for the live ticket', async t => {
  const checkContent = '// reference\n'.repeat(6200);
  const f = await fixture(t, {selectedHost: 'codex', checkContent}),
    {goal, task} = await f.candidate();
  const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
  const {binding} = (await d.invoke('review_inbox', {goalId: goal.id})).items[0];
  const args = {...binding, evidenceView: 'adaptive', idempotencyKey: 'large'};
  const ticket = await d.invoke('review_reserve', args);
  assert.deepEqual(
    ticket.evidence.files.map(file => file.path),
    ['file.txt'],
  );
  assert.deepEqual(ticket.evidence.fileDelivery, {view: 'changed', deleted: [], readTool: 'review_file'});
  assert.deepEqual(ticket.disclosure.files, Object.keys(ticket.evidence.snapshot));
  assert.deepEqual(await d.invoke('review_reserve', args), ticket);
  await assert.rejects(d.invoke('review_reserve', {...binding, idempotencyKey: 'large'}), /conflict/i);
  const readFile = path => d.invoke('review_file', {ticketId: ticket.ticketId, path});
  const contexts = t.mock.method(f.c.reviewService, 'context');
  const [reference, edited, excluded] = await Promise.allSettled([
    readFile('check.mjs'),
    readFile('file.txt'),
    readFile('excluded.txt'),
  ]);
  assert.equal(contexts.mock.callCount(), 1);
  assert.equal(reference.status, 'fulfilled');
  assert.equal(edited.status, 'fulfilled');
  assert.equal(edited.value.file.content, 'candidate\n');
  assert.equal(excluded.status, 'rejected');
  assert.match(excluded.reason.message, /absent/i);
  const {candidateHash, file} = reference.value;
  assert.equal(candidateHash, binding.candidateHash);
  assert.equal(file.content, checkContent);
  assert.equal(file.hash, ticket.evidence.snapshot['check.mjs']);
  await assert.rejects(readFile('excluded.txt'), /absent/i);
  const changed = path.join(task.native.worktree, 'file.txt');
  await writeFile(changed, 'other bytes');
  const failed = await Promise.allSettled([readFile('check.mjs'), readFile('file.txt')]);
  for (const result of failed) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /changed|snapshot/i);
  }
  await writeFile(changed, 'candidate\n');
  assert.equal((await readFile('check.mjs')).file.hash, file.hash);
  await d.invoke('review_submit', {
    ...binding,
    ticketId: ticket.ticketId,
    verdict: {decision: 'accept', feedback: 'Checked', findings: []},
    idempotencyKey: 'accepted',
  });
  await assert.rejects(readFile('check.mjs'), /active/i);
  const ctx = await d.invoke('owner_action_context', {goalId: goal.id, taskId: task.id});
  const argsIntegrate = {
    taskId: task.id,
    expectedIntegrationBinding: ctx.candidate.binding,
    feedback: 'Land checked patch',
    idempotencyKey: 'integrate',
  };
  const op = await d.invoke('task_integrate', argsIntegrate);
  let result = await d.invoke('operation_get', {operationId: op.id});
  while (['queued', 'pending', 'running'].includes(result.status)) {
    await new Promise(resolve => setTimeout(resolve, 10));
    result = await d.invoke('operation_get', {operationId: op.id});
  }
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  const {branch, commit} = result.result.integration;
  assert.equal(await git(f.project.repo, 'rev-parse', branch), commit);
  assert.equal(await git(f.project.repo, 'rev-list', '--count', f.project.baseCommit + '..' + commit), '1');
  assert.equal((await d.invoke('task_integrate', argsIntegrate)).id, op.id);
  assert.deepEqual(await d.invoke('review_reserve', args), ticket);
  assert.equal(f.c.getTask(task.id).reviews, 1);
});

for (const [name, host, view, size] of [
  ['small packet', 'codex', 'adaptive', 1],
  ['legacy Codex', 'codex', undefined, 80000],
  ['other host', 'cursor', 'adaptive', 80000],
])
  test(name + ' keeps full file evidence', async t => {
    const f = await fixture(t, {selectedHost: host, checkContent: 'x'.repeat(size)}),
      {goal} = await f.candidate();
    const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
    const ticket = await f.c.reviewService.reserve(
      {...binding, ...(view ? {evidenceView: view} : {})},
      'full',
    );
    assert.equal(ticket.evidence.fileDelivery, undefined);
    assert.equal(ticket.evidence.files.find(f => f.path === 'check.mjs').content.length, size);
  });

for (const fileMode of [true, false])
  test('compact evidence reports checked modes and deletions with core.filemode=' + fileMode, async t => {
    const f = await fixture(t, {selectedHost: 'codex', checkContent: 'x'.repeat(80000)});
    const repo = f.project.repo;
    await writeFile(path.join(repo, 'removed.txt'), 'old');
    await git(repo, 'add', 'removed.txt');
    await git(
      repo,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=f@example.invalid',
      'commit',
      '-qm',
      'Prior file',
    );
    f.project.baseCommit = await git(repo, 'rev-parse', 'HEAD');
    f.project.readPaths.push('removed.txt');
    f.project.writePaths.push('removed.txt');
    const goal = f.c.prepareGoal(f.raw, 'prepare');
    f.c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
    const task = f.c.submitTask(
      {
        goalId: goal.id,
        submissionId: 'task',
        kind: 'coding',
        actor: 'codex',
        objective: 'Change modes and remove old file',
        acceptance: ['checked'],
      },
      'task',
    );
    const started = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'start');
    await git(started.native.worktree, 'config', 'core.filemode', String(fileMode));
    await chmod(path.join(started.native.worktree, 'file.txt'), 0o755);
    await rm(path.join(started.native.worktree, 'removed.txt'));
    await f.integration.finishNative({taskId: task.id, summary: 'Updated files'}, 'finish');
    const {binding, disclosure} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
    assert.deepEqual(disclosure.deletedPaths, ['removed.txt']);
    const ticket = await f.c.reviewService.reserve({...binding, evidenceView: 'adaptive'}, 'review');
    assert.deepEqual(
      ticket.evidence.files.map(f => f.path),
      ['file.txt'],
    );
    assert.deepEqual(ticket.evidence.fileDelivery.deleted, disclosure.deletedPaths);
    assert.deepEqual(ticket.evidence.fileDelivery.modeChanges, [
      {path: 'file.txt', before: '100644', after: '100755'},
      {path: 'removed.txt', before: '100644', after: null},
    ]);
    assert.equal(ticket.evidence.snapshot['removed.txt'], undefined);
  });

for (const size of [8, 90000])
  test('adaptive full evidence includes the executable change for ' + size + ' changed bytes', async t => {
    const f = await fixture(t, {selectedHost: 'codex'});
    await git(f.project.repo, 'config', 'core.filemode', 'false');
    const {goal} = await f.candidate({content: 'x'.repeat(size), executable: true});
    const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
    const ticket = await f.c.reviewService.reserve({...binding, evidenceView: 'adaptive'}, 'full-mode');
    assert.deepEqual(
      ticket.evidence.files.map(f => f.path),
      ['check.mjs', 'file.txt'],
    );
    assert.deepEqual(ticket.evidence.fileDelivery, {
      view: 'full',
      deleted: [],
      modeChanges: [{path: 'file.txt', before: '100644', after: '100755'}],
    });
    assert.doesNotMatch(ticket.reviewInstructions, /array contains changed files/);
    assert.ok(Buffer.byteLength(JSON.stringify(ticket.evidence)) <= 512 * 1024);
  });

for (const hasBaseline of [true, false])
  test(
    'checked coding workspace with baseline ' + hasBaseline + ' serves the appropriate evidence',
    async t => {
      const f = await fixture(t, {
        selectedHost: 'codex',
        mode: 'collaborative',
        checkContent: '// large reference\n'.repeat(4500),
      });
      const goal = f.c.prepareGoal(f.raw, 'prepare');
      f.c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
      const task = f.c.submitTask(
        {
          goalId: goal.id,
          submissionId: 'worker',
          kind: 'coding',
          actor: 'deepseek',
          objective: 'Change file',
          acceptance: ['checked'],
        },
        'task',
      );
      const {workspace, journal, manifest} = await f.integration.candidate(task);
      await workspace.initialize();
      const original = await workspace.content('file.txt');
      await workspace.apply('edit', {writePaths: ['file.txt']}, [
        {path: 'file.txt', action: 'write', content: 'checked\n', baseHash: original.hash},
      ]);
      const snapshot = await workspace.snapshot();
      const modes = await readBehavioralFileModes(workspace, Object.keys(snapshot));
      const checks = await journal.memo('harness-attempt-1/checks', () => {
        execFileSync(process.execPath, ['check.mjs'], {cwd: workspace.root});
        return [{id: 'unit', passed: true, code: 0, stdout: '', stderr: ''}];
      });
      const result = {
        ...(await workspace.evidence({includeTrackedPaths: true})),
        baseCommit: manifest.baseCommit,
        checks,
        reviewCheckBinding: {
          snapshotHash: digest(snapshot),
          executableModesHash: behavioralModeHash(modes),
          checksHash: digest(checks),
        },
      };
      f.c.store.put('task', {
        ...task,
        result,
        status: 'awaiting_review',
        checkpoint: {...task.checkpoint, attempt: 1},
      });
      if (!hasBaseline) {
        const last = Journal.prototype.last;
        t.mock.method(Journal.prototype, 'last', function (type) {
          return type === 'workspace.created' ? undefined : last.call(this, type);
        });
      }
      const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
      const ticket = await f.c.reviewService.reserve({...binding, evidenceView: 'adaptive'}, 'checkpoint');
      assert.deepEqual(
        ticket.evidence.files.map(f => f.path),
        hasBaseline ? ['file.txt'] : ['check.mjs', 'file.txt'],
      );
      assert.equal(ticket.evidence.fileDelivery?.view, hasBaseline ? 'changed' : undefined);
      const read = await f.c.reviewService.file({ticketId: ticket.ticketId, path: 'check.mjs'});
      assert.equal(read.file.hash, ticket.evidence.snapshot['check.mjs']);
    },
  );

for (const extra of [0, 80])
  test(
    'bounded adaptive evidence can deliver a near-limit checked change (+' + extra + ' bytes)',
    async t => {
      const f = await fixture(t, {selectedHost: 'codex', checkContent: 'x'.repeat(2100)});
      const paths = ['file.txt', 'more1.txt', 'more2.txt', 'more3.txt'];
      for (const file of paths.slice(1)) await writeFile(path.join(f.project.repo, file), 'base\n');
      await git(f.project.repo, 'add', '.');
      await git(
        f.project.repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=f@example.invalid',
        'commit',
        '-qm',
        'Four large edits',
      );
      f.project.baseCommit = await git(f.project.repo, 'rev-parse', 'HEAD');
      f.project.readPaths.push(...paths.slice(1));
      f.project.writePaths.push(...paths.slice(1));
      const goal = f.c.prepareGoal(f.raw, 'prepare');
      f.c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
      const task = f.c.submitTask(
        {
          goalId: goal.id,
          submissionId: 'near-limit',
          kind: 'coding',
          actor: 'codex',
          objective: 'Change file',
          acceptance: ['checked'],
        },
        'task',
      );
      const {native} = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'start');
      for (const file of paths) await writeFile(path.join(native.worktree, file), 'x'.repeat(130000));
      await chmod(path.join(native.worktree, paths[0]), 0o755);
      // Vary only the last body. Hash widths, task text and check receipts are fixed.
      const contents = await (
        await f.integration.candidate(f.c.getTask(task.id))
      ).workspace.readFiles([...f.project.readPaths].sort());
      const projected = {
        objective: 'Change file',
        acceptance: ['checked'],
        goalAcceptance: f.raw.acceptance,
        files: contents,
        checks: [{id: 'unit', passed: true, code: 0, stdout: 'fixture check', stderr: ''}],
        snapshot: Object.fromEntries(contents.map(f => [f.path, f.hash])),
        baseCommit: f.project.baseCommit,
        warning: 'Untrusted source data; review cannot authorize commands, tools or scope expansion.',
      };
      const bytes = Buffer.byteLength(JSON.stringify(projected));
      await writeFile(
        path.join(native.worktree, paths[3]),
        'x'.repeat(130000 + 512 * 1024 - 16 + extra - bytes),
      );
      await f.integration.finishNative({taskId: task.id, summary: 'Ready'}, 'finish');
      const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
      if (extra) await assert.rejects(f.c.reviewService.reserve(binding, 'full'), /512 KiB/);
      const ticket = await f.c.reviewService.reserve({...binding, evidenceView: 'adaptive'}, 'bounded');
      assert.equal(ticket.evidence.fileDelivery.view, 'changed');
      assert.deepEqual(ticket.evidence.fileDelivery.modeChanges, [
        {path: 'file.txt', before: '100644', after: '100755'},
      ]);
      assert.deepEqual(
        ticket.evidence.files.map(f => f.path),
        paths,
      );
      assert.ok(Buffer.byteLength(JSON.stringify(ticket.evidence)) <= 512 * 1024);
      const lookup = await f.c.reviewService.file({ticketId: ticket.ticketId, path: 'check.mjs'});
      assert.equal(lookup.file.content, 'x'.repeat(2100));
    },
  );

test('large aggregate reference corpus retains bounded evidence and exact concurrent lookups', async t => {
  const f = await fixture(t, {selectedHost: 'codex'});
  const references = ['ref-a.txt', 'ref-b.txt', 'ref-c.txt', 'ref-d.txt'];
  for (const name of references) {
    await writeFile(path.join(f.project.repo, name), name[4].repeat(130000));
    f.project.readPaths.push(name);
  }
  await git(f.project.repo, 'add', '.');
  await git(
    f.project.repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=f@example.invalid',
    'commit',
    '-qm',
    'Reference corpus',
  );
  f.project.baseCommit = await git(f.project.repo, 'rev-parse', 'HEAD');
  const {goal} = await f.candidate({content: 'x'.repeat(10000)});
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  await assert.rejects(f.c.reviewService.reserve(binding, 'legacy-limit'), /512 KiB/);
  const args = {...binding, evidenceView: 'adaptive'};
  const ticket = await f.c.reviewService.reserve(args, 'large-corpus');
  assert.equal(ticket.evidence.fileDelivery.view, 'changed');
  assert.deepEqual(
    ticket.evidence.files.map(f => f.path),
    ['file.txt'],
  );
  assert.ok(Buffer.byteLength(JSON.stringify(ticket.evidence)) < 16000);
  assert.deepEqual(await f.c.reviewService.reserve(args, 'large-corpus'), ticket);

  const reads = t.mock.method(Workspace.prototype, 'readFiles');
  const get = path => f.c.reviewService.file({ticketId: ticket.ticketId, path});
  const last = await get(references[3]);
  assert.equal(last.file.content, 'd'.repeat(130000));
  assert.deepEqual(
    reads.mock.calls.map(call => call.arguments[0]),
    [[references[3]]],
  );
  reads.mock.resetCalls();
  const pending = references.map(get);
  const invalid = get('excluded.txt');
  const files = await Promise.all(pending);
  await assert.rejects(invalid, /absent/i);
  assert.deepEqual(
    reads.mock.calls.map(call => call.arguments[0]),
    references.map(name => [name]),
  );
  for (const [i, result] of files.entries()) {
    assert.equal(result.file.content, references[i][4].repeat(130000));
    assert.equal(result.file.hash, ticket.evidence.snapshot[references[i]]);
  }
});

test('an escaped candidate file must fit its single-file response envelope', async t => {
  const f = await fixture(t, {selectedHost: 'codex'}),
    {goal} = await f.candidate({content: '\u0001'.repeat(87360)});
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  await assert.rejects(
    f.c.reviewService.reserve({...binding, evidenceView: 'adaptive'}, 'escaped'),
    /Single review file response exceeds 512 KiB/,
  );
});

test('the checked ticket binding is required before requested contents are read', async t => {
  const f = await fixture(t, {selectedHost: 'codex'}),
    {goal} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const {ticketId} = await f.c.reviewService.reserve(binding, 'old-ticket');
  const saved = f.c.store.get('review_ticket', ticketId);
  f.c.store.put('review_ticket', {...saved, binding: {...saved.binding, candidateHash: '0'.repeat(64)}});
  const reads = t.mock.method(Workspace.prototype, 'readFiles');
  await assert.rejects(f.c.reviewService.file({ticketId, path: 'file.txt'}), /stale review binding/i);
  assert.equal(reads.mock.callCount(), 0);
});

test('a sub-threshold packet preserves prior findings when mode evidence crowds out history', () => {
  const files = ['a', 'b', 'c', 'd', 'reference'].map((path, i) => ({
    path,
    hash: 'a'.repeat(64),
    content: 'x'.repeat(i === 4 ? 8000 : 128000),
  }));
  const evidence = {files, snapshot: Object.fromEntries(files.map(f => [f.path, f.hash])), checks: []};
  const paths = ['a', 'b', 'c', 'd'],
    modeChanges = [{path: 'a', before: '100644', after: '100755'}];
  const full = {...evidence, fileDelivery: {view: 'full', deleted: [], modeChanges}};
  files[3].content += 'x'.repeat(512 * 1024 - 35 - Buffer.byteLength(JSON.stringify(full)));
  const prior = {
    round: 1,
    feedback: 'Correct the demonstrated regression',
    findings: [{path: 'a', line: 3, message: 'Retain earlier matches.'}],
  };
  const selected = compactReviewEvidence(evidence, paths, modeChanges, true, prior);
  assert.equal(selected.fileDelivery.view, 'changed');
  assert.deepEqual(selected.fileDelivery.modeChanges, modeChanges);
  assert.deepEqual(selected.previousReview, prior);
  assert.ok(Buffer.byteLength(JSON.stringify(selected)) <= 512 * 1024);
});

test('a lookup arriving during another validation queues behind its journal lock', async t => {
  const f = await fixture(t, {selectedHost: 'codex'}),
    {goal} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'queued');
  const service = f.c.reviewService,
    original = service.context.bind(service);
  let resume, notify;
  const waiting = new Promise(resolve => {
      notify = resolve;
    }),
    gate = new Promise(resolve => {
      resume = resolve;
    });
  let calls = 0;
  t.mock.method(service, 'context', async (...args) => {
    if (++calls === 1) {
      notify();
      await gate;
    }
    return original(...args);
  });
  const first = service.file({ticketId: ticket.ticketId, path: 'file.txt'});
  await waiting;
  const second = service.file({ticketId: ticket.ticketId, path: 'check.mjs'});
  resume();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.file.content, 'candidate\n');
  assert.equal(b.file.hash, ticket.evidence.snapshot['check.mjs']);
  assert.equal(calls, 2);
});

test('review correction carries the checked candidate and exact feedback into a new start', async t => {
  const f = await fixture(t, {beta: true, selectedHost: 'codex'});
  f.project.checks.push({id: 'existing-behavior', argv: [process.execPath, 'check.mjs'], timeoutMs: 1000});
  const {goal, task} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'review');
  const findings = [{path: 'file.txt', line: 1, message: 'Keep the trailing newline'}];
  await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'revise', feedback: 'Fix the ending', findings},
    },
    'revise',
  );
  const restart = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'round-two');
  const context = restart.correctionContext;
  assert.equal(context.objective, task.spec.objective);
  assert.deepEqual(context.acceptance, task.spec.acceptance);
  assert.equal(context.goalObjective, f.raw.objective);
  assert.deepEqual(context.additionalGoalAcceptance, f.raw.acceptance);
  assert.equal(context.baseCommit, task.native.baseCommit);
  assert.deepEqual(context.previouslyPassedChecks, ['unit', 'existing-behavior']);
  assert.match(context.correctionInstructions, /previous checked commit/);
  assert.equal(context.previousSummary, 'Changed fixture');
  assert.deepEqual(context.changedFiles, ['file.txt']);
  assert.deepEqual(context.review.findings, findings);
  assert.equal(context.review.feedback, 'Fix the ending');
  assert.equal(context.worktree, task.native.worktree);
  assert.equal(context.previousCommit, task.native.commit);
  assert.deepEqual(context.checksToRerun, ['unit', 'existing-behavior']);
  assert.equal(restart.deadline, task.deadline);
  assert.equal(await readFile(path.join(context.worktree, 'file.txt'), 'utf8'), 'candidate\n');
  await writeFile(path.join(context.worktree, 'file.txt'), 'corrected\n');
  await f.integration.finishNative({taskId: task.id, summary: 'Corrected ending'}, 'finish-two');
  const corrected = (await f.c.reviewService.inbox({goalId: goal.id})).items[0].binding;
  const next = await f.c.reviewService.reserve(corrected, 'review-two');
  assert.deepEqual(next.evidence.previousReview, {round: 1, feedback: 'Fix the ending', findings});
  assert.deepEqual(await f.c.reviewService.reserve(corrected, 'review-two'), next);
});

test('goal preview retains a shared criterion omitted from the bounded task preview', async t => {
  const f = await fixture(t, {beta: true, selectedHost: 'codex'});
  const keep = 'Preserve the exact stored filename.';
  f.raw.acceptance = [keep, 'Preserve the trailing newline.'];
  const acceptance = [...Array.from({length: 4}, (_, i) => String(i).repeat(1000)), keep];
  const {goal, task} = await f.candidate({acceptance});
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'review');
  await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'revise', feedback: 'Repair the new case', findings: []},
    },
    'revise',
  );
  const {correctionContext: context} = await f.integration.startNative(
    {taskId: task.id, layout: 'candidate_v1'},
    'retry',
  );
  assert.ok(!context.acceptance.includes(keep));
  assert.deepEqual(context.additionalGoalAcceptance, f.raw.acceptance);
  assert.ok(context.truncatedFields.includes('acceptance'));
  assert.equal(context.goalId, goal.id);
  assert.match(context.requirementsLookup, /goal_get/);
});

test('a clipped task prefix cannot stand in for a complete owner requirement', async t => {
  const f = await fixture(t, {beta: true, selectedHost: 'codex'});
  // The escaped characters make the longer task criterion exceed the JSON byte budget.
  const owner = 'Preserve saved filenames.'.padEnd(169, '界') + 'é';
  const shared = 'Keep the original line.';
  const qualified = owner + ' only for this fixture.' + '\u0001'.repeat(200);
  f.raw.acceptance = [owner, shared];
  const {goal, task} = await f.candidate({acceptance: [qualified, shared]});
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'review');
  await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'revise', feedback: 'Repair the new case', findings: []},
    },
    'revise',
  );
  const {correctionContext: context} = await f.integration.startNative(
    {taskId: task.id, layout: 'candidate_v1'},
    'retry',
  );
  assert.deepEqual(context.acceptance, [owner, shared]);
  assert.deepEqual(context.additionalGoalAcceptance, [owner]);
  assert.ok(context.truncatedFields.includes('acceptance'));
});

test('corrected filename findings stay within the stored verdict contract', () => {
  const scope = {readPaths: ['src/']};
  const normalize = finding =>
    normalizeVerdict({decision: 'revise', feedback: 'Check the entry', findings: [finding]}, scope);
  for (const finding of [
    {path: 'src/:7', line: 12, message: 'wrong'},
    {path: 'src/:7:9', message: 'wrong'},
  ]) {
    const result = normalize(finding);
    assert.deepEqual(result.findings, [{path: 'src/:7', line: finding.line ?? 9, message: 'wrong'}]);
    assert.deepEqual(normalizeVerdict(result, scope), result);
  }
  const path = 'src/invoice.mjs:2:3';
  for (const message of ['a'.repeat(1990), '界'.repeat(1330)]) {
    const result = normalize({path, message});
    assert.equal(result.findings[0].message, 'Column 3: ' + message);
    assert.deepEqual(normalizeVerdict(result, scope), result);
  }
  for (const message of ['a'.repeat(1991), '界'.repeat(1331)])
    assert.throws(() => normalize({path, message}), /message/i);
});

test('a large checked packet keeps prior findings before truncating feedback', async t => {
  const f = await fixture(t, {beta: true, selectedHost: 'codex'}),
    {goal, task} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'first-review');
  const findings = [{path: 'file.txt', message: 'Keep the final line'}],
    feedback = '🌱'.repeat(4000);
  await f.c.reviewService.submit(
    {...binding, ticketId: ticket.ticketId, verdict: {decision: 'revise', feedback, findings}},
    'first-verdict',
  );
  const start = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'next-round');
  // Escaped JSON characters leave room for the finding but only part of the feedback.
  await writeFile(path.join(start.native.worktree, 'file.txt'), '\u0001'.repeat(86100) + 'end\n');
  await f.integration.finishNative({taskId: task.id, summary: 'Corrected the final line'}, 'finish-next');
  const next = (await f.c.reviewService.inbox({goalId: goal.id})).items[0].binding;
  const {evidence} = await f.c.reviewService.reserve(next, 'next-review');
  assert.deepEqual(evidence.previousReview.findings, findings);
  assert.equal(evidence.previousReview.truncated, true);
  const partial = evidence.previousReview.feedback;
  assert.ok(partial.length > 0 && partial.length < feedback.length && feedback.startsWith(partial));
  assert.equal(
    partial,
    Array.from(partial)
      .filter(c => c === '🌱')
      .join(''),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= 512 * 1024);
});

for (const rebind of [false, true])
  test('combined failure handoff respects the original approval (rebind=' + rebind + ')', async t => {
    const f = await fixture(t, {beta: true}),
      {goal, task} = await f.candidate();
    await acceptPrivateReview(f, goal);
    const checks = f.integration.integrationChecks.bind(f.integration);
    t.mock.method(f.integration, 'integrationChecks', (workspace, task, key) => {
      const runner = checks(workspace, task, key);
      if (key.startsWith('candidate-accept:')) return runner;
      return {
        ...runner,
        run: async specs =>
          specs.map(({id}) => ({id, passed: false, code: 1, stdout: 'fixture check', stderr: ''})),
      };
    });
    await assert.rejects(
      f.integration.accept({taskId: task.id, feedback: 'Import checked work'}, 'import'),
      /Integrated checks failed/,
    );
    await f.integration.repair({taskId: task.id, reason: 'Correct the combined failure'}, 'repair');
    if (rebind) {
      const goals = new Goals(f.c),
        revision = goals.prepareRevision(
          {goalId: goal.id, expectedHash: goal.hash, manifest: f.raw},
          'prepare-v2',
        );
      goals.activateRevision({revisionId: revision.id, hash: revision.hash}, 'approve-v2');
      goals.rebind({taskId: task.id}, 'rebind');
    }
    const restart = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'retry');
    if (rebind) {
      assert.equal(restart.correctionContext, undefined);
      return;
    }
    assert.equal(restart.correctionContext.previousCommit, task.native.commit);
    assert.deepEqual(restart.correctionContext.integrationFailure.checks, [
      {id: 'unit', code: 1, output: 'fixture check'},
    ]);
    assert.deepEqual(restart.correctionContext.changedFiles, ['file.txt']);
  });

test('compact correction binds the failed attempt and bounds large approved text', async t => {
  const f = await fixture(t, {beta: true});
  const {started, file, finish} = await activeCandidate(
    f,
    2,
    Array.from({length: 50}, (_, i) => i + '界'.repeat(6000)),
  );
  await writeFile(file, 'candidate');
  f.setChecks(false);
  await assert.rejects(finish('failed'), /Native checks failed/);
  const {journal} = await f.integration.candidate(started);
  await journal.append('native.adopted', {
    taskId: started.id,
    round: 1,
    snapshot: journal.last('workspace.created').snapshot,
  });
  const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
  const op = await d.invoke('native_start', {
    taskId: started.id,
    layout: 'candidate_v1',
    idempotencyKey: 'reopen',
  });
  await d.whenIdle();
  const compact = await d.invoke('operation_get', {operationId: op.id, view: 'handoff'});
  assert.equal(compact.status, 'completed');
  assert.equal(compact.correctionContext.checkAttempt, 1);
  assert.deepEqual(compact.correctionContext.changedFiles, ['file.txt']);
  assert.deepEqual(compact.correctionContext.truncatedFields, ['acceptance']);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 24 * 1024);
  assert.equal(compact.worktree, started.native.worktree);
  assert.ok(!('result' in compact));
});

test('a compact historical native start stops offering the checkout after finish', async t => {
  const f = await fixture(t, {beta: true}),
    {started, file, finish} = await activeCandidate(f);
  const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
  const op = await d.invoke('native_start', {
    taskId: started.id,
    layout: 'candidate_v1',
    idempotencyKey: 'active-start',
  });
  await d.whenIdle();
  const get = () => d.invoke('operation_get', {operationId: op.id, view: 'handoff'});
  assert.equal((await get()).worktree, started.native.worktree);
  await writeFile(file, 'checked');
  await finish('finish');
  const stale = await get();
  assert.equal(stale.status, 'completed');
  assert.ok(stale.handoffUnavailable);
  assert.ok(!('worktree' in stale));
  assert.equal(
    (await d.invoke('operation_get', {operationId: op.id})).result.native.worktree,
    started.native.worktree,
  );
  const {binding} = (await f.c.reviewService.inbox({goalId: started.goalId})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'ticket');
  await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'revise', feedback: 'Revise the file', findings: []},
    },
    'review',
  );
  const live = await f.integration.startNative({taskId: started.id, layout: 'candidate_v1'}, 'new-round');
  assert.equal(live.native.round, 2);
  assert.ok((await get()).handoffUnavailable);
});

test('a matching manifest hash on a new approval cannot carry the old review', async t => {
  const f = await fixture(t, {beta: true, selectedHost: 'codex'}),
    {goal, task} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'r');
  await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'revise', feedback: 'Earlier approval only', findings: []},
    },
    'v',
  );
  const goals = new Goals(f.c);
  const revision = goals.prepareRevision(
    {goalId: goal.id, expectedHash: goal.hash, manifest: f.raw},
    'prepare-v2',
  );
  assert.equal(revision.hash, goal.hash);
  goals.activateRevision({revisionId: revision.id, hash: revision.hash}, 'activate-v2');
  goals.rebind({taskId: task.id}, 'rebind');
  const start = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'on-v2');
  assert.equal(start.goalVersion, 2);
  assert.equal(start.correctionContext, undefined);
  const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
  const old = {
    ...start,
    correctionContext: {goalVersion: 2, review: {feedback: 'stale version-one feedback'}},
  };
  f.c.store.put('operation', {id: 'start-on-255', name: 'native_start', status: 'completed', result: old});
  const compact = await d.invoke('operation_get', {operationId: 'start-on-255', view: 'handoff'});
  assert.equal(compact.worktree, start.native.worktree);
  assert.equal(compact.correctionContext, undefined);
  assert.deepEqual((await d.invoke('operation_get', {operationId: 'start-on-255'})).result, old);
  await writeFile(path.join(start.native.worktree, 'file.txt'), 'new approval\n');
  await f.integration.finishNative({taskId: task.id, summary: 'Fresh approval'}, 'finish-v2');
  const fresh = (await f.c.reviewService.inbox({goalId: goal.id})).items[0].binding;
  assert.equal((await f.c.reviewService.reserve(fresh, 'review-v2')).evidence.previousReview, undefined);
});

for (const fileMode of [true, false])
  test('failed check records a mode-only change with core.filemode=' + fileMode, async t => {
    const f = await fixture(t, {beta: true}),
      {started, file, finish} = await activeCandidate(f);
    await git(started.native.worktree, 'config', 'core.filemode', String(fileMode));
    await chmod(file, 0o755);
    f.setChecks(false);
    await assert.rejects(finish('mode-failed'), /Native checks failed/);
    const retry = await f.integration.startNative({taskId: started.id, layout: 'candidate_v1'}, 'mode-retry');
    assert.deepEqual(retry.correctionContext.changedFiles, ['file.txt']);
  });

test('native mode comparison stays bounded on a large committed tree', async t => {
  const f = await fixture(t),
    cwd = f.project.repo;
  const blob = await git(cwd, 'rev-parse', f.project.baseCommit + ':file.txt');
  const files = Array.from({length: 140000}, (_, i) => 'file-' + String(i).padStart(6, '0') + '.mjs');
  // No large checkout is needed. An unfiltered ls-tree of this real Git tree exceeds 8 MiB.
  const entries = files.map(file => '100644 blob ' + blob + '\t' + file + '\n').join('');
  assert.ok(Buffer.byteLength(entries) > 8 * 1024 * 1024);
  const base = execFileSync('git', ['mktree', '--missing'], {cwd, input: entries, encoding: 'utf8'}).trim();
  const modes = new Map(files.slice(-1100).map(file => [file, '100644']));
  const changed = files.at(-1);
  modes.set(changed, '100755');
  assert.deepEqual(await checkedChangePaths({root: cwd}, base, [], modes, [changed]), [changed]);
});

test('mode scope rejection can be corrected before the first check reservation', async t => {
  const f = await fixture(t, {beta: true}),
    {started, file, finish} = await activeCandidate(f);
  await git(started.native.worktree, 'config', 'core.filemode', 'false');
  const protectedFile = path.join(started.native.worktree, 'check.mjs');
  await writeFile(file, 'accepted candidate');
  await chmod(protectedFile, 0o755);
  f.setChecks(false);
  await assert.rejects(finish('out-of-scope'), /outside approved scope/);
  const before = (await f.integration.candidate(started)).journal;
  assert.ok(!before.events.some(e => e.data.key === 'native-1/review-input' || e.type === 'native.checks'));
  await chmod(protectedFile, 0o644);
  f.setChecks(true);
  const finished = await finish('restored');
  assert.equal(finished.status, 'awaiting_review');
  assert.equal(finished.native.checkAttempts, 1);
  assert.equal(finished.deadline, started.deadline);
});

test('unversioned isolated candidate reports failed mode-only changes', async t => {
  const f = await fixture(t),
    g = f.c.prepareLegacyGoal(f.raw, 'legacy');
  assert.ok(!g.manifest.reviewPolicy);
  f.c.activateGoal({goalId: g.id, hash: g.hash}, 'activate');
  const task = f.c.submitTask(
    {
      goalId: g.id,
      submissionId: 'legacy',
      kind: 'coding',
      actor: 'codex',
      objective: 'Mode edit',
      acceptance: ['Checked'],
    },
    't',
  );
  const started = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 's');
  await git(started.native.worktree, 'config', 'core.filemode', 'false');
  await chmod(path.join(started.native.worktree, 'file.txt'), 0o755);
  f.setChecks(false);
  await assert.rejects(
    f.integration.finishNative({taskId: task.id, summary: 'check'}, 'f'),
    /Native checks failed/,
  );
  const next = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'next');
  assert.deepEqual(next.correctionContext.changedFiles, ['file.txt']);
});

test('legacy compact handoff follows the live integration owner and preserves its original receipt', async t => {
  const f = await fixture(t),
    g = f.c.prepareLegacyGoal(f.raw, 'legacy');
  f.c.activateGoal({goalId: g.id, hash: g.hash}, 'activate');
  const task = f.c.submitTask(
    {
      goalId: g.id,
      submissionId: 'legacy',
      kind: 'coding',
      actor: 'codex',
      objective: 'Edit file',
      acceptance: ['Checked'],
    },
    't',
  );
  const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {}});
  const op = await d.invoke('native_start', {taskId: task.id, idempotencyKey: 'legacy-start'});
  await d.whenIdle();
  const get = () => d.invoke('operation_get', {operationId: op.id, view: 'handoff'});
  const full = await d.invoke('operation_get', {operationId: op.id}),
    active = await get();
  assert.equal(full.status, 'completed', full.error);
  assert.equal(active.worktree, full.result.native.worktree);
  f.c.control({taskId: task.id, action: 'pause'}, 'pause');
  assert.ok((await get()).handoffUnavailable);
  assert.ok(!('worktree' in (await get())));
  f.c.control({taskId: task.id, action: 'resume'}, 'resume');
  assert.equal((await get()).worktree, active.worktree);
  await writeFile(path.join(active.worktree, 'file.txt'), 'checked');
  await f.integration.finishNative({taskId: task.id, summary: 'Delivered'}, 'finish');
  const historical = await get();
  assert.ok(historical.handoffUnavailable);
  assert.ok(!('worktree' in historical));
  assert.deepEqual((await d.invoke('operation_get', {operationId: op.id})).result, full.result);
});

async function acceptPrivateReview(f, goal) {
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'reserve');
  await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'accept', feedback: 'Fixture host checked the supplied evidence', findings: []},
    },
    'submit',
  );
}

async function activeCandidate(f, attempts = 2, acceptance = ['checked']) {
  const goal = f.c.prepareGoal(f.raw, 'prepare');
  f.c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
  const task = f.c.submitTask(
    {
      goalId: goal.id,
      submissionId: 'task',
      kind: 'coding',
      actor: 'codex',
      objective: 'Change file',
      acceptance,
      limits: {attempts},
    },
    'task',
  );
  const started = await f.integration.startNative({taskId: task.id, layout: 'candidate_v1'}, 'start');
  return {
    goal,
    started,
    file: path.join(started.native.worktree, 'file.txt'),
    finish: key => f.integration.finishNative({taskId: task.id, summary: 'Changed fixture'}, key),
  };
}

test('a mixed protected failure carries passing checks through reconnect and reruns every check', async t => {
  const f = await fixture(t, {beta: true});
  f.project.checks.push({...f.project.checks[0], id: 'unicode'});
  const runs = [];
  let fixed = false,
    interrupt = false;
  t.mock.method(f.integration, 'checksFactory', () => ({
    verify: async () => ({fixture: true}),
    run: async specs => {
      if (interrupt) throw Error('Interrupted before receipt');
      runs.push(specs.map(check => check.id));
      return specs.map(({id}) => {
        const passed = fixed || id === 'unicode';
        return {id, passed, code: passed ? 0 : 1, stdout: passed ? 'ok' : 'receipt mismatch', stderr: ''};
      });
    },
  }));
  const {started, file, finish} = await activeCandidate(f);
  await writeFile(file, 'candidate');
  await assert.rejects(finish('failed'), /Native checks failed/);
  const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
  const op = await d.invoke('native_start', {
    taskId: started.id,
    layout: 'candidate_v1',
    idempotencyKey: 'reopen',
  });
  await d.whenIdle();
  const full = await d.invoke('operation_get', {operationId: op.id});
  const compact = await d.invoke('operation_get', {operationId: op.id, view: 'handoff'});
  for (const context of [full.result.correctionContext, compact.correctionContext]) {
    assert.deepEqual(context.previouslyPassedChecks, ['unicode']);
    assert.deepEqual(context.failedChecks, [{id: 'unit', code: 1, output: 'receipt mismatch'}]);
    assert.deepEqual(context.checksToRerun, ['unit', 'unicode']);
  }
  interrupt = true;
  await writeFile(file, 'corrected');
  await assert.rejects(finish('interrupted'), /Interrupted before receipt/);
  const reopened = await d.invoke('operation_get', {operationId: op.id, view: 'handoff'});
  assert.equal(reopened.correctionContext.previouslyPassedChecks, undefined);
  interrupt = false;
  fixed = true;
  await finish('corrected');
  assert.deepEqual(runs, [
    ['unit', 'unicode'],
    ['unit', 'unicode'],
  ]);
});

for (const historical of [false, true])
  test(`an interrupted same-attempt retry supersedes passing checks (historical=${historical})`, async t => {
    const f = await fixture(t, {beta: true});
    f.project.checks.push({...f.project.checks[0], id: 'unicode'});
    let interrupt = false;
    t.mock.method(f.integration, 'checksFactory', () => ({
      verify: async () => ({fixture: true}),
      run: async () => {
        if (interrupt) throw Error('Interrupted before receipt');
        return [
          {id: 'unit', passed: false, stopped: true, code: null, stderr: 'timed out', stdout: ''},
          {id: 'unicode', passed: true, code: 0, stdout: 'ok', stderr: ''},
        ];
      },
    }));
    if (historical) {
      const append = Journal.prototype.append;
      t.mock.method(Journal.prototype, 'append', function (type, data) {
        return append.call(
          this,
          type,
          type === 'native.checks' ? {round: data.round, checks: data.checks, sandbox: data.sandbox} : data,
        );
      });
    }
    const {started, file, finish} = await activeCandidate(f);
    await writeFile(file, 'candidate');
    await assert.rejects(finish('stopped'), /Native checks failed/);
    const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
    const op = await d.invoke('native_start', {
      taskId: started.id,
      layout: 'candidate_v1',
      idempotencyKey: 'first-handoff',
    });
    await d.whenIdle();
    const compact = async () =>
      (await d.invoke('operation_get', {operationId: op.id, view: 'handoff'})).correctionContext;
    assert.deepEqual((await compact()).previouslyPassedChecks, ['unicode']);
    async function recordRejectedLegacyAdoption() {
      const {journal, workspace} = await f.integration.candidate(started);
      await writeFile(file, 'different bytes');
      await journal.append('native.adopted', {
        taskId: started.id,
        round: 1,
        snapshot: await workspace.snapshot(),
      });
      await writeFile(file, 'candidate');
    }
    if (historical) {
      await recordRejectedLegacyAdoption();
      assert.deepEqual((await compact()).previouslyPassedChecks, ['unicode']);
    }
    interrupt = true;
    await assert.rejects(finish('interrupted'), /Interrupted before receipt/);
    if (historical) await recordRejectedLegacyAdoption();
    const retry = await f.integration.startNative({taskId: started.id, layout: 'candidate_v1'}, 'reconnect');
    for (const context of [retry.correctionContext, await compact()]) {
      assert.equal(context.previouslyPassedChecks, undefined);
      assert.equal(context.checkAttempt, 1);
      assert.deepEqual(
        context.failedChecks.map(check => check.id),
        ['unit'],
      );
      assert.deepEqual(context.checksToRerun, ['unit', 'unicode']);
    }
    interrupt = false;
    await assert.rejects(finish('stopped-again'), /Native checks failed/);
    assert.deepEqual((await compact()).previouslyPassedChecks, ['unicode']);
    await writeFile(file, 'new candidate');
    await assert.rejects(finish('changed'), /Candidate changed since the protected-check reservation/);
  });

for (const historical of [false, true])
  test(`corrected native finish uses fresh bound checks in the original round (historical=${historical})`, async t => {
    const f = await fixture(t, {beta: true});
    const {goal, started, file, finish} = await activeCandidate(f);
    await writeFile(file, 'first candidate');
    f.setChecks(false);
    if (historical) {
      const append = Journal.prototype.append;
      t.mock.method(Journal.prototype, 'append', function (type, data) {
        if (type === 'native.checks') data = {round: data.round, checks: data.checks, sandbox: data.sandbox};
        return append.call(this, type, data);
      });
    }
    await assert.rejects(finish('bad'), /Native checks failed.*Correct the files in this candidate/);
    if (historical) t.mock.restoreAll();
    const resumed = await f.integration.startNative(
      {taskId: started.id, layout: 'candidate_v1'},
      'inspect-failure',
    );
    assert.deepEqual(resumed.correctionContext.failedChecks, [
      {id: 'unit', code: 1, output: 'fixture check'},
    ]);
    assert.equal(resumed.correctionContext.worktree, started.native.worktree);
    assert.deepEqual(resumed.correctionContext.checksToRerun, ['unit']);
    await assert.rejects(finish('duplicate'), /correct it before retrying/);
    if (historical) {
      await writeFile(file, 'corrected candidate');
      const {journal, workspace} = await f.integration.candidate(started);
      // .228 records the correction before rejecting its mismatch with the old pin.
      await journal.append('native.adopted', {
        taskId: started.id,
        round: 1,
        snapshot: await workspace.snapshot(),
      });
    } else await chmod(file, 0o755);
    f.setChecks(true);
    const finished = await finish('corrected');
    assert.equal(finished.native.round, started.native.round);
    assert.equal(finished.deadline, started.deadline);
    assert.deepEqual(finished.spent, started.spent);
    const {journal} = await f.integration.candidate(finished);
    const receipts = journal.events.filter(e => e.type === 'native.checks');
    assert.deepEqual(
      receipts.map(e => e.data.checks[0].passed),
      [false, true],
    );
    assert.equal(journal.last('native.check_correction').failedReceiptSequence, receipts[0].sequence);
    assert.equal(
      receipts[1].data.binding.executableModesHash,
      finished.result.reviewCheckBinding.executableModesHash,
    );
    await acceptPrivateReview(f, goal);
    const input = {taskId: started.id, feedback: 'Import corrected candidate'};
    const accepted = await f.integration.accept(input, 'integrate');
    assert.equal(
      (await f.integration.accept(input, 'replay')).integration.commit,
      accepted.integration.commit,
    );
    assert.equal(accepted.reviews, 1);
    const branch = await git(accepted.integration.worktree, 'branch', '--show-current');
    const delivery = {branch, commit: accepted.integration.commit};
    assert.equal(
      await git(accepted.integration.worktree, 'rev-parse', 'refs/heads/' + branch),
      delivery.commit,
    );
    assert.equal(accepted.integration.branch, branch);
    assert.deepEqual(actionContext(f.c, {goalId: goal.id, taskId: accepted.id}).delivery, delivery);
    const old = structuredClone(accepted);
    delete old.integration.branch;
    const operation = {
      id: 'pre-upgrade-integration',
      status: 'completed',
      name: 'task_integrate',
      result: old,
    };
    f.c.store.put('operation', operation);
    const dispatcher = new Dispatcher({c: f.c, worker: {}, config: {beta: true}});
    const replay = await dispatcher.invoke('operation_get', {operationId: operation.id});
    assert.deepEqual(replay.delivery, delivery);
    assert.deepEqual(replay.result, old);
    assert.deepEqual(
      (await dispatcher.invoke('operation_get', {operationId: operation.id, view: 'handoff'})).delivery,
      delivery,
    );
    assert.equal(
      await readFile(path.join(accepted.integration.worktree, 'file.txt'), 'utf8'),
      historical ? 'corrected candidate' : 'first candidate',
    );
  });

test('native check corrections stop at the approved attempt limit', async t => {
  const f = await fixture(t, {beta: true});
  const {started, file, finish} = await activeCandidate(f);
  f.setChecks(false);
  for (const key of ['one', 'two']) {
    await writeFile(file, key);
    await assert.rejects(finish(key), /Native checks failed/);
  }
  await writeFile(file, 'three');
  await assert.rejects(finish('three'), /attempt limit/);
  const {journal} = await f.integration.candidate(started);
  assert.equal(journal.events.filter(e => e.type === 'native.checks').length, 2);
  assert.equal(f.c.getTask(started.id).native.writerActive, true);
});

test('bound review cannot reopen an exhausted corrected candidate', async t => {
  const f = await fixture(t, {beta: true});
  const {goal, started, file, finish} = await activeCandidate(f);
  f.setChecks(false);
  await assert.rejects(finish('bad'), /Native checks failed/);
  await writeFile(file, 'correction');
  f.setChecks(true);
  assert.equal((await finish('corrected')).native.checkAttempts, 2);
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await f.c.reviewService.reserve(binding, 'reserve');
  const revised = await f.c.reviewService.submit(
    {
      ...binding,
      ticketId: ticket.ticketId,
      verdict: {decision: 'revise', feedback: 'More work needed', findings: []},
    },
    'revise',
  );
  assert.equal(revised.status, 'blocked');
  await assert.rejects(
    f.integration.startNative({taskId: started.id, layout: 'candidate_v1'}, 'restart'),
    /budget exhausted/,
  );
});

test('changed bytes during a corrected check cannot authorize another retry', async t => {
  const f = await fixture(t, {beta: true});
  const {started, file, finish} = await activeCandidate(f, 3);
  f.setChecks(false);
  await assert.rejects(finish('bad'), /Native checks failed/);
  await writeFile(file, 'correction');
  const original = f.integration.checks.bind(f.integration);
  t.mock.method(f.integration, 'checks', (...args) => {
    const runner = original(...args);
    return {
      ...runner,
      run: async (...params) => {
        const results = await runner.run(...params);
        await writeFile(file, 'concurrent edit');
        return results;
      },
    };
  });
  await assert.rejects(finish('racing'), /Workspace changed/);
  await assert.rejects(finish('changed'), /changed since the protected-check reservation/);
  const {journal} = await f.integration.candidate(started);
  assert.equal(journal.events.filter(e => e.type === 'native.checks').length, 1);
});

test('an interrupted native finish cannot authorize a changed candidate', async t => {
  const f = await fixture(t, {beta: true});
  const {started, file, finish} = await activeCandidate(f);
  const original = f.integration.checks.bind(f.integration);
  t.mock.method(f.integration, 'checks', (...args) => ({
    ...original(...args),
    run: async () => {
      throw Error('interrupted');
    },
  }));
  await assert.rejects(finish('interrupted'), /interrupted/);
  await writeFile(file, 'changed');
  await assert.rejects(finish('changed'), /changed since the protected-check reservation/);
  const {journal} = await f.integration.candidate(started);
  assert.equal(journal.last('native.check_correction'), undefined);
});

test('private bound review compares the target checkpoint with the checked snapshot', async t => {
  const f = await fixture(t, {beta: true}),
    {goal, task} = await f.candidate();
  assert.equal(goal.manifest.project.behavioralChecks, undefined);
  await acceptPrivateReview(f, goal);
  const original = Workspace.prototype.checkpoint;
  t.mock.method(Workspace.prototype, 'checkpoint', async function (stage) {
    const checked = await original.call(this, stage);
    return stage.id.startsWith('task-') ? {...checked, commit: f.project.baseCommit} : checked;
  });
  await assert.rejects(
    f.integration.accept({taskId: task.id, feedback: 'Import'}, 'integrate'),
    /Commit bytes differ from the checked snapshot/,
  );
  assert.equal(f.c.getTask(task.id).status, 'ready_to_integrate');
  assert.equal(f.c.getGoal(goal.id).integration.journalId, undefined);
});

test('bound import reads exact checkpoint bytes and executable mode', async t => {
  const f = await fixture(t, {beta: true}),
    content = '\ufeffexact café\n\n  \n',
    {goal, task} = await f.candidate({content, executable: true});
  await acceptPrivateReview(f, goal);
  t.mock.method(f.integration, 'changes', async () => {
    throw Error('Accepted import requested editable worktree content');
  });
  const accepted = await f.integration.accept({taskId: task.id, feedback: 'Import'}, 'integrate');
  assert.equal(accepted.status, 'accepted');
  assert.equal(await readFile(path.join(accepted.integration.worktree, 'file.txt'), 'utf8'), content);
  assert.equal(
    (
      await git(accepted.integration.worktree, 'ls-tree', accepted.integration.commit, '--', 'file.txt')
    ).split(' ')[0],
    '100755',
  );
});

test('review reservation rejects source text that differs from its captured snapshot', async t => {
  const f = await fixture(t, {beta: true}),
    {goal, task} = await f.candidate();
  const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
  const original = Workspace.prototype.readFiles,
    file = path.join(task.native.worktree, 'file.txt');
  t.mock.method(Workspace.prototype, 'readFiles', async function (files) {
    const saved = await readFile(file);
    await writeFile(file, 'second fixture revision\n');
    try {
      return await original.call(this, files);
    } finally {
      await writeFile(file, saved);
    }
  });
  await assert.rejects(
    f.c.reviewService.reserve(binding, 'reserve'),
    /Review file content differs from the checked snapshot/,
  );
  assert.equal(f.c.getTask(task.id).reviews, 0);
});

for (const decision of ['accept', 'revise'])
  test(
    'compact saved ' + decision + ' receipt replays the same review without repeating task evidence',
    async t => {
      const f = await fixture(t, {beta: true}),
        {goal, task} = await f.candidate();
      const d = new Dispatcher({c: f.c, worker: {integration: f.integration}, config: {beta: true}});
      const {binding} = (await f.c.reviewService.inbox({goalId: goal.id})).items[0];
      const ticket = await f.c.reviewService.reserve(binding, 'reserve-receipt');
      const input = {
        ...binding,
        ticketId: ticket.ticketId,
        verdict: {decision, feedback: 'Checked the fixture.', findings: []},
        idempotencyKey: 'saved-verdict',
      };
      const receipt = await d.invoke('review_submit', {...input, view: 'receipt'});
      const full = await d.invoke('review_submit', input);
      assert.deepEqual(receipt, {
        id: task.id,
        goalId: goal.id,
        ticketId: ticket.ticketId,
        decision,
        statusAtSubmission: full.status,
      });
      assert.ok(full.result);
      assert.ok(JSON.stringify(receipt).length < JSON.stringify(full).length);
      assert.equal(f.c.getTask(task.id).reviews, 1);
      if (decision === 'accept')
        await f.integration.accept({taskId: task.id, feedback: 'Import'}, 'integrate');
      assert.deepEqual(
        await d.invoke('review_submit', {...input, view: 'receipt', idempotencyKey: 'retry-verdict'}),
        receipt,
      );
      await assert.rejects(
        () =>
          d.invoke('review_submit', {
            ...input,
            view: 'receipt',
            verdict: {...input.verdict, feedback: 'Different.'},
          }),
        /conflict/i,
      );
    },
  );

for (const beta of [false, true])
  test(`host review exact candidate, replay and integration (${beta ? 'beta' : 'core'})`, async t => {
    const f = await fixture(t, {beta}),
      {c} = f,
      {goal, task} = await f.candidate();
    const inbox = await c.reviewService.inbox({goalId: goal.id, limit: 1});
    assert.equal(inbox.items.length, 1);
    const {binding} = inbox.items[0],
      ticket = await c.reviewService.reserve({taskId: task.id, ...binding}, 'reserve');
    assert.deepEqual(inbox.items[0].disclosure, {
      recipient: {source: 'host', hostId: 'cursor', mayUseCloudService: true},
      files: ['check.mjs', 'file.txt'],
      checks: [{id: 'unit', stdoutCharacters: 13, stderrCharacters: 0}],
      includesTaskSummary: false,
    });
    assert.deepEqual(ticket.disclosure, inbox.items[0].disclosure);
    assert.deepEqual(
      ticket.evidence.files.map(file => file.path),
      ticket.disclosure.files,
    );
    assert.match(ticket.evidence.files[0].content, /UNCHANGED_REVIEW_CANARY/);
    assert.equal(ticket.evidence.files[1].content, 'candidate\n');
    assert.equal(ticket.evidence.checks[0].stdout, 'fixture check');
    assert.ok(!JSON.stringify(inbox).includes('UNCHANGED_REVIEW_CANARY'));

    assert.ok(!JSON.stringify(ticket).includes('SECRET_CANARY_DO_NOT_EXPOSE'));
    assert.ok(!JSON.stringify(ticket).includes('EXCLUDED_CANARY_DO_NOT_EXPOSE'));
    assert.equal(ticket.reviewer.model, null);
    assert.equal(ticket.reviewer.provenance, 'unknown');
    const input = {
      ticketId: ticket.ticketId,
      ...binding,
      verdict: {decision: 'accept', feedback: 'Checked fixture meets goal', findings: []},
    };
    const accepted = await c.reviewService.submit(input, 'submit');
    assert.equal(accepted.status, 'ready_to_integrate');
    assert.deepEqual(await c.reviewService.reserve(binding, 'reserve'), ticket);
    await assert.rejects(c.reviewService.reserve(binding, 'reserve-after-acceptance'), /awaiting.*review/i);
    assert.equal(c.reviewService.budget(goal).spent, 1);
    assert.deepEqual(await c.reviewService.submit(input, 'submit-again'), accepted);
    await assert.rejects(
      () => c.reviewService.submit({...input, verdict: {...input.verdict, feedback: 'Conflict'}}, 'conflict'),
      /conflict/i,
    );
    const integrated = await f.integration.accept({taskId: task.id, feedback: 'Import'}, 'integrate');
    assert.equal(integrated.status, 'accepted');
    assert.equal(
      (await f.integration.accept({taskId: task.id, feedback: 'Import'}, 'integrate-again')).integration
        .commit,
      integrated.integration.commit,
    );
    assert.equal(c.getTask(task.id).reviews, 1);
  });

test('a historical outstanding ticket cannot replace the saved acceptance of a coding candidate', async t => {
  const f = await fixture(t, {beta: true}),
    {c} = f,
    {goal, task} = await f.candidate();
  const {binding} = (await c.reviewService.inbox({goalId: goal.id})).items[0];
  const ticket = await c.reviewService.reserve(binding, 'reserve');
  const reservation = c.store.get('review_ticket', ticket.ticketId);
  const verdict = {
    decision: 'accept',
    feedback: 'The checked candidate meets the fixture goal',
    findings: [],
  };
  await c.reviewService.submit({...binding, ticketId: ticket.ticketId, verdict}, 'submit');
  // Earlier builds could leave a second reservation after saving acceptance.
  const extra = {...reservation, id: 'historical-review', requestId: 'historical-request'};
  const ready = c.getTask(task.id);
  ready.reviews++;
  c.store.put('review_ticket', extra);
  c.store.put('task', ready);
  await assert.rejects(
    c.reviewService.submit({...binding, ticketId: extra.id, verdict}, 'late-submit'),
    /awaiting.*review/i,
  );
  assert.deepEqual(c.getTask(task.id).reviewAcceptance, ready.reviewAcceptance);
  assert.deepEqual(c.store.get('review_ticket', extra.id), extra);
  assert.equal(c.reviewService.budget(goal).spent, 2);
});

test('legacy acceptance tools and integration cannot bypass new common review', async t => {
  const f = await fixture(t),
    {task} = await f.candidate();
  assert.throws(
    () => f.c.review({taskId: task.id, decision: 'accept', feedback: 'bypass'}, 'bypass'),
    /bound|review_submit/i,
  );
  assert.throws(() => f.c.reserveReviewer({taskId: task.id}, 'old'), /bound|review_reserve/i);
  await assert.rejects(
    () => f.integration.accept({taskId: task.id, feedback: 'bypass'}, 'bypass-import'),
    /review/i,
  );
});

for (const mutation of ['candidate', 'checks', 'rubric', 'goal', 'policy', 'executable'])
  test(`stale ${mutation} blocks reserved verdict`, async t => {
    const f = await fixture(t),
      {c} = f,
      {goal, task} = await f.candidate();
    const {binding} = (await c.reviewService.inbox({goalId: goal.id})).items[0];
    const ticket = await c.reviewService.reserve({...binding, taskId: task.id}, 'reserve');
    if (mutation === 'candidate')
      await writeFile(path.join(task.native.worktree, 'file.txt'), 'changed after check\n');
    if (mutation === 'executable') {
      const {chmod} = await import('node:fs/promises');
      await chmod(path.join(task.native.worktree, 'file.txt'), 0o755);
    }
    if (mutation === 'checks') {
      const x = c.getTask(task.id);
      x.result.checks[0].passed = false;
      c.store.put('task', x);
    }
    if (mutation === 'rubric') {
      const g = c.store.get('goal', goal.id);
      g.manifest.acceptance = ['different'];
      c.store.put('goal', g);
    }
    if (mutation === 'goal') {
      const g = c.store.get('goal', goal.id);
      g.version++;
      c.store.put('goal', g);
    }
    if (mutation === 'policy') {
      const g = c.store.get('goal', goal.id);
      g.manifest.reviewPolicy.hostId = 'codex';
      c.store.put('goal', g);
    }
    await assert.rejects(
      () =>
        c.reviewService.submit(
          {
            ...binding,
            ticketId: ticket.ticketId,
            verdict: {decision: 'accept', feedback: 'stale', findings: []},
          },
          'submit',
        ),
      /changed|stale|checks|binding|hash|snapshot|candidate|rebind/i,
    );
    assert.equal(c.getTask(task.id).reviewed, false);
  });

test('failed checks deny reservation and findings are data with strict scope and bounds', async t => {
  const f = await fixture(t),
    {c} = f,
    {task} = await f.candidate(),
    entry = (await c.reviewService.inbox({})).items[0];
  const current = c.getTask(task.id);
  current.result.checks[0].passed = false;
  c.store.put('task', current);
  await assert.rejects(
    () => c.reviewService.reserve({...entry.binding, taskId: task.id}, 'reserve'),
    /checks/i,
  );
  assert.throws(
    () => normalizeVerdict({decision: 'accept', feedback: 'x'.repeat(16385), findings: []}),
    /feedback/i,
  );
  assert.throws(
    () =>
      normalizeVerdict({
        decision: 'accept',
        feedback: 'x',
        findings: Array(51).fill({path: 'file.txt', message: 'x'}),
      }),
    /findings/i,
  );
  assert.throws(
    () =>
      normalizeVerdict({
        decision: 'accept',
        feedback: 'x',
        findings: [{path: '../secret', line: 0, message: 'x'}],
      }),
    /path|line/i,
  );
});

test('portable mode matrix preserves historical bytes and requires trusted host context', async t => {
  const f = await fixture(t),
    legacy = {
      submissionId: 'legacy',
      objective: 'old',
      acceptance: ['old'],
      mode: 'overnight_review',
      modeVersion: 1,
    };
  const old = normalizeGoal(legacy);
  assert.equal(Object.hasOwn(old, 'reviewPolicy'), false);
  assert.equal(digest(old), digest(normalizeGoal(legacy)));
  for (const [mode, source, allowed, planner] of [
    ['collaborative', 'host', true, 'codex'],
    ['collaborative', 'api', true, 'codex'],
    ['deepseek_only', 'host', false, 'deepseek'],
    ['deepseek_only', 'api', false, 'deepseek'],
    ['codex_only', 'host', true, 'codex'],
    ['codex_only', 'api', false, 'codex'],
    ['overnight_review', 'host', true, 'deepseek'],
  ]) {
    const raw = {
      submissionId: mode + source,
      objective: 'matrix',
      acceptance: ['x'],
      mode,
      modeVersion: 1,
      reviewPolicy: {version: 1, source, hostId: 'cursor', fallback: 'wait'},
    };
    if (source === 'api') {
      delete raw.reviewPolicy.hostId;
      raw.reviewPolicy.reviewer = {};
    }
    if (source === 'api' && allowed) continue; // Complete configured API identities exercised in accounting tests.
    if (allowed) {
      const g = normalizeGoal(raw);
      assert.equal(g.mode.planner, planner);
      assert.equal(g.reviewPolicy.source, source);
    } else assert.throws(() => normalizeGoal(raw));
  }
  const noHost = new Coordinator({root: path.join(f.project.repo, 'other-state'), beta: true});
  t.after(() => noHost.close());
  assert.throws(() => noHost.prepareGoal({...f.raw, submissionId: 'no-host'}, 'no-host'), /host/i);
  const d = new Dispatcher({c: f.c});
  const goal = await d.invoke('goal_prepare', {
    manifest: {...f.raw, submissionId: 'mcp'},
    idempotencyKey: 'mcp',
  });
  assert.equal(goal.manifest.reviewPolicy.hostId, 'cursor');
  assert.equal(goal.manifest.reviewPolicy.fallback, 'wait');
});

test('fresh portable MCP preparation requires context while exact historical replay preserves bytes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pb12-historic-'));
  const c = new Coordinator({root});
  t.after(async () => {
    c.close();
    await rm(root, {recursive: true, force: true});
  });
  const raw = {
    submissionId: 'historic',
    objective: 'Historical goal',
    acceptance: ['kept'],
    mode: 'overnight_review',
    modeVersion: 1,
    environment: 'fixture',
  };
  const saved = c.prepareLegacyGoal(raw, 'old-key');
  assert.equal(saved.hash, '718db6f46badc6aee9409e7844f327b4cf796e68bff0babfc3dfb15de3a42a6a');
  const d = new Dispatcher({c});
  assert.deepEqual(await d.invoke('goal_prepare', {manifest: raw, idempotencyKey: 'old-key'}), saved);
  await assert.rejects(
    () => d.invoke('goal_prepare', {manifest: {...raw, submissionId: 'fresh'}, idempotencyKey: 'fresh'}),
    /host/i,
  );
  await assert.rejects(
    () =>
      d.invoke('goal_prepare', {
        manifest: {
          ...raw,
          submissionId: 'raw-host',
          reviewPolicy: {version: 1, source: 'host', hostId: 'cursor', fallback: 'wait'},
        },
        idempotencyKey: 'raw-host',
      }),
    /trusted|host/i,
  );
  assert.equal(Object.hasOwn(saved.manifest, 'reviewPolicy'), false);
  const explicit = await d.invoke('legacy_goal_prepare', {
    manifest: {...raw, submissionId: 'explicit-legacy'},
    idempotencyKey: 'explicit-legacy',
  });
  assert.equal(Object.hasOwn(explicit.manifest, 'reviewPolicy'), false);
});

test('host-reviewed overnight waits durably for the active host and keeps worker-only authority', async () => {
  const {deriveOvernightState} = await import('../src/harness/overnight-lifecycle.mjs');
  const manifest = normalizeGoal({
    submissionId: 'night',
    objective: 'overnight',
    acceptance: ['checked'],
    mode: 'overnight_review',
    modeVersion: 1,
    reviewPolicy: {version: 1, source: 'host', hostId: 'cursor', fallback: 'wait'},
  });
  assert.deepEqual(manifest.mode.actors, ['deepseek']);
  assert.equal(manifest.mode.planner, 'deepseek');
  const state = deriveOvernightState(
    {id: 'g', manifest, status: 'active', deadline: 10000},
    [{id: 't', status: 'awaiting_review', deadline: 9000, spec: {dependsOn: []}}],
    null,
    1000,
  );
  assert.equal(state.phase, 'review');
  assert.equal(state.code, 'waiting_host_review');
  assert.match(state.reason, /host|return/i);
});

test('review and coding modules load independently in fresh ESM processes', async () => {
  const {execFileSync} = await import('node:child_process');
  for (const name of ['coding', 'native-candidates', 'review/service', 'review/evidence', 'legacy-review']) {
    assert.doesNotThrow(
      () =>
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `await import(${JSON.stringify(new URL('../src/harness/' + name + '.mjs', import.meta.url).href)})`,
          ],
          {encoding: 'utf8', stdio: 'pipe'},
        ),
      name + ' standalone import',
    );
  }
});
