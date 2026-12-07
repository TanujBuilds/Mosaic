import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile} from 'node:fs/promises';
import {locations, privateDirectories} from '../src/beta/files.mjs';
import {runPrune} from '../src/beta/prune.mjs';
import {applyBackups, finishedAgeMs, prunedResult} from '../src/beta/prune-finished.mjs';
import {runFirstTask} from '../src/beta/first-task.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {Integration} from '../src/harness/integration.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {Worker} from '../src/harness/worker.mjs';
import {command, git} from '../src/project/process.mjs';

const day = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 3, 12);
const offline = async () => ({running: false});
const out = () => {
  let text = '';
  return {write: v => (text += v), text: () => text};
};

async function home(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mosaic-prune-finished-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const paths = locations(path.join(root, 'home'), true);
  await mkdir(paths.home, {mode: 0o700});
  await privateDirectories(paths);
  return {root, paths};
}

/** Installed versions, each with the database versions its package can open. */
async function versions(paths, list, current) {
  for (const [version, database] of list) {
    await mkdir(path.join(paths.versions, version, 'runtime'), {recursive: true});
    await writeFile(path.join(paths.versions, version, 'runtime', 'file'), 'x');
    await writeFile(
      path.join(paths.versions, version, 'package-manifest.json'),
      JSON.stringify({version, ...(database ? {stateCompatibility: {settings: [1, 2], database}} : {})}),
    );
  }
  await writeFile(paths.installation, JSON.stringify({version: current}), {mode: 0o600});
}

async function repository(root, name) {
  const repo = path.join(root, name);
  await mkdir(path.join(repo, 'src'), {recursive: true});
  await mkdir(path.join(repo, 'checks'));
  await writeFile(path.join(repo, 'src/value.mjs'), 'export const value = 0;\n');
  await writeFile(
    path.join(repo, 'checks/verify.mjs'),
    "import {value} from '../src/value.mjs'; if (value !== 42) process.exit(1);\n",
  );
  await git(repo, 'init', '-q');
  await git(repo, 'config', '--local', 'user.name', 'Fixture');
  await git(repo, 'config', '--local', 'user.email', 'fixture@example.invalid');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', 'Fixture baseline');
  return repo;
}

const checksFactory = workspace => ({
  verify: async () => ({fixture: true}),
  run: checks =>
    Promise.all(
      checks.map(async check => {
        const result = await command(check.argv, {cwd: workspace.root, env: {PATH: process.env.PATH}});
        return {...result, id: check.id, argv: check.argv, passed: result.code === 0, screenshots: []};
      }),
    ),
});

// A worker that streams its reply, as a real provider does, so the
// coordinator saves `model.output` events next to the saved reply.
const provider = {
  complete: async (messages, options) => {
    const input = JSON.parse(messages.at(-1).content);
    const file = input.files.find(entry => entry.path === 'src/value.mjs');
    const content = JSON.stringify({
      type: 'submit_changes',
      paths: [],
      edits: [
        {
          path: file.path,
          action: 'write',
          baseHash: file.hash,
          content: 'export const value = 42;\n' + '// worker notes\n'.repeat(600),
        },
      ],
      summary: 'Set the fixture value',
    });
    options?.onContent?.('Reasoning about the change. '.repeat(1500));
    options?.onContent?.(content);
    return {
      content,
      model: 'fixture-model-2026',
      usage: {prompt_tokens: 120, completion_tokens: 45, total_tokens: 165},
      finishReason: 'stop',
      requestedModel: 'fixture-model',
    };
  },
};

/**
 * Real coordinator flows, one repository per goal:
 *  - old:     completed 10 days ago (one review revision, so two model calls)
 *  - recent:  completed 1 day ago
 *  - partial: stopped with a candidate, then closed as partial, 10 days ago
 *  - stopped: stopped with a candidate, still resumable
 */
