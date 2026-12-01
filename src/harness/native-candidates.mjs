import {matches, protectedPath} from '../project/contracts.mjs';
import {executionHolds} from './execution-ownership.mjs';
import {executionFields, assertExecutionAvailable} from './execution.mjs';
import path from 'node:path';
import {lstat} from 'node:fs/promises';
import {Agents} from './agents.mjs';
import {Journal} from '../project/journal.mjs';
import {Workspace} from '../project/workspace.mjs';
import {git} from '../project/process.mjs';
import {summarizeChecks} from './repair-feedback.mjs';
import {digest, text} from './contracts.mjs';
import {readBehavioralFileModes, behavioralModeHash} from './behavioral-validation.mjs';
import {capacitySnapshot, writeScopeWait} from './scheduling/capacity.mjs';
import {normalizeNativeCandidate} from './collaboration-contracts.mjs';

function conclusiveCheckFailure(checks, specs) {
  return (
    Array.isArray(checks) &&
    checks.length === specs.length &&
    checks.every(
      (check, index) =>
        check.id === specs[index].id &&
        !check.stopped &&
        Number.isInteger(check.code) &&
        check.code >= 0 &&
        check.passed === (check.code === 0),
    ) &&
    checks.some(check => !check.passed)
  );
}

function correctionCount(journal) {
  return (
    (journal.last('generation.transferred')?.priorCheckCorrections ?? 0) +
    journal.events.filter(event => event.type === 'native.check_correction').length
  );
}

// Reserve independent space for each part so long diagnostics cannot crowd out the request.
function handoffPreview() {
  const truncated = new Set();
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  function string(field, value, limit) {
    if (bytes(value) <= limit) return value;
    truncated.add(field);
    // Each UTF-16 code unit costs at most six bytes when JSON-escaped.
    return value.slice(0, Math.floor((limit - 2) / 6)).replace(/[\uD800-\uDBFF]$/u, '');
  }
  function list(field, items, limit, preview = value => value) {
    let remaining = limit - 2;
    const result = [];
    for (const item of items) {
      const value = preview(item),
        size = bytes(value) + 1;
      if (size > remaining) {
        truncated.add(field);
        break;
      }
      remaining -= size;
      result.push(value);
    }
    return result;
  }
  return {string, list, truncated};
}

