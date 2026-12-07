// @ts-check
import {
  currentSavedReview,
  currentSavedTask,
  hasDeliveryProject,
  savedBranch,
  savedDelivery,
  withDeliveryRecords,
} from './delivery-records.mjs';
import {stripVTControlCharacters} from 'node:util';
import {digest, identifier} from './contracts.mjs';
import {takeoversLeft} from './takeovers.mjs';
import {planSummary, widthLine} from './assignment-summary.mjs';

export function terminalText(value) {
  return stripVTControlCharacters(typeof value === 'object' ? '' : String(value ?? '')).replace(
    /[\p{Cc}\p{Cf}]/gu,
    ' ',
  );
}

export function integrationBinding(goal, task) {
  if (
    task.status !== 'ready_to_integrate' ||
    task.spec.kind !== 'coding' ||
    task.goalVersion !== goal.version ||
    !task.reviewed ||
    task.owner ||
    task.native?.writerActive ||
    !task.result ||
    !(
      task.reviewAcceptance ||
      task.feedback?.at(-1)?.decision === 'accept' ||
      task.legacyDecision?.decision === 'accept'
    )
  )
    return null;
  return digest({
    goalId: goal.id,
    goalHash: goal.hash,
    goalVersion: goal.version,
    taskId: task.id,
    taskHash: task.hash,
    result: task.result,
    native: task.native ?? null,
    review: task.reviewAcceptance ?? task.legacyDecision ?? task.feedback.at(-1),
  });
}

export function controlBinding(store, goal, task = null) {
  const seq = store.db
    .prepare("SELECT MAX(seq) AS seq FROM events WHERE goal_id=? AND type='work.control'")
    .get(goal.id).seq;
  return digest({
    goalId: goal.id,
    goalHash: goal.hash,
    version: goal.version,
    status: goal.status,
    seq,
    task: task
      ? {
          id: task.id,
          status: task.status,
          hash: task.hash,
          paused: !!task.pauseRequested,
          stopped: !!task.stopRequested,
        }
      : null,
  });
}

function hasControlIdentity(goal) {
  return (
    Number.isSafeInteger(goal.version) &&
    goal.version > 0 &&
    typeof goal.hash === 'string' &&
    /^[0-9a-f]{64}$/u.test(goal.hash)
  );
}

function inboxItem(kind, goal, task, detail, action = null, binding = null) {
  return {
    id: kind + '-' + (task?.id ?? goal.id),
    kind,
    goalId: goal.id,
    taskId: task?.id ?? null,
    title: terminalText(task?.spec.objective ?? goal.manifest.objective).slice(0, 240),
    detail: terminalText(detail).slice(0, 500),
    action,
    binding,
  };
}

function currentIntegration(c, goal, task) {
  // A saved candidate identity can outlive a deadline or an owner pause.
  try {
    c.liveTask(task);
  } catch (error) {
    return {reason: error.message};
  }
  const binding = integrationBinding(goal, task);
  if (binding && goal.manifest.reviewPolicy) c.reviewService.assertAccepted(task);
  return {binding};
}

// Preserve the receipt helpers used by existing CLI and handoff callers.
export {savedCommit, savedDelivery} from './delivery-records.mjs';

export function actionContext(c, {goalId, taskId}) {
  return withDeliveryRecords(c.store.db, records => readActionContext(c, goalId, taskId, records));
}

