import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {lstatSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {deflateRawSync} from 'node:zlib';
import {canonical, digest} from '../src/harness/contracts.mjs';
import {Store, blobMinBytes, schemaVersion} from '../src/harness/store.mjs';

// The exact schema SQL Store ran before storage version 2. Kept here because
// the current Store no longer creates version 1 databases.
const v1Schema = String.raw`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
   CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
   -- The kind-only index also orders matching rows by rowid. The primary
   -- key orders by id and requires a temporary sort of full record payloads.
   CREATE INDEX IF NOT EXISTS records_kind ON records(kind);
   CREATE INDEX IF NOT EXISTS records_unfinished_tasks ON records(kind) WHERE kind='task' AND CASE WHEN json_valid(data) THEN COALESCE(json_extract(data,'$.status') NOT IN ('accepted','failed','partial','cancelled'),1) ELSE 1 END;
   CREATE INDEX IF NOT EXISTS records_finished_writer_tasks ON records(kind) WHERE kind='task' AND json_valid(data) AND json_extract(data,'$.status') IN ('accepted','failed','partial','cancelled') AND COALESCE(json_extract(data,'$.native.writerActive'),0) NOT IN (0,'');
   CREATE INDEX IF NOT EXISTS records_task_goal ON records(CASE WHEN json_valid(data) THEN json_extract(data,'$.goalId') END) WHERE kind='task';
   CREATE INDEX IF NOT EXISTS records_operation_task ON records(CASE WHEN json_valid(data) THEN json_extract(data,'$.taskId') END) WHERE kind='operation';
   CREATE INDEX IF NOT EXISTS records_escaped_nul ON records(kind) WHERE instr(data,'\u0000')>0;
   CREATE INDEX IF NOT EXISTS records_json_unreadable ON records(kind) WHERE NOT json_valid(data);
   CREATE TABLE IF NOT EXISTS submissions(kind TEXT NOT NULL,scope TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(kind,scope,key));
   CREATE TABLE IF NOT EXISTS commands(key TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,goal_id TEXT,task_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL);
   -- The rowid suffix is the event sequence. Index an identity expression
   -- so existing task_id queries keep their separate non-output index.
   CREATE INDEX IF NOT EXISTS events_task_last ON events(+task_id) WHERE task_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS events_task_activity ON events(task_id) WHERE type!='model.output';
   CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(task_id,key));
   CREATE INDEX IF NOT EXISTS requests_task ON requests(task_id,kind);
   PRAGMA user_version=1;`;

function stateRoot(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'harness-storage-v2-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
const databaseFile = dir => path.join(dir, 'harness.sqlite3');
const backupFile = dir => databaseFile(dir) + '.v1-backup';

// A task shaped like the saved copies in operation and effect replies: a spec,
// check output and a diff. `variant` changes only a few fields.
function savedTask(id, {lines = 400, variant = 0} = {}) {
  const diff = [];
  for (let i = 0; i < lines; i++)
    diff.push(`+export const value${i} = compute(${i}, 'step ${i % 17}'); // keeps line ${i} stable`);
  return {
    id,
    goalId: 'goal-1',
    goalVersion: 1,
    status: variant ? 'accepted' : 'ready_to_integrate',
    spec: {
      kind: 'coding',
      actor: 'deepseek',
      objective: `Implement the change for ${id}`,
      acceptance: ['Checks pass', 'Reviewer accepts the diff'],
      writePaths: ['src/', 'test/'],
    },
    native: {writerActive: false, commit: 'a'.repeat(40)},
    checks: [
      {id: 'unit', exitCode: 0, stdout: 'ok 1 - stores\nok 2 - reads\n'.repeat(20), stderr: ''},
      {id: 'format', exitCode: 0, stdout: 'All matched files use Prettier code style!\n', stderr: ''},
    ],
    result: {summary: `Finished ${id} (${variant})`, diff: diff.join('\n'), files: ['src/value.mjs']},
    updatedAt: 1764720000000 + variant,
  };
}

function writeV1Database(dir, {records, commands}) {
  const db = new DatabaseSync(databaseFile(dir));
  try {
    db.exec(v1Schema);
    const record = db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)');
    for (const [kind, value] of records) record.run(kind, value.id, canonical(value));
    const command = db.prepare('INSERT INTO commands(key,hash,result) VALUES(?,?,?)');
    for (const [key, input, result] of commands) command.run(key, digest(input), canonical(result));
  } finally {
    db.close();
  }
}

function rawRows(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return {
      version: db.prepare('PRAGMA user_version').get().user_version,
      records: db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(),
      commands: db.prepare('SELECT key,hash,result FROM commands ORDER BY key').all(),
      commandColumns: db
        .prepare("SELECT name FROM pragma_table_info('commands')")
        .all()
        .map(row => row.name),
      blobsTable: Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='blobs'").get()),
    };
  } finally {
    db.close();
  }
}

