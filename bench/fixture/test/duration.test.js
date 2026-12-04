import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseDuration} from '../src/index.js';

test('parses minutes, hours and combinations', () => {
  assert.equal(parseDuration('45'), 45);
  assert.equal(parseDuration('90m'), 90);
  assert.equal(parseDuration('2h'), 120);
  assert.equal(parseDuration('1h30m'), 90);
  assert.equal(parseDuration('1H15M'), 75);
});

test('parses fractional hours', () => {
  assert.equal(parseDuration('1.5h'), 90);
  assert.equal(parseDuration('0.25h'), 15);
});

test('rejects text, zero and more than a day', () => {
  assert.throws(() => parseDuration('abc'), /invalid duration/);
  assert.throws(() => parseDuration(''), /invalid duration/);
  assert.throws(() => parseDuration('0m'), /invalid duration/);
  assert.throws(() => parseDuration('25h'), /over 24h/);
});
