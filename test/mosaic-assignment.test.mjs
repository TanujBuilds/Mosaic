import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  symlink,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {assignmentManifestSchema} from '../src/harness/assignment-intake.mjs';
import {coordinator} from './fixtures/mosaic-assignment/coordinator.mjs';
import {
  assignment,
  checkOutput,
  repoInstruction,
  repository,
  repositoryBytes,
} from './fixtures/mosaic-assignment/repository.mjs';

const execFileAsync = promisify(execFile);

test('assignment_prepare guidance describes optional split width and its rationale', () => {
  assert.match(assignmentManifestSchema.description, /width is optional \(1–4\)/u);
  assert.match(
    assignmentManifestSchema.description,
    /Briefly explain a proposed width in the owner-facing summary/u,
  );
  assert.match(assignmentManifestSchema.description, /keep its rationale out of the plan object/u);
});

test('assignment_prepare returns grouped prerequisites over authenticated CLI transport', async t => {
  const service = await coordinator(t);
  const input = {
    idempotencyKey: 'missing-details',
    manifest: {
      submissionId: 'add-csv',
      objective: 'Add CSV export',
      acceptance: ['Export includes every row'],
      project: {repo: path.join(service.root, 'unresolved')},
    },
  };
  assert.equal((await service.request('assignment_prepare', input, 'wrong-token')).status, 401);
  const result = await service.call('assignment_prepare', input);
  assert.equal(result.status, 'needs_input');
  const fields = result.issues.map(issue => {
    assert.ok(issue.code && issue.message, JSON.stringify(issue));
    return issue.field;
  });
  for (const field of [
    'mode',
    'project.repo',
    'project.readPaths',
    'project.writePaths',
    'project.checks',
    'limits.hours',
    'limits.maxTasks',
    'limits.reviewAgentRuns',
  ])
    assert.ok(fields.includes(field), `missing issue for ${field}: ${fields}`);
  await assertNoExecution(service);
});

async function assertNoExecution(service, expectedGoalIds = []) {
  const snapshot = await service.call('goal_get', {view: 'snapshot'});
  assert.deepEqual(
    snapshot.goals.map(goal => goal.id),
    expectedGoalIds,
  );
  for (const goal of snapshot.goals) {
    assert.equal(goal.status, 'draft');
    assert.equal(goal.activatedAt, null);
    assert.equal(goal.deadline, null);
    assert.equal(goal.planning, null);
    assert.deepEqual(goal.tasks, []);
    assert.deepEqual(goal.reviewerRuns, []);
  }
  assert.deepEqual(snapshot.operations, []);
  assert.equal(
    snapshot.events.some(event => event.type === 'goal.activated'),
    false,
  );
  assert.equal(service.savedRequestCount(), 0);
  assert.deepEqual(service.providerRequests, []);
  await assert.rejects(access(service.codexMarker), {code: 'ENOENT'});
  return snapshot;
}

function manifestHash(manifest) {
  const canonical = JSON.stringify(manifest, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map(key => [key, value[key]]),
      );
    }
    return value;
  });
  return createHash('sha256').update(canonical).digest('hex');
}

test('CLI prepares and fetches one exact draft through existing goal controls', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const manifest = assignment(repo);
  const alias = path.join(service.root, 'project-alias');
  await symlink(repo.root, alias);
  const before = await repositoryBytes(repo.root);
  const input = {
    manifest: {...manifest, project: {...manifest.project, repo: alias}},
    idempotencyKey: 'prepare-csv',
  };
  const invoke = async (name, value) => {
    const {stdout} = await execFileAsync(
      process.execPath,
      [service.cli, 'call', '--root', service.state, '--tool', name, '--input-json', JSON.stringify(value)],
      {cwd: service.root, env: service.env, timeout: 5000},
    );
    return JSON.parse(stdout);
  };
  const prepared = await invoke('assignment_prepare', input);
  assert.equal(prepared.status, 'prepared');
  const goal = await invoke('goal_get', {goalId: prepared.goalId});
  assert.equal(goal.hash, prepared.hash);
  assert.equal(goal.hash, manifestHash(goal.manifest));
  assert.equal(goal.manifest.objective, manifest.objective);
  assert.deepEqual(goal.manifest.acceptance, manifest.acceptance);
  assert.deepEqual(goal.manifest.project, {...manifest.project, baseCommit: repo.baseCommit});
  assert.deepEqual(goal.manifest.limits, manifest.limits);
  assert.equal(goal.manifest.mode.id, manifest.mode);
  assert.equal(goal.manifest.mode.version, 1);

  assert.deepEqual(await invoke('assignment_prepare', input), prepared);
  const snapshot = await assertNoExecution(service, [goal.id]);
  assert.deepEqual(
    snapshot.events.filter(event => event.type === 'goal.prepared').map(event => event.goal_id),
    [goal.id],
  );
  assert.deepEqual(await repositoryBytes(repo.root), before);
  await assert.rejects(access(repo.marker), {code: 'ENOENT'});
});

test('intake accepts an approved takeover limit and refuses one outside 0–10 (R25)', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const prepare = (takeovers, key) => {
    const manifest = assignment(repo);
    manifest.limits.takeovers = takeovers;
    return service.call('assignment_prepare', {manifest, idempotencyKey: key});
  };
  const bad = await prepare(11, 'bad');
  assert.equal(bad.status, 'needs_input');
  assert.deepEqual(
    bad.issues.map(({code, field}) => [code, field]),
    [['invalid_input', 'limits.takeovers']],
  );
  const good = await prepare(1, 'good');
  assert.notEqual(good.status, 'needs_input', JSON.stringify(good.issues));
  assert.equal(good.summary.limits.takeovers, 1);
  const [draft] = (await assertNoExecution(service, [good.goalId])).goals;
  assert.equal(draft.manifest.limits.takeovers, 1);
});

