import assert from 'node:assert/strict';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {bindNativeCheckCommands} from '../src/harness/draft-checks.mjs';
import {connectionStatus, hostMismatch, runningPackageVersion} from '../src/beta/hosts/connection-status.mjs';

test('project checks bind only the bundled Node before approval and retain literal arguments', () => {
  const original = [{id: 'test', argv: ['node', '--test', 'file with spaces.mjs'], timeoutMs: 2500}];
  const bound = bindNativeCheckCommands(original, '/bundled/node');
  assert.deepEqual(bound[0], {...original[0], argv: ['/bundled/node', '--test', 'file with spaces.mjs']});
  assert.deepEqual(bindNativeCheckCommands(bound, '/bundled/node'), bound);
  assert.equal(original[0].argv[0], 'node');
  assert.equal(bindNativeCheckCommands([{argv: ['/other/node', 'file.mjs']}], '/bundled/node'), null);
});

test('running version identifies the actual CLI inside this installation', () => {
  const v = '/home/Mosaic/versions';
  assert.equal(
    runningPackageVersion(pathToFileURL(v + '/0.1.0-beta.242/runtime/src/beta/cli.mjs'), v),
    '0.1.0-beta.242',
  );
  assert.equal(
    runningPackageVersion(pathToFileURL('/elsewhere/0.1.0-beta.242/runtime/src/beta/cli.mjs'), v),
    null,
  );
  assert.equal(runningPackageVersion(pathToFileURL(v + '/current/runtime/src/beta/cli.mjs'), v), null);
});

test('bridge distinguishes current, stale, offline, recovered and unverifiable connections', () => {
  const active = {runningVersion: '0.1.0-beta.242', installedVersion: '0.1.0-beta.242', reachable: true};
  assert.equal(connectionStatus(active).status, 'connected');
  assert.equal(connectionStatus({...active, runningVersion: '0.1.0-beta.241'}).status, 'refresh_required');
  assert.equal(connectionStatus({...active, toolsLoaded: false}).status, 'refresh_required');
  assert.equal(connectionStatus({...active, reachable: false}).status, 'coordinator_unavailable');
  assert.equal(connectionStatus({...active, installedVersion: null}).status, 'installation_unverified');
});

test('connection status names a coding app that differs from the saved one', () => {
  assert.deepEqual(hostMismatch('codex', 'claude-code'), {savedHostId: 'codex', chatHostId: 'claude-code'});
  assert.deepEqual(hostMismatch('claude-code', 'codex-mcp-client'), {
    savedHostId: 'claude-code',
    chatHostId: 'codex',
  });
  assert.equal(hostMismatch('codex', 'codex-mcp-client'), null);
  assert.equal(hostMismatch('claude-code', 'Claude-Code'), null);
  assert.equal(hostMismatch('cursor', 'some-unknown-client'), null);
  assert.equal(hostMismatch('codex', undefined), null);
  assert.equal(hostMismatch(null, 'claude-code'), null);
  const active = {runningVersion: '0.1.0-beta.242', installedVersion: '0.1.0-beta.242', reachable: true};
  const status = connectionStatus({...active, mismatch: hostMismatch('codex', 'claude-code')});
  assert.equal(status.status, 'connected');
  assert.equal(status.chatHostId, 'claude-code');
  assert.match(status.next, /looks like Claude Code, but Mosaic's saved coding app is Codex/);
  assert.match(status.next, /run mosaic setup in Terminal and pick Claude Code/);
  assert.equal(
    connectionStatus({...active, reachable: false, mismatch: hostMismatch('codex', 'claude-code')}).status,
    'coordinator_unavailable',
  );
});
