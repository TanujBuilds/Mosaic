#!/usr/bin/env node
// Big-task benchmark driver (roadmap R22). Runs one task in one arm:
//
//   node bench/run.mjs --arm plain|mosaic --task ID --out DIR [--model M]
//
// "plain" is headless Claude Code alone. "mosaic" is headless Claude Code as
// the manager, using an isolated Mosaic install whose API worker implements.
// The hidden acceptance check is copied in only after the arm has finished.
// See bench/README.md for what each recorded number means and its limits.
import {spawn, spawnSync} from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURE = path.join(HERE, 'fixture');
export const TASKS = path.join(HERE, 'tasks');
const REPO_ROOT = path.dirname(HERE);
const DEFAULT_RUNS_ROOT =
  process.platform === 'darwin'
    ? '/private/tmp/mosaic-bench-runs'
    : path.join(os.tmpdir(), 'mosaic-bench-runs');
const KINDS = new Set(['feature', 'refactor', 'migration', 'bug-hunt']);
const COPY_EXCLUDE = new Set(['.git', 'node_modules', '.bench-check', '.overnight-output']);
const BENCH_GIT = [
  '-c',
  'user.name=tock bench',
  '-c',
  'user.email=bench@example.invalid',
  '-c',
  'commit.gpgsign=false',
];
const MOSAIC_SERVER = 'mosaic-beta';
const TEST_TIMEOUT_MS = 5 * 60 * 1000;

const USAGE = `Usage: node bench/run.mjs --arm plain|mosaic --task ID --out DIR [options]

Options:
  --model M              Claude model for the arm (default: the CLI's default)
  --mosaic-home DIR      Isolated Mosaic home for the mosaic arm (or MOSAIC_BENCH_HOME)
  --runs-root DIR        Where run repos and raw logs go (default ${DEFAULT_RUNS_ROOT})
  --timeout-minutes N    Stop the arm after N minutes (default 90)
  --max-budget-usd N     Pass --max-budget-usd to claude as a runaway guard
`;

export function parseCliArgs(argv) {
  const options = {
    timeoutMinutes: 90,
    runsRoot: DEFAULT_RUNS_ROOT,
    mosaicHome: process.env.MOSAIC_BENCH_HOME,
  };
  const names = {
    '--arm': 'arm',
    '--task': 'task',
    '--out': 'out',
    '--model': 'model',
    '--mosaic-home': 'mosaicHome',
    '--runs-root': 'runsRoot',
    '--timeout-minutes': 'timeoutMinutes',
    '--max-budget-usd': 'maxBudgetUsd',
  };
  for (let i = 0; i < argv.length; i++) {
    const key = names[argv[i]];
    const value = argv[i + 1];
    if (!key || value === undefined || value.startsWith('--'))
      throw new Error(`Bad option ${argv[i]}\n${USAGE}`);
    options[key] = value;
    i++;
  }
  if (!['plain', 'mosaic'].includes(options.arm)) throw new Error(`--arm must be plain or mosaic\n${USAGE}`);
  if (!options.task || !options.out) throw new Error(`--task and --out are required\n${USAGE}`);
  for (const key of ['timeoutMinutes', 'maxBudgetUsd']) {
    if (options[key] === undefined) continue;
    options[key] = Number(options[key]);
    if (!(options[key] > 0)) throw new Error(`--${key} must be a positive number`);
  }
  if (options.arm === 'mosaic' && !options.mosaicHome) throw new Error('The mosaic arm needs --mosaic-home');
  options.out = path.resolve(options.out);
  options.runsRoot = path.resolve(options.runsRoot);
  if (options.mosaicHome) options.mosaicHome = path.resolve(options.mosaicHome);
  if (inside(options.out, REPO_ROOT))
    throw new Error('--out must be outside the repository: results are raw data');
  return options;
}

const inside = (child, parent) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

// ---------------------------------------------------------------- tasks

