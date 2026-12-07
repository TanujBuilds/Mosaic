import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough, Readable} from 'node:stream';
import {mkdtemp, mkdir, writeFile, readFile, rm} from 'node:fs/promises';
import {locations, privateDirectories} from '../src/beta/files.mjs';
import {normalizeSettings, readSettings} from '../src/beta/settings.mjs';
import {runConfigCommand} from '../src/beta/config-command.mjs';
import {hasTerminal, keyDialogAvailable, macKeyDialog, promptAndSaveKey} from '../src/beta/key-prompt.mjs';

// Disposable fixture values only. No dialog is shown, no Keychain or real
// Mosaic home is touched, and no provider is contacted.
const KEY = 'dummy-dialog-secret-4f1c9a';

// Everything Mosaic could print or log while a test runs.
function captureLogs(t) {
  let text = '';
  const record = (...args) => {
    text += args.map(String).join(' ') + '\n';
  };
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, name, record);
  for (const stream of [process.stdout, process.stderr])
    t.mock.method(stream, 'write', (chunk, ...rest) => {
      record(chunk);
      const callback = rest.find(item => typeof item === 'function');
      callback?.();
      return true;
    });
  return () => text;
}
function noKeyIn(value, label) {
  assert.ok(!String(value).includes(KEY), `${label} must not contain the key`);
}
const answer = value => async () => value;

test('a key typed into the dialog goes only to storage; the caller gets only saved', async t => {
  const logs = captureLogs(t);
  const saved = [];
  let shown;
  const result = await promptAndSaveKey({
    message: 'Add worker kimi?',
    dialog: async (message, options) => {
      shown = {message, options};
      return {status: 'entered', key: '  ' + KEY + '\n'};
    },
    save: async key => saved.push(key),
    seconds: 7,
  });
  assert.deepEqual(result, {status: 'saved'});
  assert.deepEqual(saved, [KEY], 'whitespace around a pasted key is dropped');
  assert.equal(shown.message, 'Add worker kimi?');
  assert.equal(shown.options.seconds, 7);
  noKeyIn(JSON.stringify(result), 'the result');
  noKeyIn(logs(), 'logs');
});

test('cancel, an empty answer and a timeout save nothing and say only that', async t => {
  const logs = captureLogs(t);
  const save = t.mock.fn(async () => {});
  for (const [dialogAnswer, status] of [
    [{status: 'cancelled'}, 'cancelled'],
    [{status: 'entered', key: '   '}, 'cancelled'],
    [{status: 'timed_out'}, 'timed_out'],
    [undefined, 'cancelled'],
  ])
    assert.deepEqual(await promptAndSaveKey({message: 'm', dialog: answer(dialogAnswer), save}), {status});
  assert.equal(save.mock.callCount(), 0);
  assert.equal(logs(), '');
});

test('a storage failure is reported without the key, its stack or its cause', async t => {
  const logs = captureLogs(t);
  const error = await promptAndSaveKey({
    message: 'm',
    dialog: answer({status: 'entered', key: KEY}),
    save: async key => {
      throw Object.assign(Error(`store refused ${key} because ${key} looked odd`), {cause: key});
    },
  }).then(
    () => assert.fail('expected a failure'),
    caught => caught,
  );
  assert.match(error.message, /^Mosaic could not save the key: store refused \[hidden key\]/);
  noKeyIn(error.message, 'the error message');
  noKeyIn(error.stack, 'the error stack');
  assert.equal(error.cause, undefined);
  noKeyIn(logs(), 'logs');
});

test('a dialog failure never repeats what the dialog said', async () => {
  await assert.rejects(
    promptAndSaveKey({
      message: 'm',
      dialog: async () => {
        throw Error('osascript said ' + KEY);
      },
      save: async () => assert.fail('nothing to save'),
    }),
    error => !error.message.includes(KEY) && /could not open its key prompt/.test(error.message),
  );
});

// A stand-in for osascript: records how it was started and answers on stdout.
function fakeSpawn({out = '', code = 0, hang = false} = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('close', null));
    };
    calls.push({command, args, options, child});
    if (!hang)
      setImmediate(() => {
        if (out) child.stdout.write(out);
        setImmediate(() => child.emit('close', code));
      });
    return child;
  };
  return {spawnImpl, calls};
}

test('the Mac dialog asks with a hidden answer and never puts the key on a command line', async () => {
  const {spawnImpl, calls} = fakeSpawn({out: 'K' + KEY + '\n'});
  const result = await macKeyDialog('Add worker kimi?', {seconds: 9, spawnImpl});
  assert.deepEqual(result, {status: 'entered', key: KEY});
  const [{command, args, options}] = calls;
  assert.equal(command, '/usr/bin/osascript');
  assert.match(args[1], /with hidden answer/);
  assert.match(args[1], /giving up after/);
  assert.deepEqual(args.slice(2), ['Add worker kimi?', '9']);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore'], 'the dialog’s errors are not passed on');
});

