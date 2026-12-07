// @ts-check
import {executionHolds} from './execution-ownership.mjs';
import {finalizedTaskReceipt, hasPendingReview, reviewedNativeRejection} from './retired-native.mjs';
import {assertCapacityConfiguration} from './scheduling/capacity.mjs';
import {isOvernightV2, overnightCompletionReady} from './overnight.mjs';
import {assertOvernightPreflight} from './overnight-preflight.mjs';
import {randomUUID} from 'node:crypto';
import {normalizeTask, digest, text} from './contracts.mjs';
import {taskRoutingManifest} from './routing/runtime.mjs';
import {combinedReviewRequired} from './review/contracts.mjs';

function quiescent(c, goalId, {finalizingPartial = false} = {}) {
  const goal = c.store.get('goal', goalId);
  if (goal.integrationOwner || goal.integrationPending || executionHolds(c, {goalId}).length) return false;
  if (['running', 'uncertain'].includes(c.store.maybe('planning', goalId)?.status)) return false;
  if (
    c.store.db
      .prepare(
        "SELECT 1 FROM requests r JOIN records t ON t.kind='task' AND t.id=r.task_id WHERE r.kind='apiReview' AND r.status='reserved' AND json_extract(t.data,'$.goalId')=?",
      )
      .get(goalId)
  )
    return false;
  if (finalizingPartial && hasPendingReview(c, goal)) return false;
  const retiringStoppedReview = finalizingPartial && goal.status === 'stopped';
  return !c.store.tasksForGoal(goalId).some(task => {
    if (task.owner || task.native?.writerActive || ['codex_active', 'legacy_reviewing'].includes(task.status))
      return true;
    if (task.executionActor !== 'codex' || !['paused', 'stopped'].includes(task.status)) return false;
    return !(
      retiringStoppedReview &&
      task.goalVersion === goal.version &&
      task.status === 'stopped' &&
      reviewedNativeRejection(task)
    );
  });
}