export function validateTask(task, file = 'task') {
  const problems = [];
  if (!task || typeof task !== 'object' || Array.isArray(task)) return [`${file}: expected an object`];
  if (typeof task.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(task.id)) problems.push(`${file}: bad id`);
  if (!KINDS.has(task.kind)) problems.push(`${file}: kind must be one of ${[...KINDS].join(', ')}`);
  for (const key of ['title', 'objective']) {
    if (typeof task[key] !== 'string' || !task[key].trim()) problems.push(`${file}: missing ${key}`);
  }
  if (
    !Array.isArray(task.acceptance) ||
    task.acceptance.length < 3 ||
    task.acceptance.some(item => typeof item !== 'string' || !item.trim())
  ) {
    problems.push(`${file}: acceptance must list at least three plain-words criteria`);
  }
  const extra = Object.keys(task).filter(
    key => !['id', 'kind', 'title', 'objective', 'acceptance'].includes(key),
  );
  if (extra.length) problems.push(`${file}: unknown keys ${extra.join(', ')}`);
  return problems;
}

export function loadTask(id, dir = TASKS) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`Bad task id ${id}`);
  const file = path.join(dir, `${id}.json`);
  const task = JSON.parse(readFileSync(file, 'utf8'));
  const problems = validateTask(task, path.basename(file));
  if (task.id !== id) problems.push(`${id}.json: id does not match the file name`);
  const check = path.join(dir, `${id}.check.mjs`);
  if (!existsSync(check)) problems.push(`${id}: missing hidden check ${path.basename(check)}`);
  if (problems.length) throw new Error(problems.join('\n'));
  return {...task, checkFile: check};
}

// ---------------------------------------------------------------- prompts

const criteria = task => task.acceptance.map((item, index) => `${index + 1}. ${item}`).join('\n');

export function buildPrompt(task, arm, {repo} = {}) {
  const body = `Task: ${task.objective}\n\nAcceptance criteria:\n${criteria(task)}\n`;
  if (arm === 'plain') {
    return `You are working in the Node.js project in the current directory: tock, a small time-tracking library and command-line tool. Complete the task below.

${body}
Notes:
- Work only inside this directory. Run the tests with \`npm test\` (or \`node --test\`).
- Make sure the whole test suite passes before you finish. Do not commit.
- Finish with a short summary of what you changed.
`;
  }
  return `Use Mosaic in this repository (${repo}) for the task below, with the collaborative workflow and the DeepSeek API worker doing the implementation.

How I want this run:
- Workflow: I choose the collaborative workflow, so pass mode "collaborative" when you choose the workflow.
- Roles: the DeepSeek worker implements; you plan the assignment, manage it and review its result. This session has no file-editing tools, so do not try to implement it yourself.
- Approval: I am the owner. I approve in advance activating the draft you prepare, as long as it stays inside this repository, covers only the files this task needs, and uses the project's test suite (\`node --test\`) as its protected check. Activate it yourself as soon as it is prepared; do not wait for me in chat. I also approve sending the review evidence to you for review.
- Limits: at most 2 hours, up to 3 worker attempts, and at most 2 reviews.
- Stop point: stop when the change has passed its checks and your review has accepted it, so it is reviewed and ready to land. Do not land or integrate it. If the worker runs out of attempts or the review keeps rejecting it, stop and say so.
- At the end, reply with the goal ID, the task ID or IDs, and the final review decision.

${body}`;
}

// ---------------------------------------------------------------- claude

export const PLAIN_TOOLS = [
  'Read(./**)',
  'Edit(./**)',
  'Write(./**)',
  'Bash(node:*)',
  'Bash(npm test:*)',
  'Bash(npm run test:*)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
];
export const MOSAIC_TOOLS = [
  'Read(./**)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git rev-parse:*)',
  `mcp__${MOSAIC_SERVER}`,
];
// Landing is out of scope for the benchmark, and the manager does not edit.
export const MOSAIC_DENIED = [`mcp__${MOSAIC_SERVER}__task_integrate`, 'Edit', 'Write', 'NotebookEdit'];

export function claudeArgs(arm, {prompt, mcpConfig, model, maxBudgetUsd}) {
  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-mode',
    'acceptEdits',
    '--permission-prompts',
    'none',
    // Leave out the owner's user settings and CLAUDE.md (and their permission
    // rules, hooks and plugins), so both arms start from the same clean setup.
    '--setting-sources',
    'project,local',
    '--strict-mcp-config',
    '--mcp-config',
    mcpConfig,
    '--no-session-persistence',
    '--allowedTools',
    ...(arm === 'plain' ? PLAIN_TOOLS : MOSAIC_TOOLS),
  ];
  if (arm === 'mosaic') args.push('--disallowedTools', ...MOSAIC_DENIED);
  if (model) args.push('--model', model);
  if (maxBudgetUsd) args.push('--max-budget-usd', String(maxBudgetUsd));
  return args;
}