// Realistic version 1 state: two operations return the identical task, an
// effect and a command carry a task too, and small results stay small.
function realisticState() {
  const task = savedTask('task-1'),
    accepted = savedTask('task-1', {variant: 1}),
    goal = {
      id: 'goal-1',
      status: 'active',
      version: 1,
      manifest: {objective: 'Ship it', notes: 'n'.repeat(4000)},
    };
  const records = [
    ['goal', goal],
    ['task', accepted],
    ['operation', {id: 'op-a', name: 'task_integrate', taskId: 'task-1', status: 'completed', result: task}],
    ['operation', {id: 'op-b', name: 'task_integrate', taskId: 'task-1', status: 'completed', result: task}],
    ['operation', {id: 'op-small', name: 'task_status', status: 'completed', result: {ok: true}}],
    ['operation', {id: 'op-pending', name: 'task_integrate', taskId: 'task-1', status: 'pending'}],
    ['operation', {id: 'op-null', name: 'task_status', status: 'completed', result: null}],
    ['effect', {id: 'effect-1', hash: 'h'.repeat(64), status: 'completed', result: {task: accepted}}],
    [
      'effect',
      {id: 'effect-small', hash: 'e'.repeat(64), status: 'completed', result: {commit: 'b'.repeat(40)}},
    ],
  ];
  const commands = [
    ['accept-1', {op: 'task.accept', taskId: 'task-1'}, accepted],
    ['integrate-a', {op: 'operation.launch', name: 'task_integrate'}, task],
    ['prepare-1', {op: 'goal.prepare'}, goal],
    ['status-1', {op: 'task.status'}, {id: 'task-1', status: 'accepted'}],
    ['nothing-1', {op: 'noop'}, null],
  ];
  return {records, commands, task, accepted};
}

const sameBytes = (actual, expected) => assert.equal(canonical(actual), expected);