test('the Mac dialog reports cancel and timeout as plain outcomes', async () => {
  assert.deepEqual(await macKeyDialog('m', {spawnImpl: fakeSpawn({code: 1}).spawnImpl}), {
    status: 'cancelled',
  });
  assert.deepEqual(await macKeyDialog('m', {spawnImpl: fakeSpawn({out: 'T\n'}).spawnImpl}), {
    status: 'timed_out',
  });
  const stop = new AbortController();
  const hung = fakeSpawn({hang: true});
  const pending = macKeyDialog('m', {spawnImpl: hung.spawnImpl, signal: stop.signal});
  stop.abort();
  assert.deepEqual(await pending, {status: 'timed_out'});
  assert.equal(hung.calls[0].child.killed, true);
});

test('a failed or oversized dialog answer is refused without echoing it', async () => {
  await assert.rejects(
    macKeyDialog('m', {spawnImpl: fakeSpawn({out: 'K' + KEY, code: 2}).spawnImpl}),
    error => !error.message.includes(KEY) && /could not open its key prompt/.test(error.message),
  );
  await assert.rejects(
    macKeyDialog('m', {spawnImpl: fakeSpawn({out: 'K' + KEY.repeat(400)}).spawnImpl}),
    error => !error.message.includes(KEY) && /too long/.test(error.message),
  );
});

test('the dialog is offered only to real Mac installs without a terminal', () => {
  assert.equal(keyDialogAvailable({isolated: true}), false);
  assert.equal(keyDialogAvailable({isolated: false}), process.platform === 'darwin');
  assert.equal(hasTerminal({isTTY: true}, {isTTY: true}), true);
  assert.equal(hasTerminal({isTTY: true}, {}), false);
  assert.equal(hasTerminal(undefined, {isTTY: true}), false);
});

// `mosaic worker add` end to end on a disposable isolated home. The dialog is a
// mock; the key is saved through the same setup journal the terminal flow uses.
const fingerprint = 'b'.repeat(64);
function fixtureSettings() {
  return normalizeSettings({
    schema: 2,
    host: {id: 'cursor', options: {}},
    providers: [
      {
        schema: 1,
        id: 'local',
        revision: 'r1',
        displayName: 'Fixture local',
        transport: 'openai-chat',
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'fixture-model',
        roles: ['worker'],
        capabilities: {
          workerProtocol: 'mosaic-structured-v1',
          transports: ['json'],
          modelDiscovery: 'manual',
          taskKinds: ['coding', 'consult'],
        },
        maxContextTokens: null,
        maxOutputTokens: 12000,
        concurrency: 1,
        capacityGroup: 'local',
        credentialRef: null,
        streaming: false,
      },
    ],
    defaults: {workerId: 'local', plannerWorkerId: 'local', review: {source: 'host', hostId: 'cursor'}},
    execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: fingerprint},
    nativeCheckRuntime: {
      schema: 1,
      artifactManifestPath: '/fixture/retained-version/check-artifact/artifact-manifest.json',
      artifactManifestSha256: fingerprint,
    },
    serviceMaxConcurrentTasks: 1,
    capacityGroups: [{id: 'local', limit: 1}],
  });
}
async function home(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'Mosaic key prompt '));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const paths = locations(dir, true);
  await privateDirectories(paths);
  await mkdir(path.dirname(paths.launcher), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  await writeFile(paths.config, JSON.stringify(fixtureSettings()) + '\n', {mode: 0o600});
  await writeFile(paths.credentials, JSON.stringify({schema: 1, entries: {kept: 'dummy-kept-key'}}) + '\n', {
    mode: 0o600,
  });
  return paths;
}
function chat(keyDialog, {input = Readable.from([]), terminal = false} = {}) {
  let text = '';
  const output = {
    isTTY: terminal,
    write: value => {
      text += value;
      return true;
    },
  };
  return {
    text: () => text,
    run: (paths, args) =>
      runConfigCommand(paths, 'worker', args, {input, output, keyDialog, verifyExecution: () => {}}),
  };
}
async function unchanged(paths, run) {
  const config = await readFile(paths.config),
    credentials = await readFile(paths.credentials);
  const result = await run();
  assert.deepEqual(await readFile(paths.config), config);
  assert.deepEqual(await readFile(paths.credentials), credentials);
  return result;
}

