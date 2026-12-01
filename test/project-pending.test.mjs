import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, realpath, rm, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {projectPending, projectResults} from '../src/harness/project-results.mjs';

test('a reopened subdirectory finds only its own pending goals before the page limit', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mosaic-project-pending-'));
  t.after(() => rm(tmp, {recursive: true, force: true}));
  const project = path.join(await realpath(tmp), 'project'),
    neighbor = project + '-other';
  for (const root of [project, neighbor]) execFileSync('git', ['init', '--quiet', root]);
  execFileSync('git', [
    '-C',
    project,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'Fixture',
  ]);
  const linked = path.join(await realpath(tmp), 'linked');
  execFileSync('git', ['-C', project, 'worktree', 'add', '--quiet', '--detach', linked]);
  const nested = path.join(project, 'nested');
  execFileSync('git', ['init', '--quiet', nested]);
  const subdir = path.join(project, 'src');
  await mkdir(subdir);
  const alias = path.join(tmp, 'linked-directory');
  await symlink(subdir, alias);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,data TEXT,PRIMARY KEY(kind,id))');
  const insert = db.prepare("INSERT INTO records VALUES('goal',?,?)");
  function goal(id, repo, status, objective = id) {
    insert.run(id, JSON.stringify({id, status, manifest: {objective, project: {repo}}}));
  }
  const active = {
    id: 'oldest',
    version: 1,
    status: 'active',
    manifest: {
      objective: 'Review the export',
      project: {repo: project},
      reviewPolicy: {source: 'host', hostId: 'codex'},
    },
  };
  insert.run(active.id, JSON.stringify(active));
  for (let i = 0; i < 55; i++) goal('neighbor-' + i, neighbor, 'draft', 'Neighbor-only');
  goal('linked-pending', linked, 'draft');
  goal('nested-pending', nested, 'draft');
  goal('closed', project, 'completed');
  goal('finalized', project, 'partial');
  goal('paused', project, 'paused');
  goal('stopped', project, 'stopped');
  goal('draft', project, 'draft');
  insert.run(
    'ambiguous',
    '{"id":"ambiguous","status":"draft","manifest":{"project":{"repo":' +
      JSON.stringify(neighbor) +
      ',"repo":' +
      JSON.stringify(project) +
      '},"objective":"Neighbor-only"}}',
  );
  const c = {store: {db}};
  const putTask = db.prepare("INSERT INTO records VALUES('task',?,?)");
  for (let i = 0; i < 51; i++) {
    const id = 'delivery-' + i;
    putTask.run(
      id,
      JSON.stringify({
        id,
        goalId: 'closed',
        status: 'accepted',
        spec: {kind: 'coding', objective: id},
        integration: {branch: 'reviewed-delivery', commit: 'a'.repeat(40)},
      }),
    );
  }
  for (const [id, goalId, goalVersion] of [
    ['pending-review', 'oldest', 1],
    ['old-review', 'oldest', 0],
    ['neighbor-review', 'neighbor-0', 1],
  ]) {
    putTask.run(
      id,
      JSON.stringify({id, goalId, goalVersion, status: 'awaiting_review', spec: {kind: 'coding'}}),
    );
  }
  const before = db.prepare('SELECT total_changes() AS changes').get().changes;
  const page = await projectPending(c, {repo: alias});
  assert.equal(page.repo, project);
  assert.deepEqual(
    page.goals.map(g => g.goalId),
    ['draft', 'stopped', 'paused', 'oldest'],
  );
  assert.equal(page.goals.at(-1).objective, 'Review the export');
  assert.deepEqual(page.goals.at(-1).pendingReviews, [
    {taskId: 'pending-review', status: 'awaiting_review', assignedTo: 'codex', count: 1},
  ]);
  assert.equal(page.goals[0].pendingReviews, undefined);
  assert.ok(!JSON.stringify(page).includes('Neighbor-only'));
  assert.deepEqual(
    (await projectPending(c, {repo: linked})).goals.map(g => g.goalId),
    ['linked-pending'],
  );
  assert.deepEqual(
    (await projectPending(c, {repo: nested})).goals.map(g => g.goalId),
    ['nested-pending'],
  );
  const delivered = await projectResults(c, {repo: subdir});
  assert.equal(delivered.deliveries.length, 50);
  assert.equal(delivered.deliveries[0].branch, 'reviewed-delivery');
  assert.equal(delivered.deliveries[0].commit, 'a'.repeat(40));
  const remainder = await projectResults(c, {repo: subdir, beforeTaskId: delivered.nextBeforeTaskId});
  assert.deepEqual(
    remainder.deliveries.map(row => row.taskId),
    ['delivery-0'],
  );
  await assert.rejects(projectPending(c, {repo: subdir, beforeGoalId: 'neighbor-0'}), /cursor/);
  await assert.rejects(projectPending(c, {repo: path.join(project, '.git')}), /worktree/);
  assert.equal(db.prepare('SELECT total_changes() AS changes').get().changes, before);
  for (let i = 0; i < 50; i++) goal('more-' + i, project, 'draft');
  const newest = await projectPending(c, {repo: project});
  assert.equal(newest.goals.length, 50);
  const older = await projectPending(c, {repo: project, beforeGoalId: newest.nextBeforeGoalId});
  assert.deepEqual(older, page);
  for (let i = 0; i < 7; i++) {
    const id = 'extra-review-' + i;
    putTask.run(
      id,
      JSON.stringify({
        id,
        goalId: 'oldest',
        goalVersion: 1,
        status: 'awaiting_review',
        spec: {kind: 'coding'},
      }),
    );
  }
  const many = (await projectPending(c, {repo: project, beforeGoalId: newest.nextBeforeGoalId})).goals.at(-1);
  const api = {
    id: 'api-goal',
    version: 2,
    status: 'active',
    manifest: {
      objective: 'Check',
      project: {repo: linked},
      reviewPolicy: {source: 'api', reviewer: {id: 'checker', revision: 'r2', baseUrl: 'DO-NOT-RETURN'}},
    },
  };
  insert.run(api.id, JSON.stringify(api));
  insert.run(
    'unknown',
    JSON.stringify({id: 'unknown', status: 'active', manifest: {project: {repo: linked}}}),
  );
  for (const [id, goalId, goalVersion, status] of [
    ['api-task', api.id, 2, 'awaiting_review'],
    ['legacy-task', api.id, 2, 'awaiting_legacy_review'],
    ['no-version', 'unknown', undefined, 'awaiting_review'],
  ]) {
    putTask.run(id, JSON.stringify({id, goalId, goalVersion, status, spec: {kind: 'coding'}}));
  }
  const saved = await projectPending(c, {repo: linked});
  const apiRows = saved.goals.find(g => g.goalId === api.id).pendingReviews;
  assert.deepEqual(apiRows, [
    {taskId: 'legacy-task', status: 'awaiting_legacy_review', assignedTo: 'legacy', count: 1},
    {
      taskId: 'api-task',
      status: 'awaiting_review',
      assignedTo: 'api',
      providerId: 'checker',
      providerRevision: 'r2',
      count: 1,
    },
  ]);
  assert.equal(saved.goals.find(g => g.goalId === 'unknown').pendingReviews, undefined);
  assert.ok(!JSON.stringify(saved).includes('DO-NOT-RETURN'));
  assert.deepEqual(many.pendingReviews, [{status: 'awaiting_review', assignedTo: 'codex', count: 8}]);
  const exact = await projectPending(c, {repo: project, reviewGoalId: 'oldest'});
  assert.equal(exact.reviews.length, 8);
  assert.deepEqual(
    exact.reviews.map(row => row.taskId),
    [
      'extra-review-6',
      'extra-review-5',
      'extra-review-4',
      'extra-review-3',
      'extra-review-2',
      'extra-review-1',
      'extra-review-0',
      'pending-review',
    ],
  );
  const last = await projectPending(c, {
    repo: project,
    reviewGoalId: 'oldest',
    beforeReviewTaskId: 'extra-review-1',
  });
  assert.deepEqual(
    last.reviews.map(row => row.taskId),
    ['extra-review-0', 'pending-review'],
  );
  await assert.rejects(projectPending(c, {repo: linked, reviewGoalId: 'oldest'}), /active goal/);
  await assert.rejects(
    projectPending(c, {repo: project, reviewGoalId: 'oldest', beforeReviewTaskId: 'old-review'}),
    /cursor/,
  );
  await assert.rejects(
    projectPending(c, {repo: project, beforeReviewTaskId: 'pending-review'}),
    /reviewGoalId/,
  );
  await assert.rejects(
    projectPending(c, {repo: project, reviewGoalId: 'oldest', beforeGoalId: 'draft'}),
    /beforeGoalId/,
  );
});