function readActionContext(c, goalId, taskId, records) {
  const goal = records.one('goal', goalId);
  const scope = {
    id: goal.id,
    hash: goal.hash,
    version: goal.version,
    status: goal.status,
    deadline: goal.deadline,
    objective: goal.manifest.objective,
    limits: goal.manifest.limits,
    controlBinding: hasControlIdentity(goal) ? controlBinding(c.store, goal) : null,
  };
  if (goal.status === 'draft') scope.manifest = goal.manifest;
  if (!taskId) return scope;
  const task = records.one('task', taskId);
  if (task.goalId !== goal.id) throw Error('Task belongs to a different goal.');
  const question = currentQuestion(goal, task);
  if (question) scope.question = {id: question.id, text: question.text};
  scope.taskObjective = task.spec.objective;
  scope.taskStatus = task.status;
  scope.taskDeadline = task.deadline;
  const delivery = hasDeliveryProject(goal) ? savedDelivery(goal, task) : null;
  if (delivery) scope.delivery = delivery;
  // A combined split goal reports its one combined commit instead of each piece.
  if (goal.combined && hasDeliveryProject(goal))
    scope.combinedDelivery = {branch: savedBranch(goal.combined.branch), commit: goal.combined.commit};
  if (task.status !== 'ready_to_integrate' && task.controlReturnStatus !== 'ready_to_integrate') return scope;
  const {binding, reason} = currentIntegration(c, goal, task);
  if (reason) scope.integrationUnavailable = reason;
  if (binding) {
    const {changes, newFiles, trackedPaths, diff} = task.result;
    const changedFiles = [
      ...new Set([
        ...(trackedPaths ?? []),
        ...[...(changes ?? []), ...(newFiles ?? [])].map(file => file.path),
      ]),
    ];
    scope.candidate = {
      binding,
      permissions: task.spec.permissions,
      base: task.native?.baseCommit ?? task.result.baseCommit,
      commit: task.native?.commit,
      changedFiles,
      ...(trackedPaths === undefined && diff ? {changedFilesComplete: false} : {}),
      checks: task.result.checks?.map(({id, passed, code}) => ({id, passed, code})),
      review: task.reviewAcceptance ?? task.legacyDecision ?? task.feedback?.at(-1),
    };
    // R24: the owner may ask for one more review while the approved plan has one left.
    if (goal.manifest.reviewPolicy && task.reviewAcceptance)
      scope.candidate.anotherReviewAvailable =
        task.reviews < task.spec.limits.reviews &&
        c.reviewService.budget(goal).remaining > 0 &&
        goal.integrationPending?.taskId !== task.id;
  }
  return scope;
}

const inboxTaskStatuses = new Set([
  'awaiting_user',
  'awaiting_supervisor',
  'awaiting_review',
  'awaiting_legacy_review',
  'ready_to_integrate',
  'blocked',
  'uncertain',
]);

function currentQuestion(goal, task) {
  if (!currentSavedTask(goal, task) || !['awaiting_user', 'awaiting_supervisor'].includes(task.status))
    return null;
  const question = Array.isArray(task.questions) ? task.questions.at(-1) : null;
  if (typeof question?.text !== 'string') return null;
  try {
    identifier(question.id, 'question ID');
  } catch {
    return null;
  }
  return question;
}

export function unresolvedQuestions(c, {goalId}) {
  return withDeliveryRecords(c.store.db, records => {
    const goals = new Map(),
      questions = [];
    const matches = task =>
      (goalId === undefined || task.goalId === goalId) &&
      ['awaiting_user', 'awaiting_supervisor'].includes(task.status);
    const where = {
      status: ['awaiting_user', 'awaiting_supervisor'],
      ...(goalId === undefined ? {} : {goalId}),
    };
    for (const task of records.matching('task', matches, {where})) {
      if (!goals.has(task.goalId)) goals.set(task.goalId, records.entry('goal', task.goalId)?.value);
      const question = currentQuestion(goals.get(task.goalId), task);
      if (question) questions.push({taskId: task.id, goalId: task.goalId, status: task.status, question});
    }
    return questions;
  });
}

