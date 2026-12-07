import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {lstatSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {deflateRawSync} from 'node:zlib';
import {canonical, digest} from '../src/harness/contracts.mjs';
import {Store, blobKinds, blobMinBytes, schemaVersion} from '../src/harness/store.mjs';

// The exact schema SQL Store ran for storage version 2, before review tickets
// moved to blobs. Kept here because the current Store no longer creates
// version 2 databases.
const v2Schema = String.raw`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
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
   CREATE TABLE IF NOT EXISTS commands(key TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL,blob TEXT);
   CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,goal_id TEXT,task_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL);
   -- The rowid suffix is the event sequence. Index an identity expression
   -- so existing task_id queries keep their separate non-output index.
   CREATE INDEX IF NOT EXISTS events_task_last ON events(+task_id) WHERE task_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS events_task_activity ON events(task_id) WHERE type!='model.output';
   CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(task_id,key));
   CREATE INDEX IF NOT EXISTS requests_task ON requests(task_id,kind);
   CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY,size INTEGER NOT NULL,data BLOB NOT NULL) WITHOUT ROWID;
   PRAGMA user_version=2;`;

// A version 1 database is the version 2 schema without the blob storage.
const v1Schema = v2Schema
  .replace(',result TEXT NOT NULL,blob TEXT);', ',result TEXT NOT NULL);')
  .replace(/CREATE TABLE IF NOT EXISTS blobs[^\n]*\n/, '')
  .replace('user_version=2', 'user_version=1');

function stateRoot(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'harness-storage-v3-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
const databaseFile = dir => path.join(dir, 'harness.sqlite3');
const backupFile = (dir, version = 2) => databaseFile(dir) + `.v${version}-backup`;
const sha256 = text => createHash('sha256').update(text).digest('hex');

// A reviewed task: a spec, check output, native generations and a diff.
// `variant` changes only a few fields, like the copies in successive tickets.
function savedTask(id, {lines = 400, variant = 0} = {}) {
  const diff = [];
  for (let i = 0; i < lines; i++)
    diff.push(`+export const value${i} = compute(${i}, 'step ${i % 17}'); // keeps line ${i} stable`);
  return {
    id,
    goalId: 'goal-1',
    goalVersion: 1,
    status: variant ? 'accepted' : 'awaiting_review',
    spec: {
      kind: 'coding',
      actor: 'deepseek',
      objective: `Implement the change for ${id}`,
      acceptance: ['Checks pass', 'Reviewer accepts the diff'],
      writePaths: ['src/', 'test/'],
    },
    native: {writerActive: false, commit: 'a'.repeat(40), generation: 1 + variant},
    nativeGenerations: [{generation: 1, commit: 'a'.repeat(40), note: 'first attempt'.repeat(20)}],
    checks: [
      {id: 'unit', exitCode: 0, stdout: 'ok 1 - stores\nok 2 - reads\n'.repeat(20), stderr: ''},
      {id: 'format', exitCode: 0, stdout: 'All matched files use Prettier code style!\n', stderr: ''},
    ],
    result: {summary: `Finished ${id} (${variant})`, changes: diff.join('\n'), files: ['src/value.mjs']},
    updatedAt: 1764720000000 + variant,
  };
}

// A review ticket as Store.put wrote it before version 3: its top-level
// `result` is a full copy of the reviewed task.
function ticket(id, task, extra = {}) {
  return {
    id,
    taskId: task.id,
    goalId: task.goalId,
    status: 'completed',
    reviewer: {source: 'api', providerId: 'provider-1'},
    binding: {goalId: task.goalId, taskId: task.id, goalVersion: 1},
    createdAt: 1764720000000,
    result: task,
    ...extra,
  };
}

// Writes what a version 2 Store wrote for the same put(): a large result of an
// effect or operation, and of a command, in blobs.
function writeDatabase(dir, schema, {records, commands}, {blobs = false} = {}) {
  const db = new DatabaseSync(databaseFile(dir));
  try {
    db.exec(schema);
    const saveBlob = text => {
      const bytes = Buffer.from(text),
        hash = sha256(bytes);
      db.prepare('INSERT OR IGNORE INTO blobs(hash,size,data) VALUES(?,?,?)').run(
        hash,
        bytes.length,
        deflateRawSync(bytes),
      );
      return hash;
    };
    const record = db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)');
    for (const [kind, value] of records) {
      let row = canonical(value);
      if (blobs && ['effect', 'operation'].includes(kind) && Object.hasOwn(value, 'result')) {
        const result = canonical(value.result);
        if (Buffer.byteLength(result) >= blobMinBytes) {
          const {result: _result, ...rest} = value;
          row = canonical({...rest, resultBlob: saveBlob(result)});
        }
      }
      record.run(kind, value.id, row);
    }
    for (const [key, input, result] of commands) {
      const text = canonical(result),
        large = blobs && Buffer.byteLength(text) >= blobMinBytes;
      if (blobs)
        db.prepare('INSERT INTO commands(key,hash,result,blob) VALUES(?,?,?,?)').run(
          key,
          digest(input),
          large ? 'null' : text,
          large ? saveBlob(text) : null,
        );
      else db.prepare('INSERT INTO commands(key,hash,result) VALUES(?,?,?)').run(key, digest(input), text);
    }
  } finally {
    db.close();
  }
}
const writeV2Database = (dir, state) => writeDatabase(dir, v2Schema, state, {blobs: true});

function rawRows(file) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map(row => row.name),
    );
    return {
      version: db.prepare('PRAGMA user_version').get().user_version,
      records: db.prepare('SELECT kind,id,data FROM records ORDER BY rowid').all(),
      commands: db.prepare('SELECT key,hash,result FROM commands ORDER BY key').all(),
      blobs: tables.has('blobs') ? db.prepare('SELECT hash,size,data FROM blobs ORDER BY hash').all() : [],
    };
  } finally {
    db.close();
  }
}

