// @ts-check
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {readdir, rm} from 'node:fs/promises';
import {schemaVersion, terminalTaskStatuses} from '../harness/store.mjs';
import {entry, jsonFile, readMaintenanceDatabase} from './files.mjs';
import {assertIdle} from './maintenance-idle.mjs';

// `mosaic prune`, part two (roadmap R29): cached data that finished goals no
// longer need. Only goals with status `completed` whose receipt says they
// finished at least seven days ago qualify, and only while the coordinator is
// stopped. Per goal it removes:
//   - the saved reply of each completed model request of its tasks, keeping a
//     small stub with the model name, usage and a `pruned` marker;
//   - the live `model.output` events of its tasks, except one that is still
//     the task's newest event of any type (the observer reads the newest
//     event as the task's last update; in practice a later result event
//     always follows, so every `model.output` goes);
//   - the coding job journal of each accepted task whose delivery is recorded
//     on the task itself.
// Records, commands, submissions, worktrees and integration journals are never
// touched. The database changes are one transaction, then VACUUM; journal
// files are deleted only after the transaction commits.

export const finishedAgeMs = 7 * 24 * 60 * 60 * 1000;
// VACUUM alone is offered once at least this much of the file is free.
export const compactMinBytes = 1024 * 1024;
const terminal = new Set(terminalTaskStatuses);
const taskIdPattern = /^[a-f0-9-]{36}$/;
// Store backs up a version 0 or 1 database as `.v1-backup` and a version 2
// database as `.v2-backup` before upgrading it.
export const backupNames = Object.freeze(['harness.sqlite3.v1-backup', 'harness.sqlite3.v2-backup']);
// Temporary copies Store writes while migrating.
const partialPattern = /^harness\.sqlite3\.v[12]-backup\.[0-9a-f-]{36}\.partial(-journal)?$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const textBytes = text => Buffer.byteLength(text, 'utf8');

/** The stub that replaces a pruned model reply. */
export function prunedResult(result) {
  const stub = {pruned: true};
  for (const key of ['model', 'usage', 'savedAt']) if (Object.hasOwn(result, key)) stub[key] = result[key];
  // The observer dates a worker's last answer from completed text replies.
  if (typeof result.content === 'string') stub.textReply = true;
  return stub;
}

const databaseFile = paths => path.join(paths.state, 'harness.sqlite3');
const journalFile = (paths, taskId) => path.join(paths.state, 'coding', 'jobs', taskId + '.jsonl');
const journalLock = (paths, taskId) => path.join(paths.state, 'coding', 'artifacts', taskId, 'lock.json');

function hasTables(db) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map(row => row.name),
  );
  return ['records', 'requests', 'events'].every(name => tables.has(name));
}

/**
 * Finished work in an open database. Reads only. `onlyGoals` limits the result
 * to goals named in an earlier preview, so nothing new is pruned on apply.
 */