function correctionContext(task, goal, journal, store) {
  const {native} = task,
    feedback = task.feedback.at(-1);
  const ticket = feedback?.ticketId && store.get('review_ticket', feedback.ticketId);
  const reviewed =
    ticket?.status === 'completed' &&
    ticket.verdict?.decision === 'revise' &&
    ticket.binding.goalHash === goal.hash &&
    ticket.binding.goalVersion === task.goalVersion &&
    ticket.savedCandidateIdentity.taskHash === task.hash &&
    ticket.binding.generation === native.generation &&
    ticket.savedCandidateIdentity.native?.commit === native.commit &&
    ticket.taskId === task.id;
  const priorFailure = task.integrationFailures?.at(-1);
  // Pre-version receipts can only have an unambiguous approval on an unrebound first version.
  const matchesApproval = record =>
    record &&
    (record.goalVersion === undefined
      ? task.goalVersion === 1 && native.generation === 1
      : record.goalVersion === task.goalVersion &&
        record.taskHash === task.hash &&
        record.generation === native.generation);
  const repaired =
    feedback?.kind === 'integration_check' &&
    matchesApproval(priorFailure) &&
    priorFailure.candidateCommit === native.commit &&
    !!native.commit;
  const checked = journal.events.findLast(
    event => event.type === 'native.checks' && event.data.round === native.round,
  );
  const failed = matchesApproval(checked?.data) && checked.data.checks.some(check => !check.passed);
  if (!reviewed && !repaired && !failed) return null;

  const preview = handoffPreview(),
    previous = repaired ? priorFailure.result : task.result;
  let paths = previous?.changes?.map(change => change.path) ?? [];
  if (failed && checked.data.changedFiles) {
    paths = checked.data.changedFiles;
  } else if (failed) {
    // Older receipts have only content hashes. A newer interrupted finish may already have saved an adoption without a check receipt.
    const adopted = journal.events.findLast(
      event =>
        event.sequence < checked.sequence &&
        event.type === 'native.adopted' &&
        event.data.round === native.round,
    )?.data.snapshot;
    const baseline = journal.last('workspace.created')?.snapshot;
    if (adopted && baseline)
      paths = [...new Set([...Object.keys(baseline), ...Object.keys(adopted)])].filter(
        file => baseline[file] !== adopted[file],
      );
  }
  const context = {
    taskId: task.id,
    goalId: goal.id,
    goalVersion: task.goalVersion,
    round: native.round,
    worktree: native.worktree,
    objective: preview.string('objective', task.spec.objective, 2048),
    acceptance: preview.list('acceptance', task.spec.acceptance, 3072, v =>
      preview.string('acceptance', v, 1024),
    ),
    deadline: task.deadline,
    changedFiles: preview.list('changedFiles', paths, 2048),
    checksToRerun: preview.list('checksToRerun', native.manifest.permissions.checks, 1024, check => check.id),
  };
  // A task can narrow the owner's request. Keep distinct goal requirements on every retry.
  if (goal.manifest.objective !== task.spec.objective)
    context.goalObjective = preview.string('goalObjective', goal.manifest.objective, 2048);
  // A clipped prefix may equal a different, complete owner requirement.
  const delivered = new Set(
    context.acceptance.filter((value, index) => value === task.spec.acceptance[index]),
  );
  const criteria = goal.manifest.acceptance.filter(value => !delivered.has(value));
  if (criteria.length) {
    context.additionalGoalAcceptance = preview.list('additionalGoalAcceptance', criteria, 2048, value =>
      preview.string('additionalGoalAcceptance', value, 1024),
    );
  }
  if (reviewed || repaired) {
    context.previousCommit = native.commit;
    if (previous?.summary)
      context.previousSummary = preview.string('previousSummary', previous.summary, 1024);
  }
  let passingCheckReceipt;
  if (reviewed) {
    context.baseCommit = native.baseCommit;
    context.correctionInstructions =
      'Reproduce each finding against the approved requirements and the previous checked commit. Preserve passing examples and existing output constraints. If a suggested change conflicts with them, retain the contract and explain the discrepancy to the next reviewer. Rerun the protected checks and the affected boundary examples.';
    const checks = previous?.checks;
    if (Array.isArray(checks) && digest(checks) === ticket.binding.checksHash) passingCheckReceipt = checks;
    const {feedback, findings} = ticket.verdict;
    context.review = {
      feedback: preview.string('review.feedback', feedback, 2048),
      findings: preview.list('review.findings', findings, 4096, f => ({
        ...f,
        message: preview.string('review.findings', f.message, 1024),
      })),
    };
  }
  function diagnostics(checks, attempt, key, field) {
    const evidence = summarizeChecks(checks, {attempt, evidenceKey: key});
    if (evidence.omittedChecks || evidence.checks.some(check => check.truncated))
      preview.truncated.add(field);
    return preview.list(field, evidence.checks, 3072, check => ({
      id: check.id,
      code: check.exitCode,
      output: [check.stderr, check.stdout].filter(Boolean).join('\n'),
    }));
  }
  if (repaired)
    context.integrationFailure = {
      checks: diagnostics(priorFailure.receipt.checks, null, priorFailure.importKey, 'integrationFailure'),
    };
  if (failed) {
    const reservation = journal.events.findLast(
      event => event.type === 'native.check_correction' && event.data.round === native.round,
    );
    const currentAttempt = (checked.data.attempt ?? 1) === (reservation?.data.attempt ?? 1);
    // Older finish calls adopted before checking the pin. A different snapshot
    // was rejected before checks; any later adoption of the pinned bytes could run.
    const legacyPin =
      !checked.data.binding &&
      (reservation?.data.binding?.snapshotHash ??
        journal.completed(`native-${native.round}/review-input`)?.value?.snapshotHash);
    const retryStarted = journal.events.some(
      event =>
        event.sequence > checked.sequence &&
        event.type === 'native.adopted' &&
        event.data.round === native.round &&
        (!legacyPin || digest(event.data.snapshot) === legacyPin),
    );
    passingCheckReceipt = currentAttempt && !retryStarted ? checked.data.checks : undefined;
    context.checkAttempt = checked.data.attempt ?? 1;
    context.failedChecks = diagnostics(
      checked.data.checks,
      context.checkAttempt,
      checked.sequence,
      'failedChecks',
    );
  }
  if (passingCheckReceipt) {
    const passed = passingCheckReceipt.filter(
      check => check.passed === true && check.code === 0 && !check.stopped,
    );
    context.previouslyPassedChecks = preview.list('previouslyPassedChecks', passed, 1024, check => check.id);
  }
  if (failed && !checked.data.changedFiles) context.changedFilesComplete = false;
  if (preview.truncated.size) {
    context.truncatedFields = [...preview.truncated];
    if (
      ['objective', 'acceptance', 'goalObjective', 'additionalGoalAcceptance'].some(field =>
        preview.truncated.has(field),
      )
    )
      context.requirementsLookup =
        'Read task_get and goal_get with these IDs for the full approved requirements.';
  }
  return context;
}

