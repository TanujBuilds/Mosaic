import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {digest} from '../src/harness/contracts.mjs';
import {readNativeHandoff} from '../src/harness/native-candidates.mjs';
import {Journal} from '../src/project/journal.mjs';

test('a reopened same-byte retry publishes passing siblings only from its completed check receipt', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mosaic-check-journal-'));
  t.after(() => rm(root, {recursive: true, force: true}));

  const id = randomUUID();
  const spec = {objective: 'Resume the export fix', acceptance: ['Run both checks']};
  const checks = [{id: 'basic'}, {id: 'unicode'}];
  const native = {
    layout: 'candidate_v1',
    worktree: path.join(root, 'checkout'),
    generationId: id,
    generation: 1,
    round: 1,
    writerActive: true,
    manifest: {permissions: {checks}},
  };
  const task = {
    id,
    goalId: randomUUID(),
    goalVersion: 1,
    hash: digest(spec),
    spec,
    native,
    feedback: [],
    status: 'codex_active',
    executionActor: 'codex',
  };
  const coordinator = {liveTask: () => task, store: {root, get: () => ({manifest: spec})}};
  const handoff = async () => (await readNativeHandoff(coordinator, task)).correctionContext;
  const reopen = () => new Journal(path.join(root, 'native-candidates'), id).load();

  const snapshot = {'src/export.mjs': digest('export const value = 1;')};
  const adopted = {taskId: id, snapshot, round: 1};
  const receipt = {
    round: 1,
    attempt: 1,
    goalVersion: task.goalVersion,
    taskHash: task.hash,
    generation: 1,
    binding: {snapshotHash: digest(snapshot), executableModesHash: digest({'src/export.mjs': '100644'})},
    changedFiles: ['src/export.mjs'],
  };
  const passed = {code: 0, passed: true, stopped: false};
  const timedOut = {id: 'basic', code: -1, passed: false, stopped: true, stderr: 'Basic check timed out'};
  const mismatch = {
    id: 'unicode',
    code: 1,
    passed: false,
    stopped: false,
    stderr: 'Unicode boundary mismatch',
  };
  const timeoutDiagnostic = {id: 'basic', code: -1, output: 'Basic check timed out'};
  let journal = await reopen();
  await journal.append('native.adopted', adopted);
  await journal.append('native.checks', {...receipt, checks: [timedOut, {id: 'unicode', ...passed}]});
  const before = await handoff();
  assert.deepEqual(before.previouslyPassedChecks, ['unicode']);
  assert.deepEqual(before.failedChecks, [timeoutDiagnostic]);
  assert.deepEqual(before.checksToRerun, ['basic', 'unicode']);

  // The historical writer recorded the same snapshot before rerunning either check.
  // There is no attempt number on this adoption and no receipt for the new run.
  await journal.append('native.adopted', adopted);
  const interrupted = await handoff();
  assert.deepEqual(interrupted.previouslyPassedChecks ?? [], []);
  assert.deepEqual(interrupted.failedChecks, [timeoutDiagnostic]);
  assert.deepEqual(interrupted.checksToRerun, ['basic', 'unicode']);

  journal = await reopen();
  await journal.append('native.checks', {...receipt, checks: [{id: 'basic', ...passed}, mismatch]});
  const completed = await handoff();
  assert.deepEqual(completed.previouslyPassedChecks, ['basic']);
  assert.deepEqual(completed.failedChecks, [{id: 'unicode', code: 1, output: 'Unicode boundary mismatch'}]);
  assert.deepEqual(completed.checksToRerun, ['basic', 'unicode']);
});