export function finishedWork(db, {now, onlyGoals = null}) {
  const empty = {
    goals: [],
    tasks: [],
    journalTasks: [],
    requests: [],
    events: [],
    requestBytes: 0,
    eventBytes: 0,
  };
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (![0, 1, 2, 3].includes(version) || !hasTables(db)) return empty;
  const goals = new Map();
  for (const row of db.prepare("SELECT id,data FROM records WHERE kind='goal'").iterate()) {
    let goal;
    try {
      goal = JSON.parse(row.data);
    } catch {
      continue;
    }
    const finishedAt = goal?.receipt?.finishedAt;
    if (
      goal?.id === row.id &&
      goal.status === 'completed' &&
      Number.isSafeInteger(finishedAt) &&
      now - finishedAt >= finishedAgeMs &&
      (!onlyGoals || onlyGoals.has(goal.id))
    )
      goals.set(goal.id, {id: goal.id, finishedAt, tasks: [], open: false});
  }
  if (!goals.size) return empty;
  for (const row of db.prepare("SELECT id,data FROM records WHERE kind='task'").iterate()) {
    let task;
    try {
      task = JSON.parse(row.data);
    } catch {
      // A task that cannot be read could belong to any goal.
      return empty;
    }
    if (!isObject(task) || task.id !== row.id) return empty;
    const goal = goals.get(task.goalId);
    if (!goal) continue;
    goal.tasks.push(task);
    if (!terminal.has(task.status) || task.owner || task.native?.writerActive) goal.open = true;
  }
  const eligible = [...goals.values()].filter(goal => goal.tasks.length && !goal.open);
  if (!eligible.length) return empty;
  const tasks = eligible.flatMap(goal => goal.tasks.map(task => ({id: task.id, goalId: goal.id, task})));
  const taskGoal = new Map(tasks.map(row => [row.id, row.goalId]));
  const ids = JSON.stringify(tasks.map(row => row.id));
  const requests = [];
  let requestBytes = 0;
  for (const row of db
    .prepare(
      "SELECT id,task_id,data FROM requests WHERE kind='model' AND status='completed' AND task_id IN (SELECT value FROM json_each(?)) ORDER BY rowid",
    )
    .iterate(ids)) {
    let data;
    try {
      data = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (!isObject(data) || !isObject(data.result) || data.result.pruned === true) continue;
    // Replacing the value of an existing key keeps every other key in place.
    const text = JSON.stringify({...data, result: prunedResult(data.result)});
    const saved = textBytes(row.data) - textBytes(text);
    if (saved <= 0) continue;
    requests.push({id: row.id, goalId: taskGoal.get(row.task_id), data: text});
    requestBytes += saved;
  }
  const latest = db.prepare('SELECT MAX(seq) AS seq FROM events WHERE +task_id=? AND task_id IS NOT NULL');
  const lastSeq = new Map(tasks.map(row => [row.id, latest.get(row.id)?.seq ?? null]));
  const events = [];
  let eventBytes = 0;
  for (const row of db
    .prepare(
      "SELECT seq,goal_id,task_id,length(CAST(data AS BLOB)) AS bytes FROM events WHERE type='model.output' AND task_id IN (SELECT value FROM json_each(?)) ORDER BY seq",
    )
    .iterate(ids)) {
    if (row.goal_id !== taskGoal.get(row.task_id) || !(row.seq < lastSeq.get(row.task_id))) continue;
    events.push({seq: row.seq, goalId: row.goal_id});
    eventBytes += Number(row.bytes);
  }
  // recovery-diagnostics reads the journal only when the task records neither
  // an integration commit nor checks of its own.
  const journalTasks = tasks
    .filter(
      ({id, task}) =>
        task.status === 'accepted' &&
        taskIdPattern.test(id) &&
        ((typeof task.integration?.commit === 'string' && task.integration.commit) ||
          task.result?.checks?.length),
    )
    .map(({id, goalId}) => ({taskId: id, goalId}));
  return {
    goals: eligible.map(goal => goal.id),
    tasks: tasks.map(row => row.id),
    journalTasks,
    requests,
    events,
    requestBytes,
    eventBytes,
  };
}

function freeBytes(db) {
  return (
    Number(db.prepare('PRAGMA freelist_count').get().freelist_count) *
    Number(db.prepare('PRAGMA page_size').get().page_size)
  );
}

async function journals(paths, tasks) {
  const files = [];
  for (const {taskId, goalId} of tasks) {
    const file = journalFile(paths, taskId),
      info = await entry(file);
    // A held journal lock means something is using the candidate right now.
    if (info?.isFile() && !(await entry(journalLock(paths, taskId))))
      files.push({taskId, goalId, file, bytes: info.size});
  }
  return files;
}

/** Which kept versions cannot open the current database, so still need a backup to roll back. */
async function backupNeededBy(paths, keptVersions) {
  for (const version of keptVersions) {
    let manifest = null;
    try {
      manifest = await jsonFile(path.join(paths.versions, version, 'package-manifest.json'), {
        max: 64 * 1024 * 1024,
      });
    } catch {}
    // A package without a compatibility list predates database version 2 (and so storage version 3).
    const database = manifest ? (manifest.stateCompatibility?.database ?? [0, 1]) : null;
    if (!Array.isArray(database) || !database.includes(schemaVersion)) return version;
  }
  return null;
}

async function backups(paths, keptVersions, databaseVersion) {
  let names = [];
  try {
    names = await readdir(paths.state);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const partials = [];
  for (const name of names.filter(name => partialPattern.test(name))) {
    const info = await entry(path.join(paths.state, name));
    if (info?.isFile()) partials.push({name, bytes: info.size});
  }
  const found = [];
  for (const name of backupNames) {
    const info = await entry(path.join(paths.state, name));
    if (!info?.isFile()) continue;
    const needed = await backupNeededBy(paths, keptVersions);
    found.push({
      name,
      bytes: info.size,
      keep: needed
        ? 'needed to roll back to ' + needed
        : databaseVersion !== schemaVersion
          ? `the database is not at storage version ${schemaVersion} yet`
          : !databaseChecksOut(paths)
            ? `the storage version ${schemaVersion} database did not pass its integrity check`
            : null,
    });
  }
  return {backups: found, partials};
}

// A backup is the only copy to recover from if the upgrade went wrong, so it
// goes only while the upgraded database passes SQLite's check.
function databaseChecksOut(paths) {
  try {
    return readMaintenanceDatabase(databaseFile(paths), db => {
      const rows = db.prepare('PRAGMA quick_check').all();
      return rows.length === 1 && Object.values(rows[0])[0] === 'ok';
    });
  } catch {
    return false;
  }
}

const fileBytes = async file => (await entry(file))?.size ?? 0;
const databaseSize = async paths =>
  (await fileBytes(databaseFile(paths))) + (await fileBytes(databaseFile(paths) + '-wal'));

/**
 * The finished-work part of the `mosaic prune` preview. Reads only.
 * `keptVersions` are the installed versions other than the current one that
 * stay after the version part. Throws, like other offline maintenance, when
 * the coordinator is stopped but saved work is not idle.
 */
export async function planFinishedPrune(paths, {now, running, keptVersions}) {
  const file = databaseFile(paths);
  const plan = {
    running,
    goals: [],
    requests: {count: 0, bytes: 0},
    events: {count: 0, bytes: 0},
    journals: [],
    freeBytes: 0,
    backups: [],
    partials: [],
  };
  const info = await entry(file);
  if (!info) return {...plan, ...(await backups(paths, keptVersions, null))};
  if (!info.isFile() || info.isSymbolicLink()) throw Error('Unsafe Mosaic Beta state database');
  let databaseVersion = null,
    work;
  readMaintenanceDatabase(file, db => {
    databaseVersion = db.prepare('PRAGMA user_version').get().user_version;
    work = finishedWork(db, {now});
    plan.freeBytes = freeBytes(db);
  });
  Object.assign(plan, await backups(paths, keptVersions, databaseVersion));
  plan.requests = {count: work.requests.length, bytes: work.requestBytes};
  plan.events = {count: work.events.length, bytes: work.eventBytes};
  plan.journals = await journals(paths, work.journalTasks);
  // Only goals that still hold something to remove; a pruned goal stays eligible.
  const holding = new Set([...work.requests, ...work.events, ...plan.journals].map(row => row.goalId));
  plan.goals = work.goals.filter(id => holding.has(id));
  // Saved work that is not idle skips only this section; versions still go.
  if (!running && databaseActionable(plan))
    readMaintenanceDatabase(file, db => {
      plan.notIdle = idleReason(db);
    });
  return plan;
}

/** Whether the finished-work part has anything to remove. */
export function finishedActionable(plan) {
  return Boolean(
    (databaseActionable(plan) && !plan.notIdle) ||
      plan.backups.some(backup => !backup.keep) ||
      plan.partials.length,
  );
}

/** Whether the database part has anything to prune or compact. */
export function databaseActionable(plan) {
  return Boolean(plan.goals.length || plan.freeBytes >= compactMinBytes);
}

/**
 * Why offline maintenance would refuse now, in one line plus what to do, or
 * null when saved work is idle. Other errors are not caught.
 */
export function idleReason(db) {
  try {
    assertIdle(db, {offline: true});
    return null;
  } catch (error) {
    const lines = String(error.message).split('\n');
    const inspect = lines.find(line => line.includes('first-task result --goal'))?.trim();
    return {
      reason: lines[0],
      next: inspect
        ? `Inspect it with ${inspect}, resolve it in its coding app, then run mosaic prune again.`
        : 'Resolve it, then run mosaic prune again.',
    };
  }
}

const lockedMessage = error => error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff);

/**
 * Applies the database and journal part of a preview. The caller holds the
 * maintenance lock and has checked that the coordinator is stopped. The plan
 * is read again inside the write transaction; only goals that were previewed
 * and are still eligible are pruned. Throws, changing nothing, when saved work
 * is not idle.
 */
export async function applyFinishedDatabase(paths, preview, {now}) {
  const file = databaseFile(paths),
    info = await entry(file);
  const result = {
    goals: 0,
    kept: 0,
    requests: 0,
    events: 0,
    journals: 0,
    before: 0,
    after: 0,
    vacuumed: false,
  };
  if (!info) return result;
  if (!info.isFile() || info.isSymbolicLink()) throw Error('Unsafe Mosaic Beta state database');
  result.before = await databaseSize(paths);
  const db = new DatabaseSync(file, {timeout: 5000});
  let work;
  try {
    db.exec('PRAGMA synchronous=FULL');
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (lockedMessage(error))
        throw Error('The Mosaic Beta state database is in use. Nothing was removed. Retry when it is free.', {
          cause: error,
        });
      throw error;
    }
    try {
      // Checked again under the write lock, before anything changes. Work
      // that is not idle skips this part only; the caller still removes versions.
      result.notIdle = idleReason(db);
      if (result.notIdle) {
        db.exec('ROLLBACK');
        return result;
      }
      work = finishedWork(db, {now, onlyGoals: new Set(preview.goals)});
      const update = db.prepare('UPDATE requests SET data=? WHERE id=?'),
        remove = db.prepare("DELETE FROM events WHERE seq=? AND type='model.output'");
      for (const row of work.requests) update.run(row.data, row.id);
      for (const {seq} of work.events) remove.run(seq);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
    result.kept = preview.goals.length - work.goals.length;
    result.requests = work.requests.length;
    result.events = work.events.length;
    if (work.requests.length || work.events.length || freeBytes(db) >= compactMinBytes) {
      try {
        db.exec('VACUUM');
        db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        result.vacuumed = true;
      } catch (error) {
        // The changes are already saved; only the space waits for a later run.
        if (!lockedMessage(error)) throw error;
      }
    }
  } finally {
    db.close();
  }
  result.after = await databaseSize(paths);
  // Only after the transaction commits, and never one in use.
  const changed = new Set([...work.requests, ...work.events].map(row => row.goalId));
  for (const {file: journal, goalId} of await journals(paths, work.journalTasks)) {
    const current = await entry(journal);
    if (current?.isFile()) {
      await rm(journal, {force: true});
      result.journals++;
      changed.add(goalId);
    }
  }
  result.goals = changed.size;
  return result;
}

/**
 * Removes each storage backup when no kept version needs it, and any
 * temporary backup copies. The caller holds the maintenance lock with the
 * coordinator stopped, and has applied the version part.
 */
export async function applyBackups(paths, keptVersions) {
  const file = databaseFile(paths);
  let databaseVersion = null;
  if (await entry(file))
    readMaintenanceDatabase(file, db => {
      databaseVersion = db.prepare('PRAGMA user_version').get().user_version;
    });
  const {backups: found, partials} = await backups(paths, keptVersions, databaseVersion);
  const result = {backups: [], partials: 0};
  for (const {name} of partials) {
    await rm(path.join(paths.state, name), {force: true});
    result.partials++;
  }
  for (const backup of found) {
    if (backup.keep) result.backups.push({name: backup.name, kept: backup.keep});
    else {
      await rm(path.join(paths.state, backup.name), {force: true});
      result.backups.push({name: backup.name, removed: backup.bytes});
    }
  }
  return result;
}