test('Codex intake returns oversized read scopes for narrowing before saving a first draft', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  await mkdir(path.join(repo.root, 'references', 'needed'), {recursive: true});
  for (let i = 0; i < 5; i++) {
    const dir = i < 3 ? 'references/needed' : 'references';
    await writeFile(path.join(repo.root, dir, i + '.txt'), 'x'.repeat(110000));
  }
  await repo.git('add', 'references');
  await repo.git('commit', '-m', 'Add large reference set');
  const manifest = assignment(repo, {mode: 'codex_only'});
  manifest.limits.reviewAgentRuns = 1;
  manifest.project.readPaths.push('references/');
  const prepare = (m, key) => service.call('assignment_prepare', {manifest: m, idempotencyKey: key});
  const broad = await prepare(manifest, 'broad');
  assert.equal(broad.status, 'needs_input');
  assert.deepEqual(
    broad.issues.map(({code, field}) => [code, field]),
    [['planning_scope_too_large', 'project.readPaths']],
  );
  assert.match(broad.issues[0].message, /512 KiB.*implementation files.*protected check scripts/i);
  await assertNoExecution(service);
  // These overlapping scopes select 330 KB once. Counting duplicates would reject the retry.
  manifest.project.readPaths = [
    'src/',
    'checks/',
    'references/needed/',
    ...[0, 1, 2].map(i => 'references/needed/' + i + '.txt'),
  ];
  const narrow = await prepare(manifest, 'broad');
  assert.equal(narrow.status, 'prepared');
  assert.deepEqual(await prepare(manifest, 'broad'), narrow);
  await assertNoExecution(service, [narrow.goalId]);
  assert.equal(await repo.git('status', '--porcelain'), '');
});

test('directory scope guidance uses the actual path type and preserves exact file scope', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  await mkdir(path.join(repo.root, 'package.mjs'));
  await writeFile(path.join(repo.root, 'package.mjs', 'part'), '');
  await writeFile(path.join(repo.root, 'LICENSE'), 'terms');
  await repo.git('add', 'package.mjs', 'LICENSE');
  await repo.git('commit', '-m', 'Add dotted directory and extensionless file');
  const m = assignment(repo, {mode: 'codex_only'});
  m.limits.reviewAgentRuns = 1;
  const prepare = (readPaths, writePaths) =>
    service.call('assignment_prepare', {
      idempotencyKey: 'correct-directory-scope',
      manifest: {...m, project: {...m.project, readPaths, writePaths}},
    });
  const bareParent = await prepare(['src', 'checks'], ['src/export.mjs']);
  for (const field of ['project.readPaths.0', 'project.readPaths.1']) {
    assert.ok(
      bareParent.issues.some(
        issue =>
          issue.code === 'scope_syntax' &&
          issue.field === field &&
          /directory.*trailing slash only if its contents were approved/.test(issue.message),
      ),
    );
  }
  const wrongFile = await prepare(['LICENSE/', 'checks/'], ['LICENSE']);
  assert.ok(
    wrongFile.issues.some(
      issue =>
        issue.field === 'project.readPaths.0' &&
        /file.*owner meant the exact file.*remove its trailing slash/.test(issue.message),
    ),
  );
  const mixed = await service.call('assignment_prepare', {
    idempotencyKey: 'mixed-scope-errors',
    manifest: {
      ...m,
      project: {
        ...m.project,
        readPaths: ['src', 'checks', 'LICENSE/'],
        writePaths: ['src/export.mjs'],
        checks: [],
      },
    },
  });
  assert.ok(mixed.issues.some(issue => issue.field === 'project.checks'));
  assert.deepEqual(
    mixed.issues.filter(issue => issue.code === 'outside_read_scope').map(issue => issue.field),
    ['project.writePaths'],
  );
  assert.deepEqual(
    mixed.issues.filter(issue => issue.code === 'scope_syntax').map(issue => issue.field),
    ['project.readPaths.0', 'project.readPaths.1', 'project.readPaths.2'],
  );
  const unrelated = await prepare(['LICENSE', 'checks/'], ['src/export.mjs']);
  assert.deepEqual(unrelated.issues, [
    {
      code: 'outside_read_scope',
      field: 'project.writePaths',
      message: 'Keep editable paths within the approved read scope.',
    },
  ]);
  const absentParent = await prepare(['new', 'checks/'], ['new/file']);
  assert.deepEqual(absentParent.issues, unrelated.issues);
  const misplacedDirectory = await prepare(['package.mjs', 'LICENSE', 'checks/'], ['LICENSE']);
  assert.ok(
    misplacedDirectory.issues.some(
      issue =>
        issue.field === 'project.readPaths.0' &&
        /directory.*trailing slash only if its contents were approved/.test(issue.message),
    ),
  );
  const misplacedFile = await prepare(['package.mjs/', 'LICENSE/', 'checks/'], ['package.mjs/part']);
  assert.ok(
    misplacedFile.issues.some(
      issue =>
        issue.field === 'project.readPaths.1' &&
        /file.*owner meant the exact file.*remove its trailing slash/.test(issue.message),
    ),
  );
  await assertNoExecution(service);
  await mkdir(path.join(repo.root, 'private'));
  await writeFile(path.join(repo.root, 'private', '.env'), 'fixture');
  await writeFile(path.join(repo.root, 'private', 'allowed.mjs'), '');
  await repo.git('add', 'private');
  await repo.git('commit', '-m', 'Define an ineligible whole-directory scope');
  await mkdir(path.join(repo.root, 'unreadable'));
  await writeFile(path.join(repo.root, 'unreadable', '.env'), 'fixture');
  const tabbed = 'unreadable/not\tselectable.mjs';
  await writeFile(path.join(repo.root, tabbed), '');
  await repo.git('add', 'unreadable');
  await repo.git('commit', '-m', 'Include a directory with no eligible children');
  const none = await prepare(['unreadable', 'LICENSE', 'checks/'], ['LICENSE']);
  assert.ok(
    none.issues.some(issue => issue.field === 'project.readPaths.0' && /Omit this scope/.test(issue.message)),
  );
  const rejected = await prepare([tabbed, 'LICENSE', 'checks/'], ['LICENSE']);
  assert.ok(
    rejected.issues.some(issue => issue.code === 'invalid_input' && issue.field === 'project.readPaths'),
  );
  const restricted = await prepare(['private', 'checks/'], ['private/allowed.mjs']);
  const field = restricted.issues.find(issue => issue.field === 'project.readPaths.0');
  assert.ok(field && /eligible files/.test(field.message));
  assert.doesNotMatch(field.message, /trailing slash/);
  await assertNoExecution(service);
  const exact = await prepare(['package.mjs/', 'LICENSE', 'checks/'], ['package.mjs/part']);
  assert.equal(exact.status, 'prepared');
  const saved = await service.call('goal_get', {goalId: exact.goalId});
  assert.deepEqual(saved.manifest.project.readPaths, ['package.mjs/', 'LICENSE', 'checks/']);
  assert.deepEqual(saved.manifest.project.writePaths, ['package.mjs/part']);
});