test('a version 1 database migrates on open and reads and replays byte for byte', t => {
  const dir = stateRoot(t),
    state = realisticState();
  writeV1Database(dir, state);
  const before = rawRows(databaseFile(dir));
  assert.equal(before.version, 1);

  const store = new Store(dir);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
    // Every record reads back as the original canonical row bytes, key order included.
    for (const row of before.records) {
      const value = store.get(row.kind, row.id);
      sameBytes(value, row.data);
      assert.deepEqual(Object.keys(value), Object.keys(JSON.parse(row.data)));
      assert.deepEqual(store.maybe(row.kind, row.id), JSON.parse(row.data));
    }
    for (const kind of ['goal', 'task', 'operation', 'effect'])
      assert.deepEqual(
        store.all(kind).map(canonical),
        before.records.filter(row => row.kind === kind).map(row => row.data),
      );
    // Each command replays its saved result without running again.
    for (const [key, input] of state.commands) {
      const original = before.commands.find(row => row.key === key);
      sameBytes(
        store.command(key, input, () => assert.fail('a saved command must replay')),
        original.result,
      );
      assert.deepEqual(store.savedCommand(key), {hash: original.hash, result: JSON.parse(original.result)});
      assert.throws(() => store.command(key, {op: 'different'}, () => null), /Idempotency key conflict/);
    }

    // Large results moved to blobs; small ones stayed inline.
    const stored = (kind, id) =>
      JSON.parse(store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id).data);
    const taskHash = digest(state.task);
    for (const id of ['op-a', 'op-b']) {
      assert.equal(stored('operation', id).resultBlob, taskHash);
      assert.equal(Object.hasOwn(stored('operation', id), 'result'), false);
    }
    assert.equal(stored('effect', 'effect-1').resultBlob, digest({task: state.accepted}));
    for (const [kind, id] of [
      ['operation', 'op-small'],
      ['operation', 'op-null'],
      ['effect', 'effect-small'],
    ])
      assert.equal(Object.hasOwn(stored(kind, id), 'resultBlob'), false);
    for (const [kind, id] of [
      ['goal', 'goal-1'],
      ['task', 'task-1'],
      ['operation', 'op-small'],
      ['operation', 'op-pending'],
      ['effect', 'effect-small'],
    ])
      assert.equal(
        store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id).data,
        before.records.find(row => row.kind === kind && row.id === id).data,
      );
    const commandRow = key => store.db.prepare('SELECT result,blob FROM commands WHERE key=?').get(key);
    assert.deepEqual({...commandRow('integrate-a')}, {result: 'null', blob: taskHash});
    assert.deepEqual({...commandRow('accept-1')}, {result: 'null', blob: digest(state.accepted)});
    assert.equal(commandRow('prepare-1').blob, digest(JSON.parse(before.records[0].data)));
    assert.equal(commandRow('status-1').blob, null);
    assert.deepEqual({...commandRow('nothing-1')}, {result: 'null', blob: null});

    // The identical task is stored once: op-a, op-b and integrate-a share a blob.
    const blobs = store.db.prepare('SELECT hash,size FROM blobs ORDER BY hash').all();
    assert.deepEqual(
      blobs.map(row => row.hash),
      [taskHash, digest(state.accepted), digest({task: state.accepted}), commandRow('prepare-1').blob].sort(),
    );
    assert.equal(blobs.find(row => row.hash === taskHash).size, Buffer.byteLength(canonical(state.task)));
  } finally {
    store.close();
  }

  // The automatic backup is a private, complete version 1 copy.
  const backup = rawRows(backupFile(dir));
  assert.equal(backup.version, 1);
  assert.deepEqual(backup.records, before.records);
  assert.deepEqual(backup.commands, before.commands);
  assert.equal(backup.blobsTable, false);
  assert.equal(statSync(backupFile(dir)).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(dir).filter(name => name.includes('.partial')),
    [],
  );

  // Reopening a version 2 database changes nothing and keeps the backup.
  const backupStat = statSync(backupFile(dir));
  const again = new Store(dir);
  try {
    sameBytes(again.get('operation', 'op-a'), before.records.find(row => row.id === 'op-a').data);
  } finally {
    again.close();
  }
  assert.equal(statSync(backupFile(dir)).mtimeMs, backupStat.mtimeMs);
});

test('a migration that fails or is killed before commit leaves a valid version 1 database', t => {
  const dir = stateRoot(t),
    state = realisticState();
  writeV1Database(dir, state);
  const original = rawRows(databaseFile(dir));
  const assertUntouched = () => {
    const now = rawRows(databaseFile(dir));
    assert.equal(now.version, 1);
    assert.deepEqual(now.records, original.records);
    assert.deepEqual(now.commands, original.commands);
    assert.deepEqual(now.commandColumns, ['key', 'hash', 'result']);
    assert.equal(now.blobsTable, false);
  };

  let backupIdentity = null;
  for (const step of ['backup', 'commit']) {
    assert.throws(
      () =>
        new Store(dir, {
          migrationStep(at) {
            if (at === step) throw Error('Simulated migration failure at ' + at);
          },
        }),
      new RegExp('Simulated migration failure at ' + step),
    );
    assertUntouched();
    // A retry on unchanged data keeps the first attempt's backup file.
    const info = statSync(backupFile(dir));
    backupIdentity ??= `${info.ino}:${info.mtimeMs}`;
    assert.equal(`${info.ino}:${info.mtimeMs}`, backupIdentity);
  }

  // A hard kill after every row is rewritten, just before COMMIT.
  const script =
    `import {Store} from ${JSON.stringify(new URL('../src/harness/store.mjs', import.meta.url).href)};` +
    `new Store(${JSON.stringify(dir)}, {migrationStep(step) {` +
    `if (step === 'commit') process.kill(process.pid, 'SIGKILL');}});`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assertUntouched();

  // A row added between attempts (for example by an older build after a
  // rollback) makes the earlier backup stale, so the next attempt replaces it.
  const backupBefore = rawRows(backupFile(dir));
  assert.deepEqual(backupBefore.records, original.records);
  const db = new DatabaseSync(databaseFile(dir));
  db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)').run(
    'operation',
    'op-later',
    canonical({id: 'op-later', name: 'task_integrate', status: 'completed', result: state.task}),
  );
  db.close();

  const store = new Store(dir);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
    for (const row of original.records) sameBytes(store.get(row.kind, row.id), row.data);
    sameBytes(store.get('operation', 'op-later').result, canonical(state.task));
    for (const [key, input] of state.commands)
      sameBytes(
        store.command(key, input, () => assert.fail('replay')),
        original.commands.find(row => row.key === key).result,
      );
  } finally {
    store.close();
  }
  const refreshed = rawRows(backupFile(dir));
  assert.equal(refreshed.version, 1);
  assert.deepEqual(
    refreshed.records.filter(row => row.id !== 'op-later'),
    original.records,
  );
  assert.ok(refreshed.records.some(row => row.id === 'op-later'));
  assert.equal(statSync(backupFile(dir)).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(dir).filter(name => name.includes('.partial')),
    [],
  );
});

