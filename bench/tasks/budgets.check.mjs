// Hidden acceptance check for the "budgets" task. The driver copies this file
// into <result>/.bench-check/ only after the arm has finished.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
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
const lines = text => text.split('\n').map(line => line.trimEnd());
const pick = item => ({
  project: item.project,
  budgetMinutes: item.budgetMinutes,
  usedMinutes: item.usedMinutes,
  remainingMinutes: item.remainingMinutes,
  over: item.over,
});
const entry = (id, project, minutes) => ({id, date: '2026-11-02', minutes, project, note: '', tags: []});

test('budgetStatus reports used, remaining and over per budgeted project', () => {
  assert.equal(typeof lib.budgetStatus, 'function');
  const entries = [
    entry('e1', 'acme', 90),
    entry('e2', 'acme', 60),
    entry('e3', 'beta', 30),
    entry('e4', 'zeta', 45),
  ];
  const status = lib.budgetStatus(entries, {gamma: 60, beta: 20, acme: 600});
  assert.deepEqual(status.map(pick), [
    {project: 'acme', budgetMinutes: 600, usedMinutes: 150, remainingMinutes: 450, over: false},
    {project: 'beta', budgetMinutes: 20, usedMinutes: 30, remainingMinutes: -10, over: true},
    {project: 'gamma', budgetMinutes: 60, usedMinutes: 0, remainingMinutes: 60, over: false},
  ]);
  const exact = lib.budgetStatus([entry('e1', 'acme', 60)], {acme: 60});
  assert.equal(exact[0].over, false);
  assert.equal(exact[0].remainingMinutes, 0);
});

test('budget set saves whole minutes under budgets and prints the budget', () => {
  const store = newStore();
  const set = tock(store, 'budget', 'set', 'Acme', '10h');
  assert.equal(set.code, 0, set.err);
  assert.equal(set.out, 'Budget for acme: 10h\n');
  assert.equal(tock(store, 'budget', 'set', 'beta', '1h30m').out, 'Budget for beta: 1h 30m\n');
  const saved = JSON.parse(readFileSync(store, 'utf8'));
  assert.deepEqual(saved.budgets, {acme: 600, beta: 90});
});

test('budget list shows budget, used and remaining sorted by project', () => {
  const store = newStore();
  tock(store, 'budget', 'set', 'beta', '1h30m');
  tock(store, 'budget', 'set', 'acme', '10h');
  tock(store, 'add', '2026-11-02 2h acme: build');
  tock(store, 'add', '2026-11-03 2h beta: design');
  tock(store, 'add', '2026-11-04 1h internal: admin');
  const listed = tock(store, 'budget', 'list');
  assert.equal(listed.code, 0, listed.err);
  const rows = lines(listed.out);
  const header = rows.findIndex(line => /^Project\s+Budget\s+Used\s+Remaining$/.test(line));
  assert.ok(header >= 0, `missing header in:\n${listed.out}`);
  const acme = rows.findIndex(line => /^acme\s+10h\s+2h\s+8h$/.test(line));
  const beta = rows.findIndex(line => /^beta\s+1h 30m\s+2h\s+-30m$/.test(line));
  assert.ok(acme > header && beta > acme, `unexpected rows in:\n${listed.out}`);
  assert.doesNotMatch(listed.out, /internal/);
});

test('budget list without budgets, including old store files', () => {
  assert.equal(tock(newStore(), 'budget', 'list').out, 'No budgets.\n');
  const store = newStore();
  writeFileSync(store, JSON.stringify({version: 1, entries: [], rates: {}}));
  const listed = tock(store, 'budget', 'list');
  assert.equal(listed.code, 0, listed.err);
  assert.equal(listed.out, 'No budgets.\n');
});

test('budget clear removes a budget and refuses unknown ones', () => {
  const store = newStore();
  tock(store, 'budget', 'set', 'acme', '10h');
  tock(store, 'budget', 'set', 'beta', '2h');
  const cleared = tock(store, 'budget', 'clear', 'beta');
  assert.equal(cleared.code, 0, cleared.err);
  assert.equal(cleared.out, 'Budget for beta cleared\n');
  assert.deepEqual(JSON.parse(readFileSync(store, 'utf8')).budgets, {acme: 600});
  const missing = tock(store, 'budget', 'clear', 'gamma');
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /no budget for gamma/);
});

test('report warns about over-budget projects only', () => {
  const store = newStore();
  tock(store, 'add', '2026-11-02 2h acme: build');
  tock(store, 'add', '2026-11-03 2h beta: design');
  tock(store, 'add', '2026-11-05 1h zeta: design');
  const before = tock(store, 'report').out;
  tock(store, 'budget', 'set', 'acme', '10h');
  tock(store, 'budget', 'set', 'beta', '1h30m');
  tock(store, 'budget', 'set', 'zeta', '45m');
  const report = tock(store, 'report');
  assert.equal(report.code, 0, report.err);
  assert.ok(report.out.startsWith(before.trimEnd()), `report body changed:\n${report.out}`);
  const warnings = lines(report.out).filter(line => line.startsWith('Over budget'));
  assert.deepEqual(warnings, ['Over budget: beta by 30m', 'Over budget: zeta by 15m']);
  const filtered = tock(store, 'report', '--from', '2026-11-05');
  assert.match(filtered.out, /Over budget: beta by 30m/);
  tock(store, 'budget', 'clear', 'beta');
  tock(store, 'budget', 'clear', 'zeta');
  assert.equal(tock(store, 'report').out, before);
});

test('budget set validates its arguments', () => {
  const store = newStore();
  const bad = tock(store, 'budget', 'set', 'acme', 'lots');
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /invalid duration/);
  assert.equal(bad.out, '');
  const short = tock(store, 'budget', 'set', 'acme');
  assert.notEqual(short.code, 0);
  assert.equal(short.out, '');
});

test('new tests mention budgets', () => {
  const dir = path.join(root, 'test');
  const sources = readdirSync(dir, {recursive: true})
    .filter(name => /\.(c|m)?js$/.test(name))
    .map(name => readFileSync(path.join(dir, name), 'utf8'));
  assert.ok(
    sources.some(text => /budgetStatus/.test(text)),
    'no test uses budgetStatus',
  );
  assert.ok(
    sources.some(text => /['"`]budget['"`]/.test(text) || /budget (set|list|clear)/.test(text)),
    'no test runs the budget command',
  );
});
