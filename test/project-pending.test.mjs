import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, realpath, rm, symlink} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {projectPending, projectResults} from '../src/harness/project-results.mjs';

test('a reopened subdirectory finds only its own pending goals before the page limit', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mosaic-project-pending-'));
  t.after(() => rm(tmp, {recursive:true, force:true}));
  const project = path.join(await realpath(tmp), 'project'), neighbor = project + '-other';
  for (const root of [project, neighbor]) execFileSync('git', ['init', '--quiet', root]);
  execFileSync('git', ['-C',project,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--quiet','--allow-empty','-m','Fixture']);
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
    insert.run(id, JSON.stringify({id, status, manifest:{objective, project:{repo}}}));
  }
  const active = {id:'oldest',version:1,status:'active',manifest:{objective:'Review the export',project:{repo:project},reviewPolicy:{source:'host',hostId:'codex'}}};
  insert.run(active.id, JSON.stringify(active));
  for (let i = 0; i < 55; i++) goal('neighbor-' + i, neighbor, 'draft', 'Neighbor-only');
  goal('linked-pending', linked, 'draft');
  goal('nested-pending', nested, 'draft');
  goal('closed', project, 'completed');
  goal('finalized', project, 'partial');
  goal('paused', project, 'paused');
  goal('stopped', project, 'stopped');
  goal('draft', project, 'draft');
  insert.run('ambiguous', '{"id":"ambiguous","status":"draft","manifest":{"project":{"repo":' +
    JSON.stringify(neighbor) + ',"repo":' + JSON.stringify(project) + '},"objective":"Neighbor-only"}}');
  const c = {store:{db}};
  const putTask = db.prepare("INSERT INTO records VALUES('task',?,?)");
  for (let i = 0; i < 51; i++) {
    const id = 'delivery-' + i;
    putTask.run(id, JSON.stringify({id, goalId:'closed', status:'accepted', spec:{kind:'coding', objective:id},
      integration:{branch:'reviewed-delivery', commit:'a'.repeat(40)}}));
  }
  for (const [id,goalId,goalVersion] of [['pending-review','oldest',1],['old-review','oldest',0],['neighbor-review','neighbor-0',1]]) {
    putTask.run(id, JSON.stringify({id,goalId,goalVersion,status:'awaiting_review',spec:{kind:'coding'}}));
  }
  const before = db.prepare('SELECT total_changes() AS changes').get().changes;
  const page = await projectPending(c, {repo:alias});
  assert.equal(page.repo, project);
  assert.deepEqual(page.goals.map(g => g.goalId), ['draft', 'stopped', 'paused', 'oldest']);
  assert.equal(page.goals.at(-1).objective, 'Review the export');
  assert.deepEqual(page.goals.at(-1).pendingReviews,[{taskId:'pending-review',status:'awaiting_review',assignedTo:'codex',count:1}]);
  assert.equal(page.goals[0].pendingReviews, undefined);
  assert.ok(!JSON.stringify(page).includes('Neighbor-only'));
  assert.deepEqual((await projectPending(c, {repo:linked})).goals.map(g => g.goalId), ['linked-pending']);
  assert.deepEqual((await projectPending(c, {repo:nested})).goals.map(g => g.goalId), ['nested-pending']);
  const delivered = await projectResults(c, {repo:subdir});
  assert.equal(delivered.deliveries.length, 50);
  assert.equal(delivered.deliveries[0].branch, 'reviewed-delivery');
  assert.equal(delivered.deliveries[0].commit, 'a'.repeat(40));
  const remainder = await projectResults(c, {repo:subdir, beforeTaskId:delivered.nextBeforeTaskId});
  assert.deepEqual(remainder.deliveries.map(row => row.taskId), ['delivery-0']);
  await assert.rejects(projectPending(c, {repo:subdir, beforeGoalId:'neighbor-0'}), /cursor/);
  await assert.rejects(projectPending(c, {repo:path.join(project, '.git')}), /worktree/);
  assert.equal(db.prepare('SELECT total_changes() AS changes').get().changes, before);
  for (let i = 0; i < 50; i++) goal('more-' + i, project, 'draft');
  const newest = await projectPending(c, {repo:project});
  assert.equal(newest.goals.length, 50);
  const older = await projectPending(c, {repo:project, beforeGoalId:newest.nextBeforeGoalId});
  assert.deepEqual(older, page);
  for (let i = 0; i < 7; i++) {
    const id = 'extra-review-' + i;
    putTask.run(id, JSON.stringify({id,goalId:'oldest',goalVersion:1,status:'awaiting_review',spec:{kind:'coding'}}));
  }
  const many = (await projectPending(c,{repo:project,beforeGoalId:newest.nextBeforeGoalId})).goals.at(-1);
  const api = {id:'api-goal',version:2,status:'active',manifest:{objective:'Check',project:{repo:linked},
    reviewPolicy:{source:'api',reviewer:{id:'checker',revision:'r2',baseUrl:'DO-NOT-RETURN'}}}};
  insert.run(api.id,JSON.stringify(api));
  insert.run('unknown',JSON.stringify({id:'unknown',status:'active',manifest:{project:{repo:linked}}}));
  for(const [id,goalId,goalVersion,status] of [['api-task',api.id,2,'awaiting_review'],['legacy-task',api.id,2,'awaiting_legacy_review'],['no-version','unknown',undefined,'awaiting_review']]){
    putTask.run(id,JSON.stringify({id,goalId,goalVersion,status,spec:{kind:'coding'}}));
  }
  const saved = await projectPending(c,{repo:linked});
  const apiRows = saved.goals.find(g=>g.goalId===api.id).pendingReviews;
  assert.deepEqual(apiRows,[{taskId:'legacy-task',status:'awaiting_legacy_review',assignedTo:'legacy',count:1},
    {taskId:'api-task',status:'awaiting_review',assignedTo:'api',providerId:'checker',providerRevision:'r2',count:1}]);
  assert.equal(saved.goals.find(g=>g.goalId==='unknown').pendingReviews,undefined);
  assert.ok(!JSON.stringify(saved).includes('DO-NOT-RETURN'));
  assert.deepEqual(many.pendingReviews,[{status:'awaiting_review',assignedTo:'codex',count:8}]);
  const exact = await projectPending(c,{repo:project,reviewGoalId:'oldest'});
  assert.equal(exact.reviews.length,8);
  assert.deepEqual(exact.reviews.map(row=>row.taskId),['extra-review-6','extra-review-5','extra-review-4','extra-review-3','extra-review-2','extra-review-1','extra-review-0','pending-review']);
  const last=await projectPending(c,{repo:project,reviewGoalId:'oldest',beforeReviewTaskId:'extra-review-1'});
  assert.deepEqual(last.reviews.map(row=>row.taskId),['extra-review-0','pending-review']);
  await assert.rejects(projectPending(c,{repo:linked,reviewGoalId:'oldest'}),/active goal/);
  await assert.rejects(projectPending(c,{repo:project,reviewGoalId:'oldest',beforeReviewTaskId:'old-review'}),/cursor/);
  await assert.rejects(projectPending(c,{repo:project,beforeReviewTaskId:'pending-review'}),/reviewGoalId/);
  await assert.rejects(projectPending(c,{repo:project,reviewGoalId:'oldest',beforeGoalId:'draft'}),/beforeGoalId/);

});
