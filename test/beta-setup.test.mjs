import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import http from 'node:http';
import {createInterface} from 'node:readline';
import {chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {stripVTControlCharacters} from 'node:util';
import {locations, privateDirectories, saveJson, withLock} from '../src/beta/files.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {startApi} from '../src/harness/api.mjs';
import {Goals} from '../src/harness/goals.mjs';
import {detectCodingApps} from '../src/beta/hosts/detection.mjs';
import {
  hostConnectionIdentity,
  readHostConnection,
  recordHostConnection,
} from '../src/beta/hosts/connection-evidence.mjs';
import {readSettings} from '../src/beta/settings.mjs';

const cli = fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url));
const setupModule = new URL('../src/beta/setup.mjs', import.meta.url).href;
const codexOnly = '1\ny\n';
const workerSetup = '2\nProbe Worker\nhttps://fixture.invalid/v1\nn\nc\nn\nfixture-model\nn\ny\n';
const run = (paths, args = ['setup'], input = codexOnly) =>
  spawnSync(process.execPath, [cli, '--home', paths.home, ...args], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });
const bytes = async file => JSON.parse(await readFile(file, 'utf8'));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'Mosaic beta setup '));
  t.after(() => rm(root, {recursive: true, force: true}));
  const paths = locations(path.join(root, 'fixture'), true);
  await privateDirectories(paths);
  const sentinel = path.join(root, 'outside-fixture-mcp');
  const codex = path.join(paths.home, '.local', 'bin', 'codex');
  await mkdir(path.dirname(codex), {recursive: true});
  await writeFile(paths.launcher, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  await writeFile(
    codex,
    `#!/bin/sh
case "$*" in
 "login status") exit 0 ;;
 "mcp list --json") if [ -e "${sentinel}" ]; then cat "${sentinel}"; else echo '[]'; fi ;;
 "mcp add mosaic-beta -- "*)
  shift 4
  printf '[{"name":"mosaic-beta","enabled":true,"transport":{"type":"stdio","command":"%s","args":["mcp"]}}]\\n' "$1" > "${sentinel}" ;;
 "mcp remove mosaic-beta") unlink "${sentinel}" ;;
 *) exit 2 ;;
esac
`,
    {mode: 0o755},
  );
  return {paths, codex, sentinel, root};
}

test('isolated setup and uninstall keep registrations under the fixture home', async t => {
  const {paths, sentinel} = await fixture(t);
  const setup = run(paths);
  assert.equal(setup.status, 0, setup.stderr);
  await assert.rejects(readFile(sentinel), {code: 'ENOENT'});
  assert.match(setup.stdout, /Isolated MCP/);
  assert.equal(run(paths, ['uninstall'], '').status, 0);
  await assert.rejects(readFile(sentinel), {code: 'ENOENT'});
});

test('after uninstall retained settings route bare mosaic back into setup', async t => {
  const {paths} = await fixture(t);
  assert.equal(run(paths).status, 0);
  const outage = run(paths, [], '');
  assert.match(outage.stdout, /Disconnected/);
  assert.doesNotMatch(outage.stdout, /Mosaic Beta setup/);
  assert.equal(run(paths, ['uninstall'], '').status, 0);
  assert.ok(await bytes(paths.config));
  const bare = run(paths, [], '1\nn\n');
  assert.match(bare.stdout, /Mosaic Beta setup/);
  assert.doesNotMatch(bare.stdout, /Terminal observer/);
});

test('still-applicable worker draft revisions block maintenance until the stopped goal is finalized', async t => {
  const {paths} = await fixture(t);
  const initial = run(paths, ['setup'], workerSetup);
  assert.equal(initial.status, 0, initial.stderr);
  const before = await bytes(paths.config);
  const c = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'codex',
    workerProfile: before.worker.profile,
  });
  let goal, revision;
  const manifest = {submissionId: 'revision-probe', objective: 'Original goal', acceptance: ['Scope check']};
  try {
    goal = c.prepareGoal(manifest, 'prepare');
    c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
    c.control({goalId: goal.id, action: 'stop'}, 'stop');
    revision = new Goals(c).prepareRevision(
      {goalId: goal.id, expectedHash: goal.hash, manifest: {...manifest, objective: 'Updated goal'}},
      'revision',
    );
  } finally {
    c.close();
  }
  const rejected = run(paths);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /prepared.*revision.*finalize/i);
  assert.deepEqual(await bytes(paths.config), before);
  const retired = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'codex',
    workerProfile: before.worker.profile,
  });
  try {
    const goals = new Goals(retired);
    assert.equal(
      goals.finalize(
        {goalId: goal.id, partial: true, summary: 'Retire stopped goal and its draft'},
        'finalize',
      ).status,
      'partial',
    );
    assert.throws(
      () => goals.activateRevision({revisionId: revision.id, hash: revision.hash}, 'activate-retired'),
      /terminal/i,
    );
  } finally {
    retired.close();
  }
  const changed = run(paths);
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal((await bytes(paths.config)).worker, null);
});

