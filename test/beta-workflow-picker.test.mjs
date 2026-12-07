import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {ElicitRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {locations, privateDirectories, saveJson} from '../src/beta/files.mjs';
import {repositoryCommonDirectory} from '../src/harness/assignment-intake.mjs';
import {digest} from '../src/harness/contracts.mjs';
import {Coordinator} from '../src/harness/coordinator.mjs';
import {Dispatcher} from '../src/harness/tools.mjs';
import {repository} from './fixtures/mosaic-assignment/repository.mjs';

async function bridge(
  t,
  {elicitation, answer, worker = false, operation, withCoordinator = false, host = 'claude-code'} = {},
) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'mosaic-project-chat-'));
  const paths = locations(home, true);
  await privateDirectories(paths);
  const provider = {
    schema: 1,
    id: 'local',
    revision: 'r1',
    displayName: 'Local',
    transport: 'openai-chat',
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'test',
    roles: ['worker'],
    capabilities: {
      workerProtocol: 'mosaic-structured-v1',
      transports: ['json'],
      modelDiscovery: 'manual',
      taskKinds: ['coding'],
    },
    maxContextTokens: null,
    maxOutputTokens: 4096,
    concurrency: 1,
    capacityGroup: 'local',
    credentialRef: null,
    streaming: false,
  };
  await saveJson(paths.config, {
    schema: 2,
    host: {id: host, options: {}},
    providers: worker ? [provider] : [],
    defaults: {
      workerId: worker ? 'local' : null,
      plannerWorkerId: worker ? 'local' : null,
      review: {source: 'host', hostId: host},
    },
    execution: {backend: 'codex-sandbox', backendRevision: 1},
    codexPath: process.execPath,
    serviceMaxConcurrentTasks: 1,
    capacityGroups: worker ? [{id: 'local', limit: 1}] : [],
  });
  const coordinator = withCoordinator
    ? new Coordinator({root: paths.state, beta: true, selectedHost: host})
    : null;
  const dispatcher = coordinator && new Dispatcher({c: coordinator, config: {beta: true}});
  if (coordinator) t.after(() => coordinator.close());
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {name, input} = JSON.parse(body);
    calls.push(name);
    if (dispatcher) {
      try {
        const result = name === 'tools_list' ? dispatcher.tools() : await dispatcher.invoke(name, input);
        res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(400, {'content-type': 'application/json'}).end(JSON.stringify({error: error.message}));
      }
      return;
    }
    const tools = operation ? [{name: 'operation_get', inputSchema: {type: 'object', properties: {}}}] : [];
    const result = name === 'tools_list' ? tools : name === 'operation_get' ? operation : null;
    res.writeHead(result ? 200 : 400, {'content-type': 'application/json'});
    res.end(JSON.stringify(result ?? {error: 'Unexpected coordinator call'}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(home, {recursive: true, force: true});
  });
  await saveJson(path.join(paths.state, 'connection.json'), {
    url: 'http://127.0.0.1:' + server.address().port,
    token: randomBytes(32).toString('hex'),
  });
  const client = new Client(
    {name: 'project-chat-test', version: '1'},
    {capabilities: elicitation ? {elicitation} : {}},
  );
  if (answer) client.setRequestHandler(ElicitRequestSchema, ({params}) => answer(params));
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/beta/cli.mjs', import.meta.url)), '--home', home, 'mcp'],
      stderr: 'pipe',
    }),
  );
  async function choose(args = {}) {
    const result = await client.callTool({name: 'choose_workflow', arguments: args});
    const value = JSON.parse(result.content[0].text);
    if (result.isError) throw Error(value.error);
    return value;
  }
  return {client, choose, calls, paths, dispatcher};
}

