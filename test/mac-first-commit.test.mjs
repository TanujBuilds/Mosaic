import assert from 'node:assert/strict';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {bindNativeCheckCommands} from '../src/harness/draft-checks.mjs';
import {connectionStatus, runningPackageVersion} from '../src/beta/hosts/connection-status.mjs';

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