test(
  'setup resumes an approved interrupted update using its private durable intent',
  {skip: process.platform !== 'darwin'},
  async t => {
    const {paths} = await fixture(t);
    assert.equal(run(paths).status, 0);
    const chflags = flag => spawnSync('/usr/bin/chflags', [flag, paths.ownership], {encoding: 'utf8'});
    assert.equal(chflags('uchg').status, 0);
    try {
      const interrupted = run(paths, ['setup'], workerSetup);
      assert.notEqual(interrupted.status, 0);
    } finally {
      assert.equal(chflags('nouchg').status, 0);
    }
    const resume = run(paths, ['setup'], '');
    assert.equal(resume.status, 0, resume.stderr);
    assert.match(resume.stdout, /Resumed interrupted setup/);
    assert.equal((await bytes(paths.config)).worker.profile.model, 'fixture-model');
  },
);

test('setup recovers a committed MCP write after its process dies', async t => {
  const {paths} = await fixture(t);
  const childCode = `
 import {setup} from ${JSON.stringify(setupModule)};
 import {saveJson} from ${JSON.stringify(new URL('../src/beta/files.mjs', import.meta.url).href)};
 const paths=${JSON.stringify({...paths, isolatedMcp: path.join(paths.configDir, 'isolated-mcp.json')})};
 const registrations={get:async()=>null,add:async()=>{
  await saveJson(paths.isolatedMcp,{name:'mosaic-beta',enabled:true,transport:{type:'stdio',command:paths.launcher,args:['mcp']}});
  process.kill(process.pid,'SIGKILL');
 }};
 await setup(paths,{registrations});
 `;
  const killed = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
    input: codexOnly,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(killed.signal, 'SIGKILL');
  const resume = run(paths, ['setup'], '');
  assert.equal(resume.status, 0, resume.stderr);
  assert.match(resume.stdout, /Resumed interrupted setup/);
  assert.ok(await bytes(paths.config));
});

test(
  'a PTY paste of the key choice and credential never echoes the credential',
  {skip: process.platform !== 'darwin'},
  async t => {
    const {paths} = await fixture(t);
    const fake = 'FIXTURE-PASTED-CREDENTIAL-h4pz';
    const driver = `
import errno, os, pty, select, signal, sys, time
node, cli, fixture, key = sys.argv[1:]
steps = [(b'Choose [1]: ', b'2\\r'), (b'Display name: ', b'Fixture\\r'), (b'include /v1 if required): ', b'https://fixture.invalid/v1\\r'),
         (b'Use a bearer key?', ('y\\r'+key+'\\r').encode()), (b'Responses [C]', b'c\\r'), (b'Request model IDs', b'n\\r'),
         (b'Model ID: ', b'fixture-model\\r'), (b'Send one connection-test prompt', b'n\\r'),
         (b'Apply these beta settings', b'y\\r')]
pid, fd = pty.fork()
if pid == 0: os.execv(node, [node, cli, '--home', fixture, 'setup'])
output = b''
deadline = time.monotonic() + 4
while time.monotonic() < deadline:
    if select.select([fd], [], [], .1)[0]:
        try:
            output += os.read(fd, 4096)
        except OSError as error:
            if error.errno != errno.EIO: raise
        if steps and steps[0][0] in output:
            os.write(fd, steps.pop(0)[1])
    child, status = os.waitpid(pid, os.WNOHANG)
    if child:
        sys.stdout.buffer.write(output)
        sys.exit(os.waitstatus_to_exitcode(status) if not steps else 7)
os.kill(pid, signal.SIGKILL)
os.waitpid(pid, 0)
sys.stdout.buffer.write(output)
sys.exit(8)
`;
    const result = spawnSync('python3', ['-c', driver, process.execPath, cli, paths.home, fake], {
      encoding: 'utf8',
      timeout: 8000,
    });
    assert.equal(result.status, 0, result.stdout.replaceAll(fake, '[fixture credential]'));
    assert.equal(
      result.stdout.includes(fake),
      false,
      'the typed fixture key is absent from the PTY transcript',
    );
    assert.equal((await bytes(paths.config)).worker.apiKey, fake);
  },
);

test('isolated setup refuses to follow a fixture Codex directory symlink', async t => {
  const {paths, root} = await fixture(t);
  const outside = path.join(root, 'outside-codex');
  await mkdir(outside);
  await symlink(outside, path.join(paths.home, '.codex'));
  const refused = run(paths);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /unsafe directory in isolated fixture/i);
  await assert.rejects(readFile(path.join(outside, 'skills', 'mosaic-beta', 'SKILL.md')), {code: 'ENOENT'});
});

