// @ts-check
import {isLoopbackProvider} from './worker-profile.mjs';
import {readOutcomeSnapshotFromDatabase} from './outcomes/snapshot.mjs';
import {buildScorecard, renderScorecard} from './outcomes/scorecard.mjs';
import {unresolvedQuestions} from './owner-inbox.mjs';
import {goalDeliveryResult} from './delivery-records.mjs';
import {terminalTaskStatuses} from './store.mjs';
import {prepareAssignment} from './assignment-intake.mjs';
import {digest} from './contracts.mjs';

const KNOWN_MODELS = {kimi: 'moonshotai/kimi-k3.1-pro'};
// A worker field may carry a model id ("vendor/model") instead of a name.
const MODEL_ID_RE = /^[a-z0-9][\w.-]*\/[\w.:-]+$/i;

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
  blocked: 'Blocked; it needs you to look.',
  done: 'Finished.',
  partial: 'Ended with some tasks unfinished.',
  paused: 'Paused; it can resume.',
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
  if (status === 'draft') return 'draft';
  if (status === 'completed') return 'done';
  if (status === 'partial' || status === 'stopped') return status;
  if (questions.length > 0) return 'waiting_on_you';
  if (status === 'active' && stuck(tasks)) return 'blocked';
  if (status === 'active') return 'running';
  if (status === 'paused') return 'paused';
  return status;
}

// Stuck means nothing can move without the owner: at least one task is
// blocked and every other task has finished or waits to be merged. A blocked
// task keeps its goal active, so without this the job would read as working.
function stuck(tasks) {
  return (
    tasks.some(task => task.status === 'blocked') &&
    tasks.every(
      task =>
        task.status === 'blocked' ||
        task.status === 'ready_to_integrate' ||
        terminalTaskStatuses.includes(task.status),
    )
  );
}

// The saved reason the first blocked task gave, as one short line.
function blockedText(tasks) {
  const reason = tasks.find(task => task.status === 'blocked')?.reason;
  const line = typeof reason === 'string' ? oneLine(reason, 200) : '';
  return line ? `Blocked: ${line}` : STATE_TEXT.blocked;
}

// The single highest-priority thing the owner should do next, or null. Order:
// approve a draft, answer a question, start a ready codex piece, merge a candidate.
function needsWord(goal, tasks, questions) {
  if (goal.status === 'draft') return 'approve';
  if (questions.length > 0) return 'answer';
  const piece = tasks.find(
    task => task.spec?.actor === 'codex' && !task.startedAt && task.status === 'codex_ready',
  );
  if (piece) return 'start_piece';
  const candidate = tasks.find(task => task.status === 'ready_to_integrate');
  if (candidate) return 'merge';
  return null;
}

// Settled means nothing is still running: every task has finished or is waiting
// for the owner to merge. That is the "done" signal. It is not approval to merge.
function settled(tasks) {
  return (
    tasks.length > 0 &&
    tasks.every(task => terminalTaskStatuses.includes(task.status) || task.status === 'ready_to_integrate')
  );
}

function signalFor(state, needs, tasks) {
  if (needs === 'approve' || needs === 'answer' || needs === 'start_piece') return 'needs_you';
  if (state === 'partial' || state === 'stopped' || state === 'failed' || state === 'paused') return state;
  if (state === 'done' || settled(tasks)) return 'done';
  if (state === 'waiting_on_you' || state === 'blocked') return 'needs_you';
  if (state === 'running') return 'working';
  return state;
}

function statusSentence(state, tasks) {
  if (
    state === 'draft' ||
    state === 'partial' ||
    state === 'stopped' ||
    state === 'failed' ||
    state === 'paused'
  )
    return STATE_TEXT[state] ?? state;
  if (settled(tasks) && tasks.some(task => task.status === 'ready_to_integrate')) return 'Done. Not merged.';
  if (state === 'done' || settled(tasks)) return 'Done.';
  if (state === 'waiting_on_you') return STATE_TEXT.waiting_on_you;
  if (state === 'blocked') return blockedText(tasks);
  if (state === 'running') {
    const finished = tasks.filter(task => terminalTaskStatuses.includes(task.status)).length;
    return tasks.length ? `Work in progress. ${finished} of ${tasks.length} done.` : 'Work in progress.';
  }
  return STATE_TEXT[state] ?? state;
}

