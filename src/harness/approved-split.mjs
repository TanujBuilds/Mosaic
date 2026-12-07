// @ts-check
// Approved split (roadmap R33). A goal draft may carry a plan: the pieces the
// coding app proposes and which worker takes each one. The plan is a proposal
// until the owner approves the goal hash that covers it. Activation then creates
// one task per piece in the same transaction, so the owner approves the split once.
//
// This module only uses contract exports at call time: contracts.mjs imports it.
import {MAX_BACKLOG_ITEMS, digest} from './contracts.mjs';
import {matches, relativePath} from '../project/contracts.mjs';
import {scopesOverlap} from './scheduling/write-scope.mjs';

export const CODING_APP = 'coding_app';
const PLAN_FIELDS = ['version', 'pieces', 'width'];
const MAX_WIDTH = 4;
const PIECE_FIELDS = [
  'key',
  'objective',
  'acceptance',
  'readPaths',
  'writePaths',
  'checkIds',
  'dependsOnKeys',
  'worker',
];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 20000) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const key = value => text(value, 120) && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);
const unique = value => new Set(value).size === value.length;
const strings = value => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : null);
const missing = value => value == null || value === '' || (Array.isArray(value) && !value.length);

function validScope(scope) {
  if (!text(scope, 2000) || /[\x00-\x1f\x7f]/.test(scope)) return false;
  try {
    relativePath(scope.endsWith('/') ? scope.slice(0, -1) : scope);
    return true;
  } catch {
    return false;
  }
}

function workerIssue(worker, goal) {
  const actors = Array.isArray(goal.mode?.actors) ? goal.mode.actors : [];
  if (worker === CODING_APP)
    return actors.includes('codex')
      ? null
      : 'This workflow has no coding app implementation. Choose a worker from the approved pool.';
  if (!key(worker)) return 'Set worker to "coding_app" or the id of an approved worker.';
  if (!actors.includes('deepseek')) return 'This workflow has no API worker. Set worker to "coding_app".';
  const policy = goal.providerPolicy;
  const pool = Array.isArray(policy?.workers) ? policy.workers.filter(object) : [];
  const ids = pool.filter(profile => profile.roles?.includes?.('worker')).map(profile => profile.id);
  const profile = pool.find(item => item.id === worker);
  if (!profile || !ids.includes(worker))
    return ids.length
      ? `${worker} is not in the approved worker pool. Choose one of: ${ids.slice(0, 8).join(', ')}.`
      : 'This goal has no approved worker pool. Set worker to "coding_app" or connect workers in setup.';
  if (!profile.capabilities?.taskKinds?.includes?.('coding'))
    return `${worker} does not take coding work. Choose another approved worker.`;
  if (!goal.routingPolicy && worker !== policy.defaultWorkerId)
    return `Without an approved routing policy only the default worker ${policy.defaultWorkerId} can take a piece.`;
  return null;
}

/**
 * Every problem with a proposed plan, as {code, field, message}. `goal` is the
 * manifest being approved (mode, project, limits, providerPolicy, routingPolicy);
 * intake may pass the unchecked draft, so read it defensively.
 */