test('a superseded revision permits exact setup but a stopped approval blocks worker removal until finalized', async t => {
  const {paths} = await fixture(t);
  const initial = run(paths, ['setup'], workerSetup);
  assert.equal(initial.status, 0, initial.stderr);
  const before = await bytes(paths.config);
  const c = new Coordinator({
      root: paths.state,
      beta: true,
      selectedHost: 'codex',
      workerProfile: before.worker.profile,
    }),
    goals = new Goals(c);
  const manifest = {submissionId: 'revision-probe', objective: 'Original goal', acceptance: ['Scope check']};
  let goal;
  try {
    goal = c.prepareGoal(manifest, 'prepare');
    c.activateGoal({goalId: goal.id, hash: goal.hash}, 'activate');
    c.control({goalId: goal.id, action: 'stop'}, 'stop');
    const draft = (key, objective) =>
      goals.prepareRevision(
        {goalId: goal.id, expectedHash: goal.hash, manifest: {...manifest, objective}},
        key,
      );
    const stale = draft('old', 'Older revision'),
      superseding = draft('new', 'Approved revision');
    goals.activateRevision({revisionId: superseding.id, hash: superseding.hash}, 'approve-new');
    assert.throws(
      () => goals.activateRevision({revisionId: stale.id, hash: stale.hash}, 'activate-old'),
      /stale/i,
    );
  } finally {
    c.close();
  }
  const reapplied = run(paths, ['setup'], workerSetup);
  assert.equal(reapplied.status, 0, reapplied.stderr);
  assert.deepEqual(await bytes(paths.config), before);
  const rejected = run(paths);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /stopped approval.*resume.*finalize/i);
  assert.deepEqual(await bytes(paths.config), before);
  const retiring = new Coordinator({
    root: paths.state,
    beta: true,
    selectedHost: 'codex',
    workerProfile: before.worker.profile,
  });
  try {
    assert.equal(
      new Goals(retiring).finalize(
        {goalId: goal.id, partial: true, summary: 'Retire stopped approval before removing its worker'},
        'finalize-before-worker-removal',
      ).status,
      'partial',
    );
  } finally {
    retiring.close();
  }
  const changed = run(paths);
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal((await bytes(paths.config)).worker, null);
});

function terminalSetup(steps, {width = 72, terminal = 'xterm-256color', plain = false} = {}) {
  const driver = fileURLToPath(new URL('./fixtures/mosaic-m021-terminal/drive.py', import.meta.url));
  const subject = fileURLToPath(new URL('./fixtures/mosaic-m021-terminal/setup.mjs', import.meta.url));
  const child = spawnSync(
    'python3',
    [driver, process.execPath, subject, String(width), terminal, plain ? 'yes' : 'no', JSON.stringify(steps)],
    {encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024},
  );
  assert.equal(child.status, 0, child.stderr || String(child.error));
  const result = JSON.parse(child.stdout.split('MOSAIC_SETUP_RESULT ')[1].trim());
  assert.equal(result.raw, false);
  return {transcript: child.stdout, result};
}

test('host detection finds known executables and app bundles without running them', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'Mosaic detected hosts '));
  t.after(() => rm(home, {recursive: true, force: true}));
  const paths = locations(home, true),
    bin = path.join(home, '.local', 'bin');
  assert.deepEqual(await detectCodingApps(paths), []);
  const chatgpt = path.join(home, 'Applications', 'ChatGPT.app', 'Contents');
  await mkdir(chatgpt, {recursive: true});
  await writeFile(path.join(chatgpt, 'Info.plist'), 'no bundled Codex CLI');
  assert.deepEqual(await detectCodingApps(paths), []);
  await mkdir(bin, {recursive: true});
  await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 9\n', {mode: 0o755});
  await writeFile(path.join(bin, 'agy'), '#!/bin/sh\nexit 9\n', {mode: 0o755});
  await writeFile(path.join(bin, 'claude'), 'not executable', {mode: 0o644});
  const contents = path.join(home, 'Applications', 'Cursor.app', 'Contents');
  await mkdir(contents, {recursive: true});
  await writeFile(path.join(contents, 'Info.plist'), 'fixture bundle');
  assert.deepEqual(await detectCodingApps(paths), ['codex', 'cursor', 'antigravity']);
});

async function bridgeCoordinator(t, paths) {
  const tools = [
    {
      name: 'registry_list',
      description: 'List fixture registry',
      inputSchema: {type: 'object', properties: {}},
    },
    {
      name: 'goal_get',
      description: 'Get fixture goal',
      inputSchema: {type: 'object', properties: {goalId: {type: 'string'}}, required: ['goalId']},
    },
    {
      name: 'owner_inbox',
      description: 'Read a saved decision',
      inputSchema: {type: 'object', properties: {itemId: {type: 'string'}, goalId: {type: 'string'}}},
    },
    {
      name: 'assignment_prepare',
      description: 'Prepare a draft',
      inputSchema: {type: 'object', properties: {manifest: {type: 'object'}}},
    },
    {
      name: 'native_start',
      description: 'Queue the project operation',
      inputSchema: {type: 'object', properties: {taskId: {type: 'string'}}},
    },
    {
      name: 'operation_get',
      description: 'Read the project operation',
      inputSchema: {type: 'object', properties: {operationId: {type: 'string'}}},
    },
    ...['questions_list', 'notifications_list', 'queue_get'].map(name => ({
      name,
      description: 'List fixture work',
      inputSchema: {type: 'object', properties: {goalId: {type: 'string'}}},
    })),
    {
      name: 'backlog_inspect',
      description: 'Inspect fixture backlog',
      inputSchema: {type: 'object', properties: {}},
    },
    {
      name: 'project_discover',
      description: 'Discover fixture projects',
      inputSchema: {type: 'object', properties: {}},
    },
  ];
  const errors = new Map();
  const token = 'a'.repeat(64);
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const {name, input} = JSON.parse(body);
    assert.equal(request.headers.authorization, 'Bearer ' + token);
    const failure = errors.get(name);
    response.writeHead(failure === 'http' ? 400 : 200, {'content-type': 'application/json'});
    response.end(
      JSON.stringify(
        failure === 'http'
          ? {error: 'fixture tool failed'}
          : failure === 'tool'
            ? {isError: true, status: 'failed'}
            : typeof failure === 'object'
              ? failure
              : name === 'tools_list'
                ? tools
                : name === 'goal_get'
                  ? {id: input.goalId, status: 'active'}
                  : {items: []},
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
  await saveJson(path.join(paths.state, 'connection.json'), {
    url: 'http://127.0.0.1:' + server.address().port,
    token,
  });
  return errors;
}

async function openBridge(t, paths, clientName = 'codex-mcp-client') {
  const child = spawn(process.execPath, [cli, '--home', paths.home, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let stderr = '',
    id = 0;
  child.stderr.on('data', chunk => (stderr += chunk));
  child.stdin.on('error', () => {});
  const exited = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    child.kill();
    await exited;
  });
  const send = message => child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
  const request = async (method, params) => {
    const requestId = ++id;
    send({id: requestId, method, params});
    for (;;) {
      const {value, done} = await messages.next();
      assert.ok(!done, stderr || 'Bridge closed');
      const reply = JSON.parse(value);
      if (reply.id === requestId) return reply;
    }
  };
  const initialized = await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: {name: clientName, version: '1'},
  });
  assert.ok(initialized.result, JSON.stringify(initialized));
  send({method: 'notifications/initialized'});
  return {request, call: (name, args = {}) => request('tools/call', {name, arguments: args})};
}

