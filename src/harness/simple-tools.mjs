// @ts-check
import {isLoopbackProvider} from './worker-profile.mjs';
import {readOutcomeSnapshotFromDatabase} from './outcomes/snapshot.mjs';
import {buildScorecard, renderScorecard} from './outcomes/scorecard.mjs';
import {unresolvedQuestions} from './owner-inbox.mjs';
import {goalDeliveryResult} from './delivery-records.mjs';
import {terminalTaskStatuses} from './store.mjs';

const KNOWN_MODELS = {kimi: 'moonshotai/kimi-k3.1-pro'};

// status/result answer with a plain miss for a goal that does not exist. The
// store raises "Unknown goal"; the delivery-record readers raise "Saved goal…".
function isUnknownGoal(error) {
  const message = String(error?.message ?? '');
  return message.startsWith('Unknown goal') || message.startsWith('Saved goal identity');
}

const STATE_TEXT = {
  draft: 'Draft, waiting for approval.',
  running: 'Work in progress.',
  waiting_on_you: 'Waiting for your answer.',
  done: 'Finished.',
  stopped: 'Stopped.',
  failed: 'Failed.',
};
const NEED_TEXT = {
  approve: 'Approve the goal to start work.',
  answer: 'Answer the open question.',
  start_piece: 'Start the ready coding piece.',
  merge: 'Merge the reviewed candidate.',
};

// Map a saved goal to the plain state word the owner sees. Goal status drives
// it; an open question outranks "running" because the owner has to act first.
function stateWord(goal, tasks, questions) {
  const status = goal.status;
  if (status === 'draft' || status === 'prepared') return 'draft';
  if (status === 'completed' || status === 'partial') return 'done';
  if (status === 'stopped') return 'stopped';
  if (questions.length > 0) return 'waiting_on_you';
  if (status === 'active') return 'running';
  if (status === 'paused') return 'stopped';
  return status;
}

// The single highest-priority thing the owner should do next, or null. Order:
// approve a draft, answer a question, start a ready codex piece, merge a candidate.
function needsWord(goal, tasks, questions) {
  if (goal.status === 'draft' || goal.status === 'prepared') return 'approve';
  if (questions.length > 0) return 'answer';
  const piece = tasks.find(
    task => task.spec?.actor === 'codex' && !task.startedAt && task.status === 'codex_ready',
  );
  if (piece) return 'start_piece';
  const candidate = tasks.find(task => task.status === 'ready_to_integrate');
  if (candidate) return 'merge';
  return null;
}

function statusItem(goal, tasks, questions) {
  const state = stateWord(goal, tasks, questions);
  const needs = needsWord(goal, tasks, questions);
  const done = tasks.filter(task => terminalTaskStatuses.includes(task.status)).length;
  const objective = typeof goal.objective === 'string' ? goal.objective.slice(0, 120) : '';
  const text = (objective ? objective + ' — ' : '') + (STATE_TEXT[state] ?? state);
  return {goalId: goal.id, state, done, total: tasks.length, needs, text};
}

function statusTool(c, input) {
  const goalId = input?.goalId;
  if (goalId !== undefined && goalId !== null && goalId !== '') {
    let goal;
    try {
      goal = c.store.get('goal', goalId);
    } catch (error) {
      if (isUnknownGoal(error)) return {state: 'unknown', text: 'No such job'};
      throw error;
    }
    const tasks = c.store.tasksForGoal(goalId);
    const questions = unresolvedQuestions(c, {goalId});
    const item = statusItem(goal, tasks, questions);
    return {items: [item], text: item.text};
  }
  const summaries = c.goalSummaries();
  const items = summaries.goals.slice(0, 10).map(goal => {
    const tasks = c.store.tasksForGoal(goal.id);
    const questions = unresolvedQuestions(c, {goalId: goal.id});
    return statusItem(goal, tasks, questions);
  });
  return {
    items,
    text: items.length ? `${items.length} job${items.length === 1 ? '' : 's'}.` : 'No jobs yet.',
  };
}

function changeEntry(task) {
  const result = task.result ?? {};
  const tracked = Array.isArray(result.trackedPaths) ? result.trackedPaths.length : 0;
  const added = Array.isArray(result.newFiles) ? result.newFiles.length : 0;
  const summary =
    typeof result.workerSummary === 'string'
      ? result.workerSummary.slice(0, 300)
      : typeof result.summary === 'string'
        ? result.summary.slice(0, 300)
        : '';
  return {task: task.sequence, files: tracked + added, summary};
}