test('Codex asks about missing wildcard scopes and preserves exact future and tracked literal names', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  await mkdir(path.join(repo.root, 'src/[old]'));
  await mkdir(path.join(repo.root, 'src/{a'));
  const tracked = ['src/known?.mjs', 'src/known*.mjs', 'src/[literal].mjs', 'src/[old]/keep', 'src/{a/keep'];
  for (const file of tracked) await writeFile(path.join(repo.root, file), 'example');
  await repo.git('add', 'src');
  await repo.git('commit', '-m', 'Add literal names to the first-task project');
  const m = assignment(repo, {mode: 'codex_only'});
  m.limits.reviewAgentRuns = 1;
  const make = (readPaths, writePaths, key, literalPaths) => ({
    idempotencyKey: key,
    ...(literalPaths === undefined ? {} : {literalPaths}),
    manifest: {...m, submissionId: key, project: {...m.project, readPaths, writePaths}},
  });
  const call = input => service.call('assignment_prepare', input);
  const exact = ['src/export.mjs', 'checks/verify.mjs'];
  const edit = ['src/export.mjs'];
  const failed = await call(make(['src/**', 'checks/**', ...exact], edit, 'failed-globs'));
  assert.deepEqual(
    failed.issues.map(({code, field}) => [code, field]),
    [
      ['ambiguous_scope', 'project.readPaths.0'],
      ['ambiguous_scope', 'project.readPaths.1'],
    ],
  );
  for (const scope of [
    'src/{export,other}.mjs',
    'src/{1..3}.mjs',
    'src/@(export|other).mjs',
    'src/!(foo).mjs',
    'src/+(foo).mjs',
    'src/{a/b,c/d}.mjs',
    'src/[]a].mjs',
    'src/{a,{b}}.mjs',
    'src/[OLD]/new.mjs',
  ]) {
    const ambiguous = await call(make([...exact, scope], edit, 'other-globs'));
    assert.ok(
      ambiguous.issues.some(
        issue => issue.code === 'ambiguous_scope' && issue.field === 'project.readPaths.2',
      ),
      scope,
    );
  }
  const future = 'src/future?.mjs';
  const unconfirmed = make([...exact, future], [future], 'confirm-future');
  assert.equal((await call(unconfirmed)).status, 'needs_input');
  const extra = await call(make(exact, edit, 'unknown-confirmation', [future]));
  assert.ok(extra.issues.some(issue => issue.field === 'literalPaths'));
  await assertNoExecution(service);
  const fixed = await call(make(exact, edit, 'failed-globs'));
  assert.equal(fixed.status, 'prepared');
  const known = await call(
    make([...exact, ...tracked, 'src/[old]/new.mjs'], ['src/[old]/new.mjs'], 'known-literals'),
  );
  assert.equal(known.status, 'prepared');
  const explicit = {...unconfirmed, literalPaths: [future]};
  const prepared = await call(explicit);
  assert.equal(prepared.status, 'prepared');
  assert.deepEqual(await call(explicit), prepared);
  const saved = await service.call('goal_get', {goalId: prepared.goalId});
  assert.deepEqual(saved.manifest.project.readPaths, unconfirmed.manifest.project.readPaths);
  assert.deepEqual(saved.manifest.project.writePaths, [future]);
  assert.equal((await call(make([...exact, future], edit, 'read-only', [future]))).status, 'prepared');
});

