import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {locations, privateDirectories, saveJson} from '../src/beta/files.mjs';
import {setupPortable} from '../src/beta/portable-setup.mjs';
import {readSettings} from '../src/beta/settings.mjs';

const fingerprint = 'a'.repeat(64),
  runtime = {
    execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: fingerprint},
    nativeCheckRuntime: {
      schema: 1,
      artifactManifestPath: '/fixture/runtime/check-artifact/artifact-manifest.json',
      artifactManifestSha256: fingerprint,
    },
  };
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic m027 '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  await mkdir(path.dirname(paths.launcher), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  return paths;
}
async function endpoint(t, {fail = false, metadata = 200} = {}) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({method: req.method, path: req.url, authorization: req.headers.authorization, body});
    res.writeHead(req.method === 'GET' ? metadata : fail ? 500 : 200, {'content-type': 'application/json'});
    res.end(
      JSON.stringify(
        req.method === 'GET'
          ? {data: [{id: 'fixture-model'}]}
          : fail
            ? {error: {message: 'PRIVATE ERROR'}}
            : {
                model: 'fixture-model',
                choices: [{message: {content: 'PRIVATE COMPLETION'}, finish_reason: 'stop'}],
              },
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
function io(
  servers,
  {
    keys = ['dummy-m027-key-one', 'dummy-m027-key-two', 'dummy-m027-key-three'],
    discover = [],
    probe = [],
    apply = 'y',
    onAsk = async () => {},
  } = {},
) {
  let text = '',
    current = 0;
  const prompts = [];
  return {
    text: () => text,
    prompts,
    output: {
      write: v => {
        text += v;
      },
    },
    ask: async (prompt, options) => {
      text += prompt;
      prompts.push({prompt, options});
      await onAsk(prompt);
      if (/Choose host/.test(prompt)) return '3';
      if (/Choose worker setup/.test(prompt)) return '6';
      if (/How many workers/.test(prompt)) return '3';
      const numbered = prompt.match(/^Worker (\d+)[ :]/);
      if (numbered) current = Number(numbered[1]) - 1;
      if (/location/.test(prompt)) return String(current + 1);
      if (/API base URL/.test(prompt)) return servers[current].url;
      if (/Model ID/.test(prompt)) return 'fixture-model';
      if (/require an API bearer key/.test(prompt)) return keys[current] === null ? 'n' : 'y';
      if (options?.secret) return keys[current];
      if (/specialties/.test(prompt)) return String(current + 2);
      if (
        /Default worker number|Planner worker number|shares physical capacity|Total concurrent|maximum concurrent/.test(
          prompt,
        )
      )
        return '';
      if (/Show technical/.test(prompt)) return 'n';
      if (/optional model discovery/i.test(prompt)) return discover.includes(current + 1) ? 'y' : 'n';
      if (/optional inference/i.test(prompt)) return probe.includes(current + 1) ? 'y' : 'n';
      if (/Apply this exact|Save this local/.test(prompt)) return apply;
      throw Error('Unexpected prompt: ' + prompt);
    },
  };
}
const run = (paths, streams, options = {}) =>
  setupPortable(paths, {...streams, ...runtime, verifyExecution: () => {}, ...options});
async function noIntent(paths) {
  await assert.rejects(readFile(paths.setupIntent), {code: 'ENOENT'});
  await assert.rejects(readFile(path.join(paths.configDir, 'setup-credentials.json')), {code: 'ENOENT'});
}

test('guided per-worker separate consent sends only selected GET/POST with each worker own private key', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
    streams = io(servers, {discover: [1, 3], probe: [2]});
  assert.equal(await run(paths, streams), true);
  assert.deepEqual(
    servers.map(s => s.calls.map(c => c.method)),
    [['GET'], ['POST'], ['GET']],
  );
  assert.deepEqual(
    servers.map(s => s.calls.map(c => c.authorization)),
    [['Bearer dummy-m027-key-one'], ['Bearer dummy-m027-key-two'], ['Bearer dummy-m027-key-three']],
  );
  const payload = JSON.parse(servers[1].calls[0].body);
  assert.deepEqual(payload.messages, [
    {role: 'user', content: 'Mosaic setup connectivity probe. Reply with setup ok.'},
  ]);
  assert.equal(payload.max_tokens, 16);
  const saved = await readSettings(paths);
  assert.deepEqual(
    saved.providers.map(p => p.credentialRef),
    ['worker-1-key', 'worker-2-key', 'worker-3-key'],
  );
  assert.equal(saved.providers[2].capabilities.modelDiscovery, 'manual');
  for (const key of ['dummy-m027-key-one', 'dummy-m027-key-two', 'dummy-m027-key-three'])
    assert.ok(!streams.text().includes(key));
  assert.doesNotMatch(streams.text(), /PRIVATE COMPLETION|PRIVATE ERROR|Exact private setup preview/);
  assert.equal(streams.prompts.filter(p => /optional model discovery/.test(p.prompt)).length, 3);
  assert.equal(streams.prompts.filter(p => /optional inference/.test(p.prompt)).length, 3);
  for (const [i, s] of servers.entries()) {
    const get = streams.text().indexOf('GET ' + s.url + '/models'),
      consent = streams.text().indexOf(`Worker ${i + 1}: run optional model discovery`);
    assert.ok(get >= 0 && get < consent);
    const post = streams.text().indexOf('POST ' + s.url + '/chat/completions'),
      probeConsent = streams.text().indexOf(`Worker ${i + 1}: run optional inference`);
    assert.ok(post >= 0 && post < probeConsent);
  }
  assert.match(streams.text(), /10-second|10 seconds/);
  assert.match(streams.text(), /16 tokens/);
  assert.match(streams.text(), /cost/);
});
test('declining all checks and cancelling guided candidate produces zero calls and no staged configuration', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
    streams = io(servers, {apply: 'n'});
  assert.equal(await run(paths, streams), false);
  assert.deepEqual(
    servers.map(s => s.calls),
    [[], [], []],
  );
  await noIntent(paths);
  await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
});
test('unsupported metadata keeps manual model and independent worker inference opt-in', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t, {metadata: 404}), endpoint(t), endpoint(t)]),
    streams = io(servers, {discover: [1], probe: [1]});
  assert.equal(await run(paths, streams), true);
  assert.deepEqual(
    servers.map(s => s.calls.map(c => c.method)),
    [['GET', 'POST'], [], []],
  );
  assert.equal((await readSettings(paths)).providers[0].capabilities.modelDiscovery, 'manual');
  assert.match(streams.text(), /unsupported/);
});
test('later opted-in inference failure preserves private files and unrelated host binding', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t, {fail: true}), endpoint(t)]),
    target = path.join(paths.home, '.cursor', 'mcp.json');
  await mkdir(path.dirname(target), {recursive: true});
  await saveJson(target, {mcpServers: {retained: {command: 'keep'}}});
  await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-retained-m027'}});
  const files = [target, paths.credentials],
    before = await Promise.all(files.map(f => readFile(f))),
    streams = io(servers, {probe: [1, 2, 3]});
  await assert.rejects(run(paths, streams), /probe failed/);
  assert.deepEqual(await Promise.all(files.map(f => readFile(f))), before);
  assert.deepEqual(
    servers.map(s => s.calls.map(c => c.method)),
    [['POST'], ['POST'], []],
  );
  await noIntent(paths);
  await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
  assert.doesNotMatch(streams.text(), /PRIVATE ERROR/);
});
for (const question of ['discovery', 'inference'])
  test(`credential rotation while worker consent ${question} is open blocks all later traffic and publication`, async t => {
    const paths = await fixture(t),
      servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]);
    let rotated = false;
    const streams = io(servers, {
      discover: [],
      probe: [1, 2, 3],
      onAsk: async prompt => {
        if (
          !rotated &&
          prompt.includes(
            `Worker 2: run optional ${question === 'discovery' ? 'model discovery' : 'inference'}`,
          )
        ) {
          rotated = true;
          await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-rotated-m027'}});
        }
      },
    });
    await assert.rejects(run(paths, streams), /Settings or credentials changed/);
    assert.equal(rotated, true);
    assert.deepEqual(
      servers.map(s => s.calls.map(c => c.method)),
      question === 'inference' ? [['POST'], [], []] : [[], [], []],
    );
    await noIntent(paths);
    assert.doesNotMatch(
      streams.text().slice(streams.text().lastIndexOf('Worker 2: run optional')),
      /Worker 3.*fixture-model/,
    );
  });
