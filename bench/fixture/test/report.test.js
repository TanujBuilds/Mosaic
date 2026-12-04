import assert from 'node:assert/strict';
import {test} from 'node:test';
import {filterEntries, isoWeek, summarize, totalMinutes, weeklyReport} from '../src/index.js';

const entries = [
  {id: 'e1', date: '2026-11-02', minutes: 90, project: 'acme', note: '', tags: ['billable']},
  {id: 'e2', date: '2026-11-03', minutes: 30, project: 'internal', note: '', tags: []},
  {id: 'e3', date: '2026-11-03', minutes: 60, project: 'acme', note: '', tags: ['billable', 'call']},
  {id: 'e4', date: '2026-11-09', minutes: 15, project: 'beta', note: '', tags: ['call']},
];

test('summarizes by project, tag and day', () => {
  assert.deepEqual(summarize(entries), [
    {key: 'acme', minutes: 150, count: 2},
    {key: 'beta', minutes: 15, count: 1},
    {key: 'internal', minutes: 30, count: 1},
  ]);
  assert.deepEqual(summarize(entries, {by: 'tag'}), [
    {key: '(untagged)', minutes: 30, count: 1},
    {key: 'billable', minutes: 150, count: 2},
    {key: 'call', minutes: 75, count: 2},
  ]);
  assert.deepEqual(
    summarize(entries, {by: 'day'}).map(group => group.key),
    ['2026-11-02', '2026-11-03', '2026-11-09'],
  );
  assert.equal(totalMinutes(entries), 195);
});

test('groups by week', () => {
  assert.equal(isoWeek('2026-11-02'), '2026-W45');
  assert.equal(isoWeek('2026-11-08'), '2026-W45');
  assert.deepEqual(weeklyReport(entries), [
    {week: '2026-W45', minutes: 180, count: 3},
    {week: '2026-W46', minutes: 15, count: 1},
  ]);
});

test('filters by date range, project and tag', () => {
  assert.deepEqual(
    filterEntries(entries, {from: '2026-11-03', to: '2026-11-08'}).map(entry => entry.id),
    ['e2', 'e3'],
  );
  assert.deepEqual(
    filterEntries(entries, {project: 'acme'}).map(entry => entry.id),
    ['e1', 'e3'],
  );
  assert.deepEqual(
    filterEntries(entries, {tag: 'call'}).map(entry => entry.id),
    ['e3', 'e4'],
  );
});
