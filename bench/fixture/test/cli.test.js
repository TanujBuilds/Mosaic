import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const cli = fileURLToPath(new URL('../bin/tock.js', import.meta.url));
const newStore = () => path.join(mkdtempSync(path.join(tmpdir(), 'tock-cli-')), 'store.json');

function tock(store, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: {...process.env, TOCK_STORE: store, TOCK_TODAY: '2026-11-20'},
    encoding: 'utf8',
  });
  return {code: result.status, out: result.stdout, err: result.stderr};
}

test('adds and lists entries', () => {
  const store = newStore();
  assert.equal(
    tock(store, 'add', '2026-11-02', '1h30m', 'Acme:', 'wrote', 'spec', '#billable').out,
    'Added e1: 2026-11-02 1h 30m acme\n',
  );
  assert.equal(tock(store, 'add', '45m', 'internal:', 'planning').out, 'Added e2: 2026-11-20 45m internal\n');
  const listed = tock(store, 'list');
  assert.equal(listed.code, 0);
  assert.match(listed.out, /e1\s+2026-11-02\s+1h 30m\s+acme\s+wrote spec\s+#billable/);
  assert.match(listed.out, /e2\s+2026-11-20\s+45m\s+internal\s+planning/);
});

test('lists by date range', () => {
  const store = newStore();
  tock(store, 'add', '2026-11-01 1h acme: early');
  tock(store, 'add', '2026-11-03 2h acme: middle');
  tock(store, 'add', '2026-11-09 3h acme: late');
  const listed = tock(store, 'list', '--from', '2026-11-02', '--to', '2026-11-05').out;
  assert.match(listed, /middle/);
  assert.doesNotMatch(listed, /early|late/);
  assert.equal(tock(store, 'list', '--project', 'nobody').out, 'No entries.\n');
});

test('reports totals', () => {
  const store = newStore();
  tock(store, 'add', '2026-11-02 1h30m acme: a #billable');
  tock(store, 'add', '2026-11-03 1h acme: b');
  tock(store, 'add', '2026-11-03 45m internal: c');
  const report = tock(store, 'report').out;
  assert.match(report, /acme\s+2h 30m\s+2/);
  assert.match(report, /internal\s+45m\s+1/);
  assert.match(report, /Total: 3h 15m in 3 entries/);
  assert.match(tock(store, 'report', '--by', 'tag').out, /billable\s+1h 30m\s+1/);
  assert.match(tock(store, 'report', '--by', 'week').out, /2026-W45\s+3h 15m\s+3/);
});

test('sets rates and invoices', () => {
  const store = newStore();
  assert.equal(tock(store, 'rate', 'acme', '85.50').out, 'Rate for acme: $85.50/h\n');
  assert.match(tock(store, 'rate').out, /acme\s+\$85\.50\/h/);
  tock(store, 'add', '2026-11-02 2h acme: build');
  tock(store, 'add', '2026-11-02 1h internal: admin');
  const bill = tock(store, 'invoice').out;
  assert.match(bill, /acme\s+2\.00\s+\$85\.50\/h\s+\$171\.00/);
  assert.match(bill, /Total: \$171\.00/);
  assert.match(bill, /No rate for: internal/);
});

test('exports and imports CSV', () => {
  const store = newStore();
  tock(store, 'add', '2026-11-02 1h acme: first #billable #call');
  tock(store, 'add', '2026-11-03 2h internal: second');
  const file = path.join(path.dirname(store), 'out.csv');
  assert.equal(tock(store, 'export', '--out', file).out, `Exported 2 entries to ${file}\n`);
  assert.match(
    tock(store, 'export').out,
    /^id,date,minutes,project,note,tags\ne1,2026-11-02,60,acme,first,billable call\n/,
  );
  const other = newStore();
  assert.equal(tock(other, 'import', file).out, 'Imported 2 entries\n');
  const listed = tock(other, 'list').out;
  assert.match(listed, /e1\s+2026-11-02\s+1h\s+acme\s+first\s+#billable #call/);
  assert.match(listed, /e2\s+2026-11-03\s+2h\s+internal\s+second/);
});

test('reports bad input on stderr with a failing exit code', () => {
  const store = newStore();
  const bad = tock(store, 'add', 'nonsense', 'acme:', 'x');
  assert.notEqual(bad.code, 0);
  assert.equal(bad.out, '');
  assert.match(bad.err, /invalid duration/);
  const unknown = tock(store, 'frobnicate');
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.err, /unknown command/);
  const option = tock(store, 'list', '--bogus');
  assert.notEqual(option.code, 0);
  assert.match(option.err, /unknown option/);
});

test('prints help', () => {
  const help = tock(newStore(), 'help');
  assert.equal(help.code, 0);
  assert.match(help.out, /^Usage: tock/);
});
