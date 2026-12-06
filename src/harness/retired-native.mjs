// @ts-check
import {isDeepStrictEqual} from 'node:util';
import {digest} from './contracts.mjs';
import {savedCandidateIdentity} from './review/evidence.mjs';

export function reviewedNativeRejection(task) {
  const status = task.status === 'stopped' ? task.controlReturnStatus : task.status;
  return (
    ['blocked', 'codex_ready'].includes(status) &&
    task.native?.layout === 'candidate_v1' &&
    task.native.writerActive === false &&
    task.native.status === 'revision_requested' &&
    task.result &&
    task.reviewed === true &&
    task.feedback?.at(-1)?.decision === 'revise' &&
    !task.reviewWait
  );
}

export function hasPendingReview(c, goal) {
  // A saved draft can restore its exact version and hash. A lower version can
  // also create new approvals. At the lowest reachable version the hash matters.
  return !!c.store.db
    .prepare(
      `
  WITH drafts AS (
   SELECT CASE WHEN json_type(data,'$.version')='integer' THEN json_extract(data,'$.version') ELSE 0 END AS version,
          CASE WHEN json_type(data,'$.hash')='text' THEN nullif(json_extract(data,'$.hash'),'') END AS hash
   FROM records WHERE kind='goal_revision' AND json_extract(data,'$.goalId')=$goal AND json_extract(data,'$.status')='draft'
  ), tickets AS (
   SELECT id,data,json_extract(data,'$.binding.goalVersion') AS version,json_extract(data,'$.binding.goalHash') AS hash
   FROM records WHERE kind='review_ticket' AND json_extract(data,'$.goalId')=$goal AND json_extract(data,'$.status')='reserved'
  )
  SELECT 1 FROM tickets ticket
  WHERE (json_type(ticket.data,'$.expiresAt') IS NOT 'integer' OR json_extract(ticket.data,'$.expiresAt')>$now)
    AND NOT (json_extract(ticket.data,'$.binding.goalId') IS $goal
      AND json_type(ticket.data,'$.binding.goalVersion') IS 'integer' AND ticket.version BETWEEN 1 AND $version
      AND typeof(ticket.hash)='text' AND length(ticket.hash)>0
      AND NOT (ticket.version=$version AND ticket.hash=$hash)
      AND NOT EXISTS (SELECT 1 FROM drafts WHERE drafts.version<ticket.version
        OR (drafts.version=ticket.version AND (drafts.hash IS NULL OR drafts.hash=ticket.hash))))
    AND NOT EXISTS (
     SELECT 1 FROM requests request JOIN records task ON task.kind='task' AND task.id=request.task_id
     WHERE json_extract(ticket.data,'$.reviewer.source')='api'
       AND request.kind='apiReview' AND request.id=json_extract(ticket.data,'$.requestId')
       AND request.task_id=json_extract(ticket.data,'$.taskId')
       AND (request.status='failed' OR (request.status='completed'
         AND json_extract(task.data,'$.reviewWait.ticketId')=ticket.id
         AND json_extract(task.data,'$.reviewWait.requestId')=request.id
         AND json_extract(task.data,'$.reviewWait.source')='api'
         AND json_extract(task.data,'$.reviewWait.reasonCode')='invalid_response'))
    ) LIMIT 1`,
    )
    .get({$goal: goal.id, $version: goal.version, $hash: goal.hash, $now: c.now()});
}

// Capacity snapshots read tasks per goal on demand (R30). Hand-built
// snapshots in tests may carry only a full `tasks` list.
export const snapshotTasksOf = (snapshot, goalId) =>
  snapshot.tasksOf ? snapshot.tasksOf(goalId) : snapshot.tasks.filter(t => t.goalId === goalId);
export const snapshotHasTask = (snapshot, id) =>
  snapshot.hasTask ? snapshot.hasTask(id) : snapshot.tasks.some(t => t.id === id);

export function predecessorRequestHeld(goalId, tasks, snapshot) {
  return snapshot.requests.some(
    request =>
      request.task_id === goalId ||
      tasks.some(task => task.id === request.task_id) ||
      (!snapshot.goals.some(goal => goal.id === request.task_id) &&
        !snapshotHasTask(snapshot, request.task_id)),
  );
}

export function readRetirementReview(c, goal, ticketId) {
  // Check other reviewers only on overlapping terminal work. Ordinary scheduler
  // polls need neither historical review packets nor a scan of their contents.
  const reserved = c.store.db
    .prepare(
      `SELECT DISTINCT kind FROM records WHERE kind IN ('reviewer','review_ticket')
  AND json_extract(data,'$.status')='reserved' AND json_extract(data,'$.goalId')=?`,
    )
    .all(goal.id);
  if (reserved.some(row => row.kind === 'reviewer') || (reserved.length && hasPendingReview(c, goal)))
    return null;
  return c.store.maybe('review_ticket', ticketId);
}

