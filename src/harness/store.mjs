// @ts-check
import {DatabaseSync} from 'node:sqlite';
import {
  mkdirSync,
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {deflateRawSync, inflateRawSync} from 'node:zlib';
import {canonical, digest, identifier} from './contracts.mjs';

// Storage version 2 (R28) keeps each large saved reply once, compressed, in
// `blobs`; version 3 adds review tickets. Older databases are migrated on
// open; see #migrate.
export const schemaVersion = 3;
// The record kinds each storage version began moving to `blobs`.
const blobKindsAddedIn = Object.freeze({2: ['effect', 'operation'], 3: ['review_ticket']});
// Records of these kinds keep a large top-level `result` in `blobs`. The stored
// row carries `resultBlob: <hash>` instead, and every Store read puts it back.
//
// Task records are deliberately NOT here (decision for version 3, measured
// December 2026). A task's `result` holds most of its bytes, but tasks are read
// raw, without Store.get, by many hot paths that would then see no `result`:
// the observer snapshot and owner inbox, delivery-records (saved commits and
// reviews), outcome snapshots, release-authority, prune-finished and the
// scheduler scans (unfinishedTasks, tasksForGoal). Moving it would also put a
// decompress and hash check on each of those reads for little gain: a review
// ticket kept the large copy, and with its copy moved a task holds the only
// full copy of its result.
export const blobKinds = Object.freeze(Object.values(blobKindsAddedIn).flat());
// Canonical JSON at least this many UTF-8 bytes goes to `blobs`.
export const blobMinBytes = 2048;
const blobKindSet = new Set(blobKinds);
const blobHash = /^[0-9a-f]{64}$/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const canonicalOrNull = value => {
  try {
    return canonical(value);
  } catch {
    return null;
  }
};

// Marks objects returned by allWithoutResults(); put() refuses them.
const readWithoutResult = Symbol('readWithoutResult');
const megabytes = bytes => `${Math.ceil(bytes / 1024 / 1024)} MB`;
const diskFreeBytes = dir => {
  const info = statfsSync(dir);
  return Number(info.bavail) * Number(info.bsize);
};
// A cheap summary of a database that changes when rows are added, removed or
// resized. It tells a backup from an interrupted attempt (same data) apart
// from one taken before an older build changed the database again.
const fingerprintQueries = {
  records: 'SELECT count(*) AS n,max(rowid) AS m,total(length(data)) AS s FROM records',
  events: 'SELECT count(*) AS n,max(seq) AS m,total(length(data)) AS s FROM events',
  commands: 'SELECT count(*) AS n,max(rowid) AS m,total(length(result)) AS s FROM commands',
  requests: 'SELECT count(*) AS n,max(rowid) AS m,total(length(data)) AS s FROM requests',
  submissions: 'SELECT count(*) AS n,max(rowid) AS m,0 AS s FROM submissions',
};
function databaseFingerprint(db) {
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map(row => row.name),
  );
  return JSON.stringify(
    Object.entries(fingerprintQueries).map(([table, sql]) =>
      tables.has(table) ? Object.values(db.prepare(sql).get()) : null,
    ),
  );
}
function readOnly(file, read) {
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    return read(db);
  } finally {
    db.close();
  }
}
// An unreadable backup never matches, so it is replaced.
const backupFingerprint = file => {
  try {
    return readOnly(file, databaseFingerprint);
  } catch {
    return null;
  }
};
const fileVersion = file => readOnly(file, db => db.prepare('PRAGMA user_version').get().user_version);

export const taskEventLookupId = '+task_id';
export const taskGoalId = "CASE WHEN json_valid(data) THEN json_extract(data,'$.goalId') END";
// SQLite and JSON.parse read a record differently only when SQLite rejects it (for
// example nesting deeper than 1000) or a top-level key contains an escaped NUL. A
// JSON-path filter must keep those rows as candidates and leave the decision to JS.
export const escapedNul = "instr(data,'\\u0000')>0";
export const unreadableJson = 'NOT json_valid(data)';
// Escaped NUL bytes inside values (for example binary diffs) are harmless; only a
// top-level key containing NUL changes how a JSON path resolves.
const nulTopLevelKey =
  'CASE WHEN json_valid(data) THEN EXISTS (SELECT 1 FROM json_each(records.data) WHERE instr(key, char(0)) > 0) ELSE 0 END';