async function state(t, {extraOld = false} = {}) {
  const {root, paths} = await home(t);
  let clock = NOW - 10 * day;
  const c = new Coordinator({root: paths.state, now: () => clock});
  const goals = {};
  try {
    const goal = async (name, objective) => {
      const repo = await repository(root, name);
      const prepared = c.prepareGoal(
        {
          submissionId: name,
          objective,
          acceptance: ['Run the protected check'],
          mode: 'collaborative',
          environment: 'fixture',
          project: {
            repo,
            baseCommit: await git(repo, 'rev-parse', 'HEAD'),
            readPaths: ['src/', 'checks/'],
            writePaths: ['src/'],
            checks: [{id: 'verify', argv: [process.execPath, 'checks/verify.mjs']}],
          },
        },
        'prepare-' + name,
      );
      c.activateGoal({goalId: prepared.id, hash: prepared.hash}, 'activate-' + name);
      const task = c.submitTask(
        {
          goalId: prepared.id,
          submissionId: 'task-' + name,
          kind: 'coding',
          objective: 'Change the fixture value to 42',
          acceptance: ['Pass the protected check'],
        },
        'submit-' + name,
      );
      const worker = new Worker({c, provider, checksFactory, config: {environment: 'fixture'}});
      await worker.drain();
      return {goalId: prepared.id, taskId: task.id, worker};
    };
    const complete = async (name, {revise = false} = {}) => {
      const g = await goal(name, 'Complete ' + name);
      if (revise) {
        c.review(
          {taskId: g.taskId, decision: 'revise', feedback: 'Confirm against the check'},
          'revise-' + name,
        );
        await g.worker.drain();
      }
      await new Integration({c, checksFactory}).accept(
        {taskId: g.taskId, feedback: 'Accepted after the protected check'},
        'integrate-' + name,
      );
      new Goals(c).finalize({goalId: g.goalId, summary: 'Integrated ' + name}, 'finalize-' + name);
      return g;
    };
    goals.old = await complete('old', {revise: true});
    if (extraOld) goals.old2 = await complete('old2');
    goals.partial = await goal('partial', 'Leave partial');
    c.control({goalId: goals.partial.goalId, action: 'stop'}, 'stop-partial');
    new Goals(c).finalize(
      {goalId: goals.partial.goalId, summary: 'Stopped', partial: true},
      'finalize-partial',
    );
    goals.stopped = await goal('stopped', 'Stay stopped');
    c.control({goalId: goals.stopped.goalId, action: 'stop'}, 'stop-stopped');
    clock = NOW - 1 * day;
    goals.recent = await complete('recent');
  } finally {
    c.close();
  }
  return {root, paths, goals};
}

const database = paths => path.join(paths.state, 'harness.sqlite3');
function rows(paths, sql, ...args) {
  const db = new DatabaseSync(database(paths), {readOnly: true});
  try {
    return db.prepare(sql).all(...args);
  } finally {
    db.close();
  }
}
const goalRows = (paths, goalId) =>
  JSON.stringify({
    requests: rows(
      paths,
      "SELECT r.* FROM requests r JOIN records t ON t.kind='task' AND t.id=r.task_id WHERE json_extract(t.data,'$.goalId')=? ORDER BY r.rowid",
      goalId,
    ),
    events: rows(paths, 'SELECT * FROM events WHERE goal_id=? ORDER BY seq', goalId),
  });
const untouchedTables = paths =>
  JSON.stringify([
    ...['records', 'commands', 'submissions'].map(table =>
      rows(paths, `SELECT rowid AS r, * FROM ${table} ORDER BY rowid`),
    ),
    rows(paths, 'SELECT * FROM blobs ORDER BY hash'),
  ]);
const journal = (paths, taskId) => path.join(paths.state, 'coding', 'jobs', taskId + '.jsonl');
const exists = file =>
  lstat(file).then(
    () => true,
    () => false,
  );

/** Every output the owner reads about a goal, at one fixed time. */
async function outputs(t, paths, goalId) {
  t.mock.timers.enable({apis: ['Date'], now: NOW});
  const c = new Coordinator({root: paths.state, beta: true, now: () => NOW});
  try {
    const d = new Dispatcher({c, config: {beta: true}});
    const invoke = (name, input) => d.invoke(name, input);
    const first = out();
    await runFirstTask(paths, ['result', '--goal', goalId], {invoke, output: first});
    const taskId = c.store.tasksForGoal(goalId)[0].id;
    const json = value => JSON.stringify(value);
    return {
      scorecard: json(await invoke('outcomes_report', {goalId, format: 'scorecard'})),
      report: json(await invoke('outcomes_report', {goalId})),
      allReport: json(await invoke('outcomes_report', {limit: 100})),
      goal: json(await invoke('goal_get', {goalId})),
      goals: json(await invoke('goal_get', {})),
      ownerView: json(await invoke('owner_goal_view', {goalId})),
      codingResult: json(await invoke('owner_goal_view', {goalId, view: 'coding_result'})),
      observer: json(await invoke('observer_snapshot', {goalId})),
      observerAll: json(await invoke('observer_snapshot', {})),
      timeline: json(await invoke('observer_timeline', {goalId, recent: true, limit: 200})),
      activity: json(await invoke('observer_current_activity', {})),
      taskEvidence: json(await invoke('task_evidence', {taskId})),
      firstTask: first.text(),
      replay: json(new Goals(c).finalize({goalId, summary: 'Integrated old'}, 'finalize-old')),
      replayIntegrate: json(
        await new Integration({c, checksFactory}).accept(
          {taskId, feedback: 'Accepted after the protected check'},
          'integrate-old',
        ),
      ),
    };
  } finally {
    c.close();
    t.mock.timers.reset();
  }
}