test('a connected project chat discovers the entry point and gets one text choice when forms are unavailable', async t => {
  const {client, choose, calls} = await bridge(t);
  assert.equal((await client.listTools()).tools[0].name, 'choose_workflow');
  assert.match(client.getInstructions(), /use Mosaic.*choose_workflow/s);
  assert.match(client.getInstructions(), /active goal’s pinned mode/);
  assert.match(client.getInstructions(), /reopen saved work without an ID, use project_pending/);
  assert.match(client.getInstructions(), /approval/);
  const result = await choose();
  assert.equal(result.status, 'choice_required');
  assert.equal(result.choices.length, 4);
  assert.equal(result.recommendedMode, 'codex_only');
  assert.equal(result.choices.find(item => item.mode === 'codex_only').label, 'Claude Code only');
  assert.equal(result.choices.filter(item => item.requiresSetup).length, 3);
  const chosen = await choose({mode: 'codex_only'});
  assert.equal(chosen.mode, 'codex_only');
  assert.match(chosen.next, /src\/ for an approved directory and src\/file\.mjs for one file/);
  assert.doesNotMatch(chosen.next, /propose a plan/, 'an app-only goal has no worker to split for');
  for (const guidance of [client.getInstructions(), chosen.next]) {
    assert.match(guidance, /owner chooses a specific commit/);
    assert.match(guidance, /clean linked Git worktree/);
    assert.match(guidance, /chosen SHA as manifest\.project\.baseCommit/);
  }
  assert.equal(chosen.status, 'selected');
  assert.equal((await choose({mode: 'collaborative'})).status, 'setup_required');
  await assert.rejects(choose({mode: 'auto'}), /workflow/);
  await assert.rejects(choose({approve: true}), /unknown field/);
  await assert.rejects(choose({repo: 'relative'}), /absolute/);
  assert.deepEqual(calls, ['tools_list']);
});

for (const [scenario, elicitation] of [
  ['modern', {form: {}}],
  ['legacy', {}],
]) {
  test(scenario + ' native form selects exactly the workflow the user accepts', async t => {
    let count = 0;
    const {choose, calls} = await bridge(t, {
      elicitation,
      worker: true,
      answer: params => {
        count++;
        const field = params.requestedSchema.properties.workflow;
        assert.equal(field.enum.length, 4);
        assert.equal(field.default, undefined);
        assert.deepEqual(params.requestedSchema.required, ['workflow']);
        assert.deepEqual(Object.keys(params.requestedSchema.properties), ['workflow']);
        assert.match(params.message, /Which workflow/);
        return {
          action: 'accept',
          content: {workflow: field.enum.find(label => label.startsWith('API worker only'))},
        };
      },
    });
    const result = await choose();
    assert.equal(result.mode, 'deepseek_only');
    assert.equal(result.source, 'picker');
    assert.equal(result.status, 'selected');
    assert.equal((await choose({mode: 'overnight_review'})).mode, 'overnight_review');
    assert.equal(count, 1);
    assert.deepEqual(calls, ['tools_list']);
  });
}

test('cancel, decline, invalid and missing form answers all leave the task unstarted', async t => {
  const answers = [
    {action: 'cancel'},
    {action: 'decline'},
    {action: 'accept', content: {workflow: 'imaginary'}},
    {action: 'accept'},
  ];
  const {choose, calls} = await bridge(t, {elicitation: {form: {}}, answer: () => answers.shift()});
  assert.equal((await choose()).status, 'cancelled');
  assert.equal((await choose()).status, 'cancelled');
  await assert.rejects(choose(), /valid workflow choice/);
  await assert.rejects(choose(), /valid workflow choice/);
  assert.deepEqual(calls, ['tools_list']);
});

test('a host advertising only URL requests gets the chat question', async t => {
  const {choose} = await bridge(t, {elicitation: {url: {}}});
  assert.equal((await choose()).status, 'choice_required');
});

test('a host missing its advertised form handler gets the chat question', async t => {
  const {choose} = await bridge(t, {elicitation: {form: {}}});
  assert.equal((await choose()).status, 'choice_required');
});

test('an owner-saved project workflow is reused, and an explicit choice wins', async t => {
  const {choose, paths, calls} = await bridge(t, {
    elicitation: {form: {}},
    worker: true,
    answer: () => {
      throw Error('Unexpected picker');
    },
  });
  const repo = path.join(paths.home, 'project');
  execFileSync('git', ['init', '--quiet', repo]);
  const key = digest(await repositoryCommonDirectory(repo));
  await saveJson(path.join(paths.configDir, 'project-preset-' + key + '.json'), {
    schema: 1,
    mode: 'overnight_review',
    worker: null,
    checks: [],
  });
  const saved = await choose({repo});
  assert.equal(saved.source, 'project_preset');
  assert.equal(saved.mode, 'overnight_review');
  assert.equal((await choose({repo, mode: 'codex_only'})).mode, 'codex_only');
  assert.deepEqual(calls, ['tools_list']);
});

