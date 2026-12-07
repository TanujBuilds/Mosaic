// @ts-check
import {isLoopbackProvider} from './worker-profile.mjs';
import {readOutcomeSnapshotFromDatabase} from './outcomes/snapshot.mjs';
import {buildScorecard, renderScorecard} from './outcomes/scorecard.mjs';

const KNOWN_MODELS = {kimi: 'moonshotai/kimi-k3.1-pro'};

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
}