function candidateJournal(c, task) {
  return new Journal(path.join(c.store.root, 'native-candidates'), task.native.generationId ?? task.id);
}

export async function readNativeHandoff(c, started) {
  const unavailable = {
    taskId: started.id,
    handoffUnavailable:
      'This start no longer identifies a live candidate writer. Inspect the current task before continuing.',
  };
  const prior = started.native;
  function writer() {
    let live;
    try {
      live = c.liveTask(started);
    } catch {
      return null;
    }
    const current = live.native;
    if (
      live.status !== 'codex_active' ||
      live.executionActor !== 'codex' ||
      live.owner ||
      !prior?.worktree ||
      current?.worktree !== prior.worktree ||
      live.goalVersion !== started.goalVersion ||
      live.hash !== started.hash
    )
      return null;
    if (prior.layout === undefined && current.layout === undefined) {
      const goal = c.store.get('goal', live.goalId);
      return goal.integrationOwner === live.id && goal.integration?.worktree === current.worktree
        ? live
        : null;
    }
    return current.writerActive &&
      prior.layout === 'candidate_v1' &&
      current.layout === 'candidate_v1' &&
      current.generationId === prior.generationId &&
      current.generation === prior.generation &&
      current.round === prior.round
      ? live
      : null;
  }
  const before = writer();
  if (!before) return unavailable;
  if (before.native.layout === undefined) return {taskId: before.id, worktree: before.native.worktree};
  // Historical operations can contain context produced before approval-version checks existed.
  // Keep their full receipt immutable; the compact view always uses current bound evidence.
  const journal = await candidateJournal(c, before).load(),
    live = writer();
  if (!live) return unavailable;
  const context = correctionContext(live, c.store.get('goal', live.goalId), journal, c.store);
  return {taskId: live.id, worktree: live.native.worktree, ...(context ? {correctionContext: context} : {})};
}

// Keep both argv and output bounded even if the baseline contains many unrelated files.
function* modePathBatches(files) {
  let batch = [],
    bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file) + 1;
    if (batch.length && (bytes + size > 64 * 1024 || batch.length >= 1024)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  if (batch.length) yield batch;
}

export async function checkedChangePaths(workspace, base, changes, modes, writePaths) {
  const paths = new Set(changes.map(change => change.path));
  // Git's working-tree diff can ignore the executable bit under core.filemode=false.
  // Read exact, literal tree entries for the paths whose modes the check will observe.
  for (const batch of modePathBatches(modes.keys())) {
    const tree = await git(workspace.root, 'ls-tree', '-z', base, '--', ...batch);
    for (const entry of tree.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const file = entry.slice(tab + 1),
        mode = modes.get(file);
      if (!mode || mode === entry.slice(0, 6)) continue;
      if (protectedPath(file) || !matches(file, writePaths))
        throw Error('Candidate mode change outside approved scope');
      paths.add(file);
    }
  }
  return [...paths];
}

