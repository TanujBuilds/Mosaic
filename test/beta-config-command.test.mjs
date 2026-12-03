import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {locations, privateDirectories} from '../src/beta/files.mjs';
import {normalizeSettings, readSettings} from '../src/beta/settings.mjs';
import {
  addWorker,
  describeChange,
  formatConfig,
  removeWorker,
  runConfigCommand,
  setConfigValue,
  workerPresets,
} from '../src/beta/config-command.mjs';

// Disposable fixture identities only. No real provider is contacted.
const fingerprint = 'b'.repeat(64);
const runtime = {
  execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: fingerprint},
  nativeCheckRuntime: {
    schema: 1,
    artifactManifestPath: '/fixture/retained-version/check-artifact/artifact-manifest.json',
    artifactManifestSha256: fingerprint,
  },
};
// Each fixture worker gets its own loopback port, so it has its own service.
const port = id => (id === 'local' ? 1 : 1000 + [...id].reduce((sum, c) => sum + c.charCodeAt(0), 0));
function profile(
  id,
  {baseUrl = `http://127.0.0.1:${port(id)}/v1`, credentialRef = null, roles = ['worker']} = {},
) {
  const worker = roles.includes('worker');
  return {
    schema: 1,
    id,
    revision: 'r1',
    displayName: 'Fixture ' + id,
    transport: 'openai-chat',
    baseUrl,
    model: 'fixture-model',
    roles,
    capabilities: {
      workerProtocol: worker ? 'mosaic-structured-v1' : null,
      transports: ['json'],
      modelDiscovery: 'manual',
      taskKinds: worker ? ['coding', 'consult'] : [],
    },
    maxContextTokens: null,
    maxOutputTokens: 12000,
    concurrency: 1,
    capacityGroup: id,
    credentialRef,
    streaming: false,
  };
}
function settings({workers = ['local']} = {}) {
  return normalizeSettings({
    schema: 2,
    host: {id: 'cursor', options: {}},
    providers: workers.map(id => profile(id)),
    defaults: {
      workerId: workers[0] ?? null,
      plannerWorkerId: workers[0] ?? null,
      review: {source: 'host', hostId: 'cursor'},
    },
    ...runtime,
    serviceMaxConcurrentTasks: 1,
    capacityGroups: workers.map(id => ({id, limit: 1})),
  });
}

async function fixture(t, initial = settings()) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic config command '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  await mkdir(path.dirname(paths.launcher), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  await writeFile(paths.config, JSON.stringify(initial) + '\n', {mode: 0o600});
  await writeFile(paths.credentials, JSON.stringify({schema: 1, entries: {kept: 'dummy-kept-key'}}) + '\n', {
    mode: 0o600,
  });
  return paths;
}
function io(lines = []) {
  let text = '';
  return {
    input: Readable.from(lines.length ? [lines.join('\n') + '\n'] : []),
    output: {
      write: value => {
        text += value;
      },
    },
    text: () => text,
    verifyExecution: () => {},
  };
}
const command = (paths, name, args, stream) =>
  runConfigCommand(paths, name, args, {
    input: stream.input,
    output: stream.output,
    verifyExecution: stream.verifyExecution,
  });

test('presets cover the hosted and local workers the roadmap names', () => {
  for (const name of ['kimi', 'glm', 'openrouter', 'deepseek', 'ollama', 'lmstudio', 'custom'])
    assert.ok(workerPresets[name], name);
  assert.equal(workerPresets.ollama.key, false);
  assert.equal(workerPresets.kimi.key, true);
});

test('addWorker adds a hosted worker with a private key reference and its own slot', () => {
  const before = settings();
  const {settings: after, workerId, credentialRef} = addWorker(before, {preset: 'kimi', model: 'kimi-k2'});
  assert.equal(workerId, 'kimi');
  assert.equal(credentialRef, 'kimi-key');
  const kimi = after.providers.find(p => p.id === 'kimi');
  assert.equal(kimi.baseUrl, workerPresets.kimi.baseUrl);
  assert.equal(kimi.model, 'kimi-k2');
  assert.deepEqual(
    after.capacityGroups.find(g => g.id === 'kimi'),
    {id: 'kimi', limit: workerPresets.kimi.suggested.concurrency},
  );
  // The existing default stays the default.
  assert.equal(after.defaults.workerId, 'local');
  assert.deepEqual(before, settings(), 'input is not modified');
});

test('the first worker becomes default and planner; local presets need no key', () => {
  const {settings: after, credentialRef} = addWorker(settings({workers: []}), {
    preset: 'ollama',
    model: 'qwen',
  });
  assert.equal(credentialRef, null);
  assert.equal(after.defaults.workerId, 'ollama');
  assert.equal(after.defaults.plannerWorkerId, 'ollama');
});