test('MCP request view reads the exact saved goal without recording project activity', async t => {
  const {paths} = await fixture(t);
  assert.equal(run(paths).status, 0);
  const coordinator = new Coordinator({root: paths.state});
  t.after(() => coordinator.close());
  const dispatcher = new Dispatcher({c: coordinator, config: {beta: true}});
  const token = 'a'.repeat(64),
    api = await startApi({dispatcher, token, viewerToken: 'b'.repeat(64)});
  t.after(() => api.close());
  await saveJson(path.join(paths.state, 'connection.json'), {url: api.url, token});
  const goal = coordinator.prepareLegacyGoal(
    {
      submissionId: 'mcp-request-goal',
      objective: 'Preserve Σ and “ß”.',
      acceptance: ['Match the saved wording exactly.'],
      mode: 'codex_only',
      environment: 'fixture',
    },
    'mcp-request-goal-prepare',
  );
  const bridge = await openBridge(t, paths);
  const tools = (await bridge.request('tools/list', {})).result.tools;
  assert.deepEqual(tools.find(tool => tool.name === 'goal_get').inputSchema.properties.view.enum, [
    'snapshot',
    'request',
  ]);
  const reply = response => JSON.parse(response.result.content[0].text);
  const revision = coordinator.store.revision(),
    goalId = goal.id;
  assert.equal(await readHostConnection(paths, {includeProject: true}), null);
  assert.deepEqual(reply(await bridge.call('goal_get', {goalId, view: 'request'})), {
    id: goalId,
    hash: goal.hash,
    version: goal.version,
    status: 'draft',
    objective: goal.manifest.objective,
    acceptance: goal.manifest.acceptance,
  });
  assert.equal(await readHostConnection(paths, {includeProject: true}), null);
  const full = reply(await bridge.call('goal_get', {goalId}));
  assert.equal(full.manifest.objective, goal.manifest.objective);
  assert.deepEqual(full.tasks, []);
  assert.equal((await readHostConnection(paths, {includeProject: true})).kind, 'tool_call');
  assert.equal(coordinator.store.revision(), revision);
});