function readInbox(c, records, goalId, actor, subjectId, itemId) {
  const scopedGoal = goalId === null ? null : records.entry('goal', goalId);
  if (goalId !== null && !scopedGoal) return {items: [], hasMore: false};
  const selected = (kind, matches, where) =>
    subjectId === null
      ? records.matching(kind, matches, {newest: true, positioned: true, where})
      : [records.entry(kind, subjectId, matches)];
  const visibleGoal = goal =>
    goal.status === 'draft' ||
    (['paused', 'stopped'].includes(goal.status) && (subjectId !== null || hasControlIdentity(goal)));
  const goalRows = scopedGoal
    ? [scopedGoal]
    : selected('goal', visibleGoal, {status: ['draft', 'paused', 'stopped']});
  const rows = [];
  for (const row of goalRows) {
    if (row && visibleGoal(row.value) && (subjectId === null || row.value.id === subjectId)) {
      rows.push({position: row.position, goal: row.value, task: null});
      if (rows.length === 51) break;
    }
  }
  const matches = task =>
    (goalId === null || task.goalId === goalId) &&
    inboxTaskStatuses.has(task.status) &&
    (actor === null || (task.executionActor ?? task.spec.actor) === actor);
  let taskCount = 0;
  const taskFilter = {status: [...inboxTaskStatuses], ...(goalId === null ? {} : {goalId})};
  for (const row of selected('task', matches, taskFilter)) {
    if (!row) continue;
    const task = row.value;
    const goal = (scopedGoal ?? records.entry('goal', task.goalId))?.value;
    if (
      !goal ||
      (['awaiting_review', 'awaiting_legacy_review'].includes(task.status) && !currentSavedReview(goal, task))
    )
      continue;
    // The ordinary inbox has no continuation. Ineligible history must not consume its visible slots.
    if (
      subjectId === null &&
      ['awaiting_user', 'awaiting_supervisor'].includes(task.status) &&
      !currentQuestion(goal, task)
    )
      continue;
    rows.push({position: row.position, goal, task});
    if (++taskCount === 51) break;
  }
  rows.sort((a, b) => b.position - a.position);
  const items = rows.slice(0, 50).map(row => renderInboxItem(c, row.goal, row.task));
  return {items: itemId ? items.filter(item => item.id === itemId) : items, hasMore: rows.length > 50};
}

function renderInboxItem(c, goal, task) {
  if (!task) {
    if (goal.status === 'draft') {
      const plan = planSummary(goal.manifest);
      return inboxItem(
        'approval',
        goal,
        null,
        plan
          ? 'Review the prepared goal, scope, limits and its split: ' +
              plan.pieces
                .map(
                  piece =>
                    `${piece.key} (${piece.worker}` +
                    (piece.skippedChecks ? `; skips ${piece.skippedChecks.join(', ')}` : '') +
                    ')',
                )
                .join(', ') +
              `. ${widthLine(plan.width)}.`
          : 'Review the prepared goal, scope and limits.',
        'activate',
        goal.hash,
      );
    }
    if (!hasControlIdentity(goal))
      return inboxItem('control', goal, null, 'Saved resume information is unavailable.');
    return inboxItem(
      'control',
      goal,
      null,
      'Goal is ' + goal.status + '. Resume within its original limits.',
      'resume',
      controlBinding(c.store, goal),
    );
  }
  if (['awaiting_user', 'awaiting_supervisor'].includes(task.status)) {
    const question = currentQuestion(goal, task);
    return inboxItem(
      'question',
      goal,
      task,
      question?.text ?? 'Question unavailable.',
      question ? 'answer' : null,
      question?.id ?? null,
    );
  }
  if (task.status === 'ready_to_integrate') {
    let current;
    try {
      current = currentIntegration(c, goal, task);
    } catch (error) {
      current = {reason: error.message};
    }
    const binding = current.binding ?? null;
    return inboxItem(
      'integration',
      goal,
      task,
      binding
        ? 'Reviewed candidate is ready for protected integration.'
        : (current.reason ?? 'Coordinator integration pending.'),
      binding ? 'integrate' : null,
      binding,
    );
  }
  if (['awaiting_review', 'awaiting_legacy_review'].includes(task.status)) {
    const reviewer = goal.manifest.reviewPolicy;
    return inboxItem(
      'review',
      goal,
      task,
      reviewer?.source === 'api'
        ? 'Waiting for the assigned API reviewer.'
        : reviewer?.source === 'host'
          ? 'Continue review in ' + reviewer.hostId + '.'
          : 'Continue with the assigned reviewer.',
    );
  }
  return inboxItem(
    'blocker',
    goal,
    task,
    task.status === 'uncertain'
      ? 'Execution ownership is uncertain. Inspect saved evidence before recovery.'
      : canTakeOver(goal, task) && takeoversLeft(c.store, goal) > 0
        ? 'The worker is stuck. Your coding app can take over its saved work with the same approved plan and review.'
        : 'Work is blocked. Inspect the saved task evidence.',
  );
}