function lastCheckState(c, taskId) {
  const event = c.store.db
    .prepare(
      "SELECT type FROM events WHERE task_id=? AND type IN ('coding.checks.passed','coding.checks.failed') ORDER BY seq DESC LIMIT 1",
    )
    .get(taskId);
  if (!event) return 'none';
  return event.type === 'coding.checks.passed' ? 'passed' : 'failed';
}

function lastReviewDecision(c, taskId) {
  const event = c.store.db
    .prepare("SELECT data FROM events WHERE task_id=? AND type='task.reviewed' ORDER BY seq DESC LIMIT 1")
    .get(taskId);
  if (!event) return 'none';
  let data = null;
  try {
    data = JSON.parse(event.data);
  } catch {}
  const decision = data?.decision;
  if (decision === 'accept') return 'accepted';
  return typeof decision === 'string' && decision ? decision.slice(0, 40) : 'none';
}

function resultTool(c, input) {
  const goalId = input?.goalId;
  try {
    // goalDeliveryResult keeps only validated branch+commit receipts for a
    // canonical delivery project; anything else has its integration removed.
    const delivery = goalDeliveryResult(c.store.db, goalId);
    const tasks = c.store.tasksForGoal(goalId);
    const questions = unresolvedQuestions(c, {goalId});
    const state = stateWord({status: delivery.status}, tasks, questions);
    const delivered = delivery.tasks.filter(task => task.integration?.commit);
    const changes = delivered.map(task => changeEntry(task));
    const latest = delivered.length ? delivered[delivered.length - 1] : null;
    const checks = latest ? lastCheckState(c, latest.id) : 'none';
    const review = latest ? lastReviewDecision(c, latest.id) : 'none';
    const branch = latest?.integration.branch ?? null;
    const commit = latest?.integration.commit ?? null;
    // A reviewed candidate with no integration receipt still needs the owner to land it.
    const candidate = tasks.some(task => task.status === 'ready_to_integrate');
    const mergeNeeds = candidate ? 'owner' : 'none';
    const text = candidate
      ? 'A candidate is ready. Read owner_action_context, confirm it with the owner, then call task_integrate. Nothing is merged here.'
      : commit
        ? `Delivered at ${commit.slice(0, 12)}. Nothing pending merge.`
        : 'No delivered work yet.';
    return {goalId: delivery.id, state, changes, checks, review, branch, commit, mergeNeeds, text};
  } catch (error) {
    if (isUnknownGoal(error)) return {state: 'unknown', text: 'No such job'};
    throw error;
  }
}

function workerRows(c) {
  const policy = c.configuredPolicies?.providerPolicy;
  if (!policy?.workers) return [];
  return policy.workers.map(w => {
    let host = '';
    try {
      host = new URL(w.baseUrl).host;
    } catch {}
    return {
      id: w.id,
      name: w.displayName ?? w.id,
      model: w.model ?? null,
      host,
      where: isLoopbackProvider(w.baseUrl) ? 'local' : 'hosted',
      roles: Array.isArray(w.roles) ? w.roles : [],
      slots: w.concurrency ?? 1,
      default: policy.defaultWorkerId === w.id,
      planner: policy.plannerWorkerId === w.id,
      needsKey: !isLoopbackProvider(w.baseUrl),
    };
  });
}

function openrouterInfo(rows) {
  const worker = rows.find(r => r.host.endsWith('openrouter.ai'));
  return {
    configured: !!worker,
    workerId: worker?.id ?? null,
    known: KNOWN_MODELS,
  };
}