test('only a saved draft or a matching inbox item records use of a customer project', async t => {
  for (const final of ['assignment_prepare', 'owner_inbox']) {
    await t.test(final, async t => {
      const {paths, codex} = await fixture(t);
      const original = {
        schema: 2,
        host: {id: 'codex', options: {}},
        providers: [],
        defaults: {workerId: null, plannerWorkerId: null, review: {source: 'host', hostId: 'codex'}},
        execution: {backend: 'codex-sandbox', backendRevision: 1},
        codexPath: codex,
        serviceMaxConcurrentTasks: 1,
        capacityGroups: [],
      };
      await saveJson(paths.config, original);
      const results = await bridgeCoordinator(t, paths);
      const bridge = await openBridge(t, paths);
      const manifest = {project: {repo: '/sample/project'}};
      const itemId = 'approval-saved';
      const prepare = () => bridge.call('assignment_prepare', {manifest});
      const readItem = () => bridge.call('owner_inbox', {itemId});
      const observation = () => readHostConnection(paths, {includeProject: true});
      for (const declined of [
        {status: 'needs_input', issues: [{code: 'dirty_repository'}]},
        {status: 'prepared'},
      ]) {
        results.set('assignment_prepare', declined);
        assert.ok((await prepare()).result);
        assert.equal(await observation(), null);
      }
      for (const items of [[], [{id: 'approval-elsewhere'}]]) {
        results.set('owner_inbox', {items});
        assert.ok((await readItem()).result);
        assert.equal(await observation(), null);
      }
      for (const items of [[], [{id: itemId, goalId: 'another'}]]) {
        results.set('owner_inbox', {items});
        assert.ok((await bridge.call('owner_inbox', {goalId: 'saved'})).result);
        assert.equal(await observation(), null);
        assert.ok((await bridge.call('owner_inbox', {itemId, goalId: 'saved'})).result);
        assert.equal(await observation(), null);
      }
      for (const name of ['queue_get', 'questions_list', 'notifications_list']) {
        for (const rows of [[], [{id: 'elsewhere', goalId: 'other'}]]) {
          results.set(name, name === 'queue_get' ? {execution: rows, review: []} : rows);
          assert.ok((await bridge.call(name, {goalId: 'saved'})).result);
          assert.equal(await observation(), null);
        }
      }
      for (const status of ['pending', 'running', 'failed']) {
        const operation = {id: 'operation', name: 'native_start', taskId: 'missing', status};
        for (const [name, input] of [
          ['native_start', {taskId: 'missing'}],
          ['operation_get', {operationId: 'operation'}],
        ]) {
          results.set(name, operation);
          assert.ok((await bridge.call(name, input)).result);
          assert.equal(await observation(), null);
        }
      }
      results.set('assignment_prepare', {status: 'prepared', goalId: 'saved'});
      results.set('owner_inbox', {items: [{id: itemId, goalId: 'saved'}]});
      assert.ok((await (final === 'owner_inbox' ? readItem() : prepare())).result);
      assert.equal((await observation()).kind, 'tool_call');
      assert.equal(await readHostConnection(paths), null);
    });
  }
});

test(
  'host bridges record successful project use and explicit registry calls independently of maintenance',
  {timeout: 15000},
  async t => {
    const {paths, codex} = await fixture(t);
    const original = {
      schema: 2,
      host: {id: 'codex', options: {}},
      providers: [],
      defaults: {workerId: null, plannerWorkerId: null, review: {source: 'host', hostId: 'codex'}},
      execution: {backend: 'codex-sandbox', backendRevision: 1},
      codexPath: codex,
      serviceMaxConcurrentTasks: 1,
      capacityGroups: [],
    };
    await saveJson(paths.config, original);
    const errors = await bridgeCoordinator(t, paths);
    const codexBridge = await openBridge(t, paths);
    const listed = await codexBridge.request('tools/list', {});
    assert.ok(listed.result.tools.some(tool => tool.name === 'goal_get'));
    const ok = async reply => {
      const message = await reply;
      assert.ok(message.result && !message.result.isError, JSON.stringify(message));
    };
    const projectArgs = {goalId: 'private-project-contents'};
    const diagnostic = () => readHostConnection(paths, {includeProject: true});
    const legacyFile = path.join(paths.configDir, 'last-host-connection.json');
    await ok(codexBridge.call('connection_status'));
    await ok(codexBridge.call('project_discover'));
    await ok(codexBridge.call('queue_get'));
    const otherApp = await openBridge(t, paths, 'cursor');
    await ok(otherApp.call('goal_get', projectArgs));
    await ok(otherApp.call('registry_list'));
    assert.equal(await diagnostic(), null);
    const picker = listed.result.tools.find(tool => tool.name === 'choose_workflow');
    assert.ok(picker);
    const pickerPath = Object.keys(picker.inputSchema.properties).find(name =>
      /project|repo|root|cwd/i.test(name),
    );
    await codexBridge.call(picker.name, pickerPath ? {[pickerPath]: paths.home} : {});
    assert.equal(await diagnostic(), null);

    errors.set('registry_list', 'http');
    errors.set('goal_get', 'http');
    await codexBridge.call('registry_list');
    await codexBridge.call('goal_get', projectArgs);
    errors.delete('registry_list');
    errors.set('goal_get', 'tool');
    await codexBridge.call('goal_get', projectArgs);
    errors.delete('goal_get');
    assert.equal(await diagnostic(), null);

    const cursor = {
      ...original,
      host: {id: 'cursor', options: {}},
      defaults: {...original.defaults, review: {source: 'host', hostId: 'cursor'}},
    };
    await saveJson(paths.config, cursor);
    const cursorBridge = await openBridge(t, paths, 'cursor');
    await ok(codexBridge.call('goal_get', projectArgs));
    await ok(codexBridge.call('registry_list'));
    assert.equal(await diagnostic(), null);
    await ok(cursorBridge.call('goal_get', projectArgs));
    await ok(cursorBridge.call('registry_list'));
    assert.equal((await diagnostic()).hostId, 'cursor');

    await saveJson(paths.config, original);
    assert.equal(await diagnostic(), null);
    await ok(cursorBridge.call('goal_get', projectArgs));
    await ok(cursorBridge.call('registry_list'));
    assert.equal(await diagnostic(), null);

    await withLock(paths, async () => {
      await ok(codexBridge.call('goal_get', projectArgs));
      const project = await diagnostic();
      assert.equal(project?.kind, 'tool_call');
      assert.equal(project.hostId, 'codex');
      assert.equal(await readHostConnection(paths), null);
      const identity = hostConnectionIdentity(await readSettings(paths));
      const projectFile = path.join(paths.configDir, 'host-tool_call-' + identity.settingsHash + '.json');
      const before = await stat(projectFile);
      assert.equal(before.mode & 0o777, 0o600);
      assert.deepEqual(await bytes(projectFile), {schema: 1, ...identity, kind: 'tool_call', at: project.at});
      await ok(codexBridge.call('goal_get', projectArgs));
      assert.equal((await stat(projectFile)).ino, before.ino);
      await ok(codexBridge.call('registry_list'));
      const registry = await readHostConnection(paths);
      assert.equal(registry.kind, 'registry_call');
      assert.equal((await bytes(legacyFile)).hostId, 'cursor');
      assert.equal(await readHostConnection(paths, {settings: cursor}), null);
      assert.deepEqual(await diagnostic(), {...registry, projectCallAt: project.at});
    });
    await ok(codexBridge.call('registry_list'));
    const observed = await readHostConnection(paths, {settings: original});
    const identity = hostConnectionIdentity(original);
    assert.deepEqual(await bytes(legacyFile), {
      schema: 1,
      ...identity,
      kind: 'registry_call',
      at: observed.at,
    });
    assert.equal(await readHostConnection(paths, {settings: cursor}), null);
    await saveJson(paths.config, cursor);
    assert.equal((await diagnostic()).hostId, 'cursor');
    await saveJson(paths.config, original);
    assert.equal((await diagnostic()).hostId, 'codex');
    assert.ok((await diagnostic()).projectCallAt);
    const connect = run(paths, ['connect'], '');
    assert.equal(connect.status, 0, connect.stderr);
    assert.match(connect.stdout, /OK\s+Connection · Codex used Mosaic in a project at /);
    assert.match(connect.stdout, /last connection check at /);
  },
);