const closedStatuses = new Set(['accepted', 'partial', 'failed', 'cancelled', 'stopped', 'blocked']);
export const deadlineReachedReason = 'Original deadline reached; saved evidence retained';
// Earlier releases let the deadline sweep settle an idle stopped or blocked
// task after its goal was finalized. Only the status and reason changed; every
// other receipt field must still match exactly.
function expiredAfterClosure(row, task) {
  return (
    ['stopped', 'blocked'].includes(row?.status) &&
    task.status === 'partial' &&
    task.reason === deadlineReachedReason &&
    task.executionActor !== 'codex'
  );
}
export function finalizedTaskReceipt(task) {
  return {
    id: task.id,
    hash: task.hash,
    status: task.status,
    goalVersion: task.goalVersion,
    attempts: task.attempts,
    reviews: task.reviews,
    deadline: task.deadline,
    resultHash: digest(task.result),
    integration: task.integration ?? null,
    memory: (task.memory ?? []).map(({id, version, recipeHash}) => ({id, version, recipeHash})),
  };
}

export function finalizedTaskSetMatches(goal, tasks) {
  const receipt = goal.receipt;
  if (
    !receipt ||
    receipt.goalId !== goal.id ||
    receipt.goalVersion !== goal.version ||
    receipt.approvalHash !== goal.hash ||
    goal.hash !== digest(goal.manifest) ||
    goal.receiptHash !== digest(receipt) ||
    !Array.isArray(receipt.tasks) ||
    receipt.tasks.length !== tasks.length
  )
    return false;
  const saved = new Map(receipt.tasks.map(row => [row?.id, row]));
  if (saved.size !== tasks.length) return false;
  return tasks.every(task => {
    const row = saved.get(task.id);
    if (
      !row ||
      !closedStatuses.has(task.status) ||
      task.owner ||
      task.native?.writerActive ||
      !task.spec ||
      task.hash !== digest(task.spec) ||
      task.result === undefined ||
      (task.memory != null && (!Array.isArray(task.memory) || task.memory.some(entry => !entry)))
    )
      return false;
    const expected = finalizedTaskReceipt(task);
    if (expiredAfterClosure(row, task)) expected.status = row.status;
    return Object.keys(expected).every(
      key => Object.hasOwn(row, key) && isDeepStrictEqual(row[key], expected[key]),
    );
  });
}

export function retiredNativeScope(goal, task, snapshot) {
  if (
    goal.status !== 'partial' ||
    task.executionActor !== 'codex' ||
    task.integration ||
    !['blocked', 'stopped'].includes(task.status) ||
    !reviewedNativeRejection(task) ||
    task.goalVersion !== goal.version ||
    goal.integrationOwner ||
    goal.integrationPending
  )
    return false;
  if (![snapshot.requests, snapshot.planning, snapshot.executionOwners].every(Array.isArray)) return false;
  const tasks = snapshotTasksOf(snapshot, goal.id);
  if (
    predecessorRequestHeld(goal.id, tasks, snapshot) ||
    snapshot.planning.some(entry => entry.goalId === goal.id) ||
    snapshot.executionOwners.some(
      owner => owner.goalId === goal.id || tasks.some(other => other.id === owner.taskId),
    )
  )
    return false;
  // A historical unbound review gives no independent identity for the rejected
  // commit. Retain its scope until the same checked generation can be proved.
  const ticketId = task.feedback.at(-1).ticketId;
  if (
    typeof ticketId !== 'string' ||
    !Number.isFinite(task.startedAt) ||
    !/^[a-f0-9]{40}$/.test(task.native.commit) ||
    !/^[a-f0-9]{40}$/.test(task.native.baseCommit) ||
    !Number.isSafeInteger(task.native.round)
  )
    return false;
  const ticket = snapshot.readRetirementReview?.(goal, ticketId);
  return (
    !!ticket &&
    ticket.id === ticketId &&
    ticket.status === 'completed' &&
    ticket.verdict?.decision === 'revise' &&
    ticket.result?.startedAt === task.startedAt &&
    ticket.verdictHash === digest(ticket.verdict) &&
    ticket.goalId === goal.id &&
    ticket.taskId === task.id &&
    ticket.binding?.goalId === goal.id &&
    ticket.binding.taskId === task.id &&
    ticket.binding.goalHash === goal.hash &&
    ticket.binding.goalVersion === goal.version &&
    ticket.binding.reviewPolicyHash === goal.manifest.reviewPolicyHash &&
    !!ticket.savedCandidateIdentity &&
    digest(ticket.savedCandidateIdentity) === digest(savedCandidateIdentity(task))
  );
}