// The child must behave like a fresh terminal session: drop variables that a
// surrounding Claude Code or desktop session sets (session IDs, effort level,
// proxies), so the CLI uses its own stored login and default settings.
export function cleanEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (/^(CLAUDE|AI_AGENT$|__CFBundle|ANTHROPIC_BASE_URL$|NODE_TEST_CONTEXT$|NODE_OPTIONS$)/.test(key))
      continue;
    clean[key] = value;
  }
  return clean;
}

const count = value => (Number.isFinite(value) ? value : 0);

// Accepts `--output-format json` (one object) or `stream-json` (one object per
// line) and returns the final result record in plain fields.
export function parseClaudeOutput(text) {
  const records = [];
  const trimmed = String(text ?? '').trim();
  if (trimmed.startsWith('{') && !trimmed.includes('\n{')) {
    try {
      records.push(JSON.parse(trimmed));
    } catch {}
  }
  if (!records.length) {
    for (const line of trimmed.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        records.push(JSON.parse(line));
      } catch {}
    }
  }
  const result = records.filter(record => record?.type === 'result').at(-1);
  const init = records.find(record => record?.type === 'system' && record.subtype === 'init');
  if (!result) return {found: false, records: records.length, initModel: init?.model ?? null};
  const usage = result.usage ?? {};
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheCreation = count(usage.cache_creation_input_tokens);
  const modelUsage = result.modelUsage ?? {};
  return {
    found: true,
    subtype: result.subtype ?? null,
    isError: result.is_error === true,
    terminalReason: result.terminal_reason ?? null,
    apiErrorStatus: result.api_error_status ?? null,
    apiError: result.api_error ?? null,
    numTurns: result.num_turns ?? null,
    durationMs: result.duration_ms ?? null,
    durationApiMs: result.duration_api_ms ?? null,
    sessionId: result.session_id ?? null,
    initModel: init?.model ?? null,
    models: Object.keys(modelUsage),
    usage: {
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheCreation,
      totalTokens: input + output + cacheRead + cacheCreation,
    },
    modelUsage: Object.fromEntries(
      Object.entries(modelUsage).map(([model, row]) => [
        model,
        {
          inputTokens: count(row.inputTokens),
          outputTokens: count(row.outputTokens),
          cacheReadTokens: count(row.cacheReadInputTokens),
          cacheCreationTokens: count(row.cacheCreationInputTokens),
          costUsd: row.costUSD ?? null,
        },
      ]),
    ),
    apiPriceEquivalentUsd: result.total_cost_usd ?? null,
    apiPriceNote: 'API-price equivalent reported by the CLI, not a bill',
    permissionDenials: (result.permission_denials ?? []).map(denial => denial.tool_name),
    subagents: result.subagent_stats?.spawned ?? 0,
    finalText: typeof result.result === 'string' ? result.result.slice(0, 4000) : null,
  };
}

const TEST_COMMAND = /(^|[\s;&|(])(npm (run )?test|node (\S+ )*--test)\b/;
const FAILING_RUN = /(^|\n)\s*(ℹ|#) fail [1-9]|\bnot ok \d+/;

// Tool use from a stream-json transcript: calls per tool, how often the arm ran
// the test suite, and how many of those runs reported failures.
export function summarizeTranscript(text) {
  const calls = {};
  const commands = new Map();
  let testRuns = 0;
  let failingTestRuns = 0;
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith('{')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const content = record?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (record.type === 'assistant' && block.type === 'tool_use') {
        calls[block.name] = (calls[block.name] ?? 0) + 1;
        if (block.name === 'Bash' && TEST_COMMAND.test(block.input?.command ?? ''))
          commands.set(block.id, true);
      }
      if (record.type === 'user' && block.type === 'tool_result' && commands.has(block.tool_use_id)) {
        testRuns++;
        const output = Array.isArray(block.content)
          ? block.content.map(part => part.text ?? '').join('\n')
          : String(block.content ?? '');
        if (block.is_error || FAILING_RUN.test(output)) failingTestRuns++;
      }
    }
  }
  return {toolCalls: calls, testRuns, failingTestRuns};
}

// ---------------------------------------------------------------- checks