test('pruned stubs keep only the model, usage and the time, with a marker', () => {
  assert.deepEqual(
    prunedResult({content: 'x', model: 'm', usage: null, finishReason: 'stop', requestedModel: 'r'}),
    {pruned: true, model: 'm', usage: null, textReply: true},
  );
  assert.deepEqual(prunedResult({answer: 'y'}), {pruned: true});
  assert.equal(finishedAgeMs, 7 * day);
});

test('pruning a completed goal keeps every owner-facing output byte for byte', async t => {
  const {paths, goals} = await state(t);
  await versions(
    paths,
    [
      ['0.2.0', [0, 1, 2, 3]],
      ['0.3.0', [0, 1, 2, 3]],
    ],
    '0.3.0',
  );
  const oldTasks = [goals.old.taskId];
  // The completed goal really has the data this prune removes.
  assert.ok(
    rows(paths, "SELECT 1 FROM requests WHERE task_id=? AND kind='model'", goals.old.taskId).length >= 2,
  );
  assert.ok(
    rows(paths, "SELECT 1 FROM events WHERE task_id=? AND type='model.output'", goals.old.taskId).length > 50,
  );
  assert.ok(await exists(journal(paths, goals.old.taskId)));
  const before = await outputs(t, paths, goals.old.goalId);
  const keep = Object.fromEntries(
    ['partial', 'stopped', 'recent'].map(name => [name, goalRows(paths, goals[name].goalId)]),
  );
  const tables = untouchedTables(paths);
  const keptJournals = await Promise.all(
    ['partial', 'stopped', 'recent'].map(name => readFile(journal(paths, goals[name].taskId), 'utf8')),
  );
  const sizeBefore = (await lstat(database(paths))).size;

  const preview = out();
  assert.equal(
    await runPrune(paths, [], {output: preview, ask: async () => 'n', now: () => NOW, status: offline}),
    false,
  );
  assert.match(preview.text(), /Finished work \(1 goal completed more than 7 days ago\)/);
  assert.match(
    preview.text(),
    /remove {2}2 saved model replies \([\d.]+ MB\); their model names and token usage stay/,
  );
  assert.match(preview.text(), /remove {2}\d+ live model output entries/);
  assert.match(preview.text(), /remove {2}1 coding job journal/);
  assert.match(
    preview.text(),
    /Never touched: your settings, keys, tasks, commits, reviews and saved command replies\./,
  );
  assert.equal(untouchedTables(paths), tables, 'declining changes nothing');

  const applied = out();
  assert.equal(await runPrune(paths, ['--yes'], {output: applied, now: () => NOW, status: offline}), true);
  assert.match(
    applied.text(),
    /Removed 2 saved model replies, \d+ live model output entries, 1 coding job journal from 1 finished goal\./,
  );
  assert.match(applied.text(), /Database: [\d.]+ MB before, [\d.]+ MB after\./);

  // What was removed.
  for (const row of rows(paths, "SELECT data FROM requests WHERE task_id=? AND kind='model'", ...oldTasks)) {
    const {result} = JSON.parse(row.data);
    assert.deepEqual(Object.keys(result).sort(), ['model', 'pruned', 'textReply', 'usage']);
  }
  const outputEvents = rows(
    paths,
    "SELECT seq FROM events WHERE task_id=? AND type='model.output'",
    goals.old.taskId,
  );
  assert.equal(outputEvents.length, 0);
  assert.equal(await exists(journal(paths, goals.old.taskId)), false);
  // VACUUM gave the space back.
  assert.ok((await lstat(database(paths))).size < sizeBefore, 'the database file shrank');

  // What stayed.
  assert.deepEqual(await outputs(t, paths, goals.old.goalId), before);
  assert.equal(untouchedTables(paths), tables, 'records, commands, submissions and blobs are unchanged');
  for (const name of ['partial', 'stopped', 'recent'])
    assert.equal(goalRows(paths, goals[name].goalId), keep[name], name);
  assert.deepEqual(
    await Promise.all(
      ['partial', 'stopped', 'recent'].map(name => readFile(journal(paths, goals[name].taskId), 'utf8')),
    ),
    keptJournals,
  );
  assert.ok(await exists(path.join(paths.state, 'coding', 'artifacts', goals.old.taskId, 'worktree')));
  assert.deepEqual(
    rows(
      paths,
      "SELECT json_extract(data,'$.status') AS s FROM records WHERE kind='goal' AND id=?",
      goals.old.goalId,
    ).map(row => row.s),
    ['completed'],
  );

  // A second prune finds nothing more to remove.
  const again = out();
  assert.equal(await runPrune(paths, ['--yes'], {output: again, now: () => NOW, status: offline}), true);
  assert.match(again.text(), /Nothing to remove\./);

  // A coordinator restart recovers cleanly, and the goal stays completed.
  const owner = 'restart-owner';
  const c = new Coordinator({root: paths.state, now: () => NOW});
  try {
    c.acquireWorker(owner);
    const worker = new Worker({c, owner, provider, checksFactory, config: {environment: 'fixture'}});
    const d = new Dispatcher({c, worker});
    await d.recoverOperations(owner);
    await worker.executeTick();
    await worker.close();
    assert.equal(c.getGoal(goals.old.goalId).status, 'completed');
    assert.equal(c.getGoal(goals.old.goalId).tasks[0].status, 'accepted');
    c.releaseWorker(owner);
  } finally {
    c.close();
  }
  assert.deepEqual(await outputs(t, paths, goals.old.goalId), before);
});