// Realistic version 2 state: operations and effects already in blobs, large
// tickets with near-identical task copies, tasks holding their own result.
function realisticState() {
  const first = savedTask('task-1'),
    second = savedTask('task-1', {variant: 1}),
    goal = {
      id: 'goal-1',
      status: 'active',
      version: 1,
      manifest: {objective: 'Ship it', notes: 'n'.repeat(4000)},
    };
  const records = [
    ['goal', goal],
    ['task', second],
    ['operation', {id: 'op-a', name: 'task_integrate', taskId: 'task-1', status: 'completed', result: first}],
    ['effect', {id: 'effect-1', hash: 'h'.repeat(64), status: 'completed', result: {task: second}}],
    ['review_ticket', ticket('ticket-1', first)],
    ['review_ticket', ticket('ticket-2', second, {status: 'reserved'})],
    // The same copy twice: one stored body.
    ['review_ticket', ticket('ticket-3', second, {status: 'stale', reasonCode: 'binding_superseded'})],
    ['review_ticket', ticket('ticket-small', {id: 'task-s', goalId: 'goal-1'}, {status: 'reserved'})],
    ['review_ticket', {id: 'ticket-pending', taskId: 'task-1', goalId: 'goal-1', status: 'reserved'}],
    ['review_ticket', ticket('ticket-null', first, {result: null})],
  ];
  const commands = [
    ['accept-1', {op: 'task.accept', taskId: 'task-1'}, second],
    ['status-1', {op: 'task.status'}, {id: 'task-1', status: 'accepted'}],
  ];
  return {records, commands, first, second};
}

const sameBytes = (actual, expected) => assert.equal(canonical(actual), expected);
const storedRow = (store, kind, id) =>
  JSON.parse(store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id).data);
const versionOf = store => store.db.prepare('PRAGMA user_version').get().user_version;

test('the storage version is 3 and review tickets keep their result in blobs', () => {
  assert.equal(schemaVersion, 3);
  assert.deepEqual([...blobKinds].sort(), ['effect', 'operation', 'review_ticket']);
});