test('completed delivery gives the host a visible sentence alongside the original receipt', async t => {
  const delivery = {branch: 'orchestrator/example', commit: 'a'.repeat(40)};
  const operation = {id: 'example', name: 'task_integrate', status: 'completed', delivery};
  const {client} = await bridge(t, {operation});
  const result = await client.callTool({name: 'operation_get', arguments: {}});
  assert.deepEqual(JSON.parse(result.content[0].text), operation);
  assert.ok(result.content[1].text.includes('commit ' + delivery.commit + ' on branch ' + delivery.branch));
  const instructions = client.getInstructions();
  assert.match(instructions, /visible reply/);
  assert.match(instructions, /no goal or task ID, first call project_results/);
  assert.match(instructions, /absolute path of the named checkout, or the current project/);
  assert.match(instructions, /ask for the checkout path if it is unclear/i);
  assert.match(
    instructions,
    /for either lookup, report the saved commit and branch\. If no branch was saved, give the commit and say the branch is unknown/i,
  );
  assert.match(instructions, /choices if several deliveries match/i);
  assert.match(instructions, /this checkout has no saved delivery/i);
  assert.match(instructions, /both goal and task IDs are known, read owner_action_context/);
});

test('a fresh chat can discover pending work and read the saved draft using only scoped calls', async t => {
  const {client, calls, paths, dispatcher} = await bridge(t, {withCoordinator: true, host: 'codex'});
  const repo = path.join(paths.home, 'invoice');
  await mkdir(repo);
  await writeFile(path.join(repo, 'export.mjs'), 'export default 1;');
  await writeFile(path.join(repo, 'verify.mjs'), 'import "./export.mjs";');
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', [
    '-C',
    repo,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--quiet',
    '-m',
    'Fixture',
  ]);
  const draft = await dispatcher.invoke('assignment_prepare', {
    idempotencyKey: 'prepare',
    manifest: {
      submissionId: 'invoice',
      objective: 'Repair invoice export',
      acceptance: ['Check passes'],
      mode: 'codex_only',
      project: {
        repo,
        readPaths: ['export.mjs', 'verify.mjs'],
        writePaths: ['export.mjs'],
        checks: [{id: 'verify', argv: ['node', 'verify.mjs']}],
      },
      limits: {hours: 1, maxTasks: 1, reviewAgentRuns: 1},
    },
  });
  assert.equal(draft.status, 'prepared');
  const listed = await client.listTools();
  assert.ok(listed.tools.some(tool => tool.name === 'project_pending'));
  async function invoke(name, args) {
    const result = await client.callTool({name, arguments: args});
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  const page = await invoke('project_pending', {repo});
  assert.deepEqual(
    page.goals.map(goal => goal.goalId),
    [draft.goalId],
  );
  assert.equal((await invoke('owner_goal_view', {goalId: page.goals[0].goalId})).status, 'draft');
  const invalid = await client.callTool({name: 'project_pending', arguments: {repo, goalId: draft.goalId}});
  assert.equal(invalid.isError, true);
  assert.deepEqual(calls, ['tools_list', 'project_pending', 'owner_goal_view', 'project_pending']);
  const activated = await dispatcher.invoke('goal_activate', {
    goalId: draft.goalId,
    hash: draft.hash,
    idempotencyKey: 'activate-review',
  });
  const task = await dispatcher.invoke('task_submit', {
    goalId: draft.goalId,
    idempotencyKey: 'submit-review',
    task: {
      submissionId: 'export',
      kind: 'coding',
      actor: 'codex',
      objective: 'Repair invoice export',
      acceptance: ['Check passes'],
    },
  });
  // The ordinary signed-in fixture creates the checked candidate. This bridge fixture starts at its saved review.
  dispatcher.c.store.put('task', {...task, status: 'awaiting_review'});
  dispatcher.c.store.put('goal', {
    ...activated,
    id: 'another-project',
    manifest: {
      ...activated.manifest,
      project: {...activated.manifest.project, repo: repo + '-neighbor'},
      objective: 'Neighbor-only',
    },
  });
  dispatcher.c.store.put('task', {
    ...task,
    id: 'another-task',
    goalId: 'another-project',
    status: 'awaiting_review',
  });
  const start = calls.length;
  const status = await invoke('project_pending', {repo});
  assert.deepEqual(
    status.goals.map(g => g.goalId),
    [draft.goalId],
  );
  assert.deepEqual(status.goals[0].pendingReviews, [
    {taskId: task.id, status: 'awaiting_review', assignedTo: 'codex', count: 1},
  ]);
  assert.deepEqual(calls.slice(start), ['project_pending']);
  for (let i = 0; i < 103; i++)
    dispatcher.c.store.put('task', {...task, id: 'previous-' + i, status: 'accepted'});
  for (let i = 0; i < 55; i++)
    dispatcher.c.store.put('task', {...task, id: 'later-' + i, status: 'awaiting_review'});
  const summary = await invoke('project_pending', {repo});
  assert.deepEqual(summary.goals[0].pendingReviews, [
    {status: 'awaiting_review', assignedTo: 'codex', count: 56},
  ]);
  const recent = await invoke('project_pending', {repo, reviewGoalId: draft.goalId});
  assert.equal(recent.reviews.length, 50);
  const last = await invoke('project_pending', {
    repo,
    reviewGoalId: draft.goalId,
    beforeReviewTaskId: recent.nextBeforeReviewTaskId,
  });
  const all = [...recent.reviews, ...last.reviews];
  assert.equal(new Set(all.map(row => row.taskId)).size, 56);
  assert.ok(all.every(row => row.status === 'awaiting_review' && row.assignedTo === 'codex'));
  assert.equal(last.nextBeforeReviewTaskId, undefined);
});

