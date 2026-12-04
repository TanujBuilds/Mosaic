// Hidden acceptance check for the "errors" task. The driver copies this file
// into <result>/.bench-check/ only after the arm has finished.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'bin/tock.js');
const lib = await import(pathToFileURL(path.join(root, 'src/index.js')).href);
const scratch = () => mkdtempSync(path.join(tmpdir(), 'tock-check-'));
const newStore = () => path.join(scratch(), 'store.json');

function tock(store, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: {...process.env, TOCK_STORE: store, TOCK_TODAY: '2026-11-20'},
    encoding: 'utf8',
  });
  return {code: result.status, out: result.stdout, err: result.stderr};
}
function caught(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('expected an error');
}
async function rejected(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected a rejection');
}
function isTyped(error, Class, code, message) {
  assert.ok(error instanceof Class, `expected ${Class.name}, got ${error?.name}: ${error?.message}`);
  assert.ok(error instanceof lib.TockError && error instanceof Error);
  assert.equal(error.code, code);
  if (message) assert.match(error.message, message);
}

test('the error hierarchy carries codes and exit codes', () => {
  for (const [Class, exitCode] of [
    [lib.UsageError, 2],
    [lib.ParseError, 3],
    [lib.StoreError, 4],
  ]) {
    const error = new Class('E_TEST', 'something broke');
    assert.ok(error instanceof lib.TockError && error instanceof Error);
    assert.equal(error.code, 'E_TEST');
    assert.equal(error.message, 'something broke');
    assert.equal(error.exitCode, exitCode);
    assert.equal(error.name, Class.name);
  }
  const base = new lib.TockError('E_BASE', 'base');
  assert.equal(base.code, 'E_BASE');
  assert.equal(base.name, 'TockError');
});

test('parsers throw ParseError with stable codes and unchanged messages', () => {
  isTyped(
    caught(() => lib.parseDuration('abc')),
    lib.ParseError,
    'E_DURATION',
    /invalid duration: "abc"/,
  );
  isTyped(
    caught(() => lib.parseDuration('25h')),
    lib.ParseError,
    'E_DURATION',
    /over 24h/,
  );
  isTyped(
    caught(() => lib.parseDate('2026-02-30', '2026-11-20')),
    lib.ParseError,
    'E_DATE',
    /invalid date/,
  );
  isTyped(
    caught(() => lib.parseEntryLine('2h acme wrote things', '2026-11-20')),
    lib.ParseError,
    'E_ENTRY',
    /expected/,
  );
  isTyped(
    caught(() => lib.parseEntryLine('soon acme: x', '2026-11-20')),
    lib.ParseError,
    'E_DURATION',
  );
  isTyped(
    caught(() => lib.parseEntryLine('2026-13-01 1h acme: x', '2026-11-20')),
    lib.ParseError,
    'E_DATE',
  );
  isTyped(
    caught(() => lib.parseCsv('a,"b\n')),
    lib.ParseError,
    'E_CSV',
    /unterminated quote/,
  );
  isTyped(
    caught(() => lib.normalizeProject('!!')),
    lib.ParseError,
    'E_PROJECT',
    /invalid project name/,
  );
  isTyped(
    caught(() => lib.parseRate('cheap')),
    lib.ParseError,
    'E_RATE',
    /invalid rate/,
  );
  isTyped(
    caught(() => lib.validateEntry({id: 'e1'})),
    lib.ParseError,
    'E_ENTRY',
    /invalid entry/,
  );
});