test('a second profile on the same address shares the service slots', () => {
  const {settings: after} = addWorker(settings(), {
    preset: 'custom',
    url: 'http://127.0.0.1:1/v1',
    model: 'other-model',
    id: 'second',
  });
  assert.equal(after.providers.find(p => p.id === 'second').capacityGroup, 'local');
  assert.equal(after.capacityGroups.length, 1);
});

test('addWorker refuses unclear input with a plain reason', () => {
  assert.throws(
    () => addWorker(settings(), {preset: 'ollama'}),
    /--model.*Presets with suggestions: kimi \(kimi-k3\.1-pro\)/,
  );
  assert.throws(() => addWorker(settings(), {preset: 'custom', model: 'm'}), /--url/);
  assert.throws(() => addWorker(settings(), {preset: 'nope', model: 'm'}), /Unknown worker type/);
  assert.throws(() => addWorker(settings(), {preset: 'kimi', model: 'm', id: 'local'}), /already exists/);
  assert.throws(
    () => addWorker(settings(), {preset: 'custom', model: 'm', url: 'http://example.com/v1'}),
    /HTTPS/,
  );
});

test('new key references never collide with saved ones', () => {
  const {credentialRef} = addWorker(settings(), {preset: 'kimi', model: 'm', credentialRefs: ['kimi-key']});
  assert.equal(credentialRef, 'kimi-key-2');
});

test('removeWorker moves the default, planner and routes to the next worker', () => {
  const before = normalizeSettings({
    ...settings({workers: ['a', 'b']}),
    defaults: {
      workerId: 'a',
      plannerWorkerId: 'a',
      review: {source: 'host', hostId: 'cursor'},
      routing: {
        version: 1,
        defaultWorkerId: 'a',
        rules: [
          {id: 'r1', category: 'tests', providerId: 'a'},
          {id: 'r2', category: 'docs', providerId: 'b'},
        ],
      },
    },
  });
  const after = removeWorker(before, 'a');
  assert.deepEqual(
    after.providers.map(p => p.id),
    ['b'],
  );
  assert.equal(after.defaults.workerId, 'b');
  assert.equal(after.defaults.plannerWorkerId, 'b');
  assert.equal(after.defaults.routing.defaultWorkerId, 'b');
  assert.deepEqual(
    after.defaults.routing.rules.map(r => r.id),
    ['r2'],
  );
  assert.deepEqual(
    after.capacityGroups.map(g => g.id),
    ['b'],
  );
  const none = removeWorker(after, 'b');
  assert.equal(none.defaults.workerId, null);
  assert.equal(none.defaults.routing, undefined);
  assert.throws(() => removeWorker(after, 'missing'), /No worker called "missing"/);
});

test('removing a worker that also reviews keeps it as the reviewer', () => {
  const both = profile('both', {roles: ['worker', 'reviewer']});
  const before = normalizeSettings({
    ...settings({workers: ['a']}),
    providers: [profile('a'), both],
    capacityGroups: [
      {id: 'a', limit: 1},
      {id: 'both', limit: 1},
    ],
    defaults: {
      workerId: 'a',
      plannerWorkerId: 'a',
      review: {source: 'api', reviewer: {id: 'both', revision: 'r1'}},
    },
  });
  const after = removeWorker(before, 'both');
  assert.deepEqual(after.providers.find(p => p.id === 'both').roles, ['reviewer']);
  assert.equal(after.defaults.review.reviewer.id, 'both');
});

test('setConfigValue changes exactly one value and validates it', () => {
  const two = settings({workers: ['a', 'b']});
  assert.equal(setConfigValue(two, 'default-worker', 'b').defaults.workerId, 'b');
  assert.equal(setConfigValue(two, 'planner', 'b').defaults.plannerWorkerId, 'b');
  assert.equal(setConfigValue(two, 'max-tasks', '3').serviceMaxConcurrentTasks, 3);
  const limited = setConfigValue(two, 'worker-limit', 'a=2');
  assert.equal(limited.providers.find(p => p.id === 'a').concurrency, 2);
  assert.equal(limited.capacityGroups.find(g => g.id === 'a').limit, 2);
  assert.throws(() => setConfigValue(two, 'max-tasks', '9'), /1 to 4/);
  assert.throws(() => setConfigValue(two, 'default-worker', 'zzz'), /No worker/);
  assert.throws(() => setConfigValue(two, 'colour', 'blue'), /Unknown setting/);
  assert.throws(() => setConfigValue(two, 'review', 'a'), /No API reviewer/);
  assert.equal(setConfigValue(two, 'review', 'app').defaults.review.source, 'host');
});

