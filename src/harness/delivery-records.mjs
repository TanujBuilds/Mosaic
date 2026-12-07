// @ts-check
import {lstatSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {identifier} from './contracts.mjs';
import {candidateRowids, taskGoalId} from './store.mjs';

// JSON.parse keeps the last occurrence of a duplicate object key. On validated JSON,
// every object member has exactly one colon outside a string. A mismatch with the
// parsed object's own-property count therefore identifies duplicates at any depth.
function hasDuplicateMembers(source, value) {
  let sourceMembers = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === ':') sourceMembers++;
    if (source[i] !== '"') continue;
    while (++i < source.length) {
      if (source[i] === '\\') i++;
      else if (source[i] === '"') break;
    }
  }
  let parsedMembers = 0;
  const pending = [value];
  while (pending.length) {
    const node = pending.pop();
    if (!Array.isArray(node)) parsedMembers += Object.keys(node).length;
    for (const child of Object.values(node)) {
      if (child !== null && typeof child === 'object') pending.push(child);
    }
  }
  return parsedMembers !== sourceMembers;
}

// Store.get uses JSON.parse. Read each payload once, and use its actual field values for
// membership. JSON paths in SQLite can resolve differently for historical property names.
// These are stored rows: an operation or effect with a large result carries
// `resultBlob` instead of `result` (storage version 2; review tickets since 3). Use Store.get for a result.
function deliveryRecords(db) {
  const byId = db.prepare('SELECT id,data,rowid AS position FROM records WHERE kind=? AND id=?');

  function decode(row, kind, matches) {
    if (typeof row?.data !== 'string') return null;
    let value;
    try {
      value = JSON.parse(row.data);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    if (value?.id !== row.id) return null;
    if (
      kind === 'goal' &&
      (!value.manifest || typeof value.manifest !== 'object' || Array.isArray(value.manifest))
    )
      return null;
    if (kind === 'task' && (typeof value.goalId !== 'string' || typeof value.spec?.kind !== 'string'))
      return null;
    if (!matches(value)) return null;
    try {
      identifier(value.id);
      if (kind === 'task') identifier(value.goalId);
    } catch {
      return null;
    }
    if (hasDuplicateMembers(row.data, value)) return null;
    return value;
  }

  function entry(kind, id, matches = () => true) {
    const row = byId.get(kind, id);
    const value = decode(row, kind, matches);
    return value ? {position: row.position, value} : null;
  }

  function one(kind, id) {
    const record = entry(kind, id);
    if (!record) throw Error('Saved ' + kind + ' identity is missing, malformed or ambiguous.');
    return record.value;
  }

  // `where` narrows rows in SQLite before decoding: {field: value} or {field: [values]}.
  // It keeps every row SQLite cannot read the same way as JSON.parse (see
  // candidateRowids), so `matches`, which must check the same fields, still decides.
  /**
   * @param {string} kind
   * @param {Function} matches
   * @param {any} [options]
   */
  function* matching(kind, matches, {before, newest = false, positioned = false, where = {}} = {}) {
    // Inline the kind so SQLite can match the partial indexes on records.
    if (!/^[a-z_]+$/u.test(kind)) throw Error('Invalid delivery record kind.');
    const clauses = [],
      params = [];
    for (const [field, value] of Object.entries(where)) {
      if (!/^[A-Za-z]+$/u.test(field)) throw Error('Invalid delivery record filter.');
      // The task goal expression matches the records_task_goal index.
      const expression =
        kind === 'task' && field === 'goalId'
          ? taskGoalId
          : `CASE WHEN json_valid(data) THEN json_extract(data,'$.${field}') END`;
      const values = Array.isArray(value) ? value : [value];
      if (!values.length) return;
      clauses.push(`rowid IN (${candidateRowids(kind, expression, values.length)})`);
      params.push(...values);
    }
    if (before !== undefined) {
      clauses.push('rowid<?');
      params.push(before);
    }
    const statement = db.prepare(
      `SELECT id,data,rowid AS position FROM records WHERE kind='${kind}'` +
        clauses.map(clause => ' AND ' + clause).join('') +
        ' ORDER BY rowid ' +
        (newest ? 'DESC' : 'ASC'),
    );
    for (const row of statement.iterate(...params)) {
      const value = decode(row, kind, matches);
      if (value) yield positioned ? {position: row.position, value} : value;
    }
  }

  function cursor(id, matches) {
    const row = byId.get('task', id);
    if (!decode(row, 'task', matches))
      throw Error('The result cursor does not identify a delivery in this project.');
    return row.position;
  }

  return {one, entry, matching, cursor};
}

export function withDeliveryRecords(db, read) {
  // Keep project, task, and cursor identities in one read snapshot, including across external writers.
  const ownsSnapshot = !db.isTransaction;
  if (ownsSnapshot) db.exec('BEGIN DEFERRED');
  try {
    return read(deliveryRecords(db));
  } finally {
    if (ownsSnapshot) db.exec('ROLLBACK');
  }
}

export function currentSavedTask(goal, task) {
  return (
    goal?.status === 'active' &&
    Number.isSafeInteger(goal.version) &&
    goal.version > 0 &&
    task.goalId === goal.id &&
    task.goalVersion === goal.version
  );
}

export function currentSavedReview(goal, task) {
  return (
    currentSavedTask(goal, task) &&
    (task.status === 'awaiting_review' || task.status === 'awaiting_legacy_review')
  );
}

export function savedReviewAssignment(goal, task) {
  if (task.status === 'awaiting_legacy_review') return {assignedTo: 'legacy'};
  const policy = goal.manifest.reviewPolicy;
  if (
    policy?.source === 'host' &&
    ['codex', 'claude-code', 'cursor', 'antigravity', 'grok-build'].includes(policy.hostId)
  ) {
    return {assignedTo: policy.hostId};
  }
  if (policy?.source === 'api') {
    const provider = policy.reviewer;
    if (
      typeof provider?.id === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/u.test(provider.id) &&
      typeof provider.revision === 'string' &&
      provider.revision.length > 0 &&
      provider.revision.length <= 80 &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(provider.revision)
    ) {
      return {assignedTo: 'api', providerId: provider.id, providerRevision: provider.revision};
    }
    return {assignedTo: 'api'};
  }
  if (policy == null && goal.manifest.mode?.review === 'operator') return {assignedTo: 'codex'};
  return {assignedTo: null};
}

export function savedCommit(task) {
  const commit = task.integration?.commit;
  return typeof commit === 'string' &&
    /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(commit) &&
    !/^0+$/u.test(commit)
    ? commit
    : null;
}

// Validate the saved literal branch spelling without resolving HEAD or running Git in a historical checkout.
export function savedBranch(name) {
  if (
    typeof name !== 'string' ||
    !name.isWellFormed() ||
    name === 'HEAD' ||
    name.startsWith('-') ||
    name.endsWith('.') ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
    name.includes('..') ||
    name.includes('@{') ||
    /[\x00-\x20\x7f~^:?*\[\\]/u.test(name)
  )
    return null;
  return name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
    ? name
    : null;
}

export function savedDelivery(goal, task) {
  const receipt = task.integration,
    commit = savedCommit(task);
  if (task.status !== 'accepted' || task.spec?.kind !== 'coding' || !commit) return null;
  // Earlier releases stored the destination on the goal; match its registered checkout.
  const matchingCheckout =
    typeof receipt.worktree === 'string' &&
    receipt.worktree.length > 0 &&
    receipt.worktree === goal?.integration?.worktree;
  const branch = Object.hasOwn(receipt, 'branch')
    ? receipt.branch
    : matchingCheckout
      ? goal.integration.branch
      : null;
  return {branch: savedBranch(branch), commit};
}

export function hasDeliveryProject(goal) {
  const repo = goal.manifest?.project?.repo;
  if (
    typeof repo !== 'string' ||
    !path.isAbsolute(repo) ||
    path.resolve(repo) !== repo ||
    /[\x00-\x1f\x7f]/u.test(repo)
  )
    return false;
  // An archived checkout can disappear. Verify the deepest existing ancestor so a
  // surviving alias cannot attribute its saved delivery to a different canonical path.
  let current = repo;
  for (;;) {
    try {
      return realpathSync.native(current) === current && statSync(current).isDirectory();
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
    try {
      lstatSync(current);
      return false;
    } catch (error) {
      // A dangling symlink is not an absent checkout.
      if (error.code !== 'ENOENT') return false;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function goalDeliveryResult(db, id) {
  return withDeliveryRecords(db, records => {
    const goal = records.one('goal', id);
    const bound = hasDeliveryProject(goal);
    const tasks = [];
    for (const task of records.matching('task', task => task.goalId === id, {where: {goalId: id}})) {
      const delivery = bound ? savedDelivery(goal, task) : null;
      if (delivery) task.integration = {...task.integration, ...delivery};
      else delete task.integration;
      tasks.push(task);
    }
    // Finalization also stores each original integration in a hashed audit receipt.
    // This customer view exposes validated current results; goal_get retains the original receipt.
    return {
      id: goal.id,
      status: goal.status,
      hash: goal.hash,
      version: goal.version,
      deadline: goal.deadline,
      manifest: goal.manifest,
      tasks,
    };
  });
}
