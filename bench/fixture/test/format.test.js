import assert from 'node:assert/strict';
import {test} from 'node:test';
import {formatHours, formatMinutes, formatMoney, renderTable} from '../src/index.js';

test('formats durations', () => {
  assert.equal(formatMinutes(90), '1h 30m');
  assert.equal(formatMinutes(120), '2h');
  assert.equal(formatMinutes(45), '45m');
  assert.equal(formatMinutes(61), '1h 1m');
  assert.equal(formatHours(90), '1.50');
});

test('formats money', () => {
  assert.equal(formatMoney(1234.5), '$1,234.50');
  assert.equal(formatMoney(0), '$0.00');
  assert.equal(formatMoney(85.5), '$85.50');
});

test('renders aligned tables', () => {
  const table = renderTable(
    ['Name', 'Hours'],
    [
      ['acme', '1.50'],
      ['internal', '12.00'],
    ],
    {align: [, 'right']},
  );
  assert.equal(
    table,
    ['Name      Hours', '--------  -----', 'acme       1.50', 'internal  12.00'].join('\n'),
  );
});
