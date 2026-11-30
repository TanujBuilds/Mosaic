import {lstat, realpath, stat} from 'node:fs/promises';
import path from 'node:path';
import {withDeliveryRecords} from './delivery-records.mjs';
import {checkoutGit} from '../project/git.mjs';
import {savedCommit, savedDelivery, terminalText} from './owner-inbox.mjs';

export async function nearestRepository(directory) {
  let current = await realpath(directory);
  const possibleGitDirs = [];
  for (;;) {
    try {
      await lstat(path.join(current, '.git'));
      // Git stops discovery at an inner bare repository, even inside another worktree.
      for (const candidate of possibleGitDirs) {
        try { await checkoutGit(current, ['rev-parse','--resolve-git-dir',candidate], {identityOnly:true}); }
        catch (error) { if (error.code === 128) continue; throw error; }
        return null;
      }
      return current;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    try { await lstat(path.join(current, 'HEAD')); possibleGitDirs.push(current); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function listProjectDeliveries(db, repo, beforeTaskId) {
  return withDeliveryRecords(db, records => projectPage(records, repo, beforeTaskId));
}

function projectPage(records, repo, beforeTaskId) {
  const projects = new Map();
  for (const goal of records.matching('goal', goal => goal.manifest?.project?.repo === repo)) {
    projects.set(goal.id, {integration:goal.integration});
  }
  if (!projects.size && beforeTaskId === undefined) return {repo, deliveries:[]};
  const inProject = task => projects.has(task.goalId) && task.status === 'accepted' &&
    task.spec?.kind === 'coding' && Boolean(savedCommit(task));
  const before = beforeTaskId === undefined ? undefined : records.cursor(beforeTaskId, inProject);
  const deliveries = [];
  for (const task of records.matching('task', inProject, {before, newest:true})) {
    if (deliveries.length === 50) return {repo, deliveries, nextBeforeTaskId:deliveries.at(-1).taskId};
    const objective = typeof task.spec.objective === 'string' ? task.spec.objective.slice(0, 160) : '';
    deliveries.push({goalId:task.goalId, taskId:task.id, objective:terminalText(objective),
      branch:savedDelivery(projects.get(task.goalId), task)?.branch ?? null, commit:task.integration.commit});
  }
  return {repo, deliveries};
}

export async function projectResults(c, {repo, beforeTaskId}) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo) || /[\x00-\x1f\x7f]/u.test(repo)) {
    throw Error('Pass an absolute directory in the open Git project.');
  }
  let root;
  try {
    const directory = await realpath(repo);
    if (!(await stat(directory)).isDirectory() || directory.split(path.sep).includes('.git')) throw Error();
    root = await nearestRepository(directory);
    if (!root) throw Error();
    const top = (await checkoutGit(root, ['rev-parse','--show-toplevel'], {identityOnly:true})).replace(/\n$/u, '');
    if (await realpath(top) !== root) throw Error();
  } catch {
    throw Error('Open a Git worktree or pass a directory inside it to find its saved results.');
  }
  return listProjectDeliveries(c.store.db, root, beforeTaskId);
}
