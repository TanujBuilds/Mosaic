// @ts-check
import path from 'node:path';
import {lstat, readdir, readFile, realpath, rm} from 'node:fs/promises';
import {inflateRawSync} from 'node:zlib';
import {entry, jsonFile, readMaintenanceDatabase, withLock} from './files.mjs';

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

/** Folders (as text) that saved state names. Each needle ends with a separator. */
function referencedIn(texts, databaseHits, needles) {
  return needles.some(needle => texts.some(text => text.includes(needle)) || databaseHits(needle));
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
  const hasDatabase = Boolean(await entry(database));
  // Storage version 2 keeps large saved replies compressed in `blobs`, out of
  // reach of instr(). Read them once per plan and search their text too.
  let blobTexts = null;
  const databaseHits = needle =>
    hasDatabase &&
    readMaintenanceDatabase(database, db => {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
          .all()
          .map(row => row.name),
      );
      if (
        ['records', 'requests', 'events'].some(
          table =>
            tables.has(table) &&
            db.prepare(`SELECT 1 FROM ${table} WHERE instr(data, ?) > 0 LIMIT 1`).get(needle),
        )
      )
        return true;
      if (!tables.has('blobs')) return false;
      blobTexts ??= db
        .prepare('SELECT data FROM blobs')
        .all()
        .map(row => {
          try {
            return inflateRawSync(row.data).toString('utf8');
          } catch {
            throw Error('A saved result in the Mosaic Beta state database is damaged. Nothing was removed.');
          }
        });
      return blobTexts.some(text => text.includes(needle));
    });
  const rollback = versions.filter(v => v !== current).at(-1) ?? null;
  const keep = [],
    remove = [];
  for (const version of versions) {
    const needles = roots.map(root => path.join(root, version) + path.sep);
    const reason =
      version === current
        ? 'in use'
        : version === rollback
          ? 'kept for mosaic rollback'
          : referencedIn(texts, databaseHits, needles)
            ? 'named by saved settings or work'
            : null;
    if (reason) keep.push({version, reason});
    else remove.push({version, bytes: await size(path.join(paths.versions, version))});
  }
  if (!current && remove.length) throw Error('No installed version is recorded. Run mosaic recover first.');
  return {current, keep, remove, bytes: remove.reduce((total, row) => total + row.bytes, 0)};
}

const megabytes = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function formatPrunePlan(plan) {
  const lines = ['Installed versions'];
  for (const row of plan.keep) lines.push(`  keep    ${row.version} (${row.reason})`);
  for (const row of plan.remove) lines.push(`  remove  ${row.version} (${megabytes(row.bytes)})`);
  lines.push(
    plan.remove.length
      ? `Removing ${plan.remove.length} version${plan.remove.length === 1 ? '' : 's'} frees ${megabytes(plan.bytes)}. Your settings, keys, tasks and commits are not touched.`
      : 'Nothing to remove.',
  );
  return lines.join('\n') + '\n';
}

/** `mosaic prune [--yes]`. */
export async function runPrune(
  paths,
  args,
  {output = process.stdout, ask} = /** @type {{output?: any, ask?: any}} */ ({}),
) {
  if (args.some(arg => arg !== '--yes')) throw Error('Use mosaic prune [--yes]');
  const plan = await planVersionPrune(paths);
  output.write(formatPrunePlan(plan));
  if (!plan.remove.length) return true;
  if (!args.includes('--yes') && !/^y(es)?$/i.test((await ask('Remove these versions? [y/N] ')) ?? '')) {
    output.write('Nothing removed.\n');
    return false;
  }
  await withLock(paths, async () => {
    // Recheck under the maintenance lock; anything that changed wins over the preview.
    const fresh = await planVersionPrune(paths);
    const still = new Set(fresh.remove.map(row => row.version));
    for (const row of plan.remove) {
      if (!still.has(row.version)) {
        output.write(`Kept ${row.version}: it is now in use.\n`);
        continue;
      }
      await rm(path.join(paths.versions, row.version), {recursive: true, force: true});
    }
  });
  output.write('Done.\n');
  return true;
}