test('a running coordinator skips finished work but versions are still removed', async t => {
  const {paths, goals} = await state(t);
  await versions(
    paths,
    [
      ['0.1.0', [0, 1, 2, 3]],
      ['0.2.0', [0, 1, 2, 3]],
      ['0.3.0', [0, 1, 2, 3]],
    ],
    '0.3.0',
  );
  await writeFile(path.join(paths.state, 'harness.sqlite3.v1-backup'), 'backup');
  const tables = goalRows(paths, goals.old.goalId);
  const output = out();
  const status = async () => ({
    running: true,
    launchd: true,
    label: 'com.mosaic.beta',
    plist: '/Users/someone/Library/LaunchAgents/com.mosaic.beta.plist',
  });
  assert.equal(await runPrune(paths, ['--yes'], {output, now: () => NOW, status}), true);
  const text = output.text();
  assert.match(text, /Finished work \(skipped: the coordinator is running\)/);
  assert.match(text, /later {3}2 saved model replies .*from 1 goal completed more than 7 days ago/);
  assert.match(text, /launchctl bootout gui\/\d+\/com\.mosaic\.beta/);
  assert.match(
    text,
    /launchctl bootstrap gui\/\d+ '\/Users\/someone\/Library\/LaunchAgents\/com\.mosaic\.beta\.plist'/,
  );
  assert.match(text, /Storage backup \(skipped: the coordinator is running\)/);
  assert.deepEqual((await readdir(paths.versions)).sort(), ['0.2.0', '0.3.0']);
  assert.equal(goalRows(paths, goals.old.goalId), tables);
  assert.ok(await exists(journal(paths, goals.old.taskId)));
  assert.ok(await exists(path.join(paths.state, 'harness.sqlite3.v1-backup')));

  // A coordinator in the foreground gets the Ctrl-C wording.
  const foreground = out();
  await runPrune(paths, [], {
    output: foreground,
    ask: async () => 'n',
    now: () => NOW,
    status: async () => ({running: true}),
  });
  assert.match(
    foreground.text(),
    /press Ctrl-C in the Terminal running the coordinator, then run mosaic prune again/,
  );
  assert.match(foreground.text(), /mosaic serve/);
});