// A stuck worker's coding task that the coding app may take over (R25): the
// approved mode includes the coding app, and the work is not already native.
function canTakeOver(goal, task) {
  return (
    task.status === 'blocked' &&
    task.spec.kind === 'coding' &&
    task.spec.actor === 'deepseek' &&
    !task.owner &&
    !task.native &&
    goal.manifest.mode?.actors?.includes('codex') === true
  );
}

export function ownerInbox(c, {goalId = null, actor = null, itemId = null} = {}) {
  if (goalId !== null) identifier(goalId, 'goal ID');
  const selected = itemId?.match(
    /^(approval|control|question|review|integration|blocker|combined-review)-(.+)$/u,
  );
  if (itemId !== null && !selected) throw Error('Invalid inbox item ID.');
  const subjectId = selected ? identifier(selected[2], 'item subject ID') : null;
  const result = withDeliveryRecords(c.store.db, records =>
    readInbox(c, records, goalId, actor, subjectId, itemId),
  );
  const combined = c.store
    .all('goal')
    .filter(
      goal =>
        (!goalId || goal.id === goalId) &&
        (!selected || selected[1] !== 'combined-review' || goal.id === subjectId) &&
        goal.combined &&
        goal.manifest.reviewPolicy &&
        !['completed', 'partial'].includes(goal.status) &&
        !c.reviewService.assertCombinedAccepted(goal),
    )
    .map(goal => {
      const ticket = c.store
        .all('review_ticket')
        .findLast(row => row.goalId === goal.id && row.subject === 'goal-combined');
      const policy = goal.manifest.reviewPolicy,
        checks = (goal.combined.checkReceipts ?? []).map(check => ({
          id: check.id,
          passed: check.passed,
          code: check.code,
          stdout: (check.stdout ?? '').slice(0, 4096),
          stderr: (check.stderr ?? '').slice(0, 4096),
        })),
        currentCandidateHash = digest({
          goalId: goal.id,
          approvalHash: goal.hash,
          version: goal.version,
          combined: goal.combined,
          pieceKeys: goal.combined.pieceKeys,
          taskIds: goal.combined.taskIds,
        }),
        bindingStale =
          ['reserved', 'completed'].includes(ticket?.status) &&
          (ticket.binding.candidateHash !== currentCandidateHash ||
            ticket.binding.checksHash !== digest(checks) ||
            ticket.binding.goalHash !== goal.hash ||
            ticket.binding.goalVersion !== goal.version ||
            ticket.binding.reviewPolicyHash !== goal.manifest.reviewPolicyHash);
      const stale = ticket?.status === 'stale' || bindingStale;
      const revise =
        !stale &&
        goal.combinedReview?.verdict?.decision === 'revise' &&
        goal.combinedReview.ticketId === ticket?.id;
      return {
        id: 'combined-review-' + goal.id,
        kind: 'combined-review',
        goalId: goal.id,
        title: 'Review the combined change',
        detail: stale
          ? 'The saved combined review ticket is stale.'
          : revise
            ? 'The combined review asked for changes. Repair the implicated piece, then recombine.'
            : policy.source === 'host'
              ? `Continue review in ${policy.hostId}.`
              : 'Continue review with the approved API reviewer.',
        action: revise ? null : 'pull',
        binding: ticket?.binding ?? null,
        pieceKeys: goal.combined.pieceKeys ?? [],
        disclosure: ticket?.reservation?.disclosure ?? {
          recipient:
            policy.source === 'host'
              ? {source: 'host', hostId: policy.hostId, mayUseCloudService: true}
              : {source: 'api', model: policy.reviewer.model, baseUrl: policy.reviewer.baseUrl},
          files: goal.combined.reviewFiles ?? [],
          checks: (goal.combined.checkReceipts ?? []).map(check => ({
            id: check.id,
            stdoutCharacters: (check.stdout ?? '').length,
            stderrCharacters: (check.stderr ?? '').length,
          })),
        },
        ticketId: ticket?.status === 'reserved' && !bindingStale ? ticket.id : null,
        staleTicketId: stale ? ticket.id : null,
        status: stale ? 'stale' : revise ? 'revise' : 'awaiting_review',
      };
    });
  if (itemId)
    return combined.find(item => item.id === itemId)
      ? {items: [combined.find(item => item.id === itemId)], hasMore: false}
      : result;
  return {...result, items: [...combined, ...result.items].slice(0, 50)};
}