export function planIssues(raw, goal) {
  const issues = [];
  const add = (code, field, message) => issues.push({code, field, message});
  if (!object(raw) || Object.keys(raw).some(name => !PLAN_FIELDS.includes(name))) {
    add('invalid_input', 'plan', 'Provide a plan object with only version, pieces and width.');
    return issues;
  }
  if (raw.version !== 1) add('invalid_input', 'plan.version', 'Set plan.version to 1.');
  if (goal.mode?.review === 'legacy') {
    add('unsupported_policy', 'plan', 'Overnight review plans its own stages. Leave the plan out.');
    return issues;
  }
  if (!object(goal.project)) {
    add('missing_input', 'plan', 'A split needs an approved project.');
    return issues;
  }
  const maxTasks = Number.isInteger(goal.limits?.maxTasks) ? goal.limits.maxTasks : MAX_BACKLOG_ITEMS;
  const max = Math.max(1, Math.min(maxTasks, MAX_BACKLOG_ITEMS));
  const {pieces} = raw;
  if (!Array.isArray(pieces) || !pieces.length || pieces.length > max) {
    add(
      missing(pieces) ? 'missing_input' : 'plan_too_large',
      'plan.pieces',
      `List 1–${max} pieces. The goal allows ${maxTasks} assignment(s) and one approval creates at most ${MAX_BACKLOG_ITEMS}.`,
    );
    return issues;
  }
  // Optional width (R34): how many pieces may run at the same time. The machine
  // ceiling (the "Tasks at once" setting, pinned in the provider policy) wins.
  if (Object.hasOwn(raw, 'width')) {
    const {width} = raw;
    const ceiling = goal.providerPolicy?.maxConcurrentTasks;
    if (!Number.isInteger(width) || width < 1 || width > MAX_WIDTH)
      add(
        'invalid_input',
        'plan.width',
        `Set plan.width to a whole number from 1 to ${MAX_WIDTH}, or leave it out.`,
      );
    else if (width > pieces.length)
      add(
        'invalid_input',
        'plan.width',
        `The plan has ${pieces.length} piece${pieces.length === 1 ? '' : 's'}, so it cannot run ${width} at once. Set width to ${pieces.length} or lower.`,
      );
    else if (Number.isInteger(ceiling) && width > ceiling)
      add(
        'invalid_input',
        'plan.width',
        `The plan asks to run ${width} pieces at once, but this machine allows ${ceiling}. Set width to ${ceiling} or lower, or raise the limit with: mosaic config set max-tasks ${width}`,
      );
  }
  // Every piece is reviewed separately and a complete split gets a final
  // goal-level review. Reserve both charges before activating workers.
  const reviews = goal.limits?.reviewAgentRuns;
  // The combined review needs a reviewer policy; an operator-only mode has none.
  const hasIndependentReviewer = !!goal.reviewPolicy || goal.mode?.review === 'operator';
  const requiredReviews = pieces.length + (goal.reviewPolicy ? 1 : 0);
  if (hasIndependentReviewer && Number.isInteger(reviews) && reviews < requiredReviews)
    add(
      'review_budget',
      'limits.reviewAgentRuns',
      `This split requires ${requiredReviews} review(s) (${pieces.length} piece reviews${goal.reviewPolicy ? ' plus the combined review' : ''}), but the plan allows ${reviews}. Set reviewAgentRuns to at least ${requiredReviews} or use fewer pieces.`,
    );

  const approved = {readPaths: strings(goal.project.readPaths), writePaths: strings(goal.project.writePaths)};
  const checkIds = Array.isArray(goal.project.checks)
    ? goal.project.checks.map(check => check?.id).filter(id => typeof id === 'string')
    : null;
  const required = Array.isArray(goal.project.behavioralChecks)
    ? goal.project.behavioralChecks.flatMap(criterion => strings(criterion?.checkIds) ?? [])
    : [];
  const keys = new Map(),
    writes = new Map();
  for (const [index, piece] of pieces.entries()) {
    const at = `plan.pieces.${index}`;
    if (!object(piece)) {
      add('invalid_input', at, 'Describe each piece as an object.');
      continue;
    }
    const unknown = Object.keys(piece).find(name => !PIECE_FIELDS.includes(name));
    if (unknown)
      add('invalid_input', at, `Remove unknown field ${unknown}. A piece takes ${PIECE_FIELDS.join(', ')}.`);
    if (!key(piece.key))
      add(
        missing(piece.key) ? 'missing_input' : 'invalid_input',
        `${at}.key`,
        'Give the piece a short key using letters, numbers, underscores or hyphens.',
      );
    else if (keys.has(piece.key))
      add('duplicate_key', `${at}.key`, `Another piece already uses the key ${piece.key}. Use a unique key.`);
    else keys.set(piece.key, index);
    if (!text(piece.objective))
      add(
        missing(piece.objective) ? 'missing_input' : 'invalid_input',
        `${at}.objective`,
        'Describe what this piece delivers.',
      );
    if (
      Object.hasOwn(piece, 'acceptance') &&
      !(
        Array.isArray(piece.acceptance) &&
        piece.acceptance.length &&
        piece.acceptance.length <= 100 &&
        piece.acceptance.every(item => text(item)) &&
        unique(piece.acceptance)
      )
    )
      add(
        'invalid_input',
        `${at}.acceptance`,
        'List distinct acceptance conditions, or leave acceptance out to use the piece objective.',
      );
    let reads = null;
    for (const name of ['readPaths', 'writePaths']) {
      const list = piece[name],
        field = `${at}.${name}`;
      if (missing(list)) {
        add(
          'missing_input',
          field,
          `List the paths this piece may ${name === 'readPaths' ? 'read' : 'edit'}.`,
        );
        continue;
      }
      if (!Array.isArray(list) || list.length > 100 || !list.every(validScope) || !unique(list)) {
        add(
          'invalid_input',
          field,
          'List distinct repository-relative paths. End directory scopes with a slash.',
        );
        continue;
      }
      // The same exact-scope rule as workflow submission: a directory needs an
      // approved directory above it, a file an approved directory or the same file.
      if (approved[name] && list.some(scope => !matches(scope, approved[name]))) {
        add(
          'outside_scope',
          field,
          `Keep the piece’s ${name === 'readPaths' ? 'read' : 'editable'} paths within the approved project ${name}.`,
        );
        continue;
      }
      if (name === 'readPaths') reads = list;
      else if (reads && list.some(scope => !matches(scope, reads)))
        add('outside_read_scope', field, 'Keep the piece’s editable paths within its own readPaths.');
      else writes.set(index, list);
    }
    if (Object.hasOwn(piece, 'checkIds')) {
      const ids = piece.checkIds;
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 100 ||
        !ids.every(id => typeof id === 'string') ||
        !unique(ids)
      )
        add(
          'invalid_input',
          `${at}.checkIds`,
          'List distinct approved check IDs, or leave checkIds out to run every approved check.',
        );
      else if (checkIds && ids.some(id => !checkIds.includes(id)))
        add(
          'unknown_check',
          `${at}.checkIds`,
          `Use only approved check IDs: ${checkIds.slice(0, 8).join(', ')}.`,
        );
      else {
        const omitted = required.find(id => !ids.includes(id));
        if (omitted)
          add('invalid_input', `${at}.checkIds`, `Include the required behavioral check ${omitted}.`);
      }
    }
    const problem = workerIssue(piece.worker, goal);
    if (problem) add(missing(piece.worker) ? 'missing_input' : 'worker_unavailable', `${at}.worker`, problem);
  }

  // Dependencies name other pieces by key and must form no cycle.
  const edges = new Map();
  for (const [index, piece] of pieces.entries()) {
    if (!object(piece)) continue;
    const field = `plan.pieces.${index}.dependsOnKeys`,
      deps = piece.dependsOnKeys;
    if (!Array.isArray(deps) || deps.length >= MAX_BACKLOG_ITEMS || !deps.every(key) || !unique(deps)) {
      add(
        Array.isArray(deps) ? 'invalid_input' : 'missing_input',
        field,
        'List the distinct keys of pieces that must finish first, or an empty list.',
      );
      continue;
    }
    const unknown = deps.find(dep => !keys.has(dep) || dep === piece.key);
    if (unknown) {
      add(
        'unknown_dependency',
        field,
        unknown === piece.key ? 'A piece cannot depend on itself.' : `No piece has the key ${unknown}.`,
      );
      continue;
    }
    if (keys.get(piece.key) === index) edges.set(piece.key, deps);
  }
  const done = new Set(),
    visiting = new Set();
  const cycle = name => {
    if (done.has(name) || !edges.has(name)) return null;
    if (visiting.has(name)) return name;
    visiting.add(name);
    for (const dep of edges.get(name)) {
      const found = cycle(dep);
      if (found) return found;
    }
    visiting.delete(name);
    done.add(name);
    return null;
  };
  for (const name of edges.keys()) {
    const found = cycle(name);
    if (found) {
      add(
        'dependency_cycle',
        `plan.pieces.${keys.get(found)}.dependsOnKeys`,
        `Piece ${found} depends on itself through other pieces. Remove the cycle.`,
      );
      break;
    }
  }

  // Each piece owns its files: no two write scopes may overlap.
  const owned = [...writes.entries()];
  for (const [later, right] of owned) {
    const earlier = owned.find(([index, left]) => index < later && scopesOverlap(left, right));
    if (earlier)
      add(
        'overlapping_write_scope',
        `plan.pieces.${later}.writePaths`,
        `These paths overlap piece ${key(pieces[earlier[0]].key) ? pieces[earlier[0]].key : earlier[0]}. Give each piece its own files.`,
      );
  }
  return issues;
}