// Called under the candidate journal lock. The original pin and every correction
// remain immutable, including round-one pins and receipts from earlier releases.
async function reserveCheckInput(journal, task, binding, checks) {
  const round = task.native.round;
  const stage = `native-${round}`;
  const used = task.attempts + round + correctionCount(journal);
  if (used > task.spec.limits.attempts) throw Error('Native check attempt limit reached');
  const original = await journal.memo(`${stage}/review-input`, async () => binding);
  const corrections = journal.events.filter(event => event.type === 'native.check_correction');
  const attempts = [
    original,
    ...corrections.filter(event => event.data.round === round).map(event => event.data.binding),
  ];
  const attempt = attempts.length;
  const previous = attempts.at(-1);
  const receipt = journal.events.findLast(
    event => event.type === 'native.checks' && event.data.round === round,
  );
  let failed =
    receipt && (receipt.data.attempt ?? 1) === attempt && conclusiveCheckFailure(receipt.data.checks, checks);
  if (failed && !receipt.data.binding) {
    // Older finish calls appended an adoption even when the pin rejected a
    // correction. A later adoption of the pinned bytes may have begun a new run.
    const adoptions = journal.events.filter(e => e.type === 'native.adopted' && e.data.round === round);
    const lastAdopted = adoptions.findLast(e => e.sequence < receipt.sequence);
    failed =
      lastAdopted &&
      digest(lastAdopted.data.snapshot) === previous.snapshotHash &&
      !adoptions.some(
        e => e.sequence > receipt.sequence && digest(e.data.snapshot) === previous.snapshotHash,
      );
  } else if (failed) {
    failed = digest(receipt.data.binding) === digest(previous);
  }
  if (digest(previous) === digest(binding)) {
    if (failed) throw Error('Native checks failed for this candidate; correct it before retrying');
    return attempt;
  }
  if (
    !failed ||
    journal.events.some(e => e.type === 'operation.started' && e.data.key === `${stage}/checkpoint`)
  )
    throw Error('Candidate changed since the protected-check reservation');
  if (attempts.some(input => digest(input) === digest(binding)))
    throw Error('Native checks already failed for this candidate');
  if (used >= task.spec.limits.attempts) throw Error('Native check attempt limit reached');
  await journal.append('native.check_correction', {
    round,
    attempt: attempt + 1,
    binding,
    failedReceiptSequence: receipt.sequence,
  });
  return attempt + 1;
}