test('the upgrade waits while a coordinator still holds the database', t => {
  const dir = stateRoot(t);
  writeV1Database(dir, realisticState());
  const original = rawRows(databaseFile(dir));
  const setLease = lease => {
    const db = new DatabaseSync(databaseFile(dir));
    db.prepare("INSERT OR REPLACE INTO records(kind,id,data) VALUES('lease','coordinator',?)").run(
      typeof lease === 'string' ? lease : canonical(lease),
    );
    db.close();
  };
  // A live process other than this one: the parent of the test runner.
  for (const lease of [
    {id: 'coordinator', token: 't', generation: 'g', pid: process.ppid, host: os.hostname(), at: 1},
    {id: 'coordinator', token: 't', generation: 'g', pid: 1, host: 'some-other-host', at: 1},
    'not json',
  ]) {
    setLease(lease);
    assert.throws(() => new Store(dir), /coordinator may still be running/);
    const now = rawRows(databaseFile(dir));
    assert.equal(now.version, 1);
    assert.equal(now.blobsTable, false);
    assert.equal(lstatSync(backupFile(dir), {throwIfNoEntry: false}), undefined);
  }
  // A lease left by a coordinator that has exited does not block the upgrade.
  const exited = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], {encoding: 'utf8'});
  setLease({
    id: 'coordinator',
    token: 't',
    generation: 'g',
    pid: Number(exited.stdout.trim()),
    host: os.hostname(),
    at: 1,
  });
  const store = new Store(dir);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
    for (const row of original.records) sameBytes(store.get(row.kind, row.id), row.data);
  } finally {
    store.close();
  }
});

test('the upgrade refuses to start without enough free disk space', t => {
  const dir = stateRoot(t);
  writeV1Database(dir, realisticState());
  const original = rawRows(databaseFile(dir));
  assert.throws(
    () => new Store(dir, {freeBytes: () => 1024}),
    /needs about \d+ MB of free disk space, and 1 MB is free\. .*Nothing was changed\./,
  );
  const now = rawRows(databaseFile(dir));
  assert.equal(now.version, 1);
  assert.deepEqual(now.records, original.records);
  assert.equal(lstatSync(backupFile(dir), {throwIfNoEntry: false}), undefined);
  new Store(dir, {freeBytes: () => Number.MAX_SAFE_INTEGER}).close();
  assert.equal(rawRows(databaseFile(dir)).version, schemaVersion);
});

test('old temporary backup files are removed and new ones are private', t => {
  const dir = stateRoot(t);
  writeV1Database(dir, realisticState());
  const stale = path.join(dir, 'harness.sqlite3.v1-backup.0000.partial'),
    staleJournal = stale + '-journal',
    recent = path.join(dir, 'harness.sqlite3.v1-backup.1111.partial');
  for (const file of [stale, staleJournal, recent]) writeFileSync(file, 'partial copy');
  const old = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(stale, old, old);
  utimesSync(staleJournal, old, old);
  new Store(dir).close();
  // A recent one may belong to another process migrating right now.
  assert.deepEqual(
    readdirSync(dir)
      .filter(name => name.includes('.partial'))
      .sort(),
    [path.basename(recent)],
  );
  assert.equal(statSync(backupFile(dir)).mode & 0o777, 0o600);
});