// Rowids of `kind` records whose `expression` may equal one of `count` bound values.
// Each branch can use an index: the expression index, records_json_unreadable and
// records_escaped_nul. Callers still decode each row and compare in JS.
export function candidateRowids(kind, expression, count) {
  if (!/^[a-z_]+$/u.test(kind)) throw Error('Invalid record kind');
  const from = `SELECT rowid FROM records WHERE kind='${kind}' AND `;
  return (
    `${from}(${expression}) IN (${Array(count).fill('?').join(',')}) ` +
    `UNION ${from}${unreadableJson} UNION ${from}${escapedNul} AND ${nulTopLevelKey}`
  );
}
// Same expression delivery-records.mjs builds for an operation taskId filter.
export const operationTaskId = "CASE WHEN json_valid(data) THEN json_extract(data,'$.taskId') END";
export const terminalTaskStatuses = Object.freeze(['accepted', 'failed', 'partial', 'cancelled']);
// The partial index keeps historical task payloads off the scheduling path.
// Include malformed or missing status data so the scheduler still sees it.
const unfinishedTask =
  "kind='task' AND CASE WHEN json_valid(data) THEN COALESCE(json_extract(data,'$.status') NOT IN (" +
  terminalTaskStatuses.map(status => "'" + status + "'").join(',') +
  '),1) ELSE 1 END';

// A finished task whose native writer is still marked active keeps its write
// scope. Its truthiness matches JavaScript's: JSON false, 0, "" and null are off.
const finishedWriterTask =
  "kind='task' AND json_valid(data) AND json_extract(data,'$.status') IN (" +
  terminalTaskStatuses.map(status => "'" + status + "'").join(',') +
  ") AND COALESCE(json_extract(data,'$.native.writerActive'),0) NOT IN (0,'')";

// Every table and index. Running it again adds only what is missing.
const schema = `CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
   -- The kind-only index also orders matching rows by rowid. The primary
   -- key orders by id and requires a temporary sort of full record payloads.
   CREATE INDEX IF NOT EXISTS records_kind ON records(kind);
   CREATE INDEX IF NOT EXISTS records_unfinished_tasks ON records(kind) WHERE ${unfinishedTask};
   CREATE INDEX IF NOT EXISTS records_finished_writer_tasks ON records(kind) WHERE ${finishedWriterTask};
   CREATE INDEX IF NOT EXISTS records_task_goal ON records(${taskGoalId}) WHERE kind='task';
   CREATE INDEX IF NOT EXISTS records_operation_task ON records(${operationTaskId}) WHERE kind='operation';
   CREATE INDEX IF NOT EXISTS records_escaped_nul ON records(kind) WHERE ${escapedNul};
   CREATE INDEX IF NOT EXISTS records_json_unreadable ON records(kind) WHERE ${unreadableJson};
   CREATE TABLE IF NOT EXISTS submissions(kind TEXT NOT NULL,scope TEXT NOT NULL,key TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(kind,scope,key));
   -- A large command result sits in blobs: blob holds its hash and result is 'null'.
   CREATE TABLE IF NOT EXISTS commands(key TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL,blob TEXT);
   CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,goal_id TEXT,task_id TEXT,type TEXT NOT NULL,data TEXT NOT NULL);
   -- The rowid suffix is the event sequence. Index an identity expression
   -- so existing task_id queries keep their separate non-output index.
   CREATE INDEX IF NOT EXISTS events_task_last ON events(${taskEventLookupId}) WHERE task_id IS NOT NULL;
   CREATE INDEX IF NOT EXISTS events_task_activity ON events(task_id) WHERE type!='model.output';
   CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(task_id,key));
   CREATE INDEX IF NOT EXISTS requests_task ON requests(task_id,kind);
   -- hash: sha256 hex of the uncompressed canonical JSON; size: its byte length;
   -- data: deflateRaw of those bytes. One row per distinct body.
   CREATE TABLE IF NOT EXISTS blobs(hash TEXT PRIMARY KEY,size INTEGER NOT NULL,data BLOB NOT NULL) WITHOUT ROWID;`;

