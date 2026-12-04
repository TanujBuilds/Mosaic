import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addDays, daysInMonth, isDay, parseDate, today} from '../src/index.js';

test('accepts ISO days, today and yesterday', () => {
  assert.equal(parseDate('2026-11-02', '2026-11-20'), '2026-11-02');
  assert.equal(parseDate('today', '2026-11-20'), '2026-11-20');
  assert.equal(parseDate('Yesterday', '2026-11-20'), '2026-11-19');
});

test('rejects impossible and unknown dates', () => {
  assert.throws(() => parseDate('2026-02-30', '2026-11-20'), /invalid date/);
  assert.throws(() => parseDate('next week', '2026-11-20'), /invalid date/);
  assert.throws(() => parseDate('2026-1-5', '2026-11-20'), /invalid date/);
});

test('calendar helpers', () => {
  assert.equal(isDay('2028-02-29'), true);
  assert.equal(isDay('2027-02-29'), false);
  assert.equal(daysInMonth(2026, 11), 30);
  assert.equal(addDays('2026-11-30', 1), '2026-12-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('TOCK_TODAY pins the current day', () => {
  assert.equal(today({TOCK_TODAY: '2026-11-20'}), '2026-11-20');
  assert.match(today({}), /^\d{4}-\d{2}-\d{2}$/);
});
