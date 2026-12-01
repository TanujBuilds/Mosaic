import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {locations, privateDirectories, saveJson, withLock} from '../src/beta/files.mjs';
import {setupPortable} from '../src/beta/portable-setup.mjs';
import {setup} from '../src/beta/setup.mjs';
import {PassThrough, Writable} from 'node:stream';
import {normalizeSettings, readSettings} from '../src/beta/settings.mjs';

const fingerprint = 'a'.repeat(64),
  message = 'Mosaic setup connectivity probe. Reply with setup ok.';
const runtime = {
  execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: fingerprint},
  nativeCheckRuntime: {
    schema: 1,
    artifactManifestPath: '/fixture/runtime/check-artifact/artifact-manifest.json',
    artifactManifestSha256: fingerprint,
  },
};
function profile(baseUrl, {discovery = 'manual', roles = ['worker'], key = null} = {}) {
  return {
    schema: 1,
    id: 'worker',
    revision: 'r1',
    displayName: 'Fixture worker',
    transport: 'openai-chat',
    baseUrl,
    model: 'fixture-model',
    roles,
    capabilities: {
      workerProtocol: roles.includes('worker') ? 'mosaic-structured-v1' : null,
      transports: ['json'],
      modelDiscovery: discovery,
      taskKinds: roles.includes('worker') ? ['coding'] : [],
    },
    maxContextTokens: null,
    maxOutputTokens: 4096,
    concurrency: 1,
    capacityGroup: 'shared',
    credentialRef: key,
    streaming: false,
  };
}
function settings(providers = []) {
  const worker = providers.find(p => p.roles.includes('worker'));
  return normalizeSettings({
    schema: 2,
    host: {id: 'cursor', options: {}},
    providers,
    defaults: {
      workerId: worker?.id ?? null,
      plannerWorkerId: worker?.id ?? null,
      review:
        worker || !providers.length
          ? {source: 'host', hostId: 'cursor'}
          : {source: 'api', reviewer: {id: providers[0].id, revision: 'r1'}},
    },
    ...runtime,
    serviceMaxConcurrentTasks: 1,
    capacityGroups: providers.length ? [{id: 'shared', limit: 1}] : [],
  });
}
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic setup02 '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  await mkdir(path.dirname(paths.launcher), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return paths;
}
async function endpoint(t, handler = () => ({status: 200})) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({method: req.method, path: req.url, body, authorization: req.headers.authorization});
    const answer = await handler(req, calls);
    res.writeHead(answer.status ?? 200, {'content-type': 'application/json'});
    res.end(
      answer.raw ??
        JSON.stringify(
          answer.body ??
            (req.method === 'GET'
              ? {data: [{id: 'fixture-model'}]}
              : {
                  model: 'fixture-model',
                  choices: [{message: {content: 'PRIVATE COMPLETION MUST NOT PRINT'}, finish_reason: 'stop'}],
                }),
        ),
    );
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
function io({discovery = 'n', inference = 'n', apply = 'y', onAsk = async () => {}} = {}) {
  let text = '';
  const prompts = [];
  return {
    ask: async prompt => {
      prompts.push(prompt);
      text += prompt;
      await onAsk(prompt);
      if (/optional model discovery/i.test(prompt)) return discovery;
      if (/optional inference/i.test(prompt)) return inference;
      if (/Apply this exact|Save this local/.test(prompt)) return apply;
      throw Error('Unexpected prompt: ' + prompt);
    },
    output: {
      write: value => {
        text += value;
      },
    },
    text: () => text,
    prompts,
  };
}
const run = (paths, s, streams, options = {}) =>
  setupPortable(paths, {...streams, settings: s, verifyExecution: () => {}, ...options});
async function noIntent(paths) {
  await assert.rejects(readFile(paths.setupIntent), {code: 'ENOENT'});
  await assert.rejects(readFile(path.join(paths.configDir, 'setup-credentials.json')), {code: 'ENOENT'});
}

