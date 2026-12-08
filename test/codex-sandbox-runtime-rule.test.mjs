import assert from 'node:assert/strict';
import test from 'node:test';
import {runtimeReadRule} from '../src/project/check-backends/codex-sandbox.mjs';

const policy = (...rules) => ({filesystem: {default: 'deny', minimal: 'read', rules}});
const runtime = '/Applications/Example Runtime/bin/node';

test('the Codex sandbox grants read on exactly its own Node executable', () => {
  assert.deepEqual(runtimeReadRule(policy({path: '/usr', access: 'read'}), '/work/repo', runtime), {
    path: runtime,
    access: 'read',
  });
  assert.deepEqual(runtimeReadRule(policy(), '/work/repo').path, process.execPath);
});

test('the runtime read rule never widens the workspace or overrides an approved rule', () => {
  // Inside the approved workspace the approved read and deny rules decide.
  assert.equal(runtimeReadRule(policy(), '/work/repo', '/work/repo/.data/node'), null);
  assert.equal(runtimeReadRule(policy(), '/work/repo', '/work/repo'), null);
  // An existing rule for the same path is kept as approved, including a deny.
  assert.equal(runtimeReadRule(policy({path: runtime, access: 'deny'}), '/work/repo', runtime), null);
  // A sibling directory whose name only starts like the workspace is still outside it.
  assert.deepEqual(runtimeReadRule(policy(), '/work/repo', '/work/repo-node/bin/node'), {
    path: '/work/repo-node/bin/node',
    access: 'read',
  });
  for (const bad of ['node', '', 'relative/bin/node', '/bin/no\nde', '/bin/no\0de'])
    assert.equal(runtimeReadRule(policy(), '/work/repo', bad), null);
});
