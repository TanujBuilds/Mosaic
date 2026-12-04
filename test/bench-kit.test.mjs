// R22 big-task benchmark kit: fixture health, task definitions and the
// driver's parsing. Never calls `claude`, Mosaic or the network.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  FIXTURE,
  TASKS,
  buildPrompt,
  claudeArgs,
  cleanEnv,
  invalidReason,
  loadTask,
  parseClaudeOutput,
  parseCliArgs,
  parseNumstat,
  parseTap,
  parseWorktrees,
  summarizeTranscript,
  validateTask,
} from '../bench/run.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sample = readFileSync(path.join(root, 'bench/samples/plain-run.stream.jsonl'), 'utf8');
const taskIds = readdirSync(TASKS)
  .filter(name => name.endsWith('.json'))
  .map(name => name.slice(0, -'.json'.length))
  .sort();

// node:test marks its children; a nested runner must not inherit that context.
function nodeTest(cwd, args = []) {
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...args], {
    cwd,
    env: cleanEnv(process.env),
    encoding: 'utf8',
    timeout: 120000,
  });
  return {code: result.status, ...parseTap(result.stdout)};
}

test('the fixture passes its own test suite', () => {
  const result = nodeTest(FIXTURE);
  assert.equal(result.code, 0, result.failures.join('\n'));
  assert.equal(result.fail, 0);
  assert.ok(result.pass >= 30, `only ${result.pass} fixture tests passed`);
  assert.equal(
    readdirSync(path.join(FIXTURE, 'src'), {recursive: true}).filter(f => f.endsWith('.js')).length,
    25,
  );
});

test('every task is valid and has a hidden check outside the fixture', () => {
  assert.deepEqual(taskIds, ['budgets', 'bugfix', 'errors', 'store-v2']);
  const kinds = taskIds.map(id => loadTask(id).kind).sort();
  assert.deepEqual(kinds, ['bug-hunt', 'feature', 'migration', 'refactor']);
  for (const id of taskIds) {
    const task = loadTask(id);
    assert.equal(path.dirname(task.checkFile), TASKS);
    assert.ok(task.acceptance.length >= 5, `${id} needs a fuller acceptance list`);
  }
  assert.deepEqual(
    readdirSync(FIXTURE, {recursive: true}).filter(file => /\.check\.mjs$|bench-check/.test(file)),
    [],
  );
  assert.deepEqual(validateTask({id: 'x', kind: 'feature', title: 't', objective: 'o', acceptance: ['a']}), [
    'task: acceptance must list at least three plain-words criteria',
  ]);
  assert.match(validateTask({id: 'Bad id', kind: 'chore'}).join('\n'), /bad id[\s\S]*kind must be/);
});

test('each hidden check fails on the untouched fixture', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bench-kit-'));
  cpSync(FIXTURE, dir, {recursive: true});
  mkdirSync(path.join(dir, '.bench-check'));
  for (const id of taskIds) {
    cpSync(path.join(TASKS, `${id}.check.mjs`), path.join(dir, '.bench-check', `${id}.check.mjs`));
    const result = nodeTest(dir, [`.bench-check/${id}.check.mjs`]);
    assert.notEqual(result.code, 0, id);
    assert.ok(result.fail >= 5, `${id}: only ${result.fail} hidden tests failed on the baseline`);
  }
});

test('parses a recorded stream-json run and its final result record', () => {
  const parsed = parseClaudeOutput(sample);
  assert.equal(parsed.found, true);
  assert.equal(parsed.subtype, 'success');
  assert.equal(parsed.isError, false);
  assert.deepEqual(parsed.models, ['claude-opus-5-5']);
  assert.equal(parsed.initModel, 'claude-opus-5-5');
  const {usage} = parsed;
  assert.equal(
    usage.totalTokens,
    usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheCreationTokens,
  );
  assert.ok(usage.cacheReadTokens > 0 && usage.outputTokens > 0);
  assert.ok(parsed.numTurns > 1 && parsed.durationMs > 0);
  assert.equal(typeof parsed.apiPriceEquivalentUsd, 'number');
  assert.match(parsed.apiPriceNote, /not a bill/);

  // `--output-format json` prints the same record on its own.
  const resultLine = sample
    .trim()
    .split('\n')
    .findLast(line => JSON.parse(line).type === 'result');
  const single = parseClaudeOutput(JSON.stringify(JSON.parse(resultLine), null, 2));
  assert.deepEqual({...single, initModel: parsed.initModel}, parsed);
  assert.deepEqual(parseClaudeOutput('not json'), {found: false, records: 0, initModel: null});

  // A run the service stopped is invalid and must be rerun; a timeout is a real result.
  assert.equal(invalidReason(parsed), null);
  const limited = JSON.parse(resultLine);
  Object.assign(limited, {is_error: true, api_error_status: 429, api_error: 'usage_limit_reached'});
  assert.match(invalidReason(parseClaudeOutput(JSON.stringify(limited))), /usage limit/);
  assert.match(invalidReason(parseClaudeOutput('')), /no result record/);
  assert.equal(invalidReason(parseClaudeOutput(''), {timedOut: true}), null);
});