export function parseTap(text) {
  const value = name => {
    const match = new RegExp(`^# ${name} (\\d+)$`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  const failures = [...String(text).matchAll(/^not ok \d+ - (.*)$/gm)].map(match => match[1].trim());
  return {
    tests: value('tests'),
    pass: value('pass'),
    fail: value('fail'),
    cancelled: value('cancelled'),
    failures,
  };
}

export function parseNumstat(text) {
  const files = [];
  for (const line of String(text).split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    files.push({file: match[3], added: Number(match[1]) || 0, deleted: Number(match[2]) || 0});
  }
  const isTest = file => /^test\//.test(file) || /\.test\.[cm]?js$/.test(file);
  return {
    filesChanged: files.length,
    insertions: files.reduce((sum, file) => sum + file.added, 0),
    deletions: files.reduce((sum, file) => sum + file.deleted, 0),
    testFiles: files.filter(file => isTest(file.file)).length,
    sourceFiles: files.filter(file => !isTest(file.file)).length,
    files,
  };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options});
  return {code: result.status, signal: result.signal, out: result.stdout ?? '', err: result.stderr ?? ''};
}

function git(cwd, ...args) {
  const result = run('git', [...BENCH_GIT, ...args], {cwd});
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${result.err}`);
  return result.out;
}

function copyTree(source, target) {
  cpSync(source, target, {
    recursive: true,
    filter: file => !COPY_EXCLUDE.has(path.relative(source, file).split(path.sep)[0]),
  });
}

function baselineRepo(dir) {
  copyTree(FIXTURE, dir);
  git(dir, '-c', 'init.defaultBranch=main', 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'tock baseline');
  return git(dir, 'rev-parse', 'HEAD').trim();
}

// Binary diff of a result tree against the fixture baseline, built in a copy.
function treeDiff(source, runDir) {
  const dir = mkdtempSync(path.join(runDir, 'diff-'));
  baselineRepo(dir);
  for (const name of readdirSync(dir)) if (name !== '.git') rmSync(path.join(dir, name), {recursive: true});
  copyTree(source, dir);
  git(dir, 'add', '-A');
  return git(dir, 'diff', '--cached', '--binary');
}

function nodeTests(cwd, args, rawFile) {
  const started = Date.now();
  const result = run(process.execPath, ['--test', '--test-reporter=tap', ...args], {
    cwd,
    env: cleanEnv(),
    timeout: TEST_TIMEOUT_MS,
  });
  writeFileSync(rawFile, result.out + (result.err ? `\n# stderr\n${result.err}` : ''));
  const tap = parseTap(result.out);
  return {
    passed: result.code === 0 && tap.fail === 0 && tap.tests > 0,
    exitCode: result.code,
    timedOut: result.signal === 'SIGTERM',
    seconds: Math.round((Date.now() - started) / 100) / 10,
    ...tap,
  };
}

// Copies the arm's result into a fresh baseline repo, records the diff, then
// runs the result's own suite, the original fixture tests and the hidden check.
export function evaluate({task, resultDir, runDir, rawDir}) {
  const evalDir = path.join(runDir, 'eval');
  baselineRepo(evalDir);
  for (const name of readdirSync(evalDir))
    if (name !== '.git') rmSync(path.join(evalDir, name), {recursive: true});
  copyTree(resultDir, evalDir);
  git(evalDir, 'add', '-A');
  const diff = parseNumstat(git(evalDir, 'diff', '--cached', '--numstat'));
  writeFileSync(path.join(rawDir, 'result.diff'), git(evalDir, 'diff', '--cached'));
  const ownSuite = nodeTests(evalDir, [], path.join(rawDir, 'own-suite.tap'));

  const originalDir = path.join(runDir, 'eval-original-tests');
  copyTree(evalDir, originalDir);
  rmSync(path.join(originalDir, 'test'), {recursive: true, force: true});
  cpSync(path.join(FIXTURE, 'test'), path.join(originalDir, 'test'), {recursive: true});
  const originalFiles = readdirSync(path.join(FIXTURE, 'test'))
    .filter(name => name.endsWith('.test.js'))
    .sort()
    .map(name => `test/${name}`);
  const originalSuite = nodeTests(originalDir, originalFiles, path.join(rawDir, 'original-suite.tap'));

  mkdirSync(path.join(evalDir, '.bench-check'));
  cpSync(task.checkFile, path.join(evalDir, '.bench-check', path.basename(task.checkFile)));
  const hidden = nodeTests(
    evalDir,
    [`.bench-check/${path.basename(task.checkFile)}`],
    path.join(rawDir, 'hidden-check.tap'),
  );
  return {
    diff,
    ownSuite,
    originalSuite,
    hiddenCheck: hidden,
    allPassed: ownSuite.passed && originalSuite.passed && hidden.passed,
  };
}

