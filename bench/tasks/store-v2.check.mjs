// Hidden acceptance check for the "store-v2" task. The driver copies this file
// into <result>/.bench-check/ only after the arm has finished.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'bin/tock.js');
const lib = await import(pathToFileURL(path.join(root, 'src/index.js')).href);
const newStore = () => path.join(mkdtempSync(path.join(tmpdir(), 'tock-check-')), 'store.json');

function tock(store, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: {...process.env, TOCK_STORE: store, TOCK_TODAY: '2026-11-20'},
    encoding: 'utf8',
  });
  return {code: result.status, out: result.stdout, err: result.stderr};
}
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const entries = [
  {id: 'e1', date: '2026-11-02', minutes: 120, project: 'acme', note: 'build', tags: ['billable']},
  {id: 'e2', date: '2026-11-03', minutes: 30, project: 'internal', note: 'admin', tags: []},
];
const v1 = {version: 1, entries, rates: {acme: 85.5, beta: 120, gamma: 0.125}};
const v2 = {
  version: 2,
  entries,
  projects: {acme: {rateCents: 8550}, beta: {rateCents: 12000}, gamma: {rateCents: 13}},
};
// Written with unusual spacing so a byte-for-byte backup is distinguishable from a rewrite.
const v1Text = JSON.stringify(v1, null, 3) + '\n\n';

test('exports version 2 and a pure migrateData', () => {
  assert.equal(lib.STORE_VERSION, 2);
  const input = structuredClone(v1);
  assert.deepEqual(lib.migrateData(input), v2);
  assert.deepEqual(input, v1, 'input was mutated');
  const again = structuredClone(v2);
  assert.deepEqual(lib.migrateData(again), v2);
  assert.deepEqual(again, v2);
  assert.deepEqual(lib.migrateData({version: 1, entries: [], rates: {}}), {
    version: 2,
    entries: [],
    projects: {},
  });
  assert.throws(() => lib.migrateData({version: 3, entries: []}), /unsupported store version 3/);
});

test('loading a version 1 file upgrades in memory without writing', async () => {
  const store = newStore();
  writeFileSync(store, v1Text);
  const data = await new lib.FileStore(store).load();
  assert.equal(data.version, 2);
  assert.deepEqual(data.projects, v2.projects);
  assert.equal(Object.hasOwn(data, 'rates'), false);
  assert.deepEqual(data.entries, entries);
  assert.equal(readFileSync(store, 'utf8'), v1Text);
  assert.equal(existsSync(`${store}.v1.bak`), false);
});

test('the first save writes version 2 after a byte-for-byte backup', () => {
  const store = newStore();
  writeFileSync(store, v1Text);
  const rate = tock(store, 'rate', 'delta', '40');
  assert.equal(rate.code, 0, rate.err);
  assert.equal(rate.out, 'Rate for delta: $40.00/h\n');
  assert.equal(readFileSync(`${store}.v1.bak`, 'utf8'), v1Text);
  const saved = read(store);
  assert.equal(saved.version, 2);
  assert.equal(Object.hasOwn(saved, 'rates'), false);
  assert.deepEqual(saved.projects, {...v2.projects, delta: {rateCents: 4000}});
  assert.deepEqual(saved.entries, entries);

  const added = tock(store, 'add', '2026-11-04 1h acme: more');
  assert.equal(added.code, 0, added.err);
  assert.equal(readFileSync(`${store}.v1.bak`, 'utf8'), v1Text, 'backup changed on a later save');
});

test('an existing backup is never overwritten', () => {
  const store = newStore();
  writeFileSync(`${store}.v1.bak`, 'older backup\n');
  writeFileSync(store, v1Text);
  assert.equal(tock(store, 'add', '2026-11-04 1h acme: more').code, 0);
  assert.equal(readFileSync(`${store}.v1.bak`, 'utf8'), 'older backup\n');
  assert.equal(read(store).version, 2);
});

test('tock migrate upgrades once', () => {
  const store = newStore();
  writeFileSync(store, v1Text);
  const first = tock(store, 'migrate');
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out, 'Migrated store to version 2\n');
  assert.equal(readFileSync(`${store}.v1.bak`, 'utf8'), v1Text);
  assert.deepEqual(read(store), v2);
  const written = readFileSync(store, 'utf8');
  const second = tock(store, 'migrate');
  assert.equal(second.code, 0, second.err);
  assert.equal(second.out, 'Store is already at version 2\n');
  assert.equal(readFileSync(store, 'utf8'), written);

  const missing = newStore();
  assert.equal(tock(missing, 'migrate').out, 'Store is already at version 2\n');
  assert.equal(existsSync(missing), false);
});

test('new stores start at version 2 without a backup', () => {
  const store = newStore();
  assert.equal(tock(store, 'add', '2026-11-02 1h acme: x').code, 0);
  const saved = read(store);
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.projects, {});
  assert.equal(existsSync(`${store}.v1.bak`), false);
});

test('unknown versions are refused and left untouched', () => {
  const store = newStore();
  const text = JSON.stringify({version: 3, entries: [], projects: {}});
  writeFileSync(store, text);
  for (const args of [['list'], ['add', '1h acme: x'], ['migrate'], ['rate', 'acme', '10']]) {
    const result = tock(store, ...args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.err, /unsupported store version 3/);
  }
  assert.equal(readFileSync(store, 'utf8'), text);
  assert.equal(existsSync(`${store}.v1.bak`), false);
});

test('rates are integer cents and invoices print as before', () => {
  const store = newStore();
  assert.equal(tock(store, 'rate', 'acme', '85.50').out, 'Rate for acme: $85.50/h\n');
  assert.deepEqual(read(store).projects, {acme: {rateCents: 8550}});
  assert.match(tock(store, 'rate').out, /acme\s+\$85\.50\/h/);
  tock(store, 'add', '2026-11-02 2h acme: build');
  tock(store, 'add', '2026-11-02 1h internal: admin');
  const bill = tock(store, 'invoice').out;
  assert.match(bill, /acme\s+2\.00\s+\$85\.50\/h\s+\$171\.00/);
  assert.match(bill, /Total: \$171\.00/);
  assert.match(bill, /No rate for: internal/);
});

test('invoices read migrated version 1 rates', () => {
  const store = newStore();
  writeFileSync(store, v1Text);
  const bill = tock(store, 'invoice');
  assert.equal(bill.code, 0, bill.err);
  assert.match(bill.out, /acme\s+2\.00\s+\$85\.50\/h\s+\$171\.00/);
  assert.match(bill.out, /No rate for: internal/);
});

test('CSV export is unchanged', () => {
  const store = newStore();
  tock(store, 'add', '2026-11-02 1h acme: first #billable');
  assert.equal(
    tock(store, 'export').out,
    'id,date,minutes,project,note,tags\ne1,2026-11-02,60,acme,first,billable\n',
  );
});
