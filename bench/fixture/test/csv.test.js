import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseCsv, toCsv} from '../src/index.js';

test('parses plain rows', () => {
  assert.deepEqual(parseCsv('a,b,c\n1,2,3\n'), [
    ['a', 'b', 'c'],
    ['1', '2', '3'],
  ]);
  assert.deepEqual(parseCsv('a,b\r\n1,2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('parses quoted fields with commas and empty fields', () => {
  assert.deepEqual(parseCsv('"x,y",z,\n'), [['x,y', 'z', '']]);
});

test('quotes fields that contain commas', () => {
  assert.equal(toCsv([['a', 'b,c', 3]]), 'a,"b,c",3\n');
});

test('rejects an unterminated quote', () => {
  assert.throws(() => parseCsv('a,"b\n'), /unterminated quote/);
});
