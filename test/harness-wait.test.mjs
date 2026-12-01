import test from 'node:test';
import assert from 'node:assert/strict';

async function helper() {
  const module = await import('../src/harness/wait.mjs').catch(() => ({}));
  assert.equal(typeof module.waitForState, 'function', 'deterministic waiting helper is missing');
  return module.waitForState;
}
function fixture(states, events = []) {
  let time = 1000;
  const calls = [],
    gaps = [];
  return {
    calls,
    gaps,
    now: () => time,
    sleep: async ms => {
      gaps.push(ms);
      time += ms;
    },
    invoke: async (name, input, options) => {
      calls.push({name, input, timeoutMs: options?.timeoutMs});
      if (name === 'events_wait') return events.shift() ?? {events: [], cursor: 0};
      return {
        id: 'saved-id',
        status: states.length > 1 ? states.shift() : states[0],
        privateOutput: 'SECRET',
      };
    },
  };
}
// These literal mappings were inspected in baseline coordinator/tools/native/legacy lifecycle.
const ready = [
  'accepted',
  'awaiting_review',
  'awaiting_supervisor',
  'awaiting_user',
  'awaiting_legacy_review',
  'ready_to_integrate',
  'codex_ready',
];
const attention = ['failed', 'partial', 'cancelled', 'stopped', 'paused', 'uncertain', 'blocked'];
const pending = ['queued', 'running', 'suspended', 'codex_active', 'taking_over', 'legacy_reviewing'];
test('already accepted with no new event returns immediately, without model output', async () => {
  const wait = await helper(),
    f = fixture(['accepted']);
  const result = await wait({...f, target: 'task', id: 'saved-id'});
  assert.equal(result.outcome, 'ready');
  assert.equal(result.status, 'accepted');
  assert.equal(result.checks, 1);
  assert.deepEqual(
    f.calls.map(c => c.name),
    ['task_get'],
  );
  assert.ok(!JSON.stringify(result).includes('SECRET'));
});
test('baseline action and terminal task states return actual status with zero waits', async () => {
  const wait = await helper();
  for (const status of [...ready, ...attention]) {
    const f = fixture([status]),
      r = await wait({...f, target: 'task', id: 'saved-id'});
    assert.equal(r.outcome, ready.includes(status) ? 'ready' : 'attention');
    assert.equal(r.status, status);
    assert.equal(f.calls.length, 1);
  }
});
test('every baseline active task state waits rather than claiming acceptance', async () => {
  const wait = await helper();
  for (const status of pending) {
    const f = fixture([status]),
      r = await wait({...f, target: 'task', id: 'saved-id', timeoutMs: 500});
    assert.equal(r.outcome, 'timeout');
    assert.equal(r.status, status);
    assert.ok(f.calls.some(c => c.name === 'events_wait'));
  }
});
test('operation completed/failed/retryable and pending use their own authoritative getter', async () => {
  const wait = await helper();
  for (const [status, want] of [
    ['completed', 'ready'],
    ['failed', 'attention'],
    ['retryable', 'attention'],
    ['pending', 'timeout'],
  ]) {
    const f = fixture([status]),
      r = await wait({...f, target: 'operation', id: 'saved-id', timeoutMs: 500});
    assert.equal(r.outcome, want);
    assert.equal(f.calls[0].name, 'operation_get');
    assert.deepEqual(f.calls[0].input, {operationId: 'saved-id'});
  }
});
test('empty wait then result hint rechecks state and stops without extra empty polling', async () => {
  const wait = await helper(),
    f = fixture(
      ['running', 'running', 'accepted'],
      [
        {events: [], cursor: 0},
        {events: [{seq: 3, type: 'task.result', taskId: 'saved-id'}], cursor: 3},
      ],
    );
  const r = await wait({...f, target: 'task', id: 'saved-id'});
  assert.equal(r.status, 'accepted');
  assert.equal(r.cursor, 3);
  assert.equal(r.lastEventSeq, 3);
  assert.deepEqual(
    f.calls.map(c => c.name),
    ['task_get', 'events_wait', 'task_get', 'events_wait', 'task_get'],
  );
  assert.deepEqual(f.gaps, [250]);
});
test('unrelated 200-event storms are hints only, monotone cursors and at most40 requests', async () => {
  const wait = await helper(),
    events = Array.from({length: 25}, (_, i) => ({
      events: Array.from({length: 200}, (_, j) => ({
        seq: i * 200 + j + 1,
        type: 'task.result',
        taskId: 'other',
      })),
      cursor: (i + 1) * 200,
    })),
    f = fixture(['running'], events),
    r = await wait({...f, target: 'task', id: 'saved-id', timeoutMs: 300000});
  assert.equal(r.outcome, 'timeout');
  assert.equal(r.reason, 'request_limit');
  assert.ok(r.checks <= 40);
  assert.ok(f.calls.length <= 40);
  assert.equal(f.calls.at(-1).name, 'task_get');
  assert.ok(r.cursor >= 3800);
});
test('duplicate and old cursors never move backwards', async () => {
  const wait = await helper(),
    f = fixture(
      ['running', 'running', 'running', 'accepted'],
      [
        {events: [{seq: 9}], cursor: 9},
        {events: [{seq: 2}], cursor: 2},
        {events: [], cursor: 0},
      ],
    );
  const r = await wait({...f, target: 'task', id: 'saved-id'});
  assert.equal(r.cursor, 9);
  assert.equal(r.lastEventSeq, 9);
  assert.deepEqual(
    f.calls.filter(c => c.name === 'events_wait').map(c => c.input.after),
    [0, 9, 9],
  );
});
test('immediate empty backend sleeps and cannot spin past its original deadline', async () => {
  const wait = await helper(),
    f = fixture(['running']),
    r = await wait({...f, target: 'task', id: 'saved-id', timeoutMs: 600});
  assert.equal(r.outcome, 'timeout');
  assert.deepEqual(f.gaps, [250, 250, 100]);
  assert.equal(f.calls.length, 7);
  assert.ok(f.calls.every(c => c.timeoutMs > 0 && c.timeoutMs <= 600));
});
test('invalid helper input rejected before invoking', async () => {
  const wait = await helper();
  for (const input of [
    {target: 'bad', id: 'x'},
    {target: 'task', id: ''},
    {target: 'task', id: 'x'.repeat(257)},
    {target: 'task', id: 'x', timeoutMs: 0},
    {target: 'task', id: 'x', timeoutMs: NaN},
    {target: 'task', id: 'x', timeoutMs: 300001},
  ])
    await assert.rejects(
      () => wait({...input, invoke: () => assert.fail('invalid dispatch')}),
      /Invalid wait input/,
    );
});
test('unknown, missing and malformed states fail closed with bounded redacted output', async () => {
  const wait = await helper();
  for (const value of [null, {}, {status: 'SECRET'}, {id: 'other', status: 'accepted'}]) {
    const r = await wait({target: 'task', id: 'saved-id', invoke: async () => value});
    assert.ok(['unsupported_state', 'unavailable'].includes(r.outcome));
    assert.equal(r.status, null);
    assert.ok(!JSON.stringify(r).includes('SECRET'));
  }
});
test('unavailable errors redact provider/path/token text and never retry', async () => {
  const wait = await helper();
  let n = 0;
  const r = await wait({
    target: 'task',
    id: 'x',
    invoke: async () => {
      n++;
      throw Error('/private/SECRET token');
    },
  });
  assert.equal(r.outcome, 'unavailable');
  assert.equal(n, 1);
  assert.ok(!JSON.stringify(r).includes('SECRET'));
});
test('pre-aborted and in-flight cancellation close only observation', async () => {
  const wait = await helper(),
    a = new AbortController();
  a.abort();
  assert.equal(
    (await wait({target: 'task', id: 'x', signal: a.signal, invoke: () => assert.fail()})).outcome,
    'cancelled',
  );
  const b = new AbortController();
  let received;
  const p = wait({
    target: 'task',
    id: 'x',
    signal: b.signal,
    invoke: async (n, i, o) => {
      received = o.signal;
      return new Promise(() => {});
    },
  });
  await Promise.resolve();
  b.abort();
  assert.equal((await p).outcome, 'cancelled');
  assert.equal(received.aborted, true);
});
test('hung request is bounded by remaining helper window', async () => {
  const wait = await helper();
  const start = Date.now();
  const r = await wait({target: 'task', id: 'x', timeoutMs: 20, invoke: async () => new Promise(() => {})});
  assert.equal(r.outcome, 'timeout');
  assert.ok(Date.now() - start < 1000);
  assert.equal(r.checks, 1);
});