function statusItem(goal, tasks, questions) {
  const state = stateWord(goal, tasks, questions);
  const needs = needsWord(goal, tasks, questions);
  const done = tasks.filter(task => terminalTaskStatuses.includes(task.status)).length;
  const raw = goal.objective ?? goal.manifest?.objective;
  const objective = typeof raw === 'string' ? oneLine(raw, 120) : '';
  const signal = signalFor(state, needs, tasks);
  const text = (objective ? objective + ' — ' : '') + statusSentence(state, tasks);
  return {goalId: goal.id, state, signal, done, total: tasks.length, needs, text};
}

// Running jobs first, even when newer drafts would otherwise fill the ten slots.
// Reading goals does not activate or change them.
function recentGoals(c) {
  const active = c.store.db
    .prepare(
      "SELECT id FROM records WHERE kind='goal' AND json_valid(data) AND json_extract(data,'$.status')='active' ORDER BY rowid DESC LIMIT 10",
    )
    .all();
  const seen = new Set();
  const goals = [];
  for (const row of active) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    goals.push(c.store.get('goal', row.id));
  }
  for (const summary of c.goalSummaries().goals) {
    if (goals.length >= 10) break;
    if (seen.has(summary.id)) continue;
    seen.add(summary.id);
    goals.push(summary);
  }
  return goals;
}

function listText(items) {
  if (!items.length) return 'No jobs yet.';
  const working = items.filter(item => item.signal === 'working');
  const waiting = items.filter(item => item.signal === 'needs_you');
  const ready = items.filter(item => item.signal === 'done' && item.needs === 'merge');
  const head =
    (working.length ? `${working.length} running.` : 'No running jobs.') +
    (waiting.length ? ` ${waiting.length} need${waiting.length === 1 ? 's' : ''} you.` : '') +
    (ready.length ? ` ${ready.length} ready to merge.` : '');
  const lines = [...working, ...waiting, ...ready].map(item => item.text);
  return lines.length ? `${head}\n${lines.join('\n')}` : head;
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
    const report = reportFor(c, goalId).text;
    return {items: [item], text: `${item.text}\n${report}`};
  }
  const items = recentGoals(c).map(goal => {
    const tasks = c.store.tasksForGoal(goal.id);
    const questions = unresolvedQuestions(c, {goalId: goal.id});
    return statusItem(goal, tasks, questions);
  });
  return {items, text: listText(items)};
}

function oneLine(value, max) {
  return String(value)
    .replace(/[\u0000-\u001f]+/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
    .slice(0, max);
}

const COMMIT_SHA = /^[0-9a-f]{40}$/i;

function commitSha(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value) ? value : null;
}