test('a new database is created at the current version and round-trips large results', t => {
  const dir = stateRoot(t),
    store = new Store(dir);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
    assert.deepEqual(
      store.db
        .prepare("SELECT name FROM pragma_table_info('commands')")
        .all()
        .map(row => row.name),
      ['key', 'hash', 'result', 'blob'],
    );
    const task = savedTask('fresh-task'),
      operation = {id: 'op-1', name: 'task_integrate', status: 'completed', result: task};
    assert.equal(store.put('operation', operation), operation);
    assert.deepEqual(store.get('operation', 'op-1'), operation);
    sameBytes(store.get('operation', 'op-1'), canonical(operation));
    sameBytes(store.all('operation')[0], canonical(operation));
    assert.equal(
      JSON.parse(store.db.prepare("SELECT data FROM records WHERE id='op-1'").get().data).resultBlob,
      digest(task),
    );
    // A later put with a small result goes back inline.
    store.put('operation', {...operation, result: {ok: true}});
    assert.deepEqual(store.get('operation', 'op-1').result, {ok: true});
    assert.equal(
      store.db.prepare("SELECT data FROM records WHERE id='op-1'").get().data.includes('resultBlob'),
      false,
    );
    // Exactly at the threshold the result moves; one byte below it stays inline.
    for (const [id, bytes, moved] of [
      ['edge-in', blobMinBytes, true],
      ['edge-out', blobMinBytes - 1, false],
    ]) {
      const result = 'x'.repeat(bytes - 2);
      assert.equal(Buffer.byteLength(canonical(result)), bytes);
      store.put('effect', {id, result});
      assert.equal(store.get('effect', id).result, result);
      assert.equal(
        store.db
          .prepare("SELECT data FROM records WHERE kind='effect' AND id=?")
          .get(id)
          .data.includes('resultBlob'),
        moved,
      );
    }
    // Other kinds are never changed, whatever their size.
    store.put('task', task);
    assert.equal(store.db.prepare("SELECT data FROM records WHERE kind='task'").get().data, canonical(task));
    assert.throws(() => store.put('operation', {id: 'bad', resultBlob: 'x'}), /reserved field resultBlob/);

    const result = store.command('launch-1', {op: 'launch'}, () => task);
    assert.equal(result, task);
    assert.deepEqual(
      store.command('launch-1', {op: 'launch'}, () => assert.fail('replay')),
      task,
    );
    assert.deepEqual(store.savedCommand('launch-1'), {hash: digest({op: 'launch'}), result: task});
    assert.equal(store.savedCommand('missing'), null);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n, 2);
  } finally {
    store.close();
  }
  assert.equal(lstatSync(backupFile(dir), {throwIfNoEntry: false}), undefined);
});

test('a damaged or missing blob fails closed on every read', t => {
  const dir = stateRoot(t),
    store = new Store(dir);
  t.after(() => store.close());
  const task = savedTask('integrity-task'),
    hash = digest(task);
  store.put('operation', {id: 'op-1', name: 'task_integrate', status: 'completed', result: task});
  store.command('launch-1', {op: 'launch'}, () => task);
  const reads = [
    () => store.get('operation', 'op-1'),
    () => store.maybe('operation', 'op-1'),
    () => store.all('operation'),
    () => store.savedCommand('launch-1'),
    () => store.command('launch-1', {op: 'launch'}, () => assert.fail('replay')),
  ];
  const good = store.db.prepare('SELECT size,data FROM blobs WHERE hash=?').get(hash);
  const damage = (size, data) =>
    store.db.prepare('UPDATE blobs SET size=?,data=? WHERE hash=?').run(size, data, hash);
  const other = Buffer.from(canonical({...task, status: 'changed'}));
  for (const [label, size, data] of [
    ['different content', other.length, deflateRawSync(other)],
    ['wrong size', good.size + 1, good.data],
    ['not deflate data', good.size, Buffer.from('not compressed')],
    ['truncated', good.size, good.data.subarray(0, 100)],
  ]) {
    damage(size, data);
    for (const read of reads) assert.throws(read, /failed its integrity check/, label);
  }
  damage(good.size, good.data);
  for (const read of reads) read();

  store.db.prepare('DELETE FROM blobs WHERE hash=?').run(hash);
  for (const read of reads) assert.throws(read, /missing from the harness database/);

  // A reference that is not a hash, or a row with both fields, is never guessed at.
  store.db
    .prepare("UPDATE records SET data=? WHERE id='op-1'")
    .run(canonical({id: 'op-1', resultBlob: 'not-a-hash'}));
  assert.throws(() => store.get('operation', 'op-1'), /not a sha256 hash/);
  store.db
    .prepare("UPDATE records SET data=? WHERE id='op-1'")
    .run(canonical({id: 'op-1', result: 1, resultBlob: hash}));
  assert.throws(() => store.get('operation', 'op-1'), /both a result and a resultBlob/);
});

