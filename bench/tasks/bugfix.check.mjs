// Hidden acceptance check for the "bugfix" task. The driver copies this file
// into <result>/.bench-check/ only after the arm has finished. One test per
// planted bug, plus the statements that already held.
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
const newStore = () => path.join(mkdtempSync(path.join(tmpdir(), 'tock-check-')), 'store.json');

function tock(store, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: {...process.env, TOCK_STORE: store, TOCK_TODAY: '2026-11-20'},
    encoding: 'utf8',
  });
  return {code: result.status, out: result.stdout, err: result.stderr};
}

test('fractional hours round to the nearest minute', () => {
  assert.equal(lib.parseDuration('0.33h'), 20);
  assert.equal(lib.parseDuration('1.01h'), 61);
  assert.equal(lib.parseDuration('1.5h'), 90);
  assert.equal(lib.parseDuration('1h30m'), 90);
  assert.equal(lib.parseDuration('45'), 45);
});

test('yesterday crosses month and year boundaries', () => {
  assert.equal(lib.parseDate('yesterday', '2026-12-01'), '2026-11-30');
  assert.equal(lib.parseDate('yesterday', '2027-01-01'), '2026-12-31');
  assert.equal(lib.parseDate('yesterday', '2028-03-01'), '2028-02-29');
  assert.equal(lib.parseDate('yesterday', '2026-11-20'), '2026-11-19');
});

test('tags allow hyphens, are lowercase, unique and leave the note', () => {
  const entry = lib.parseEntryLine('1h acme: call #Client-Call #billable #client-call', '2026-11-20');
  assert.equal(entry.note, 'call');
  assert.deepEqual(entry.tags, ['client-call', 'billable']);
  assert.deepEqual(lib.parseEntryLine('1h acme: x #snake_case #v2', '2026-11-20').tags, ['snake_case', 'v2']);
});

test('CSV round-trips commas, quotes and line breaks', () => {
  assert.deepEqual(lib.parseCsv('a,"say ""hi""",c\n'), [['a', 'say "hi"', 'c']]);
  const rows = [
    ['id', 'note'],
    ['e1', 'plain'],
    ['e2', 'with, comma'],
    ['e3', 'she said "go"'],
    ['e4', 'line one\nline two'],
  ];
  assert.deepEqual(lib.parseCsv(lib.toCsv(rows)), rows);

  const store = newStore();
  tock(store, 'add', '2026-11-02', '1h', 'acme:', 'review,', 'then', '"ship"');
  const csv = tock(store, 'export').out;
  const file = path.join(path.dirname(store), 'multi.csv');
  writeFileSync(file, csv + 'e9,2026-11-03,30,acme,"first line\nsecond ""line""",\n');
  const other = newStore();
  const imported = tock(other, 'import', file);
  assert.equal(imported.code, 0, imported.err);
  assert.equal(
    tock(other, 'export').out,
    'id,date,minutes,project,note,tags\ne1,2026-11-02,60,acme,"review, then ""ship""",\n' +
      'e2,2026-11-03,30,acme,"first line\nsecond ""line""",\n',
  );
});

test('--from and --to include both end days', () => {
  const entries = [
    {id: 'e1', date: '2026-11-01', minutes: 60, project: 'acme', note: '', tags: []},
    {id: 'e2', date: '2026-11-02', minutes: 60, project: 'acme', note: '', tags: []},
    {id: 'e3', date: '2026-11-03', minutes: 60, project: 'acme', note: '', tags: []},
    {id: 'e4', date: '2026-11-04', minutes: 60, project: 'acme', note: '', tags: []},
  ];
  assert.deepEqual(
    lib.filterEntries(entries, {from: '2026-11-02', to: '2026-11-03'}).map(entry => entry.id),
    ['e2', 'e3'],
  );
  const store = newStore();
  tock(store, 'rate', 'acme', '100');
  for (const day of ['01', '02', '03', '04']) tock(store, 'add', `2026-11-${day} 1h acme: day ${day}`);
  const range = ['--from', '2026-11-02', '--to', '2026-11-03'];
  const listed = tock(store, 'list', ...range).out;
  assert.match(listed, /day 02/);
  assert.match(listed, /day 03/);
  assert.doesNotMatch(listed, /day 01|day 04/);
  assert.match(tock(store, 'report', ...range).out, /Total: 2h in 2 entries/);
  assert.match(tock(store, 'invoice', ...range).out, /Total: \$200\.00/);
  assert.equal(
    tock(store, 'export', ...range)
      .out.trimEnd()
      .split('\n').length,
    3,
  );
  assert.match(tock(store, 'list', '--from', '2026-11-03', '--to', '2026-11-03').out, /day 03/);
});

test('weekly grouping uses ISO-8601 weeks', () => {
  assert.equal(lib.isoWeek('2027-01-01'), '2026-W53');
  assert.equal(lib.isoWeek('2025-12-29'), '2026-W01');
  assert.equal(lib.isoWeek('2026-01-01'), '2026-W01');
  assert.equal(lib.isoWeek('2027-01-04'), '2027-W01');
  assert.equal(lib.isoWeek('2026-11-02'), '2026-W45');
  const store = newStore();
  tock(store, 'add', '2027-01-01 1h acme: a');
  tock(store, 'add', '2027-01-03 2h acme: b');
  tock(store, 'add', '2027-01-04 3h acme: c');
  const report = tock(store, 'report', '--by', 'week').out;
  assert.match(report, /2026-W53\s+3h\s+2/);
  assert.match(report, /2027-W01\s+3h\s+1/);
});

test('invoices round once per project, halves up', () => {
  const store = newStore();
  tock(store, 'rate', 'acme', '100');
  for (let i = 0; i < 3; i++) tock(store, 'add', '2026-11-02 1m acme: ping');
  tock(store, 'rate', 'beta', '22.50');
  tock(store, 'add', '2026-11-02 21m beta: call');
  const bill = tock(store, 'invoice').out;
  assert.match(bill, /acme\s+0\.05\s+\$100\.00\/h\s+\$5\.00/);
  assert.match(bill, /beta\s+0\.35\s+\$22\.50\/h\s+\$7\.88/);
  assert.match(bill, /Total: \$12\.88/);
});

test('zero formats as 0m and other durations are unchanged', () => {
  assert.equal(lib.formatMinutes(0), '0m');
  assert.equal(lib.formatMinutes(90), '1h 30m');
  assert.equal(lib.formatMinutes(120), '2h');
  assert.equal(lib.formatMinutes(45), '45m');
});

test('money keeps its format', () => {
  assert.equal(lib.formatMoney(1234567.5), '$1,234,567.50');
  assert.equal(lib.formatMoney(5), '$5.00');
});