test('describeChange lists what changes in plain words', () => {
  const before = settings();
  const {settings: after} = addWorker(before, {preset: 'kimi', model: 'kimi-k2'});
  const lines = describeChange(before, after);
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^\+ Add worker kimi: Kimi, model kimi-k2, at https:\/\/api\.moonshot\.ai\/v1 \(task context leaves this Mac\)/,
  );
  assert.deepEqual(describeChange(before, before), []);
  assert.match(
    describeChange(before, setConfigValue(before, 'max-tasks', '2')).join('\n'),
    /Tasks at once: 2 \(was 1\)/,
  );
});

test('formatConfig reads like a summary, not JSON, and names no key', () => {
  const text = formatConfig(settings(), {file: '/fixture/settings.json', keys: 'sealed'});
  assert.match(text, /Coding app {5}Cursor/);
  assert.match(text, /local \[default, planner\]/);
  assert.match(text, /local address \(this Mac or a tunnel\) · key not needed/);
  assert.match(text, /Settings file {2}\/fixture\/settings\.json/);
  assert.match(text, /login Keychain/);
  assert.match(formatConfig(null), /mosaic setup/);
});

test('mosaic config prints the readable view and --json the file', async t => {
  const paths = await fixture(t);
  const shown = io();
  assert.equal(await command(paths, 'config', [], shown), true);
  assert.match(shown.text(), /Mosaic settings/);
  assert.doesNotMatch(shown.text(), /dummy-kept-key/);
  const json = io();
  await command(paths, 'config', ['--json'], json);
  assert.deepEqual(JSON.parse(json.text()), await readSettings(paths));
  const where = io();
  await command(paths, 'config', ['path'], where);
  assert.equal(where.text(), paths.config + '\n');
});

test('mosaic config set previews, asks and saves through the setup journal', async t => {
  const paths = await fixture(t);
  const declined = io(['n']);
  assert.equal(await command(paths, 'config', ['set', 'max-tasks', '2'], declined), false);
  assert.match(declined.text(), /Tasks at once: 2 \(was 1\)[\s\S]*Nothing saved/);
  assert.equal((await readSettings(paths)).serviceMaxConcurrentTasks, 1);

  const accepted = io(['y']);
  assert.equal(await command(paths, 'config', ['set', 'max-tasks', '2'], accepted), true);
  assert.equal((await readSettings(paths)).serviceMaxConcurrentTasks, 2);
  await assert.rejects(readFile(paths.setupIntent), {code: 'ENOENT'});
});

test('mosaic worker add saves a keyless local worker in one step', async t => {
  const paths = await fixture(t);
  const run = io();
  assert.equal(
    await command(paths, 'worker', ['add', 'ollama', '--model', 'qwen3-coder', '--yes'], run),
    true,
  );
  const saved = await readSettings(paths);
  const added = saved.providers.find(p => p.id === 'ollama');
  assert.equal(added.model, 'qwen3-coder');
  assert.equal(added.credentialRef, null);
  assert.match(run.text(), /\+ Add worker ollama[\s\S]*Saved/);
  // Unrelated saved keys are kept.
  const keys = JSON.parse(await readFile(paths.credentials));
  assert.equal(keys.entries.kept, 'dummy-kept-key');
});

test('mosaic worker add reads a key from stdin, stores it privately and never prints it', async t => {
  const paths = await fixture(t);
  const run = {...io(), input: Readable.from(['dummy-new-worker-key\n'])};
  assert.equal(
    await command(
      paths,
      'worker',
      ['add', 'openrouter', '--model', 'some/model', '--key-stdin', '--yes'],
      run,
    ),
    true,
  );
  const saved = await readSettings(paths);
  const added = saved.providers.find(p => p.id === 'openrouter');
  assert.equal(added.credentialRef, 'openrouter-key');
  const keys = JSON.parse(await readFile(paths.credentials));
  assert.equal(keys.entries['openrouter-key'], 'dummy-new-worker-key');
  assert.equal(keys.entries.kept, 'dummy-kept-key');
  assert.doesNotMatch(run.text(), /dummy-new-worker-key/);
  assert.doesNotMatch(await readFile(paths.config, 'utf8'), /dummy-new-worker-key/);
});

test('--key-stdin without --yes stops before saving anything', async t => {
  const paths = await fixture(t);
  const before = await readFile(paths.config);
  const run = {...io(), input: Readable.from(['dummy-new-worker-key\n'])};
  await assert.rejects(
    command(paths, 'worker', ['add', 'kimi', '--model', 'm', '--key-stdin'], run),
    /--yes/,
  );
  assert.deepEqual(await readFile(paths.config), before);
});

test('a hosted key typed outside a terminal is refused, not echoed', async t => {
  const paths = await fixture(t);
  const before = await readFile(paths.config);
  await assert.rejects(
    command(paths, 'worker', ['add', 'kimi', '--model', 'm', '--yes'], io(['dummy-typed-key'])),
    /interactive terminal/,
  );
  assert.deepEqual(await readFile(paths.config), before);
});