for (const choice of [
  {discovery: 'n', inference: 'n'},
  {discovery: '', inference: ''},
])
  test(`independent default-no choices issue zero provider requests (${JSON.stringify(choice)})`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t),
      s = settings([profile(server.url)]),
      streams = io(choice);
    assert.equal(await run(paths, s, streams), true);
    assert.deepEqual(server.calls, []);
    assert.equal(streams.prompts.filter(p => /optional model discovery/i.test(p)).length, 1);
    assert.equal(streams.prompts.filter(p => /optional inference/i.test(p)).length, 1);
    assert.ok(streams.prompts.filter(p => /optional/.test(p)).every(p => p.includes('[y/N]')));
    assert.match(streams.text(), /inference.*untested|inference.*not checked/i);
  });

test('metadata-only consent sends GET and reports listed identity without inference or qualification', async t => {
  const paths = await fixture(t),
    server = await endpoint(t),
    s = settings([profile(server.url)]),
    streams = io({discovery: 'y'});
  assert.equal(await run(paths, s, streams), true);
  assert.deepEqual(
    server.calls.map(c => [c.method, c.path]),
    [['GET', '/v1/models']],
  );
  assert.match(streams.text(), /endpoint.*responded/i);
  assert.match(streams.text(), /listed/i);
  assert.match(streams.text(), /coding.*untested/i);
  assert.match(streams.text(), /host.*unverified|actual host.*unprobed/i);
  assert.ok(
    streams.text().indexOf('GET ' + server.url + '/models') < streams.text().indexOf(streams.prompts[0]),
  );
});

for (const status of [404, 405])
  test(`unsupported ${status} discovery preserves explicit manual model and allows independent POST`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t, req =>
        req.method === 'GET' ? {status, body: {error: {message: 'PRIVATE ERROR'}}} : {},
      ),
      s = settings([profile(server.url)]),
      streams = io({discovery: 'y', inference: 'y'});
    assert.equal(await run(paths, s, streams), true);
    assert.deepEqual(
      server.calls.map(c => c.method),
      ['GET', 'POST'],
    );
    assert.equal((await readSettings(paths)).providers[0].capabilities.modelDiscovery, 'manual');
    assert.match(streams.text(), /unsupported/i);
    assert.doesNotMatch(streams.text(), /PRIVATE ERROR|PRIVATE COMPLETION/);
  });

test('unlisted manual model remains explicit and inference-only consent sends one bounded fixed-message POST', async t => {
  const paths = await fixture(t),
    server = await endpoint(t, req =>
      req.method === 'GET' ? {body: {data: [{id: 'different-model'}]}} : {},
    ),
    s = settings([profile(server.url)]),
    streams = io({discovery: 'y', inference: 'y'});
  assert.equal(await run(paths, s, streams), true);
  assert.deepEqual(
    server.calls.map(c => c.method),
    ['GET', 'POST'],
  );
  const payload = JSON.parse(server.calls[1].body);
  assert.deepEqual(payload.messages, [{role: 'user', content: message}]);
  assert.equal(payload.max_tokens, 16);
  assert.ok(!server.calls[1].body.includes(paths.home));
  assert.equal((await readSettings(paths)).providers[0].model, 'fixture-model');
  const before = streams.text().slice(0, streams.text().indexOf(streams.prompts[1]));
  for (const pattern of [message, '16', '10', 'authentication', 'cost', server.url + '/chat/completions'])
    assert.ok(before.includes(pattern), pattern);
  assert.doesNotMatch(streams.text(), /PRIVATE COMPLETION/);
});

test('advertised inference-only consent discloses and performs a fresh membership GET before POST', async t => {
  const paths = await fixture(t),
    server = await endpoint(t),
    s = settings([profile(server.url, {discovery: 'advertised'})]),
    streams = io({inference: 'y'});
  assert.equal(await run(paths, s, streams), true);
  assert.deepEqual(
    server.calls.map(c => c.method),
    ['GET', 'POST'],
  );
  const disclosure = streams.text().slice(0, streams.text().indexOf(streams.prompts[1]));
  assert.match(disclosure, /fresh.*GET|GET.*fresh/i);
  assert.ok(disclosure.includes(server.url + '/models'));
  assert.match(disclosure, /total.*10|10.*total/i);
});