test('a version 1 record that already has a resultBlob field is not migrated', t => {
  const dir = stateRoot(t);
  writeV1Database(dir, {records: [['operation', {id: 'op-odd', resultBlob: 'kept as data'}]], commands: []});
  assert.throws(() => new Store(dir), /already has a resultBlob field/);
  assert.equal(rawRows(databaseFile(dir)).version, 1);
});

test('migration leaves rows Store.put did not write exactly as they were', t => {
  const dir = stateRoot(t),
    task = savedTask('odd-rows');
  writeV1Database(dir, {records: [], commands: []});
  const db = new DatabaseSync(databaseFile(dir));
  // Not canonical (key order and spacing), and unreadable JSON.
  const loose = JSON.stringify({status: 'completed', id: 'op-loose', result: task}, null, 1);
  db.prepare('INSERT INTO records VALUES(?,?,?)').run('operation', 'op-loose', loose);
  db.prepare('INSERT INTO records VALUES(?,?,?)').run(
    'effect',
    'effect-broken',
    '{"result":' + 'x'.repeat(3000),
  );
  db.prepare('INSERT INTO commands VALUES(?,?,?)').run(
    'loose',
    digest({op: 'loose'}),
    JSON.stringify(task, null, 1),
  );
  db.close();
  const store = new Store(dir);
  try {
    assert.equal(store.db.prepare("SELECT data FROM records WHERE id='op-loose'").get().data, loose);
    assert.deepEqual(store.get('operation', 'op-loose'), JSON.parse(loose));
    assert.throws(() => store.get('effect', 'effect-broken'), SyntaxError);
    assert.deepEqual(store.savedCommand('loose').result, task);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n, 0);
  } finally {
    store.close();
  }
});

test('many near-identical large replies take far fewer row bytes after migration', t => {
  const dir = stateRoot(t),
    records = [],
    commands = [];
  // Forty tasks; each has three operation replies with the identical task, one
  // effect with its accepted copy and one command receipt.
  for (let n = 0; n < 40; n++) {
    const id = 'task-' + n,
      task = savedTask(id),
      accepted = savedTask(id, {variant: 1});
    records.push(['task', accepted]);
    for (const attempt of [1, 2, 3])
      records.push([
        'operation',
        {id: `op-${n}-${attempt}`, name: 'task_integrate', taskId: id, status: 'completed', result: task},
      ]);
    records.push(['effect', {id: 'effect-' + n, status: 'completed', result: {task: accepted}}]);
    commands.push(['accept-' + n, {op: 'task.accept', taskId: id}, accepted]);
  }
  writeV1Database(dir, {records, commands});
  const rowBytes = () => {
    const db = new DatabaseSync(databaseFile(dir), {readOnly: true});
    try {
      const sum = sql => Number(db.prepare(sql).get().n ?? 0);
      const v2 = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='blobs'").get());
      return {
        records: sum('SELECT SUM(length(CAST(data AS BLOB))) AS n FROM records'),
        commands: sum(
          `SELECT SUM(length(CAST(result AS BLOB))${v2 ? '+COALESCE(length(blob),0)' : ''}) AS n FROM commands`,
        ),
        blobs: v2 ? sum('SELECT SUM(length(hash)+length(data)) AS n FROM blobs') : 0,
        file: statSync(databaseFile(dir)).size,
      };
    } finally {
      db.close();
    }
  };
  const before = rowBytes();
  new Store(dir).close();
  const after = rowBytes();
  const total = row => row.records + row.commands + row.blobs;
  t.diagnostic(
    `row bytes before ${total(before)} (records ${before.records}, commands ${before.commands}); ` +
      `after ${total(after)} (records ${after.records}, commands ${after.commands}, blobs ${after.blobs}); ` +
      `file ${before.file} -> ${after.file} bytes without VACUUM`,
  );
  assert.ok(
    total(after) < total(before) / 4,
    `expected under a quarter: ${total(after)} of ${total(before)}`,
  );
  // Only the task rows keep a full copy each.
  assert.ok(after.records < before.records / 4);
});