test('a version 2 database migrates on open and reads and replays byte for byte', t => {
  const dir = stateRoot(t),
    state = realisticState();
  writeV2Database(dir, state);
  const before = rawRows(databaseFile(dir));
  assert.equal(before.version, 2);
  // The operation, the effect and the accepted command each hold one blob.
  assert.equal(before.blobs.length, 3);

  const store = new Store(dir);
  try {
    assert.equal(versionOf(store), schemaVersion);
    // The original, fully inline ticket rows are what every read must return.
    const originalRow = id => before.records.find(row => row.id === id).data;
    for (const row of before.records) {
      const value = store.get(row.kind, row.id);
      if (row.kind === 'review_ticket') {
        sameBytes(value, row.data);
        assert.deepEqual(Object.keys(value), Object.keys(JSON.parse(row.data)));
      }
      assert.deepEqual(store.maybe(row.kind, row.id), value);
    }
    assert.deepEqual(
      store.all('review_ticket').map(canonical),
      before.records.filter(row => row.kind === 'review_ticket').map(row => row.data),
    );
    for (const kind of ['goal', 'task', 'operation', 'effect'])
      assert.deepEqual(
        store.all(kind).map(canonical),
        state.records.filter(([recordKind]) => recordKind === kind).map(([, value]) => canonical(value)),
      );
    sameBytes(store.get('review_ticket', 'ticket-1'), canonical(ticket('ticket-1', state.first)));
    for (const [key, input] of state.commands) {
      const original = state.commands.find(row => row[0] === key);
      sameBytes(
        store.command(key, input, () => assert.fail('a saved command must replay')),
        canonical(original[2]),
      );
    }

    // Large ticket results moved; small, missing and null ones stayed inline.
    const taskHash = digest(state.first);
    assert.equal(storedRow(store, 'review_ticket', 'ticket-1').resultBlob, taskHash);
    assert.equal(Object.hasOwn(storedRow(store, 'review_ticket', 'ticket-1'), 'result'), false);
    assert.equal(storedRow(store, 'review_ticket', 'ticket-2').resultBlob, digest(state.second));
    assert.equal(storedRow(store, 'review_ticket', 'ticket-3').resultBlob, digest(state.second));
    for (const id of ['ticket-small', 'ticket-pending', 'ticket-null'])
      assert.equal(
        store.db.prepare('SELECT data FROM records WHERE id=?').get(id).data,
        originalRow(id),
        id + ' is unchanged',
      );
    // Every other row, and every command row, is exactly as version 2 left it.
    for (const row of before.records.filter(row => row.kind !== 'review_ticket'))
      assert.equal(
        store.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(row.kind, row.id).data,
        row.data,
      );
    assert.deepEqual(
      store.db.prepare('SELECT key,hash,result FROM commands ORDER BY key').all(),
      before.commands,
    );
    // The ticket results equal the saved task copies already in blobs, so the
    // upgrade adds no new body: identical replies share one.
    const hashes = new Set(
      store.db
        .prepare('SELECT hash FROM blobs')
        .all()
        .map(row => row.hash),
    );
    for (const blob of before.blobs) assert.ok(hashes.has(blob.hash), 'version 2 blob kept');
    assert.ok(hashes.has(taskHash) && hashes.has(digest(state.second)));
    const light = store.allWithoutResults('review_ticket');
    assert.ok(light.every(row => !Object.hasOwn(row, 'result') && !Object.hasOwn(row, 'resultBlob')));
    assert.equal(light.length, 6);
  } finally {
    store.close();
  }

  // The automatic backup is a private, complete version 2 copy.
  const backup = rawRows(backupFile(dir));
  assert.equal(backup.version, 2);
  assert.deepEqual(backup.records, before.records);
  assert.deepEqual(backup.commands, before.commands);
  assert.deepEqual(backup.blobs, before.blobs);
  assert.equal(statSync(backupFile(dir)).mode & 0o777, 0o600);
  assert.equal(lstatSync(backupFile(dir, 1), {throwIfNoEntry: false}), undefined);
  assert.deepEqual(
    readdirSync(dir).filter(name => name.includes('.partial')),
    [],
  );

  // Reopening a version 3 database changes nothing and keeps the backup.
  const backupStat = statSync(backupFile(dir));
  const rowsAfter = rawRows(databaseFile(dir));
  const again = new Store(dir);
  try {
    sameBytes(again.get('review_ticket', 'ticket-1'), originalRowOf(before, 'ticket-1'));
  } finally {
    again.close();
  }
  assert.equal(statSync(backupFile(dir)).mtimeMs, backupStat.mtimeMs);
  assert.deepEqual(rawRows(databaseFile(dir)), rowsAfter);
});
function originalRowOf(rows, id) {
  return rows.records.find(row => row.id === id).data;
}