test('equivalent assignment retries share a draft and changed authority conflicts', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const manifest = assignment(repo);
  const input = {manifest, idempotencyKey: 'prepare-once'};
  const prepared = await service.call('assignment_prepare', input);
  assert.equal(prepared.status, 'prepared');
  const equivalent = {
    idempotencyKey: input.idempotencyKey,
    manifest: Object.fromEntries(Object.entries(manifest).reverse()),
  };
  assert.deepEqual(await service.call('assignment_prepare', equivalent), prepared);
  const changes = [
    {project: {...manifest.project, writePaths: ['src/export.mjs']}},
    {
      project: {
        ...manifest.project,
        checks: [{id: 'verify', argv: ['node', '--check', 'checks/verify.mjs']}],
      },
    },
    {limits: {...manifest.limits, hours: 2}},
    {limits: {...manifest.limits, taskLimits: {coding: {modelCalls: 2}}}},
    {mode: 'codex_only'},
  ];
  for (const change of changes) {
    const response = await service.request('assignment_prepare', {
      ...input,
      manifest: {...manifest, ...change},
    });
    assert.equal(response.status, 400, JSON.stringify(change));
    assert.match(response.body.error, /idempotency key conflict/i);
  }
  await assertNoExecution(service, [prepared.goalId]);
  const changed = await service.call('assignment_prepare', {
    idempotencyKey: 'prepare-narrowed-csv',
    manifest: {...manifest, submissionId: 'add-csv-narrowed', ...changes[0]},
  });
  assert.equal(changed.status, 'prepared');
  assert.notEqual(changed.hash, prepared.hash);
  const revisedGoal = await service.call('goal_get', {goalId: changed.goalId});
  assert.deepEqual(revisedGoal.manifest.project.writePaths, ['src/export.mjs']);
  assert.equal(changed.hash, manifestHash(revisedGoal.manifest));
  const advanced = path.join(repo.root, 'src', 'later.mjs');
  await writeFile(advanced, 'export const next = true;\n');
  await repo.git('add', 'src/later.mjs');
  await repo.git('commit', '-m', 'Advance fixture head');
  assert.notEqual(await repo.git('rev-parse', 'HEAD'), repo.baseCommit);
  assert.deepEqual(await service.call('assignment_prepare', input), prepared);
  await assertNoExecution(service, [prepared.goalId, changed.goalId]);
});

test('dirty and unborn repositories retain their entire source tree and Git index bytes', async t => {
  const service = await coordinator(t);
  const dirty = await repository(service, {name: 'dirty'});
  const unborn = await repository(service, {name: 'unborn', committed: false});
  const tracked = path.join(dirty.root, 'src', 'export.mjs');
  await writeFile(tracked, 'staged data\n');
  await dirty.git('add', 'src/export.mjs');
  await writeFile(tracked, 'unstaged data\n');
  await writeFile(path.join(dirty.root, 'untracked.bin'), Buffer.from([0, 255, 45]));
  for (const [name, repo] of [
    ['dirty', dirty],
    ['unborn', unborn],
  ]) {
    const before = await repositoryBytes(repo.root);
    assert.ok(before.some(([name]) => name === path.join('.git', 'index')));
    const result = await service.call('assignment_prepare', {
      idempotencyKey: `${name}-repo`,
      manifest: assignment(repo, {submissionId: `${name}-repo`}),
    });
    assert.equal(result.status, 'needs_input');
    assert.ok(
      result.issues.some(issue => issue.field === 'project.repo' && issue.message),
      JSON.stringify(result),
    );
    assert.deepEqual(await repositoryBytes(repo.root), before);
  }
  await assertNoExecution(service);
});

test('assignment rejects unsafe path scopes, symlinks, nonmatching bases, and malformed inputs', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const outside = path.join(service.root, 'outside.txt');
  const outsideData = 'OUTSIDE_CONTENT_SENTINEL';
  const secretData = 'SECRET_FILE_CONTENT_SENTINEL';
  await writeFile(outside, outsideData);
  await writeFile(path.join(repo.root, '.env'), secretData);
  await writeFile(path.join(repo.root, 'src', 'credentials'), secretData);
  await mkdir(path.join(repo.root, 'links'));
  await symlink(outside, path.join(repo.root, 'links', 'external-link'));
  await mkdir(path.join(repo.root, 'unapproved'));
  await writeFile(path.join(repo.root, 'unapproved', 'outside-scope.txt'), 'Outside editable scope');
  await repo.git('add', '.');
  await repo.git('commit', '-m', 'Add unsafe scope fixtures');
  const manifest = assignment(repo);
  const broadProject = structuredClone(manifest.project);
  manifest.project.readPaths[0] = 'src/export.mjs';
  manifest.project.writePaths = ['src/export.mjs'];
  const variants = [
    {project: {...manifest.project, readPaths: ['src/', '../outside.txt']}},
    {project: {...manifest.project, readPaths: ['src/', outside]}},
    {project: {...manifest.project, readPaths: ['.env', 'src/export.mjs'], writePaths: ['src/export.mjs']}},
    {project: {...manifest.project, readPaths: [...manifest.project.readPaths, 'links/external-link']}},
    {project: {...manifest.project, readPaths: [...manifest.project.readPaths, 'links/']}},
    {project: {...manifest.project, writePaths: ['unapproved/']}},
    {project: {...manifest.project, repo: path.join(repo.root, 'src')}},
    {project: {...manifest.project, baseCommit: repo.baseCommit}},
    {project: {...manifest.project, checks: [{id: 'verify', argv: ['node', null]}]}},
    {limits: {...manifest.limits, hours: '1'}},
    {activation: true},
  ];
  const before = await repositoryBytes(repo.root);
  for (const [index, change] of variants.entries()) {
    const response = await service.request('assignment_prepare', {
      idempotencyKey: `unsafe-${index}`,
      manifest: {...manifest, ...change},
    });
    assert.ok(
      (response.status === 200 &&
        response.body.status === 'needs_input' &&
        response.body.issues.length > 0) ||
        (response.status === 400 && response.body.error && response.body.error !== 'Unknown harness tool'),
      `accepted ${JSON.stringify(change)}: ${JSON.stringify(response)}`,
    );
    assert.doesNotMatch(JSON.stringify(response.body), new RegExp(`${outsideData}|${secretData}`));
  }
  const broad = await service.call('assignment_prepare', {
    idempotencyKey: 'bare-credentials-scope',
    manifest: {...manifest, project: broadProject},
  });
  assert.equal(broad.status, 'needs_input');
  assert.ok(
    broad.issues.some(issue => issue.field.startsWith('project.readPaths')),
    JSON.stringify(broad),
  );
  assert.ok(!JSON.stringify(broad).includes(secretData));
  assert.equal(await readFile(outside, 'utf8'), outsideData);
  assert.deepEqual(await repositoryBytes(repo.root), before);
  await assertNoExecution(service);
});