test('registry call evidence belongs to the saved settings and is invalidated by a host change', async t => {
  const {paths} = await fixture(t);
  await saveJson(paths.config, {
    schema: 2,
    host: {id: 'codex', options: {}},
    providers: [],
    defaults: {workerId: null, plannerWorkerId: null, review: {source: 'host', hostId: 'codex'}},
    execution: {backend: 'darwin-seatbelt', backendRevision: 2, runtimeFingerprint: 'a'.repeat(64)},
    nativeCheckRuntime: {
      schema: 1,
      artifactManifestPath: '/fixture/runtime/check-artifact/artifact-manifest.json',
      artifactManifestSha256: 'a'.repeat(64),
    },
    serviceMaxConcurrentTasks: 1,
    capacityGroups: [],
  });
  const settings = await readSettings(paths),
    identity = hostConnectionIdentity(settings);
  assert.equal(hostConnectionIdentity({schema: 1, worker: {apiKey: 'private'}}), null);
  assert.equal(await readHostConnection(paths), null);
  const legacyFile = path.join(paths.configDir, 'last-host-connection.json');
  const legacy = {schema: 1, ...identity, at: 1000};
  await saveJson(legacyFile, legacy);
  assert.deepEqual(await readHostConnection(paths), {kind: 'legacy_call', hostId: 'codex', at: 1000});
  await saveJson(legacyFile, {...legacy, kind: 'tool_call'});
  assert.equal(await readHostConnection(paths), null);
  await writeFile(legacyFile, '{');
  assert.equal(await readHostConnection(paths), null);

  await recordHostConnection(paths, identity, 'tool_call');
  const project = await readHostConnection(paths, {includeProject: true});
  assert.equal(project?.kind, 'tool_call');
  assert.equal(await readHostConnection(paths), null);
  await recordHostConnection(paths, identity);
  const receipt = await readHostConnection(paths);
  assert.equal(receipt.kind, 'registry_call');
  assert.equal(receipt.hostId, 'codex');
  assert.ok(Number.isSafeInteger(receipt.at));
  assert.deepEqual(await readHostConnection(paths, {includeProject: true}), {
    ...receipt,
    projectCallAt: project.at,
  });
  const registryFile = path.join(paths.configDir, 'host-registry_call-' + identity.settingsHash + '.json');
  const projectFile = path.join(paths.configDir, 'host-tool_call-' + identity.settingsHash + '.json');
  await writeFile(registryFile, '{');
  assert.deepEqual(await readHostConnection(paths), receipt);
  await chmod(legacyFile, 0o644);
  assert.equal(await readHostConnection(paths), null);
  assert.deepEqual(await readHostConnection(paths, {includeProject: true}), project);
  await rm(projectFile);
  await symlink(paths.config, projectFile);
  assert.equal(await recordHostConnection(paths, identity, 'tool_call').catch(() => false), false);
  assert.deepEqual(await bytes(paths.config), settings);

  await saveJson(paths.config, {
    ...settings,
    host: {id: 'cursor', options: {}},
    defaults: {...settings.defaults, review: {source: 'host', hostId: 'cursor'}},
  });
  await recordHostConnection(paths, identity);
  assert.equal(await readHostConnection(paths), null);
});