test('from a chat, mosaic worker add saves the dialog key in the private store and prints only the outcome', async t => {
  const paths = await home(t);
  const logs = captureLogs(t);
  const dialog = t.mock.fn(async () => ({status: 'entered', key: KEY}));
  const session = chat(dialog);
  assert.equal(await session.run(paths, ['add', 'kimi', '--model', 'kimi-k2']), true);
  assert.equal(dialog.mock.callCount(), 1);
  const [message] = dialog.mock.calls[0].arguments;
  assert.match(message, /Add the worker kimi to Mosaic\?[\s\S]*\+ Add worker kimi: Kimi, model kimi-k2/);
  const added = (await readSettings(paths)).providers.find(p => p.id === 'kimi');
  assert.equal(added.credentialRef, 'kimi-key');
  const keys = JSON.parse(await readFile(paths.credentials, 'utf8'));
  assert.equal(keys.entries['kimi-key'], KEY);
  assert.equal(keys.entries.kept, 'dummy-kept-key', 'other saved keys are kept');
  assert.match(session.text(), /Type the key there, not in the chat\.[\s\S]*Key prompt: saved\./);
  noKeyIn(session.text(), 'command output');
  noKeyIn(await readFile(paths.config, 'utf8'), 'settings');
  noKeyIn(logs(), 'logs');
});

test('from a chat, a cancelled or timed-out dialog changes nothing', async t => {
  const paths = await home(t);
  const logs = captureLogs(t);
  for (const [status, said] of [
    ['cancelled', /Key prompt: cancelled\. Nothing was saved\./],
    ['timed_out', /Key prompt: timed out\. No key was entered, so nothing was saved\./],
  ]) {
    const session = chat(answer({status}));
    assert.equal(await unchanged(paths, () => session.run(paths, ['add', 'kimi', '--model', 'm'])), false);
    assert.match(session.text(), said);
  }
  assert.equal(logs(), '');
});

test('from a chat, a failed save reports no key and leaves settings as they were', async t => {
  const paths = await home(t);
  const logs = captureLogs(t);
  let text = '';
  const output = {write: value => (text += value)};
  const error = await unchanged(paths, () =>
    runConfigCommand(paths, 'worker', ['add', 'kimi', '--model', 'm'], {
      input: Readable.from([]),
      output,
      keyDialog: answer({status: 'entered', key: KEY}),
      verifyExecution: () => {
        throw Error('runtime check failed');
      },
    }).then(
      () => assert.fail('expected a failure'),
      caught => caught,
    ),
  );
  assert.match(error.message, /^Mosaic could not save the key/);
  noKeyIn(error.message, 'the error message');
  noKeyIn(error.stack, 'the error stack');
  noKeyIn(text, 'command output');
  noKeyIn(logs(), 'logs');
});

test('a worker that needs no key never opens the dialog', async t => {
  const paths = await home(t);
  const dialog = t.mock.fn(async () => ({status: 'entered', key: KEY}));
  assert.equal(await chat(dialog).run(paths, ['add', 'ollama', '--model', 'qwen', '--yes']), true);
  assert.equal(dialog.mock.callCount(), 0);
});

test('--key-stdin keeps reading stdin and never opens the dialog', async t => {
  const paths = await home(t);
  const dialog = t.mock.fn(async () => ({status: 'entered', key: 'unused'}));
  const session = chat(dialog, {input: Readable.from(['dummy-stdin-key\n'])});
  assert.equal(await session.run(paths, ['add', 'kimi', '--model', 'm', '--key-stdin', '--yes']), true);
  assert.equal(dialog.mock.callCount(), 0);
  assert.equal(JSON.parse(await readFile(paths.credentials, 'utf8')).entries['kimi-key'], 'dummy-stdin-key');
});

test('with a terminal attached the hidden terminal prompt is used, not the dialog', async t => {
  const paths = await home(t);
  const dialog = t.mock.fn(async () => ({status: 'entered', key: 'unused'}));
  const input = new PassThrough();
  Object.assign(input, {isTTY: true, isRaw: false, setRawMode: () => input});
  const session = chat(dialog, {input, terminal: true});
  const running = session.run(paths, ['add', 'kimi', '--model', 'm', '--yes']);
  input.write('dummy-terminal-key\r');
  assert.equal(await running, true);
  input.destroy();
  assert.equal(dialog.mock.callCount(), 0);
  assert.match(session.text(), /API key for kimi \(hidden\): /);
  assert.doesNotMatch(session.text(), /dummy-terminal-key|Key prompt/);
  assert.equal(
    JSON.parse(await readFile(paths.credentials, 'utf8')).entries['kimi-key'],
    'dummy-terminal-key',
  );
});

test('an isolated home without a terminal still refuses a typed key, as before', async t => {
  const paths = await home(t);
  await unchanged(paths, () =>
    assert.rejects(
      runConfigCommand(paths, 'worker', ['add', 'kimi', '--model', 'm', '--yes'], {
        input: Readable.from(['dummy-typed-key\n']),
        output: {write: () => true},
        verifyExecution: () => {},
      }),
      /interactive terminal/,
    ),
  );
});