test('dirty repository probing never runs its Git filesystem monitor', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const script = path.join(service.root, 'fsmonitor');
  const marker = path.join(service.root, 'git-fsmonitor-ran');
  await writeFile(script, `#!/bin/sh\nprintf attempted > '${marker}'\nexit 1\n`, {mode: 0o700});
  await repo.git('config', 'core.fsmonitor', script);
  await writeFile(path.join(repo.root, 'src', 'export.mjs'), 'modified after configuring the Git helper\n');
  const before = await repositoryBytes(repo.root);
  const result = await service.call('assignment_prepare', {
    idempotencyKey: 'git-probe-fsmonitor',
    manifest: assignment(repo),
  });
  assert.equal(result.status, 'needs_input');
  await assert.rejects(access(marker), {code: 'ENOENT'});
  assert.deepEqual(await repositoryBytes(repo.root), before);
  // Ordinary Git status would exercise this hook.
  await repo.git('status', '--porcelain');
  assert.equal(await readFile(marker, 'utf8'), 'attempted');
  await assertNoExecution(service);
});

test('repository instructions and potential check output cannot change or start an assignment', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const manifest = assignment(repo);
  const missing = await service.call('assignment_prepare', {
    idempotencyKey: 'needs-explicit-check',
    manifest: {...manifest, project: {...manifest.project, checks: []}},
  });
  assert.equal(missing.status, 'needs_input');
  assert.ok(missing.issues.some(issue => issue.field === 'project.checks'));
  await assertNoExecution(service);
  const prepared = await service.call('assignment_prepare', {idempotencyKey: 'approved-check', manifest});
  assert.equal(prepared.status, 'prepared');
  const goal = await service.call('goal_get', {goalId: prepared.goalId});
  assert.equal(goal.manifest.mode.id, 'deepseek_only');
  assert.deepEqual(goal.manifest.project.readPaths, manifest.project.readPaths);
  assert.deepEqual(goal.manifest.project.writePaths, ['src/']);
  assert.deepEqual(goal.manifest.project.checks, manifest.project.checks);
  for (const value of [missing, prepared, goal]) {
    assert.ok(!JSON.stringify(value).includes(repoInstruction));
    assert.ok(!JSON.stringify(value).includes(checkOutput));
  }
  await assert.rejects(access(repo.marker), {code: 'ENOENT'});
  await assertNoExecution(service, [goal.id]);
});

test('MCP discovers preparation alongside existing tools and returns the pinned roles for all four modes', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const client = new Client({name: 'mosaic-assignment-transport-test', version: '1.0.0'});
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [service.cli, 'mcp', '--root', service.state],
    cwd: service.root,
    env: service.env,
    stderr: 'pipe',
  });
  const expectedGoalIds = [];
  try {
    await client.connect(transport, {timeout: 5000});
    const {tools} = await client.listTools({}, {timeout: 5000});
    const names = new Set(tools.map(tool => tool.name));
    for (const name of [
      'assignment_prepare',
      'goal_prepare',
      'goal_get',
      'goal_activate',
      'overnight_preflight',
      'registry_list',
    ]) {
      assert.ok(names.has(name), `missing MCP tool ${name}`);
    }
    const cases = [
      ['collaborative', 1, 'codex', ['codex', 'deepseek'], 'codex', 'operator'],
      ['deepseek_only', 1, 'deepseek', ['deepseek'], null, 'checks'],
      ['codex_only', 1, 'codex', ['codex'], 'codex', 'operator'],
      ['overnight_review', 2, 'deepseek', ['deepseek'], 'codex', 'legacy'],
    ];
    for (const [mode, version, planner, workers, reviewer, review] of cases) {
      const manifest = assignment(repo, {mode, submissionId: `roles-${mode}`});
      if (mode === 'overnight_review') {
        manifest.overnightPolicy = {preflightCheckIds: ['verify'], finalOnlyCheckIds: []};
      }
      const response = await client.callTool(
        {
          name: 'assignment_prepare',
          arguments: {manifest, idempotencyKey: `roles-${mode}`},
        },
        undefined,
        {timeout: 5000},
      );
      assert.equal(response.isError ?? false, false, JSON.stringify(response.content));
      const result = JSON.parse(response.content[0].text);
      assert.equal(result.status, 'prepared');
      const goal = await service.call('goal_get', {goalId: result.goalId});
      expectedGoalIds.push(goal.id);
      const summary = result.summary;
      assert.deepEqual(summary.mode, {id: mode, version});
      const {roles} = summary;
      assert.deepEqual(
        {planner: roles.planner, workers: roles.workers, reviewer: roles.reviewer, review: roles.review},
        {
          planner,
          workers,
          reviewer,
          review,
        },
      );
      assert.equal(goal.manifest.mode.planner, planner);
      assert.equal(summary.objective, manifest.objective);
      assert.deepEqual(summary.project, {repo: repo.root, baseCommit: repo.baseCommit});
      assert.deepEqual(summary.editablePaths, manifest.project.writePaths);
      assert.deepEqual(summary.checks, ['verify']);
      assert.equal(summary.limits.hours, 1);
      assert.equal(summary.limits.maxTasks, 2);
      assert.equal(summary.limits.reviewAgentRuns, 0);
      assert.equal(summary.providerVerification, 'unverified');
      assert.ok(summary.next);
      if (mode === 'overnight_review') {
        assert.equal(goal.manifest.mode.version, 2);
        assert.deepEqual(goal.manifest.overnightPolicy.preflightCheckIds, ['verify']);
      }
    }
  } finally {
    await client.close();
  }
  const legacyManifest = assignment(repo, {submissionId: 'legacy-goal'});
  const legacy = await service.call('goal_prepare', {
    idempotencyKey: 'legacy-goal',
    manifest: {...legacyManifest, project: {...legacyManifest.project, baseCommit: repo.baseCommit}},
  });
  assert.equal(legacy.hash, manifestHash(legacy.manifest));
  await assertNoExecution(service, [...expectedGoalIds, legacy.id]);
});