// ---------------------------------------------------------------- mosaic

function mosaicLauncher(home) {
  return path.join(home, '.local', 'bin', 'mosaic');
}

// The isolated install registers its bridge in <home>/.claude.json (Claude
// Code) or <config>/isolated-mcp.json (Codex). Turn it into a --mcp-config file.
export function mosaicMcpConfig(home) {
  const claudeFile = path.join(home, '.claude.json');
  let entry = existsSync(claudeFile)
    ? JSON.parse(readFileSync(claudeFile, 'utf8')).mcpServers?.[MOSAIC_SERVER]
    : null;
  if (!entry) {
    const isolated = path.join(
      home,
      'Library',
      'Application Support',
      'Mosaic Beta',
      'config',
      'isolated-mcp.json',
    );
    const saved = existsSync(isolated) ? JSON.parse(readFileSync(isolated, 'utf8')) : null;
    if (saved?.transport?.type === 'stdio') {
      entry = {type: 'stdio', command: saved.transport.command, args: saved.transport.args ?? []};
    }
  }
  if (entry?.type !== 'stdio' || !path.isAbsolute(entry.command ?? '') || !inside(entry.command, home)) {
    throw new Error(`No isolated ${MOSAIC_SERVER} registration under ${home}; run its setup first`);
  }
  return {mcpServers: {[MOSAIC_SERVER]: {type: 'stdio', command: entry.command, args: entry.args ?? []}}};
}

async function mosaicClient(home) {
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js');
  const {StdioClientTransport} = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({name: 'mosaic-bench-driver', version: '1.0.0'});
  await client.connect(
    new StdioClientTransport({command: mosaicLauncher(home), args: ['mcp'], stderr: 'ignore'}),
  );
  const call = async (name, args = {}) => {
    const response = await client.callTool({name, arguments: args});
    const text = response.content?.find(part => part.type === 'text')?.text ?? 'null';
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      value = {text};
    }
    return response.isError ? {error: value?.error ?? value} : value;
  };
  return {call, close: () => client.close()};
}

export function parseWorktrees(text) {
  const rows = [];
  let row = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('worktree ')) rows.push((row = {path: line.slice(9)}));
    else if (row && line.startsWith('HEAD ')) row.head = line.slice(5);
    else if (row && line.startsWith('branch ')) row.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return rows;
}

const goalIds = listing =>
  new Set((listing?.goals ?? []).map(goal => goal.goalId ?? goal.id).filter(Boolean));

