import test from 'node:test';
import assert from 'node:assert/strict';
import {bindHostCheckCommands} from '../src/harness/draft-checks.mjs';

const onDisk = files => file => files.includes(file);

test('a check command outside the sandbox PATH is bound to its path on this Mac', () => {
  const checks = [{id: 'unit', argv: ['npm', 'test']}];
  const result = bindHostCheckCommands(checks, {
    searchPath: '/usr/bin:/bin',
    isExecutable: onDisk(['/usr/local/bin/npm']),
  });
  assert.deepEqual(result, {checks: [{id: 'unit', argv: ['/usr/local/bin/npm', 'test']}], missing: []});
  assert.deepEqual(checks[0].argv, ['npm', 'test']);
});

test('the service PATH is searched before the common install locations', () => {
  const result = bindHostCheckCommands([{argv: ['pnpm', 'test']}], {
    searchPath: '/Users/me/.volta/bin:relative/bin',
    isExecutable: onDisk(['/Users/me/.volta/bin/pnpm', '/usr/local/bin/pnpm', 'relative/bin/pnpm']),
  });
  assert.deepEqual(result.checks[0].argv, ['/Users/me/.volta/bin/pnpm', 'test']);
});

test('node, paths and commands the sandbox already finds stay as written', () => {
  const checks = [
    {argv: ['node', '--test']},
    {argv: ['./scripts/check.sh']},
    {argv: ['/usr/local/bin/npm', 'test']},
    {argv: ['git', 'diff', '--check']},
    {argv: ['pnpm', 'test']},
  ];
  const result = bindHostCheckCommands(checks, {
    searchPath: '/usr/local/bin',
    isExecutable: onDisk([
      '/usr/bin/git',
      '/opt/homebrew/bin/pnpm',
      '/usr/local/bin/pnpm',
      '/usr/local/bin/node',
    ]),
  });
  assert.deepEqual(result, {checks, missing: []});
});

test('a command Mosaic cannot find is reported once', () => {
  const result = bindHostCheckCommands([{argv: ['yarn', 'test']}, {argv: ['yarn', 'lint']}], {
    searchPath: '/usr/bin',
    isExecutable: () => false,
  });
  assert.deepEqual(result.missing, ['yarn']);
});