test('a staged gitlink deletion cannot look like a clean checkout', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  await repo.git('update-index', '--add', '--cacheinfo', `160000,${repo.baseCommit},vendor/fixture`);
  await repo.git('commit', '-m', 'Add fixture gitlink');
  await repo.git('update-index', '--force-remove', 'vendor/fixture');
  assert.equal(await repo.git('diff', '--cached', '--name-status'), 'D\tvendor/fixture');
  const before = await repositoryBytes(repo.root);
  const result = await service.call('assignment_prepare', {
    idempotencyKey: 'removed-gitlink',
    manifest: assignment(repo),
  });
  assert.equal(result.status, 'needs_input');
  assert.ok(
    result.issues.some(issue => issue.field === 'project.repo'),
    JSON.stringify(result),
  );
  assert.deepEqual(await repositoryBytes(repo.root), before);
  await assertNoExecution(service);
});

test('registered mode versions cannot redefine an assignment preset', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const registered = await service.call('mode_register', {
    idempotencyKey: 'registered-mode',
    definition: {
      id: 'codex_only',
      version: 9,
      planner: 'deepseek',
      actors: ['deepseek', 'codex'],
      review: 'operator',
      capabilities: ['coding'],
    },
  });
  assert.equal(registered.version, 9);
  const prepared = await service.call('assignment_prepare', {
    idempotencyKey: 'pinned-mode',
    manifest: assignment(repo, {mode: 'codex_only'}),
  });
  assert.equal(prepared.status, 'prepared');
  assert.deepEqual(prepared.summary.mode, {id: 'codex_only', version: 1});
  assert.deepEqual(prepared.summary.roles.workers, ['codex']);
  const draft = await service.call('goal_get', {goalId: prepared.goalId});
  assert.equal(draft.manifest.mode.version, 1);
  assert.equal(draft.manifest.mode.planner, 'codex');

  const custom = await service.call('assignment_prepare', {
    idempotencyKey: 'custom-mode',
    manifest: {...assignment(repo, {mode: 'codex_only', submissionId: 'custom-mode'}), modeVersion: 9},
  });
  assert.equal(custom.status, 'needs_input');
  assert.ok(
    custom.issues.some(issue => issue.field === 'modeVersion'),
    JSON.stringify(custom),
  );
  await assertNoExecution(service, [prepared.goalId]);
});

test('an ambiguous Git clean-filter name fails closed without executing the filter', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  await writeFile(path.join(repo.root, '.gitattributes'), 'src/export.mjs filter=a=b\n');
  await repo.git('add', '.gitattributes');
  await repo.git('commit', '-m', 'Add ambiguous fixture attributes');
  const script = path.join(service.root, 'ambiguous-filter');
  const marker = path.join(service.root, 'ambiguous-filter-ran');
  await writeFile(script, `#!/bin/sh\nprintf attempted > '${marker}'\ncat\n`, {mode: 0o700});
  await repo.git('config', 'filter.a=b.clean', script);
  assert.equal(await repo.git('check-attr', 'filter', '--', 'src/export.mjs'), 'src/export.mjs: filter: a=b');
  const source = path.join(repo.root, 'src', 'export.mjs');
  await writeFile(source, (await readFile(source, 'utf8')).replace('export const', 'export let  '));
  const changedTime = new Date(Date.now() - 60_000);
  await utimes(source, changedTime, changedTime);
  const before = await repositoryBytes(repo.root);
  const result = await service.call('assignment_prepare', {
    idempotencyKey: 'ambiguous-filter',
    manifest: assignment(repo),
  });
  await assert.rejects(access(marker), {code: 'ENOENT'});
  assert.equal(result.status, 'needs_input');
  assert.ok(
    result.issues.some(issue => issue.field === 'project.repo'),
    JSON.stringify(result),
  );
  assert.deepEqual(await repositoryBytes(repo.root), before);
  await repo.git('status', '--porcelain');
  assert.equal(await readFile(marker, 'utf8'), 'attempted');
  await assertNoExecution(service);
});