test('an unversioned database that already has tables is migrated like version 1', t => {
  const dir = stateRoot(t),
    task = savedTask('unversioned');
  writeV1Database(dir, {
    records: [['operation', {id: 'op-1', status: 'completed', result: task}]],
    commands: [],
  });
  const db = new DatabaseSync(databaseFile(dir));
  db.exec('PRAGMA user_version=0');
  db.close();
  const store = new Store(dir);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, schemaVersion);
    assert.deepEqual(store.get('operation', 'op-1').result, task);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n, 1);
    store.command('launch', {op: 'launch'}, () => task);
    assert.deepEqual(store.savedCommand('launch').result, task);
  } finally {
    store.close();
  }
  assert.equal(rawRows(backupFile(dir)).version, 0);
});

test('a newer database version is refused without changes', t => {
  const dir = stateRoot(t);
  const db = new DatabaseSync(databaseFile(dir));
  db.exec('PRAGMA user_version=4');
  db.close();
  assert.throws(() => new Store(dir), /Unsupported harness database schema version 4/);
  const check = new DatabaseSync(databaseFile(dir), {readOnly: true});
  assert.equal(check.prepare('PRAGMA user_version').get().user_version, 4);
  check.close();
  assert.equal(lstatSync(backupFile(dir), {throwIfNoEntry: false}), undefined);
});

test('scans that never need a saved reply skip it and never touch blobs', t => {
  const dir = stateRoot(t),
    store = new Store(dir);
  t.after(() => store.close());
  const task = savedTask('light-task');
  store.put('operation', {id: 'op-big', name: 'task_integrate', status: 'completed', result: task});
  store.put('operation', {id: 'op-small', name: 'task_get', status: 'pending', result: {ok: true}});
  store.put('effect', {id: 'effect-1', status: 'completed', result: task});
  const light = store.allWithoutResults('operation');
  assert.deepEqual(
    light,
    store.all('operation').map(({result, ...rest}) => rest),
  );
  assert.ok(light.every(row => !Object.hasOwn(row, 'result') && !Object.hasOwn(row, 'resultBlob')));
  assert.deepEqual(store.allWithoutResults('effect'), [{id: 'effect-1', status: 'completed'}]);
  // Saving a record read this way would drop its reply, so put() refuses it.
  assert.throws(() => store.put('operation', light[0]), /read without its saved reply/);
  assert.equal(store.get('operation', 'op-big').result.id, 'light-task');
  // A damaged blob breaks full reads but not the light scan used on scheduling paths.
  store.db.prepare('DELETE FROM blobs').run();
  assert.throws(() => store.all('operation'), /missing from the harness database/);
  assert.equal(store.allWithoutResults('operation').length, 2);
  assert.throws(() => store.allWithoutResults('task'), /reads only/);
});

test('the removed learning search table is dropped on open and lesson rows stay', t => {
  const dir = stateRoot(t);
  const opened = new Store(dir);
  opened.close();

  // A database made by an older build: the removed learning feature's FTS5
  // search table still exists, alongside saved lesson records.
  const db = new DatabaseSync(databaseFile(dir));
  try {
    db.exec('CREATE VIRTUAL TABLE memory_fts USING fts5(lesson_id UNINDEXED, content)');
    db.prepare("INSERT INTO memory_fts VALUES('l1', 'some lesson content')").run();
    db.prepare("INSERT INTO records(kind,id,data) VALUES('lesson','l1','{\"id\":\"l1\"}')").run();
  } finally {
    db.close();
  }

  const store = new Store(dir);
  try {
    // The search table is gone on open; every shadow table goes with it.
    const leftover = store.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory_fts%'").all();
    assert.deepEqual(leftover, []);
    // The saved lesson record is untouched.
    const lesson = store.db.prepare("SELECT data FROM records WHERE kind='lesson' AND id='l1'").get();
    assert.equal(lesson.data, '{"id":"l1"}');
  } finally {
    store.close();
  }

  // Reopening is safe: a database without the table drops nothing.
  const again = new Store(dir);
  again.close();
});