test('a reopened host can read multiple deliveries, an empty checkout and a historical exact receipt', async t => {
  const {client, paths, dispatcher} = await bridge(t, {withCoordinator: true, host: 'codex'});
  const root = paths.home,
    coordinator = dispatcher.c;
  const env = {PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
  const target = await repository({root, env});
  const empty = await repository({root, env}, {name: 'second-project'});
  const goalId = 'reviewed',
    currentCommit = 'a'.repeat(40),
    historicalCommit = 'b'.repeat(40);
  coordinator.store.put('goal', {
    id: goalId,
    hash: 'h',
    version: 1,
    status: 'completed',
    manifest: {objective: 'Review invoices', project: {repo: target.root}},
  });
  for (const [id, integration] of [
    ['historical', {commit: historicalCommit, worktree: '/previous-checkout'}],
    ['current', {commit: currentCommit, branch: 'reviewed/current'}],
  ]) {
    coordinator.store.put('task', {
      id,
      goalId,
      status: 'accepted',
      spec: {kind: 'coding', objective: id},
      integration,
    });
  }
  const read = async (name, args) => {
    const result = await client.callTool({name, arguments: args});
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const page = await read('project_results', {repo: path.join(target.root, 'src')});
  assert.deepEqual(
    page.deliveries.map(({branch, commit}) => ({branch, commit})),
    [
      {branch: 'reviewed/current', commit: currentCommit},
      {branch: null, commit: historicalCommit},
    ],
  );
  assert.deepEqual((await read('project_results', {repo: empty.root})).deliveries, []);
  const exact = await read('owner_action_context', {goalId, taskId: 'historical'});
  assert.deepEqual(exact.delivery, {branch: null, commit: historicalCommit});
});

test('chat instructions route status, commits and usage questions to existing tools', async () => {
  const {pickerInstructions} = await import('../src/beta/workflow-picker.mjs');
  assert.match(pickerInstructions, /project_pending/);
  assert.match(pickerInstructions, /project_results/);
  assert.match(pickerInstructions, /outcomes_report with format scorecard/);
  assert.match(pickerInstructions, /token use is not recorded/);
  assert.match(pickerInstructions, /call task_review_again with candidate.binding/);
  assert.match(pickerInstructions, /Never skip the review/);
  assert.match(pickerInstructions, /two independent reviews in limits.reviewAgentRuns/);
  assert.match(pickerInstructions, /frontier model, are taking over with the same approved plan/);
  assert.match(pickerInstructions, /task_takeover with layout candidate_v1/);
  assert.match(pickerInstructions, /Never land it without review/);
  // R33: propose a split the owner approves once, and never resubmit its tasks.
  assert.match(pickerInstructions, /propose a plan in the draft: 2–3 pieces/);
  assert.match(pickerInstructions, /Activation creates the planned tasks; do not submit them again/);
  assert.match(
    pickerInstructions,
    /limits\.reviewAgentRuns to at least the number of pieces plus one for the combined review/,
  );
});