import {mkdtemp, writeFile, readFile, readdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const cli = fileURLToPath(new URL('../src/harness/cli.mjs', import.meta.url));
async function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '',
      stderr = '';
    child.stdout.on('data', b => (stdout += b));
    child.stderr.on('data', b => (stderr += b));
    child.on('error', reject);
    child.on('exit', code => resolve({code, stdout, stderr}));
  });
}
async function serverFixture(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harness-wait-')),
    seen = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const b of req) raw += b;
    seen.push({url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw)});
    await fn(req, res, seen.at(-1));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  await writeFile(
    path.join(root, 'connection.json'),
    JSON.stringify({url, token: 'PRIVATE_TOKEN_MUST_STAY_PRIVATE_000000'}),
  );
  return {root, url, seen, close: () => new Promise(r => server.close(r))};
}
test('wait CLI explicit root/task returns bounded JSON and exit0 without creating state', async () => {
  const f = await serverFixture((req, res) =>
    res.end(JSON.stringify({id: 'saved-id', status: 'accepted', result: 'SECRET'})),
  );
  try {
    const r = await run(['wait', '--root', f.root, '--task', 'saved-id']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).status, 'accepted');
    assert.equal(f.seen.length, 1);
    assert.deepEqual(f.seen[0].body, {name: 'task_get', input: {taskId: 'saved-id'}});
    assert.deepEqual(await readdir(f.root), ['connection.json']);
    assert.ok(!r.stdout.includes('SECRET'));
  } finally {
    await f.close();
  }
});
test('CLI requires explicit root and exclusive target, rejects duplicate/unknown/invalid timeout before IO', async () => {
  for (const args of [
    ['wait', '--task', 'x'],
    ['wait', '--root', '/no', '--task', 'x', '--operation', 'x'],
    ['wait', '--root', '/no'],
    ['wait', '--root', '/no', '--task', 'x', '--task', 'y'],
    ['wait', '--root', '/no', '--task', 'x', '--timeout-ms', 'NaN'],
    ['wait', '--root', '/no', '--task', 'x', '--timeout-ms', '0'],
    ['wait', '--root', '/no', '--task', 'x', '--unknown', 'y'],
  ]) {
    const r = await run(args);
    assert.equal(r.code, 2);
    assert.ok(!r.stderr.includes('/no'));
    assert.ok(!r.stdout.includes('token'));
  }
});
test('CLI attention exit3, unknown state exit2 and operation getter', async () => {
  for (const [status, want] of [
    ['retryable', 3],
    ['SECRET', 2],
    ['completed', 0],
  ]) {
    const f = await serverFixture((req, res) => res.end(JSON.stringify({id: 'saved-id', status})));
    try {
      const r = await run(['wait', '--root', f.root, '--operation', 'saved-id']);
      assert.equal(r.code, want, r.stderr);
      assert.equal(f.seen[0].body.name, 'operation_get');
      assert.ok(!r.stdout.includes('SECRET'));
    } finally {
      await f.close();
    }
  }
});
test('loopback connection rejects credentials/nonloopback/path/query/hash and redacts bytes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harness-wait-bad-'));
  for (const url of [
    'http://user:SECRET@127.0.0.1:1',
    'http://example.com',
    'https://127.0.0.1',
    'http://127.0.0.1/private',
    'http://127.0.0.1/?SECRET',
    'http://127.0.0.1/#SECRET',
    'http://127.1:1',
  ]) {
    await writeFile(path.join(root, 'connection.json'), JSON.stringify({url, token: 'SECRET'.repeat(8)}));
    const r = await run(['wait', '--root', root, '--task', 'saved-id']);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).reason, 'invalid_connection');
    assert.ok(!JSON.stringify(r).includes('SECRET'));
  }
});
test('HTTP auth/invalidJSON/oversize/redirect errors remain bounded and redacted without retry', async () => {
  for (const kind of ['auth', 'json', 'size', 'redirect']) {
    const f = await serverFixture((req, res) => {
      if (kind === 'auth') {
        res.writeHead(403);
        res.end('SECRET');
      }
      if (kind === 'json') res.end('SECRET invalid');
      if (kind === 'size') res.end('SECRET'.repeat(400000));
      if (kind === 'redirect') {
        res.writeHead(302, {location: 'http://example.com/SECRET'});
        res.end();
      }
    });
    try {
      const r = await run(['wait', '--root', f.root, '--task', 'saved-id']);
      assert.equal(r.code, 2, r.stderr);
      assert.equal(f.seen.length, 1);
      assert.ok(!JSON.stringify(r).includes('SECRET'));
      if (kind === 'auth') assert.equal(JSON.parse(r.stdout).reason, 'access_denied');
    } finally {
      await f.close();
    }
  }
});
test('connection missing is fixed unavailable and help/import create no state', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harness-wait-missing-'));
  let r = await run(['wait', '--root', root, '--task', 'saved-id']);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).outcome, 'unavailable');
  r = await run(['wait', '--help']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('wait --root'));
  assert.deepEqual(await readdir(root), []);
});
test('nonregular connection is refused without blocking process', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harness-wait-dir-'));
  const {mkdir} = await import('node:fs/promises');
  await mkdir(path.join(root, 'connection.json'));
  const r = await run(['wait', '--root', root, '--task', 'x']);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).reason, 'invalid_connection');
});
test('observation lost after running state reports null status rather than stale availability', async () => {
  const wait = await helper();
  let n = 0;
  const r = await wait({
    target: 'task',
    id: 'saved-id',
    invoke: async () => {
      if (++n === 1) return {id: 'saved-id', status: 'running'};
      throw Error('PRIVATE');
    },
  });
  assert.equal(r.outcome, 'unavailable');
  assert.equal(r.status, null);
});