test('a version 1 database upgrades straight to version 3, review tickets included', t => {
  const dir = stateRoot(t),
    state = realisticState();
  writeDatabase(dir, v1Schema, state);
  const before = rawRows(databaseFile(dir));
  assert.equal(before.version, 1);
  const store = new Store(dir);
  try {
    assert.equal(versionOf(store), schemaVersion);
    for (const row of before.records) sameBytes(store.get(row.kind, row.id), canonical(JSON.parse(row.data)));
    assert.equal(storedRow(store, 'review_ticket', 'ticket-1').resultBlob, digest(state.first));
    assert.equal(storedRow(store, 'operation', 'op-a').resultBlob, digest(state.first));
    for (const [key, input, result] of state.commands)
      sameBytes(
        store.command(key, input, () => assert.fail('replay')),
        canonical(result),
      );
  } finally {
    store.close();
  }
  // The version 1 file is backed up as `.v1-backup`; no `.v2-backup` is made.
  assert.equal(rawRows(backupFile(dir, 1)).version, 1);
  assert.deepEqual(rawRows(backupFile(dir, 1)).records, before.records);
  assert.equal(lstatSync(backupFile(dir, 2), {throwIfNoEntry: false}), undefined);
});

test('a migration that fails or is killed before commit leaves a valid version 2 database', t => {
  const dir = stateRoot(t),
    state = realisticState();
  writeV2Database(dir, state);
  const original = rawRows(databaseFile(dir));
  const assertUntouched = () => assert.deepEqual(rawRows(databaseFile(dir)), original);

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
  // The killed attempt left a valid version 2 file that older code could still open.
  const check = new DatabaseSync(databaseFile(dir), {readOnly: true});
  assert.equal(check.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  check.close();

  // A row added between attempts (for example by an older build after a
  // rollback) makes the earlier backup stale, so the next attempt replaces it.
  const db = new DatabaseSync(databaseFile(dir));
  db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?)').run(
    'review_ticket',
    'ticket-later',
    canonical(ticket('ticket-later', state.first)),
  );
  db.close();
  const store = new Store(dir);
  try {
    assert.equal(versionOf(store), schemaVersion);
    for (const row of original.records)
      if (row.kind === 'review_ticket') sameBytes(store.get(row.kind, row.id), row.data);
    sameBytes(store.get('review_ticket', 'ticket-later'), canonical(ticket('ticket-later', state.first)));
  } finally {
    store.close();
  }
  const refreshed = rawRows(backupFile(dir));
  assert.equal(refreshed.version, 2);
  assert.deepEqual(
    refreshed.records.filter(row => row.id !== 'ticket-later'),
    original.records,
  );
  assert.ok(refreshed.records.some(row => row.id === 'ticket-later'));
  assert.deepEqual(
    readdirSync(dir).filter(name => name.includes('.partial')),
    [],
  );
});

test('the upgrade waits while a coordinator still holds the database', t => {
  const dir = stateRoot(t);
  writeV2Database(dir, realisticState());
  const original = rawRows(databaseFile(dir));
  const setLease = lease => {
    const db = new DatabaseSync(databaseFile(dir));
    db.prepare("INSERT OR REPLACE INTO records(kind,id,data) VALUES('lease','coordinator',?)").run(
      typeof lease === 'string' ? lease : canonical(lease),
    );
    db.close();
  };
  for (const lease of [
    {id: 'coordinator', token: 't', generation: 'g', pid: process.ppid, host: os.hostname(), at: 1},
    {id: 'coordinator', token: 't', generation: 'g', pid: 1, host: 'some-other-host', at: 1},
    'not json',
  ]) {
    setLease(lease);
    assert.throws(() => new Store(dir), /coordinator may still be running/);
    assert.equal(rawRows(databaseFile(dir)).version, 2);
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
    assert.equal(versionOf(store), schemaVersion);
    for (const row of original.records)
      if (row.kind === 'review_ticket') sameBytes(store.get(row.kind, row.id), row.data);
  } finally {
    store.close();
  }
  assert.equal(rawRows(backupFile(dir)).version, 2);
});

test('the upgrade refuses to start without enough free disk space', t => {
  const dir = stateRoot(t);
  writeV2Database(dir, realisticState());
  const original = rawRows(databaseFile(dir));
  assert.throws(
    () => new Store(dir, {freeBytes: () => 1024}),
    /needs about \d+ MB of free disk space, and 1 MB is free\. .*Nothing was changed\./,
  );
  assert.deepEqual(rawRows(databaseFile(dir)), original);
  assert.equal(lstatSync(backupFile(dir), {throwIfNoEntry: false}), undefined);
  new Store(dir, {freeBytes: () => Number.MAX_SAFE_INTEGER}).close();
  assert.equal(rawRows(databaseFile(dir)).version, schemaVersion);
});