test('guided pending setup resumes exact approved snapshot without recollection or new checks', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
    streams = io(servers);
  await assert.rejects(
    run(paths, streams, {
      afterStep: step => {
        if (step === 'intent') throw Error('fixture interruption');
      },
    }),
    /fixture interruption/,
  );
  const pending = JSON.parse(await readFile(paths.setupIntent));
  assert.equal(pending.schema, 2);
  assert.equal(pending.settings.providers.length, 3);
  let out = '';
  assert.equal(
    await run(paths, {
      ask: () => assert.fail('Resume cannot recollect consent'),
      output: {
        write: v => {
          out += v;
        },
      },
    }),
    true,
  );
  assert.deepEqual(await readSettings(paths), pending.settings);
  assert.deepEqual(
    servers.map(s => s.calls),
    [[], [], []],
  );
  assert.match(out, /Resumed interrupted setup/);
  await noIntent(paths);
});
test('a separately entered key replaces only its own neutral reference and keyless worker never reuses an old key', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]);
  await saveJson(paths.credentials, {
    schema: 1,
    entries: {'worker-1-key': 'dummy-old-worker-one', 'worker-2-key': 'dummy-old-worker-two'},
  });
  const streams = io(servers, {
    keys: ['dummy-new-worker-one', null, 'dummy-new-worker-three'],
    probe: [1, 2, 3],
  });
  assert.equal(await run(paths, streams), true);
  assert.deepEqual(
    servers.map(s => s.calls.map(c => c.authorization)),
    [['Bearer dummy-new-worker-one'], [undefined], ['Bearer dummy-new-worker-three']],
  );
  assert.equal((await readSettings(paths)).providers[1].credentialRef, null);
});
test('merged existing credentials also reject JSON-escaped rendered identities before requests or preflight', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
    key = 'dummy-old-"\\-key',
    encoded = JSON.stringify(key).slice(1, -1);
  await saveJson(paths.credentials, {schema: 1, entries: {retained: key}});
  const streams = io(servers, {probe: [1, 2, 3]}),
    original = streams.ask;
  streams.ask = async (prompt, options) =>
    /Worker 1 Model ID/.test(prompt) ? encoded : original(prompt, options);
  let preflight = false;
  await assert.rejects(
    run(paths, streams, {
      verifyExecution: () => {
        preflight = true;
      },
    }),
    /Credential values must occur only/,
  );
  assert.equal(preflight, false);
  assert.deepEqual(
    servers.map(s => s.calls),
    [[], [], []],
  );
  assert.ok(!streams.text().includes(encoded));
  await noIntent(paths);
});
for (const field of ['model', 'url'])
  test(`JSON-encoded later-worker key in earlier ${field} aborts before preflight, consent, requests or writes`, async t => {
    const paths = await fixture(t),
      servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
      key = 'later/key',
      encoded = [...key].map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    if (field === 'url') servers[0].url += '/' + encodeURIComponent(encoded);
    const streams = io(servers, {keys: [null, key, null], discover: [1, 2, 3], probe: [1, 2, 3]}),
      original = streams.ask;
    streams.ask = async (prompt, options) =>
      field === 'model' && /Worker 1 Model ID/.test(prompt) ? encoded : original(prompt, options);
    let preflight = false;
    await assert.rejects(
      run(paths, streams, {
        verifyExecution: () => {
          preflight = true;
        },
      }),
      /Credential values must occur only/,
    );
    assert.equal(preflight, false);
    assert.deepEqual(
      servers.map(s => s.calls),
      [[], [], []],
    );
    assert.doesNotMatch(
      streams.text(),
      /Mosaic setup summary|run optional model discovery|run optional inference/,
    );
    assert.ok(!streams.text().includes(encoded));
    await noIntent(paths);
    await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
  });