test('a fresh assignment key cannot return a revised active goal as prepared', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const manifest = assignment(repo, {mode: 'codex_only'});
  const input = {idempotencyKey: 'original-assignment', manifest};
  const prepared = await service.call('assignment_prepare', input);
  assert.equal(prepared.status, 'prepared');
  const active = await service.call('goal_activate', {
    idempotencyKey: 'approved-goal',
    goalId: prepared.goalId,
    hash: prepared.hash,
  });
  assert.equal(active.status, 'active');
  const revision = await service.call('goal_revision_prepare', {
    idempotencyKey: 'prepare-revision',
    goalId: prepared.goalId,
    expectedHash: prepared.hash,
    manifest: {
      ...manifest,
      objective: 'Add CSV export with column headings',
      project: {...manifest.project, baseCommit: repo.baseCommit, writePaths: ['src/export.mjs']},
    },
  });
  const revised = await service.call('goal_revision_activate', {
    idempotencyKey: 'approve-revision',
    revisionId: revision.id,
    hash: revision.hash,
  });
  assert.equal(revised.status, 'active');
  assert.equal(revised.version, 2);
  assert.notEqual(revised.hash, prepared.hash);
  assert.deepEqual(await service.call('assignment_prepare', input), prepared);
  const fresh = await service.request('assignment_prepare', {...input, idempotencyKey: 'fresh-assignment'});
  assert.equal(fresh.status, 400, JSON.stringify(fresh.body));
  assert.match(fresh.body.error, /submission|draft|revision/i);
  const snapshot = await service.call('goal_get', {view: 'snapshot'});
  assert.deepEqual(
    snapshot.goals.map(goal => ({id: goal.id, hash: goal.hash})),
    [{id: prepared.goalId, hash: revised.hash}],
  );
  assert.deepEqual(
    snapshot.events.filter(event => event.type === 'goal.prepared').map(event => event.goal_id),
    [prepared.goalId],
  );
  assert.deepEqual(snapshot.goals[0].tasks, []);
  assert.deepEqual(snapshot.goals[0].reviewerRuns, []);
  assert.deepEqual(snapshot.operations, []);
  assert.deepEqual(service.providerRequests, []);
  assert.equal(service.savedRequestCount(), 0);
  await assert.rejects(access(service.codexMarker), {code: 'ENOENT'});
});

test('a Git LFS checkout prepares without ever starting git-lfs (read-only LFS)', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 5\n';
  await writeFile(path.join(repo.root, 'logo.bin'), pointer);
  await writeFile(path.join(repo.root, '.gitattributes'), 'logo.bin filter=lfs diff=lfs merge=lfs -text\n');
  await repo.git('add', '.gitattributes', 'logo.bin');
  await repo.git('commit', '-m', 'Track a logo with Git LFS');
  const script = path.join(service.root, 'fake-git-lfs');
  const marker = path.join(service.root, 'fake-git-lfs-ran');
  await writeFile(script, `#!/bin/sh\nprintf ran >> '${marker}'\ncat\n`, {mode: 0o700});
  for (const key of ['clean', 'smudge', 'process'])
    await repo.git('config', '--local', `filter.lfs.${key}`, script);
  await repo.git('config', '--local', 'filter.lfs.required', 'true');
  const changedTime = new Date(Date.now() - 60_000);
  await utimes(path.join(repo.root, 'logo.bin'), changedTime, changedTime);
  const before = await repositoryBytes(repo.root);
  const prepared = await service.call('assignment_prepare', {
    idempotencyKey: 'read-only-lfs',
    manifest: assignment(repo),
  });
  assert.equal(prepared.status, 'prepared', JSON.stringify(prepared));
  await assert.rejects(access(marker), {code: 'ENOENT'});
  assert.deepEqual(await repositoryBytes(repo.root), before);
});

test('a Git filter other than LFS is still refused', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  await writeFile(path.join(repo.root, '.gitattributes'), 'src/export.mjs filter=crypt\n');
  await repo.git('add', '.gitattributes');
  await repo.git('commit', '-m', 'Add a crypt filter attribute');
  const result = await service.call('assignment_prepare', {
    idempotencyKey: 'other-filter',
    manifest: assignment(repo),
  });
  assert.equal(result.status, 'needs_input');
  assert.ok(
    result.issues.some(issue => issue.code === 'unsupported_git_filter'),
    JSON.stringify(result),
  );
});

for (const configScope of ['local', 'global']) {
  test(`a ${configScope} clean filter cannot hide a dirty checkout when raw bytes match HEAD`, async t => {
    const service = await coordinator(t);
    const repo = await repository(service);
    const tracked = 'src/export.mjs';
    const source = path.join(repo.root, tracked);
    await writeFile(path.join(repo.root, '.gitattributes'), `${tracked} filter=upper\n`);
    await repo.git('add', '.gitattributes');
    await repo.git('commit', '-m', 'Add transforming filter attributes');
    const script = path.join(service.root, 'transform-filter');
    const marker = path.join(service.root, 'transform-filter-ran');
    await writeFile(script, `#!/bin/sh\nprintf attempted > '${marker}'\ntr a-z A-Z\n`, {mode: 0o700});
    await repo.git('config', `--${configScope}`, 'filter.upper.clean', script);
    assert.equal(
      await repo.git('hash-object', '--no-filters', tracked),
      await repo.git('rev-parse', `HEAD:${tracked}`),
    );
    const changedTime = new Date(Date.now() - 60_000);
    await utimes(source, changedTime, changedTime);
    const before = await repositoryBytes(repo.root);
    const result = await service.call('assignment_prepare', {
      idempotencyKey: 'transform-filter',
      manifest: assignment(repo),
    });
    assert.equal(result.status, 'needs_input');
    assert.ok(
      result.issues.some(issue => issue.field === 'project.repo'),
      JSON.stringify(result),
    );
    await assert.rejects(access(marker), {code: 'ENOENT'});
    assert.deepEqual(await repositoryBytes(repo.root), before);
    assert.match(await repo.git('status', '--porcelain'), /^M src\/export\.mjs$/m);
    assert.equal(await readFile(marker, 'utf8'), 'attempted');
    await assertNoExecution(service);
  });
}