/** The checked plan for an approved manifest. Never adds defaults, so the hash covers only what was proposed. */
export function normalizePlan(raw, goal) {
  const [first] = planIssues(raw, goal);
  if (first)
    throw Object.assign(Error(`${first.field}: ${first.message}`), {
      code: first.code,
      field: first.field,
      hint: first.message,
    });
  return {
    version: 1,
    // Absent stays absent, so plans approved before R34 keep their hashes.
    ...(Object.hasOwn(raw, 'width') ? {width: raw.width} : {}),
    pieces: raw.pieces.map(piece => ({
      key: piece.key,
      objective: piece.objective,
      ...(Object.hasOwn(piece, 'acceptance') ? {acceptance: [...piece.acceptance]} : {}),
      readPaths: [...piece.readPaths],
      writePaths: [...piece.writePaths],
      ...(Object.hasOwn(piece, 'checkIds') ? {checkIds: [...piece.checkIds]} : {}),
      dependsOnKeys: [...piece.dependsOnKeys],
      worker: piece.worker,
    })),
  };
}

/** The task input for one piece; dependsOn is filled in by the caller. */
export function pieceTask(manifest, piece, submissionId) {
  const pool = piece.worker !== CODING_APP;
  return {
    submissionId,
    kind: 'coding',
    actor: pool ? 'deepseek' : 'codex',
    objective: piece.objective,
    acceptance: piece.acceptance ?? [piece.objective],
    permissions: {
      readPaths: piece.readPaths,
      writePaths: piece.writePaths,
      checks: piece.checkIds ?? manifest.project.checks.map(check => check.id),
    },
    // Without a routing policy the piece names the default worker (checked above).
    ...(pool && manifest.routingPolicy ? {routing: {version: 1, preferredProviderId: piece.worker}} : {}),
  };
}