for (const source of ['later-worker', 'saved-store'])
  for (const [field, percent] of [
    ['model', false],
    ['model', true],
    ['url', false],
    ['url', true],
  ])
    test(`composed ${percent ? 'percent-' : ''}JSON-Unicode ${source} key in ${field} rejects before all setup side effects`, async t => {
      const paths = await fixture(t),
        servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
        key = 'review/key',
        unicode = [...key].map(c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join(''),
        json = JSON.stringify(unicode).slice(1, -1),
        encoded = percent ? encodeURIComponent(json) : json;
      const hostFile = path.join(paths.home, '.cursor', 'mcp.json');
      await mkdir(path.dirname(hostFile), {recursive: true});
      await saveJson(hostFile, {mcpServers: {retained: {command: 'keep'}}});
      await saveJson(paths.credentials, {
        schema: 1,
        entries: {retained: source === 'saved-store' ? key : 'dummy-retained-m027'},
      });
      const before = await Promise.all([hostFile, paths.credentials].map(file => readFile(file)));
      if (field === 'url') servers[0].url += '/' + encoded;
      const streams = io(servers, {
          keys: [null, source === 'later-worker' ? key : null, null],
          discover: [1, 2, 3],
          probe: [1, 2, 3],
        }),
        original = streams.ask;
      streams.ask = async (prompt, options) =>
        field === 'model' && /Worker 1 Model ID/.test(prompt) ? encoded : original(prompt, options);
      let preflight = false;
      await assert.rejects(
        run(paths, streams, {
          verifyExecution: () => {
            preflight = true;
          },
        }),
        /Credential values must occur only/,
      );
      assert.equal(preflight, false);
      assert.deepEqual(
        servers.map(server => server.calls),
        [[], [], []],
      );
      assert.doesNotMatch(
        streams.text(),
        /Mosaic setup summary|Show technical|run optional model discovery|run optional inference|Apply this exact/,
      );
      assert.ok(!streams.text().includes(encoded));
      await noIntent(paths);
      await assert.rejects(readFile(paths.config), {code: 'ENOENT'});
      assert.deepEqual(await Promise.all([hostFile, paths.credentials].map(file => readFile(file))), before);
    });
test('unrelated saved credential permits normal URL canonicalization and guided setup', async t => {
  const paths = await fixture(t),
    servers = await Promise.all([endpoint(t), endpoint(t), endpoint(t)]),
    url = servers[0].url;
  servers[0].url += '/';
  await saveJson(paths.credentials, {schema: 1, entries: {retained: 'dummy-unrelated-saved-m027'}});
  const streams = io(servers);
  assert.equal(await run(paths, streams), true);
  assert.equal((await readSettings(paths)).providers[0].baseUrl, url);
  assert.equal(JSON.parse(await readFile(paths.credentials)).entries.retained, 'dummy-unrelated-saved-m027');
  assert.deepEqual(
    servers.map(server => server.calls),
    [[], [], []],
  );
  assert.match(streams.text(), /Mosaic setup summary/);
  assert.ok(!streams.text().includes('dummy-unrelated-saved-m027'));
  await noIntent(paths);
});
