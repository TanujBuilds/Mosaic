import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeVerdict} from '../src/harness/review/contracts.mjs';

const file = 'src/invoice.mjs';
const scope = {readPaths: ['src/'], writePaths: [file]};
function finding(path, extra = {}, permissions = scope) {
  const verdict = {decision: 'revise', feedback: 'Check the total.', findings: [{path, message: 'Wrong total', ...extra}]};
  return normalizeVerdict(verdict, permissions).findings[0];
}

test('a citation leaves a filename before its line and column', () => {
  const path = 'src/:2024';
  const permissions = {readPaths: ['src/']};
  assert.deepEqual(finding(path, {line: 2}, permissions), {path, line: 2, message: 'Wrong total'});
  assert.deepEqual(finding(path + ':2', {}, permissions), {path, line: 2, message: 'Wrong total'});
  assert.deepEqual(finding(path + ':2:3', {}, permissions), {path, line: 2, message: 'Column 3: Wrong total'});
  assert.throws(() => finding(path + ':2', {}, {readPaths: ['other/']}), /scope/);
});

test('preserves saved literal findings with Unicode line separators in the parent path', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const path = 'src/team' + separator + 'docs/file.mjs:2';
    assert.deepEqual(finding(path), {path, message: 'Wrong total'});
  }
});

test('preserves previously valid numeric suffix decisions and exact literal approvals', () => {
  const path = file + ':12';
  const permissions = {readPaths: [file, path]};
  assert.deepEqual(finding(path, {line: 7}, permissions), {path, line: 7, message: 'Wrong total'});
  assert.deepEqual(finding(path + ':7', {}, permissions), {path: file, line: 12, message: 'Column 7: Wrong total'});
});

test('accepts inline locations from reviewers and preserves structured findings', () => {
  const expected = {path: file, line: 12, message: 'Wrong total'};
  assert.deepEqual(finding(file + ':12'), expected);
  assert.deepEqual(finding(file, {line: 12}), expected);
  assert.deepEqual(finding(file + ':12:3', {line: 12}), {...expected, message: 'Column 3: Wrong total'});
  assert.deepEqual(finding(file), {path: file, message: 'Wrong total'});
});

test('enforces the approved path and validates locations after parsing', () => {
  assert.throws(() => finding('other/invoice.mjs:12'), /scope/);
  assert.throws(() => finding('src/../invoice.mjs:12'), /path/i);
  assert.throws(() => finding(file + ':12', {line: 2}), /line/i);
  assert.throws(() => finding(file + ':9007199254740992'), /line/i);
  assert.throws(() => finding(file + ':12:9007199254740992'), /column/i);
  assert.throws(() => finding(file + ':12:3', {message: '界'.repeat(1332)}), /message/i);
});

test('an explicitly approved literal filename takes precedence over citation syntax', () => {
  const literal = file + ':12';
  assert.deepEqual(finding(literal, {}, {readPaths: [literal]}), {path: literal, message: 'Wrong total'});
});

test('retains colon filenames under directory scopes with overlapping path prefixes', () => {
  const permissions = {readPaths: ['src/', 'src/invoice']};
  for (const path of ['src/invoice:old.mjs', 'src/:invoice.mjs']) {
    assert.deepEqual(finding(path, {line: 2}, permissions), {path, line: 2, message: 'Wrong total'});
    assert.deepEqual(finding(path + ':2:3', {}, permissions), {path, line: 2, message: 'Column 3: Wrong total'});
  }
});

test('includes the column prefix in the stored character limit', () => {
  const prefix = 'Column 3: ';
  const message = 'x'.repeat(2000 - prefix.length);
  assert.equal(finding(file + ':2:3', {message}).message, prefix + message);
  assert.throws(() => finding(file + ':2:3', {message: message + 'x'}), /message/i);
});