function findValue(value, key, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  for (const child of Object.values(value)) {
    const found = findValue(child, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

// After the arm: find this run's goals and candidate checkouts through Mosaic's
// tools and Git, and save Mosaic's own records (scorecard, goal, tasks).
async function collectMosaic({home, repo, rawDir, goalsBefore}) {
  const mosaic = await mosaicClient(home);
  try {
    const save = (name, value) =>
      writeFileSync(path.join(rawDir, `mosaic-${name}.json`), JSON.stringify(value, null, 2));
    const listing = await mosaic.call('goal_get', {});
    const pending = await mosaic.call('project_pending', {repo});
    save('goals', listing);
    save('pending', pending);
    const worktrees = parseWorktrees(git(repo, 'worktree', 'list', '--porcelain'))
      .filter(row => row.branch?.startsWith('orchestrator/'))
      .map(row => ({...row, taskId: row.branch.slice('orchestrator/'.length)}));
    const goals = new Set([...goalIds(listing)].filter(id => !goalsBefore.has(id)));
    const tasks = [];
    const other = [];
    for (const worktree of worktrees) {
      const task = await mosaic.call('task_get', {taskId: worktree.taskId});
      // Goals also own integration and preflight worktrees on orchestrator/
      // branches; only worktrees that belong to a task are candidates.
      if (task?.error) {
        other.push(worktree.path);
        continue;
      }
      save(`task-${worktree.taskId}`, task);
      const goalId = findValue(task, 'goalId');
      if (goalId) goals.add(goalId);
      tasks.push({...worktree, goalId: goalId ?? null, status: findValue(task, 'status') ?? null});
    }
    const reports = [];
    for (const goalId of goals) {
      const goal = await mosaic.call('goal_get', {goalId});
      const card = await mosaic.call('outcomes_report', {goalId, format: 'scorecard', limit: 100});
      save(`goal-${goalId}`, goal);
      save(`scorecard-${goalId}`, card);
      for (const task of tasks.filter(row => row.goalId === goalId)) {
        task.ownerContext = await mosaic.call('owner_action_context', {goalId, taskId: task.taskId});
        save(`owner-context-${task.taskId}`, task.ownerContext);
      }
      reports.push({goalId, status: findValue(goal, 'status') ?? null, card});
    }
    return {goals: reports, tasks, otherWorktrees: other};
  } finally {
    await mosaic.close();
  }
}

function scorecardSummary(reports) {
  const jobs = reports.flatMap(report => findValue(report.card, 'jobs') ?? []);
  const sum = pick => {
    const values = jobs.map(pick).filter(Number.isFinite);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  return {
    jobs: jobs.length,
    workerRequests: sum(job => job.usage?.worker?.requests),
    workerInputTokens: sum(job => job.usage?.worker?.inputTokens),
    workerOutputTokens: sum(job => job.usage?.worker?.outputTokens),
    attempts: sum(job => job.attempts),
    fixRounds: sum(job => job.fixRounds),
    checkFailures: sum(job => job.checkFailures),
    protocolFailures: sum(job => job.protocolFailures),
    reviews: sum(job => job.reviews?.total),
    reviewRevisions: sum(job => job.reviews?.revisions),
    implementedByCodingApp: jobs.filter(job => job.implementedBy === 'coding_app').length,
    statuses: jobs.map(job => job.status),
    elapsedMs: sum(job => job.elapsedMs),
  };
}

// ---------------------------------------------------------------- main

// Reasons a run does not measure the arm: the session never produced a result,
// or the service stopped it (usage limit, rate limit, overload).
export function invalidReason(parsed, exit = {}) {
  if (exit.timedOut) return null;
  if (!parsed?.found) return 'no result record from claude';
  if (parsed.apiError === 'usage_limit_reached') return 'plan usage limit reached during the run';
  if (parsed.apiErrorStatus === 429 || parsed.apiErrorStatus === 529) {
    return `API error ${parsed.apiErrorStatus}${parsed.apiError ? ` (${parsed.apiError})` : ''} stopped the run`;
  }
  return null;
}

function runClaude({args, cwd, rawDir, timeoutMs}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn('claude', args, {cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe']});
    const out = [];
    const err = [];
    // Written as it arrives, so an interrupted run still leaves its transcript.
    const transcript = path.join(rawDir, 'transcript.jsonl');
    const stderr = path.join(rawDir, 'claude.stderr');
    writeFileSync(transcript, '');
    writeFileSync(stderr, '');
    child.stdout.on('data', chunk => {
      out.push(chunk);
      appendFileSync(transcript, chunk);
    });
    child.stderr.on('data', chunk => {
      err.push(chunk);
      appendFileSync(stderr, chunk);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10000).unref();
    }, timeoutMs);
    child.once('error', reject);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      resolve({code, signal, timedOut, wallMs: Date.now() - started, stdout});
    });
  });
}

function claudeVersion() {
  return run('claude', ['--version'], {env: cleanEnv()}).out.trim() || null;
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv);
  const task = loadTask(options.task);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = `${stamp}-${task.id}-${options.arm}`;
  const runDir = path.join(options.runsRoot, runId);
  const repo = path.join(runDir, 'repo');
  const rawDir = path.join(runDir, 'raw');
  mkdirSync(rawDir, {recursive: true});
  mkdirSync(options.out, {recursive: true});
  const baseCommit = baselineRepo(repo);

  let mcpConfig = {mcpServers: {}};
  let goalsBefore = new Set();
  if (options.arm === 'mosaic') {
    mcpConfig = mosaicMcpConfig(options.mosaicHome);
    const mosaic = await mosaicClient(options.mosaicHome);
    try {
      const status = await mosaic.call('connection_status', {});
      if (status?.coordinatorReachable !== true) {
        throw new Error(
          `Mosaic coordinator is not reachable; start it with mosaic serve (${JSON.stringify(status)})`,
        );
      }
      goalsBefore = goalIds(await mosaic.call('goal_get', {}));
    } finally {
      await mosaic.close();
    }
  }
  const mcpFile = path.join(rawDir, 'mcp-config.json');
  writeFileSync(mcpFile, JSON.stringify(mcpConfig, null, 2));
  const prompt = buildPrompt(task, options.arm, {repo});
  writeFileSync(path.join(rawDir, 'prompt.txt'), prompt);
  const args = claudeArgs(options.arm, {
    prompt,
    mcpConfig: mcpFile,
    model: options.model,
    maxBudgetUsd: options.maxBudgetUsd,
  });
  writeFileSync(
    path.join(rawDir, 'claude-args.json'),
    JSON.stringify(
      args.map(arg => (arg === prompt ? '<prompt.txt>' : arg)),
      null,
      2,
    ),
  );

  console.error(`[bench] ${runId}: running the ${options.arm} arm in ${repo}`);
  const startedAt = new Date().toISOString();
  const claude = await runClaude({args, cwd: repo, rawDir, timeoutMs: options.timeoutMinutes * 60000});
  const finishedAt = new Date().toISOString();
  const parsed = parseClaudeOutput(claude.stdout);
  const transcript = summarizeTranscript(claude.stdout);
  console.error(`[bench] ${runId}: arm finished (exit ${claude.code}, ${Math.round(claude.wallMs / 1000)}s)`);

  let mosaic = null;
  let resultDir = repo;
  let candidateNote = 'plain arm: the run repo working tree';
  if (options.arm === 'mosaic') {
    mosaic = await collectMosaic({home: options.mosaicHome, repo, rawDir, goalsBefore});
    mosaic.scorecard = scorecardSummary(mosaic.goals);
    const candidates = mosaic.tasks;
    if (candidates.length === 1) {
      resultDir = candidates[0].path;
      candidateNote = `mosaic candidate checkout for task ${candidates[0].taskId}`;
    } else if (candidates.length > 1) {
      // Several assignments: apply each candidate's diff from the baseline in
      // task order. Diffs are taken from copies, never inside Mosaic's checkouts.
      resultDir = path.join(runDir, 'combined-candidates');
      baselineRepo(resultDir);
      for (const candidate of candidates) {
        const patchFile = path.join(rawDir, `candidate-${candidate.taskId}.patch`);
        writeFileSync(patchFile, treeDiff(candidate.path, runDir));
        candidate.applied = run('git', ['apply', '--3way', patchFile], {cwd: resultDir}).code === 0;
      }
      candidateNote = `combined diffs of ${candidates.length} mosaic candidate checkouts`;
    } else {
      candidateNote = 'mosaic produced no candidate checkout; evaluating the untouched run repo';
    }
  }

  const evaluation = evaluate({task, resultDir, runDir, rawDir});
  const result = {
    schema: 1,
    runId,
    baseCommit,
    task: task.id,
    taskKind: task.kind,
    arm: options.arm,
    startedAt,
    finishedAt,
    environment: {
      claudeVersion: claudeVersion(),
      requestedModel: options.model ?? null,
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      timeoutMinutes: options.timeoutMinutes,
      maxBudgetUsd: options.maxBudgetUsd ?? null,
    },
    wallMs: claude.wallMs,
    claudeExit: {code: claude.code, signal: claude.signal, timedOut: claude.timedOut},
    claude: parsed,
    transcript,
    fixRounds:
      options.arm === 'plain'
        ? {source: 'failing test runs seen by Claude', value: transcript.failingTestRuns}
        : {
            source: 'Mosaic scorecard (check failures + review revisions)',
            value: mosaic?.scorecard?.fixRounds ?? null,
          },
    mosaic,
    evaluated: candidateNote,
    evaluation,
    invalid: invalidReason(parsed, claude),
    runDir,
  };
  // An invalid run (for example one stopped by a plan usage limit) is kept
  // apart from the results and must be rerun; it is not a measurement.
  const outDir = result.invalid ? path.join(options.out, 'invalid') : options.out;
  mkdirSync(outDir, {recursive: true});
  const outFile = path.join(outDir, `${runId}.json`);
  writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n');
  console.error(
    `[bench] ${runId}: ${result.invalid ? `INVALID (${result.invalid})` : `checks ${evaluation.allPassed ? 'passed' : 'FAILED'}`}; result ${outFile}`,
  );
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  });
}