function changeEntry(task) {
  const result = task.result ?? {};
  const paths = new Set();
  if (Array.isArray(result.trackedPaths)) {
    for (const file of result.trackedPaths) if (typeof file === 'string' && file) paths.add(file);
  }
  const listed = [
    ...(Array.isArray(result.newFiles) ? result.newFiles : []),
    ...(Array.isArray(result.changes) ? result.changes : []),
  ];
  for (const file of listed) if (typeof file?.path === 'string' && file.path) paths.add(file.path);
  const raw =
    typeof result.workerSummary === 'string'
      ? result.workerSummary
      : typeof result.summary === 'string'
        ? result.summary
        : '';
  return {task: task.sequence, files: paths.size, summary: raw ? oneLine(raw, 300) : ''};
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

function checkWord(c, task) {
  const saved =
    Array.isArray(task.integration?.checks) && task.integration.checks.length
      ? task.integration.checks
      : task.result?.checks;
  if (
    Array.isArray(saved) &&
    saved.length &&
    saved.every(check => check && typeof check.passed === 'boolean')
  )
    return saved.every(check => check.passed) ? 'passed' : 'failed';
  return lastCheckState(c, task.id);
}

function reviewWord(c, task) {
  const fromEvent = lastReviewDecision(c, task.id);
  if (fromEvent !== 'none') return fromEvent;
  if (task.reviewAcceptance) return 'accepted';
  const decision = Array.isArray(task.feedback)
    ? task.feedback.findLast(item => item && item.decision)?.decision
    : undefined;
  if (decision === 'accept') return 'accepted';
  if (typeof decision === 'string' && decision) return oneLine(decision, 40);
  const saved = task.integration?.review;
  if (
    saved === 'codex_operator' ||
    saved === 'codex_legacy' ||
    saved === 'codex_native' ||
    saved === 'host_review' ||
    saved === 'api_review'
  )
    return 'accepted';
  return 'none';
}

function combineChecks(words) {
  if (!words.length || words.every(word => word === 'none')) return 'none';
  if (words.includes('failed')) return 'failed';
  if (words.includes('passed')) return 'passed';
  return 'none';
}

function combineReview(words) {
  if (!words.length || words.every(word => word === 'none')) return 'none';
  const other = words.find(word => word !== 'none' && word !== 'accepted');
  if (other) return other;
  return words.includes('accepted') ? 'accepted' : 'none';
}

// Five lines (six when a candidate waits for the owner): where the job stands, what changed, checks, review, commit and merge.
// Read-only. A "Done." line means the worker finished; it does not merge.
function plainText({state, done, changes, checks, review, commit, mergeNeeds, blocked = ''}) {
  const files = changes.reduce((count, row) => count + row.files, 0);
  const spoken = oneLine(changes.map(row => row.summary).find(Boolean) ?? '', 160);
  let changed = 'No recorded changes.';
  if (files) {
    changed = `Changed ${files} file${files === 1 ? '' : 's'}` + (spoken ? `: ${spoken}` : '');
    if (!changed.endsWith('.')) changed += '.';
  }
  const checkLine =
    checks === 'passed' ? 'Checks passed.' : checks === 'failed' ? 'Checks failed.' : 'No checks recorded.';
  const reviewLine =
    review === 'accepted'
      ? 'Review accepted.'
      : review === 'none'
        ? 'No review recorded.'
        : `Review: ${review}.`;
  const short = commit ? commit.slice(0, 12) : '';
  const commitLine =
    commit && mergeNeeds !== 'owner'
      ? `Commit ${short} is merged.`
      : commit
        ? `Commit ${short}. Not merged.`
        : 'No commit yet. Not merged.';
  let lead = 'Still working.';
  if (state === 'draft') lead = 'Not started.';
  else if (state === 'partial') lead = 'Ended with some tasks unfinished.';
  else if (state === 'stopped') lead = 'Stopped.';
  else if (state === 'failed') lead = 'Failed.';
  else if (state === 'paused') lead = 'Paused.';
  else if (state === 'waiting_on_you') lead = 'Waiting for your answer.';
  else if (state === 'blocked') lead = blocked || STATE_TEXT.blocked;
  else if (done) lead = 'Done.';
  const lines = [lead, changed, checkLine, reviewLine, commitLine];
  // A candidate lands only through task_integrate after the owner confirms it.
  if (mergeNeeds === 'owner')
    lines.push('To land it, read owner_action_context, confirm with the owner, then call task_integrate.');
  return lines.join('\n');
}

function reportFor(c, goalId) {
  // goalDeliveryResult keeps only validated branch+commit receipts for a
  // canonical delivery project; anything else has its integration removed.
  const delivery = goalDeliveryResult(c.store.db, goalId);
  const tasks = delivery.tasks;
  const questions = unresolvedQuestions(c, {goalId});
  const state = stateWord({status: delivery.status}, tasks, questions);
  const needs = needsWord({status: delivery.status}, tasks, questions);
  const candidates = tasks.filter(task => task.status === 'ready_to_integrate');
  const delivered = tasks.filter(task => task.integration?.commit);
  const focus = candidates.length ? candidates : delivered;
  const changes = focus.map(task => changeEntry(task));
  const checks = combineChecks(focus.map(task => checkWord(c, task)));
  const review = combineReview(focus.map(task => reviewWord(c, task)));
  const mergeNeeds = candidates.length ? 'owner' : 'none';
  const commit =
    mergeNeeds === 'owner'
      ? (candidates.map(task => commitSha(task.native?.commit)).find(Boolean) ?? null)
      : commitSha(delivered.at(-1)?.integration?.commit);
  const branch = mergeNeeds === 'owner' ? null : (delivered.at(-1)?.integration?.branch ?? null);
  const signal = signalFor(state, needs, tasks);
  const blocked = state === 'blocked' ? blockedText(tasks) : '';
  const text = plainText({
    state,
    done: signal === 'done',
    changes,
    checks,
    review,
    commit,
    mergeNeeds,
    blocked,
  });
  return {goalId: delivery.id, state, signal, changes, checks, review, branch, commit, mergeNeeds, text};
}

function resultTool(c, input) {
  try {
    return reportFor(c, input?.goalId);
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
  const worker = rows.find(r => r.host === 'openrouter.ai' || r.host.endsWith('.openrouter.ai'));
  return {
    configured: !!worker,
    workerId: worker?.id ?? null,
    known: KNOWN_MODELS,
  };
}

// Resolve a worker name to a configured pool worker id. An empty name means
// the default worker. Case-insensitive exact match on id, then display name,
// then a substring of id, display name or model ("deepseek", "kimi", "astra").
// More than one substring hit returns {ambiguous: [ids]} so the owner picks.
function resolveWorker(rows, name) {
  const lower = String(name ?? '')
    .trim()
    .toLowerCase();
  if (!lower) {
    const fallback = rows.find(row => row.default);
    return fallback ? {id: fallback.id} : null;
  }
  const idMatch = rows.find(row => String(row.id).toLowerCase() === lower);
  if (idMatch) return {id: idMatch.id};
  const nameMatch = rows.filter(row => String(row.name ?? '').toLowerCase() === lower);
  if (nameMatch.length === 1) return {id: nameMatch[0].id};
  if (nameMatch.length > 1) return {ambiguous: nameMatch.map(row => row.id)};
  if (lower.length < 3) return null;
  const hits = rows.filter(row =>
    [row.id, row.name, row.model].some(value =>
      String(value ?? '')
        .toLowerCase()
        .includes(lower),
    ),
  );
  if (hits.length === 1) return {id: hits[0].id};
  if (hits.length > 1) return {ambiguous: hits.map(hit => hit.id)};
  return null;
}

function workerIssue(hit, field, name, rows = []) {
  return hit?.ambiguous
    ? {
        code: 'ambiguous_worker',
        field,
        message: `Worker "${name}" matches several workers: ${hit.ambiguous.join(', ')}. Name one.`,
      }
    : {
        code: 'unknown_worker',
        field,
        message:
          `Unknown worker "${name}". Configured: ${rows.map(row => row.id).join(', ') || 'none'}.` +
          (openrouterInfo(rows).configured ? ' For OpenRouter, give worker as vendor/model.' : ''),
      };
}

// Propose an OpenRouter worker when the delegate worker name does not resolve
// to a configured pool worker but an OpenRouter worker is configured. Never
// writes settings: the owner approves `mosaic worker add` at the terminal.
// The host may pass a model id through the `worker` field ("vendor/model");
// the model name part names the new worker.
function openrouterProposal(rows, name) {
  const raw = String(name ?? '').trim();
  let supplied = null;
  if (raw.includes('/')) {
    if (!MODEL_ID_RE.test(raw))
      return {
        status: 'needs_input',
        issues: [{code: 'invalid_worker', field: 'worker', message: `Invalid worker or model id "${raw}".`}],
      };
    supplied = raw;
  }
  const model = supplied ?? KNOWN_MODELS[raw.toLowerCase()];
  if (!model)
    return {
      status: 'needs_input',
      issues: [
        {
          code: 'missing_input',
          field: 'worker',
          message: `Give the OpenRouter model id for ${raw} as worker, like vendor/model`,
        },
      ],
    };
  const base =
    'openrouter-' + (supplied ? supplied.split('/')[1] : raw).toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const existing = new Set(rows.map(row => row.id));
  let newWorkerId = base.slice(0, 40);
  for (let n = 2; existing.has(newWorkerId); n++) newWorkerId = `${base.slice(0, 40)}-${n}`;
  const command = `mosaic worker add openrouter --id ${newWorkerId} --model ${model}`;
  const text =
    `Proposed worker "${newWorkerId}" with model ${model} through OpenRouter. ` +
    "This sends code to OpenRouter (cloud). Needs the owner's yes at the terminal preview. " +
    'The key is entered at the hidden prompt, never in chat. ' +
    'After saving, restart and call delegate again.';
  return {
    status: 'needs_worker_approval',
    proposal: {
      kind: 'add_worker',
      via: 'openrouter',
      existingWorkerId: openrouterInfo(rows).workerId,
      newWorkerId,
      model,
      sendsCodeToCloud: true,
      command,
    },
    text,
  };
}

// Build a goal manifest draft from the delegate input. Returns either a
// {manifest} result or a {status: 'needs_input', issues} result the tool can
// pass straight through.
function buildManifest(input, resolved, key, rows, c) {
  const policy = c.configuredPolicies?.providerPolicy;
  if (!policy)
    return {
      status: 'needs_input',
      issues: [{code: 'unknown_worker', field: 'worker', message: 'No approved worker pool is configured.'}],
    };
  const checks = Array.isArray(input.checks) ? input.checks : [];
  let pieces;
  if (Array.isArray(input.pieces) && input.pieces.length) {
    pieces = input.pieces;
  } else {
    pieces = [
      {
        key: 'main',
        objective: input.task,
        readPaths: input.readPaths,
        writePaths: input.writePaths,
        ...(checks.length ? {checkIds: checks.map(check => check.id)} : {}),
        dependsOnKeys: [],
        worker: resolved?.id,
      },
    ];
  }
  const resolvedPieces = [];
  for (const [index, piece] of pieces.entries()) {
    const hit = resolveWorker(rows, piece.worker);
    if (!hit || hit.ambiguous)
      return {
        status: 'needs_input',
        issues: [workerIssue(hit, `plan.pieces.${index}.worker`, piece.worker, rows)],
      };
    resolvedPieces.push({...piece, worker: hit.id});
  }
  const workersUsed =
    Array.isArray(input.pieces) && input.pieces.length
      ? resolvedPieces.map(piece => piece.worker)
      : [resolved.id];
  // Pinning a non-default worker needs the owner's approved routing policy.
  // Intake fills it in from configuration; delegate never invents one.
  if (workersUsed.some(id => id !== policy.defaultWorkerId) && !c.configuredPolicies?.routingPolicy)
    return {
      status: 'needs_input',
      issues: [
        {
          code: 'routing_policy_required',
          field: 'worker',
          message: `Only the default worker ${policy.defaultWorkerId} can be named until the owner approves a routing policy in mosaic config.`,
        },
      ],
    };
  const mode = input.mode ?? 'collaborative';
  const reviewAllowed = mode !== 'deepseek_only';
  const manifest = {
    submissionId: 'delegate-' + digest(String(key)).slice(0, 40),
    objective: input.task,
    acceptance:
      Array.isArray(input.acceptance) && input.acceptance.length ? input.acceptance : ['Checks pass'],
    mode,
    project: {repo: input.repo, readPaths: input.readPaths, writePaths: input.writePaths, checks},
    plan: {
      version: 1,
      width: Math.max(1, Math.min(4, policy.maxConcurrentTasks, resolvedPieces.length)),
      pieces: resolvedPieces,
    },
    limits: {
      hours: 2,
      maxTasks: resolvedPieces.length,
      reviewAgentRuns: reviewAllowed ? Math.min(10, 2 * resolvedPieces.length) : 0,
      taskLimits: {coding: {reviews: 2}},
    },
  };
  return {manifest, reviewAllowed, workersUsed};
}

async function delegateTool(c, input, key) {
  const rows = workerRows(c);
  const hasPieces = Array.isArray(input.pieces) && input.pieces.length > 0;
  // With pieces, each piece names its own worker and the top-level one is unused.
  const resolved = hasPieces ? null : resolveWorker(rows, input.worker);
  if (!hasPieces && (!resolved || resolved.ambiguous)) {
    // Only a known OpenRouter name or a vendor/model id falls back to OpenRouter.
    // A typo or an ambiguous name lists the configured workers instead.
    const name = String(input.worker ?? '').trim();
    const openrouterName = name.includes('/') || Object.hasOwn(KNOWN_MODELS, name.toLowerCase());
    if (!resolved && openrouterName && openrouterInfo(rows).configured) return openrouterProposal(rows, name);
    return {status: 'needs_input', issues: [workerIssue(resolved, 'worker', input.worker, rows)]};
  }
  const built = buildManifest(input, resolved, key, rows, c);
  if (built.status === 'needs_input') return built;
  // delegate never confirms literal paths, so literalPaths stays undefined.
  const result = await prepareAssignment(c, built.manifest, key, {literalPaths: undefined});
  if (result.status !== 'prepared') return result;
  const text =
    (input.mode ? '' : 'Defaulted to collaborative mode. ') +
    `Say yes to start; then call goal_activate with goalId ${result.goalId} and hash ${result.hash}.` +
    (built.reviewAllowed ? '' : ' This mode budgets no review runs.');
  return {...result, workers: [...new Set(built.workersUsed)], text};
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
    // coding.checks.failed carries {checks: [{id, passed}]}; checks.failed carries {reason}.
    const failedChecks = events.flatMap(e => {
      if (e.type === 'coding.checks.failed' && Array.isArray(e.data?.checks))
        return e.data.checks.filter(check => check && !check.passed).map(check => truncate(check.id));
      if (e.type === 'checks.failed') return [truncate(e.data?.reason)];
      return [];
    });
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
  add('workers', 'List configured workers and OpenRouter reach. No keys.', {}, [], false, () => {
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
  });

  add(
    'history',
    'Read-only past runs, workers, a task failure or the scorecard.',
    {
      view: {type: 'string', enum: ['runs', 'workers', 'task', 'scorecard']},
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
    'Job progress and the next owner action. Omit goalId to list jobs.',
    {
      goalId: {type: 'string', maxLength: 120},
    },
    [],
    false,
    input => statusTool(c, input),
  );

  add(
    'result',
    'Job result: changes, checks, review, commit. Never merges.',
    {
      goalId: {type: 'string', maxLength: 120},
    },
    ['goalId'],
    false,
    input => resultTool(c, input),
  );

  add(
    'delegate',
    'Propose a goal draft for the owner to approve. Never activates.',
    {
      task: {type: 'string', maxLength: 600},
      worker: {type: 'string', maxLength: 60},
      repo: {type: 'string', maxLength: 4096},
      readPaths: {type: 'array', items: {type: 'string'}, maxItems: 50},
      writePaths: {type: 'array', items: {type: 'string'}, maxItems: 50},
      checks: {
        type: 'array',
        maxItems: 20,
        items: {
          type: 'object',
          properties: {
            id: {type: 'string', maxLength: 120},
            argv: {type: 'array', items: {type: 'string'}, maxItems: 50},
          },
        },
      },
      acceptance: {type: 'array', items: {type: 'string'}, maxItems: 20},
      mode: {type: 'string', enum: ['collaborative', 'deepseek_only']},
      pieces: {
        type: 'array',
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            key: {type: 'string', maxLength: 120},
            objective: {type: 'string', maxLength: 2000},
            readPaths: {type: 'array', items: {type: 'string'}, maxItems: 50},
            writePaths: {type: 'array', items: {type: 'string'}, maxItems: 50},
            checkIds: {type: 'array', items: {type: 'string'}, maxItems: 50},
            dependsOnKeys: {type: 'array', items: {type: 'string'}, maxItems: 50},
            worker: {type: 'string', maxLength: 60},
          },
        },
      },
    },
    ['task', 'repo', 'readPaths', 'writePaths', 'checks'],
    true,
    (input, key) => delegateTool(c, input, key),
  );
}
