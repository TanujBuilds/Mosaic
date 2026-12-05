// @ts-check
import path from 'node:path';
import {lstat, readdir, readFile, realpath, rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {inflateRawSync} from 'node:zlib';
import {entry, jsonFile, readMaintenanceDatabase, shellQuote, withLock} from './files.mjs';
import {
  applyBackups,
  applyFinishedDatabase,
  compactMinBytes,
  databaseActionable,
  finishedActionable,
  planFinishedPrune,
} from './prune-finished.mjs';

// `mosaic prune` (roadmap R29): remove installed versions nothing uses any
// more. Saved approvals can pin files inside an older version (for example its
// native check runtime), so a version stays when any saved setting, pending
// setup or install, or saved coordinator record names its folder. The current
// version and the newest other version (for `mosaic rollback`) always stay.

const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

export function compareVersions(a, b) {
  const x = versionPattern.exec(a),
    y = versionPattern.exec(b);
  for (let i = 1; i <= 3; i++) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  // A release sorts after its own betas.
  const bx = x[4] === undefined ? Infinity : Number(x[4]),
    by = y[4] === undefined ? Infinity : Number(y[4]);
  return bx === by ? 0 : bx > by ? 1 : -1;
}

async function size(dir) {
  let total = 0;
  for (const item of await readdir(dir, {withFileTypes: true})) {
    const file = path.join(dir, item.name);
    if (item.isDirectory() && !item.isSymbolicLink()) total += await size(file);
    else total += (await lstat(file)).size;
  }
  return total;
}

async function configTexts(paths) {
  const texts = [];
  let names = [];
  try {
    names = await readdir(paths.configDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const name of names.filter(name => name.endsWith('.json'))) {
    const file = path.join(paths.configDir, name),
      info = await entry(file);
    if (info?.isFile() && info.size <= 4 * 1024 * 1024) texts.push(await readFile(file, 'utf8'));
  }
  return texts;
}

const damaged = () =>
  Error('A saved result in the Mosaic Beta state database is damaged. Nothing was removed.');

// The verified text of one `blobs` row, checked the way Store reads it: the
// inflated bytes must have the saved length and sha256. Raw deflate carries no
// checksum of its own, so damaged bytes can inflate to different text.
function blobText({hash, size, data}) {
  let bytes = null;
  try {
    if (Number.isSafeInteger(size) && size >= 0)
      bytes = size ? inflateRawSync(data, {maxOutputLength: size}) : inflateRawSync(data);
  } catch {}
  if (!bytes || bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== hash)
    throw damaged();
  return bytes.toString('utf8');
}

/** The needles (folder paths as text) that saved coordinator state names. */
function namedInDatabase(database, needles) {
  const hits = new Set();
  if (!needles.length) return hits;
  readMaintenanceDatabase(database, db => {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map(row => row.name),
    );
    for (const table of ['records', 'requests', 'events'].filter(name => tables.has(name))) {
      const find = db.prepare(`SELECT 1 FROM ${table} WHERE instr(data, ?) > 0 LIMIT 1`);
      for (const needle of needles) if (!hits.has(needle) && find.get(needle)) hits.add(needle);
    }
    // Storage version 2 keeps large saved replies compressed in `blobs`, out of
    // reach of instr(). Verify and search each one, one row at a time.
    if (tables.has('blobs'))
      for (const row of db.prepare('SELECT hash,size,data FROM blobs').iterate()) {
        const text = blobText(row);
        for (const needle of needles) if (text.includes(needle)) hits.add(needle);
      }
  });
  return hits;
}

/** What `mosaic prune` would keep and remove. Reads only. */
export async function planVersionPrune(paths) {
  const transaction = await entry(path.join(paths.configDir, 'install-transaction.json'));
  if (transaction) throw Error('An installation is pending. Run mosaic recover first.');
  if (await entry(paths.setupIntent))
    throw Error('A setup change is pending. Run mosaic setup to finish it first.');
  const receipt = await jsonFile(paths.installation, {privateFile: true, max: 8192});
  const current = receipt?.version ?? null;
  let names = [];
  try {
    names = await readdir(paths.versions);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const versions = [];
  for (const name of names) {
    const info = await lstat(path.join(paths.versions, name));
    if (versionPattern.test(name) && info.isDirectory() && !info.isSymbolicLink()) versions.push(name);
  }
  versions.sort(compareVersions);
  const roots = [paths.versions];
  try {
    const real = await realpath(paths.versions);
    if (real !== paths.versions) roots.push(real);
  } catch {}
  const texts = await configTexts(paths);
  const database = path.join(paths.state, 'harness.sqlite3');
  const rollback = versions.filter(v => v !== current).at(-1) ?? null;
  const needlesFor = version => roots.map(root => path.join(root, version) + path.sep);
  const candidates = versions.filter(version => version !== current && version !== rollback);
  const inSettings = version => needlesFor(version).some(needle => texts.some(text => text.includes(needle)));
  const hits = (await entry(database))
    ? namedInDatabase(database, candidates.filter(version => !inSettings(version)).flatMap(needlesFor))
    : new Set();
  const keep = [],
    remove = [];
  for (const version of versions) {
    const reason =
      version === current
        ? 'in use'
        : version === rollback
          ? 'kept for mosaic rollback'
          : inSettings(version) || needlesFor(version).some(needle => hits.has(needle))
            ? 'named by saved settings or work'
            : null;
    if (reason) keep.push({version, reason});
    else remove.push({version, bytes: await size(path.join(paths.versions, version))});
  }
  if (!current && remove.length) throw Error('No installed version is recorded. Run mosaic recover first.');
  return {current, keep, remove, bytes: remove.reduce((total, row) => total + row.bytes, 0)};
}

const megabytes = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const plural = (n, word, many = word + 's') => `${n} ${n === 1 ? word : many}`;
const keptOthers = plan => plan.keep.map(row => row.version).filter(version => version !== plan.current);

/** How to stop the coordinator, in the words the CLI already uses. */
function stopInstructions(status) {
  if (status.launchd)
    return [
      '  To include it, stop the coordinator when no work is running:',
      `    launchctl bootout gui/${process.getuid()}/${status.label}`,
      '  Then run mosaic prune again, and start the coordinator afterward with:',
      `    launchctl bootstrap gui/${process.getuid()} ${shellQuote(status.plist)}`,
    ];
  return [
    '  To include it, press Ctrl-C in the Terminal running the coordinator, then run mosaic prune again.',
    '  Start it again afterward with: mosaic serve',
  ];
}

function finishedLines(finished, status) {
  const lines = [];
  const items = [];
  if (finished.requests.count)
    items.push(
      `${plural(finished.requests.count, 'saved model reply', 'saved model replies')} (${megabytes(finished.requests.bytes)}); their model names and token usage stay`,
    );
  if (finished.events.count)
    items.push(
      `${plural(finished.events.count, 'live model output entry', 'live model output entries')} (${megabytes(finished.events.bytes)})`,
    );
  if (finished.journals.length)
    items.push(
      `${plural(finished.journals.length, 'coding job journal')} (${megabytes(finished.journals.reduce((sum, row) => sum + row.bytes, 0))})`,
    );
  const goals = `${plural(finished.goals.length, 'goal')} completed more than 7 days ago`;
  const waiting =
    finished.running &&
    (finished.goals.length || finished.partials.length || (finished.backup && !finished.backup.keep));
  if (waiting) {
    lines.push('Finished work (skipped: the coordinator is running)');
    for (const item of items) lines.push(`  later   ${item}, from ${goals}`);
    lines.push(...stopInstructions(status));
  } else if (!finished.running && finished.notIdle && databaseActionable(finished)) {
    lines.push('Finished work (skipped: saved work is not idle)');
    for (const item of items) lines.push(`  later   ${item}, from ${goals}`);
    lines.push('  ' + finished.notIdle.reason, '  ' + finished.notIdle.next);
  } else if (!finished.running && databaseActionable(finished)) {
    lines.push(`Finished work (${goals})`);
    for (const item of items) lines.push(`  remove  ${item}`);
    lines.push(
      `  Then the database is compacted to return the space${finished.freeBytes >= compactMinBytes ? `, including ${megabytes(finished.freeBytes)} already free inside it` : ''}.`,
    );
  }
  const backups = [];
  if (finished.backup)
    backups.push(
      finished.backup.keep
        ? `  keep    harness.sqlite3.v1-backup (${megabytes(finished.backup.bytes)}, ${finished.backup.keep})`
        : `  ${finished.running ? 'later ' : 'remove'}  harness.sqlite3.v1-backup (${megabytes(finished.backup.bytes)})`,
    );
  if (finished.partials.length)
    backups.push(
      `  ${finished.running ? 'later ' : 'remove'}  ${plural(finished.partials.length, 'unfinished backup copy', 'unfinished backup copies')} (${megabytes(finished.partials.reduce((sum, row) => sum + row.bytes, 0))})`,
    );
  if (backups.length)
    lines.push('Storage backup' + (waiting ? ' (skipped: the coordinator is running)' : ''), ...backups);
  return lines;
}

/** Whether a preview has anything to remove right now. */
const actionable = (plan, finished) =>
  plan.remove.length > 0 || Boolean(finished && !finished.running && finishedActionable(finished));

export function formatPrunePlan(plan, finished = null, status = {}) {
  const lines = ['Installed versions'];
  for (const row of plan.keep) lines.push(`  keep    ${row.version} (${row.reason})`);
  for (const row of plan.remove) lines.push(`  remove  ${row.version} (${megabytes(row.bytes)})`);
  if (plan.remove.length)
    lines.push(`Removing ${plural(plan.remove.length, 'version')} frees ${megabytes(plan.bytes)}.`);
  if (finished) lines.push(...finishedLines(finished, status));
  lines.push(
    actionable(plan, finished)
      ? 'Never touched: your settings, keys, tasks, commits, reviews and saved command replies.'
      : 'Nothing to remove.',
  );
  return lines.join('\n') + '\n';
}

async function coordinatorStatus(paths) {
  const service = await import('./service.mjs');
  const running = await service.online(paths);
  return {
    running,
    launchd: running && (await service.loaded(paths)),
    label: paths.label,
    plist: paths.plist,
  };
}

/**
 * `mosaic prune [--yes]`. Options for tests: `now` (clock) and `status`, which
 * reports whether the coordinator is running.
 */
export async function runPrune(
  paths,
  args,
  {
    output = process.stdout,
    ask,
    now = Date.now,
    status,
  } = /** @type {{output?: any, ask?: any, now?: () => number, status?: () => Promise<any>}} */ ({}),
) {
  if (args.some(arg => arg !== '--yes')) throw Error('Use mosaic prune [--yes]');
  status ??= () => coordinatorStatus(paths);
  const plan = await planVersionPrune(paths);
  const before = await status();
  const finished = await planFinishedPrune(paths, {
    now: now(),
    running: before.running,
    keptVersions: keptOthers(plan),
  });
  output.write(formatPrunePlan(plan, finished, before));
  if (!actionable(plan, finished)) return true;
  if (!args.includes('--yes') && !/^y(es)?$/i.test((await ask('Remove these? [y/N] ')) ?? '')) {
    output.write('Nothing removed.\n');
    return false;
  }
  await withLock(paths, async () => {
    // Recheck under the maintenance lock; anything that changed wins over the
    // preview. The coordinator takes this lock to start, so it stays stopped.
    const fresh = await planVersionPrune(paths);
    let database = !finished.running && databaseActionable(finished) && !finished.notIdle;
    let backups =
      !finished.running && Boolean((finished.backup && !finished.backup.keep) || finished.partials.length);
    if ((database || backups) && (await status()).running) {
      output.write('Skipped finished work and backups: the coordinator started after the preview.\n');
      database = backups = false;
    }
    if (database) {
      const done = await applyFinishedDatabase(paths, finished, {now: now()});
      if (done.notIdle) output.write(`Skipped finished work: ${done.notIdle.reason}\n${done.notIdle.next}\n`);
      const parts = [];
      if (done.requests) parts.push(plural(done.requests, 'saved model reply', 'saved model replies'));
      if (done.events)
        parts.push(plural(done.events, 'live model output entry', 'live model output entries'));
      if (done.journals) parts.push(plural(done.journals, 'coding job journal'));
      if (parts.length)
        output.write(`Removed ${parts.join(', ')} from ${plural(done.goals, 'finished goal')}.\n`);
      if (done.kept) output.write(`Kept ${plural(done.kept, 'goal')}: changed since the preview.\n`);
      if (done.vacuumed)
        output.write(`Database: ${megabytes(done.before)} before, ${megabytes(done.after)} after.\n`);
      else if (done.requests || done.events)
        output.write('The database was in use, so its space comes back on a later mosaic prune.\n');
    }
    const still = new Set(fresh.remove.map(row => row.version));
    for (const row of plan.remove) {
      if (!still.has(row.version)) {
        output.write(`Kept ${row.version}: it is now in use.\n`);
        continue;
      }
      await rm(path.join(paths.versions, row.version), {recursive: true, force: true});
    }
    if (backups) {
      const remaining = (await readdir(paths.versions).catch(() => []))
        .filter(name => versionPattern.test(name) && name !== fresh.current)
        .sort(compareVersions);
      const backups = await applyBackups(paths, remaining);
      if (backups.partials)
        output.write(
          `Removed ${plural(backups.partials, 'unfinished backup copy', 'unfinished backup copies')}.\n`,
        );
      if (backups.backup?.removed !== undefined)
        output.write(`Removed harness.sqlite3.v1-backup (${megabytes(backups.backup.removed)}).\n`);
      else if (backups.backup?.kept)
        output.write(`Kept harness.sqlite3.v1-backup: ${backups.backup.kept}.\n`);
    }
  });
  output.write('Done.\n');
  return true;
}