test(
  'portable setup uses the blue Mosaic mark and arrow keys to go back, select a host and save',
  {skip: process.platform !== 'darwin'},
  () => {
    const {transcript, result} = terminalSetup([
      ['Pick your coding app', '\x1b[B\x1b[B\r'],
      ['Choose a worker', '\x1b'],
      ['Pick your coding app', '\x1b[A\r'],
      ['Choose a worker', '\r'],
      ['Finish setup', '\x1b'],
      ['Choose a worker', '\r'],
      // Enter alone saves: Save setup is the default final choice.
      ['Finish setup', '\r'],
    ]);
    assert.match(transcript, /\x1b\[1;94m▛▀▖     ▗▀▜/u);
    const plain = stripVTControlCharacters(transcript);
    assert.match(plain, /╭─{44}╮/u);
    assert.match(plain, /1\/3  Pick your coding app/u);
    assert.match(plain, /2\/3  Choose a worker/u);
    assert.match(plain, /3\/3  Finish setup/u);
    assert.match(plain, /│  › /u);
    assert.match(transcript, /First-time setup/);
    assert.doesNotMatch(transcript, /\x1b\[(?:[4-5][0-9]|10[0-7])m/u);
    assert.match(transcript, /Start the trial coordinator/);
    assert.match(transcript, /Coding app connection still needs verification/);
    assert.equal(result.saved, true);
    assert.equal(result.host, 'claude-code');
  },
);

for (const exit of ['q', '\x03'])
  test(
    `narrow setup shows the Mosaic mark and cancels safely with ${exit === 'q' ? 'q' : 'Ctrl+C'}`,
    {skip: process.platform !== 'darwin'},
    () => {
      const {transcript, result} = terminalSetup([['Pick your coding app', exit]], {width: 38});
      assert.match(transcript, /▛▚  ▞▜[^\r\n]*Mosaic[^\r\n]*\r?\n {2}\x1b\[1;94m▌ ▚▞ ▐/u);
      assert.equal(result.host, undefined);
      assert.equal(result.credentialsWritten, false);
      assert.match(result.error ?? transcript, /Setup (?:interrupted|exited|cancelled)/i);
    },
  );

test(
  'an open setup menu redraws at the new width without a navigation key',
  {skip: process.platform !== 'darwin'},
  () => {
    const {transcript, result} = terminalSetup(
      [
        ['q / Ctrl+C exit', 76],
        ['Up/Down move | Enter confirm | q / Ctrl+C exit', 38],
        ['q / Ctrl+C exit', 'q'],
      ],
      {width: 38},
    );
    // Title, five apps and two narrow footer lines: the redraw moves up eight lines.
    assert.match(transcript, /q \/ Ctrl\+C exit\r?\n\x1b\[1G\x1b\[8A/u);
    assert.equal(result.host, undefined);
    assert.equal(result.credentialsWritten, false);
  },
);

test(
  'a narrow worker menu gives option labels priority over the rail',
  {skip: process.platform !== 'darwin'},
  () => {
    const {transcript, result} = terminalSetup(
      [
        ['Pick your coding app', '\r'],
        ['Choose a worker', 'q'],
      ],
      {width: 24},
    );
    const plain = stripVTControlCharacters(transcript);
    assert.match(plain, /^ {2}Remote model server\r?$/mu);
    assert.match(plain, /^ {2}Two or three workers\r?$/mu);
    assert.equal(result.credentialsWritten, false);
  },
);

for (const policy of [{plain: true}, {terminal: 'dumb'}])
  test(
    `plain portable setup accepts numbered answers for ${policy.plain ? 'NO_COLOR' : 'TERM=dumb'}`,
    {skip: process.platform !== 'darwin'},
    () => {
      const {transcript, result} = terminalSetup(
        [
          ['Choose host [1]: ', '3\r'],
          ['Choose worker setup [4]: ', '4\r'],
          ['Show technical settings details? [y/N] ', 'n\r'],
          ['Run optional model discovery check? [y/N] ', 'n\r'],
          ['Run optional inference connectivity test with that fixed setup-only message? [y/N] ', 'n\r'],
          ['Apply this exact setup and managed host binding? [y/N] ', 'y\r'],
        ],
        policy,
      );
      assert.doesNotMatch(transcript, /\x1b\[1;94m|▛▚|╭|1\/3/u);
      assert.equal(result.host, 'cursor');
      assert.equal(result.saved, true);
    },
  );

test(
  'pasted bearer key stays hidden after navigating with arrow keys',
  {skip: process.platform !== 'darwin'},
  () => {
    const key = 'mosaic-fixture-secret-should-stay-hidden';
    const {transcript, result} = terminalSetup([
      ['Pick your coding app', '\r'],
      ['Choose a worker', '\x1b[B\r'],
      ['API base URL: ', 'http://127.0.0.1:1/v1\r'],
      ['Model ID: ', 'demo-model\r'],
      ['Does this endpoint require an API bearer key? [y/N] ', 'y\r' + key + '\r'],
      ['Finish setup', 'q'],
    ]);
    assert.match(transcript, /Bearer key \(hidden\)/);
    assert.ok(!transcript.includes(key));
    assert.equal(result.host, undefined);
    assert.equal(result.credentialsWritten, false);
  },
);

test(
  'OpenRouter saves from the review menu with its key hidden and no setup requests',
  {skip: process.platform !== 'darwin'},
  () => {
    const key = 'mosaic-fixture-openrouter-key';
    const {transcript, result} = terminalSetup([
      ['Pick your coding app', '\r'],
      ['Choose a worker', '3\r'],
      ['Choose a hosted provider', '4\r'],
      ['Model ID (e.g. moonshotai/kimi-k3.1-pro): ', 'moonshotai/kimi-k3.1-pro\r'],
      ['OpenRouter API key (hidden): ', key + '\r'],
      ['Finish setup', 'y\r'],
    ]);
    assert.match(transcript, /coding app, which may use its cloud service/);
    assert.match(transcript, /Approved task context leaves this Mac/);
    assert.match(transcript, /Connection checks are optional/);
    assert.match(transcript, /Provider connection untested/);
    assert.doesNotMatch(transcript, /GET https:|POST https:|Exact private setup preview/);
    assert.match(
      transcript,
      /Worker\s+OpenRouter\s+Model\s+moonshotai\/kimi-k3\.1-pro\s+API URL\s+https:\/\/openrouter\.ai\/api\/v1/,
    );
    assert.ok(!transcript.includes(key));
    assert.equal(result.saved, true);
    assert.equal(result.credentialsWritten, true);
  },
);

test(
  'the review menu keeps technical details and separately approved provider checks available',
  {skip: process.platform !== 'darwin'},
  () => {
    const endpoint = 'http://127.0.0.1:1/v1';
    const {transcript, result} = terminalSetup([
      ['Pick your coding app', '\r'],
      ['Choose a worker', '1\r'],
      ['API base URL: ', endpoint + '\r'],
      ['Model ID: ', 'demo-model\r'],
      ['Does this endpoint require an API bearer key? [y/N] ', 'n\r'],
      ['Finish setup', 'd\r'],
      ['Exact private setup preview', ''],
      ['Finish setup', 't\r'],
      ['Check the worker model list?', '\r'],
      ['Test the worker connection?', '\r'],
      ['zero setup POSTs', ''],
      ['Finish setup', 'y\r'],
    ]);
    assert.match(transcript, /GET http:\/\/127\.0\.0\.1:1\/v1\/models/);
    assert.match(transcript, /POST http:\/\/127\.0\.0\.1:1\/v1\/chat\/completions/);
    assert.match(transcript, /Optional inference sends the configured key and a setup-only message/);
    assert.match(transcript, /zero setup POSTs/);
    assert.equal(result.saved, true);
  },
);

test(
  'mistaken key at the custom URL prompt is hidden and the URL can be retried',
  {skip: process.platform !== 'darwin'},
  () => {
    const wrong = 'sk-or-v1-synthetic-mistaken-url-entry';
    const {transcript, result} = terminalSetup([
      ['Pick your coding app', '\r'],
      ['Choose a worker', '3\r'],
      ['Choose a hosted provider', '5\r'],
      ['API base URL: ', wrong + '\r'],
      [
        'Enter the server URL here. The key prompt comes later.\r\nAPI base URL: ',
        'https://api.example/v1\r',
      ],
      ['Model ID: ', 'example-model\r'],
      ['Does this endpoint require an API bearer key? [y/N] ', 'n\r'],
      ['Finish setup', 'q'],
    ]);
    assert.ok(!transcript.includes(wrong));
    assert.equal(result.credentialsWritten, false);
    assert.equal(result.host, undefined);
  },
);

test(
  'plain interactive hosted setup also hides and retries a mistaken URL',
  {skip: process.platform !== 'darwin'},
  () => {
    const wrong = 'sk-or-v1-synthetic-plain-mistaken-url';
    const {transcript, result} = terminalSetup(
      [
        ['Choose host [1]: ', '1\r'],
        ['Choose worker setup [4]: ', '3\r'],
        ['API base URL: ', wrong + '\r'],
        ['The key prompt comes later.\r\nAPI base URL: ', 'https://api.example/v1\r'],
        ['Model ID: ', 'example-model\r'],
        ['Does this endpoint require an API bearer key? [y/N] ', 'n\r'],
        ['Show technical settings details? [y/N] ', 'n\r'],
        ['Run optional model discovery check? [y/N] ', 'n\r'],
        ['Run optional inference connectivity test with that fixed setup-only message? [y/N] ', 'n\r'],
        ['Apply this exact setup and managed host binding? [y/N] ', 'n\r'],
      ],
      {plain: true},
    );
    assert.ok(!transcript.includes(wrong));
    assert.equal(result.credentialsWritten, false);
    assert.equal(result.host, undefined);
  },
);

test('guided setup hides and retries a mistaken worker URL', {skip: process.platform !== 'darwin'}, () => {
  const wrong = 'sk-or-v1-synthetic-guided-mistaken-url';
  const {transcript, result} = terminalSetup([
    ['Pick your coding app', '\r'],
    ['Choose a worker', '6\r'],
    ['How many workers? 2 or 3 [3]: ', '2\r'],
    ['Choose for worker 1 [1]: ', '3\r'],
    ['Worker 1 API base URL: ', wrong + '\r'],
    ['The key prompt comes later.\r\nWorker 1 API base URL: ', 'https://api.example/v1\r'],
    ['Worker 1 Model ID: ', '\x03'],
  ]);
  assert.ok(!transcript.includes(wrong));
  assert.equal(result.credentialsWritten, false);
  assert.equal(result.host, undefined);
});
