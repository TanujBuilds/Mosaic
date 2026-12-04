import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseEntryLine} from '../src/index.js';

test('parses a full entry line', () => {
  assert.deepEqual(parseEntryLine('2026-11-02 1h30m Acme Corp: wrote the spec #billable', '2026-11-20'), {
    date: '2026-11-02',
    minutes: 90,
    project: 'acme-corp',
    note: 'wrote the spec',
    tags: ['billable'],
  });
});

test('defaults to today and understands yesterday', () => {
  assert.equal(parseEntryLine('45m internal: planning', '2026-11-20').date, '2026-11-20');
  assert.equal(parseEntryLine('yesterday 30m internal: planning', '2026-11-15').date, '2026-11-14');
});

test('keeps an empty note', () => {
  const entry = parseEntryLine('2h acme:', '2026-11-20');
  assert.equal(entry.note, '');
  assert.deepEqual(entry.tags, []);
});

test('rejects lines without a project or a valid duration', () => {
  assert.throws(() => parseEntryLine('2h acme wrote things', '2026-11-20'), /expected/);
  assert.throws(() => parseEntryLine('soon acme: x', '2026-11-20'), /invalid duration/);
  assert.throws(() => parseEntryLine('2h', '2026-11-20'), /expected/);
});