function assertWorkerUnchanged(g, manifest) {
  if (digest(g.manifest.executionPolicy ?? null) !== digest(manifest.executionPolicy ?? null))
    throw Error(
      'An existing goal retains its execution backend policy. Prepare a new goal to select another backend.',
    );
  if (
    g.activatedAt != null &&
    digest(g.manifest.workerProfile ?? null) !== digest(manifest.workerProfile ?? null)
  )
    throw Error(
      'An approved goal retains its worker profile. Prepare and approve a new goal to select a different worker.',
    );
}
export class Goals {
  constructor(c) {
    this.c = c;
  }
  prepareRevision(input, key) {
    return this.c.store.command(key, {op: 'goal.revise.prepare', ...input}, () => {
      const g = this.c.store.get('goal', input.goalId);
      if (['completed', 'partial'].includes(g.status)) throw Error('Goal is terminal');
      if (g.hash !== input.expectedHash) throw Error('Goal approval changed');
      let requested = input.manifest;
      const origin = g.manifest.project?.originRepo;
      if (origin && requested.project && !Object.hasOwn(requested.project, 'originRepo'))
        requested = {...requested, project: {...requested.project, originRepo: origin}};
      const manifest = this.c.goalManifest(requested, undefined, {
        historic: !g.manifest.reviewPolicy && !requested.reviewPolicy,
      });
      if (
        manifest.projectOriginIdentity !== g.manifest.projectOriginIdentity ||
        manifest.projectCheckoutIdentity !== g.manifest.projectCheckoutIdentity
      )
        throw Error(
          'An existing goal retains its original project association. Prepare a new goal to choose another original checkout.',
        );
      if (manifest.submissionId !== g.manifest.submissionId)
        throw Error('Goal submission identity cannot change');
      assertWorkerUnchanged(g, manifest);
      // Planned tasks are created only at first activation (R33).
      if (manifest.plan && digest(manifest.plan) !== digest(g.manifest.plan ?? null))
        throw Error(
          'A goal revision cannot add or change the approved split. Keep the same plan or leave it out.',
        );
      assertCapacityConfiguration(this.c, manifest);
      if (manifest.environment !== g.manifest.environment)
        throw Error('Execution environment cannot change after approval');
      if (g.integration || this.c.store.tasksForGoal(g.id).some(t => t.startedAt)) {
        if (
          manifest.project?.repo !== g.manifest.project?.repo ||
          manifest.project?.baseCommit !== g.manifest.project?.baseCommit
        )
          throw Error('Started work requires explicit stale-base handling in a new goal');
      }
      const revision = {
        id: randomUUID(),
        goalId: g.id,
        previousHash: g.hash,
        version: g.version + 1,
        manifest,
        hash: digest(manifest),
        status: 'draft',
        createdAt: this.c.now(),
      };
      this.c.store.put('goal_revision', revision);
      this.c.emit('goal.revision_prepared', g.id, null, {
        id: revision.id,
        version: revision.version,
        hash: revision.hash,
      });
      return revision;
    });
  }
  activateRevision(input, key) {
    return this.c.store.command(key, {op: 'goal.revise.activate', ...input}, () => {
      const revision = this.c.store.get('goal_revision', input.revisionId),
        g = this.c.store.get('goal', revision.goalId);
      if (['completed', 'partial'].includes(g.status)) throw Error('Goal is terminal');
      if (input.hash !== revision.hash) throw Error('Exact revision approval hash required');
      if (g.hash !== revision.previousHash || revision.status !== 'draft') throw Error('Revision is stale');
      assertWorkerUnchanged(g, revision.manifest);
      this.c.verifyGoalBinding(revision);
      assertCapacityConfiguration(this.c, revision.manifest, {excludeGoalId: g.id});
      if (!quiescent(this.c, g.id))
        throw Error('Verify quiescent owners before changing an approved version');
      if (this.c.now() >= g.deadline) throw Error('Original deadline exceeded');
      if (isOvernightV2(revision.manifest))
        assertOvernightPreflight(this.c, {...g, hash: revision.hash, manifest: revision.manifest});
      this.c.store.put('goal_history', {...g, id: `${g.id}-${g.version}`, goalId: g.id});
      g.manifest = revision.manifest;
      g.hash = revision.hash;
      g.version = revision.version;
      g.deadline = Math.min(g.deadline, g.activatedAt + g.manifest.limits.hours * 3600000);
      this.c.store.put('goal', g);
      revision.status = 'approved';
      this.c.store.put('goal_revision', revision);
      this.c.emit('goal.revision_activated', g.id, null, {
        id: revision.id,
        hash: g.hash,
        version: g.version,
        deadline: g.deadline,
      });
      return this.c.getGoal(g.id);
    });
  }
  rebind(input, key) {
    return this.c.store.command(key, {op: 'task.rebind', ...input}, () => {
      const t = this.c.getTask(input.taskId),
        g = this.c.store.get('goal', t.goalId);
      this.c.liveGoal(g);
      if (executionHolds(this.c, {goalId: g.id}).some(row => !row.taskId || row.taskId === t.id))
        throw Error('Native execution quiescence required before rebind');
      if (
        t.owner ||
        t.native?.writerActive ||
        g.integrationPending?.taskId === t.id ||
        ['codex_active', 'legacy_reviewing', 'accepted'].includes(t.status) ||
        (t.status === 'partial' && !(t.native?.layout === 'candidate_v1' && t.goalVersion < g.version))
      )
        throw Error('Task must be quiescent and unfinished');
      if (isOvernightV2(g.manifest))
        throw Error(
          'Overnight v2 stage graph changes require a separately validated plan; preserve original IDs and spending',
        );
      const spec = normalizeTask(
        input.spec ?? t.spec,
        taskRoutingManifest(this.c, g, t),
        this.c.registry,
        /** @type {any} */ ({
          existingTask: t,
        }),
      );
      if (spec.submissionId !== t.spec.submissionId || spec.kind !== t.spec.kind)
        throw Error('Task identity/kind cannot change');
      if (t.workerProfile && digest(t.workerProfile) !== digest(g.manifest.workerProfile ?? null))
        throw Error('Started assignments retain their approved worker profile');
      const providerBinding =
        spec.actor === 'deepseek'
          ? t.startedAt && t.providerBinding
            ? t.providerBinding
            : spec.routing
              ? undefined
              : this.c.providerBinding(g, g.manifest.providerPolicy?.defaultWorkerId)
          : undefined;
      if (t.startedAt && digest(t.providerBinding ?? null) !== digest(providerBinding ?? null))
        throw Error('Started assignments retain their approved provider binding');
      if (providerBinding)
        this.c.verifyWorkerBinding(g, {
          goalId: g.id,
          goalVersion: g.version,
          spec,
          providerBinding,
          ...(t.route
            ? {
                route: t.route,
                routeHash: t.routeHash,
                hash: digest(spec),
                history: [...(t.history ?? []), {spec: t.spec, hash: t.hash}],
              }
            : {}),
        });
      if (t.startedAt && spec.actor !== t.spec.actor)
        throw Error('Started actor changes require explicit takeover');
      let nextNativePermissions = null;
      if (t.native?.layout === 'candidate_v1') {
        const permissions = {
          readPaths: spec.permissions.readPaths,
          writePaths: spec.permissions.writePaths,
          checks: g.manifest.project.checks.filter(x => spec.permissions.checks.includes(x.id)),
        };
        if (digest(permissions) !== digest(t.native.manifest.permissions)) {
          if (t.goalVersion >= g.version)
            throw Error('Changed native scope/checks require an explicitly approved goal version');
          nextNativePermissions = permissions;
        }
      }
      for (const [name, limit] of Object.entries(spec.limits))
        if (limit > t.spec.limits[name]) throw Error('Rebind cannot refresh assignment limits');
      const tasks = this.c.store.tasksForGoal(g.id),
        links = this.c.store.all('help_link').filter(l => l.goalId === g.id && l.status === 'waiting'),
        graph = new Map(
          tasks.map(x => [
            x.id,
            [
              ...(x.id === t.id ? spec.dependsOn : x.spec.dependsOn),
              ...links.filter(l => l.taskId === x.id).map(l => l.helperTaskId),
            ],
          ]),
        );
      const visited = new Set(),
        visiting = new Set(),
        visit = id => {
          if (visiting.has(id)) throw Error('Dependency cycle');
          if (visited.has(id)) return;
          if (!graph.has(id)) throw Error('Dependency outside goal');
          visiting.add(id);
          graph.get(id).forEach(visit);
          visiting.delete(id);
          visited.add(id);
        };
      visit(t.id);
      if (t.startedAt && digest(spec) !== t.hash) {
        if (t.goalVersion === g.version)
          throw Error('Started scope changes require an explicitly approved new goal version');
        const unchanged = ({permissions, ...rest}) => rest;
        if (spec.kind !== 'coding')
          throw Error('Started non-coding scope changes require a separately versioned backend handoff');
        if (digest(unchanged(spec)) !== digest(unchanged(t.spec)))
          throw Error(
            'Started rebind keeps the exact assignment objective and limits; use bounded review feedback for corrections',
          );
      }
      if (nextNativePermissions) {
        const frozen = {
          native: structuredClone(t.native),
          result: t.result,
          goalVersion: t.goalVersion,
          hash: t.hash,
          at: this.c.now(),
        };
        t.nativeGenerations ??= [];
        t.nativeGenerations.push(frozen);
        t.native = {
          ...t.native,
          status: 'generation_pending',
          writerActive: false,
          needsGeneration: {
            id: randomUUID(),
            number: (t.native.generation ?? 1) + 1,
            goalVersion: g.version,
            permissions: nextNativePermissions,
            baseCommit: null,
            from: frozen,
            at: this.c.now(),
          },
        };
        t.result = null;
        t.reviewed = false;
        t.feedback.push({
          kind: 'approved_generation',
          text: 'Explicit approved rebind requires a new native candidate generation and fresh checks/review.',
          goalVersion: g.version,
          at: this.c.now(),
        });
      }
      const newVersion = t.goalVersion < g.version;
      const priorGoal = newVersion ? this.c.store.maybe('goal_history', `${g.id}-${t.goalVersion}`) : null;
      const reviewStatus = ['paused', 'stopped'].includes(t.status) ? t.controlReturnStatus : t.status;
      const staleReview =
        newVersion &&
        (g.manifest.reviewPolicy || priorGoal?.manifest.reviewPolicy) &&
        ['awaiting_review', 'ready_to_integrate'].includes(reviewStatus);
      if (staleReview && !!g.manifest.reviewPolicy !== !!priorGoal?.manifest.reviewPolicy)
        throw Error('A checked candidate requires a new goal to change its review protocol');
      const checkInputs = (project, task) =>
        project?.checks.filter(check => task.permissions.checks.includes(check.id)) ?? [];
      const needsNewWorkerChecks =
        staleReview &&
        t.spec.kind === 'coding' &&
        t.native?.layout !== 'candidate_v1' &&
        (digest(t.spec.permissions) !== digest(spec.permissions) ||
          digest(checkInputs(priorGoal?.manifest.project, t.spec)) !==
            digest(checkInputs(g.manifest.project, spec)));
      t.history ??= [];
      t.history.push({
        goalVersion: t.goalVersion,
        spec: t.spec,
        hash: t.hash,
        ...(t.providerBinding ? {providerBinding: t.providerBinding} : {}),
        at: this.c.now(),
      });
      t.spec = spec;
      t.hash = digest(spec);
      t.goalVersion = g.version;
      t.deadline = t.deadline ? Math.min(t.deadline, g.deadline) : null;
      if (providerBinding) t.providerBinding = providerBinding;
      else {
        delete t.providerBinding;
        delete t.route;
        delete t.routeHash;
      }
      delete t.routingWait;
      if (
        ![
          'awaiting_review',
          'ready_to_integrate',
          'awaiting_supervisor',
          'awaiting_user',
          'awaiting_legacy_review',
        ].includes(t.status)
      )
        t.status = t.executionActor === 'codex' || spec.actor === 'codex' ? 'codex_ready' : 'queued';
      t.stopRequested = t.pauseRequested = false;
      const reviewExhausted = () =>
        t.reviews >= t.spec.limits.reviews ||
        (g.manifest.reviewPolicy && this.c.reviewService.budget(g).remaining === 0);
      if (staleReview) {
        delete t.reviewAcceptance;
        if (t.reviewWait?.source !== 'api') delete t.reviewWait;
        t.reviewed = false;
        t.feedback.push({
          kind: 'review_superseded',
          text: 'An approved goal revision superseded the previous review.',
          goalVersion: g.version,
          at: this.c.now(),
        });
        for (const ticket of this.c.store
          .all('review_ticket')
          .filter(
            ticket =>
              ticket.taskId === t.id &&
              ticket.reviewer.source === 'host' &&
              ticket.status === 'reserved' &&
              ticket.binding.goalVersion < g.version,
          )) {
          ticket.status = 'stale';
          ticket.reasonCode = 'binding_superseded';
          ticket.staleAt = this.c.now();
          this.c.store.put('review_ticket', ticket);
          this.c.emit('review.stale', g.id, t.id, {ticketId: ticket.id, reasonCode: ticket.reasonCode});
        }
        if (reviewExhausted()) {
          t.status = 'blocked';
          t.reason = 'Original review budget exhausted after approval changed';
        } else if (needsNewWorkerChecks) {
          const outOfAttempts =
            t.attempts >= t.spec.limits.attempts ||
            (this.c.store.spent(t.id).model ?? 0) >= t.spec.limits.modelCalls;
          t.status = outOfAttempts ? 'blocked' : 'queued';
          t.checkpoint = {...t.checkpoint, phase: 'attempt'};
          if (outOfAttempts)
            t.reason = 'Original attempt or request budget exhausted before required fresh checks';
        } else t.status = 'awaiting_review';
      }
      if (nextNativePermissions) {
        const exhausted =
          reviewExhausted() ||
          t.attempts >= t.spec.limits.attempts ||
          (this.c.store.spent(t.id).model ?? 0) >= t.spec.limits.modelCalls;
        t.status = exhausted ? 'blocked' : 'codex_ready';
        if (exhausted) t.reason = 'Approved generation retains exhausted original task limits';
      }
      this.c.store.put('task', t);
      this.c.emit('task.rebound', g.id, t.id, {goalVersion: t.goalVersion, hash: t.hash});
      return this.c.getTask(t.id);
    });
  }
  finalize(input, key) {
    const preview = this.c.store.get('goal', input.goalId),
      previewTasks = this.c.store.tasksForGoal(preview.id),
      requiresCombinedReview =
        !input.partial &&
        combinedReviewRequired(preview) &&
        !!preview.combined &&
        preview.manifest.project.checks.every(check =>
          preview.combined.checks?.some(receipt => receipt.id === check.id && receipt.passed),
        ) &&
        previewTasks.length >= 2 &&
        previewTasks.every(task => task.status === 'accepted' && task.integration?.commit);
    if (requiresCombinedReview && !this.c.reviewService.assertCombinedAccepted(preview)) {
      const status =
        preview.combinedReview?.verdict?.decision === 'revise'
          ? 'combined_review_revise'
          : 'awaiting_combined_review';
      const waitHash = digest({op: 'goal.finalize', ...input});
      this.c.store.tx(() => {
        const current = this.c.store.get('goal', preview.id),
          previous = current.combinedFinalizeWait;
        if (previous?.idempotencyKey === key && previous.inputHash !== waitHash)
          throw Error('Idempotency key conflict');
        current.combinedFinalizeWait = {idempotencyKey: key, inputHash: waitHash, status, at: this.c.now()};
        this.c.store.put('goal', current);
        if (previous?.status !== status || previous?.inputHash !== waitHash)
          this.c.emit('goal.finalize_waiting', current.id, null, {
            status,
            pieceKeys: current.combined?.pieceKeys ?? [],
          });
      });
      return {
        goalId: preview.id,
        status,
        subject: 'goal-combined',
        pieceKeys: preview.combined?.pieceKeys ?? preview.manifest.plan.pieces.map(piece => piece.key),
        combinedCommit: preview.combined?.commit ?? null,
        ticketId: preview.combinedReview?.ticketId ?? null,
        ...(status === 'combined_review_revise'
          ? {
              feedback: preview.combinedReview.verdict.feedback,
              findings: preview.combinedReview.verdict.findings,
            }
          : {}),
        resumeWithIdempotencyKey: key,
      };
    }
    return this.c.store.command(key, {op: 'goal.finalize', ...input}, () => {
      const g = this.c.store.get('goal', input.goalId);
      text(input.summary, 'summary', 12000);
      if (requiresCombinedReview && !g.combinedDelivery)
        throw Error('Deliver the accepted combined commit before finalizing');
      if (g.status === 'draft' || ['completed', 'partial'].includes(g.status))
        throw Error('Goal is not ready for finalization');
      const tasks = this.c.store.tasksForGoal(g.id);
      const emptyStopped = this.c.beta && g.status === 'stopped' && input.partial === true && !tasks.length;
      if (
        (!tasks.length && !emptyStopped) ||
        !quiescent(this.c, g.id, {finalizingPartial: input.partial === true})
      )
        throw Error('Goal has unfinished owners or no accepted work');
      if (isOvernightV2(g.manifest) && !input.partial && !overnightCompletionReady(this.c, g, tasks))
        throw Error(
          'Overnight v2 requires validated plan, independent reviews, integrations and full final suite',
        );
      const unfinished = tasks.filter(t => t.status !== 'accepted');
      if (unfinished.length && !input.partial)
        throw Error('Goal has unfinished tasks; accepted work is required');
      if (unfinished.some(t => ['queued', 'suspended', 'running', 'codex_ready'].includes(t.status)))
        throw Error('Stop unfinished work before partial finalization');
      // A split goal lands its pieces as one combined commit (R34).
      if (!input.partial && g.manifest.plan) {
        const integrated = tasks.filter(t => t.status === 'accepted' && t.integration?.commit);
        if (
          integrated.length >= 2 &&
          (!g.combined || !integrated.every(t => g.combined.taskIds.includes(t.id)))
        )
          throw Error('Combine the pieces into one commit before finalizing');
        if (
          g.combined &&
          (digest(g.combined.checkProof) !== g.combined.checkProofHash ||
            g.combined.checkProof?.tree !== g.combined.tree ||
            !g.manifest.project.checks.every(check =>
              g.combined.checks?.some(r => r.id === check.id && r.passed),
            ) ||
            !g.manifest.project.checks.every(check =>
              g.combined.checkReceipts?.some(r => r.id === check.id && r.passed && r.code === 0),
            ))
        )
          throw Error('The combined commit has not passed every approved check');
      }
      const spending = {model: this.c.store.spent(g.id).model ?? 0, search: 0, download: 0, codexReview: 0};
      for (const t of tasks)
        for (const [kind, n] of Object.entries(this.c.getTask(t.id).spent))
          spending[kind] = (spending[kind] ?? 0) + n;
      const receipt = {
        schema: 1,
        goalId: g.id,
        approvalHash: g.hash,
        goalVersion: g.version,
        mode: g.manifest.mode,
        capabilities: g.manifest.capabilities,
        environment: g.manifest.environment,
        deadline: g.deadline,
        finishedAt: this.c.now(),
        summary: input.summary,
        spending,
        nativeCodexUsage: 'host accounting; token totals unavailable',
        tasks: tasks.map(finalizedTaskReceipt),
        ...(g.combined ? {combined: g.combined} : {}),
        ...(this.c.reviewService.assertCombinedAccepted(g)
          ? {combinedReview: g.combinedReview.acceptance}
          : {}),
      };
      g.status = unfinished.length || emptyStopped ? 'partial' : 'completed';
      delete g.combinedFinalizeWait;
      g.receipt = receipt;
      g.receiptHash = digest(receipt);
      this.c.store.put('goal', g);
      this.c.emit('goal.finalized', g.id, null, {status: g.status, receiptHash: g.receiptHash});
      return {goalId: g.id, status: g.status, receipt, receiptHash: g.receiptHash};
    });
  }
}
