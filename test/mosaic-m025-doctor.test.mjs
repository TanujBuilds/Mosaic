import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {locations, privateDirectories, saveJson} from '../src/beta/files.mjs';
import {doctor} from '../src/beta/setup.mjs';
import {normalizeSettings} from '../src/beta/settings.mjs';

const fingerprint = 'a'.repeat(64);
function settings(baseUrl, {discovery = 'manual', worker = true} = {}) {
  const p = {
    schema: 1,
    id: 'worker',
    revision: 'r1',
    displayName: 'Fixture worker',
    transport: 'openai-chat',
    baseUrl,
    model: 'fixture-model',
    roles: worker ? ['worker'] : ['reviewer'],
    capabilities: {
      workerProtocol: worker ? 'mosaic-structured-v1' : null,
      transports: ['json'],
      modelDiscovery: discovery,
      taskKinds: worker ? ['coding'] : [],
    },
    maxContextTokens: null,
    maxOutputTokens: 4096,
    concurrency: 1,
    capacityGroup: 'shared',
    credentialRef: null,
    streaming: false,
  };
  return normalizeSettings({
    schema: 2,
    host: {id: 'cursor', options: {}},
    providers: [p],
    defaults: {
      workerId: worker ? 'worker' : null,
      plannerWorkerId: worker ? 'worker' : null,
      review: worker
        ? {source: 'host', hostId: 'cursor'}
        : {source: 'api', reviewer: {id: 'worker', revision: 'r1'}},
    },
    execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: fingerprint},
    nativeCheckRuntime: {
      schema: 1,
      artifactManifestPath: '/fixture/runtime/check-artifact/artifact-manifest.json',
      artifactManifestSha256: fingerprint,
    },
    serviceMaxConcurrentTasks: 1,
    capacityGroups: [{id: 'shared', limit: 1}],
  });
}
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic doctor02 '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  await mkdir(path.dirname(paths.launcher), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return paths;
}
async function endpoint(
  t,
  {status = 200, body = {data: [{id: 'fixture-model'}]}, onRequest = async () => {}} = {},
) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    calls.push([req.method, req.url]);
    await onRequest();
    res.writeHead(status, {'content-type': 'application/json'});
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise(resolve => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  return {url: `http://127.0.0.1:${server.address().port}/v1`, calls};
}
const output = () => {
  let text = '';
  return {
    write: x => {
      text += x;
    },
    text: () => text,
  };
};

test('plain schema2 doctor stays offline for configured providers', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await saveJson(paths.config, settings(server.url));
  const out = output();
  await doctor(paths, out);
  assert.deepEqual(server.calls, []);
  assert.match(out.text(), /Provider worker.*configured.*untested/i);
});

test('explicit provider doctor sends GET only and does not mutate private settings', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await saveJson(paths.config, settings(server.url));
  await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-private-doctor'}});
  const before = await Promise.all([paths.config, paths.credentials].map(f => readFile(f))),
    out = output();
  await doctor(paths, out, {providers: true});
  assert.deepEqual(server.calls, [['GET', '/v1/models']]);
  assert.deepEqual(await Promise.all([paths.config, paths.credentials].map(f => readFile(f))), before);
  assert.match(out.text(), /OK.*Provider worker/i);
  assert.match(out.text(), /endpoint.*responded/i);
  assert.match(out.text(), /inference.*not checked|inference.*untested/i);
  assert.match(out.text(), /coding.*untested/i);
});

for (const [status, discovery, ok] of [
  [404, 'manual', true],
  [405, 'manual', true],
  [401, 'manual', false],
  [503, 'manual', false],
  [404, 'advertised', false],
])
  test(`provider doctor reports HTTP ${status} ${discovery} as ${ok ? 'nonfatal manual metadata' : 'failed diagnostic'}`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t, {status, body: {error: {message: 'PRIVATE ERROR'}}});
    await saveJson(paths.config, settings(server.url, {discovery}));
    const out = output();
    await doctor(paths, out, {providers: true});
    assert.deepEqual(server.calls, [['GET', '/v1/models']]);
    assert.match(out.text(), new RegExp(`${ok ? 'OK' : 'CHECK'}.*Provider worker`));
    assert.doesNotMatch(out.text(), /PRIVATE ERROR/);
  });

test('provider doctor leaves reviewer APIs untested without requests', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await saveJson(paths.config, settings(server.url, {worker: false}));
  const out = output();
  await doctor(paths, out, {providers: true});
  assert.deepEqual(server.calls, []);
  assert.match(out.text(), /review.*untested|configured.*untested/i);
});

for (const change of ['settings', 'credentials'])
  test(`doctor rejects ${change} rotation during discovery without publishing stale report`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t, {
        onRequest: () =>
          saveJson(
            change === 'settings' ? paths.config : paths.credentials,
            change === 'settings'
              ? settings('http://127.0.0.1:1/v1')
              : {schema: 1, entries: {rotated: 'fixture-model'}},
          ),
      });
    await saveJson(paths.config, settings(server.url));
    const out = output();
    await assert.rejects(doctor(paths, out, {providers: true}), /Settings or credentials changed/);
    assert.deepEqual(server.calls, [['GET', '/v1/models']]);
    assert.doesNotMatch(out.text(), /fixture-model|endpoint.*responded|Provider worker/i);
  });

test('provider doctor does not contact endpoints while maintenance is pending', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await saveJson(paths.config, settings(server.url));
  await saveJson(path.join(paths.configDir, 'install-transaction.json'), {pending: true});
  await assert.rejects(doctor(paths, output(), {providers: true}), /pending/);
  assert.deepEqual(server.calls, []);
});

async function cli(home, args) {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      [new URL('../src/beta/cli.mjs', import.meta.url).pathname, '--home', home, ...args],
      {stdio: ['ignore', 'pipe', 'pipe'], env: {...process.env, HOME: home}},
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', c => (stdout += c));
    child.stderr.on('data', c => (stderr += c));
    child.on('close', status => resolve({status, stdout, stderr}));
  });
}
test('doctor CLI accepts only its additive provider flag and rejects unrelated combinations', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await saveJson(paths.config, settings(server.url));
  const run = await cli(paths.home, ['doctor', '--providers']);
  assert.equal(server.calls.length, 1, run.stderr);
  assert.match(run.stdout, /Provider worker/);
  for (const args of [
    ['doctor', '--providers', '--providers'],
    ['doctor', '--providers', '--once'],
    ['setup', '--providers'],
    ['status', '--providers'],
    ['doctor', '--providers', '--source', 'beta'],
  ]) {
    const n = server.calls.length,
      rejected = await cli(paths.home, args);
    assert.equal(rejected.status, 1, args.join(' '));
    assert.equal(server.calls.length, n);
  }
});

test('nonboolean provider option does not authorize worker requests', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await saveJson(paths.config, settings(server.url));
  await doctor(paths, output(), {providers: 'false'});
  assert.deepEqual(server.calls, []);
});