test('approved original checkout can reopen work without sharing other linked or historical tasks', async t => {
  const {Coordinator} = await import('../src/harness/coordinator.mjs');
  const {Dispatcher} = await import('../src/harness/tools.mjs');
  const {readFile, rename, writeFile} = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mosaic-origin-')));
  t.after(() => rm(root, {recursive: true, force: true}));
  const original = path.join(root, 'original'),
    linked = path.join(root, 'clean'),
    sibling = path.join(root, 'peer'),
    independent = path.join(root, 'independent');
  const run = (cwd, ...args) =>
    execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {encoding: 'utf8'}).trim();
  for (const repo of [original, independent]) execFileSync('git', ['init', '-q', repo]);
  await mkdir(path.join(original, 'src'));
  await mkdir(path.join(original, 'checks'));
  await writeFile(path.join(original, 'src/code.mjs'), 'export const done=false;\n');
  await writeFile(path.join(original, 'checks/check.mjs'), 'process.exit(0);\n');
  run(original, 'add', '.');
  run(original, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'base');
  const base = run(original, 'rev-parse', 'HEAD');
  for (const repo of [linked, sibling]) run(original, 'worktree', 'add', '-q', '--detach', repo, base);
  const notes = path.join(original, 'local-note');
  await writeFile(notes, 'private');
  const index = await readFile(path.join(original, '.git/index'));
  const c = new Coordinator({root: path.join(root, 'state'), beta: true, selectedHost: 'codex'});
  t.after(() => c.close());
  const d = new Dispatcher({c, config: {beta: true}});
  const manifest = {
    submissionId: 'linked-task',
    objective: 'Return a reviewed commit',
    acceptance: ['Protected check passes'],
    mode: 'codex_only',
    project: {
      repo: linked,
      originRepo: original,
      baseCommit: base,
      readPaths: ['src/', 'checks/'],
      writePaths: ['src/code.mjs'],
      checks: [{id: 'check', argv: ['node', 'checks/check.mjs']}],
    },
    limits: {hours: 1, maxTasks: 1, reviewAgentRuns: 1},
  };
  const prepare = (raw, key) => d.invoke('assignment_prepare', {manifest: raw, idempotencyKey: key});
  const input = (overrides, id) => ({
    ...manifest,
    submissionId: id,
    project: {...manifest.project, ...overrides},
  });
  for (const [i, entry] of [
    {originRepo: independent},
    {originRepo: linked},
    {baseCommit: undefined},
  ].entries()) {
    const body = input(entry, 'invalid-' + i);
    if (entry.baseCommit === undefined && 'baseCommit' in entry) delete body.project.baseCommit;
    const result = await prepare(body, 'bad-' + i);
    assert.equal(result.status, 'needs_input');
    assert(result.issues.some(issue => ['project.originRepo', 'project.baseCommit'].includes(issue.field)));
  }
  const alias = path.join(root, 'origin-alias');
  await symlink(original, alias);
  const request = input({originRepo: alias}, manifest.submissionId);
  const receipt = await prepare(request, 'new-draft');
  assert.equal(receipt.status, 'prepared', JSON.stringify(receipt));
  assert.deepEqual(receipt.summary.project, {repo: linked, baseCommit: base, originRepo: original});
  const goal = c.store.get('goal', receipt.goalId);
  const historical = input({}, 'old-normal-goal');
  delete historical.project.originRepo;
  const old = await prepare(historical, 'old-normal');
  assert.equal(old.status, 'prepared');
  assert.deepEqual(
    (await d.invoke('project_pending', {repo: original})).goals.map(x => x.goalId),
    [goal.id],
  );
  assert.equal((await d.invoke('project_pending', {repo: sibling})).goals.length, 0);
  assert.equal((await d.invoke('project_pending', {repo: linked})).goals.length, 2);
  for (const mode of ['codex_only', 'collaborative', 'deepseek_only']) {
    const dirty = {
      ...historical,
      mode,
      submissionId: 'dirty-' + mode,
      project: {...historical.project, repo: original},
    };
    const issue = (await prepare(dirty, 'dirty-' + mode)).issues.find(
      item => item.code === 'dirty_repository',
    );
    assert.ok(issue, mode);
    assert.equal(issue.message.includes('project.originRepo'), mode === 'codex_only');
  }
  const direct = input({}, 'direct');
  const changed = path.join(linked, 'src/code.mjs');
  await writeFile(changed, 'tracked local edit');
  await assert.rejects(d.invoke('goal_prepare', {manifest: direct, idempotencyKey: 'dirty-direct'}), /clean/);
  run(linked, 'add', 'src/code.mjs');
  await assert.rejects(
    d.invoke('goal_prepare', {manifest: direct, idempotencyKey: 'staged-direct'}),
    /clean/,
  );
  run(linked, 'restore', '--staged', '--worktree', 'src/code.mjs');
  await writeFile(path.join(linked, 'note'), 'untracked');
  await assert.rejects(
    d.invoke('goal_prepare', {manifest: direct, idempotencyKey: 'untracked-direct'}),
    /clean/,
  );
  await rm(path.join(linked, 'note'));
  const directGoal = await d.invoke('goal_prepare', {manifest: direct, idempotencyKey: 'direct-first'});
  const revise = (id, expectedHash, raw, key) =>
    d.invoke('goal_revision_prepare', {goalId: id, expectedHash, manifest: raw, idempotencyKey: key});
  await assert.rejects(
    revise(directGoal.id, directGoal.hash, input({originRepo: sibling}, 'direct'), 'substitute'),
    /original project association/,
  );
  await assert.rejects(
    revise(old.goalId, old.hash, input({}, 'old-normal-goal'), 'retroactive'),
    /original project association/,
  );
  const inherited = input({}, 'direct');
  delete inherited.project.originRepo;
  assert.equal(
    (await revise(directGoal.id, directGoal.hash, inherited, 'retained')).manifest.project.originRepo,
    original,
  );
  const saved = {
    id: 'landed',
    goalId: goal.id,
    status: 'accepted',
    spec: {kind: 'coding', objective: 'Done'},
    integration: {commit: 'b'.repeat(40), branch: 'orchestrator/accepted'},
  };
  c.store.put('task', saved);
  const oldDelivery = {
    ...saved,
    id: 'old-landing',
    goalId: old.goalId,
    integration: {commit: 'c'.repeat(40), branch: 'old-delivery'},
  };
  c.store.put('task', oldDelivery);
  // A configured filter can be harmless to identity reads even though execution must still reject it.
  run(original, 'config', 'filter.unused.clean', 'false');
  assert.deepEqual(
    (await d.invoke('project_results', {repo: path.join(original, 'src')})).deliveries.map(x => x.commit),
    [saved.integration.commit],
  );
  assert.ok((await d.invoke('project_pending', {repo: linked})).goals.some(row => row.goalId === goal.id));
  run(original, 'config', '--unset', 'filter.unused.clean');
  assert.deepEqual(
    (await d.invoke('project_results', {repo: path.join(original, 'src')})).deliveries.map(x => x.commit),
    [saved.integration.commit],
  );
  assert.equal((await d.invoke('project_results', {repo: sibling})).deliveries.length, 0);
  assert.equal((await d.invoke('project_results', {repo: independent})).deliveries.length, 0);
  assert.equal(await readFile(notes, 'utf8'), 'private');
  assert.deepEqual(await readFile(path.join(original, '.git/index')), index);
  // An older task can have a different base from the later checkout-bound task.
  const legacyBase = run(
    original,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.test',
    'commit-tree',
    run(original, 'rev-parse', 'HEAD^{tree}'),
    '-m',
    'Independent legacy history',
  );
  run(linked, 'switch', '-q', '--detach', legacyBase);
  const earlier = await prepare(
    {...historical, submissionId: 'distinct-base', project: {...historical.project, baseCommit: legacyBase}},
    'earlier-prepare',
  );
  assert.equal(earlier.status, 'prepared');
  await d.invoke('goal_activate', {
    goalId: earlier.goalId,
    hash: earlier.hash,
    idempotencyKey: 'earlier-activate',
  });
  c.store.put('task', {
    id: 'earlier-review',
    goalId: earlier.goalId,
    goalVersion: 1,
    status: 'awaiting_review',
    spec: {kind: 'coding'},
  });
  c.store.put('task', {
    ...saved,
    id: 'earlier-delivery',
    goalId: earlier.goalId,
    integration: {commit: legacyBase, branch: 'earlier'},
  });
  run(linked, 'switch', '-q', '--detach', base);
  assert.ok(
    (await d.invoke('project_pending', {repo: linked, reviewGoalId: earlier.goalId})).reviews.some(
      row => row.taskId === 'earlier-review',
    ),
  );
  run(original, 'worktree', 'remove', linked);
  assert.equal(
    (await d.invoke('project_results', {repo: original})).deliveries[0].commit,
    saved.integration.commit,
  );
  await rm(alias);
  assert.deepEqual(await prepare(request, 'new-draft'), receipt);
  assert.equal(
    (await d.invoke('goal_prepare', {manifest: direct, idempotencyKey: 'direct-first'})).id,
    directGoal.id,
  );
  // The execution path can be reused by an independent repository or a newly registered worktree.
  execFileSync('git', ['init', '-q', linked]);
  run(linked, 'fetch', '-q', '--no-tags', '--depth=1', pathToFileURL(original).href, base);
  run(linked, 'checkout', '-q', '--detach', 'FETCH_HEAD');
  assert.equal(run(linked, 'rev-parse', 'HEAD'), base);
  assert.throws(() => run(linked, 'rev-parse', '--verify', '--quiet', legacyBase + '^{commit}'));
  for (const detached of [false, true]) {
    if (detached) {
      await rm(linked, {recursive: true});
      run(original, 'worktree', 'add', '-q', '--detach', linked, base);
    }
    const result = await d.invoke('project_pending', {repo: linked});
    assert(!result.goals.some(row => row.goalId === directGoal.id || row.goalId === goal.id));
    // The replacement contains the later bound base. Judge each old approval by its own commit.
    assert.deepEqual(
      result.goals.map(row => row.goalId),
      detached ? [earlier.goalId, old.goalId] : [old.goalId],
    );
    assert.deepEqual(
      (await d.invoke('project_results', {repo: linked})).deliveries.map(row => row.commit),
      detached ? [legacyBase, oldDelivery.integration.commit] : [oldDelivery.integration.commit],
    );
    if (!detached)
      await assert.rejects(
        d.invoke('project_pending', {repo: linked, reviewGoalId: earlier.goalId}),
        /active goal/,
      );
    assert.deepEqual(
      (await d.invoke('project_results', {repo: original})).deliveries.map(row => row.commit),
      [saved.integration.commit],
    );
  }
  await rename(original, original + '-retired');
  execFileSync('git', ['init', '-q', original]);
  assert.deepEqual((await d.invoke('project_results', {repo: original})).deliveries, []);
  assert.deepEqual((await d.invoke('project_pending', {repo: original})).goals, []);
});