function historyView(c, input) {
  const view = input?.view ?? 'runs';
  const limit = Math.max(1, Math.min(50, Number(input?.limit) || 10));

  if (view === 'scorecard') {
    const scope = {};
    if (input?.goalId) scope.goalId = input.goalId;
    const snapshot = readOutcomeSnapshotFromDatabase(c.store.db, scope);
    const scorecard = buildScorecard(snapshot);
    return {view, scorecard, text: renderScorecard(scorecard)};
  }

  if (view === 'runs') {
    const summaries = c.goalSummaries();
    const goals = summaries.goals.slice(0, limit);
    return {
      view,
      rows: goals.map(g => ({
        goalId: g.id,
        status: g.status,
        objective: typeof g.objective === 'string' ? g.objective.slice(0, 300) : null,
        activatedAt: g.activatedAt ?? null,
      })),
      text: `${goals.length} goal${goals.length === 1 ? '' : 's'}.`,
    };
  }

  if (view === 'workers') {
    const rows = workerRows(c);
    const snapshot = readOutcomeSnapshotFromDatabase(c.store.db, {});
    const scorecard = buildScorecard(snapshot);
    const counts = new Map();
    for (const job of scorecard.jobs) {
      if (!job.workerId) continue;
      counts.set(job.workerId, (counts.get(job.workerId) ?? 0) + 1);
    }
    return {
      view,
      rows: rows.map(r => ({
        id: r.id,
        name: r.name,
        jobs: counts.get(r.id) ?? 0,
      })),
      text: `${rows.length} worker${rows.length === 1 ? '' : 's'} configured.`,
    };
  }

  if (view === 'task') {
    const task = input?.task;
    if (task === undefined || task === null) return {view, rows: [], text: 'No task specified.'};

    const taskNum = typeof task === 'number' ? task : Number(task);
    const allTasks = c.store.all('task');
    let found = null;
    if (Number.isSafeInteger(taskNum)) {
      found = allTasks.find(t => t.sequence === taskNum) ?? null;
    } else if (typeof task === 'string') {
      found = allTasks.find(t => t.id === task) ?? null;
    }

    if (!found) return {view, rows: [], text: `No task #${task}`};

    const truncate = s => (typeof s === 'string' ? s.slice(0, 300) : null);

    const events = c.store.db
      .prepare(
        "SELECT type,data FROM events WHERE task_id=? AND type IN ('coding.checks.failed','checks.failed','task.reviewed','attempt.protocol_failed','task.taken_over') ORDER BY seq DESC LIMIT 20",
      )
      .all(found.id)
      .map(e => {
        let data = null;
        try {
          data = JSON.parse(e.data);
        } catch {}
        return {type: e.type, data};
      });

    const reason = truncate(found.reason) ?? null;
    const failedChecks = events
      .filter(e => e.type === 'checks.failed' || e.type === 'coding.checks.failed')
      .map(e => truncate(e.data?.checkId ?? e.data?.id ?? e.type));
    const lastReview = events.find(e => e.type === 'task.reviewed')?.data?.decision ?? null;
    const attempts = Number.isSafeInteger(found.attempts) ? found.attempts : null;
    const takenOver = events.some(e => e.type === 'task.taken_over');

    return {
      view,
      rows: [
        {
          task: found.id,
          status: truncate(found.status) ?? null,
          reason,
          failedChecks: failedChecks.filter(Boolean),
          lastReview: truncate(lastReview) ?? null,
          attempts,
          takenOver,
        },
      ],
      text: reason ? `Task ${found.id}: ${reason}` : `Task ${found.id}: no failure reason recorded.`,
    };
  }

  return {view, rows: [], text: `Unknown view: ${view}`};
}

export function registerSimpleTools({add, c, config, dispatcher}) {
  add(
    'workers',
    'List configured workers with id, model, host, roles, concurrency and whether they are default or planner.',
    {},
    [],
    false,
    () => {
      const rows = workerRows(c);
      const openrouter = openrouterInfo(rows);
      return {
        workers: rows,
        maxParallel: c.configuredPolicies?.providerPolicy?.maxConcurrentTasks ?? 1,
        openrouter,
        text:
          `${rows.length} worker${rows.length === 1 ? '' : 's'} configured.` +
          (openrouter.configured
            ? ` OpenRouter worker ${openrouter.workerId} is available.`
            : ' No OpenRouter worker configured.'),
      };
    },
  );

  add(
    'history',
    'Return past goals, tasks, worker counts or the scorecard. Use view scorecard for a summary to show the owner.',
    {
      view: {type: 'string', maxLength: 20, description: 'workers, runs, task or scorecard'},
      task: {type: 'string', maxLength: 200},
      goalId: {type: 'string', maxLength: 200},
      limit: {type: 'integer', minimum: 1, maximum: 50},
    },
    [],
    false,
    input => historyView(c, input),
  );

  add(
    'status',
    'Show job progress: state, task counts and the next action needed. Omit goalId to list up to ten jobs.',
    {
      goalId: {type: 'string', maxLength: 120, description: 'Job to inspect; omit to list jobs.'},
    },
    [],
    false,
    input => statusTool(c, input),
  );

  add(
    'result',
    'Show a job result: changes, checks, review, commit and whether the owner must merge. Never merges.',
    {
      goalId: {type: 'string', maxLength: 120, description: 'Job to report.'},
    },
    ['goalId'],
    false,
    input => resultTool(c, input),
  );
}