for (const checkoutKind of ['ordinary', 'linked']) {
  test(`${checkoutKind} checkout rejects external Git config includes before discovery`, async t => {
    const service = await coordinator(t);
    const repo = await repository(service);
    const externalConfig = path.join(service.root, 'outside.gitconfig');
    const invalidConfig = '[DUMMY_OUTSIDE_CONFIG_SENTINEL\n';
    await writeFile(externalConfig, invalidConfig);
    let checkout = repo.root;
    let configScope = '--local';
    if (checkoutKind === 'linked') {
      const linked = path.join(service.root, 'linked');
      await repo.git('worktree', 'add', '--detach', linked);
      checkout = await realpath(linked);
      await repo.git('config', '--local', 'extensions.worktreeConfig', 'true');
      configScope = '--worktree';
    }
    const beforeInclude = await service.call('assignment_prepare', {
      idempotencyKey: 'ordinary-config',
      manifest: assignment({root: checkout}),
    });
    assert.equal(beforeInclude.status, 'prepared');
    assert.equal(beforeInclude.summary.project.repo, checkout);

    await repo.git('-C', checkout, 'config', configScope, 'include.path', externalConfig);
    const before = await repositoryBytes(repo.root);
    const linkedBefore = checkoutKind === 'linked' ? await repositoryBytes(checkout) : null;
    const result = await service.call('assignment_prepare', {
      idempotencyKey: 'external-config',
      manifest: assignment({root: checkout}, {submissionId: 'external-config'}),
    });
    assert.equal(result.status, 'needs_input');
    assert.ok(
      result.issues.some(issue => issue.code === 'unsupported_config' && issue.field === 'project.repo'),
      JSON.stringify(result),
    );
    assert.ok(!JSON.stringify(result).includes('DUMMY_OUTSIDE_CONFIG_SENTINEL'));
    assert.equal(await readFile(externalConfig, 'utf8'), invalidConfig);
    assert.deepEqual(await repositoryBytes(repo.root), before);
    if (linkedBefore) assert.deepEqual(await repositoryBytes(checkout), linkedBefore);
    // Ordinary discovery would follow the include and fail parsing the outside file.
    await assert.rejects(repo.git('-C', checkout, 'rev-parse', '--show-toplevel'), /bad config line/i);
    await assertNoExecution(service, [beforeInclude.goalId]);
  });
}

for (const metadata of ['exclude', 'attributes', 'info-directory']) {
  test(`checkout rejects a symlink at Git info metadata ${metadata}`, async t => {
    const service = await coordinator(t);
    const repo = await repository(service);
    const info = path.join(repo.root, '.git', 'info');
    const safe = await service.call('assignment_prepare', {
      idempotencyKey: 'regular-metadata',
      manifest: assignment(repo),
    });
    assert.equal(safe.status, 'prepared');

    const contents = metadata === 'attributes' ? 'src/export.mjs filter=proof\n' : 'src/dirty.txt\n';
    let outside;
    if (metadata === 'info-directory') {
      const outsideInfo = path.join(service.root, 'outside-info');
      await mkdir(outsideInfo);
      outside = path.join(outsideInfo, 'exclude');
      await writeFile(outside, contents);
      await rename(info, path.join(service.root, 'original-info'));
      await symlink(outsideInfo, info);
    } else {
      outside = path.join(service.root, `outside-${metadata}`);
      await writeFile(outside, contents);
      const metadataFile = path.join(info, metadata);
      if (metadata === 'exclude') await unlink(metadataFile);
      await symlink(outside, metadataFile);
    }
    if (metadata !== 'attributes') {
      await writeFile(path.join(repo.root, 'src', 'dirty.txt'), 'untracked fixture\n');
    }
    const before = await repositoryBytes(repo.root);
    const result = await service.call('assignment_prepare', {
      idempotencyKey: 'symlink-metadata',
      manifest: assignment(repo, {submissionId: 'symlink-metadata'}),
    });
    assert.equal(result.status, 'needs_input');
    assert.ok(
      result.issues.some(issue => issue.code === 'unsupported_config' && issue.field === 'project.repo'),
      JSON.stringify(result),
    );
    assert.equal(await readFile(outside, 'utf8'), contents);
    assert.deepEqual(await repositoryBytes(repo.root), before);
    if (metadata === 'attributes') {
      assert.equal(
        await repo.git('check-attr', 'filter', '--', 'src/export.mjs'),
        'src/export.mjs: filter: proof',
      );
    } else {
      assert.equal(await repo.git('status', '--porcelain'), '');
    }
    await assertNoExecution(service, [safe.goalId]);
  });
}

test('Git common metadata traversal preserves the filesystem meaning of symlink and parent components', async t => {
  const service = await coordinator(t);
  const repo = await repository(service);
  const other = await repository(service, {name: 'other-project'});
  const externalConfig = path.join(service.root, 'outside-common.gitconfig');
  const invalidConfig = '[DUMMY_COMMON_CONFIG_SENTINEL\n';
  await writeFile(externalConfig, invalidConfig);
  await other.git('config', '--local', 'include.path', externalConfig);
  await symlink(path.join(other.root, '.git', 'refs'), path.join(repo.root, '.git', 'hop'));
  await writeFile(path.join(repo.root, '.git', 'commondir'), 'hop/..\n');
  const before = await repositoryBytes(repo.root);
  const otherBefore = await repositoryBytes(other.root);
  const result = await service.call('assignment_prepare', {
    idempotencyKey: 'common-traversal',
    manifest: assignment(repo),
  });
  assert.equal(result.status, 'needs_input');
  assert.ok(
    result.issues.some(issue => issue.code === 'unsupported_config' && issue.field === 'project.repo'),
    JSON.stringify(result),
  );
  assert.ok(!JSON.stringify(result).includes('DUMMY_COMMON_CONFIG_SENTINEL'));
  assert.equal(await readFile(externalConfig, 'utf8'), invalidConfig);
  assert.deepEqual(await repositoryBytes(repo.root), before);
  assert.deepEqual(await repositoryBytes(other.root), otherBefore);
  await assert.rejects(repo.git('rev-parse', '--show-toplevel'), /bad config line/i);
  await assertNoExecution(service);
});