/** Pieces with every dependency before its dependents, otherwise in plan order. */
export function dependencyOrder(pieces) {
  const byKey = new Map(pieces.map(piece => [piece.key, piece])),
    ordered = [],
    seen = new Set();
  const visit = piece => {
    if (seen.has(piece.key)) return;
    seen.add(piece.key);
    for (const dep of piece.dependsOnKeys) visit(byKey.get(dep));
    ordered.push(piece);
  };
  pieces.forEach(visit);
  return ordered;
}

/**
 * Create one task per approved piece, the way a backlog group does. Call only
 * inside the activation command: a failure rolls back the activation as well,
 * and that command's key gives replay. Pieces take no command key of their own,
 * so a coding app cannot claim one before approval. Submission ids come from the
 * goal id, approved hash and piece key, so a repeated submission finds the same task.
 */
export function activatePlan(c, goal) {
  const ids = new Map();
  for (const piece of dependencyOrder(goal.manifest.plan.pieces)) {
    const name = digest({goalId: goal.id, goalHash: goal.hash, key: piece.key});
    const task = c.submitTaskInCommand({
      goalId: goal.id,
      expectedGoalHash: goal.hash,
      expectedGoalVersion: goal.version,
      ...pieceTask(goal.manifest, piece, `plan-${name}`),
      dependsOn: piece.dependsOnKeys.map(dep => ids.get(dep)),
    });
    ids.set(piece.key, task.id);
  }
  const items = goal.manifest.plan.pieces.map(piece => ({key: piece.key, taskId: ids.get(piece.key)}));
  c.emit('plan.activated', goal.id, null, {
    hash: goal.hash,
    version: goal.version,
    taskIds: items.map(item => item.taskId),
    items,
  });
  return items;
}