export class Store {
  /** @param {string} root @param {{migrationStep?: (step: string) => void, freeBytes?: (dir: any) => number}} [options] */
  // `migrationStep` is for tests only: it is called with 'backup' and 'commit'
  // during a migration, so a test can fail or kill it at that point.
  constructor(root, {migrationStep, freeBytes = diskFreeBytes} = {}) {
    this.root = path.resolve(root);
    mkdirSync(this.root, {recursive: true, mode: 0o700});
    const file = path.join(this.root, 'harness.sqlite3');
    this.db = new DatabaseSync(file);
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    if (![0, 1, 2, schemaVersion].includes(/** @type {number} */ (version))) {
      this.db.close();
      this.db = null;
      throw Error(`Unsupported harness database schema version ${version}`);
    }
    chmodSync(file, 0o600);
    this.depth = 0;
    this.commitListeners = new Set();
    try {
      this.db.exec(
        'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;',
      );
      // Version 0 with tables predates the version marker; treat it as version 1.
      // A new, empty database is created directly at the current version.
      // Versions 1 and 2 are migrated straight to the current version.
      if (
        version === 1 ||
        version === 2 ||
        (version === 0 && this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
      )
        this.#migrate(file, version, migrationStep, freeBytes);
      this.db.exec(`${schema}\nPRAGMA user_version=${schemaVersion};`);
      // The removed learning feature's search table. Older builds create it again on their own if needed.
      this.db.exec('DROP TABLE IF EXISTS memory_fts');
    } catch (error) {
      this.db.close();
      this.db = null;
      throw error;
    }
    this.readChanges = this.db.prepare('SELECT total_changes() AS n');
    this.readDataVersion = this.db.prepare('PRAGMA data_version');
    this.readHasTasksForGoal = this.db.prepare(
      `SELECT 1 FROM records WHERE kind='task' AND (${taskGoalId})=? LIMIT 1`,
    );
    // Candidates only: the write-scope check decides. Rows SQLite may read
    // differently from JSON.parse are always included (see escapedNul).
    this.readFinishedWriterTasks = this.db.prepare(
      `SELECT data FROM records WHERE rowid IN (` +
        `SELECT rowid FROM records INDEXED BY records_finished_writer_tasks WHERE ${finishedWriterTask} ` +
        `UNION SELECT rowid FROM records WHERE kind='task' AND ${unreadableJson} ` +
        // Any escaped NUL, top-level or nested (native.writerActive is nested).
        `UNION SELECT rowid FROM records WHERE kind='task' AND ${escapedNul}` +
        `) ORDER BY rowid`,
    );
    this.readUnfinishedTasks = this.db.prepare(
      `SELECT data FROM records INDEXED BY records_unfinished_tasks WHERE ${unfinishedTask} ORDER BY rowid`,
    );
    // Indexed candidates only, so it does not decode every task.
    this.readTasksForGoal = this.db.prepare(
      `SELECT data FROM records WHERE rowid IN (${candidateRowids('task', taskGoalId, 1)}) ORDER BY rowid`,
    );
    this.readTaskCount = this.db.prepare("SELECT COUNT(*) AS n FROM records WHERE kind='task'");
  }
  // Version 0 (unversioned), 1 or 2 to the current version, in one transaction.
  // Until it commits, the file stays a valid database of the version it was, so
  // an interrupted or failed attempt is retried on the next open. The file does
  // not shrink here; pruning reclaims space later. A version 1 or unversioned
  // file is backed up as `.v1-backup`, a version 2 file as `.v2-backup`.
  #migrate(file, from, step, freeBytes) {
    // An older coordinator still running on this file would keep reading it as
    // version 1 after the upgrade, so it must be stopped first.
    this.#assertNoLiveCoordinator();
    // A consistent copy of the database as found. A copy left by an earlier
    // interrupted attempt is kept while the database still matches it, and
    // replaced once the database has changed since (for example after an older
    // build ran on a restored copy). The copy is written under a temporary,
    // private name and moved into place only when complete.
    const backup = file + (from === 2 ? '.v2-backup' : '.v1-backup');
    this.#removeStalePartials(path.basename(backup));
    const existing = lstatSync(backup, {throwIfNoEntry: false});
    const fresh = !existing || backupFingerprint(backup) !== databaseFingerprint(this.db);
    const bytes = name => lstatSync(name, {throwIfNoEntry: false})?.size ?? 0;
    const size = bytes(file) + bytes(file + '-wal');
    // The copy, plus room for the rewrite's write-ahead log.
    const needed = (fresh ? size : 0) + Math.ceil(size / 2) + 16 * 1024 * 1024;
    const free = freeBytes(this.root);
    if (free < needed)
      throw Error(
        `Upgrading the Mosaic database needs about ${megabytes(needed)} of free disk space, ` +
          `and ${megabytes(free)} is free. Free some space, then start Mosaic again. Nothing was changed.`,
      );
    if (fresh) {
      const partial = `${backup}.${randomUUID()}.partial`;
      try {
        // Created private and empty first: VACUUM INTO writes into an empty
        // file, and SQLite gives its journal the same permissions.
        closeSync(openSync(partial, 'wx', 0o600));
        this.db.prepare('VACUUM INTO ?').run(partial);
        // SQLite does not sync the VACUUM INTO output.
        const handle = openSync(partial, 'r');
        try {
          fsyncSync(handle);
        } finally {
          closeSync(handle);
        }
        // Another connection may have finished the upgrade after this one
        // opened the file. A copy of an upgraded database is not a backup.
        if ((from === 2 ? [2] : [0, 1]).includes(fileVersion(partial))) {
          if (existing) renameSync(partial, backup);
          else
            try {
              linkSync(partial, backup);
            } catch (error) {
              if (error.code !== 'EEXIST') throw error;
            }
          const directory = openSync(this.root, 'r');
          try {
            fsyncSync(directory);
          } finally {
            closeSync(directory);
          }
        }
      } finally {
        rmSync(partial, {force: true});
        rmSync(partial + '-journal', {force: true});
      }
    }
    step?.('backup');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare('PRAGMA user_version').get().user_version;
      // Another connection finished the migration first.
      if (current === schemaVersion) return void this.db.exec('COMMIT');
      // Checked again under the write lock.
      this.#assertNoLiveCoordinator();
      if (current !== from) throw Error(`Unsupported harness database schema version ${current}`);
      this.db.exec(schema);
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('commands') WHERE name='blob'").get())
        this.db.exec('ALTER TABLE commands ADD COLUMN blob TEXT');
      // Only the kinds this database's version does not already keep in blobs.
      const kinds = Object.entries(blobKindsAddedIn)
        .filter(([version]) => Number(version) > from)
        .flatMap(([, added]) => added)
        .map(kind => `'${kind}'`)
        .join(',');
      const readRecord = this.db.prepare('SELECT kind,data FROM records WHERE rowid=?'),
        writeRecord = this.db.prepare('UPDATE records SET data=? WHERE rowid=?');
      for (const {rowid} of this.db.prepare(`SELECT rowid FROM records WHERE kind IN (${kinds})`).all()) {
        const {kind, data} = readRecord.get(rowid);
        let value;
        try {
          value = JSON.parse(/** @type {string} */ (data));
        } catch {
          continue;
        }
        if (!isObject(value)) continue;
        // Later versions read this field as a blob reference.
        if (Object.hasOwn(value, 'resultBlob'))
          throw Error(`A saved ${kind} record already has a resultBlob field; it cannot be migrated`);
        // Only a row Store.put wrote is moved: it reads back byte for byte.
        // Others stay as they are and read exactly as before.
        if (canonicalOrNull(value) !== data) continue;
        const row = this.#recordRow(kind, value);
        if (row !== data) writeRecord.run(row, rowid);
      }
      // Command receipts moved in version 2; a version 2 database has done it.
      if (from < 2) {
        const readCommand = this.db.prepare('SELECT result FROM commands WHERE key=?'),
          writeCommand = this.db.prepare("UPDATE commands SET result='null',blob=? WHERE key=?");
        for (const {key} of this.db
          .prepare(
            `SELECT key FROM commands WHERE blob IS NULL AND length(CAST(result AS BLOB))>=${blobMinBytes}`,
          )
          .all()) {
          const {result} = readCommand.get(key);
          let value;
          try {
            value = JSON.parse(/** @type {string} */ (result));
          } catch {
            continue;
          }
          if (canonicalOrNull(value) === result) writeCommand.run(this.#saveBlob(result), key);
        }
      }
      this.db.exec(`PRAGMA user_version=${schemaVersion}`);
      step?.('commit');
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }
  // Refuses while the coordinator lease names a live process other than this
  // one. A lease from another host, or one that cannot be read, also refuses:
  // that coordinator could not start here either.
  #assertNoLiveCoordinator() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='records'").get()) return;
    const row = this.db.prepare("SELECT data FROM records WHERE kind='lease' AND id='coordinator'").get();
    if (!row) return;
    let lease = null;
    try {
      lease = JSON.parse(/** @type {string} */ (row.data));
    } catch {}
    if (lease?.host === os.hostname() && Number.isInteger(lease.pid) && lease.pid > 0) {
      if (lease.pid === process.pid) return;
      try {
        process.kill(lease.pid, 0);
      } catch (error) {
        if (error.code === 'ESRCH') return;
      }
    }
    throw Error(
      'A Mosaic coordinator may still be running on this database. Stop it, then start Mosaic again to upgrade the database. Nothing was changed.',
    );
  }
  // Removes temporary backup files left by a killed attempt. Recent ones may
  // belong to another process migrating right now, so they stay.
  #removeStalePartials(prefix) {
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const name of readdirSync(this.root)) {
      if (!name.startsWith(prefix + '.') || !/\.partial(-journal)?$/.test(name)) continue;
      const file = path.join(this.root, name),
        info = lstatSync(file, {throwIfNoEntry: false});
      if (info?.isFile() && info.mtimeMs < cutoff) rmSync(file, {force: true});
    }
  }
  // Stores canonical JSON text once and returns its hash.
  #saveBlob(text) {
    const bytes = Buffer.from(text, 'utf8'),
      hash = sha256(bytes);
    /** @type {any} */ (this).hasBlob ??= this.db.prepare('SELECT 1 FROM blobs WHERE hash=?');
    /** @type {any} */ (this).insertBlob ??= this.db.prepare(
      'INSERT OR IGNORE INTO blobs(hash,size,data) VALUES(?,?,?)',
    );
    if (!(/** @type {any} */ (this).hasBlob.get(hash)))
      /** @type {any} */ (this).insertBlob.run(hash, bytes.length, deflateRawSync(bytes));
    return hash;
  }
  // The verified text of a blob. Fails closed: a missing or damaged blob throws.
  #blobText(hash) {
    if (typeof hash !== 'string' || !blobHash.test(hash))
      throw Error('Saved result reference is not a sha256 hash; the harness database is damaged');
    /** @type {any} */ (this).readBlob ??= this.db.prepare('SELECT size,data FROM blobs WHERE hash=?');
    const row = /** @type {any} */ (this).readBlob.get(hash);
    if (!row) throw Error(`Saved result ${hash} is missing from the harness database`);
    let bytes = null;
    try {
      bytes = inflateRawSync(row.data, {maxOutputLength: Math.max(1, Number(row.size))});
    } catch {}
    if (!bytes || bytes.length !== row.size || sha256(bytes) !== hash)
      throw Error(`Saved result ${hash} failed its integrity check; the harness database is damaged`);
    return bytes.toString('utf8');
  }
  // The text Store.put writes for a record.
  #recordRow(kind, value) {
    if (!blobKindSet.has(kind) || !isObject(value)) return canonical(value);
    if (Object.hasOwn(value, 'resultBlob'))
      throw Error(`Saved ${kind} cannot use the reserved field resultBlob`);
    if (!Object.hasOwn(value, 'result')) return canonical(value);
    const result = canonical(value.result);
    if (Buffer.byteLength(result) < blobMinBytes) return canonical(value);
    const {result: _result, ...rest} = value;
    return canonical({...rest, resultBlob: this.#saveBlob(result)});
  }
  // The record exactly as it was put: `result` back in place of `resultBlob`,
  // with the same key order JSON.parse gives for the original canonical row.
  #expand(kind, value, cache) {
    if (!blobKindSet.has(kind) || !isObject(value) || !Object.hasOwn(value, 'resultBlob')) return value;
    if (Object.hasOwn(value, 'result'))
      throw Error(`Saved ${kind} has both a result and a resultBlob; the harness database is damaged`);
    const hash = value.resultBlob;
    let text = cache?.get(hash);
    if (text === undefined) {
      text = this.#blobText(hash);
      cache?.set(hash, text);
    }
    const result = JSON.parse(text),
      expanded = {};
    for (const key of [...Object.keys(value).filter(key => key !== 'resultBlob'), 'result'].sort())
      Object.defineProperty(expanded, key, {
        value: key === 'result' ? result : value[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    return expanded;
  }
  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
  tx(fn) {
    if (this.depth) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    let value;
    try {
      value = fn();
      if (value?.then) throw Error('Async work cannot run inside state transaction');
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch (rollbackError) {
        // SQLite may already have rolled back. Keep cleanup diagnostics secondary,
        // including when the original thrown value is frozen or is not an object.
        try {
          this.lastRollbackError = rollbackError;
        } catch {}
        try {
          Object.defineProperty(error, 'rollbackError', {value: rollbackError, configurable: true});
        } catch {}
      }
      throw error;
    } finally {
      this.depth--;
    }
    for (const wake of this.commitListeners) wake();
    return value;
  }
  revision() {
    return this.readChanges.get().n + ':' + this.readDataVersion.get().data_version;
  }
  waitForChange(revision, timeout, signal) {
    if (signal.aborted || this.revision() !== revision) return Promise.resolve();
    return new Promise(
      /** @type {any} */ (
        resolve => {
          const wake = () => {
            clearTimeout(timer);
            this.commitListeners.delete(wake);
            signal.removeEventListener('abort', wake);
            resolve();
          };
          const timer = setTimeout(wake, timeout);
          this.commitListeners.add(wake);
          signal.addEventListener('abort', wake, {once: true});
        }
      ),
    );
  }
  get(kind, id) {
    const row = this.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id);
    if (!row) throw Error(`Unknown ${kind}: ${id}`);
    return this.#expand(kind, JSON.parse(/** @type {string} */ (row.data)));
  }
  maybe(kind, id) {
    try {
      return this.get(kind, id);
    } catch (e) {
      if (e.message.startsWith('Unknown ')) return null;
      throw e;
    }
  }
  all(kind) {
    // Records that share one saved reply decompress and verify it once.
    const cache = new Map();
    return this.db
      .prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid')
      .all(kind)
      .map(r => this.#expand(kind, JSON.parse(/** @type {string} */ (r.data)), cache));
  }
  // Like all(), but saved replies are left out: no `result`, no `resultBlob`.
  // For read-only scans of operation and effect records that never need the
  // reply. Never put a record read this way back; its result would be lost.
  allWithoutResults(kind) {
    if (!blobKindSet.has(kind)) throw Error(`allWithoutResults reads only ${blobKinds.join(', ')} records`);
    return this.db
      .prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid')
      .all(kind)
      .map(r => {
        const {result, resultBlob, ...rest} = JSON.parse(/** @type {string} */ (r.data));
        // put() refuses this object, so its reply cannot be lost by accident.
        return Object.defineProperty(rest, readWithoutResult, {value: true});
      });
  }

  // Same rows and order as all('task').filter(t => t.goalId === goalId).
  tasksForGoal(goalId) {
    return this.readTasksForGoal
      .all(goalId)
      .map(row => JSON.parse(/** @type {string} */ (row.data)))
      .filter(task => task.goalId === goalId);
  }
  taskCount() {
    return Number(this.readTaskCount.get().n);
  }
  hasTasksForGoal(goalId) {
    return Boolean(this.readHasTasksForGoal.get(goalId));
  }
  unfinishedTasks() {
    return this.readUnfinishedTasks.all().map(row => JSON.parse(/** @type {string} */ (row.data)));
  }
  // Finished tasks that may still hold a native writer (see finishedWriterTask),
  // plus every task row with unreadable JSON or an escaped NUL. A superset.
  finishedWriterTaskCandidates() {
    return this.readFinishedWriterTasks.all().map(row => JSON.parse(/** @type {string} */ (row.data)));
  }
  // Store.put writes canonical JSON keyed by the value's own id, and SQLite's
  // JSON paths read such rows as JSON.parse does, except for escaped NUL keys
  // (always kept as candidates). A row written any other way (a hand edit,
  // another tool) can carry duplicate keys that the two read differently.
  // Check every task row once, and again after another connection writes;
  // while any row fails, indexed task reads are not trusted for scheduling.
  taskRowsTrusted() {
    const version = this.readDataVersion.get().data_version;
    if (this.taskRowsVersion !== version) {
      this.taskRowsVersion = version;
      this.taskRowsOk = this.verifyTaskRows();
    }
    return this.taskRowsOk;
  }
  verifyTaskRows() {
    for (const row of this.db.prepare("SELECT id,data FROM records WHERE kind='task'").iterate()) {
      try {
        const value = JSON.parse(/** @type {string} */ (row.data));
        if (!value || typeof value !== 'object' || Array.isArray(value) || value.id !== row.id) return false;
        if (canonical(value) !== row.data) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  put(kind, value) {
    if (value?.[readWithoutResult])
      throw Error(
        `This ${kind} record was read without its saved reply. Read it with get() before saving it.`,
      );
    this.db
      .prepare(
        'INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data',
      )
      .run(kind, value.id, this.#recordRow(kind, value));
    return value;
  }
  event(type, {goalId = null, taskId = null, data = {}, at = Date.now()} = {}) {
    return Number(
      this.db
        .prepare('INSERT INTO events(at,goal_id,task_id,type,data) VALUES(?,?,?,?,?)')
        .run(at, goalId, taskId, type, canonical(data)).lastInsertRowid,
    );
  }
  events(after = 0, limit = 100) {
    return this.db
      .prepare('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT ?')
      .all(after, Math.min(1000, limit))
      .map(r => ({...r, data: JSON.parse(/** @type {string} */ (r.data))}));
  }
  command(key, input, fn) {
    identifier(key, 'idempotencyKey');
    const hash = digest(input);
    return this.tx(() => {
      const old = this.savedCommand(key);
      if (old) {
        if (old.hash !== hash) throw Error('Idempotency key conflict');
        return old.result;
      }
      const result = fn();
      const text = canonical(result),
        large = Buffer.byteLength(text) >= blobMinBytes;
      this.db
        .prepare('INSERT INTO commands(key,hash,result,blob) VALUES(?,?,?,?)')
        .run(key, hash, large ? 'null' : text, large ? this.#saveBlob(text) : null);
      return result;
    });
  }
  // The saved command receipt, {hash, result} with its result parsed, or null.
  // Read commands only through here: a large result is not in the result column.
  savedCommand(key) {
    const row = this.db.prepare('SELECT hash,result,blob FROM commands WHERE key=?').get(key);
    if (!row) return null;
    return {
      hash: row.hash,
      result: JSON.parse(
        /** @type {string} */ (
          /** @type {any} */ (row.blob === null ? row.result : this.#blobText(row.blob))
        ),
      ),
    };
  }
  submission(kind, scope, key, hash, create) {
    const old = this.db
      .prepare('SELECT * FROM submissions WHERE kind=? AND scope=? AND key=?')
      .get(kind, scope, key);
    if (old) {
      if (old.hash !== hash) throw Error('Submission conflict');
      return this.get(kind, old.id);
    }
    const result = create(randomUUID());
    this.put(kind, result);
    this.db.prepare('INSERT INTO submissions VALUES(?,?,?,?,?)').run(kind, scope, key, result.id, hash);
    return result;
  }
  request(taskId, key) {
    const row = this.db.prepare('SELECT * FROM requests WHERE task_id=? AND key=?').get(taskId, key);
    return row ? {...row, ...JSON.parse(/** @type {string} */ (row.data))} : null;
  }
  requestOutcomes(taskId) {
    return this.db
      .prepare(
        "SELECT key,kind,status,json_extract(data,'$.requestOutcome') AS outcome FROM requests WHERE task_id=?",
      )
      .all(taskId);
  }
  spent(taskId) {
    return Object.fromEntries(
      this.db
        .prepare('SELECT kind,COUNT(*) AS n FROM requests WHERE task_id=? GROUP BY kind')
        .all(taskId)
        .map(r => [r.kind, Number(r.n)]),
    );
  }
}