test('advertised inference repeats membership even after discovery and aborts if membership disappears', async t => {
  const paths = await fixture(t),
    server = await endpoint(t, (_req, calls) => ({
      body: {data: calls.length === 1 ? [{id: 'fixture-model'}] : []},
    })),
    s = settings([profile(server.url, {discovery: 'advertised'})]),
    streams = io({discovery: 'y', inference: 'y'});
  await assert.rejects(run(paths, s, streams), /probe failed|inference.*failed/i);
  assert.deepEqual(
    server.calls.map(c => c.method),
    ['GET', 'GET'],
  );
  await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
  await noIntent(paths);
  assert.match(streams.text(), /listed/i);
});

for (const providers of [[], ['reviewer']])
  test(`no worker performs zero requests even with both scripted consents (${providers})`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t),
      s = settings(providers.length ? [profile(server.url, {roles: providers})] : []),
      streams = io({discovery: 'y', inference: 'y'});
    assert.equal(await run(paths, s, streams), true);
    assert.deepEqual(server.calls, []);
    assert.match(streams.text(), /untested|not checked/i);
  });

for (const [status, code, expected] of [
  [400, 'model_not_found', /provider.reported.*model|model.*provider.reported/i],
  [400, 'context_length_exceeded', /context/i],
  [404, null, /base path.*model|model.*base path/i],
  [401, null, /authentication|access/i],
  [429, null, /rate|capacity/i],
  [500, null, /server/i],
])
  test(`inference HTTP ${status}/${code} fails before save and preserves last-good bytes`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t, () => ({status, body: {error: {code, message: 'PRIVATE ERROR BODY'}}})),
      old = settings(),
      s = settings([profile(server.url)]);
    await saveJson(paths.config, old);
    await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-retained-secret'}});
    const before = await Promise.all([paths.config, paths.credentials].map(f => readFile(f))),
      streams = io({inference: 'y'});
    await assert.rejects(run(paths, s, streams), /probe failed|inference.*failed/i);
    assert.deepEqual(await Promise.all([paths.config, paths.credentials].map(f => readFile(f))), before);
    await noIntent(paths);
    assert.match(streams.text(), expected);
    assert.doesNotMatch(streams.text(), /PRIVATE ERROR BODY/);
  });

for (const boundary of [
  'discovery consent',
  'inference consent',
  'discovery response',
  'inference response',
  'advertised preflight',
])
  for (const change of ['credentials', 'settings'])
    test(`${change} changed at ${boundary} fences later requests and result publication`, async t => {
      const paths = await fixture(t);
      let textAtRotation = '',
        streams,
        rotated = false;
      const rotate = async () => {
        if (rotated) return;
        rotated = true;
        textAtRotation = streams.text();
        await saveJson(
          change === 'credentials' ? paths.credentials : paths.config,
          change === 'credentials' ? {schema: 1, entries: {rotated: 'fixture-model'}} : settings(),
        );
      };
      const server = await endpoint(t, async req => {
        if (
          (boundary === 'discovery response' && req.method === 'GET') ||
          (boundary === 'inference response' && req.method === 'POST') ||
          (boundary === 'advertised preflight' && req.method === 'GET')
        )
          await rotate();
        return {};
      });
      const s = settings([
        profile(server.url, {discovery: boundary === 'advertised preflight' ? 'advertised' : 'manual'}),
      ]);
      streams = io({
        discovery: boundary === 'discovery response' ? 'y' : 'n',
        inference: 'y',
        onAsk: async prompt => {
          if (
            (boundary === 'discovery consent' && /optional model discovery/i.test(prompt)) ||
            (boundary === 'inference consent' && /optional inference/i.test(prompt))
          )
            await rotate();
        },
      });
      await assert.rejects(run(paths, s, streams), /Settings or credentials changed while preview was open/);
      assert.equal(rotated, true);
      assert.deepEqual(
        server.calls.map(c => c.method),
        boundary === 'discovery response' || boundary === 'advertised preflight'
          ? ['GET']
          : boundary === 'inference response'
            ? ['POST']
            : [],
      );
      const after = streams.text().slice(textAtRotation.length);
      assert.doesNotMatch(after, /fixture-model|endpoint.*responded|response received|actually probed/i);
      await noIntent(paths);
    });