// The host confirms finish/release. Reported progress never proves quiescence.
export class NativeCandidates {
  constructor(integration) {
    this.i = integration;
    this.c = integration.c;
    this.agents = new Agents({c: this.c, config: integration.config});
  }
  async open(task) {
    if (task.native?.layout !== 'candidate_v1') throw Error('Native candidate layout required');
    const journal = await candidateJournal(this.c, task).load();
    const manifest = task.native.manifest;
    if (
      digest(executionFields(manifest)) !==
      digest(executionFields(this.c.store.get('goal', task.goalId).manifest))
    )
      throw Error('Native workspace execution backend differs from approved goal');
    const workspace = new Workspace(manifest, journal);
    // A distinct branch also prevents collision with this task's original coding journal.
    workspace.branch = `orchestrator/native-${task.id}${(task.native.generation ?? 1) > 1 ? `-g${task.native.generation}` : ''}`;
    return {journal, workspace, manifest};
  }
  async start(taskId, extra = {}, registration = null) {
    this.i.signal?.throwIfAborted();
    let t = this.c.getTask(taskId),
      g = this.c.store.get('goal', t.goalId);
    this.c.liveTask(t, {allowStopped: !!extra.takeoverReason});
    this.c.verifyCurrentWorker?.();
    assertExecutionAvailable(g.manifest, this.i.config);
    if (!g.manifest.mode.actors.includes('codex') || t.spec.kind !== 'coding')
      throw Error('Mode prohibits native Codex execution');
    if (t.native && t.native.layout !== 'candidate_v1')
      throw Error('Existing native layout cannot be changed');
    if (t.owner || !['codex_ready', 'codex_active', 'stopped', 'blocked'].includes(t.status))
      throw Error('Worker must be quiescent before native execution');
    if (t.spec.actor !== 'codex' && !extra.takeoverReason && !t.native)
      throw Error('Explicit takeover required for DeepSeek task');
    if (!t.spec.dependsOn.every(id => this.c.getTask(id).status === 'accepted'))
      throw Error('Dependencies are incomplete');
    if (t.native?.writerActive && t.status !== 'codex_active')
      throw Error('Existing native writer requires explicit host completion or release');
    if (t.native?.status === 'partial' && !t.native.needsGeneration)
      throw Error('Preserved partial candidate cannot restart without explicit rebind');
    if (t.native && t.status === 'blocked' && t.native.status !== 'generation_blocked')
      throw Error('Native revision budget exhausted');
    // The committed base is resolved once, never from a dirty source fallback.
    const fence = digest({
      status: t.status,
      goalVersion: t.goalVersion,
      hash: t.hash,
      native: t.native ?? null,
    });
    const base = t.native?.needsGeneration
      ? (t.native.needsGeneration.baseCommit ?? (await this.i.executionBase(g.id)))
      : (t.native?.baseCommit ?? (await this.i.executionBase(g.id)));
    const lifecycle = await new Journal(path.join(this.c.store.root, 'native-lifecycle'), taskId).load(),
      unlockLifecycle = await lifecycle.lock();
    try {
      t = this.c.liveTask(t, {allowStopped: !!extra.takeoverReason});
      g = this.c.store.get('goal', t.goalId);
      this.c.verifyCurrentWorker?.();
      if (
        digest({status: t.status, goalVersion: t.goalVersion, hash: t.hash, native: t.native ?? null}) !==
        fence
      )
        throw Error('Native start state changed while resolving its execution base');
      if (registration && (registration.taskId !== t.id || registration.actor !== 'codex'))
        throw Error('Native registration task/actor mismatch');
      const agentId = registration
        ? this.agents.register(registration, `native-agent-${t.id}`).id
        : (t.native?.agentId ??
          this.agents.register(
            {version: 1, taskId: t.id, role: 'implementer', actor: 'codex'},
            `native-agent-${t.id}`,
          ).id);
      this.c.store.tx(() => {
        this.c.verifyCurrentWorker?.();
        const current = this.c.liveTask(t, {allowStopped: !!extra.takeoverReason});
        const scopeWait = writeScopeWait({task: current, goal: g, snapshot: capacitySnapshot(this.c)});
        if (scopeWait) throw Error(scopeWait.explanation);
        if (
          current.owner ||
          digest({
            status: current.status,
            goalVersion: current.goalVersion,
            hash: current.hash,
            native: current.native ?? null,
          }) !== fence
        )
          throw Error('Native start state changed before writer reservation');
        if (!current.native) {
          const p = g.manifest.project,
            manifest = {
              ...executionFields(g.manifest),
              repo: p.repo,
              baseCommit: base,
              permissions: {
                readPaths: current.spec.permissions.readPaths,
                writePaths: current.spec.permissions.writePaths,
                checks: p.checks.filter(x => current.spec.permissions.checks.includes(x.id)),
              },
            };
          current.native = {
            layout: 'candidate_v1',
            agentId,
            generation: 1,
            generationId: t.id,
            baseCommit: base,
            manifest,
            round: 1,
            status: 'starting',
            writerActive: true,
            ...extra,
          };
        } else if (current.native.needsGeneration) {
          const intent = current.native.needsGeneration;
          if (intent.goalVersion !== g.version) throw Error('Native generation approval changed');
          current.native = {
            layout: 'candidate_v1',
            agentId,
            generation: intent.number,
            generationId: intent.id,
            baseCommit: base,
            manifest: {
              ...executionFields(g.manifest),
              repo: g.manifest.project.repo,
              baseCommit: base,
              permissions: intent.permissions,
            },
            round: current.native.round + 1,
            status: 'starting',
            writerActive: true,
            transfer: {...intent, baseCommit: base},
            workerWorktree: current.native.workerWorktree ?? null,
            workerSnapshot: current.native.workerSnapshot ?? null,
            workerManifest: current.native.workerManifest ?? null,
            workerJournalRoot: current.native.workerJournalRoot ?? null,
          };
        } else if (current.native.status === 'generation_blocked') {
          current.native.status = 'starting';
          current.native.writerActive = true;
        } else if (current.status === 'codex_ready') {
          current.native.round++;
          current.native.status = 'starting';
          current.native.writerActive = true;
        }
        current.status = 'codex_active';
        current.executionActor = 'codex';
        current.stopRequested = false;
        current.startedAt ??= this.c.now();
        current.deadline ??= Math.min(g.deadline, current.startedAt + current.spec.limits.seconds * 1000);
        this.c.store.put('task', current);
      });
      t = this.c.getTask(taskId);
      const target = await this.open(t),
        release = await target.journal.lock();
      try {
        if (!target.journal.last('harness.manifest'))
          await target.journal.append('harness.manifest', target.manifest);
        await target.workspace.initialize();
        // Replayed start cannot discard a writer's unreported edits.
        if (t.native.status === 'starting') await target.workspace.recover();
        if (t.native.transfer) await this.transferGeneration(t, target);
        this.i.signal?.throwIfAborted();
        this.c.store.tx(() => {
          this.c.verifyCurrentWorker?.();
          const current = this.c.liveTask(t);
          if (current.status !== 'codex_active') throw Error('Native ownership changed');
          current.native = {
            ...current.native,
            worktree: target.workspace.root,
            branch: target.workspace.branch,
            status: 'active',
          };
          this.c.store.put('task', current);
          this.c.learning.pin(t.id);
          this.c.emit('task.native_started', g.id, t.id, {
            layout: 'candidate_v1',
            baseCommit: base,
            worktree: target.workspace.root,
          });
        });
        const started = this.c.getTask(t.id);
        const correction = correctionContext(started, g, target.journal, this.c.store);
        return correction ? {correctionContext: correction, ...started} : started;
      } catch (error) {
        if (t.native.transfer) {
          this.c.store.tx(() => {
            const current = this.c.getTask(t.id);
            if (
              current.native.generationId === t.native.generationId &&
              current.native.status === 'starting'
            ) {
              current.status = 'blocked';
              current.native.status = 'generation_blocked';
              current.native.writerActive = false;
              current.reason = error.message;
              this.c.store.put('task', current);
            }
          });
        }
        throw error;
      } finally {
        await release();
      }
    } finally {
      await unlockLifecycle();
    }
  }
  async transferGeneration(t, target) {
    if (target.journal.last('generation.transferred')) return;
    const archived = t.native.transfer.from,
      source = await this.open({...t, native: archived.native}),
      release = await source.journal.lock();
    try {
      if (archived.result?.savedNative) {
        const saved = archived.result.savedNative;
        if (!saved.initialized && saved.initialized !== undefined)
          throw Error('Previous generation has no initialized checkout');
        if (
          digest(await source.workspace.snapshot()) !== saved.snapshotHash ||
          (await git(source.workspace.root, 'rev-parse', 'HEAD')) !== saved.head
        )
          throw Error('Frozen generation partial changed');
      } else await source.workspace.recover();
      const changes = await this.i.changes(
          source.workspace,
          source.manifest.baseCommit,
          t.spec.permissions.writePaths,
        ),
        snapshot = await source.workspace.snapshot(),
        head = await git(source.workspace.root, 'rev-parse', 'HEAD');
      const saved = target.journal.last('generation.source');
      if (saved && (digest(saved.sourceSnapshot) !== digest(snapshot) || saved.head !== head))
        throw Error('Frozen generation source changed');
      if (!saved)
        await target.journal.append('generation.source', {
          taskId: t.id,
          sourceGeneration: archived.native.generation ?? 1,
          head,
          sourceSnapshot: snapshot,
          changes,
        });
      await this.i.applyChanges(
        target.workspace,
        changes,
        'generation-transfer',
        t.spec.permissions.writePaths,
      );
      const sandbox = await this.i
        .checks(target.workspace, {goalId: t.goalId, taskId: t.id, operationKey: 'native-transfer:' + t.id})
        .verify(this.i.signal);
      this.i.signal?.throwIfAborted();
      const priorCheckCorrections = correctionCount(source.journal);
      await target.journal.append('generation.transferred', {
        taskId: t.id,
        priorCheckCorrections,
        fromGeneration: archived.native.generation ?? 1,
        generation: t.native.generation,
        baseCommit: t.native.baseCommit,
        sandbox,
        permissionsHash: digest(target.manifest.permissions),
        snapshot: await target.workspace.snapshot(),
      });
    } finally {
      await release();
    }
  }
  async frozen(t) {
    if (t.native.transfer) {
      const target = await this.open(t),
        saved = target.journal.last('generation.source'),
        source = await this.open({...t, native: t.native.transfer.from.native}),
        release = await source.journal.lock();
      try {
        if (
          !saved ||
          digest(await source.workspace.snapshot()) !== digest(saved.sourceSnapshot) ||
          (await git(source.workspace.root, 'rev-parse', 'HEAD')) !== saved.head
        )
          throw Error('Frozen previous native generation changed');
      } finally {
        await release();
      }
    }
    if (!t.native.workerSnapshot) return;
    const source = t.native.workerManifest
        ? await this.originalWorker(t)
        : await this.i.candidate(t, {original: true}),
      release = await source.journal.lock();
    try {
      if (digest(await source.workspace.snapshot()) !== digest(t.native.workerSnapshot))
        throw Error('Frozen worker checkout changed after takeover');
    } finally {
      await release();
    }
  }
  async originalWorker(t) {
    const journal = await new Journal(t.native.workerJournalRoot, t.id).load(),
      manifest = t.native.workerManifest;
    return {journal, manifest, workspace: new Workspace(manifest, journal)};
  }
  assertWriter(t, status = 'codex_active', live = true) {
    const current = live ? this.c.liveTask(t) : this.c.getTask(t.id);
    if (
      current.status !== status ||
      !current.native?.writerActive ||
      current.goalVersion !== t.goalVersion ||
      current.hash !== t.hash ||
      (current.native.generationId ?? current.id) !== (t.native.generationId ?? t.id) ||
      current.native.round !== t.native.round
    )
      throw Error('Native generation or writer ownership changed');
    return current;
  }
  async finish(input) {
    let t = this.c.getTask(input.taskId);
    const g = this.c.store.get('goal', t.goalId);
    text(input.summary, 'summary');
    if (['awaiting_review', 'ready_to_integrate', 'accepted'].includes(t.status) && !t.native.writerActive)
      return t;
    this.c.liveTask(t);
    if (t.status !== 'codex_active' || !t.native.writerActive) throw Error('Native task ownership mismatch');
    const target = await this.open(t),
      release = await target.journal.lock();
    try {
      this.assertWriter(t);
      await this.frozen(t);
      const {workspace, journal} = target;
      // Validate the complete base diff before adopting any manual changes.
      const snapshot = await workspace.snapshot(),
        observedModes = await readBehavioralFileModes(workspace, Object.keys(snapshot));
      const reviewModes = g.manifest.reviewPolicy ? observedModes : null;
      const changes = await this.i.changes(workspace, t.native.baseCommit, t.spec.permissions.writePaths);
      // Scope errors must be repairable without consuming a protected-check reservation.
      const changedFiles = await checkedChangePaths(
        workspace,
        t.native.baseCommit,
        changes,
        observedModes,
        t.spec.permissions.writePaths,
      );
      // Also reject unexpected commits: manual file writes are allowed, arbitrary Git history is not.
      const expected = journal.last('stage.accepted')?.commit ?? t.native.baseCommit,
        head = await git(workspace.root, 'rev-parse', 'HEAD');
      const stage = `native-${t.native.round}`;
      if (head !== expected) {
        const pending = journal.events.some(
          e => e.type === 'operation.started' && e.data.key === `${stage}/checkpoint`,
        );
        if (
          !pending ||
          (await git(workspace.root, 'log', '-1', '--format=%s')) !==
            `Orchestrator ${journal.id} stage ${stage}` ||
          (await git(workspace.root, 'rev-parse', 'HEAD^')) !== expected
        )
          throw Error('Native candidate HEAD changed outside recorded checkpoints');
      }
      this.c.executionOwnership.assertClear({goalId: g.id, taskId: t.id, workspaceRoot: workspace.root});
      await workspace.assertSnapshot(snapshot);
      const binding = reviewModes
        ? {snapshotHash: digest(snapshot), executableModesHash: behavioralModeHash(reviewModes)}
        : null;
      const attempt = binding
        ? await reserveCheckInput(journal, t, binding, target.manifest.permissions.checks)
        : 1;
      await journal.append('native.adopted', {taskId: t.id, snapshot, round: t.native.round});
      this.assertWriter(t);
      const checkKey = attempt === 1 ? stage : `${stage}-attempt-${attempt}`;
      const runner = this.i.checks(workspace, {
          goalId: g.id,
          taskId: t.id,
          operationKey: 'native-finish:' + t.id,
        }),
        sandbox = await runner.verify(this.i.signal),
        results = await runner.run(target.manifest.permissions.checks, checkKey, this.i.signal);
      await workspace.assertSnapshot(snapshot);
      if (
        behavioralModeHash(await readBehavioralFileModes(workspace, Object.keys(snapshot))) !==
        behavioralModeHash(observedModes)
      )
        throw Error('Candidate executable mode changed during checks');
      await journal.append('native.checks', {
        round: t.native.round,
        ...(binding ? {attempt, binding} : {}),
        ...(!results.every(check => check.passed)
          ? {goalVersion: t.goalVersion, taskHash: t.hash, generation: t.native.generation, changedFiles}
          : {}),
        checks: results,
        sandbox,
      });
      if (!results.every(r => r.passed)) {
        if (!binding || !conclusiveCheckFailure(results, target.manifest.permissions.checks))
          throw Error('Native checks failed');
        const failedIds = results
          .filter(check => !check.passed)
          .map(check => check.id)
          .join(', ');
        const remaining = t.spec.limits.attempts - t.attempts - t.native.round - correctionCount(journal);
        const next =
          remaining > 0
            ? 'Correct the files in this candidate and submit it for checks again. For saved check details, call native_start on this task with candidate_v1 and a new key.'
            : 'The approved check attempts have been used.';
        throw Error('Native checks failed (' + failedIds + '). ' + next);
      }
      this.assertWriter(t);
      const checkpoint = await journal.memo(`${stage}/checkpoint`, () =>
        workspace.checkpoint({id: stage, writePaths: t.spec.permissions.writePaths}),
      );
      if (!journal.events.some(e => e.type === 'stage.accepted' && e.data.stageId === stage))
        await journal.append('stage.accepted', {stageId: stage, ...checkpoint});
      return this.c.store.tx(() => {
        const current = this.assertWriter(t);
        const candidate = normalizeNativeCandidate({
          version: 1,
          taskId: t.id,
          baseCommit: t.native.baseCommit,
          worktree: workspace.root,
          commit: checkpoint.commit,
          status: 'awaiting_review',
          checks: results,
        });
        current.native = {
          ...current.native,
          ...candidate,
          writerActive: false,
          ...(binding ? {checkAttempts: t.native.round + correctionCount(journal)} : {}),
        };
        current.status = 'awaiting_review';
        current.result = {
          summary: input.summary,
          changes,
          checks: results,
          ...(reviewModes
            ? {
                reviewCheckBinding: {
                  snapshotHash: digest(snapshot),
                  executableModesHash: behavioralModeHash(reviewModes),
                  checksHash: digest(results),
                },
              }
            : {}),
          sandbox,
          baseCommit: t.native.baseCommit,
          worktree: workspace.root,
          journalRoot: journal.root,
          accounting: 'Native host usage unavailable',
        };
        this.c.store.put('task', current);
        this.c.emit('task.native_finished', t.goalId, t.id, {
          status: current.status,
          commit: checkpoint.commit,
        });
        return this.c.getTask(t.id);
      });
    } finally {
      await release();
    }
  }
  async release(input) {
    if (executionHolds(this.c, {taskId: input.taskId}).length)
      throw Error('Native execution quiescence remains held before writer release');
    const t = this.c.getTask(input.taskId);
    text(input.reason, 'release reason');
    if (t.status === 'partial' && t.result?.savedNative) return t;
    if (t.status !== 'stopped' || !t.native.writerActive || t.owner)
      throw Error('Stop native editing before explicit host-confirmed release');
    const target = await this.open(t),
      release = await target.journal.lock();
    try {
      this.assertWriter(t, 'stopped', false);
      let initialized = true;
      try {
        await lstat(target.workspace.root);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        initialized = false;
      }
      const snapshot = initialized ? await target.workspace.snapshot() : null,
        head = initialized ? await git(target.workspace.root, 'rev-parse', 'HEAD') : null;
      const savedNative = {
        worktree: target.workspace.root,
        initialized,
        head,
        snapshot,
        snapshotHash: initialized ? digest(snapshot) : null,
        reason: input.reason,
      };
      await target.journal.append('native.released', {taskId: t.id, ...savedNative});
      return this.c.store.tx(() => {
        const current = this.assertWriter(t, 'stopped', false);
        current.status = 'partial';
        current.native.status = 'partial';
        current.native.writerActive = false;
        current.result = {summary: input.reason, savedNative};
        this.c.store.put('task', current);
        this.c.emit('task.native_released', t.goalId, t.id, {
          snapshotHash: savedNative.snapshotHash,
          reason: input.reason,
        });
        return this.c.getTask(t.id);
      });
    } finally {
      await release();
    }
  }
}