test('mosaic worker remove and list', async t => {
  const paths = await fixture(t, settings({workers: ['a', 'b']}));
  const listed = io();
  await command(paths, 'worker', ['list'], listed);
  assert.match(listed.text(), /^a \(default\) · Fixture a/m);
  assert.equal(await command(paths, 'worker', ['remove', 'a'], io(['y'])), true);
  const saved = await readSettings(paths);
  assert.deepEqual(
    saved.providers.map(p => p.id),
    ['b'],
  );
  assert.equal(saved.defaults.workerId, 'b');
});

test('mosaic config apply saves an edited file after the same preview', async t => {
  const paths = await fixture(t);
  const edited = setConfigValue(await readSettings(paths), 'max-tasks', '4');
  const file = path.join(path.dirname(paths.config), 'edited.json');
  await writeFile(file, JSON.stringify(edited), {mode: 0o600});
  const run = io(['y']);
  assert.equal(await command(paths, 'config', ['apply', file], run), true);
  assert.equal((await readSettings(paths)).serviceMaxConcurrentTasks, 4);
  await assert.rejects(command(paths, 'config', ['apply', 'relative.json'], io()), /absolute/);
});

test('commands explain themselves when not set up', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic config empty '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true);
  await privateDirectories(paths);
  const shown = io();
  await command(paths, 'config', [], shown);
  assert.match(shown.text(), /not set up yet/);
  await assert.rejects(
    command(paths, 'worker', ['add', 'ollama', '--model', 'm'], io()),
    /mosaic setup first/,
  );
});

test('old-format settings holding a key are never printed as JSON', async t => {
  const paths = await fixture(t);
  await writeFile(
    paths.config,
    JSON.stringify({
      schema: 1,
      host: {id: 'codex', options: {}},
      codexPath: process.execPath,
      worker: {
        profile: {
          baseUrl: 'http://127.0.0.1:1/v1',
          model: 'fixture-model',
          displayName: 'Old',
          revision: 'r1',
          streaming: false,
        },
        apiKey: 'dummy-legacy-secret-key',
      },
    }),
    {mode: 0o600},
  );
  const run = io();
  await assert.rejects(command(paths, 'config', ['--json'], run), /mosaic migrate/);
  assert.doesNotMatch(run.text(), /dummy-legacy-secret-key/);
  const shown = io();
  await command(paths, 'config', [], shown);
  assert.match(shown.text(), /old format/);
  assert.doesNotMatch(shown.text(), /dummy-legacy-secret-key/);
});

test('a flag value cannot swallow another flag', async t => {
  const paths = await fixture(t);
  await assert.rejects(
    command(paths, 'worker', ['add', 'kimi', '--model', 'm', '--name', '--key-stdin'], io()),
    /--name needs a value/,
  );
});

test('addWorker uses the suggested model, concurrency and limits; --model overrides the model only', () => {
  const kimi = workerPresets.kimi.suggested;
  const {settings: after, usedSuggestedModel} = addWorker(settings(), {preset: 'kimi'});
  const added = after.providers.find(p => p.id === 'kimi');
  assert.equal(usedSuggestedModel, true);
  assert.equal(added.model, kimi.model);
  assert.equal(added.concurrency, kimi.concurrency);
  assert.equal(added.maxContextTokens, kimi.maxContextTokens);
  assert.equal(added.maxOutputTokens, kimi.maxOutputTokens);
  assert.equal(after.capacityGroups.find(g => g.id === 'kimi').limit, kimi.concurrency);
  const chosen = addWorker(settings(), {preset: 'kimi', model: 'my-model'});
  assert.equal(chosen.usedSuggestedModel, false);
  const mine = chosen.settings.providers.find(p => p.id === 'kimi');
  assert.equal(mine.model, 'my-model');
  assert.equal(mine.concurrency, kimi.concurrency);
});

test('every suggested block stays inside the settings bounds', () => {
  for (const [name, preset] of Object.entries(workerPresets)) {
    if (!preset.suggested) continue;
    const {settings: after} = addWorker(settings(), {
      preset: name,
      model: preset.suggested.model ?? 'm',
      credentialRefs: [],
    });
    assert.ok(after.providers.find(p => p.id === name).concurrency <= 4, name);
  }
});

test('mosaic worker add without --model says it used the suggested model', async t => {
  const paths = await fixture(t);
  const run = {...io(), input: Readable.from(['dummy-kimi-key\n'])};
  assert.equal(await command(paths, 'worker', ['add', 'kimi', '--key-stdin', '--yes'], run), true);
  assert.match(run.text(), /Using the suggested model kimi-k3\.1-pro; pass --model to choose another/);
  assert.equal((await readSettings(paths)).providers.find(p => p.id === 'kimi').model, 'kimi-k3.1-pro');
});