test('the store throws StoreError', async () => {
  const dir = scratch();
  const broken = path.join(dir, 'broken.json');
  writeFileSync(broken, '{"version": 1, "entries": [');
  const corrupt = await rejected(new lib.FileStore(broken).load());
  isTyped(corrupt, lib.StoreError, 'E_STORE_CORRUPT', /not valid JSON/);
  assert.ok(corrupt.message.includes(broken), 'message names the file');

  const odd = path.join(dir, 'odd.json');
  writeFileSync(odd, JSON.stringify({version: 1, entries: 'nope', rates: {}}));
  isTyped(await rejected(new lib.FileStore(odd).load()), lib.StoreError, 'E_STORE_INVALID');
  const badEntry = path.join(dir, 'entry.json');
  writeFileSync(badEntry, JSON.stringify({version: 1, entries: [{id: 'e1'}], rates: {}}));
  isTyped(await rejected(new lib.FileStore(badEntry).load()), lib.StoreError, 'E_STORE_INVALID');
  const future = path.join(dir, 'future.json');
  writeFileSync(future, JSON.stringify({version: 99, entries: []}));
  isTyped(
    await rejected(new lib.FileStore(future).load()),
    lib.StoreError,
    'E_STORE_INVALID',
    /unsupported store version 99/,
  );

  const blocker = path.join(dir, 'blocker');
  writeFileSync(blocker, 'a file, not a directory');
  const store = new lib.FileStore(path.join(blocker, 'store.json'));
  isTyped(await rejected(store.save(lib.emptyData())), lib.StoreError, 'E_STORE_WRITE');
  isTyped(await rejected(new lib.FileStore(dir).load()), lib.StoreError, 'E_STORE_READ');
});

test('the CLI prints typed errors and exits with their codes', () => {
  const store = newStore();
  const bad = tock(store, 'add', 'nonsense', 'acme:', 'x');
  assert.equal(bad.code, 3);
  assert.equal(bad.out, '');
  assert.equal(bad.err, 'tock: error[E_DURATION]: invalid duration: "nonsense"\n');

  const date = tock(store, 'list', '--from', '2026-02-30');
  assert.equal(date.code, 3);
  assert.equal(date.err, 'tock: error[E_DATE]: invalid date: "2026-02-30"\n');

  const csv = path.join(path.dirname(store), 'in.csv');
  writeFileSync(csv, 'id,date,minutes,project,note,tags\ne1,2026-11-02,lots,acme,x,\n');
  const imported = tock(store, 'import', csv);
  assert.equal(imported.code, 3);
  assert.match(imported.err, /^tock: error\[E_IMPORT\]: .*minutes/);
});

test('usage problems exit 2 with E_USAGE', () => {
  const store = newStore();
  for (const args of [
    ['frobnicate'],
    ['list', '--bogus'],
    ['list', '--from'],
    ['list', 'extra'],
    ['rate', 'acme'],
    ['report', '--by', 'colour'],
  ]) {
    const result = tock(store, ...args);
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.err}`);
    assert.equal(result.out, '');
    const [first, ...more] = result.err.trimEnd().split('\n');
    assert.match(first, /^tock: error\[E_USAGE\]: \S/, args.join(' '));
    assert.ok(
      more.length === 0 || (more.length === 1 && more[0] === 'Run "tock help" for the list of commands.'),
      result.err,
    );
  }
  assert.match(tock(store, 'frobnicate').err, /unknown command/);
  assert.match(tock(store, 'list', '--bogus').err, /unknown option/);
});

test('store failures exit 4', () => {
  const store = newStore();
  writeFileSync(store, 'not json at all');
  const result = tock(store, 'list');
  assert.equal(result.code, 4);
  assert.equal(result.out, '');
  assert.match(result.err, /^tock: error\[E_STORE_CORRUPT\]: .*not valid JSON/);
});

test('unexpected failures are internal errors with exit code 70', async () => {
  const errors = [];
  const code = await lib.main(['list'], {
    env: {TOCK_STORE: newStore(), TOCK_TODAY: '2026-11-20'},
    stdout: {
      write() {
        throw new Error('stdout is gone');
      },
    },
    stderr: {write: text => errors.push(text)},
  });
  assert.equal(code, 70);
  assert.equal(errors.join(''), 'tock: internal error: stdout is gone\n');
});

test('successful commands behave as before', () => {
  const store = newStore();
  const added = tock(store, 'add', '2026-11-02 1h30m acme: spec #billable');
  assert.equal(added.code, 0);
  assert.equal(added.err, '');
  assert.equal(added.out, 'Added e1: 2026-11-02 1h 30m acme\n');
  assert.match(tock(store, 'report').out, /Total: 1h 30m in 1 entry/);
});