import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {startApi} from '../src/harness/api.mjs';
import {waitClient} from '../src/harness/wait-client.mjs';
async function realFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'harness-wait-real-')),
    c = new Coordinator({root}),
    g = c.prepareGoal(
      {
        submissionId: 'wait-goal',
        objective: 'Observe fixture',
        acceptance: ['Saved state'],
        mode: 'codex_only',
        environment: 'fixture',
        project: null,
      },
      'prepare',
    );
  c.activateGoal({goalId: g.id, hash: g.hash}, 'activate');
  const task = c.submitTask(
    {
      goalId: g.id,
      submissionId: 'wait-task',
      kind: 'consult',
      objective: 'Saved fixture text',
      acceptance: ['Text'],
      actor: 'codex',
    },
    'submit',
  );
  c.startNativeText({taskId: task.id}, 'start');
  const seen = [],
    dispatcher = new Dispatcher({c, worker: {}}),
    token = 'operator_fixture_key_0000000000000000',
    viewer = 'viewer_fixture_key_000000000000000000';
  const api = await startApi({
    dispatcher: {
      tools: () => dispatcher.tools(),
      invoke: (name, input) => {
        seen.push(name);
        return dispatcher.invoke(name, input);
      },
    },
    token,
    viewerToken: viewer,
  });
  await writeFile(path.join(root, 'connection.json'), JSON.stringify({url: api.url, token}));
  return {
    root,
    c,
    g,
    task,
    seen,
    api,
    viewer,
    close: async () => {
      await api.close();
      c.close();
    },
  };
}
function logical(c) {
  return JSON.stringify(
    ['records', 'submissions', 'commands', 'events', 'requests'].map(table =>
      c.store.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all(),
    ),
  );
}
test('real read-only API observes delayed completion and already-finished state without fake events or mutations', async () => {
  const f = await realFixture();
  try {
    const before = f.c.getTask(f.task.id);
    const timer = setTimeout(
      () => f.c.finishNativeText({taskId: f.task.id, content: 'Fixture completed'}, 'finish'),
      350,
    );
    const r = await (
      await helper()
    )({invoke: waitClient(f.root), target: 'task', id: f.task.id, timeoutMs: 2000});
    clearTimeout(timer);
    assert.equal(r.outcome, 'ready');
    assert.equal(r.status, 'accepted');
    assert.ok(f.seen.includes('events_wait'));
    const final = f.c.getTask(f.task.id);
    assert.equal(final.deadline, before.deadline);
    assert.deepEqual(final.spent, before.spent);
    const snapshot = logical(f.c);
    f.seen.length = 0;
    assert.equal(
      (await (await helper())({invoke: waitClient(f.root), target: 'task', id: f.task.id})).status,
      'accepted',
    );
    assert.deepEqual(f.seen, ['task_get']);
    assert.equal(logical(f.c), snapshot);
  } finally {
    await f.close();
  }
});
test('actual viewer credential gets denial with no operator fallback', async () => {
  const f = await realFixture();
  try {
    await writeFile(path.join(f.root, 'connection.json'), JSON.stringify({url: f.api.url, token: f.viewer}));
    const snapshot = logical(f.c),
      r = await run(['wait', '--root', f.root, '--task', f.task.id]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).reason, 'access_denied');
    assert.equal(logical(f.c), snapshot);
    assert.deepEqual(f.seen, []);
  } finally {
    await f.close();
  }
});
test(
  'SIGINT and SIGKILL waiter lifecycle leave same task, deadlines, counters and ownership unchanged',
  {timeout: 30000},
  async () => {
    const f = await realFixture();
    const bounded = async (promise, ms, message) => {
      let timer;
      try {
        return await Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error(message)), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const startupDelay =
      'data:text/javascript,' + encodeURIComponent('await new Promise(resolve=>setTimeout(resolve,350));');
    try {
      for (const signal of ['SIGINT', 'SIGKILL']) {
        const snapshot = logical(f.c),
          seenBefore = f.seen.length;
        const child = spawn(
          process.execPath,
          [
            '--import',
            startupDelay,
            cli,
            'wait',
            '--root',
            f.root,
            '--task',
            f.task.id,
            '--timeout-ms',
            '10000',
          ],
          {stdio: ['ignore', 'pipe', 'pipe']},
        );
        let stdout = '',
          stderr = '',
          closed;
        child.stdout.on('data', b => (stdout += b));
        child.stderr.on('data', b => (stderr += b));
        const ended = new Promise(resolve => {
          child.once('error', error => {
            closed = {error};
            resolve(closed);
          });
          child.once('close', (code, killed) => {
            closed = {code, killed};
            resolve(closed);
          });
        });
        try {
          // This request can only occur after the CLI has installed its signal
          // handlers and entered observation. The preload makes slow startup real.
          const readyDeadline = Date.now() + 5000;
          while (!f.seen.slice(seenBefore).includes('task_get')) {
            assert.equal(closed, undefined, 'Waiter exited before observing: ' + stderr);
            assert.ok(
              Date.now() < readyDeadline,
              'Waiter did not enter observation before the startup deadline',
            );
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          assert.equal(child.kill(signal), true);
          const result = await bounded(ended, 5000, 'Waiter did not terminate after ' + signal);
          assert.equal(result.error, undefined);
          if (signal === 'SIGINT') {
            assert.equal(result.code, 3, stderr);
            assert.equal(JSON.parse(stdout).outcome, 'cancelled');
          } else assert.equal(result.killed, 'SIGKILL');
          assert.equal(logical(f.c), snapshot);
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          await bounded(ended, 3000, 'Owned waiter did not close after cleanup');
        }
      }
      f.c.finishNativeText({taskId: f.task.id, content: 'After observer restart'}, 'finish');
      const snapshot = logical(f.c),
        observer = spawn(
          process.execPath,
          [cli, 'wait', '--root', f.root, '--task', f.task.id, '--timeout-ms', '2000'],
          {stdio: ['ignore', 'pipe', 'pipe']},
        );
      let output = '',
        errors = '';
      observer.stdout.on('data', b => (output += b));
      observer.stderr.on('data', b => (errors += b));
      const observed = new Promise(resolve => {
        observer.once('error', error => resolve({error}));
        observer.once('close', (code, killed) => resolve({code, killed}));
      });
      try {
        const r = await bounded(observed, 5000, 'Restarted observer did not terminate');
        assert.equal(r.error, undefined);
        assert.equal(r.code, 0, errors);
        assert.equal(JSON.parse(output).status, 'accepted');
        assert.equal(logical(f.c), snapshot);
      } finally {
        if (observer.exitCode === null && observer.signalCode === null) observer.kill('SIGKILL');
        await bounded(observed, 3000, 'Owned restarted observer did not close after cleanup');
      }
    } finally {
      await f.close();
    }
  },
);
const launcher = fileURLToPath(
  new URL('../.agents/skills/frontier-harness/scripts/harness.mjs', import.meta.url),
);
async function runLauncher(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, ...args], {
      env: {...process.env, ...env},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '';
    child.stdout.on('data', b => (stdout += b));
    child.stderr.on('data', b => (stderr += b));
    child.on('error', reject);
    child.on('exit', code => resolve({code, stdout, stderr}));
  });
}
test('portable launcher cannot infer wait root from private config and preserves invalid-input exit2', async () => {
  const f = await serverFixture((req, res) => res.end(JSON.stringify({id: 'saved-id', status: 'accepted'})));
  try {
    const config = path.join(f.root, 'launcher.json');
    await writeFile(config, JSON.stringify({dataDir: f.root}));
    const env = {FRONTIER_HARNESS_CONFIG: config};
    const missing = await runLauncher(['wait', '--task', 'saved-id'], env);
    assert.equal(missing.code, 2);
    assert.equal(f.seen.length, 0);
    const invalid = await runLauncher(
      ['wait', '--root', f.root, '--task', 'saved-id', '--timeout-ms', 'NaN'],
      env,
    );
    assert.equal(invalid.code, 2);
    const ready = await runLauncher(['wait', '--root', f.root, '--task', 'saved-id'], env);
    assert.equal(ready.code, 0, ready.stderr);
    assert.equal(JSON.parse(ready.stdout).status, 'accepted');
  } finally {
    await f.close();
  }
});