test('summarizes tool use and test runs from a transcript', () => {
  const summary = summarizeTranscript(sample);
  assert.equal(summary.toolCalls.Bash, 6);
  assert.equal(summary.toolCalls.Edit, 7);
  assert.equal(summary.testRuns, 1);
  assert.equal(summary.failingTestRuns, 0);

  const turn = (type, block) => JSON.stringify({type, message: {content: [block]}});
  const failing = [
    turn('assistant', {type: 'tool_use', id: 't1', name: 'Bash', input: {command: 'node --test test/'}}),
    turn('user', {type: 'tool_result', tool_use_id: 't1', content: 'ℹ tests 4\nℹ pass 3\nℹ fail 1'}),
    turn('assistant', {type: 'tool_use', id: 't2', name: 'Bash', input: {command: 'npm test 2>&1 | tail'}}),
    turn('user', {type: 'tool_result', tool_use_id: 't2', content: [{type: 'text', text: 'ℹ fail 0'}]}),
    turn('assistant', {type: 'tool_use', id: 't3', name: 'Bash', input: {command: 'git status'}}),
  ].join('\n');
  assert.deepEqual(summarizeTranscript(failing), {toolCalls: {Bash: 3}, testRuns: 2, failingTestRuns: 1});
});

test('parses TAP, numstat and worktree listings', () => {
  const tap = parseTap(
    'TAP version 13\nok 1 - a\nnot ok 2 - b fails\n  not ok 1 - nested\n# tests 2\n# pass 1\n# fail 1\n',
  );
  assert.deepEqual(tap, {tests: 2, pass: 1, fail: 1, cancelled: null, failures: ['b fails']});
  const diff = parseNumstat('10\t2\tsrc/cli.js\n5\t0\ttest/budget.test.js\n-\t-\timage.png\n');
  assert.equal(diff.filesChanged, 3);
  assert.equal(diff.insertions, 15);
  assert.equal(diff.testFiles, 1);
  assert.equal(diff.sourceFiles, 2);
  assert.deepEqual(
    parseWorktrees(
      'worktree /r\nHEAD abc\nbranch refs/heads/main\n\nworktree /w\nHEAD def\nbranch refs/heads/orchestrator/t1\n',
    ),
    [
      {path: '/r', head: 'abc', branch: 'main'},
      {path: '/w', head: 'def', branch: 'orchestrator/t1'},
    ],
  );
});

test('builds scoped, non-bypassing claude invocations', () => {
  const task = loadTask('budgets');
  const plain = claudeArgs('plain', {prompt: buildPrompt(task, 'plain'), mcpConfig: '/x/mcp.json'});
  const mosaicPrompt = buildPrompt(task, 'mosaic', {repo: '/x/repo'});
  const mosaic = claudeArgs('mosaic', {prompt: mosaicPrompt, mcpConfig: '/x/mcp.json', model: 'm'});
  for (const args of [plain, mosaic]) {
    const flags = args.join(' ');
    assert.doesNotMatch(flags, /bypassPermissions|dangerously/);
    assert.match(flags, /--permission-mode acceptEdits --permission-prompts none/);
    assert.match(flags, /--strict-mcp-config --mcp-config \/x\/mcp\.json/);
    assert.ok(
      !args.includes('Read') && !args.includes('Glob') && !args.includes('Grep'),
      'unscoped read tool',
    );
  }
  assert.ok(plain.includes('Edit(./**)') && !plain.some(arg => arg.startsWith('mcp__')));
  assert.ok(mosaic.includes('mcp__mosaic-beta__task_integrate') && mosaic.includes('mcp__mosaic-beta'));
  assert.ok(mosaic.indexOf('mcp__mosaic-beta__task_integrate') > mosaic.indexOf('--disallowedTools'));
  assert.deepEqual(mosaic.slice(-2), ['--model', 'm']);
  for (const item of task.acceptance) assert.ok(plain[1].includes(item) && mosaicPrompt.includes(item));
  assert.match(mosaicPrompt, /collaborative/);
  assert.match(mosaicPrompt, /Do not land or integrate it/);
  assert.match(mosaicPrompt, /\/x\/repo/);
});

test('validates driver options and keeps results out of the repository', () => {
  const options = parseCliArgs(['--arm', 'plain', '--task', 'budgets', '--out', '/tmp/bench-out']);
  assert.equal(options.timeoutMinutes, 90);
  assert.throws(() => parseCliArgs(['--arm', 'both', '--task', 'x', '--out', '/tmp/o']), /plain or mosaic/);
  assert.throws(
    () => parseCliArgs(['--arm', 'plain', '--task', 'x', '--out', root]),
    /outside the repository/,
  );
  assert.throws(
    () => parseCliArgs(['--arm', 'mosaic', '--task', 'x', '--out', '/tmp/o', '--mosaic-home', '']),
    /Bad option|mosaic-home/,
  );
  const env = cleanEnv({
    PATH: '/bin',
    CLAUDECODE: '1',
    CLAUDE_EFFORT: 'max',
    NODE_TEST_CONTEXT: 'child',
    HOME: '/h',
  });
  assert.deepEqual(env, {PATH: '/bin', HOME: '/h'});
});