test('saved work that is not idle skips finished work but versions are still removed', async t => {
  const {root, paths, goals} = await state(t);
  await versions(
    paths,
    [
      ['0.1.0', [0, 1, 2, 3]],
      ['0.2.0', [0, 1, 2, 3]],
      ['0.3.0', [0, 1, 2, 3]],
    ],
    '0.3.0',
  );
  // An active goal in another project.
  const repo = await repository(root, 'active');
  const c = new Coordinator({root: paths.state, now: () => NOW});
  let activeId;
  try {
    const g = c.prepareGoal(
      {
        submissionId: 'active',
        objective: 'Still active',
        acceptance: ['Pass'],
        mode: 'collaborative',
        environment: 'fixture',
        project: {
          repo,
          baseCommit: await git(repo, 'rev-parse', 'HEAD'),
          readPaths: ['src/'],
          writePaths: ['src/'],
          checks: [{id: 'verify', argv: [process.execPath, 'checks/verify.mjs']}],
        },
      },
      'prepare-active',
    );
    c.activateGoal({goalId: g.id, hash: g.hash}, 'activate-active');
    activeId = g.id;
  } finally {
    c.close();
  }
  const tables = untouchedTables(paths),
    old = goalRows(paths, goals.old.goalId);
  const first = out();
  assert.equal(await runPrune(paths, ['--yes'], {output: first, now: () => NOW, status: offline}), true);
  assert.match(first.text(), /Finished work \(skipped: saved work is not idle\)/);
  assert.match(first.text(), /later {3}2 saved model replies .*from 1 goal completed more than 7 days ago/);
  assert.match(first.text(), /Mosaic Beta has prepared, active or unresolved work\./);
  assert.match(
    first.text(),
    /Inspect it with .*first-task result --goal [0-9a-f-]{36}, resolve it in its coding app/,
  );
  assert.deepEqual((await readdir(paths.versions)).sort(), ['0.2.0', '0.3.0']);
  assert.equal(untouchedTables(paths), tables);
  assert.equal(goalRows(paths, goals.old.goalId), old);
  assert.ok(await exists(journal(paths, goals.old.taskId)));

  // Work that appears after the preview is found again under the lock: the
  // finished-work transaction rolls back, and versions still go.
  await mkdir(path.join(paths.versions, '0.1.5'));
  const setStatus = status => {
    const db = new DatabaseSync(database(paths));
    db.prepare("UPDATE records SET data=json_set(data,'$.status',?) WHERE kind='goal' AND id=?").run(
      status,
      activeId,
    );
    db.close();
  };
  setStatus('stopped');
  const preview = out();
  assert.equal(
    await runPrune(paths, [], {
      output: preview,
      now: () => NOW,
      status: offline,
      ask: async () => {
        setStatus('active');
        return 'y';
      },
    }),
    true,
  );
  assert.match(preview.text(), /Finished work \(1 goal completed/);
  assert.match(preview.text(), /remove {2}0\.1\.5/);
  assert.match(
    preview.text(),
    /Skipped finished work: Mosaic Beta has prepared, active or unresolved work\./,
  );
  assert.deepEqual((await readdir(paths.versions)).sort(), ['0.2.0', '0.3.0']);
  assert.equal(untouchedTables(paths), tables);
  assert.equal(goalRows(paths, goals.old.goalId), old);
  assert.ok(await exists(journal(paths, goals.old.taskId)));
});

test('a goal that changes between the preview and the apply is not pruned', async t => {
  const {paths, goals} = await state(t, {extraOld: true});
  await versions(paths, [['0.3.0', [0, 1, 2, 3]]], '0.3.0');
  const old2 = goalRows(paths, goals.old2.goalId);
  const output = out();
  await runPrune(paths, [], {
    output,
    now: () => NOW,
    status: offline,
    ask: async () => {
      // Between the preview and the apply, one goal stops being completed.
      const db = new DatabaseSync(database(paths));
      db.prepare(
        "UPDATE records SET data=json_set(data,'$.status','stopped') WHERE kind='goal' AND id=?",
      ).run(goals.old2.goalId);
      db.close();
      return 'y';
    },
  });
  assert.match(output.text(), /Finished work \(2 goals completed more than 7 days ago\)/);
  assert.match(output.text(), /from 1 finished goal\./);
  assert.match(output.text(), /Kept 1 goal: changed since the preview\./);
  assert.equal(goalRows(paths, goals.old2.goalId), old2);
  assert.ok(await exists(journal(paths, goals.old2.taskId)));
  assert.equal(await exists(journal(paths, goals.old.taskId)), false);

  // A goal that only becomes old enough after the preview waits for the next run.
  const recent = goalRows(paths, goals.recent.goalId);
  let calls = 0;
  const later = out();
  await runPrune(paths, ['--yes'], {
    output: later,
    now: () => (calls++ ? NOW + 7 * day : NOW),
    status: offline,
  });
  assert.equal(goalRows(paths, goals.recent.goalId), recent);
});

test('each storage backup goes only when no kept version needs it; temporary copies always go', async t => {
  const {paths} = await home(t);
  const store = new DatabaseSync(database(paths));
  store.exec(
    'CREATE TABLE records(kind TEXT, id TEXT, data TEXT); CREATE TABLE requests(id TEXT, task_id TEXT, kind TEXT, status TEXT, data TEXT); CREATE TABLE events(seq INTEGER PRIMARY KEY, goal_id TEXT, task_id TEXT, type TEXT, data TEXT); PRAGMA user_version=3;',
  );
  store.close();
  const backup = path.join(paths.state, 'harness.sqlite3.v1-backup');
  const partial = path.join(
    paths.state,
    'harness.sqlite3.v1-backup.0f5a1c2e-1111-4222-8333-944455556666.partial',
  );
  const backupV2 = path.join(paths.state, 'harness.sqlite3.v2-backup');
  await writeFile(backup, 'x'.repeat(4096));
  await writeFile(backupV2, 'x'.repeat(4096));
  await writeFile(partial, 'x');
  await writeFile(partial + '-journal', 'x');
  // The rollback version (0.2.0) predates storage version 3.
  await versions(
    paths,
    [
      ['0.1.0', null],
      ['0.2.0', [0, 1]],
      ['0.3.0', [0, 1, 2, 3]],
    ],
    '0.3.0',
  );
  const kept = out();
  assert.equal(await runPrune(paths, ['--yes'], {output: kept, now: () => NOW, status: offline}), true);
  assert.match(
    kept.text(),
    /keep {4}harness\.sqlite3\.v1-backup \([\d.]+ MB, needed to roll back to 0\.2\.0\)/,
  );
  assert.match(kept.text(), /remove {2}2 unfinished backup copies/);
  assert.match(kept.text(), /Kept harness\.sqlite3\.v1-backup: needed to roll back to 0\.2\.0\./);
  assert.match(kept.text(), /Kept harness\.sqlite3\.v2-backup: needed to roll back to 0\.2\.0\./);
  assert.ok(await exists(backup));
  assert.ok(await exists(backupV2));
  assert.equal(await exists(partial), false);
  assert.equal(await exists(partial + '-journal'), false);
  assert.deepEqual((await readdir(paths.versions)).sort(), ['0.2.0', '0.3.0']);

  // Once the rollback version can open version 3, nothing needs the backup.
  await writeFile(
    path.join(paths.versions, '0.2.0', 'package-manifest.json'),
    JSON.stringify({version: '0.2.0', stateCompatibility: {settings: [1, 2], database: [0, 1, 2, 3]}}),
  );
  const removed = out();
  await runPrune(paths, [], {output: removed, ask: async () => 'y', now: () => NOW, status: offline});
  assert.match(removed.text(), /remove {2}harness\.sqlite3\.v1-backup/);
  assert.match(removed.text(), /Removed harness\.sqlite3\.v1-backup/);
  assert.match(removed.text(), /Removed harness\.sqlite3\.v2-backup/);
  assert.equal(await exists(backup), false);
  assert.equal(await exists(backupV2), false);
});

test('a storage backup stays when the upgraded database fails its integrity check', async t => {
  const {paths} = await home(t);
  const store = new DatabaseSync(database(paths));
  store.exec(
    'PRAGMA page_size=4096; CREATE TABLE records(kind TEXT, id TEXT, data TEXT); CREATE TABLE requests(id TEXT, task_id TEXT, kind TEXT, status TEXT, data TEXT); CREATE TABLE events(seq INTEGER PRIMARY KEY, goal_id TEXT, task_id TEXT, type TEXT, data TEXT); CREATE INDEX records_id ON records(id); PRAGMA user_version=3;',
  );
  const insert = store.prepare("INSERT INTO records VALUES ('goal', ?, ?)");
  for (let i = 0; i < 400; i++) insert.run('g' + i, 'x'.repeat(200));
  store.close();
  // Overwrite the last page, past the header and schema, so the file still
  // opens but its pages no longer check out.
  const bytes = await readFile(database(paths));
  bytes.fill(0xa5, bytes.length - 4096 + 8, bytes.length);
  await writeFile(database(paths), bytes);
  const backup = path.join(paths.state, 'harness.sqlite3.v1-backup');
  await writeFile(backup, 'x'.repeat(4096));
  // No kept version needs version 1, so only the failed check keeps the backup.
  assert.deepEqual(await applyBackups(paths, []), {
    backups: [
      {
        name: 'harness.sqlite3.v1-backup',
        kept: 'the storage version 3 database did not pass its integrity check',
      },
    ],
    partials: 0,
  });
  assert.ok(await exists(backup));
});