test('old temporary backup files are removed and new ones are private', t => {
  const dir = stateRoot(t);
  writeV2Database(dir, realisticState());
  const stale = path.join(dir, 'harness.sqlite3.v2-backup.0000.partial'),
    staleJournal = stale + '-journal',
    recent = path.join(dir, 'harness.sqlite3.v2-backup.1111.partial');
  for (const file of [stale, staleJournal, recent]) writeFileSync(file, 'partial copy');
  const old = new Date(Date.now() - 60 * 60 * 1000);
  utimesSync(stale, old, old);
  utimesSync(staleJournal, old, old);
  new Store(dir).close();
  assert.deepEqual(
    readdirSync(dir)
      .filter(name => name.includes('.partial'))
      .sort(),
    [path.basename(recent)],
  );
  assert.equal(statSync(backupFile(dir)).mode & 0o777, 0o600);
});

test('a new database is created at version 3 and round-trips large review tickets', t => {
  const dir = stateRoot(t),
    store = new Store(dir);
  try {
    assert.equal(versionOf(store), 3);
    const task = savedTask('fresh-task'),
      value = ticket('ticket-1', task);
    assert.equal(store.put('review_ticket', value), value);
    assert.deepEqual(store.get('review_ticket', 'ticket-1'), value);
    sameBytes(store.get('review_ticket', 'ticket-1'), canonical(value));
    sameBytes(store.all('review_ticket')[0], canonical(value));
    assert.equal(storedRow(store, 'review_ticket', 'ticket-1').resultBlob, digest(task));
    // A later put with a small result goes back inline.
    store.put('review_ticket', {...value, result: {ok: true}});
    assert.deepEqual(store.get('review_ticket', 'ticket-1').result, {ok: true});
    assert.equal(Object.hasOwn(storedRow(store, 'review_ticket', 'ticket-1'), 'resultBlob'), false);
    // Exactly at the threshold the result moves; one byte below it stays inline.
    for (const [id, bytes, moved] of [
      ['edge-in', blobMinBytes, true],
      ['edge-out', blobMinBytes - 1, false],
    ]) {
      const result = 'x'.repeat(bytes - 2);
      assert.equal(Buffer.byteLength(canonical(result)), bytes);
      store.put('review_ticket', {id, result});
      assert.equal(store.get('review_ticket', id).result, result);
      assert.equal(Object.hasOwn(storedRow(store, 'review_ticket', id), 'resultBlob'), moved);
    }
    // Task records are never changed, whatever their size (see store.mjs).
    store.put('task', task);
    assert.equal(store.db.prepare("SELECT data FROM records WHERE kind='task'").get().data, canonical(task));
    assert.throws(() => store.allWithoutResults('task'), /reads only/);
    assert.throws(
      () => store.put('review_ticket', {id: 'bad', resultBlob: 'x'}),
      /reserved field resultBlob/,
    );
    // A ticket updated in place keeps its place and its reply.
    store.put('review_ticket', {...value, status: 'stale'});
    assert.equal(store.get('review_ticket', 'ticket-1').status, 'stale');
  } finally {
    store.close();
  }
  assert.equal(lstatSync(backupFile(dir), {throwIfNoEntry: false}), undefined);
});