// A terminal summary should remain readable even if a candidate saved a large patch.
export function ownerGoalView(c, goalId) {
  return withDeliveryRecords(c.store.db, records =>
    readOwnerGoalView(c, identifier(goalId, 'goal ID'), records),
  );
}

function readOwnerGoalView(c, goalId, records) {
  const goal = records.one('goal', goalId);
  const {mode, limits, project, providerPolicy, environment, objective} = goal.manifest;
  const worker = Array.isArray(providerPolicy?.workers)
    ? providerPolicy.workers.find(item => item?.id === providerPolicy.defaultWorkerId)
    : null;
  const maxScopeBytes = 128 * 1024;
  const projectChecks = Array.isArray(project?.checks)
    ? project.checks.filter(check => typeof check?.id === 'string')
    : [];
  const checks = projectChecks.map(check => check.id);
  const stringPaths = paths => Array.isArray(paths) && paths.every(value => typeof value === 'string');
  const scopeComplete =
    stringPaths(project?.readPaths) &&
    stringPaths(project?.writePaths) &&
    Array.isArray(project?.checks) &&
    Buffer.byteLength(JSON.stringify([project.readPaths, project.writePaths, checks])) <= maxScopeBytes;
  const selected = [];
  for (const task of records.matching('task', task => task.goalId === goal.id, {where: {goalId: goal.id}})) {
    selected.push(task);
    if (selected.length === 101) break;
  }
  const visible = selected.slice(0, 100);
  const wanted = new Set(visible.map(task => task.id));
  const operations = new Map();
  if (wanted.size) {
    for (const operation of records.matching(
      'operation',
      op => op.name === 'task_integrate' && wanted.has(op.taskId),
      {newest: true, where: {taskId: [...wanted]}},
    )) {
      operations.set(operation.taskId, {id: operation.id, status: operation.status});
      wanted.delete(operation.taskId);
      if (!wanted.size) break;
    }
  }
  const bound = hasDeliveryProject(goal);
  const tasks = visible.map(task => {
    const {id} = task,
      operation = operations.get(id);
    const receipt = bound ? savedDelivery(goal, task) : null;
    return {
      id,
      status: task.status,
      priority: task.priority,
      deadline: task.deadline,
      spent: c.getTask(id).spent,
      reason: terminalText(task.reason ?? '').slice(0, 500),
      spec: {
        objective: terminalText(task.spec.objective).slice(0, 500),
        kind: task.spec.kind,
        priority: task.spec.priority,
        dependsOn: task.spec.dependsOn,
        limits: task.spec.limits,
      },
      candidateCommit: task.native?.commit ?? task.result?.candidate?.commit ?? null,
      integration: receipt?.branch ? receipt : receipt ? {commit: receipt.commit} : null,
      ...(operation ? {lastIntegrationOperation: operation} : {}),
    };
  });
  const checkSuggestions = projectChecks
    .filter(check => !Object.hasOwn(check, 'env') && /^[a-z0-9-]{1,120}$/u.test(check.id))
    .slice(0, 50)
    .map(check => ({id: check.id, definitionHash: digest(check)}));
  return {
    id: goal.id,
    status: goal.status,
    hash: goal.hash,
    version: goal.version,
    deadline: goal.deadline,
    manifest: {
      mode,
      limits,
      environment,
      objective: terminalText(objective).slice(0, 500),
      workerDefault: worker ? {id: worker.id, revision: worker.revision, profileHash: digest(worker)} : null,
      project: project
        ? {
            repo: project.repo,
            ...(project.originRepo ? {originRepo: project.originRepo} : {}),
            scopeComplete,
            checkSuggestions,
            ...(scopeComplete ? {readPaths: project.readPaths, writePaths: project.writePaths, checks} : {}),
          }
        : null,
    },
    ...(goal.manifest.reviewPolicy ? {reviewBudget: c.reviewService.budget(goal)} : {}),
    tasks,
    overflow: selected.length > 100,
  };
}