for (const intent of ['install-transaction.json', 'migration-intent.json'])
  test(`pending ${intent} prevents diagnostic network before preview`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t);
    await saveJson(path.join(paths.configDir, intent), {pending: true});
    const streams = io({discovery: 'y', inference: 'y'});
    await assert.rejects(run(paths, settings([profile(server.url)]), streams), /pending/);
    assert.deepEqual(server.calls, []);
    assert.doesNotMatch(streams.text(), /Mosaic setup summary|fixture-model/);
  });

test('credential-bearing escaped public identity is rejected before diagnostic consent or output', async t => {
  const paths = await fixture(t),
    server = await endpoint(t),
    secret = 'dummy-private/setup02';
  await saveJson(paths.credentials, {schema: 1, entries: {key: secret}});
  const s = settings([profile(server.url)]);
  s.providers[0].model = encodeURIComponent(secret);
  const streams = io({discovery: 'y', inference: 'y'});
  await assert.rejects(run(paths, s, streams), /credential|private/i);
  assert.deepEqual(server.calls, []);
  assert.equal(streams.text(), '');
});

for (const decision of ['discovery', 'inference'])
  test(`interrupted ${decision} consent preserves saved settings without a provider request`, async t => {
    const paths = await fixture(t),
      server = await endpoint(t),
      old = settings();
    await saveJson(paths.config, old);
    await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-cancelled-setup02'}});
    const before = await Promise.all([paths.config, paths.credentials].map(f => readFile(f)));
    const streams = io({
      onAsk: async prompt => {
        if (
          (decision === 'discovery' && /optional model discovery/i.test(prompt)) ||
          (decision === 'inference' && /optional inference/i.test(prompt))
        )
          throw Error('Setup interrupted');
      },
    });
    await assert.rejects(run(paths, settings([profile(server.url)]), streams), /interrupted/);
    assert.deepEqual(server.calls, []);
    assert.deepEqual(await Promise.all([paths.config, paths.credentials].map(f => readFile(f))), before);
    await noIntent(paths);
  });

test('another maintenance lock owner prevents diagnostic traffic', async t => {
  const paths = await fixture(t),
    server = await endpoint(t);
  await withLock(paths, async () => {
    await assert.rejects(
      run(paths, settings([profile(server.url)]), io({discovery: 'y', inference: 'y'})),
      /maintenance command is running/,
    );
  });
  assert.deepEqual(server.calls, []);
  await noIntent(paths);
});

// Exercise readline's actual Ctrl+C event with a terminal stream, while real
// HTTP is in flight and an apply answer has already been pasted into the queue.
for (const method of ['GET', 'POST'])
  test(`Ctrl+C during ${method} rejects a prequeued apply answer and preserves last-good files`, async t => {
    const paths = await fixture(t),
      input = new PassThrough();
    input.isTTY = true;
    input.setRawMode = () => {};
    let transcript = '',
      interrupted = false;
    const out = new Writable({
      write(chunk, _encoding, done) {
        transcript += chunk;
        done();
      },
    });
    out.isTTY = true;
    const server = await endpoint(t, async req => {
      if (req.method === method) {
        interrupted = true;
        input.write('\x03');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return {};
    });
    const original = settings(),
      proposed = settings([profile(server.url)]),
      hostFile = path.join(paths.home, '.cursor', 'mcp.json');
    await mkdir(path.dirname(hostFile), {recursive: true});
    await saveJson(hostFile, {mcpServers: {retained: {command: 'keep'}}});
    await saveJson(paths.config, original);
    await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-interrupted-setup02'}});
    const files = [paths.config, paths.credentials, hostFile],
      before = await Promise.all(files.map(file => readFile(file)));
    const running = setup(paths, {input, output: out, settings: proposed, verifyExecution: () => {}});
    input.write(method === 'GET' ? 'y\nn\ny\n' : 'n\ny\ny\n');
    await assert.rejects(running, /interrupted|cancelled/i);
    input.destroy();
    assert.equal(interrupted, true);
    assert.deepEqual(
      server.calls.map(call => call.method),
      [method],
    );
    assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
    await noIntent(paths);
    assert.doesNotMatch(transcript, /Setup saved|Local setup saved/);
  });