test('a damaged or missing review ticket blob fails closed on every read', t => {
  const dir = stateRoot(t),
    store = new Store(dir);
  t.after(() => store.close());
  const task = savedTask('integrity-task'),
    hash = digest(task);
  store.put('review_ticket', ticket('ticket-1', task));
  const reads = [
    () => store.get('review_ticket', 'ticket-1'),
    () => store.maybe('review_ticket', 'ticket-1'),
    () => store.all('review_ticket'),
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
  // The light scan used on scheduling paths never touches blobs.
  assert.equal(store.allWithoutResults('review_ticket').length, 1);
  store.db
    .prepare("UPDATE records SET data=? WHERE id='ticket-1'")
    .run(canonical({id: 'ticket-1', result: 1, resultBlob: hash}));
  assert.throws(() => store.get('review_ticket', 'ticket-1'), /both a result and a resultBlob/);
});

test('a version 2 blob damaged before the upgrade still fails closed after it', t => {
  const dir = stateRoot(t);
  const state = realisticState();
  writeV2Database(dir, state);
  // The migration never re-reads a saved version 2 reply, so damage shows on
  // the first read, not silently during the upgrade.
  const db = new DatabaseSync(databaseFile(dir));
  db.prepare('UPDATE blobs SET data=? WHERE hash=?').run(Buffer.from('broken'), digest(state.first));
  db.close();
  const store = new Store(dir);
  try {
    assert.equal(versionOf(store), schemaVersion);
    assert.throws(() => store.get('operation', 'op-a'), /failed its integrity check/);
    assert.throws(() => store.get('review_ticket', 'ticket-1'), /failed its integrity check/);
    assert.equal(store.get('review_ticket', 'ticket-pending').status, 'reserved');
  } finally {
    store.close();
  }
});

test('a version 2 ticket that already has a resultBlob field is not migrated', t => {
  const dir = stateRoot(t);
  writeV2Database(dir, {
    records: [['review_ticket', {id: 'ticket-odd', resultBlob: 'kept as data'}]],
    commands: [],
  });
  assert.throws(() => new Store(dir), /already has a resultBlob field/);
  assert.equal(rawRows(databaseFile(dir)).version, 2);
});

test('migration leaves ticket rows Store.put did not write exactly as they were', t => {
  const dir = stateRoot(t),
    task = savedTask('odd-rows');
  writeV2Database(dir, {records: [], commands: []});
  const db = new DatabaseSync(databaseFile(dir));
  const loose = JSON.stringify({status: 'completed', id: 'ticket-loose', result: task}, null, 1);
  db.prepare('INSERT INTO records VALUES(?,?,?)').run('review_ticket', 'ticket-loose', loose);
  db.prepare('INSERT INTO records VALUES(?,?,?)').run(
    'review_ticket',
    'ticket-broken',
    '{"result":' + 'x'.repeat(3000),
  );
  db.close();
  const store = new Store(dir);
  try {
    assert.equal(store.db.prepare("SELECT data FROM records WHERE id='ticket-loose'").get().data, loose);
    assert.deepEqual(store.get('review_ticket', 'ticket-loose'), JSON.parse(loose));
    assert.throws(() => store.get('review_ticket', 'ticket-broken'), SyntaxError);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n, 0);
  } finally {
    store.close();
  }
});

test('many near-identical review tickets take far fewer row bytes after migration', t => {
  const dir = stateRoot(t),
    records = [];
  // Forty tasks, each with the task row and three review tickets that carry a
  // near-identical full copy of the reviewed task, as a real database does.
  for (let n = 0; n < 40; n++) {
    const id = 'task-' + n;
    records.push(['task', savedTask(id, {variant: 1})]);
    for (const attempt of [0, 1, 2])
      records.push([
        'review_ticket',
        ticket(`ticket-${n}-${attempt}`, savedTask(id, {variant: attempt}), {
          createdAt: 1764720000000 + attempt,
        }),
      ]);
  }
  writeV2Database(dir, {records, commands: []});
  const rowBytes = () => {
    const db = new DatabaseSync(databaseFile(dir), {readOnly: true});
    try {
      const sum = sql => Number(db.prepare(sql).get().n ?? 0);
      return {
        tickets: sum("SELECT SUM(length(CAST(data AS BLOB))) AS n FROM records WHERE kind='review_ticket'"),
        other: sum("SELECT SUM(length(CAST(data AS BLOB))) AS n FROM records WHERE kind!='review_ticket'"),
        blobs: sum('SELECT SUM(length(hash)+length(data)) AS n FROM blobs'),
        file: statSync(databaseFile(dir)).size,
      };
    } finally {
      db.close();
    }
  };
  const before = rowBytes();
  new Store(dir).close();
  const after = rowBytes();
  const total = row => row.tickets + row.other + row.blobs;
  t.diagnostic(
    `row bytes before ${total(before)} (tickets ${before.tickets}, tasks ${before.other}); ` +
      `after ${total(after)} (tickets ${after.tickets}, tasks ${after.other}, blobs ${after.blobs}); ` +
      `ticket rows ${before.tickets} -> ${after.tickets}; file ${before.file} -> ${after.file} bytes without VACUUM`,
  );
  // Task rows keep their own full copy, so the whole is bounded by them.
  assert.equal(after.other, before.other);
  assert.ok(after.tickets < before.tickets / 50, `ticket rows ${after.tickets} of ${before.tickets}`);
  assert.ok(total(after) < total(before) / 2, `expected under half: ${total(after)} of ${total(before)}`);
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
